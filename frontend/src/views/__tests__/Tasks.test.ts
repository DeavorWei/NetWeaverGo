import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Tasks from '../Tasks.vue'
import BindingItemsEditor from '../../components/task/BindingItemsEditor.vue'
import {
  CommandGroupAPI,
  DeviceAPI,
  SaveTaskGroupRequest,
  TaskGroupAPI,
  TopologyCommandAPI,
  TopologyCommandConfigAPI,
  type CommandGroup,
  type DeviceAsset,
} from '../../services/api'
import type { BindingDraftItem } from '../../components/task/bindingUtils'
import { toast } from '@/shared/composables/useToast'

enableAutoUnmount(afterEach)

const routerPush = vi.hoisted(() => vi.fn())

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPush }),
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
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
  createModuleLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('../../services/api', async () => {
  const models = await vi.importActual<
    typeof import('../../bindings/github.com/NetWeaverGo/core/internal/ui/models')
  >('../../bindings/github.com/NetWeaverGo/core/internal/ui/models')
  return {
    SaveTaskGroupRequest: models.SaveTaskGroupRequest,
    DeviceAPI: {
      listDevices: vi.fn(),
    },
    CommandGroupAPI: {
      listCommandGroups: vi.fn(),
    },
    TaskGroupAPI: {
      createTaskGroup: vi.fn(),
    },
    TopologyCommandAPI: {
      getTaskTopologyVendors: vi.fn(),
      previewTopologyCommands: vi.fn(),
    },
    TopologyCommandConfigAPI: {
      getSupportedTopologyVendors: vi.fn(),
    },
  }
})

const sampleDevices = [
  { id: 1, ip: '192.168.58.200', protocol: 'SSH', group: 'core', vendor: 'huawei', tags: [] },
  { id: 2, ip: '192.168.58.201', protocol: 'SSH', group: 'access', vendor: 'huawei', tags: [] },
] as unknown as DeviceAsset[]

const sampleCommandGroups = [
  {
    id: 10,
    name: '巡检',
    description: '日常巡检',
    commands: ['disp int', 'disp ip int b', 'disp arp'],
    tags: [],
    createdAt: '',
    updatedAt: '',
  },
] as unknown as CommandGroup[]

const dialogStub = {
  name: 'Dialog',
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
  props: ['open', 'title', 'size', 'class', 'bodyClass'],
}

const DeviceSelectorStub = {
  name: 'DeviceSelectorModal',
  props: ['visible', 'devices', 'selectedIPs', 'title'],
  emits: ['update:visible', 'confirm'],
  template: `<button type="button" data-testid="confirm-devices" @click="$emit('confirm', devices)">confirm devices</button>`,
}

const CommandGroupSelectorStub = {
  name: 'CommandGroupSelector',
  props: ['modelValue'],
  emits: ['update:modelValue', 'selectionChange'],
  data() {
    return { group: sampleCommandGroups[0] }
  },
  template: `<button type="button" data-testid="select-command-group" @click="$emit('update:modelValue', group.id); $emit('selectionChange', group)">select command group</button>`,
}

function mountTasks() {
  return mount(Tasks, {
    global: {
      stubs: {
        Dialog: dialogStub,
        DeviceSelectorModal: DeviceSelectorStub,
        CommandGroupSelector: CommandGroupSelectorStub,
      },
    },
  })
}

function findButton(wrapper: ReturnType<typeof mountTasks>, label: string) {
  const button = wrapper.findAll('button').find((item) => item.text().includes(label))
  expect(button).toBeDefined()
  return button!
}

function summaryText(wrapper: ReturnType<typeof mountTasks>) {
  return wrapper.get('[data-testid="task-config-summary"]').text()
}

async function switchMode(
  wrapper: ReturnType<typeof mountTasks>,
  mode: 'group' | 'binding',
) {
  await wrapper.get(`input[name="normal-mode"][value="${mode}"]`).setValue()
  await nextTick()
}

async function setBindingDrafts(
  wrapper: ReturnType<typeof mountTasks>,
  drafts: BindingDraftItem[],
) {
  const editor = wrapper.findComponent(BindingItemsEditor)
  expect(editor.exists()).toBe(true)
  const editorVm = editor.vm as unknown as {
    $emit: (event: string, payload: unknown) => void
  }
  editorVm.$emit('update:modelValue', drafts)
  await nextTick()
}

async function selectModeAData(wrapper: ReturnType<typeof mountTasks>) {
  await wrapper.get('[data-testid="confirm-devices"]').trigger('click')
  await wrapper.get('[data-testid="select-command-group"]').trigger('click')
  await nextTick()
}

describe('Tasks 任务创建页', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(DeviceAPI.listDevices).mockResolvedValue(sampleDevices as never)
    vi.mocked(CommandGroupAPI.listCommandGroups).mockResolvedValue(sampleCommandGroups as never)
    vi.mocked(TopologyCommandAPI.getTaskTopologyVendors).mockResolvedValue(['huawei'] as never)
    vi.mocked(TopologyCommandAPI.previewTopologyCommands).mockResolvedValue({
      defaultResolution: { commands: [] },
      taskOverrides: [],
    } as never)
    vi.mocked(TopologyCommandConfigAPI.getSupportedTopologyVendors).mockResolvedValue([] as never)
    vi.mocked(TaskGroupAPI.createTaskGroup).mockResolvedValue({ id: 1 } as never)
  })

  it('默认普通任务模式A，切换为分别绑定模式B后展示 BindingItemsEditor', async () => {
    const wrapper = mountTasks()
    await flushPromises()

    expect(wrapper.findComponent(BindingItemsEditor).exists()).toBe(false)
    expect(wrapper.find('[data-testid="select-command-group"]').exists()).toBe(true)
    expect(summaryText(wrapper)).toContain('已选 0 台设备')
    expect(wrapper.text()).toContain('统一执行 (模式A)')
    expect(wrapper.text()).toContain('分别绑定 (模式B)')

    await switchMode(wrapper, 'binding')

    const editor = wrapper.findComponent(BindingItemsEditor)
    expect(editor.exists()).toBe(true)
    expect(editor.props('allDevices')).toHaveLength(2)
    expect(editor.props('commandGroups')).toHaveLength(1)
    expect(wrapper.find('[data-testid="select-command-group"]').exists()).toBe(false)
    expect(summaryText(wrapper)).toContain('1 个子任务 · 0 台设备 · 0 条命令')
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('模式A已选设备与命令组后首次切至模式B，无损带入子任务#1并提示toast', async () => {
    const wrapper = mountTasks()
    await flushPromises()
    await selectModeAData(wrapper)

    expect(summaryText(wrapper)).toContain('已选 2 台设备')
    expect(summaryText(wrapper)).toContain('巡检 · 3 条命令')

    await switchMode(wrapper, 'binding')

    expect(toast.info).toHaveBeenCalledWith('已将当前设备与命令组带入子任务 #1，可继续新增子任务')
    expect(toast.info).toHaveBeenCalledTimes(1)

    const editor = wrapper.findComponent(BindingItemsEditor)
    const drafts = editor.props('modelValue') as BindingDraftItem[]
    expect(drafts).toHaveLength(1)
    expect(drafts[0]).toMatchObject({
      deviceIDs: [1, 2],
      sourceType: 'group',
      commandGroupId: 10,
      commandsText: '',
    })
    expect(editor.props('activeIndex')).toBe(0)
    expect(summaryText(wrapper)).toContain('1 个子任务 · 2 台设备 · 3 条命令')

    // 来回切换保留各自状态，且不重复带入
    await switchMode(wrapper, 'group')
    expect(wrapper.findComponent(BindingItemsEditor).exists()).toBe(false)
    expect(summaryText(wrapper)).toContain('已选 2 台设备')

    await switchMode(wrapper, 'binding')
    expect(toast.info).toHaveBeenCalledTimes(1)
    const draftsAfter = wrapper
      .findComponent(BindingItemsEditor)
      .props('modelValue') as BindingDraftItem[]
    expect(draftsAfter).toHaveLength(1)
    expect(draftsAfter[0]!.deviceIDs).toEqual([1, 2])
    expect(draftsAfter[0]!.sourceType).toBe('group')
    expect(draftsAfter[0]!.commandGroupId).toBe(10)
  })

  it('模式B混合子任务：摘要、绑定预览与提交载荷正确', async () => {
    const wrapper = mountTasks()
    await flushPromises()
    await switchMode(wrapper, 'binding')

    const drafts: BindingDraftItem[] = [
      {
        uid: 'draft-1',
        deviceIDs: [1, 2],
        sourceType: 'group',
        commandGroupId: 10,
        commandsText: '',
      },
      {
        uid: 'draft-2',
        deviceIDs: [2],
        sourceType: 'custom',
        commandGroupId: 0,
        commandsText: 'display version\n\ndisplay arp',
      },
    ]
    await setBindingDrafts(wrapper, drafts)

    expect(summaryText(wrapper)).toContain('2 个子任务 · 2 台设备 · 5 条命令')
    expect(summaryText(wrapper)).toContain('1 台合并')
    expect(wrapper.find('[data-testid="jump-invalid-binding"]').exists()).toBe(false)

    const createButton = findButton(wrapper, '创建任务')
    expect(createButton.attributes('disabled')).toBeUndefined()
    await createButton.trigger('click')
    await nextTick()

    expect(wrapper.find('[data-testid="dialog"]').exists()).toBe(true)
    const dialogText = wrapper.get('[data-testid="dialog"]').text()
    expect(dialogText).toContain('共 2 个子任务 · 2 台设备 · 5 条命令')
    expect(dialogText).toContain('含 1 台跨子任务合并设备')

    const previewItems = wrapper.findAll('[data-testid="binding-preview-item"]')
    expect(previewItems).toHaveLength(2)
    expect(previewItems[0]!.text()).toContain('#1')
    expect(previewItems[0]!.text()).toContain('192.168.58.200 等 2 台')
    expect(previewItems[0]!.text()).toContain('命令组 · 巡检 (3 条)')
    expect(previewItems[1]!.text()).toContain('#2')
    expect(previewItems[1]!.text()).toContain('192.168.58.201')
    expect(previewItems[1]!.text()).toContain('自定义 · 2 条命令')

    await findButton(wrapper, '确认创建').trigger('click')
    await flushPromises()

    expect(TaskGroupAPI.createTaskGroup).toHaveBeenCalledTimes(1)
    const payload = vi.mocked(TaskGroupAPI.createTaskGroup).mock.calls[0]![0] as SaveTaskGroupRequest
    expect(payload).toBeInstanceOf(SaveTaskGroupRequest)
    expect(payload.taskType).toBe('normal')
    expect(payload.mode).toBe('binding')
    expect(payload.commandGroup).toBe('')
    expect(payload.items).toEqual([
      { commandGroupId: '10', commands: [], deviceIDs: [1, 2] },
      { commandGroupId: '', commands: ['display version', 'display arp'], deviceIDs: [2] },
    ])
    expect(payload.topologyVendor).toBe('')
    expect(payload.topologyFieldOverrides).toEqual([])
    expect(payload.autoBuildTopology).toBe(false)
    expect(payload.backupDirNamePattern).toBe('')
    expect(payload.backupFileNamePattern).toBe('')
    expect(payload.backupStartupCommand).toBe('')
    expect(payload.backupSftpTimeoutSec).toBe(0)
    expect(payload.maxWorkers).toBe(10)
    expect(payload.timeout).toBe(300)
    expect(routerPush).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/task-execution' }),
    )
  })

  it('模式B存在未完善子任务时创建禁用，待完善按钮跳转到首个不完整子任务', async () => {
    const wrapper = mountTasks()
    await flushPromises()
    await switchMode(wrapper, 'binding')

    const drafts: BindingDraftItem[] = [
      {
        uid: 'valid-1',
        deviceIDs: [1],
        sourceType: 'group',
        commandGroupId: 10,
        commandsText: '',
      },
      {
        uid: 'invalid-2',
        deviceIDs: [2],
        sourceType: 'custom',
        commandGroupId: 0,
        commandsText: '',
      },
    ]
    await setBindingDrafts(wrapper, drafts)

    expect(summaryText(wrapper)).toContain('2 个子任务 · 2 台设备 · 3 条命令')
    const createButton = findButton(wrapper, '创建任务')
    expect(createButton.attributes('disabled')).toBeDefined()

    const jumpButton = wrapper.get('[data-testid="jump-invalid-binding"]')
    expect(jumpButton.text()).toContain('1 项待完善')
    await jumpButton.trigger('click')
    await nextTick()

    const editor = wrapper.findComponent(BindingItemsEditor)
    expect(editor.props('activeIndex')).toBe(1)
    expect(wrapper.get('[data-testid="binding-item-1"]').attributes('aria-current')).toBe('true')
  })
})
