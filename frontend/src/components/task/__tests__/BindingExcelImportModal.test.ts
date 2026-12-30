import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent, nextTick, type PropType } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BindingExcelImportModal from '../BindingExcelImportModal.vue'
import type { BindingDraftItem } from '../bindingUtils'
import type {
  BindingSpreadsheetColumn,
  BindingSpreadsheetIssue,
  BindingSpreadsheetParseResult,
  BindingSpreadsheetSheet,
  DeviceAsset,
} from '../../../services/api'

enableAutoUnmount(afterEach)

const apiMocks = vi.hoisted(() => ({
  selectFile: vi.fn(),
  saveFile: vi.fn(),
  parseBindingSpreadsheet: vi.fn(),
  exportBindingExcelTemplate: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/shared/api/os', () => ({
  selectFile: apiMocks.selectFile,
  saveFile: apiMocks.saveFile,
}))

vi.mock('@/shared/composables/useToast', () => {
  const toastApi = {
    items: { value: [] },
    success: apiMocks.toastSuccess,
    error: apiMocks.toastError,
    warning: vi.fn(),
    info: vi.fn(),
    dismiss: vi.fn(),
    clear: vi.fn(),
  }
  return {
    toast: toastApi,
    useToast: () => toastApi,
  }
})

vi.mock('../../../services/api', () => ({
  TaskGroupAPI: {
    parseBindingSpreadsheet: apiMocks.parseBindingSpreadsheet,
    exportBindingExcelTemplate: apiMocks.exportBindingExcelTemplate,
  },
}))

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

const DialogStub = defineComponent({
  name: 'Dialog',
  props: {
    open: { type: Boolean, default: false },
    title: { type: String, default: '' },
    size: { type: String, default: 'md' },
    padded: { type: Boolean, default: true },
    bodyClass: { type: String, default: '' },
  },
  emits: ['update:open'],
  template: `
    <div v-if="open" data-testid="dialog" :data-size="size" :data-padded="String(padded)">
      <header><h2>{{ title }}</h2><slot name="title-extra" /></header>
      <div data-testid="dialog-body"><slot /></div>
      <footer>
        <div data-testid="dialog-footer-left"><slot name="footer-left" /></div>
        <div data-testid="dialog-footer"><slot name="footer" /></div>
      </footer>
    </div>
  `,
})

const devices = [
  { id: 1, ip: '192.168.1.1', protocol: 'SSH', group: 'core', vendor: 'huawei', tags: [] },
  { id: 2, ip: '192.168.1.2', protocol: 'SSH', group: 'access', vendor: 'huawei', tags: [] },
  { id: 3, ip: '192.168.1.3', protocol: 'SSH', group: 'access', vendor: 'h3c', tags: [] },
] as unknown as DeviceAsset[]

function makeColumn(overrides: Partial<BindingSpreadsheetColumn> = {}): BindingSpreadsheetColumn {
  return {
    columnIndex: 0,
    columnLetter: 'A',
    rawHeader: '192.168.1.1',
    ip: '192.168.1.1',
    deviceId: 1,
    deviceFound: true,
    invalidIp: false,
    commands: ['display version'],
    emptyCommands: false,
    duplicateInSheet: false,
    duplicateColLetters: [],
    ...overrides,
  }
}

function makeIssue(overrides: Partial<BindingSpreadsheetIssue> = {}): BindingSpreadsheetIssue {
  return {
    columnLetter: 'B',
    rawHeader: '192.168.1.99',
    reason: 'unregistered_ip',
    message: 'IP 192.168.1.99 未在设备资产中录入',
    ...overrides,
  }
}

interface SheetInput {
  sheetName?: string
  columns?: BindingSpreadsheetColumn[]
  blockingIssues?: BindingSpreadsheetIssue[]
  emptyCommandIssues?: BindingSpreadsheetIssue[]
  duplicateIpsInSheet?: string[]
  totalColumns?: number
  importableColumns?: number
  totalCommands?: number
  canImport?: boolean
}

function makeSheet(input: SheetInput = {}): BindingSpreadsheetSheet {
  const columns = input.columns ?? []
  const blockingIssues = input.blockingIssues ?? []
  const importableColumns =
    input.importableColumns ??
    columns.filter(
      (column) =>
        !column.invalidIp &&
        column.deviceFound &&
        column.deviceId > 0 &&
        !column.emptyCommands &&
        column.commands.length > 0,
    ).length
  const totalCommands =
    input.totalCommands ??
    columns.reduce(
      (sum, column) => sum + column.commands.filter((command) => command.trim().length > 0).length,
      0,
    )
  return {
    sheetName: input.sheetName ?? 'Sheet1',
    columns,
    blockingIssues,
    emptyCommandIssues: input.emptyCommandIssues ?? [],
    duplicateIpsInSheet: input.duplicateIpsInSheet ?? [],
    totalColumns: input.totalColumns ?? columns.length,
    importableColumns,
    totalCommands,
    canImport: input.canImport ?? blockingIssues.length === 0,
  }
}

function makeParseResult(sheets: BindingSpreadsheetSheet[]): BindingSpreadsheetParseResult {
  return {
    filePath: 'C:/imports/tasks.xlsx',
    fileName: 'tasks.xlsx',
    fileType: 'xlsx',
    sheets,
  }
}

function makeDraft(overrides: Partial<BindingDraftItem> = {}): BindingDraftItem {
  return {
    uid: overrides.uid ?? 'existing-1',
    deviceIDs: overrides.deviceIDs ?? [],
    sourceType: overrides.sourceType ?? 'custom',
    commandGroupId: overrides.commandGroupId ?? 0,
    commandsText: overrides.commandsText ?? '',
  }
}

function mountModal(
  options: {
    modelValue?: boolean
    existingDrafts?: BindingDraftItem[]
    allDevices?: DeviceAsset[]
  } = {},
) {
  return mount(BindingExcelImportModal, {
    props: {
      modelValue: options.modelValue ?? true,
      existingDrafts: options.existingDrafts ?? [],
      allDevices: options.allDevices ?? devices,
    },
    global: {
      stubs: {
        Dialog: DialogStub,
        Select: SelectStub,
      },
    },
  })
}

type ModalWrapper = ReturnType<typeof mountModal>

interface ImportPayload {
  drafts: BindingDraftItem[]
  mode: 'append' | 'replace'
}

function lastImportPayload(wrapper: ModalWrapper): ImportPayload {
  const events = wrapper.emitted('import')
  const last = events?.[events.length - 1]?.[0]
  expect(last).toBeTruthy()
  return last as ImportPayload
}

function summarizeDrafts(drafts: BindingDraftItem[]) {
  return drafts.map((draft) => ({
    deviceIDs: draft.deviceIDs,
    sourceType: draft.sourceType,
    commandGroupId: draft.commandGroupId,
    commandsText: draft.commandsText,
  }))
}

async function importFile(
  wrapper: ModalWrapper,
  parseResult: BindingSpreadsheetParseResult,
): Promise<void> {
  apiMocks.selectFile.mockResolvedValue('C:/imports/tasks.xlsx')
  apiMocks.parseBindingSpreadsheet.mockResolvedValue(parseResult)
  await wrapper.get('[data-testid="excel-select-file"]').trigger('click')
  await flushPromises()
  await nextTick()
}

function conflictColumns(): BindingSpreadsheetColumn[] {
  return [
    makeColumn({
      columnLetter: 'A',
      rawHeader: '192.168.1.1',
      ip: '192.168.1.1',
      deviceId: 1,
      commands: ['display version', 'display clock'],
    }),
    makeColumn({
      columnLetter: 'B',
      rawHeader: '192.168.1.2',
      ip: '192.168.1.2',
      deviceId: 2,
      commands: ['display arp', 'display mac-address'],
    }),
    makeColumn({
      columnLetter: 'C',
      rawHeader: '192.168.1.3',
      ip: '192.168.1.3',
      deviceId: 3,
      commands: ['display vlan', 'display interface brief'],
    }),
  ]
}

const ALL_EXPECTED_DRAFTS = [
  {
    deviceIDs: [1],
    sourceType: 'custom',
    commandGroupId: 0,
    commandsText: 'display version\ndisplay clock',
  },
  {
    deviceIDs: [2],
    sourceType: 'custom',
    commandGroupId: 0,
    commandsText: 'display arp\ndisplay mac-address',
  },
  {
    deviceIDs: [3],
    sourceType: 'custom',
    commandGroupId: 0,
    commandsText: 'display vlan\ndisplay interface brief',
  },
]

async function mountConflictModal(): Promise<ModalWrapper> {
  const wrapper = mountModal({
    existingDrafts: [makeDraft({ deviceIDs: [1], commandsText: 'display version' })],
  })
  await importFile(wrapper, makeParseResult([makeSheet({ columns: conflictColumns() })]))
  return wrapper
}

describe('BindingExcelImportModal', () => {
  beforeEach(() => {
    apiMocks.selectFile.mockReset()
    apiMocks.saveFile.mockReset()
    apiMocks.parseBindingSpreadsheet.mockReset()
    apiMocks.exportBindingExcelTemplate.mockReset()
    apiMocks.toastSuccess.mockReset()
    apiMocks.toastError.mockReset()
  })

  it('空态展示格式示例，点击下载示例模板调用保存与导出并弹出成功 toast', async () => {
    const wrapper = mountModal()
    expect(wrapper.find('[data-testid="dialog"]').exists()).toBe(true)

    const text = wrapper.text()
    expect(text).toContain('从 Excel / CSV 导入子任务')
    expect(text).toContain('192.168.1.1')
    expect(text).toContain('192.168.1.2')
    expect(text).toContain('192.168.1.3')
    expect(text).toContain('display version')
    expect(text).toContain('Alt+Enter')
    expect(text).toContain('设备资产')
    expect(text).toContain('.xlsx')
    expect(text).toContain('.csv')
    expect(text).toContain('GBK')
    expect(wrapper.find('[role="radiogroup"][aria-label="导入方式"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="confirm-excel-import"]').exists()).toBe(true)

    apiMocks.saveFile.mockResolvedValue('C:/exports/template.xlsx')
    apiMocks.exportBindingExcelTemplate.mockResolvedValue(undefined)

    await wrapper.get('[data-testid="excel-download-template"]').trigger('click')
    await flushPromises()

    expect(apiMocks.saveFile).toHaveBeenCalledWith(
      '保存子任务导入模板',
      'NetWeaverGo_子任务导入模板.xlsx',
      { notify: false },
    )
    expect(apiMocks.exportBindingExcelTemplate).toHaveBeenCalledWith('C:/exports/template.xlsx')
    expect(apiMocks.toastSuccess).toHaveBeenCalledWith('导入模板已保存')
  })

  it('取消保存模板时不会调用导出接口', async () => {
    const wrapper = mountModal()
    apiMocks.saveFile.mockResolvedValue('')

    await wrapper.get('[data-testid="excel-download-template"]').trigger('click')
    await flushPromises()

    expect(apiMocks.exportBindingExcelTemplate).not.toHaveBeenCalled()
    expect(apiMocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('解析到未录入 IP 时展示阻断告警列表并严格禁用确认导入', async () => {
    const blockingSheet = makeSheet({
      sheetName: 'Sheet1',
      columns: [
        makeColumn({
          columnLetter: 'A',
          rawHeader: '192.168.1.1',
          ip: '192.168.1.1',
          deviceId: 1,
          commands: ['display version'],
        }),
        makeColumn({
          columnLetter: 'B',
          rawHeader: '192.168.1.99',
          ip: '192.168.1.99',
          deviceId: 0,
          deviceFound: false,
          commands: ['display arp'],
        }),
      ],
      blockingIssues: [
        makeIssue({
          columnLetter: 'B',
          rawHeader: '192.168.1.99',
          reason: 'unregistered_ip',
          message: 'IP 192.168.1.99 未在设备资产中录入',
        }),
      ],
      canImport: false,
    })
    const wrapper = mountModal()
    await importFile(wrapper, makeParseResult([blockingSheet]))

    expect(apiMocks.selectFile).toHaveBeenCalledWith(
      '选择子任务导入文件',
      'Excel / CSV 文件 (*.xlsx;*.csv)',
      '*.xlsx;*.csv',
      { notify: false },
    )
    expect(apiMocks.parseBindingSpreadsheet).toHaveBeenCalledWith('C:/imports/tasks.xlsx')

    const alert = wrapper.get('[data-testid="excel-blocking-alert"]')
    expect(alert.text()).toContain('B 列')
    expect(alert.text()).toContain('IP 192.168.1.99 未在设备资产中录入')
    expect(alert.text()).toContain('设备资产')

    const confirm = wrapper.get('[data-testid="confirm-excel-import"]')
    expect((confirm.element as HTMLButtonElement).disabled).toBe(true)
    expect(confirm.attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('工作表: Sheet1')
    expect(wrapper.text()).toContain('1 列可导入 · 2 条命令')
  })

  it('多工作表可切换：Sheet 1 阻断，切到 Sheet 2 后可导入并展示命令预览', async () => {
    const blockedSheet = makeSheet({
      sheetName: 'Sheet 1',
      columns: [
        makeColumn({
          columnLetter: 'A',
          rawHeader: '192.168.1.99',
          ip: '192.168.1.99',
          deviceId: 0,
          deviceFound: false,
          commands: ['display version'],
        }),
      ],
      blockingIssues: [
        makeIssue({
          columnLetter: 'A',
          rawHeader: '192.168.1.99',
          reason: 'unregistered_ip',
          message: 'IP 192.168.1.99 未在设备资产中录入',
        }),
      ],
      canImport: false,
    })
    const importableSheet = makeSheet({
      sheetName: 'Sheet 2',
      columns: [
        makeColumn({
          columnLetter: 'A',
          rawHeader: '192.168.1.1',
          ip: '192.168.1.1',
          deviceId: 1,
          commands: ['display version', 'display clock'],
        }),
        makeColumn({
          columnLetter: 'B',
          rawHeader: '192.168.1.2',
          ip: '192.168.1.2',
          deviceId: 2,
          commands: ['system-view', 'interface GigabitEthernet0/0/1', 'display this'],
          duplicateInSheet: true,
          duplicateColLetters: ['A'],
        }),
      ],
      duplicateIpsInSheet: ['192.168.1.2'],
    })
    const wrapper = mountModal()
    await importFile(wrapper, makeParseResult([blockedSheet, importableSheet]))

    expect(wrapper.find('[data-testid="excel-blocking-alert"]').exists()).toBe(true)
    expect((wrapper.get('[data-testid="confirm-excel-import"]').element as HTMLButtonElement).disabled).toBe(true)

    const sheetSelect = wrapper.get('[data-testid="excel-sheet-select"] select')
    const options = sheetSelect.findAll('option').map((option) => option.text())
    expect(options).toContain('Sheet 1 (0 列可导入)')
    expect(options).toContain('Sheet 2 (2 列可导入)')

    await sheetSelect.setValue('1')
    await nextTick()

    expect(wrapper.find('[data-testid="excel-blocking-alert"]').exists()).toBe(false)
    expect((wrapper.get('[data-testid="confirm-excel-import"]').element as HTMLButtonElement).disabled).toBe(false)
    expect(wrapper.find('[data-testid="excel-duplicate-ip-alert"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('表内重复')

    await wrapper.get('[data-testid="excel-column-1"]').trigger('click')
    await nextTick()

    const preview = wrapper.get('[data-testid="excel-command-preview"]')
    const previewText = preview.text()
    expect(previewText).toContain('1.')
    expect(previewText).toContain('system-view')
    expect(previewText).toContain('interface GigabitEthernet0/0/1')
    expect(previewText).toContain('display this')
    expect(previewText).not.toContain('display version')
    expect(previewText).not.toContain('display clock')
  })

  it('追加模式下检测到与 existingDrafts 重复设备时展示冲突提示并支持策略切换', async () => {
    const wrapper = await mountConflictModal()

    const conflictAlert = wrapper.get('[data-testid="excel-existing-conflict-alert"]')
    expect(conflictAlert.text()).toContain('192.168.1.1（已存在于子任务 #1）')
    expect(wrapper.find('[data-testid="excel-conflict-strategy"]').exists()).toBe(true)
    expect(wrapper.get('[data-testid="excel-conflict-strategy-skip"]').text()).toContain(
      '跳过已有设备（仅导入其余 2 个新子任务）',
    )
    expect(wrapper.get('[data-testid="excel-conflict-strategy-keep"]').text()).toContain(
      '保留全部（同设备按顺序串行执行，独立会话）',
    )
    expect(wrapper.get('[data-testid="excel-footer-summary"]').text()).toContain(
      '将追加 3 个子任务（共 6 条命令）',
    )

    const modeGroup = wrapper.get('[role="radiogroup"][aria-label="导入方式"]')
    expect(modeGroup.text()).toContain('追加到现有子任务')
    expect(modeGroup.text()).toContain('替换现有子任务')
    expect(
      wrapper.get('[data-testid="excel-conflict-strategy-keep"]').attributes('aria-pressed'),
    ).toBe('true')
    expect(wrapper.text()).toContain('与现有重复')

    await wrapper.get('[data-testid="excel-conflict-strategy-skip"]').trigger('click')
    await nextTick()
    expect(wrapper.get('[data-testid="excel-footer-summary"]').text()).toContain(
      '将追加 2 个子任务（共 4 条命令）',
    )
    expect(
      wrapper.get('[data-testid="excel-conflict-strategy-skip"]').attributes('aria-pressed'),
    ).toBe('true')
    expect(wrapper.text()).toContain('将跳过')
    expect(wrapper.text()).not.toContain('与现有重复')

    await wrapper.get('[data-testid="excel-conflict-strategy-keep"]').trigger('click')
    await nextTick()
    expect(wrapper.get('[data-testid="excel-footer-summary"]').text()).toContain(
      '将追加 3 个子任务（共 6 条命令）',
    )
  })

  it('追加模式保留全部时 emit 全部可导入列', async () => {
    const wrapper = await mountConflictModal()

    await wrapper.get('[data-testid="excel-conflict-strategy-keep"]').trigger('click')
    await wrapper.get('[data-testid="confirm-excel-import"]').trigger('click')
    await nextTick()

    const payload = lastImportPayload(wrapper)
    expect(payload.mode).toBe('append')
    expect(summarizeDrafts(payload.drafts)).toEqual(ALL_EXPECTED_DRAFTS)

    const uids = payload.drafts.map((draft) => draft.uid)
    expect(uids.every((uid) => uid.length > 0)).toBe(true)
    expect(new Set(uids).size).toBe(payload.drafts.length)

    const closing = wrapper.emitted('update:modelValue')
    expect(closing?.[closing.length - 1]).toEqual([false])
  })

  it('追加模式跳过已有设备时 emit 排除冲突列', async () => {
    const wrapper = await mountConflictModal()

    await wrapper.get('[data-testid="excel-conflict-strategy-skip"]').trigger('click')
    await nextTick()
    await wrapper.get('[data-testid="confirm-excel-import"]').trigger('click')
    await nextTick()

    const payload = lastImportPayload(wrapper)
    expect(payload.mode).toBe('append')
    expect(summarizeDrafts(payload.drafts)).toEqual([ALL_EXPECTED_DRAFTS[1], ALL_EXPECTED_DRAFTS[2]])
  })

  it('切换替换现有子任务模式后 emit 全部列且 mode 为 replace', async () => {
    const wrapper = await mountConflictModal()

    await wrapper.get('[data-testid="excel-conflict-strategy-skip"]').trigger('click')
    await nextTick()
    await wrapper.get('[data-testid="excel-import-mode-replace"]').trigger('click')
    await nextTick()

    expect(wrapper.find('[data-testid="excel-existing-conflict-alert"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="excel-footer-summary"]').text()).toContain(
      '将替换为 3 个子任务（共 6 条命令）',
    )
    expect(
      wrapper.get('[data-testid="excel-import-mode-replace"]').attributes('aria-checked'),
    ).toBe('true')

    await wrapper.get('[data-testid="confirm-excel-import"]').trigger('click')
    await nextTick()

    const payload = lastImportPayload(wrapper)
    expect(payload.mode).toBe('replace')
    expect(summarizeDrafts(payload.drafts)).toEqual(ALL_EXPECTED_DRAFTS)
  })

  it('取消选择文件时不调用解析接口', async () => {
    const wrapper = mountModal()
    apiMocks.selectFile.mockResolvedValue('')

    await wrapper.get('[data-testid="excel-select-file"]').trigger('click')
    await flushPromises()

    expect(apiMocks.parseBindingSpreadsheet).not.toHaveBeenCalled()
  })

  it('解析失败时展示错误并弹出错误 toast，重新打开弹窗时重置错误', async () => {
    apiMocks.selectFile.mockResolvedValue('C:/imports/broken.xlsx')
    apiMocks.parseBindingSpreadsheet.mockRejectedValue(new Error('表格解析失败'))
    const wrapper = mountModal()

    await wrapper.get('[data-testid="excel-select-file"]').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-testid="excel-parse-error"]').text()).toContain('表格解析失败')
    expect(apiMocks.toastError).toHaveBeenCalled()

    await wrapper.setProps({ modelValue: false })
    await nextTick()
    expect(wrapper.find('[data-testid="dialog"]').exists()).toBe(false)

    await wrapper.setProps({ modelValue: true })
    await nextTick()
    expect(wrapper.find('[data-testid="excel-parse-error"]').exists()).toBe(false)
  })
})
