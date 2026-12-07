/**
 * 主进程侧「自定义腾讯云 COS 资产存储」配置与加密持久化模块。
 *
 * 设计约束:
 * 1. **与 MPS 凭据完全隔离**: 独立落盘到 `<userData>/custom-asset-cos.bin`,
 *    绝不复用 `src/main/services/tencent/credentials.ts` (`tencent-credentials.bin`),
 *    避免最小权限素材上传子账号覆盖/破坏分镜切图与智能去字幕的 MPS 凭据。
 * 2. **绝不明文落盘、绝不向渲染进程回传明文 SecretKey**: 通过 Electron `safeStorage`
 *    异步接口加密并原子写盘; 当系统密钥链暂不可用时仅降级为内存会话态。
 * 3. **不直接 import `electron`**: `userDataDir` 与 `safeStorage` 适配器在启动时注入,
 *    便于在纯 Node 环境下对本模块及 `cosClient.ts` 做完整单测。
 */

import { randomBytes } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import COS from 'cos-nodejs-sdk-v5'
import {
  buildCustomCosObjectUrl,
  isLikelyValidCosSecretId,
  isValidCosBucketName,
  isValidCosRegion,
  maskCosSecretId,
  normalizeCustomCosPublicBaseUrl,
  type CustomAssetCosConfig,
  type CustomAssetCosConfigInput,
  type CustomAssetCosPublicState,
  type CustomAssetCosSource,
  type CustomAssetCosTestResult,
} from '../../shared/assetStorageRegion'
import { writeFileAtomic } from '../utils/writeFileAtomic'
import { describeCosError } from './tencent/cosErrors'

export const CUSTOM_ASSET_COS_FILENAME = 'custom-asset-cos.bin'

/** 1x1 透明 PNG(67 字节),用于连接测试上传探针。 */
const PROBE_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

const TEST_PUT_TIMEOUT_MS = 30_000
const TEST_GET_TIMEOUT_MS = 15_000
const TEST_DELETE_TIMEOUT_MS = 10_000

export interface SafeStorageAdapter {
  isAsyncEncryptionAvailable: () => Promise<boolean>
  encryptStringAsync: (plainText: string) => Promise<Buffer>
  decryptStringAsync: (encrypted: Buffer) => Promise<{ result: string; shouldReEncrypt: boolean }>
}

export type SetCustomAssetCosResult =
  | { ok: true; state: CustomAssetCosPublicState; persistedToDisk: boolean }
  | { ok: false; error: string }

export type ClearCustomAssetCosResult =
  | { ok: true; state: CustomAssetCosPublicState }
  | { ok: false; error: string }

type InvalidateCallback = () => void
const invalidateCallbacks = new Set<InvalidateCallback>()

let binFilePath: string | null = null
let storageAdapter: SafeStorageAdapter | null = null
let stored: CustomAssetCosConfig | null | undefined = undefined
let inMemoryFallback: CustomAssetCosConfig | null = null
let diskQueue: Promise<unknown> = Promise.resolve()
let initPromise: Promise<void> | null = null

export function onCustomAssetCosInvalidated(cb: InvalidateCallback): () => void {
  invalidateCallbacks.add(cb)
  return () => {
    invalidateCallbacks.delete(cb)
  }
}

function notifyInvalidated(): void {
  for (const cb of invalidateCallbacks) {
    try {
      cb()
    } catch (err) {
      console.warn('[customAssetCos] invalidate listener error:', err)
    }
  }
}

function enqueueDisk<T>(task: () => Promise<T>): Promise<T> {
  const run = diskQueue.then(task)
  diskQueue = run.catch(() => undefined)
  return run
}

async function encryptionAvailable(): Promise<boolean> {
  if (!storageAdapter) return false
  try {
    return await storageAdapter.isAsyncEncryptionAvailable()
  } catch {
    return false
  }
}

function parsePersistedConfig(raw: unknown): CustomAssetCosConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const secretId = typeof obj.secretId === 'string' ? obj.secretId.trim() : ''
  const secretKey = typeof obj.secretKey === 'string' ? obj.secretKey.trim() : ''
  const bucket = typeof obj.bucket === 'string' ? obj.bucket.trim() : ''
  const region = typeof obj.region === 'string' ? obj.region.trim() : ''
  const pubRes = normalizeCustomCosPublicBaseUrl(obj.publicBaseUrl)
  const publicBaseUrl = pubRes.ok ? pubRes.url : ''
  const enableCiThumbs = obj.enableCiThumbs === true

  if (!secretId && !secretKey && !bucket && !region) return null
  return {
    secretId,
    secretKey,
    bucket,
    region,
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    enableCiThumbs,
  }
}

function isConfigComplete(cfg: CustomAssetCosConfig | null | undefined): cfg is CustomAssetCosConfig {
  if (!cfg) return false
  return (
    isLikelyValidCosSecretId(cfg.secretId) &&
    cfg.secretKey.trim().length > 0 &&
    isValidCosBucketName(cfg.bucket) &&
    isValidCosRegion(cfg.region)
  )
}

function resolveEnvConfig(): CustomAssetCosConfig | null {
  const secretId = (process.env.CATIMATION_CUSTOM_COS_SECRET_ID || '').trim()
  const secretKey = (process.env.CATIMATION_CUSTOM_COS_SECRET_KEY || '').trim()
  const bucket = (process.env.CATIMATION_CUSTOM_COS_BUCKET || '').trim()
  const region = (process.env.CATIMATION_CUSTOM_COS_REGION || '').trim()
  if (!secretId && !secretKey && !bucket && !region) return null
  const pubRes = normalizeCustomCosPublicBaseUrl(process.env.CATIMATION_CUSTOM_COS_PUBLIC_BASE_URL)
  const publicBaseUrl = pubRes.ok ? pubRes.url : ''
  const rawCi = (process.env.CATIMATION_CUSTOM_COS_ENABLE_CI_THUMBS || '').trim().toLowerCase()
  const enableCiThumbs = rawCi === '1' || rawCi === 'true'
  return {
    secretId,
    secretKey,
    bucket,
    region,
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    enableCiThumbs,
  }
}

interface DiskRead {
  config: CustomAssetCosConfig | null
  shouldReEncrypt: boolean
}

const NOTHING_ON_DISK: DiskRead = { config: null, shouldReEncrypt: false }

async function readFromSafeStorage(): Promise<DiskRead> {
  if (!binFilePath || !storageAdapter) return NOTHING_ON_DISK
  try {
    if (!(await encryptionAvailable())) return NOTHING_ON_DISK
    let buf: Buffer
    try {
      buf = await fsp.readFile(binFilePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return NOTHING_ON_DISK
      throw err
    }
    const { result, shouldReEncrypt } = await storageAdapter.decryptStringAsync(buf)
    return { config: parsePersistedConfig(JSON.parse(result)), shouldReEncrypt }
  } catch (err) {
    console.warn('[customAssetCos] safeStorage read failed:', err)
    return NOTHING_ON_DISK
  }
}

async function writeToSafeStorage(cfg: CustomAssetCosConfig): Promise<boolean> {
  if (!binFilePath || !storageAdapter) return false
  try {
    if (!(await encryptionAvailable())) return false
    const buf = await storageAdapter.encryptStringAsync(JSON.stringify(cfg))
    await writeFileAtomic(binFilePath, buf)
    return true
  } catch (err) {
    console.warn('[customAssetCos] safeStorage write failed:', err)
    return false
  }
}

/**
 * 启动时预热加密落盘的自定义 COS 配置。幂等、永不 reject。
 */
export function initCustomAssetCos(
  userDataDir: string,
  storage?: SafeStorageAdapter,
): Promise<void> {
  binFilePath = path.join(userDataDir, CUSTOM_ASSET_COS_FILENAME)
  storageAdapter = storage ?? null
  initPromise = (async () => {
    const fromDisk = await readFromSafeStorage()
    stored = fromDisk.config
    if (fromDisk.config && fromDisk.shouldReEncrypt) {
      const toReEncrypt = fromDisk.config
      void enqueueDisk(() => writeToSafeStorage(toReEncrypt))
    }
    notifyInvalidated()
  })()
  return initPromise
}

function resolveCurrent(): { config: CustomAssetCosConfig | null; source: CustomAssetCosSource } {
  if (inMemoryFallback) {
    return { config: inMemoryFallback, source: 'memory' }
  }
  if (stored) {
    return { config: stored, source: 'store' }
  }
  const envCfg = resolveEnvConfig()
  if (envCfg) {
    return { config: envCfg, source: 'env' }
  }
  return { config: null, source: 'none' }
}

/**
 * 同步读取当前有效且完整的自定义 COS 配置;未配置或字段不完整时返回 null。
 */
export function getCustomAssetCosConfig(): CustomAssetCosConfig | null {
  const { config } = resolveCurrent()
  if (!isConfigComplete(config)) return null
  return { ...config }
}

/**
 * 返回适合跨 IPC 传给渲染进程的安全状态视图(绝不含明文 SecretKey)。
 */
export function getCustomAssetCosPublicState(): CustomAssetCosPublicState {
  const { config, source } = resolveCurrent()
  if (!config) {
    return {
      configured: false,
      source: 'none',
      hasSecretKey: false,
      bucket: '',
      region: '',
      publicBaseUrl: '',
      enableCiThumbs: false,
    }
  }
  return {
    configured: isConfigComplete(config),
    source,
    secretIdMasked: maskCosSecretId(config.secretId),
    hasSecretKey: config.secretKey.trim().length > 0,
    bucket: config.bucket,
    region: config.region,
    publicBaseUrl: config.publicBaseUrl ?? '',
    enableCiThumbs: config.enableCiThumbs === true,
  }
}

function validateAndMerge(
  input: CustomAssetCosConfigInput,
  base: CustomAssetCosConfig | null,
): { ok: true; config: CustomAssetCosConfig } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: '配置参数格式不正确' }
  }

  const rawSecretId = typeof input.secretId === 'string' ? input.secretId.trim() : ''
  const rawSecretKey = typeof input.secretKey === 'string' ? input.secretKey.trim() : ''
  const secretId = rawSecretId || base?.secretId || ''
  const secretKey = rawSecretKey || base?.secretKey || ''
  const bucket =
    typeof input.bucket === 'string' ? input.bucket.trim() : (base?.bucket ?? '')
  const region =
    typeof input.region === 'string' ? input.region.trim() : (base?.region ?? '')
  const rawPublicBaseUrl =
    input.publicBaseUrl !== undefined ? input.publicBaseUrl : (base?.publicBaseUrl ?? '')
  const enableCiThumbs =
    typeof input.enableCiThumbs === 'boolean'
      ? input.enableCiThumbs
      : base?.enableCiThumbs === true

  if (!isLikelyValidCosSecretId(secretId)) {
    return {
      ok: false,
      error: 'SecretId 格式不正确：腾讯云永久密钥以 AKID 开头且不少于 20 位',
    }
  }
  if (!secretKey) {
    return { ok: false, error: '请填写 SecretKey' }
  }
  if (!isValidCosBucketName(bucket)) {
    return {
      ok: false,
      error: 'Bucket 名称格式不正确，需包含 APPID 后缀（例如 my-bucket-1250000000）',
    }
  }
  if (!isValidCosRegion(region)) {
    return {
      ok: false,
      error: 'Region 地域格式不正确（例如 ap-beijing、ap-guangzhou）',
    }
  }

  const pubRes = normalizeCustomCosPublicBaseUrl(rawPublicBaseUrl)
  if (!pubRes.ok) {
    return { ok: false, error: pubRes.error }
  }

  return {
    ok: true,
    config: {
      secretId,
      secretKey,
      bucket,
      region,
      ...(pubRes.url ? { publicBaseUrl: pubRes.url } : {}),
      enableCiThumbs,
    },
  }
}

/**
 * 校验并保存自定义 COS 配置。允许省略 `secretId` / `secretKey` 以沿用已保存的密钥。
 */
export async function setCustomAssetCosConfig(
  input: CustomAssetCosConfigInput,
): Promise<SetCustomAssetCosResult> {
  if (initPromise) await initPromise
  let result: SetCustomAssetCosResult = { ok: false, error: '未知错误' }

  await enqueueDisk(async () => {
    const existingSaved = inMemoryFallback ?? stored ?? null
    const merged = validateAndMerge(input, existingSaved)
    if (!merged.ok) {
      result = { ok: false, error: merged.error }
      return
    }

    const written = await writeToSafeStorage(merged.config)
    if (written) {
      stored = merged.config
      inMemoryFallback = null
    } else {
      inMemoryFallback = merged.config
      console.warn('[customAssetCos] safeStorage unavailable; keeping custom COS config in memory only')
    }
    notifyInvalidated()
    result = {
      ok: true,
      state: getCustomAssetCosPublicState(),
      persistedToDisk: written,
    }
  })

  return result
}

/**
 * 清除已保存的自定义 COS 配置与磁盘密文文件。
 */
export async function clearCustomAssetCosConfig(): Promise<ClearCustomAssetCosResult> {
  if (initPromise) await initPromise
  let result: ClearCustomAssetCosResult = { ok: false, error: '未知错误' }

  await enqueueDisk(async () => {
    if (binFilePath) {
      try {
        await fsp.unlink(binFilePath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          result = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }
          return
        }
      }
    }
    stored = null
    inMemoryFallback = null
    notifyInvalidated()
    result = { ok: true, state: getCustomAssetCosPublicState() }
  })

  return result
}

export interface TestCustomAssetCosDeps {
  createCos?: (opts: { SecretId: string; SecretKey: string; Protocol: string; Timeout: number }) => {
    putObject: (params: any, cb: (err: any) => void) => void
    deleteObject: (params: any, cb: (err: any) => void) => void
  }
  fetchImpl?: typeof fetch
  probeId?: string
}

/**
 * 端到端探测自定义 COS 桶是否同时满足:
 * 1) 密钥具备 `image-history/*` PutObject 写入权限;
 * 2) 对象 URL 支持匿名公网 HTTP 200 GET(上游视频/生图 API 必须能拉取);
 * 3) 尽力清理探针文件(若最小权限子账号无 DeleteObject 权限返回 403, 不判失败)。
 */
export async function testCustomAssetCosConfig(
  input?: CustomAssetCosConfigInput,
  deps: TestCustomAssetCosDeps = {},
): Promise<CustomAssetCosTestResult> {
  if (initPromise) await initPromise
  const current = resolveCurrent().config
  const merged = input ? validateAndMerge(input, current) : validateAndMerge({}, current)
  if (!merged.ok) {
    return { ok: false, message: merged.error }
  }

  const cfg = merged.config
  const probeId = deps.probeId || randomBytes(6).toString('hex')
  const probeKey = `image-history/.catimation-probe-${probeId}.png`
  const probeUrl = buildCustomCosObjectUrl(cfg, probeKey)
  const startedAt = Date.now()

  const cos = deps.createCos
    ? deps.createCos({
        SecretId: cfg.secretId,
        SecretKey: cfg.secretKey,
        Protocol: 'https:',
        Timeout: TEST_PUT_TIMEOUT_MS,
      })
    : new (COS as any)({
        SecretId: cfg.secretId,
        SecretKey: cfg.secretKey,
        Protocol: 'https:',
        Timeout: TEST_PUT_TIMEOUT_MS,
      })

  // 1. PutObject
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error(`COS 上传超时 (${TEST_PUT_TIMEOUT_MS}ms)`))
      }, TEST_PUT_TIMEOUT_MS)
      timer.unref?.()

      cos.putObject(
        {
          Bucket: cfg.bucket,
          Region: cfg.region,
          Key: probeKey,
          Body: PROBE_PNG_BYTES,
          ContentType: 'image/png',
        },
        (err: any) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (err) {
            reject(err)
            return
          }
          resolve()
        },
      )
    })
  } catch (err) {
    return {
      ok: false,
      message: `上传测试失败：${describeCosError(err)}`,
      latencyMs: Date.now() - startedAt,
    }
  }

  // 2. Public HTTP GET verification
  const fetchImpl = deps.fetchImpl ?? fetch
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error('GET timeout')), TEST_GET_TIMEOUT_MS)
    timer.unref?.()
    let res: Response
    try {
      res = await fetchImpl(probeUrl, { method: 'GET', signal: ctrl.signal })
    } finally {
      clearTimeout(timer)
    }
    if (!res.ok) {
      if (res.status === 403) {
        return {
          ok: false,
          url: probeUrl,
          latencyMs: Date.now() - startedAt,
          message:
            '上传成功，但公网匿名读取返回 HTTP 403。请在腾讯云 COS 控制台将桶（或 image-history/*）配置为「公有读私有写」，否则上游模型无法访问素材链接。',
        }
      }
      return {
        ok: false,
        url: probeUrl,
        latencyMs: Date.now() - startedAt,
        message: `上传成功，但公网读取失败（HTTP ${res.status}），请检查访问域名与桶读取权限。`,
      }
    }
  } catch (err) {
    return {
      ok: false,
      url: probeUrl,
      latencyMs: Date.now() - startedAt,
      message: `上传成功，但公网读取探测失败：${err instanceof Error ? err.message : String(err)}`,
    }
  }

  // 3. Best-effort delete cleanup (do NOT fail when write-only CAM user lacks DeleteObject)
  let cleanupSkipped = false
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error('deleteObject timeout'))
      }, TEST_DELETE_TIMEOUT_MS)
      timer.unref?.()

      cos.deleteObject(
        {
          Bucket: cfg.bucket,
          Region: cfg.region,
          Key: probeKey,
        },
        (err: any) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (err) {
            reject(err)
            return
          }
          resolve()
        },
      )
    })
  } catch {
    cleanupSkipped = true
  }

  const latencyMs = Date.now() - startedAt
  return {
    ok: true,
    url: probeUrl,
    latencyMs,
    cleanupSkipped,
    message: cleanupSkipped
      ? `连接测试通过（${latencyMs}ms）：已验证上传与公网读取可用（当前密钥无删除权限，已跳过探针文件清理）`
      : `连接测试通过（${latencyMs}ms）：已验证上传、公网读取与自动清理均可用`,
  }
}

/** 仅单测用: 清空内存状态与落盘路径, 并通知下游客户端清掉缓存实例。 */
export function resetCustomAssetCosForTests(): void {
  binFilePath = null
  storageAdapter = null
  stored = undefined
  inMemoryFallback = null
  diskQueue = Promise.resolve()
  initPromise = null
  notifyInvalidated()
}
