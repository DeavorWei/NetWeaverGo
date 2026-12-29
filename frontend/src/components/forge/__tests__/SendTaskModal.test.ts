import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SendTaskModal from '../SendTaskModal.vue'
import { DeviceAPI, SaveTaskGroupRequest, TaskGroupAPI } from '../../../services/api'
import { toast } from '@/shared/composables/useToast'

enableAutoUnmount(afterEach)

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
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('../../../services/api', async () => {
  const models = await vi.importActual<
    typeof import('../../../bindings/github.com/NetWeaverGo/core/internal/ui/models')
  >('../../../bindings/github.com/NetWeaverGo/core/internal/ui/models')
  return {
    SaveTaskGroupRequest: models.SaveTaskGroupRequest,
    TaskGroupAPI: {
      createTaskGroup: vi.fn(),
    },
    DeviceAPI: {
      listDevices: vi.fn(),
    },
  }
})

const dialogStub = {
  template: `
    <div v-if="open" data-testid="dialog">
      <header>
        <h2>{{ title }}</h2>
        <slot name="header-extra" />
      </header>
      <div data-testid="dialog-body"><slot /></div>
      <footer><slot name="footer" /></footer>
    </div>
  `,
  props: ['open', 'title', 'size', 'bodyClass'],
}

const FORBIDDEN_PAYLOAD_KEYS = [
  'createdAt',
  'updatedAt',
  'id',
  'status',
  'scheduleEnabled',
  'cronExpression',
  'scheduleType',
]

function mountModal(
  bindingPreview: { ip: string; commands: string }[],
) {
  return mount(SendTaskModal, {
    props: {
      show: true,
      bindingPreview,
      hasInvalidIP: false,
      invalidIPs: [],
    },
    global: {
      stubs: {
        Dialog: dialogStub,
      },
    },
  })
}

async function clickConfirmSend(wrapper: ReturnType<typeof mountModal>) {
  await wrapper.get('input').setValue('测试任务')
  const confirmButton = wrapper
    .findAll('button')
    .find((button) => button.text().includes('确认发送'))
  expect(confirmButton).toBeDefined()
  await confirmButton!.trigger('click')
  await flushPromises()
}

describe('SendTaskModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('按 IP 匹配设备并提交 SaveTaskGroupRequest 载荷', async () => {
    vi.mocked(DeviceAPI.listDevices).mockResolvedValue([
      { ip: '192.168.58.200', id: 1 },
      { ip: '192.168.58.201', id: 2 },
    ] as never)
    vi.mocked(TaskGroupAPI.createTaskGroup).mockResolvedValue({ id: 99 } as never)

    const wrapper = mountModal([
      {
        ip: '192.168.58.200',
        commands: '  display version  \n\n  display ip int brief  \n',
      },
      { ip: '192.168.58.201', commands: 'display arp' },
    ])

    await clickConfirmSend(wrapper)

    expect(TaskGroupAPI.createTaskGroup).toHaveBeenCalledTimes(1)
    const payload = vi.mocked(TaskGroupAPI.createTaskGroup).mock.calls[0]![0] as SaveTaskGroupRequest
    expect(payload).toBeInstanceOf(SaveTaskGroupRequest)
    expect(payload.name).toBe('测试任务')
    expect(payload.mode).toBe('binding')
    expect(payload.taskType).toBe('normal')
    expect(payload.tags).toEqual(['ConfigForge', 'IPBinding'])
    expect(payload.items).toEqual([
      {
        commandGroupId: '',
        commands: ['display version', 'display ip int brief'],
        deviceIDs: [1],
      },
      {
        commandGroupId: '',
        commands: ['display arp'],
        deviceIDs: [2],
      },
    ])

    const serialized = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
    for (const key of FORBIDDEN_PAYLOAD_KEYS) {
      expect(serialized).not.toHaveProperty(key)
    }

    expect(wrapper.emitted('success')).toHaveLength(1)
    expect(wrapper.emitted('success')![0]).toEqual([
      '任务「测试任务」已发送到任务执行',
      2,
    ])
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('设备列表找不到 IP 时提示错误且不创建任务', async () => {
    vi.mocked(DeviceAPI.listDevices).mockResolvedValue([
      { ip: '192.168.58.200', id: 1 },
    ] as never)

    const wrapper = mountModal([
      { ip: '192.168.58.200', commands: 'display version' },
      { ip: '10.0.0.9', commands: 'display arp' },
    ])

    await clickConfirmSend(wrapper)

    expect(TaskGroupAPI.createTaskGroup).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
    const errorMessage = vi.mocked(toast.error).mock.calls[0]![0]
    expect(errorMessage).toContain('10.0.0.9')
    expect(wrapper.emitted('success')).toBeUndefined()
    expect(wrapper.emitted('close')).toBeUndefined()
  })
})
