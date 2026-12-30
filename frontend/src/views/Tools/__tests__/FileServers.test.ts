import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import FileServers from '../FileServers.vue'
import { FileServerConfig } from '@/bindings/github.com/NetWeaverGo/core/internal/models/models'

enableAutoUnmount(afterEach)

const mocks = vi.hoisted(() => ({
  getDefaultHomeDir: vi.fn().mockResolvedValue('D:\\fileserver_root'),
  getServerConfig: vi.fn(),
  getServerStatus: vi.fn().mockResolvedValue(false),
  getLocalAddresses: vi.fn(),
  saveServerConfig: vi.fn().mockResolvedValue(undefined),
  toggleServer: vi.fn().mockResolvedValue(undefined),
  disconnectAll: vi.fn().mockResolvedValue(undefined),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@wailsio/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@wailsio/runtime')>()
  return {
    ...actual,
    Dialogs: {
      OpenFile: vi.fn(),
    },
  }
})

vi.mock('@/bindings/github.com/NetWeaverGo/core/internal/ui/fileserverservice', () => ({
  GetDefaultHomeDir: mocks.getDefaultHomeDir,
  GetServerConfig: mocks.getServerConfig,
  GetServerStatus: mocks.getServerStatus,
  GetLocalAddresses: mocks.getLocalAddresses,
  SaveServerConfig: mocks.saveServerConfig,
  ToggleServer: mocks.toggleServer,
  DisconnectAll: mocks.disconnectAll,
}))

vi.mock('@/shared/api/events', () => ({
  onDesktopEvent: vi.fn(() => () => {}),
}))

vi.mock('@/shared/composables/useToast', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}))

vi.mock('@/utils/logger', () => ({
  getLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

describe('FileServers.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getServerStatus.mockResolvedValue(false)
    mocks.getLocalAddresses.mockResolvedValue([
      { interfaceName: '以太网', ip: '192.168.10.5', isLoopback: false },
      { interfaceName: 'WLAN', ip: '10.0.0.8', isLoopback: false },
      { interfaceName: '本机回环', ip: '127.0.0.1', isLoopback: true },
    ])
    mocks.getServerConfig.mockImplementation(async (protocol: string) => {
      const ports: Record<string, number> = { sftp: 2222, ftp: 2121, tftp: 6969, http: 8080 }
      return new FileServerConfig({
        protocol,
        bindHost: '0.0.0.0',
        port: ports[protocol] ?? 2222,
        homeDir: 'D:\\fileserver_root',
        username: protocol === 'tftp' ? '' : 'huawei',
        password: protocol === 'tftp' ? '' : 'Huawei@5tgb',
        allowGet: true,
      })
    })
  })

  it('displays 0.0.0.0 listen status and all connectable addresses for active protocol', async () => {
    const wrapper = mount(FileServers)
    await flushPromises()

    expect(wrapper.text()).toContain('0.0.0.0:2222')
    const panel = wrapper.get('[data-testid="connectable-addresses"]')
    expect(panel.text()).toContain('以太网')
    expect(panel.text()).toContain('sftp://192.168.10.5:2222')
    expect(panel.text()).toContain('WLAN')
    expect(panel.text()).toContain('sftp://10.0.0.8:2222')
    expect(panel.text()).toContain('本机回环')
    expect(panel.text()).toContain('sftp://127.0.0.1:2222')

    const httpTab = wrapper.findAll('button').find((b) => b.text().trim() === 'HTTP')
    expect(httpTab).toBeDefined()
    await httpTab!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('0.0.0.0:8080')
    expect(panel.text()).toContain('http://192.168.10.5:8080')
    expect(panel.text()).toContain('http://10.0.0.8:8080')
    expect(panel.text()).toContain('http://127.0.0.1:8080')
  })

  it('copies clicked connectable address and enforces 0.0.0.0 when saving', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const wrapper = mount(FileServers)
    await flushPromises()

    const addrBtn = wrapper.get('button[aria-label="复制连接地址 sftp://192.168.10.5:2222"]')
    await addrBtn.trigger('click')
    await flushPromises()

    expect(writeText).toHaveBeenCalledWith('sftp://192.168.10.5:2222')
    expect(mocks.toastSuccess).toHaveBeenCalledWith('已复制地址: sftp://192.168.10.5:2222')

    const saveBtn = wrapper.findAll('button').find((b) => b.text().trim() === '保存配置')
    expect(saveBtn).toBeDefined()
    await saveBtn!.trigger('click')
    await flushPromises()

    expect(mocks.saveServerConfig).toHaveBeenCalledTimes(1)
    expect(mocks.saveServerConfig.mock.calls[0]?.[0]?.bindHost).toBe('0.0.0.0')
  })
})
