import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Settings from '../Settings.vue'
import { SettingsAPI, type GlobalSettings } from '../../services/api'
import { toast } from '@/shared/composables/useToast'

enableAutoUnmount(afterEach)

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
}))

vi.mock('@/composables/useTheme', () => ({
  useTheme: () => ({
    setTheme: vi.fn(),
    followSystemTheme: vi.fn(),
  }),
}))

vi.mock('@/shared/composables/useToast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}))

vi.mock('@/utils/logger', () => ({
  getLogger: () => ({
    configure: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('../../services/api', () => ({
  SettingsAPI: {
    loadSettings: vi.fn(),
    saveSettings: vi.fn(),
    getSSHAlgorithmOptions: vi.fn(),
  },
}))

describe('Settings.vue 程序运行日志设置', () => {
  const baseSettings = {
    id: 1,
    connectTimeout: '10s',
    commandTimeout: '30s',
    storageRoot: './netWeaverGoData',
    errorMode: 'pause',
    suspendTimeoutSec: 300,
    debug: false,
    verbose: false,
    logRetentionDays: 0,
    logMaxArchiveSizeMB: 0,
    theme: 'system',
    sshAlgorithms: {
      presetMode: 'compatible',
      ciphers: [],
      keyExchanges: [],
      macs: [],
      hostKeyAlgorithms: [],
    },
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(SettingsAPI.loadSettings).mockResolvedValue(baseSettings as unknown as GlobalSettings)
    vi.mocked(SettingsAPI.saveSettings).mockResolvedValue(undefined)
    vi.mocked(SettingsAPI.getSSHAlgorithmOptions).mockResolvedValue({
      ciphers: [],
      keyExchanges: [],
      macs: [],
      hostKeyAlgorithms: [],
    })
  })

  it('渲染程序运行日志说明，并保留 0 值（永久保留 / 不限制）不被回退为默认值', async () => {
    const wrapper = mount(Settings, {
      global: {
        stubs: {
          RuntimeConfigPanel: true,
          TopologyCommandConfig: true,
          RiskCommandPanel: true,
          HelpTip: true,
        },
      },
    })

    await flushPromises()

    expect(wrapper.text()).toContain('程序运行日志')
    expect(wrapper.text()).toContain('不包含任务执行的设备回显与业务信息日志')

    const numberInputs = wrapper.findAll('input[type="number"]')
    // [0] suspendTimeoutSec, [1] logRetentionDays, [2] logMaxArchiveSizeMB
    expect(numberInputs.length).toBeGreaterThanOrEqual(3)
    expect((numberInputs[1]!.element as HTMLInputElement).value).toBe('0')
    expect((numberInputs[2]!.element as HTMLInputElement).value).toBe('0')

    await numberInputs[1]!.setValue('14')
    await numberInputs[2]!.setValue('500')

    const saveBtn = wrapper.findAll('button').find((b) => b.text().trim() === '保存设置')
    expect(saveBtn).toBeDefined()
    await saveBtn!.trigger('click')
    await flushPromises()

    expect(SettingsAPI.saveSettings).toHaveBeenCalledTimes(1)
    const savedPayload = vi.mocked(SettingsAPI.saveSettings).mock.calls[0]![0] as unknown as {
      logRetentionDays: number
      logMaxArchiveSizeMB: number
    }
    expect(savedPayload.logRetentionDays).toBe(14)
    expect(savedPayload.logMaxArchiveSizeMB).toBe(500)
    expect(toast.success).toHaveBeenCalledWith('设置已保存')
  })
})
