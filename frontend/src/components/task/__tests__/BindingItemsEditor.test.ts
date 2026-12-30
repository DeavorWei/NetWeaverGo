import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, nextTick, type PropType } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BindingItemsEditor from '../BindingItemsEditor.vue'
import type { BindingDraftItem } from '../bindingUtils'
import type { CommandGroup, DeviceAsset } from '../../../services/api'

const { toastSuccessMock } = vi.hoisted(() => ({ toastSuccessMock: vi.fn() }))

vi.mock('@/shared/composables/useToast', () => {
  const api = {
    success: toastSuccessMock,
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    dismiss: vi.fn(),
    clear: vi.fn(),
    items: { value: [] },
  }
  return { toast: api, useToast: () => api }
})

enableAutoUnmount(afterEach)

const SelectStub = defineComponent({
  name: 'Select',
  props: {
    modelValue: {
      type: [String, Number] as PropType<string | number | undefined>,
      default: undefined,
    },
    options: {
      type: Array as PropType<Array<{ label: string; value: string | number }>>,
      default: () => [],
    },
    placeholder: { type: String, default: '' },
    size: { type: String, default: 'default' },
    disabled: { type: Boolean, default: false },
  },
  emits: ['update:modelValue'],
  computed: {
    hasModelOption(): boolean {
      const value = this.modelValue
      if (value === undefined || value === null) return false
      return this.options.some((option) => String(option.value) === String(value))
    },
  },
  methods: {
    handleChange(event: Event): void {
      const select = event.target as HTMLSelectElement
      const matched = this.options.find((option) => String(option.value) === select.value)
      if (matched) this.$emit('update:modelValue', matched.value)
    },
  },
  template: `
    <select
      :value="modelValue === undefined ? '' : String(modelValue)"
      :disabled="disabled"
      :aria-label="placeholder"
      @change="handleChange"
    >
      <option v-if="!hasModelOption" value="">{{ placeholder }}</option>
      <option
        v-for="option in options"
        :key="String(option.value)"
        :value="String(option.value)"
      >
        {{ option.label }}
      </option>
    </select>
  `,
})

const TooltipStub = defineComponent({
  name: 'Tooltip',
  props: {
    content: { type: String, default: '' },
    side: { type: String, default: 'top' },
  },
  template: `
    <span class="tooltip-stub" :data-content="content"><slot /></span>
  `,
})

const DeviceSelectorModalStub = defineComponent({
  name: 'DeviceSelectorModal',
  props: ['visible', 'devices', 'selectedIPs', 'title'],
  emits: ['update:visible', 'confirm', 'cancel'],
  template: `
    <div
      v-if="visible"
      data-testid="device-selector"
      :data-title="title"
      :data-selected="selectedIPs.join(',')"
    ></div>
  `,
})

const DialogStub = defineComponent({
  name: 'Dialog',
  props: {
    open: { type: Boolean, default: false },
    title: { type: String, default: '' },
    size: { type: String, default: 'md' },
  },
  emits: ['update:open'],
  template: `
    <div
      v-if="open"
      data-testid="conflict-dialog"
      :data-title="title"
      :data-size="size"
    >
      <slot />
      <div data-testid="dialog-footer-left"><slot name="footer-left" /></div>
      <div data-testid="dialog-footer"><slot name="footer" /></div>
    </div>
  `,
})

const BindingExcelImportModalStub = defineComponent({
  name: 'BindingExcelImportModal',
  props: {
    modelValue: { type: Boolean, default: false },
    existingDrafts: { type: Array as PropType<BindingDraftItem[]>, default: () => [] },
    allDevices: { type: Array as PropType<DeviceAsset[]>, default: () => [] },
  },
  emits: ['update:modelValue', 'import'],
  template: `
    <div
      v-if="modelValue"
      data-testid="excel-import-modal"
      :data-existing-count="existingDrafts.length"
      :data-device-count="allDevices.length"
    ></div>
  `,
})

const devices = [
  { id: 1, ip: '192.168.58.200', protocol: 'SSH', group: 'core', vendor: 'huawei', tags: [] },
  { id: 2, ip: '192.168.58.201', protocol: 'SSH', group: 'access', vendor: 'huawei', tags: [] },
  { id: 3, ip: '192.168.58.202', protocol: 'Telnet', group: 'access', vendor: 'h3c', tags: [] },
  { id: 4, ip: '192.168.58.203', protocol: 'SSH', group: 'access', vendor: 'huawei', tags: [] },
  { id: 5, ip: '192.168.58.204', protocol: 'SSH', group: 'access', vendor: 'huawei', tags: [] },
] as unknown as DeviceAsset[]

const commandGroups = [
  {
    id: 10,
    name: '核心巡检',
    description: '核心设备日常巡检',
    commands: ['display version', 'display arp', 'display ip interface brief'],
    tags: ['核心'],
    createdAt: '',
    updatedAt: '',
  },
  {
    id: 11,
    name: '基础采集',
    description: '',
    commands: ['show version'],
    tags: [],
    createdAt: '',
    updatedAt: '',
  },
] as unknown as CommandGroup[]

let uidSeed = 0

beforeEach(() => {
  uidSeed = 0
  toastSuccessMock.mockClear()
})

function draft(overrides: Partial<BindingDraftItem> = {}): BindingDraftItem {
  uidSeed += 1
  return {
    uid: overrides.uid ?? 'draft-' + uidSeed,
    deviceIDs: overrides.deviceIDs ?? [],
    sourceType: overrides.sourceType ?? 'custom',
    commandGroupId: overrides.commandGroupId ?? 0,
    commandsText: overrides.commandsText ?? '',
  }
}

function makeBaseDrafts(): BindingDraftItem[] {
  return [
    draft({
      deviceIDs: [1, 2],
      sourceType: 'custom',
      commandsText: 'display version\n\n display arp ',
    }),
    draft({ deviceIDs: [3], sourceType: 'group', commandGroupId: 10 }),
    draft({ deviceIDs: [], sourceType: 'custom', commandsText: '' }),
  ]
}

function mountEditor(
  modelValue: BindingDraftItem[],
  options: {
    activeIndex?: number
    compact?: boolean
    allDevices?: DeviceAsset[]
    commandGroups?: CommandGroup[]
  } = {},
) {
  return mount(BindingItemsEditor, {
    props: {
      modelValue,
      allDevices: options.allDevices ?? devices,
      commandGroups: options.commandGroups ?? commandGroups,
      activeIndex: options.activeIndex,
      compact: options.compact,
    },
    global: {
      stubs: {
        Tooltip: TooltipStub,
        Select: SelectStub,
        DeviceSelectorModal: DeviceSelectorModalStub,
        Dialog: DialogStub,
        BindingExcelImportModal: BindingExcelImportModalStub,
      },
    },
  })
}

type EditorWrapper = ReturnType<typeof mountEditor>

function lastEmittedModel(wrapper: EditorWrapper): BindingDraftItem[] {
  const events = wrapper.emitted('update:modelValue')
  const latest = events?.[events.length - 1]?.[0] as BindingDraftItem[] | undefined
  return latest ?? []
}

function lastActive(wrapper: EditorWrapper): number | undefined {
  const events = wrapper.emitted('update:activeIndex')
  return events?.[events.length - 1]?.[0] as number | undefined
}

async function applyLatestModel(wrapper: EditorWrapper): Promise<void> {
  const next = lastEmittedModel(wrapper)
  expect(next.length).toBeGreaterThan(0)
  await wrapper.setProps({
    modelValue: next.map((item) => ({ ...item, deviceIDs: [...item.deviceIDs] })),
  })
  await nextTick()
}

function findButton(wrapper: EditorWrapper, label: string) {
  return wrapper.findAll('button').find((button) => button.text() === label)
}

describe('BindingItemsEditor', () => {
  it('renders the master-detail layout with stats, list summaries and active draft details', () => {
    const wrapper = mountEditor(makeBaseDrafts())
    const root = wrapper.get('[data-testid="binding-items-editor"]')

    expect(root.classes()).toContain('grid')
    expect(root.classes()).toContain('lg:grid-cols-[310px_1fr]')
    expect(wrapper.text()).toContain('共 3 个子任务 · 3 台设备')
    expect(wrapper.text()).toContain('子任务 #1 · 目标设备')
    expect(wrapper.text()).toContain('已选 2 台')
    expect(wrapper.text()).toContain('192.168.58.200')
    expect(wrapper.text()).toContain('192.168.58.201')

    expect(wrapper.get('[data-testid="binding-item-0"]').text()).toContain('#1')
    expect(wrapper.get('[data-testid="binding-item-0"]').text()).toContain(
      '自定义 · 2 条命令',
    )
    expect(wrapper.get('[data-testid="binding-item-1"]').text()).toContain(
      '命令组 · 核心巡检 (3 条)',
    )
    expect(wrapper.get('[data-testid="binding-item-2"]').text()).toContain('待配置命令')
    expect(wrapper.text()).toContain('选择设备')
    expect(wrapper.findAll('[role="tab"]').map((tab) => tab.text())).toEqual([
      '引用命令组',
      '自定义命令',
    ])
    expect((wrapper.get('[data-testid="binding-commands"]').element as HTMLTextAreaElement).value).toBe(
      'display version\n\n display arp ',
    )
    expect(wrapper.text()).toContain('有效命令 2 条')
    expect(wrapper.find('[data-testid="binding-search"]').exists()).toBe(false)
  })

  it('uses the narrower master column in compact mode', () => {
    const wrapper = mountEditor(makeBaseDrafts(), { compact: true })
    expect(wrapper.get('[data-testid="binding-items-editor"]').classes()).toContain(
      'lg:grid-cols-[272px_1fr]',
    )
  })

  it('switches the active draft from the list and exposes focusItem', async () => {
    const wrapper = mountEditor(makeBaseDrafts())

    await wrapper.get('[data-testid="binding-item-1"]').trigger('click')
    await nextTick()
    expect(lastActive(wrapper)).toBe(1)
    expect(wrapper.text()).toContain('子任务 #2 · 目标设备')
    expect(wrapper.text()).toContain('3 条')
    expect(wrapper.text()).toContain('转为自定义编辑')
    expect(wrapper.text()).toContain('display version')
    expect((wrapper.get('[data-testid="binding-group-select"] select').element as HTMLSelectElement).value).toBe(
      '10',
    )

    const vm = wrapper.vm as unknown as { focusItem: (index: number) => void }
    vm.focusItem(2)
    await nextTick()
    expect(lastActive(wrapper)).toBe(2)
    expect(wrapper.text()).toContain('子任务 #3 · 目标设备')
    expect(wrapper.text()).toContain('尚未选择设备')
  })

  it('adds drafts and clones an existing draft after itself without copying devices', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'group', commandGroupId: 10 }),
      draft({ deviceIDs: [2], sourceType: 'custom', commandsText: 'show version' }),
    ])

    await wrapper.get('[data-testid="add-binding"]').trigger('click')
    let next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(3)
    expect(next[2]).toMatchObject({
      deviceIDs: [],
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: '',
    })
    expect(lastActive(wrapper)).toBe(2)
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('子任务 #3 · 目标设备')

    await wrapper.get('[data-testid="copy-binding-0"]').trigger('click')
    next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(4)
    expect(next[0]).toMatchObject({
      deviceIDs: [1],
      sourceType: 'group',
      commandGroupId: 10,
    })
    expect(next[1]).toMatchObject({
      deviceIDs: [],
      sourceType: 'group',
      commandGroupId: 10,
      commandsText: '',
    })
    expect(next[1]!.uid).not.toBe(next[0]!.uid)
    expect(lastActive(wrapper)).toBe(1)
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('子任务 #2 · 目标设备')
    expect(wrapper.text()).toContain('尚未选择设备')
  })

  it('moves drafts with boundary disables and keeps the moved active draft selected', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'first-command' }),
      draft({ deviceIDs: [2], sourceType: 'custom', commandsText: 'second-command' }),
    ])

    expect(wrapper.get('[data-testid="move-up-0"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-testid="move-down-1"]').attributes('disabled')).toBeDefined()

    await wrapper.get('[data-testid="move-down-0"]').trigger('click')
    let next = lastEmittedModel(wrapper)
    expect(next.map((item) => item.commandsText)).toEqual([
      'second-command',
      'first-command',
    ])
    expect(lastActive(wrapper)).toBe(1)
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('子任务 #2 · 目标设备')
    expect(
      (wrapper.get('[data-testid="binding-commands"]').element as HTMLTextAreaElement).value,
    ).toBe('first-command')

    await wrapper.get('[data-testid="move-up-1"]').trigger('click')
    next = lastEmittedModel(wrapper)
    expect(next.map((item) => item.commandsText)).toEqual([
      'first-command',
      'second-command',
    ])
    expect(lastActive(wrapper)).toBe(0)
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('子任务 #1 · 目标设备')
  })

  it('removes drafts, fixes the active index and resets the last remaining draft', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'first' }),
      draft({ deviceIDs: [2], sourceType: 'custom', commandsText: 'second' }),
    ])

    await wrapper.get('[data-testid="remove-binding-0"]').trigger('click')
    let next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(1)
    expect(next[0]!.commandsText).toBe('second')
    expect(lastActive(wrapper)).toBe(0)
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('共 1 个子任务 · 1 台设备')
    expect(wrapper.get('[data-testid="binding-item-0"]').text()).toContain('#1')

    const previousUid = (wrapper.props('modelValue') as BindingDraftItem[])[0]!.uid
    await wrapper.get('[data-testid="remove-binding-0"]').trigger('click')
    next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(1)
    expect(next[0]).toMatchObject({
      deviceIDs: [],
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: '',
    })
    expect(next[0]!.uid).not.toBe(previousUid)
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('共 1 个子任务 · 0 台设备')
    expect(wrapper.text()).toContain('尚未选择设备')
  })

  it('converts a referenced group into custom text and switches sources without losing text', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'group', commandGroupId: 10 }),
    ])

    expect(wrapper.text()).toContain('核心设备日常巡检')
    expect(wrapper.text()).toContain('display ip interface brief')
    expect(wrapper.text()).toContain('1.')
    expect(wrapper.text()).toContain('2.')

    const convertButton = findButton(wrapper, '转为自定义编辑')
    expect(convertButton).toBeDefined()
    await convertButton!.trigger('click')
    let next = lastEmittedModel(wrapper)
    expect(next[0]).toMatchObject({
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: 'display version\ndisplay arp\ndisplay ip interface brief',
    })
    await applyLatestModel(wrapper)
    expect(
      (wrapper.get('[data-testid="binding-commands"]').element as HTMLTextAreaElement).value,
    ).toBe('display version\ndisplay arp\ndisplay ip interface brief')

    const groupTab = wrapper.findAll('[role="tab"]').find((tab) => tab.text() === '引用命令组')
    expect(groupTab).toBeDefined()
    await groupTab!.trigger('click')
    next = lastEmittedModel(wrapper)
    expect(next[0]).toMatchObject({ sourceType: 'group', commandGroupId: 0 })
    expect(next[0]!.commandsText).toBe(
      'display version\ndisplay arp\ndisplay ip interface brief',
    )
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('请选择要引用的命令组')

    const customTab = wrapper.findAll('[role="tab"]').find((tab) => tab.text() === '自定义命令')
    expect(customTab).toBeDefined()
    await customTab!.trigger('click')
    next = lastEmittedModel(wrapper)
    expect(next[0]).toMatchObject({ sourceType: 'custom', commandGroupId: 0 })
    expect(next[0]!.commandsText).toBe(
      'display version\ndisplay arp\ndisplay ip interface brief',
    )
  })

  it('imports a command group into custom text, resets the select and clears the text', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'show version' }),
    ])

    await wrapper.get('[data-testid="binding-import-select"] select').setValue('10')
    let next = lastEmittedModel(wrapper)
    expect(next[0]).toMatchObject({
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText:
        'show version\ndisplay version\ndisplay arp\ndisplay ip interface brief',
    })
    await applyLatestModel(wrapper)
    expect(
      (wrapper.get('[data-testid="binding-import-select"] select').element as HTMLSelectElement)
        .value,
    ).toBe('')
    expect(
      (wrapper.get('[data-testid="binding-commands"]').element as HTMLTextAreaElement).value,
    ).toBe('show version\ndisplay version\ndisplay arp\ndisplay ip interface brief')

    await wrapper.get('[data-testid="clear-commands"]').trigger('click')
    next = lastEmittedModel(wrapper)
    expect(next[0]!.commandsText).toBe('')
    await applyLatestModel(wrapper)
    expect(wrapper.find('[data-testid="clear-commands"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('有效命令 0 条')
  })

  it('shows cross-draft duplicate device badges and tooltips, and removes devices and stale chips', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'first' }),
      draft({ deviceIDs: [1], sourceType: 'group', commandGroupId: 10 }),
      draft({ deviceIDs: [999], sourceType: 'custom', commandsText: 'stale' }),
    ])

    expect(wrapper.text()).toContain('1 台串行')
    expect(wrapper.get('[data-testid="binding-item-0"]').text()).toContain('含串行')
    expect(wrapper.get('[data-testid="binding-item-1"]').text()).toContain('含串行')
    expect(wrapper.get('[data-testid="binding-item-2"]').text()).not.toContain('含串行')
    expect(wrapper.text()).toContain('×2')
    const duplicateTooltip = wrapper.find(
      '[data-testid="binding-items-editor"] [data-content*="同时位于子任务"]',
    )
    expect(duplicateTooltip.exists()).toBe(true)
    expect(duplicateTooltip.attributes('data-content')).toBe(
      '同时位于子任务 #1、#2，执行时将按子任务顺序依次建立独立会话串行执行',
    )
    expect(wrapper.text()).toContain(
      '含 1 台跨子任务设备，执行时将按子任务顺序依次建立独立会话串行执行',
    )

    await wrapper.get('[data-testid="binding-item-2"]').trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('ID: 999')
    expect(wrapper.text()).toContain('已失效')
    await wrapper.get('button[aria-label="移除失效设备 999"]').trigger('click')
    let next = lastEmittedModel(wrapper)
    expect(next[2]).toMatchObject({ deviceIDs: [] })
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('尚未选择设备')

    await wrapper.get('[data-testid="binding-item-0"]').trigger('click')
    await nextTick()
    await wrapper.get('button[aria-label="移除设备 192.168.58.200"]').trigger('click')
    next = lastEmittedModel(wrapper)
    expect(next[0]).toMatchObject({ deviceIDs: [] })
    expect(next[1]!.deviceIDs).toEqual([1])
    await applyLatestModel(wrapper)
    expect(wrapper.text()).not.toContain('1 台串行')
    expect(wrapper.text()).not.toContain('含串行')
    expect(wrapper.text()).not.toContain('×2')
  })

  it('alerts when a referenced command group no longer exists and offers a fallback without groups', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'group', commandGroupId: 99 }),
    ])
    expect(wrapper.text()).toContain('命令组已失效')
    expect(wrapper.text()).toContain('原关联命令组 (ID: 99) 不存在')
    expect(wrapper.text()).toContain('请重新选择或切换为自定义命令')
    expect(wrapper.text()).not.toContain('转为自定义编辑')
    expect(wrapper.find('[role="alert"]').exists()).toBe(true)

    const noGroupsWrapper = mountEditor(
      [draft({ deviceIDs: [1], sourceType: 'group', commandGroupId: 0 })],
      { commandGroups: [] },
    )
    expect(noGroupsWrapper.text()).toContain('暂无可用命令组')
    const fallbackButton = findButton(noGroupsWrapper, '改用自定义命令')
    expect(fallbackButton).toBeDefined()
    await fallbackButton!.trigger('click')
    const next = lastEmittedModel(noGroupsWrapper)
    expect(next[0]).toMatchObject({ sourceType: 'custom', commandGroupId: 0 })
  })

  it('splits selected devices into independent drafts with strategy B and edits item devices through the selector modal', async () => {
    const wrapper = mountEditor([draft({ deviceIDs: [], sourceType: 'custom' })])
    await wrapper.get('[data-testid="split-binding"]').trigger('click')
    let modal = wrapper.findComponent(DeviceSelectorModalStub)
    expect(modal.exists()).toBe(true)
    expect(modal.props('title')).toBe('批量新增子任务')
    expect(modal.props('selectedIPs')).toEqual([])
    expect(modal.props('visible')).toBe(true)

    modal.vm.$emit('confirm', [devices[0], devices[1], devices[2]])
    await nextTick()
    let next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(3)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1], [2], [3]])
    expect(
      next.every(
        (item) =>
          item.sourceType === 'custom' &&
          item.commandGroupId === 0 &&
          item.commandsText === '',
      ),
    ).toBe(true)
    expect(lastActive(wrapper)).toBe(0)
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('共 3 个子任务 · 3 台设备')
    expect(wrapper.findComponent(DeviceSelectorModalStub).props('visible')).toBe(false)

    await wrapper.get('[data-testid="split-binding"]').trigger('click')
    modal = wrapper.findComponent(DeviceSelectorModalStub)
    expect(modal.props('selectedIPs')).toEqual([])
    modal.vm.$emit('confirm', [devices[3]])
    await nextTick()
    next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(4)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1], [2], [3], [4]])
    expect(lastActive(wrapper)).toBe(3)
    await applyLatestModel(wrapper)

    await wrapper.get('[data-testid="binding-item-0"]').trigger('click')
    await nextTick()
    const selectButton = findButton(wrapper, '选择设备')
    expect(selectButton).toBeDefined()
    await selectButton!.trigger('click')
    modal = wrapper.findComponent(DeviceSelectorModalStub)
    expect(modal.props('title')).toBe('选择目标设备')
    expect(modal.props('selectedIPs')).toEqual(['192.168.58.200'])
    modal.vm.$emit('confirm', [devices[0], devices[4]])
    await nextTick()
    next = lastEmittedModel(wrapper)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1, 5], [2], [3], [4]])
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('已选 2 台')
    expect(wrapper.text()).toContain('子任务 #1 · 目标设备')
  })

  it('filters with the search box only for longer lists and clears the filter from focusItem', async () => {
    const many = Array.from({ length: 7 }, (_, index) =>
      draft({
        deviceIDs: [(index % 3) + 1],
        sourceType: index === 3 ? 'group' : 'custom',
        commandGroupId: index === 3 ? 10 : 0,
        commandsText: index === 3 ? '' : 'command-' + index,
      }),
    )
    const wrapper = mountEditor(many)
    expect(wrapper.find('[data-testid="binding-search"]').exists()).toBe(true)

    await wrapper.get('[data-testid="binding-search"]').setValue('核心巡检')
    await nextTick()
    expect(wrapper.findAll('[data-testid^="binding-item-"]')).toHaveLength(1)
    expect(wrapper.find('[data-testid="binding-item-3"]').exists()).toBe(true)

    const vm = wrapper.vm as unknown as { focusItem: (index: number) => void }
    vm.focusItem(5)
    await nextTick()
    expect(
      (wrapper.get('[data-testid="binding-search"]').element as HTMLInputElement).value,
    ).toBe('')
    expect(wrapper.findAll('[data-testid^="binding-item-"]')).toHaveLength(7)
    expect(lastActive(wrapper)).toBe(5)
    expect(wrapper.text()).toContain('子任务 #6 · 目标设备')
  })

  it('emits edited custom commands and shows live validation counts', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: '' }),
    ])
    expect(wrapper.text()).toContain('有效命令 0 条')

    await wrapper.get('[data-testid="binding-commands"]').setValue(
      'show version\n\n show clock ',
    )
    await nextTick()
    const next = lastEmittedModel(wrapper)
    expect(next[0]!.commandsText).toBe('show version\n\n show clock ')
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('有效命令 2 条')
    expect(wrapper.get('[data-testid="binding-item-0"]').text()).toContain(
      '自定义 · 2 条命令',
    )
  })

  it('asks for confirmation when batch adding existing devices and appends them on confirm', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'one' }),
      draft({ deviceIDs: [2], sourceType: 'custom', commandsText: 'two' }),
    ])
    await wrapper.get('[data-testid="split-binding"]').trigger('click')
    const modal = wrapper.findComponent(DeviceSelectorModalStub)
    modal.vm.$emit('confirm', [devices[0], devices[1], devices[2]])
    await nextTick()

    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    const dialog = wrapper.get('[data-testid="conflict-dialog"]')
    expect(dialog.attributes('data-title')).toBe('检测到重复设备')
    expect(dialog.text()).toContain('以下设备已存在于其他子任务中')
    const conflictList = wrapper.get('[data-testid="conflict-device-list"]')
    expect(conflictList.text()).toContain('192.168.58.200')
    expect(conflictList.text()).toContain('已存在于子任务 #1')
    expect(conflictList.text()).toContain('192.168.58.201')
    expect(conflictList.text()).toContain('已存在于子任务 #2')
    expect(conflictList.text()).not.toContain('192.168.58.202')
    expect(wrapper.get('[data-testid="conflict-confirm"]').text()).toBe('仍作为新子任务添加')

    await wrapper.get('[data-testid="conflict-confirm"]').trigger('click')
    await nextTick()
    const next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(5)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1], [2], [1], [2], [3]])
    expect(lastActive(wrapper)).toBe(2)
    expect(wrapper.find('[data-testid="conflict-dialog"]').exists()).toBe(false)
    await applyLatestModel(wrapper)
    expect(wrapper.text()).toContain('共 5 个子任务 · 3 台设备')
  })

  it('skips existing devices on batch add and disables skip when every selected device already exists', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'one' }),
      draft({ deviceIDs: [2], sourceType: 'custom', commandsText: 'two' }),
    ])
    await wrapper.get('[data-testid="split-binding"]').trigger('click')
    let modal = wrapper.findComponent(DeviceSelectorModalStub)
    modal.vm.$emit('confirm', [devices[0], devices[1], devices[2]])
    await nextTick()
    expect(wrapper.find('[data-testid="conflict-dialog"]').exists()).toBe(true)

    await wrapper.get('[data-testid="conflict-skip"]').trigger('click')
    await nextTick()
    let next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(3)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1], [2], [3]])
    expect(wrapper.find('[data-testid="conflict-dialog"]').exists()).toBe(false)
    await applyLatestModel(wrapper)

    await wrapper.get('[data-testid="split-binding"]').trigger('click')
    modal = wrapper.findComponent(DeviceSelectorModalStub)
    modal.vm.$emit('confirm', [devices[0], devices[1]])
    await nextTick()
    expect(wrapper.find('[data-testid="conflict-dialog"]').exists()).toBe(true)
    expect(wrapper.get('[data-testid="conflict-skip"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-testid="dialog-footer-left"]').text()).toContain(
      '所选设备均已存在，没有可新增的新设备',
    )
    const emittedBeforeCancel = wrapper.emitted('update:modelValue')?.length ?? 0
    await wrapper.get('[data-testid="conflict-cancel"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="conflict-dialog"]').exists()).toBe(false)
    expect(wrapper.emitted('update:modelValue')?.length ?? 0).toBe(emittedBeforeCancel)
    next = lastEmittedModel(wrapper)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1], [2], [3]])
  })

  it('confirms item device selection that introduces devices from other subtasks', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'one' }),
      draft({ deviceIDs: [1, 2], sourceType: 'custom', commandsText: 'two' }),
      draft({ deviceIDs: [3], sourceType: 'custom', commandsText: 'three' }),
    ])
    await findButton(wrapper, '选择设备')!.trigger('click')
    const modal = wrapper.findComponent(DeviceSelectorModalStub)
    modal.vm.$emit('confirm', [devices[0], devices[1], devices[3]])
    await nextTick()

    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.find('[data-testid="conflict-dialog"]').exists()).toBe(true)
    const conflictList = wrapper.get('[data-testid="conflict-device-list"]')
    expect(conflictList.text()).toContain('192.168.58.201')
    expect(conflictList.text()).toContain('已存在于子任务 #2')
    expect(wrapper.get('[data-testid="conflict-confirm"]').text()).toBe(
      '仍然绑定（按顺序串行）',
    )

    await wrapper.get('[data-testid="conflict-confirm"]').trigger('click')
    await nextTick()
    const next = lastEmittedModel(wrapper)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1, 2, 4], [1, 2], [3]])
    expect(wrapper.find('[data-testid="conflict-dialog"]').exists()).toBe(false)
  })

  it('keeps original devices plus fresh devices when skipping conflicts on item selection', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'one' }),
      draft({ deviceIDs: [1, 2], sourceType: 'custom', commandsText: 'two' }),
      draft({ deviceIDs: [3], sourceType: 'custom', commandsText: 'three' }),
    ])
    await findButton(wrapper, '选择设备')!.trigger('click')
    const modal = wrapper.findComponent(DeviceSelectorModalStub)
    modal.vm.$emit('confirm', [devices[0], devices[1], devices[3]])
    await nextTick()
    expect(wrapper.find('[data-testid="conflict-dialog"]').exists()).toBe(true)

    await wrapper.get('[data-testid="conflict-skip"]').trigger('click')
    await nextTick()
    const next = lastEmittedModel(wrapper)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1, 4], [1, 2], [3]])
    expect(wrapper.find('[data-testid="conflict-dialog"]').exists()).toBe(false)
  })

  it('updates item devices without a conflict dialog when keeping an existing cross-subtask device and adding fresh ones', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'one' }),
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'two' }),
    ])
    await findButton(wrapper, '选择设备')!.trigger('click')
    const modal = wrapper.findComponent(DeviceSelectorModalStub)
    modal.vm.$emit('confirm', [devices[0], devices[3]])
    await nextTick()

    expect(wrapper.find('[data-testid="conflict-dialog"]').exists()).toBe(false)
    const next = lastEmittedModel(wrapper)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1, 4], [1]])
  })

  it('opens the excel import modal and handles append imports over an initial empty draft and onto existing drafts', async () => {
    const wrapper = mountEditor([draft({ deviceIDs: [], sourceType: 'custom' })])
    await wrapper.get('[data-testid="open-excel-import"]').trigger('click')
    await nextTick()
    let modal = wrapper.findComponent(BindingExcelImportModalStub)
    expect(modal.exists()).toBe(true)
    expect(modal.props('modelValue')).toBe(true)
    expect(modal.props('existingDrafts')).toHaveLength(1)
    expect(modal.props('allDevices')).toHaveLength(5)

    const imported = [
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'show version' }),
      draft({ deviceIDs: [2], sourceType: 'custom', commandsText: 'display arp' }),
    ]
    modal.vm.$emit('import', { drafts: imported, mode: 'append' })
    await nextTick()
    let next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(2)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1], [2]])
    expect(next.map((item) => item.uid)).toEqual([imported[0]!.uid, imported[1]!.uid])
    expect(lastActive(wrapper)).toBe(0)
    expect(toastSuccessMock).toHaveBeenCalledWith('已导入 2 个子任务')
    await applyLatestModel(wrapper)

    modal = wrapper.findComponent(BindingExcelImportModalStub)
    expect(modal.props('existingDrafts')).toHaveLength(2)
    modal.vm.$emit('update:modelValue', false)
    await nextTick()
    expect(wrapper.find('[data-testid="excel-import-modal"]').exists()).toBe(false)

    await wrapper.get('[data-testid="open-excel-import"]').trigger('click')
    modal = wrapper.findComponent(BindingExcelImportModalStub)
    const appended = draft({
      deviceIDs: [3],
      sourceType: 'custom',
      commandsText: 'display version',
    })
    toastSuccessMock.mockClear()
    modal.vm.$emit('import', { drafts: [appended], mode: 'append' })
    await nextTick()
    next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(3)
    expect(next.map((item) => item.deviceIDs)).toEqual([[1], [2], [3]])
    expect(next[2]!.uid).toBe(appended.uid)
    expect(lastActive(wrapper)).toBe(2)
    expect(toastSuccessMock).toHaveBeenCalledWith('已导入 1 个子任务')
  })

  it('replaces drafts when an import arrives in replace mode', async () => {
    const wrapper = mountEditor([
      draft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'one' }),
      draft({ deviceIDs: [2], sourceType: 'custom', commandsText: 'two' }),
    ])
    await wrapper.get('[data-testid="open-excel-import"]').trigger('click')
    await nextTick()
    const modal = wrapper.findComponent(BindingExcelImportModalStub)
    const imported = [
      draft({ deviceIDs: [3], sourceType: 'custom', commandsText: 'display arp' }),
    ]
    modal.vm.$emit('import', { drafts: imported, mode: 'replace' })
    await nextTick()
    const next = lastEmittedModel(wrapper)
    expect(next).toHaveLength(1)
    expect(next[0]!.uid).toBe(imported[0]!.uid)
    expect(next[0]!.deviceIDs).toEqual([3])
    expect(lastActive(wrapper)).toBe(0)
    expect(toastSuccessMock).toHaveBeenCalledWith('已替换并导入 1 个子任务')
  })
})
