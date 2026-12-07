// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { AssetStorageRegionField } from '../AssetStorageRegionField'

describe('AssetStorageRegionField', () => {
  beforeEach(() => {
    delete (window as any).electronAPI
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    delete (window as any).electronAPI
  })

  it('defaults to domestic COS CN and switches to overseas R2 via IPC', async () => {
    const getAssetStorageRegion = vi.fn(async () => ({ region: 'cos-cn' }))
    const setAssetStorageRegion = vi.fn(async (region: string) => ({
      ok: true as const,
      changed: true,
      region,
    }))
    ;(window as any).electronAPI = {
      cos: { getAssetStorageRegion, setAssetStorageRegion },
    }

    render(<AssetStorageRegionField />)

    const cnBtn = await screen.findByRole('radio', { name: /国内存储桶/ })
    const r2Btn = screen.getByRole('radio', { name: /国外存储桶/ })
    expect(cnBtn.getAttribute('aria-checked')).toBe('true')
    expect(r2Btn.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/经腾讯云自动合规审核/)).toBeTruthy()

    fireEvent.click(r2Btn)

    await waitFor(() => {
      expect(setAssetStorageRegion).toHaveBeenCalledWith('r2-global')
      expect(r2Btn.getAttribute('aria-checked')).toBe('true')
    })
    expect(cnBtn.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/assets\.catimation\.com/)).toBeTruthy()
  })

  it('hydrates persisted r2-global selection on mount', async () => {
    const getAssetStorageRegion = vi.fn(async () => ({ region: 'r2-global' }))
    ;(window as any).electronAPI = {
      cos: { getAssetStorageRegion },
    }

    render(<AssetStorageRegionField />)

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: /国外存储桶/ }).getAttribute('aria-checked')).toBe('true')
    })
  })

  it('opens custom COS form before activating when unconfigured, supports test + save-and-activate + clear', async () => {
    const getAssetStorageRegion = vi.fn(async () => ({ region: 'cos-cn' }))
    const setAssetStorageRegion = vi.fn(async (region: string) => ({
      ok: true as const,
      changed: true,
      region,
    }))
    const getCustomConfig = vi.fn(async () => ({
      configured: false,
      source: 'none' as const,
      hasSecretKey: false,
      bucket: '',
      region: '',
      publicBaseUrl: '',
      enableCiThumbs: false,
    }))
    const testCustomConfig = vi.fn(async () => ({
      ok: true,
      message: '连接测试通过（120ms）：已验证上传与公网读取可用',
      latencyMs: 120,
      cleanupSkipped: true,
    }))
    const setCustomConfig = vi.fn(async (input: any) => ({
      ok: true as const,
      persistedToDisk: true,
      state: {
        configured: true,
        source: 'store' as const,
        secretIdMasked: 'AKID****',
        hasSecretKey: true,
        bucket: input.bucket,
        region: input.region,
        publicBaseUrl: input.publicBaseUrl || '',
        enableCiThumbs: Boolean(input.enableCiThumbs),
      },
    }))
    const clearCustomConfig = vi.fn(async () => ({
      ok: true as const,
      region: 'cos-cn' as const,
      state: {
        configured: false,
        source: 'none' as const,
        hasSecretKey: false,
        bucket: '',
        region: '',
        publicBaseUrl: '',
        enableCiThumbs: false,
      },
    }))

    ;(window as any).electronAPI = {
      cos: {
        getAssetStorageRegion,
        setAssetStorageRegion,
        getCustomConfig,
        setCustomConfig,
        clearCustomConfig,
        testCustomConfig,
      },
    }

    render(<AssetStorageRegionField />)

    const customRadio = await screen.findByRole('radio', { name: /自定义腾讯云 COS/ })
    fireEvent.click(customRadio)

    // Unconfigured: form opens without switching backend region prematurely
    expect(screen.getByTestId('custom-cos-config-panel')).toBeTruthy()
    expect(setAssetStorageRegion).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('自定义 COS SecretId'), {
      target: { value: 'AKIDcustomtest0123456789abcd' },
    })
    fireEvent.change(screen.getByLabelText('自定义 COS SecretKey'), {
      target: { value: 'secret-key-test' },
    })
    fireEvent.change(screen.getByLabelText('自定义 COS Bucket'), {
      target: { value: 'my-studio-1398258558' },
    })
    fireEvent.change(screen.getByLabelText('自定义 COS Region'), {
      target: { value: 'ap-beijing' },
    })

    // Test connection before saving
    fireEvent.click(screen.getByRole('button', { name: /测试连接/ }))
    await waitFor(() => {
      expect(testCustomConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          secretId: 'AKIDcustomtest0123456789abcd',
          secretKey: 'secret-key-test',
          bucket: 'my-studio-1398258558',
          region: 'ap-beijing',
        }),
      )
      expect(screen.getByRole('status').textContent).toContain('连接测试通过')
    })

    // Save and activate
    fireEvent.click(screen.getByRole('button', { name: /保存并启用自定义 COS/ }))
    await waitFor(() => {
      expect(setCustomConfig).toHaveBeenCalledTimes(1)
      expect(setAssetStorageRegion).toHaveBeenCalledWith('cos-custom')
      expect(customRadio.getAttribute('aria-checked')).toBe('true')
    })
    // Secret inputs are cleared from DOM after saving
    expect((screen.getByLabelText('自定义 COS SecretId') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('自定义 COS SecretKey') as HTMLInputElement).value).toBe('')

    // Clear config reverts to cos-cn
    fireEvent.click(screen.getByRole('button', { name: /清除配置/ }))
    await waitFor(() => {
      expect(clearCustomConfig).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('radio', { name: /国内存储桶/ }).getAttribute('aria-checked')).toBe('true')
    })
  })

  it('hydrates persisted cos-custom selection and masked config on mount', async () => {
    const getAssetStorageRegion = vi.fn(async () => ({ region: 'cos-custom' }))
    const getCustomConfig = vi.fn(async () => ({
      configured: true,
      source: 'store' as const,
      secretIdMasked: 'AKID****',
      hasSecretKey: true,
      bucket: 'newapi-media-1398258558',
      region: 'ap-beijing',
      publicBaseUrl: '',
      enableCiThumbs: false,
    }))
    ;(window as any).electronAPI = {
      cos: { getAssetStorageRegion, getCustomConfig },
    }

    render(<AssetStorageRegionField />)

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: /自定义腾讯云 COS/ }).getAttribute('aria-checked')).toBe('true')
      expect(screen.getByText(/AKID\*\*\*\*/)).toBeTruthy()
      expect(screen.getByText(/newapi-media-1398258558/)).toBeTruthy()
    })
  })
})
