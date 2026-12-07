import type { PicOperations } from '../main/services/tencent/cosThumbRules'

/**
 * 资产与商城存储线路:
 * - `cos-cn`: 国内线路(腾讯云 COS `image-master-1345773498`, 默认), 新上传文件写入
 *   隔离前缀 `image-history/cn/` 配合数据万象自动增量审核与冻结, 旧 `image-history/`
 *   存量保持私有不暴露。
 * - `r2-global`: 国外线路(Cloudflare R2 `catimation-assets` → `assets.catimation.com`),
 *   全球边缘加速且不经过国内内容审核冻结。
 * - `cos-custom`: 自定义腾讯云 COS(用户自有桶与永久密钥), 仅路由素材/历史图/视频封面上传,
 *   不经过官方中转队列; 技能与插件商城仍走官方国内目录。
 */
export type AssetStorageRegion = 'cos-cn' | 'r2-global' | 'cos-custom'

export const DEFAULT_ASSET_STORAGE_REGION: AssetStorageRegion = 'cos-cn'

export const COS_CN_BUCKET = 'image-master-1345773498'
export const COS_CN_REGION = 'ap-guangzhou'
export const COS_CN_ISOLATED_PREFIX = 'image-history/cn/'

export function isValidAssetStorageRegion(raw: unknown): raw is AssetStorageRegion {
  return raw === 'cos-cn' || raw === 'r2-global' || raw === 'cos-custom'
}

export function normalizeAssetStorageRegion(raw: unknown): AssetStorageRegion {
  return isValidAssetStorageRegion(raw) ? raw : DEFAULT_ASSET_STORAGE_REGION
}

export interface CustomAssetCosConfig {
  secretId: string
  secretKey: string
  bucket: string
  region: string
  /** 可选自定义公网访问域名(例如 https://cdn.example.com, 不含末尾斜杠)。 */
  publicBaseUrl?: string
  /**
   * 目标桶是否已开通腾讯云数据万象(CI)「上传时持久化缩略图」能力。
   * 默认 false: 避免未开通数据万象的自定义桶每次上传都先因 Pic-Operations 失败再整包重传。
   */
  enableCiThumbs?: boolean
}

export interface CustomAssetCosConfigInput {
  secretId?: string
  secretKey?: string
  bucket?: string
  region?: string
  publicBaseUrl?: string
  enableCiThumbs?: boolean
}

export type CustomAssetCosSource = 'store' | 'env' | 'memory' | 'none'

/** 暴露给渲染进程的安全配置视图: 绝不返回明文 secretKey 或完整 secretId。 */
export interface CustomAssetCosPublicState {
  configured: boolean
  source: CustomAssetCosSource
  secretIdMasked?: string
  hasSecretKey: boolean
  bucket: string
  region: string
  publicBaseUrl: string
  enableCiThumbs: boolean
}

export interface CustomAssetCosTestResult {
  ok: boolean
  message: string
  url?: string
  latencyMs?: number
  /** 最小权限写入子账号常禁用 DeleteObject, 清理 403 不影响上传/公网读可用判定。 */
  cleanupSkipped?: boolean
}

const COS_BUCKET_RE = /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?-[0-9]{6,12}$/
const COS_REGION_RE = /^[a-z]{2,4}-[a-z0-9-]{2,32}$/

/** 腾讯云永久 SecretId 恒以 AKID 开头且总长 ≥ 20 (与 tencent/credentials.ts 一致)。 */
export function isLikelyValidCosSecretId(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  return trimmed.startsWith('AKID') && trimmed.length >= 20
}

/** 腾讯云 COS 桶名格式: `<name>-<appid>`, 全小写字母/数字/连字符, 总长 ≤ 63。 */
export function isValidCosBucketName(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  return trimmed.length <= 63 && COS_BUCKET_RE.test(trimmed)
}

/** 腾讯云 COS 地域标识格式, 如 `ap-beijing` / `ap-guangzhou` / `na-siliconvalley`。 */
export function isValidCosRegion(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  return COS_REGION_RE.test(raw.trim())
}

export function maskCosSecretId(id: string): string | undefined {
  const trimmed = id.trim()
  if (!trimmed) return undefined
  if (trimmed.length < 8) return '****'
  return `${trimmed.slice(0, 4)}****`
}

export type NormalizePublicBaseUrlResult =
  | { ok: true; url: string }
  | { ok: false; error: string }

/**
 * 校验并归一化可选的自定义公网访问域名:
 * - 留空视为使用 COS 默认访问域名 (`https://<bucket>.cos.<region>.myqcloud.com`);
 * - 非空时必须为合法 `https://` URL, 不含账号密码、query 与 hash, 去掉末尾斜杠。
 */
export function normalizeCustomCosPublicBaseUrl(raw: unknown): NormalizePublicBaseUrlResult {
  if (raw == null) return { ok: true, url: '' }
  if (typeof raw !== 'string') return { ok: false, error: '自定义访问域名必须是字符串' }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, url: '' }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: '自定义访问域名格式不正确，应为 https:// 开头的完整地址' }
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: '自定义访问域名必须使用 https:// 协议' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '自定义访问域名不能包含账号或密码' }
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: '自定义访问域名不能包含查询参数或锚点' }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return { ok: true, url: `${parsed.origin}${cleanPath}` }
}

/** 根据自定义 COS 配置与对象 Key 生成公开访问 URL。 */
export function buildCustomCosObjectUrl(
  cfg: Pick<CustomAssetCosConfig, 'bucket' | 'region' | 'publicBaseUrl'>,
  key: string,
): string {
  const cleanKey = key.replace(/^\/+/, '')
  const base = cfg.publicBaseUrl?.trim().replace(/\/+$/, '')
  if (base) return `${base}/${cleanKey}`
  return `https://${cfg.bucket}.cos.${cfg.region}.myqcloud.com/${cleanKey}`
}

/**
 * 国内 COS 桶写隔离前缀: 只对 `image-master-1345773498` 下以 `image-history/` 开头、
 * 且尚未带 `image-history/cn/` 的对象键插入 `cn/` 子目录。
 *
 * 为什么要这样做:
 * 1) SCF STS 临时票据授权范围是 `image-history/*`, `image-history/cn/*` 位于其内,
 *    无需改动云函数即可直接上传;
 * 2) 桶策略只对 `image-history/cn/*` 开放匿名 GetObject, 桶内原有 `image-history/2025..`
 *    历史存量继续保持私有(403), 彻底隔离二次封桶风险;
 * 3) 数据万象自动增量审核只需锁定 `image-history/cn/` 前缀。
 */
export function rewriteCosCnIsolatedKey(bucket: string, key: string): string {
  const clean = key.replace(/^\/+/, '')
  if (bucket !== COS_CN_BUCKET) return clean
  if (!clean.startsWith('image-history/')) return clean
  if (clean.startsWith(COS_CN_ISOLATED_PREFIX)) return clean
  return `${COS_CN_ISOLATED_PREFIX}${clean.slice('image-history/'.length)}`
}

/**
 * 同步重写数据万象 `Pic-Operations` 的目标 `fileid`, 让持久化缩略图同样落入
 * `image-history/cn/` 前缀, 与原图路径保持同目录约定。
 */
export function rewriteCosCnPicOperations(
  bucket: string,
  ops: PicOperations | undefined,
): PicOperations | undefined {
  if (!ops || bucket !== COS_CN_BUCKET) return ops
  return {
    ...ops,
    rules: ops.rules.map((rule) => ({
      ...rule,
      fileid: `/${rewriteCosCnIsolatedKey(bucket, rule.fileid)}`,
    })),
  }
}
