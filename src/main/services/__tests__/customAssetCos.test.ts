// @vitest-environment node

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildCustomCosObjectUrl,
  isLikelyValidCosSecretId,
  isValidCosBucketName,
  isValidCosRegion,
  maskCosSecretId,
  normalizeCustomCosPublicBaseUrl,
} from '../../../shared/assetStorageRegion'
import {
  CUSTOM_ASSET_COS_FILENAME,
  clearCustomAssetCosConfig,
  getCustomAssetCosConfig,
  getCustomAssetCosPublicState,
  initCustomAssetCos,
  onCustomAssetCosInvalidated,
  resetCustomAssetCosForTests,
  setCustomAssetCosConfig,
  testCustomAssetCosConfig,
  type SafeStorageAdapter,
} from '../customAssetCos'

const SAMPLE_SID = 'AKIDcustomtest0123456789abcd'
const SAMPLE_SKEY = 'test-secret-key-never-exposed-0001'
const SAMPLE_BUCKET = 'my-studio-media-1398258558'
const SAMPLE_REGION = 'ap-beijing'

function makeFakeSafeStorage(opts?: {
  available?: boolean
  shouldReEncrypt?: boolean
}): SafeStorageAdapter & {
  encryptCalls: number
  decryptCalls: number
} {
  let available = opts?.available ?? true
  let shouldReEncrypt = opts?.shouldReEncrypt ?? false
  const adapter = {
    encryptCalls: 0,
    decryptCalls: 0,
    isAsyncEncryptionAvailable: vi.fn(async () => available),
    encryptStringAsync: vi.fn(async (plain: string) => {
      adapter.encryptCalls += 1
      return Buffer.from(`enc:${plain}`, 'utf8')
    }),
    decryptStringAsync: vi.fn(async (buf: Buffer) => {
      adapter.decryptCalls += 1
      const raw = buf.toString('utf8')
      if (!raw.startsWith('enc:')) throw new Error('corrupt ciphertext')
      return {
        result: raw.slice(4),
        shouldReEncrypt,
      }
    }),
  }
  return adapter
}

describe('customAssetCos', () => {
  let tmpDir: string
  const envKeys = [
    'CATIMATION_CUSTOM_COS_SECRET_ID',
    'CATIMATION_CUSTOM_COS_SECRET_KEY',
    'CATIMATION_CUSTOM_COS_BUCKET',
    'CATIMATION_CUSTOM_COS_REGION',
    'CATIMATION_CUSTOM_COS_PUBLIC_BASE_URL',
    'CATIMATION_CUSTOM_COS_ENABLE_CI_THUMBS',
  ] as const

  beforeEach(async () => {
    resetCustomAssetCosForTests()
    for (const k of envKeys) delete process.env[k]
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'custom-asset-cos-'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    resetCustomAssetCosForTests()
    for (const k of envKeys) delete process.env[k]
    vi.restoreAllMocks()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('validates COS field formats and builds canonical object URLs', () => {
    expect(isLikelyValidCosSecretId(SAMPLE_SID)).toBe(true)
    expect(isLikelyValidCosSecretId('sk-openai-1234567890123456')).toBe(false)
    expect(isLikelyValidCosSecretId('AKIDshort')).toBe(false)

    expect(isValidCosBucketName(SAMPLE_BUCKET)).toBe(true)
    expect(isValidCosBucketName('a-1250000000')).toBe(true)
    expect(isValidCosBucketName('NoUpperCase-1250000000')).toBe(false)
    expect(isValidCosBucketName('missing-appid')).toBe(false)

    expect(isValidCosRegion('ap-beijing')).toBe(true)
    expect(isValidCosRegion('na-siliconvalley')).toBe(true)
    expect(isValidCosRegion('AP-BEIJING')).toBe(false)
    expect(isValidCosRegion('beijing')).toBe(false)

    expect(maskCosSecretId(SAMPLE_SID)).toBe('AKID****')
    expect(maskCosSecretId('short')).toBe('****')
    expect(maskCosSecretId('')).toBeUndefined()

    expect(normalizeCustomCosPublicBaseUrl('')).toEqual({ ok: true, url: '' })
    expect(normalizeCustomCosPublicBaseUrl('https://cdn.example.com/media/')).toEqual({
      ok: true,
      url: 'https://cdn.example.com/media',
    })
    expect(normalizeCustomCosPublicBaseUrl('http://cdn.example.com').ok).toBe(false)
    expect(normalizeCustomCosPublicBaseUrl('https://cdn.example.com?a=1').ok).toBe(false)
    expect(normalizeCustomCosPublicBaseUrl('https://user:pass@cdn.example.com').ok).toBe(false)

    expect(
      buildCustomCosObjectUrl(
        { bucket: SAMPLE_BUCKET, region: SAMPLE_REGION },
        '/image-history/2026/12/07/a.png',
      ),
    ).toBe(`https://${SAMPLE_BUCKET}.cos.${SAMPLE_REGION}.myqcloud.com/image-history/2026/12/07/a.png`)

    expect(
      buildCustomCosObjectUrl(
        { bucket: SAMPLE_BUCKET, region: SAMPLE_REGION, publicBaseUrl: 'https://cdn.example.com/' },
        'image-history/2026/12/07/a.png',
      ),
    ).toBe('https://cdn.example.com/image-history/2026/12/07/a.png')
  })

  it('encrypts credentials with safeStorage, persists across restarts, masks public state, and preserves keys on partial edits', async () => {
    const storage = makeFakeSafeStorage()
    await initCustomAssetCos(tmpDir, storage)

    expect(getCustomAssetCosConfig()).toBeNull()
    expect(getCustomAssetCosPublicState()).toEqual({
      configured: false,
      source: 'none',
      hasSecretKey: false,
      bucket: '',
      region: '',
      publicBaseUrl: '',
      enableCiThumbs: false,
    })

    const invalidated = vi.fn()
    const unsub = onCustomAssetCosInvalidated(invalidated)

    const saved = await setCustomAssetCosConfig({
      secretId: SAMPLE_SID,
      secretKey: SAMPLE_SKEY,
      bucket: SAMPLE_BUCKET,
      region: SAMPLE_REGION,
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) throw new Error('expected ok')
    expect(saved.persistedToDisk).toBe(true)
    expect(invalidated).toHaveBeenCalledTimes(1)

    // Public state MUST mask secretId and NEVER leak secretKey
    expect(saved.state).toEqual({
      configured: true,
      source: 'store',
      secretIdMasked: 'AKID****',
      hasSecretKey: true,
      bucket: SAMPLE_BUCKET,
      region: SAMPLE_REGION,
      publicBaseUrl: '',
      enableCiThumbs: false,
    })
    expect(JSON.stringify(saved.state)).not.toContain(SAMPLE_SKEY)
    expect(JSON.stringify(saved.state)).not.toContain(SAMPLE_SID)

    // File on disk is encrypted (starts with enc:)
    const rawDisk = await fs.readFile(path.join(tmpDir, CUSTOM_ASSET_COS_FILENAME), 'utf8')
    expect(rawDisk.startsWith('enc:')).toBe(true)

    // Partial edit without re-entering secretId / secretKey keeps saved keys intact
    const updated = await setCustomAssetCosConfig({
      bucket: 'other-media-1398258558',
      region: 'ap-shanghai',
      publicBaseUrl: 'https://img.example.com/',
      enableCiThumbs: true,
    })
    expect(updated.ok).toBe(true)
    expect(getCustomAssetCosConfig()).toEqual({
      secretId: SAMPLE_SID,
      secretKey: SAMPLE_SKEY,
      bucket: 'other-media-1398258558',
      region: 'ap-shanghai',
      publicBaseUrl: 'https://img.example.com',
      enableCiThumbs: true,
    })

    // Simulate process restart with shouldReEncrypt=true
    unsub()
    resetCustomAssetCosForTests()
    expect(getCustomAssetCosConfig()).toBeNull()

    const storage2 = makeFakeSafeStorage({ shouldReEncrypt: true })
    await initCustomAssetCos(tmpDir, storage2)
    expect(getCustomAssetCosConfig()).toEqual({
      secretId: SAMPLE_SID,
      secretKey: SAMPLE_SKEY,
      bucket: 'other-media-1398258558',
      region: 'ap-shanghai',
      publicBaseUrl: 'https://img.example.com',
      enableCiThumbs: true,
    })

    // Clearing deletes disk file and resets state
    const cleared = await clearCustomAssetCosConfig()
    expect(cleared.ok).toBe(true)
    expect(getCustomAssetCosConfig()).toBeNull()
    await expect(fs.stat(path.join(tmpDir, CUSTOM_ASSET_COS_FILENAME))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('falls back to in-memory only when safeStorage is unavailable and never writes plaintext to disk', async () => {
    const storage = makeFakeSafeStorage({ available: false })
    await initCustomAssetCos(tmpDir, storage)

    const res = await setCustomAssetCosConfig({
      secretId: SAMPLE_SID,
      secretKey: SAMPLE_SKEY,
      bucket: SAMPLE_BUCKET,
      region: SAMPLE_REGION,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('expected ok')
    expect(res.persistedToDisk).toBe(false)
    expect(res.state.source).toBe('memory')
    expect(getCustomAssetCosConfig()?.bucket).toBe(SAMPLE_BUCKET)

    await expect(fs.stat(path.join(tmpDir, CUSTOM_ASSET_COS_FILENAME))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('rejects invalid input fields without mutating stored config', async () => {
    const storage = makeFakeSafeStorage()
    await initCustomAssetCos(tmpDir, storage)

    expect(
      (await setCustomAssetCosConfig({ secretId: 'bad', secretKey: 'k', bucket: SAMPLE_BUCKET, region: SAMPLE_REGION }))
        .ok,
    ).toBe(false)
    expect(
      (await setCustomAssetCosConfig({ secretId: SAMPLE_SID, secretKey: '', bucket: SAMPLE_BUCKET, region: SAMPLE_REGION }))
        .ok,
    ).toBe(false)
    expect(
      (await setCustomAssetCosConfig({ secretId: SAMPLE_SID, secretKey: SAMPLE_SKEY, bucket: 'invalid', region: SAMPLE_REGION }))
        .ok,
    ).toBe(false)
    expect(
      (await setCustomAssetCosConfig({ secretId: SAMPLE_SID, secretKey: SAMPLE_SKEY, bucket: SAMPLE_BUCKET, region: 'invalid' }))
        .ok,
    ).toBe(false)
    expect(
      (
        await setCustomAssetCosConfig({
          secretId: SAMPLE_SID,
          secretKey: SAMPLE_SKEY,
          bucket: SAMPLE_BUCKET,
          region: SAMPLE_REGION,
          publicBaseUrl: 'http://insecure.example.com',
        })
      ).ok,
    ).toBe(false)
    expect(getCustomAssetCosConfig()).toBeNull()
  })

  it('supports environment-variable fallback when no store config exists', async () => {
    const storage = makeFakeSafeStorage()
    await initCustomAssetCos(tmpDir, storage)

    process.env.CATIMATION_CUSTOM_COS_SECRET_ID = SAMPLE_SID
    process.env.CATIMATION_CUSTOM_COS_SECRET_KEY = SAMPLE_SKEY
    process.env.CATIMATION_CUSTOM_COS_BUCKET = SAMPLE_BUCKET
    process.env.CATIMATION_CUSTOM_COS_REGION = SAMPLE_REGION
    process.env.CATIMATION_CUSTOM_COS_ENABLE_CI_THUMBS = 'true'

    expect(getCustomAssetCosConfig()).toEqual({
      secretId: SAMPLE_SID,
      secretKey: SAMPLE_SKEY,
      bucket: SAMPLE_BUCKET,
      region: SAMPLE_REGION,
      enableCiThumbs: true,
    })
    expect(getCustomAssetCosPublicState()).toMatchObject({
      configured: true,
      source: 'env',
      secretIdMasked: 'AKID****',
      hasSecretKey: true,
      bucket: SAMPLE_BUCKET,
      region: SAMPLE_REGION,
      enableCiThumbs: true,
    })
  })

  it('testCustomAssetCosConfig verifies PUT + public GET and tolerates 403 on DELETE for write-only CAM keys', async () => {
    const putObject = vi.fn((_p: any, cb: any) => cb(null))
    const deleteObject = vi.fn((_p: any, cb: any) =>
      cb({ code: 'AccessDenied', statusCode: 403, message: 'DeleteObject denied' }),
    )
    const fetchImpl = vi.fn(async () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 }))

    const res = await testCustomAssetCosConfig(
      {
        secretId: SAMPLE_SID,
        secretKey: SAMPLE_SKEY,
        bucket: SAMPLE_BUCKET,
        region: SAMPLE_REGION,
      },
      {
        createCos: () => ({ putObject, deleteObject }),
        fetchImpl: fetchImpl as unknown as typeof fetch,
        probeId: 'abc123',
      },
    )

    expect(res.ok).toBe(true)
    expect(res.cleanupSkipped).toBe(true)
    expect(res.url).toBe(
      `https://${SAMPLE_BUCKET}.cos.${SAMPLE_REGION}.myqcloud.com/image-history/.catimation-probe-abc123.png`,
    )
    expect(putObject).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledWith(res.url, expect.objectContaining({ method: 'GET' }))
    expect(deleteObject).toHaveBeenCalledTimes(1)
  })

  it('testCustomAssetCosConfig fails clearly when bucket is private (HTTP 403 on anonymous GET) or PUT fails', async () => {
    const putOk = vi.fn((_p: any, cb: any) => cb(null))
    const deleteOk = vi.fn((_p: any, cb: any) => cb(null))
    const fetch403 = vi.fn(async () => new Response('AccessDenied', { status: 403 }))

    const privateRes = await testCustomAssetCosConfig(
      {
        secretId: SAMPLE_SID,
        secretKey: SAMPLE_SKEY,
        bucket: SAMPLE_BUCKET,
        region: SAMPLE_REGION,
      },
      {
        createCos: () => ({ putObject: putOk, deleteObject: deleteOk }),
        fetchImpl: fetch403 as unknown as typeof fetch,
        probeId: 'priv01',
      },
    )
    expect(privateRes.ok).toBe(false)
    expect(privateRes.message).toContain('HTTP 403')
    expect(privateRes.message).toContain('公有读私有写')

    const putFail = vi.fn((_p: any, cb: any) =>
      cb({ code: 'InvalidAccessKeyId', statusCode: 403, message: 'bad akid' }),
    )
    const putErrRes = await testCustomAssetCosConfig(
      {
        secretId: SAMPLE_SID,
        secretKey: SAMPLE_SKEY,
        bucket: SAMPLE_BUCKET,
        region: SAMPLE_REGION,
      },
      {
        createCos: () => ({ putObject: putFail, deleteObject: deleteOk }),
        fetchImpl: fetch403 as unknown as typeof fetch,
      },
    )
    expect(putErrRes.ok).toBe(false)
    expect(putErrRes.message).toContain('InvalidAccessKeyId')
  })
})
