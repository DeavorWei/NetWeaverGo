import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TaskEditModal from '../TaskEditModal.vue'
import {
  SaveTaskGroupRequest,
  TopologyCommandAPI,
  type CommandGroup,
  type DeviceAsset,
  type TaskGroup,
} from '../../../services/api'

enableAutoUnmount(afterEach)

vi.mock('../../../services/api', async () => {
  const actual =
    await vi.importActual<typeof import('../../../services/api')>(
      '../../../services/api',
    )
  return {
    ...actual,
    TopologyCommandAPI: {
      previewTopologyCommands: vi.fn(),
    },
  }
})

const dialogStub = {
  template: `
    <div v-if="open" data-testid="dialog" :data-size="size" :data-padded="String(padded)">
      <header>
        <h2>{{ title }}</h2>
        <slot name="title-extra" />
        <slot name="header-extra" />
      </header>
      <div data-testid="dialog-body"><slot /></div>
      <footer>
        <slot name="footer-left" />
        <slot name="footer" />
      </footer>
    </div>
  `,
  props: ['open', 'title', 'size', 'padded', 'bodyClass'],
}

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

function makeNormalTask(): TaskGroup {
  return {
    id: 1,
    name: '日常巡检任务',
    description: 'desc',
    deviceGroup: '',
    commandGroup: '巡检',
    maxWorkers: 10,
    timeout: 60,
    errorMode: '',
    taskType: 'normal',
    topologyVendor: '',
    topologyFieldOverrides: [],
    autoBuildTopology: false,
    mode: 'group',
    items: [{ commandGroupId: '10', commands: [], deviceIDs: [1, 2] }],
    tags: ['daily'],
    enableRawLog: false,
    backupSaveRootPath: '',
    backupDirNamePattern: '',
    backupFileNamePattern: '',
    backupStartupCommand: '',
    backupSftpTimeoutSec: 0,
    status: 'pending',
    createdAt: '',
    updatedAt: '',
    scheduleEnabled: false,
    cronExpression: '',
    scheduleType: '',
  } as unknown as TaskGroup
}

function makeTopologyTask(): TaskGroup {
  return {
    ...makeNormalTask(),
    id: 2,
    name: '拓扑采集任务',
    taskType: 'topology',
    topologyVendor: 'huawei',
    autoBuildTopology: true,
    items: [{ commandGroupId: '', commands: [], deviceIDs: [1] }],
  } as unknown as TaskGroup
}

function makeBindingTask(): TaskGroup {
  return {
    ...makeNormalTask(),
    id: 3,
    name: '分别绑定任务',
    mode: 'binding',
    items: [
      { commandGroupId: '10', commands: [], deviceIDs: [1] },
      { commandGroupId: '', commands: ['display clock'], deviceIDs: [2] },
    ],
  } as unknown as TaskGroup
}

describe('TaskEditModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(TopologyCommandAPI.previewTopologyCommands).mockResolvedValue({
      defaultResolution: {
        resolvedVendor: 'huawei',
        vendorSource: 'device_asset',
        commands: [
          {
            fieldKey: 'lldp_neighbor',
            displayName: 'LLDP 邻居',
            command: 'display lldp neighbor verbose',
            timeoutSec: 30,
            enabled: true,
            required: true,
            description: '采集 LLDP 邻居信息',
            parserBinding: 'lldp_huawei',
            commandSource: 'vendor_config',
          },
        ],
      },
      devices: [
        {
          deviceId: 1,
          resolution: {
            resolvedVendor: 'huawei',
            vendorSource: 'device_asset',
          },
        },
      ],
      taskOverrides: [],
    } as never)
  })

  it('renders two inline header tabs for normal tasks and allows removing selected devices directly', async () => {
    const wrapper = mount(TaskEditModal, {
      props: {
        modelValue: true,
        task: makeNormalTask(),
        allDevices: sampleDevices,
        commandGroups: sampleCommandGroups,
        loading: false,
        saving: false,
      },
      global: {
        stubs: {
          Dialog: dialogStub,
          DeviceSelectorModal: true,
        },
      },
    })

    const tabButtons = wrapper.findAll('[role="tab"]')
    expect(tabButtons.map((b) => b.text())).toEqual(['基础参数', '目标与指令'])

    await tabButtons[1]!.trigger('click')
    await nextTick()

    expect(wrapper.text()).toContain('disp int')
    expect(wrapper.text()).toContain('192.168.58.200')
    expect(wrapper.text()).toContain('192.168.58.201')
    expect(wrapper.text()).toContain('选择设备')

    // 无通栏巨型按钮（py-3 w-full）
    expect(wrapper.find('button.w-full.py-3').exists()).toBe(false)

    // 支持直接移除单台已选设备
    await wrapper.get('button[aria-label="移除设备 192.168.58.200"]').trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('已选 1 台')
    expect(wrapper.text()).not.toContain('192.168.58.200')
  })

  it('loads an existing task-level errorMode and emits the updated value on save', async () => {
    const selectStub = {
      props: ['modelValue', 'options'],
      emits: ['update:modelValue'],
      template: `<select :value="modelValue" @change="$emit('update:modelValue', $event.target.value)"><option v-for="option in options" :key="String(option.value)" :value="option.value">{{ option.label }}</option></select>`,
    }

    const wrapper = mount(TaskEditModal, {
      props: {
        modelValue: true,
        task: { ...makeNormalTask(), errorMode: 'skip' } as unknown as TaskGroup,
        allDevices: sampleDevices,
        commandGroups: sampleCommandGroups,
        loading: false,
        saving: false,
      },
      global: {
        stubs: {
          Dialog: dialogStub,
          DeviceSelectorModal: true,
          Select: selectStub,
        },
      },
    })

    await nextTick()

    const selects = wrapper.findAll('select')
    const errorModeSelect = selects.find((select) =>
      select.findAll('option').some((option) => option.text() === '跟随全局设置'),
    )
    expect(errorModeSelect).toBeDefined()
    expect((errorModeSelect!.element as HTMLSelectElement).value).toBe('skip')
    expect(wrapper.text()).not.toContain('挂起审批期间会占用并发槽')

    await errorModeSelect!.setValue('pause')
    await nextTick()
    expect(wrapper.text()).toContain('挂起审批期间会占用并发槽')

    const saveBtn = wrapper.findAll('button').find((b) => b.text().includes('保存任务'))
    expect(saveBtn).toBeDefined()
    await saveBtn!.trigger('click')
    await nextTick()

    const emitted = wrapper.emitted('save')
    expect(emitted).toHaveLength(1)
    const payload = emitted![0]![0] as SaveTaskGroupRequest
    expect(payload).toBeInstanceOf(SaveTaskGroupRequest)
    expect(payload.errorMode).toBe('pause')
  })

  it('renders inline overrides tab for topology tasks without nested override dialog and emits updated overrides', async () => {
    const wrapper = mount(TaskEditModal, {
      props: {
        modelValue: true,
        task: makeTopologyTask(),
        allDevices: sampleDevices,
        commandGroups: sampleCommandGroups,
        loading: false,
        saving: false,
      },
      global: {
        stubs: {
          Dialog: dialogStub,
          DeviceSelectorModal: true,
        },
      },
    })

    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await nextTick()

    const tabButtons = wrapper.findAll('[role="tab"]')
    expect(tabButtons.map((b) => b.text())).toEqual(['基础参数', '目标与预览', '命令覆盖'])
    // 只有一个 Dialog（无嵌套的命令覆盖二级弹窗）
    expect(wrapper.findAll('[data-testid="dialog"]')).toHaveLength(1)

    await tabButtons[2]!.trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('LLDP 邻居')

    const textarea = wrapper.get('section[v-show], section:last-of-type textarea')
    await textarea.setValue('display lldp nei v')
    await nextTick()

    // 刷新预览以清除 dirty 标志
    vi.mocked(TopologyCommandAPI.previewTopologyCommands).mockResolvedValueOnce({
      defaultResolution: {
        resolvedVendor: 'huawei',
        vendorSource: 'device_asset',
        commands: [
          {
            fieldKey: 'lldp_neighbor',
            displayName: 'LLDP 邻居',
            command: 'display lldp nei v',
            timeoutSec: 30,
            enabled: true,
            required: true,
            description: '采集 LLDP 邻居信息',
            parserBinding: 'lldp_huawei',
            commandSource: 'task_override',
          },
        ],
      },
      devices: [
        { deviceId: 1, resolution: { resolvedVendor: 'huawei', vendorSource: 'device_asset' } },
      ],
      taskOverrides: [
        { fieldKey: 'lldp_neighbor', command: 'display lldp nei v', timeoutSec: 0 },
      ],
    } as never)

    const refreshBtn = wrapper.findAll('button').find((b) => b.text().includes('刷新解析预览'))
    expect(refreshBtn).toBeDefined()
    await refreshBtn!.trigger('click')
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 10))

    const saveBtn = wrapper.findAll('button').find((b) => b.text().includes('保存任务'))
    expect(saveBtn).toBeDefined()
    await saveBtn!.trigger('click')
    await nextTick()

    const emitted = wrapper.emitted('save')
    expect(emitted).toHaveLength(1)
    const payload = emitted![0]![0] as SaveTaskGroupRequest
    expect(payload).toBeInstanceOf(SaveTaskGroupRequest)
    expect(payload.topologyFieldOverrides).toEqual([
      { fieldKey: 'lldp_neighbor', command: 'display lldp nei v', timeoutSec: 0, enabled: undefined },
    ])
    const serialized = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
    expect(serialized).not.toHaveProperty('id')
    expect(serialized).not.toHaveProperty('status')
    expect(serialized).not.toHaveProperty('createdAt')
    expect(serialized).not.toHaveProperty('updatedAt')
    expect(serialized).not.toHaveProperty('scheduleEnabled')
    expect(serialized).not.toHaveProperty('cronExpression')
    expect(serialized).not.toHaveProperty('scheduleType')
  })

  it('hydrates mixed binding tasks, renders group and custom commands in BindingItemsEditor, and saves mutually exclusive items', async () => {
    const wrapper = mount(TaskEditModal, {
      props: {
        modelValue: true,
        task: makeBindingTask(),
        allDevices: sampleDevices,
        commandGroups: sampleCommandGroups,
        loading: false,
        saving: false,
      },
      global: {
        stubs: {
          Dialog: dialogStub,
          DeviceSelectorModal: true,
        },
      },
    })

    await nextTick()

    const headerTabs = wrapper.get('[aria-label="编辑任务分区"]').findAll('[role="tab"]')
    expect(headerTabs).toHaveLength(2)
    expect(headerTabs[0]!.text()).toBe('基础参数')
    expect(headerTabs[1]!.text()).toContain('目标与指令')
    const configTabSpans = headerTabs[1]!.findAll('span')
    expect(configTabSpans).toHaveLength(2)
    expect(configTabSpans[1]!.text()).toBe('2')

    await headerTabs[1]!.trigger('click')
    await nextTick()

    const editor = wrapper.get('[data-testid="binding-items-editor"]')
    expect(editor.text()).toContain('命令组 · 巡检 (3 条)')
    expect(editor.text()).toContain('自定义 · 1 条命令')
    expect(editor.text()).toContain('disp int')

    await editor.get('[data-testid="binding-item-1"]').trigger('click')
    await nextTick()
    const commandsTextarea = wrapper.get('[data-testid="binding-commands"]')
    expect((commandsTextarea.element as HTMLTextAreaElement).value).toBe('display clock')

    const saveBtn = wrapper.findAll('button').find((b) => b.text().includes('保存任务'))
    expect(saveBtn).toBeDefined()
    await saveBtn!.trigger('click')
    await nextTick()

    const emitted = wrapper.emitted('save')
    expect(emitted).toHaveLength(1)
    const payload = emitted![0]![0] as SaveTaskGroupRequest
    expect(payload).toBeInstanceOf(SaveTaskGroupRequest)
    expect(payload.mode).toBe('binding')
    expect(payload.items).toEqual([
      { commandGroupId: '10', commands: [], deviceIDs: [1] },
      { commandGroupId: '', commands: ['display clock'], deviceIDs: [2] },
    ])
  })

  it('blocks saving a binding task with an empty item, shows a clear error, and focuses the blank item', async () => {
    const wrapper = mount(TaskEditModal, {
      props: {
        modelValue: true,
        task: makeBindingTask(),
        allDevices: sampleDevices,
        commandGroups: sampleCommandGroups,
        loading: false,
        saving: false,
      },
      global: {
        stubs: {
          Dialog: dialogStub,
          DeviceSelectorModal: true,
        },
      },
    })

    await nextTick()

    await wrapper.get('[data-testid="add-binding"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="binding-item-2"]').exists()).toBe(true)

    const saveBtn = wrapper.findAll('button').find((b) => b.text().includes('保存任务'))
    expect(saveBtn).toBeDefined()
    await saveBtn!.trigger('click')
    await nextTick()

    expect(wrapper.emitted('save')).toBeUndefined()
    const alert = wrapper.get('[role="alert"]')
    expect(alert.text()).toContain('子任务 #3 尚未选择目标设备')
    expect(alert.text()).toContain('子任务 #3 尚未配置执行命令')

    const headerTabs = wrapper.get('[aria-label="编辑任务分区"]').findAll('[role="tab"]')
    expect(headerTabs[0]!.attributes('aria-selected')).toBe('false')
    expect(headerTabs[1]!.attributes('aria-selected')).toBe('true')

    const blankItem = wrapper.get('[data-testid="binding-item-2"]')
    expect(blankItem.attributes('aria-current')).toBe('true')
  })

  it('labels 单设备总超时(秒), preserves timeout 0 on save, and blocks negative timeout', async () => {
    const wrapper = mount(TaskEditModal, {
      props: {
        modelValue: true,
        task: { ...makeNormalTask(), timeout: 0 } as unknown as TaskGroup,
        allDevices: sampleDevices,
        commandGroups: sampleCommandGroups,
        loading: false,
        saving: false,
      },
      global: {
        stubs: {
          Dialog: dialogStub,
          DeviceSelectorModal: true,
        },
      },
    })

    await nextTick()

    expect(wrapper.text()).toContain('单设备总超时(秒)')
    const timeoutInput = wrapper.get('input[placeholder="0 表示不限"]')
    expect((timeoutInput.element as HTMLInputElement).value).toBe('0')

    const saveBtn = wrapper.findAll('button').find((b) => b.text().includes('保存任务'))
    expect(saveBtn).toBeDefined()

    // timeout: 0 表示不限总超时，应保留为 0 且允许保存
    await saveBtn!.trigger('click')
    await nextTick()

    const emitted = wrapper.emitted('save')
    expect(emitted).toHaveLength(1)
    const payload = emitted![0]![0] as SaveTaskGroupRequest
    expect(payload).toBeInstanceOf(SaveTaskGroupRequest)
    expect(payload.timeout).toBe(0)

    // 输入负数时阻断保存并展示错误提示
    await timeoutInput.setValue('-1')
    await nextTick()
    await saveBtn!.trigger('click')
    await nextTick()

    expect(wrapper.emitted('save')).toHaveLength(1)
    expect(wrapper.get('[role="alert"]').text()).toContain('单设备总超时不能小于 0（0 表示不限）')
  })
})
