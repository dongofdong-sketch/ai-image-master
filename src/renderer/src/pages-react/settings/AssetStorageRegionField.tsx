import { useEffect, useState } from 'react'
import {
  DEFAULT_ASSET_STORAGE_REGION,
  normalizeAssetStorageRegion,
  type AssetStorageRegion,
  type CustomAssetCosConfigInput,
  type CustomAssetCosPublicState,
  type CustomAssetCosTestResult,
} from '../../../../shared/assetStorageRegion'
import { useToastStore } from '../../stores'

interface StorageOption {
  id: AssetStorageRegion
  title: string
  subtitle: string
  detail: string
}

const STORAGE_OPTIONS: readonly StorageOption[] = [
  {
    id: 'cos-cn',
    title: '国内存储桶（默认）',
    subtitle: '腾讯云 COS · 国内更快 · 含内容审核',
    detail:
      '新上传的历史图片、视频/音频中转、视频封面与插件/技能商城走国内腾讯云 COS（独立审核目录）；国内直连速度快，图片经腾讯云自动合规审核（命中违规会被自动冻结隐藏）。',
  },
  {
    id: 'r2-global',
    title: '国外存储桶',
    subtitle: 'Cloudflare R2 · 海外加速 · 无国内审核',
    detail:
      '新上传的历史图片、视频/音频中转、视频封面与插件/技能商城切至 Cloudflare R2（assets.catimation.com）；走全球边缘网络且不经国内机审冻结，适合海外网络或易被国内审核误杀的创作场景（部分国内网络直连可能略慢）。',
  },
  {
    id: 'cos-custom',
    title: '自定义腾讯云 COS',
    subtitle: '自有 COS 桶 · 直传不排队 · 独立加密保存',
    detail:
      '新上传的历史图片、视频/音频中转与视频封面直传至您自己的腾讯云 COS 存储桶（需公有读私有写）；技能与插件商城仍走官方国内目录。密钥经系统安全存储独立加密保存，不影响底部 MPS（分镜切图 / 智能去字幕）配置。',
  },
] as const

const EMPTY_CUSTOM_STATE: CustomAssetCosPublicState = {
  configured: false,
  source: 'none',
  hasSecretKey: false,
  bucket: '',
  region: '',
  publicBaseUrl: '',
  enableCiThumbs: false,
}

interface CosStorageBridge {
  getAssetStorageRegion?: () => Promise<{ region?: unknown }>
  setAssetStorageRegion?: (
    region: AssetStorageRegion,
  ) => Promise<
    | { ok: true; changed: boolean; region: AssetStorageRegion }
    | { ok: false; error: string }
  >
  getCustomConfig?: () => Promise<CustomAssetCosPublicState>
  setCustomConfig?: (
    input: CustomAssetCosConfigInput,
  ) => Promise<
    | { ok: true; state: CustomAssetCosPublicState; persistedToDisk: boolean }
    | { ok: false; error: string }
  >
  clearCustomConfig?: () => Promise<
    | { ok: true; state: CustomAssetCosPublicState; region: AssetStorageRegion }
    | { ok: false; error: string; region?: AssetStorageRegion }
  >
  testCustomConfig?: (input?: CustomAssetCosConfigInput) => Promise<CustomAssetCosTestResult>
}

function getCosStorageBridge(): CosStorageBridge | undefined {
  return (window as { electronAPI?: { cos?: CosStorageBridge } }).electronAPI?.cos
}

export function AssetStorageRegionField() {
  const addToast = useToastStore((s) => s.addToast)
  const [region, setRegion] = useState<AssetStorageRegion>(DEFAULT_ASSET_STORAGE_REGION)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)

  const [customState, setCustomState] = useState<CustomAssetCosPublicState>(EMPTY_CUSTOM_STATE)
  const [customPanelOpen, setCustomPanelOpen] = useState(false)
  const [secretId, setSecretId] = useState('')
  const [secretKey, setSecretKey] = useState('')
  const [bucket, setBucket] = useState('')
  const [cosRegion, setCosRegion] = useState('ap-beijing')
  const [publicBaseUrl, setPublicBaseUrl] = useState('')
  const [enableCiThumbs, setEnableCiThumbs] = useState(false)
  const [testFeedback, setTestFeedback] = useState<{ ok: boolean; message: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    const bridge = getCosStorageBridge()
    bridge?.getAssetStorageRegion?.()
      .then((res) => {
        if (!cancelled && res) {
          const normalized = normalizeAssetStorageRegion(res.region)
          setRegion(normalized)
          if (normalized === 'cos-custom') setCustomPanelOpen(true)
        }
      })
      .catch(() => {
        // 读不到时保持默认国内线路, 不阻断设置页展示
      })

    bridge?.getCustomConfig?.()
      .then((state) => {
        if (!cancelled && state) {
          setCustomState(state)
          if (state.bucket) setBucket(state.bucket)
          if (state.region) setCosRegion(state.region)
          setPublicBaseUrl(state.publicBaseUrl || '')
          setEnableCiThumbs(state.enableCiThumbs === true)
        }
      })
      .catch(() => {
        // 读不到时保持未配置态
      })

    return () => {
      cancelled = true
    }
  }, [])

  const buildFormPayload = (): CustomAssetCosConfigInput => ({
    ...(secretId.trim() ? { secretId: secretId.trim() } : {}),
    ...(secretKey.trim() ? { secretKey: secretKey.trim() } : {}),
    bucket: bucket.trim(),
    region: cosRegion.trim(),
    publicBaseUrl: publicBaseUrl.trim(),
    enableCiThumbs,
  })

  const switchRegion = async (next: AssetStorageRegion) => {
    const bridge = getCosStorageBridge()
    if (!bridge?.setAssetStorageRegion) {
      setRegion(next)
      return true
    }
    const res = await bridge.setAssetStorageRegion(next)
    if (res && res.ok) {
      setRegion(res.region)
      const toastMsg =
        res.region === 'cos-cn'
          ? '已切换为国内存储桶（腾讯云 COS），后续上传与商城即刻生效'
          : res.region === 'r2-global'
            ? '已切换为国外存储桶（Cloudflare R2），后续上传与商城即刻生效'
            : '已切换为自定义腾讯云 COS，后续素材上传即刻生效'
      addToast({ message: toastMsg, type: 'success' })
      return true
    }
    addToast({
      message: `存储桶切换失败: ${(res as { error?: string })?.error ?? '未知错误'}`,
      type: 'error',
    })
    return false
  }

  const handleSelect = async (next: AssetStorageRegion) => {
    if (saving || testing) return
    if (next === 'cos-custom') {
      setCustomPanelOpen(true)
      // 尚未保存自定义 COS 配置时，先展开配置表单，避免在填表期间把后台上传切到未配置线路
      if (!customState.configured) return
      if (region === 'cos-custom') return
    } else {
      setCustomPanelOpen(false)
      if (next === region) return
    }

    setSaving(true)
    try {
      await switchRegion(next)
    } catch (err) {
      addToast({
        message: `存储桶切换失败: ${err instanceof Error ? err.message : String(err)}`,
        type: 'error',
      })
    } finally {
      setSaving(false)
    }
  }

  const handleTestCustom = async () => {
    if (saving || testing) return
    const bridge = getCosStorageBridge()
    if (!bridge?.testCustomConfig) return
    setTesting(true)
    setTestFeedback(null)
    try {
      const res = await bridge.testCustomConfig(buildFormPayload())
      setTestFeedback({ ok: res.ok, message: res.message })
      addToast({ message: res.message, type: res.ok ? 'success' : 'error' })
    } catch (err) {
      const msg = `连接测试失败: ${err instanceof Error ? err.message : String(err)}`
      setTestFeedback({ ok: false, message: msg })
      addToast({ message: msg, type: 'error' })
    } finally {
      setTesting(false)
    }
  }

  const handleSaveAndActivateCustom = async () => {
    if (saving || testing) return
    const bridge = getCosStorageBridge()
    if (!bridge?.setCustomConfig) return
    setSaving(true)
    setTestFeedback(null)
    try {
      const saveRes = await bridge.setCustomConfig(buildFormPayload())
      if (!saveRes.ok) {
        addToast({ message: saveRes.error, type: 'error' })
        return
      }
      setCustomState(saveRes.state)
      setSecretId('')
      setSecretKey('')
      setBucket(saveRes.state.bucket)
      setCosRegion(saveRes.state.region)
      setPublicBaseUrl(saveRes.state.publicBaseUrl)
      setEnableCiThumbs(saveRes.state.enableCiThumbs)

      if (region !== 'cos-custom') {
        const switched = await switchRegion('cos-custom')
        if (!switched) return
      } else {
        addToast({
          message: saveRes.persistedToDisk
            ? '自定义腾讯云 COS 配置已加密保存并生效'
            : '自定义腾讯云 COS 配置已生效（系统密钥链暂不可用，仅本次会话有效）',
          type: 'success',
        })
      }
    } catch (err) {
      addToast({
        message: `保存失败: ${err instanceof Error ? err.message : String(err)}`,
        type: 'error',
      })
    } finally {
      setSaving(false)
    }
  }

  const handleClearCustom = async () => {
    if (saving || testing) return
    const bridge = getCosStorageBridge()
    if (!bridge?.clearCustomConfig) return
    setSaving(true)
    setTestFeedback(null)
    try {
      const res = await bridge.clearCustomConfig()
      if (!res.ok) {
        addToast({ message: `清除失败: ${res.error}`, type: 'error' })
        return
      }
      setCustomState(res.state)
      setSecretId('')
      setSecretKey('')
      setBucket(res.state.bucket)
      setCosRegion(res.state.region || 'ap-beijing')
      setPublicBaseUrl(res.state.publicBaseUrl)
      setEnableCiThumbs(res.state.enableCiThumbs)
      if (res.region) {
        setRegion(normalizeAssetStorageRegion(res.region))
      }
      setCustomPanelOpen(false)
      addToast({ message: '已清除自定义 COS 配置并切回国内存储桶', type: 'success' })
    } catch (err) {
      addToast({
        message: `清除失败: ${err instanceof Error ? err.message : String(err)}`,
        type: 'error',
      })
    } finally {
      setSaving(false)
    }
  }

  const activeOption = STORAGE_OPTIONS.find((o) => o.id === region) ?? STORAGE_OPTIONS[0]
  const showCustomForm = region === 'cos-custom' || customPanelOpen
  const busy = saving || testing

  return (
    <div className="pt-3 border-t border-zinc-800 space-y-2.5" data-testid="asset-storage-region-field">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-bold text-zinc-200 uppercase tracking-tight">
          素材与商城存储桶线路
        </span>
        <span className="text-[11px] text-zinc-500">点击即生效 · 已有历史链接不受影响</span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3" role="radiogroup" aria-label="素材与商城存储桶线路">
        {STORAGE_OPTIONS.map((opt) => {
          const isActive = opt.id === region
          const isDraftCustom = opt.id === 'cos-custom' && customPanelOpen && !isActive
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={isActive}
              disabled={busy}
              onClick={() => handleSelect(opt.id)}
              className={`p-3 border-2 rounded text-left transition-all text-sm disabled:opacity-60 ${
                isActive
                  ? 'border-cyberpunk-yellow bg-cyberpunk-yellow/10 text-cyberpunk-yellow'
                  : isDraftCustom
                    ? 'border-cyan-500/70 bg-cyan-500/10 text-cyan-200'
                    : 'border-zinc-700 bg-zinc-900 text-gray-400 hover:border-zinc-500'
              }`}
            >
              <div className="font-semibold truncate">{opt.title}</div>
              <div className="text-xs mt-1 opacity-75 truncate">{opt.subtitle}</div>
            </button>
          )
        })}
      </div>

      {showCustomForm && (
        <div
          className="bg-zinc-900/80 border border-zinc-700 rounded p-3 space-y-2.5"
          data-testid="custom-cos-config-panel"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-white">自定义腾讯云 COS 桶配置</span>
            <span
              className={`text-[11px] ${
                customState.configured ? 'text-green-400' : 'text-amber-400'
              }`}
            >
              {customState.configured
                ? `已配置（${
                    customState.source === 'env'
                      ? '环境变量'
                      : customState.source === 'memory'
                        ? '仅本次会话'
                        : '已加密保存'
                  }${customState.secretIdMasked ? ` · ${customState.secretIdMasked}` : ''}）`
                : '请先填好配置并点击「保存并启用」'}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <input
              aria-label="自定义 COS SecretId"
              value={secretId}
              onChange={(e) => setSecretId(e.target.value)}
              placeholder={
                customState.secretIdMasked
                  ? `已保存 (${customState.secretIdMasked})，留空保持不变`
                  : 'SecretId（AKID 开头）'
              }
              disabled={busy}
              className="bg-zinc-800 border border-zinc-600 text-white text-xs px-2.5 py-2 rounded disabled:opacity-60"
            />
            <input
              aria-label="自定义 COS SecretKey"
              type="password"
              value={secretKey}
              onChange={(e) => setSecretKey(e.target.value)}
              placeholder={customState.hasSecretKey ? 'SecretKey 已保存，留空保持不变' : 'SecretKey'}
              disabled={busy}
              className="bg-zinc-800 border border-zinc-600 text-white text-xs px-2.5 py-2 rounded disabled:opacity-60"
            />
            <input
              aria-label="自定义 COS Bucket"
              value={bucket}
              onChange={(e) => setBucket(e.target.value)}
              placeholder="Bucket（含 APPID，如 my-bucket-1250000000）"
              disabled={busy}
              className="bg-zinc-800 border border-zinc-600 text-white text-xs px-2.5 py-2 rounded disabled:opacity-60"
            />
            <input
              aria-label="自定义 COS Region"
              value={cosRegion}
              onChange={(e) => setCosRegion(e.target.value)}
              placeholder="Region（如 ap-beijing / ap-guangzhou）"
              disabled={busy}
              className="bg-zinc-800 border border-zinc-600 text-white text-xs px-2.5 py-2 rounded disabled:opacity-60"
            />
          </div>

          <input
            aria-label="自定义访问域名"
            value={publicBaseUrl}
            onChange={(e) => setPublicBaseUrl(e.target.value)}
            placeholder="自定义公网访问域名（可选，留空默认使用 https://<Bucket>.cos.<Region>.myqcloud.com）"
            disabled={busy}
            className="w-full bg-zinc-800 border border-zinc-600 text-white text-xs px-2.5 py-2 rounded disabled:opacity-60"
          />

          <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={enableCiThumbs}
              onChange={(e) => setEnableCiThumbs(e.target.checked)}
              disabled={busy}
              className="accent-cyberpunk-yellow"
            />
            <span>目标桶已开通腾讯云数据万象（CI）持久化缩略图（普通桶保持关闭即可）</span>
          </label>

          {testFeedback && (
            <div
              role="status"
              className={`text-xs rounded px-2.5 py-2 border ${
                testFeedback.ok
                  ? 'bg-green-950/50 border-green-700/70 text-green-300'
                  : 'bg-red-950/50 border-red-700/70 text-red-300'
              }`}
            >
              {testFeedback.message}
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleTestCustom}
              disabled={busy}
              className="px-3 py-1.5 bg-zinc-800 border border-zinc-600 hover:border-cyan-400 text-zinc-200 text-xs font-semibold rounded transition-colors disabled:opacity-50"
            >
              {testing ? '测试中...' : '🔌 测试连接'}
            </button>
            <button
              type="button"
              onClick={handleSaveAndActivateCustom}
              disabled={busy}
              className="flex-1 px-3 py-1.5 bg-cyberpunk-yellow hover:opacity-90 text-cyberpunk-black text-xs font-bold rounded transition-all disabled:opacity-50"
            >
              {saving ? '保存中...' : region === 'cos-custom' ? '💾 保存自定义 COS 配置' : '✅ 保存并启用自定义 COS'}
            </button>
            {customState.configured && customState.source !== 'env' && (
              <button
                type="button"
                onClick={handleClearCustom}
                disabled={busy}
                className="px-3 py-1.5 border border-zinc-600 text-zinc-300 hover:border-red-400 hover:text-red-300 text-xs font-semibold rounded transition-colors disabled:opacity-50"
              >
                清除配置
              </button>
            )}
          </div>

          <p className="text-[11px] text-zinc-500 leading-relaxed">
            桶权限建议：将桶（或 <code className="text-zinc-400">image-history/*</code>）设为「公有读私有写」以供上游视频/生图模型拉取；CAM 子账号仅需上传权限（PutObject / 分片上传），无需 DeleteObject 与 MPS 权限。
          </p>
        </div>
      )}

      <div className="text-xs text-zinc-400 leading-relaxed bg-zinc-900/70 border border-zinc-800 rounded p-2.5 space-y-1">
        <div>
          <span className="text-cyberpunk-yellow font-semibold">当前生效：</span>
          {activeOption.detail}
          {region === 'cos-custom' && customState.bucket && (
            <span className="text-zinc-300">
              {' '}（当前桶：<code className="text-cyberpunk-yellow">{customState.bucket}</code> · {customState.region}）
            </span>
          )}
        </div>
        <div className="text-zinc-500">
          切换说明：国内（COS）加载快但经自动内容审核；国外（R2）不经国内审核冻结、适合海外或防误杀场景；自定义（COS）直传自有桶且独立加密保存密钥。切换仅影响后续新上传内容，已生成的历史记录保持原链接可读。
        </div>
      </div>
    </div>
  )
}
