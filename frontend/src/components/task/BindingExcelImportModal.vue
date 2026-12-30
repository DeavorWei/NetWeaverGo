<template>
  <Dialog
    v-model:open="dialogOpen"
    title="从 Excel / CSV 导入子任务"
    size="xl"
    :padded="false"
    class="h-[82vh]"
    body-class="flex flex-1 flex-col overflow-hidden"
  >
    <Alert
      v-if="parseError"
      variant="destructive"
      data-testid="excel-parse-error"
      class="mx-5 mt-3 shrink-0"
    >
      {{ parseError }}
    </Alert>

    <div
      v-if="parsing"
      data-testid="excel-parsing"
      class="flex shrink-0 items-center gap-2 border-b border-border/70 bg-muted/20 px-5 py-2 text-xs text-muted-foreground"
    >
      <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
      正在解析文件…
    </div>

    <!-- 未选文件空态 -->
    <div
      v-if="!parseResult"
      class="scrollbar-custom flex min-h-0 flex-1 flex-col items-center justify-center gap-5 overflow-y-auto px-5 py-6"
    >
      <div class="flex max-w-2xl flex-col items-center gap-1.5 text-center">
        <div class="flex size-10 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          <Files class="size-5" aria-hidden="true" />
        </div>
        <h3 class="text-sm font-medium text-foreground">按设备列填写命令，一次导入多条子任务</h3>
        <p class="text-xs text-muted-foreground">
          每一列对应一台设备，第 1 行为设备 IP，第 2 行起为该设备的执行命令。
        </p>
      </div>

      <div class="w-full max-w-xl overflow-hidden rounded-lg border border-border/70">
        <div class="border-b border-border/70 bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
          示例：3 台设备 × 3 条命令
        </div>
        <div class="overflow-x-auto">
          <table class="w-full table-fixed border-collapse text-left text-[11px]">
            <tbody>
              <tr class="bg-muted/40 font-mono font-medium text-foreground">
                <td class="border-b border-r border-border/60 px-2.5 py-1.5">192.168.1.1</td>
                <td class="border-b border-r border-border/60 px-2.5 py-1.5">192.168.1.2</td>
                <td class="border-b border-border/60 px-2.5 py-1.5">192.168.1.3</td>
              </tr>
              <tr
                v-for="(row, rowIndex) in exampleCommandRows"
                :key="'example-row-' + rowIndex"
                class="align-top"
              >
                <td
                  v-for="(cell, cellIndex) in row"
                  :key="'example-cell-' + rowIndex + '-' + cellIndex"
                  class="border-b border-r border-border/60 px-2.5 py-1.5 font-mono text-muted-foreground"
                  :class="cellIndex === 2 ? 'border-r-0' : ''"
                >
                  {{ cell }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <ul class="max-w-xl list-disc space-y-1.5 pl-4 text-xs text-muted-foreground">
        <li>第 1 行为目标设备 IP，且所有 IP 必须已录入「设备资产」；</li>
        <li>
          每列第 2 行起逐行填写该设备要执行的命令（支持单元格内 Alt+Enter 换行拆条，空行自动忽略）；
        </li>
        <li>支持 .xlsx 多工作表切换，兼容 .csv（自动识别 UTF-8 / GBK）。</li>
      </ul>

      <div class="flex flex-wrap items-center justify-center gap-2">
        <Button
          variant="default"
          :loading="parsing"
          data-testid="excel-select-file"
          @click="chooseFile"
        >
          <Files class="size-4" aria-hidden="true" />
          选择 Excel / CSV 文件
        </Button>
        <Button
          variant="outline"
          :loading="exporting"
          data-testid="excel-download-template"
          @click="downloadTemplate"
        >
          <Download class="size-4" aria-hidden="true" />
          下载示例模板
        </Button>
      </div>
    </div>

    <!-- 已解析预览态 -->
    <template v-else-if="activeSheet">
      <div
        class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/70 px-5 py-2.5"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <Badge
            v-if="parseResult.fileName"
            variant="secondary"
            size="sm"
            class="max-w-48 truncate font-mono"
            :title="parseResult.fileName"
          >
            {{ parseResult.fileName }}
          </Badge>
          <template v-if="hasMultipleSheets">
            <span class="shrink-0 text-[11px] text-muted-foreground">工作表</span>
            <div class="w-64 max-w-full" data-testid="excel-sheet-select">
              <Select
                :model-value="activeSheetIndex"
                :options="sheetSelectOptions"
                placeholder="选择工作表"
                size="sm"
                @update:model-value="handleSheetChange"
              />
            </div>
          </template>
          <template v-else>
            <Badge variant="outline" size="sm" class="font-mono">
              工作表: {{ activeSheet.sheetName }}
            </Badge>
            <span class="text-[11px] text-muted-foreground tabular-nums">
              {{ activeSheet.importableColumns }} 列可导入 · {{ activeSheet.totalCommands }} 条命令
            </span>
          </template>
        </div>

        <div class="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            :loading="parsing"
            data-testid="excel-select-file"
            @click="chooseFile"
          >
            <Files class="size-3.5" aria-hidden="true" />
            更换文件
          </Button>
          <Button
            variant="ghost"
            size="sm"
            :loading="exporting"
            data-testid="excel-download-template"
            @click="downloadTemplate"
          >
            <Download class="size-3.5" aria-hidden="true" />
            下载模板
          </Button>
          <template v-if="hasExistingNonEmptyDrafts">
            <span class="text-[11px] text-muted-foreground">导入方式</span>
            <div
              role="radiogroup"
              aria-label="导入方式"
              class="inline-flex h-7 items-center gap-0.5 rounded-lg border border-border/60 bg-muted p-0.5"
            >
              <button
                v-for="option in importModeOptions"
                :key="option.value"
                type="button"
                role="radio"
                :aria-checked="importMode === option.value"
                :data-testid="'excel-import-mode-' + option.value"
                class="inline-flex h-full items-center rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                :class="importMode === option.value ? 'bg-card text-foreground shadow-xs' : 'text-text-secondary hover:text-foreground'"
                @click="setImportMode(option.value)"
              >
                {{ option.label }}
              </button>
            </div>
          </template>
        </div>
      </div>

      <!-- 校验与冲突提示区 -->
      <div
        v-if="hasSheetHints"
        class="scrollbar-custom max-h-56 shrink-0 space-y-2 overflow-y-auto border-b border-border/70 px-5 py-3"
      >
        <Alert
          v-if="activeSheet.blockingIssues.length > 0"
          variant="destructive"
          data-testid="excel-blocking-alert"
          title="以下设备或列无法导入"
        >
          <p class="text-xs">请先到「设备资产」补录设备或修正表格后再导入：</p>
          <ul class="scrollbar-custom mt-1 max-h-24 space-y-1 overflow-y-auto text-xs">
            <li
              v-for="(issue, index) in activeSheet.blockingIssues"
              :key="'blocking-' + index"
              class="flex items-start gap-2"
            >
              <span v-if="issue.columnLetter" class="shrink-0 font-mono">{{ issue.columnLetter }} 列</span>
              <span class="min-w-0 flex-1 break-words">{{ issue.message || issue.rawHeader || issue.reason }}</span>
            </li>
          </ul>
        </Alert>

        <Alert
          v-if="activeSheet.emptyCommandIssues.length > 0"
          variant="warning"
          data-testid="excel-empty-commands-alert"
          title="空命令列将被跳过"
        >
          <p class="text-xs">以下列第 2 行起没有有效命令，导入时将自动跳过：</p>
          <ul class="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs font-mono">
            <li
              v-for="(issue, index) in activeSheet.emptyCommandIssues"
              :key="'empty-command-' + index"
            >
              {{ issue.columnLetter || '—' }} 列<span v-if="issue.rawHeader"> · {{ issue.rawHeader }}</span>
            </li>
          </ul>
        </Alert>

        <Alert
          v-if="activeSheet.duplicateIpsInSheet.length > 0"
          variant="info"
          data-testid="excel-duplicate-ip-alert"
          title="工作表内存在重复 IP 列"
        >
          同工作表内存在重复 IP 列（<span class="font-mono">{{ activeSheet.duplicateIpsInSheet.join('、') }}</span>），导入后将生成独立子任务，执行时同设备按顺序串行执行（独立会话）。
        </Alert>

        <Alert
          v-if="showExistingConflictAlert"
          variant="warning"
          data-testid="excel-existing-conflict-alert"
          title="与现有子任务存在重复设备"
        >
          <div class="space-y-2 text-xs">
            <div>
              <p>以下设备已存在于当前子任务中：</p>
              <ul class="mt-1 space-y-0.5">
                <li
                  v-for="conflict in existingConflicts"
                  :key="'existing-conflict-' + conflict.deviceId"
                  class="font-mono"
                >
                  {{ conflict.ip }}（已存在于子任务 {{ conflict.itemLabels }}）
                </li>
              </ul>
            </div>
            <div
              data-testid="excel-conflict-strategy"
              class="flex flex-wrap items-center gap-1.5"
            >
              <span class="text-text-secondary">重复设备处理：</span>
              <button
                type="button"
                data-testid="excel-conflict-strategy-keep"
                :aria-pressed="conflictStrategy === 'keep'"
                class="inline-flex h-7 items-center rounded-md border px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                :class="conflictStrategy === 'keep' ? 'border-primary/50 bg-card text-foreground shadow-xs' : 'border-border/70 bg-card/60 text-text-secondary hover:text-foreground'"
                @click="setConflictStrategy('keep')"
              >
                保留全部（同设备按顺序串行执行，独立会话）
              </button>
              <button
                type="button"
                data-testid="excel-conflict-strategy-skip"
                :aria-pressed="conflictStrategy === 'skip'"
                class="inline-flex h-7 items-center rounded-md border px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                :class="conflictStrategy === 'skip' ? 'border-primary/50 bg-card text-foreground shadow-xs' : 'border-border/70 bg-card/60 text-text-secondary hover:text-foreground'"
                @click="setConflictStrategy('skip')"
              >
                跳过已有设备（仅导入其余 {{ nonConflictingImportableCount }} 个新子任务）
              </button>
            </div>
          </div>
        </Alert>
      </div>

      <!-- Master-Detail 列预览主体 -->
      <div
        class="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border overflow-hidden lg:grid-cols-[290px_1fr] lg:divide-x lg:divide-y-0"
      >
        <!-- 左栏：列列表 -->
        <div class="scrollbar-custom min-h-0 overflow-y-auto bg-muted/10 p-2">
          <div v-if="columnEntries.length === 0" class="px-2 py-6 text-center text-xs text-muted-foreground">
            该工作表没有可识别的设备列
          </div>
          <div v-else class="space-y-1">
            <button
              v-for="entry in columnEntries"
              :key="entry.column.columnLetter + '-' + entry.index"
              type="button"
              :data-testid="'excel-column-' + entry.index"
              :aria-current="selectedColumnIndex === entry.index ? 'true' : undefined"
              class="flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              :class="selectedColumnIndex === entry.index ? 'border-accent/50 bg-accent-bg' : 'border-transparent hover:bg-bg-hover/60'"
              @click="selectColumn(entry.index)"
            >
              <div class="flex min-w-0 items-center gap-1.5">
                <Badge variant="outline" size="sm" class="shrink-0 font-mono">
                  {{ entry.column.columnLetter || '—' }} 列
                </Badge>
                <span class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{{ entry.ipLabel }}</span>
                <Badge :variant="entry.status.variant" size="sm">{{ entry.status.label }}</Badge>
              </div>
              <div class="flex min-w-0 items-center justify-between gap-1.5">
                <span class="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground">
                  {{ entry.column.rawHeader || '—' }}
                </span>
                <span class="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                  {{ entry.commandCount }} 条命令
                </span>
              </div>
            </button>
          </div>
        </div>

        <!-- 右栏：选中列详情与命令预览 -->
        <div class="flex min-h-0 flex-col overflow-hidden">
          <template v-if="selectedColumn">
            <section class="shrink-0 space-y-2 border-b border-border/70 bg-muted/10 px-4 py-3">
              <div class="flex flex-wrap items-center gap-2">
                <Badge variant="outline" size="sm" class="font-mono">
                  {{ selectedColumn.columnLetter || '—' }} 列
                </Badge>
                <span class="font-mono text-sm font-semibold text-foreground">
                  {{ columnDisplayIp(selectedColumn) }}
                </span>
                <Badge :variant="selectedColumnStatus.variant" size="sm">
                  {{ selectedColumnStatus.label }}
                </Badge>
                <span class="ml-auto text-[11px] text-muted-foreground tabular-nums">
                  {{ selectedCommandList.length }} 条命令
                </span>
              </div>
              <p class="text-xs text-muted-foreground">{{ selectedColumnStatus.description }}</p>
              <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
                <span>
                  原始表头：<span class="font-mono text-text-secondary">{{ selectedColumn.rawHeader || '—' }}</span>
                </span>
                <span v-if="selectedColumn.deviceId > 0">
                  设备 ID：<span class="font-mono text-text-secondary">{{ selectedColumn.deviceId }}</span>
                </span>
                <span v-if="selectedDevice" class="font-mono">
                  {{ selectedDevice.protocol || '—' }}
                  <template v-if="selectedDevice.vendor"> · {{ selectedDevice.vendor }}</template>
                  <template v-if="selectedDevice.group"> · {{ selectedDevice.group }}</template>
                </span>
              </div>
            </section>

            <div
              class="scrollbar-custom min-h-0 flex-1 overflow-y-auto p-3"
              data-testid="excel-command-preview"
            >
              <div
                v-if="selectedCommandList.length > 0"
                class="rounded-lg border border-border/70 bg-terminal-bg/40 p-2 font-mono text-xs"
              >
                <div
                  v-for="(command, commandIndex) in selectedCommandList"
                  :key="'command-' + commandIndex"
                  class="flex items-start gap-2.5 rounded px-2 py-1.5 text-foreground transition-colors hover:bg-bg-hover/50"
                >
                  <span class="w-5 shrink-0 text-right text-muted-foreground select-none tabular-nums">
                    {{ commandIndex + 1 }}.
                  </span>
                  <span class="min-w-0 flex-1 break-all">{{ command }}</span>
                </div>
              </div>
              <div
                v-else
                class="rounded-lg border border-dashed border-border/80 px-3 py-6 text-center text-xs text-muted-foreground"
              >
                该列没有可导入的命令
              </div>
            </div>
          </template>
          <EmptyState
            v-else
            title="暂无列数据"
            description="请选择其他工作表或重新选择文件"
            class="h-full"
          />
        </div>
      </div>
    </template>

    <div v-else class="flex min-h-0 flex-1 items-center justify-center">
      <EmptyState
        title="文件中没有可导入的工作表"
        description="请重新选择包含有效设备列的 Excel / CSV 文件"
      />
    </div>

    <template #footer-left>
      <span data-testid="excel-footer-summary" class="block truncate" :title="footerSummary">
        {{ footerSummary }}
      </span>
    </template>
    <template #footer>
      <Button variant="outline" data-testid="excel-cancel" @click="closeModal">取消</Button>
      <Button
        variant="default"
        data-testid="confirm-excel-import"
        :disabled="!canConfirmImport"
        @click="confirmImport"
      >
        确认导入
      </Button>
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { createModuleLogger } from '@/utils/logger'
import { isLoggedError } from '@/shared/api/invoke'

const log = createModuleLogger('BindingExcelImportModal')
import { Download, Files, Loader2 } from '@lucide/vue'
import { Alert, Badge, Button, Dialog, EmptyState, Select } from '@/shared/components/ui'
import { saveFile, selectFile } from '@/shared/api/os'
import { toast } from '@/shared/composables/useToast'
import { TaskGroupAPI } from '../../services/api'
import type {
  BindingSpreadsheetColumn,
  BindingSpreadsheetParseResult,
  BindingSpreadsheetSheet,
  DeviceAsset,
} from '../../services/api'
import {
  buildImportedBindingDrafts,
  findConflictingDevicesForBatchAdd,
  isDraftEmpty,
} from './bindingUtils'
import type { BindingDraftItem } from './bindingUtils'

type ImportMode = 'append' | 'replace'
type ConflictStrategy = 'keep' | 'skip'

interface ExistingConflictInfo {
  deviceId: number
  ip: string
  itemLabels: string
}

interface ColumnStatusInfo {
  label: string
  variant: 'success' | 'warning' | 'info' | 'destructive' | 'secondary'
  description: string
}

interface ColumnEntry {
  column: BindingSpreadsheetColumn
  index: number
  status: ColumnStatusInfo
  ipLabel: string
  commandCount: number
}

const props = defineProps<{
  modelValue: boolean
  existingDrafts: BindingDraftItem[]
  allDevices: DeviceAsset[]
}>()

const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  import: [payload: { drafts: BindingDraftItem[]; mode: 'append' | 'replace' }]
}>()

const exampleCommandRows: string[][] = [
  ['display version', 'display version', 'display version'],
  ['display ip interface brief', 'display arp all', 'display vlan'],
  ['display current-configuration', 'display interface brief', 'display mac-address'],
]

const importModeOptions: Array<{ value: ImportMode; label: string }> = [
  { value: 'append', label: '追加到现有子任务' },
  { value: 'replace', label: '替换现有子任务' },
]

const dialogOpen = computed({
  get: () => props.modelValue,
  set: (open: boolean) => emit('update:modelValue', open),
})

const parsing = ref(false)
const exporting = ref(false)
const parseError = ref('')
const parseResult = ref<BindingSpreadsheetParseResult | null>(null)
const activeSheetIndex = ref(0)
const selectedColumnIndex = ref(0)
const importMode = ref<ImportMode>('append')
const conflictStrategy = ref<ConflictStrategy>('keep')

const hasExistingNonEmptyDrafts = computed(() =>
  props.existingDrafts.some((draft) => !isDraftEmpty(draft)),
)
const hasMultipleSheets = computed(() => (parseResult.value?.sheets.length ?? 0) > 1)

const activeSheet = computed<BindingSpreadsheetSheet | undefined>(() => {
  const sheets = parseResult.value?.sheets ?? []
  if (sheets.length === 0) return undefined
  return sheets[activeSheetIndex.value] ?? sheets[0]
})

const sheetSelectOptions = computed(() =>
  (parseResult.value?.sheets ?? []).map((sheet, index) => ({
    label: `${sheet.sheetName} (${sheet.importableColumns} 列可导入)`,
    value: index,
  })),
)

const importableColumns = computed<BindingSpreadsheetColumn[]>(() => {
  const sheet = activeSheet.value
  if (!sheet) return []
  return sheet.columns.filter((column) => isColumnImportable(column))
})

const importableDeviceIds = computed<number[]>(() =>
  Array.from(new Set(importableColumns.value.map((column) => column.deviceId))),
)

const existingConflicts = computed<ExistingConflictInfo[]>(() => {
  const conflicts = findConflictingDevicesForBatchAdd(props.existingDrafts, importableDeviceIds.value)
  return conflicts.map((conflict) => {
    const column = importableColumns.value.find((entry) => entry.deviceId === conflict.deviceId)
    const device = props.allDevices.find((entry) => entry.id === conflict.deviceId)
    const ip = column?.ip || device?.ip || column?.rawHeader || `ID: ${conflict.deviceId}`
    return {
      deviceId: conflict.deviceId,
      ip,
      itemLabels: conflict.existingItemIndices.map((index) => '#' + (index + 1)).join('、'),
    }
  })
})

const conflictDeviceIdSet = computed(
  () => new Set(existingConflicts.value.map((conflict) => conflict.deviceId)),
)

const nonConflictingImportableCount = computed(
  () =>
    importableColumns.value.filter((column) => !conflictDeviceIdSet.value.has(column.deviceId)).length,
)

const finalColumnsToImport = computed<BindingSpreadsheetColumn[]>(() => {
  if (importMode.value === 'append' && conflictStrategy.value === 'skip') {
    return importableColumns.value.filter(
      (column) => !conflictDeviceIdSet.value.has(column.deviceId),
    )
  }
  return importableColumns.value
})

const finalCommandCount = computed(() =>
  finalColumnsToImport.value.reduce((sum, column) => sum + columnCommands(column).length, 0),
)

const showExistingConflictAlert = computed(() => {
  const sheet = activeSheet.value
  if (!sheet) return false
  return sheet.canImport && importMode.value === 'append' && existingConflicts.value.length > 0
})

const hasSheetHints = computed(() => {
  const sheet = activeSheet.value
  if (!sheet) return false
  return (
    sheet.blockingIssues.length > 0 ||
    sheet.emptyCommandIssues.length > 0 ||
    sheet.duplicateIpsInSheet.length > 0 ||
    showExistingConflictAlert.value
  )
})

const canConfirmImport = computed(() => {
  const sheet = activeSheet.value
  if (!sheet || parsing.value) return false
  if (sheet.blockingIssues.length > 0 || !sheet.canImport) return false
  return finalColumnsToImport.value.length > 0
})

const columnEntries = computed<ColumnEntry[]>(() => {
  const columns = activeSheet.value?.columns ?? []
  return columns.map((column, index) => ({
    column,
    index,
    status: columnStatus(column),
    ipLabel: columnDisplayIp(column),
    commandCount: columnCommands(column).length,
  }))
})

const selectedColumn = computed<BindingSpreadsheetColumn | undefined>(() => {
  const columns = activeSheet.value?.columns ?? []
  return columns[selectedColumnIndex.value] ?? columns[0]
})

const selectedColumnStatus = computed<ColumnStatusInfo>(() => {
  const column = selectedColumn.value
  if (!column) {
    return { label: '无数据', variant: 'secondary', description: '请选择左侧列查看命令预览。' }
  }
  return columnStatus(column)
})

const selectedCommandList = computed<string[]>(() => {
  const column = selectedColumn.value
  return column ? columnCommands(column) : []
})

const selectedDevice = computed<DeviceAsset | undefined>(() => {
  const column = selectedColumn.value
  if (!column || column.deviceId <= 0) return undefined
  return props.allDevices.find((device) => device.id === column.deviceId)
})

const footerSummary = computed(() => {
  if (parsing.value) return '正在解析文件…'
  if (!parseResult.value) return '请选择要导入的 Excel / CSV 文件'
  const sheet = activeSheet.value
  if (!sheet) return '文件中没有可导入的工作表'
  if (sheet.blockingIssues.length > 0) {
    return `存在 ${sheet.blockingIssues.length} 个设备问题，请先补录设备或修正表格后再导入`
  }
  if (!sheet.canImport) return '当前工作表无法导入'
  if (finalColumnsToImport.value.length === 0) {
    if (
      importMode.value === 'append' &&
      conflictStrategy.value === 'skip' &&
      existingConflicts.value.length > 0
    ) {
      return '所有可导入设备均已存在于现有子任务中'
    }
    return '当前工作表没有可导入的列'
  }
  const count = finalColumnsToImport.value.length
  const commands = finalCommandCount.value
  if (importMode.value === 'replace') {
    return `将替换为 ${count} 个子任务（共 ${commands} 条命令）`
  }
  return `将追加 ${count} 个子任务（共 ${commands} 条命令）`
})

watch(
  () => props.modelValue,
  (open) => {
    if (open) parseError.value = ''
  },
)

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  const text = String(error ?? '').trim()
  return text.length > 0 ? text : '未知错误'
}

function columnCommands(column: BindingSpreadsheetColumn): string[] {
  if (!Array.isArray(column.commands)) return []
  return column.commands
    .map((command) => String(command ?? '').trim())
    .filter((command) => command.length > 0)
}

function isColumnImportable(column: BindingSpreadsheetColumn): boolean {
  return (
    !column.invalidIp &&
    column.deviceFound &&
    column.deviceId > 0 &&
    !column.emptyCommands &&
    columnCommands(column).length > 0
  )
}

function columnDisplayIp(column: BindingSpreadsheetColumn): string {
  return column.ip || column.rawHeader || '（空）'
}

function columnStatus(column: BindingSpreadsheetColumn): ColumnStatusInfo {
  if (column.invalidIp) {
    return {
      label: '格式无效',
      variant: 'destructive',
      description: '表头不是合法的 IP 地址，请修正表格后重新导入。',
    }
  }
  if (!column.deviceFound || column.deviceId <= 0) {
    return {
      label: '未录入',
      variant: 'warning',
      description: '该 IP 尚未录入「设备资产」，请先补录设备后再导入。',
    }
  }
  if (column.emptyCommands || columnCommands(column).length === 0) {
    return {
      label: '无命令',
      variant: 'warning',
      description: '该列第 2 行起没有有效命令，导入时将自动跳过。',
    }
  }
  const conflictsWithExisting =
    importMode.value === 'append' && conflictDeviceIdSet.value.has(column.deviceId)
  if (conflictsWithExisting && conflictStrategy.value === 'skip') {
    return {
      label: '将跳过',
      variant: 'secondary',
      description: '按当前「跳过已有设备」策略，该列不会导入。',
    }
  }
  if (conflictsWithExisting) {
    return {
      label: '与现有重复',
      variant: 'info',
      description: '该设备已存在于现有子任务，导入后在执行阶段同设备按顺序串行执行（独立会话）。',
    }
  }
  if (column.duplicateInSheet) {
    const letters =
      column.duplicateColLetters.length > 0
        ? column.duplicateColLetters.join('、') + ' 列'
        : '同表其他列'
    return {
      label: '表内重复',
      variant: 'info',
      description:
        '同工作表内与 ' + letters + ' IP 重复，导入后将生成独立子任务，执行时同设备按顺序串行执行（独立会话）。',
    }
  }
  return {
    label: '可导入',
    variant: 'success',
    description: '该列可导入，确认后将生成一条独立子任务。',
  }
}

function applyParseResult(result: BindingSpreadsheetParseResult): void {
  const sheets = result.sheets ?? []
  parseResult.value = result
  const firstNonEmptyIndex = sheets.findIndex((sheet) => sheet.totalColumns > 0)
  activeSheetIndex.value = firstNonEmptyIndex >= 0 ? firstNonEmptyIndex : 0
  selectedColumnIndex.value = 0
  conflictStrategy.value = 'keep'
  importMode.value = 'append'
}

async function chooseFile(): Promise<void> {
  if (parsing.value) return
  parseError.value = ''
  let filePath: string | undefined
  try {
    filePath = await selectFile(
      '选择子任务导入文件',
      'Excel / CSV 文件 (*.xlsx;*.csv)',
      '*.xlsx;*.csv',
      { notify: false },
    )
  } catch (error) {
    const message = describeError(error)
    parseError.value = message
    if (!isLoggedError(error)) log.error('选择子任务导入文件失败', error)
    toast.error('选择子任务导入文件失败：' + message)
    return
  }
  if (!filePath) return
  parsing.value = true
  try {
    const result = await TaskGroupAPI.parseBindingSpreadsheet(filePath)
    if (!result) {
      const message = '解析结果为空'
      parseError.value = message
      log.warn('解析子任务导入文件返回空结果')
      toast.error('解析子任务导入文件失败：' + message)
      return
    }
    log.info(`解析子任务导入文件完成: sheets=${result.sheets?.length ?? 0}`)
    applyParseResult(result)
  } catch (error) {
    const message = describeError(error)
    parseError.value = message
    if (!isLoggedError(error)) log.error('解析子任务导入文件失败', error)
    toast.error('解析子任务导入文件失败：' + message)
  } finally {
    parsing.value = false
  }
}

async function downloadTemplate(): Promise<void> {
  if (exporting.value) return
  let targetPath: string | undefined
  try {
    targetPath = await saveFile('保存子任务导入模板', 'NetWeaverGo_子任务导入模板.xlsx', { notify: false })
  } catch (error) {
    if (!isLoggedError(error)) log.error('保存子任务导入模板失败', error)
    toast.error('保存子任务导入模板失败：' + describeError(error))
    return
  }
  if (!targetPath) return
  exporting.value = true
  try {
    await TaskGroupAPI.exportBindingExcelTemplate(targetPath)
    log.info('导出子任务导入模板成功')
    toast.success('导入模板已保存')
  } catch (error) {
    if (!isLoggedError(error)) log.error('导出子任务导入模板失败', error)
    toast.error('导出子任务导入模板失败：' + describeError(error))
  } finally {
    exporting.value = false
  }
}

function handleSheetChange(value: string | number): void {
  const sheets = parseResult.value?.sheets ?? []
  const index = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(index) || index < 0 || index >= sheets.length) return
  activeSheetIndex.value = index
  selectedColumnIndex.value = 0
  conflictStrategy.value = 'keep'
}

function selectColumn(index: number): void {
  const columns = activeSheet.value?.columns ?? []
  if (index < 0 || index >= columns.length) return
  selectedColumnIndex.value = index
}

function setImportMode(mode: ImportMode): void {
  importMode.value = mode
}

function setConflictStrategy(strategy: ConflictStrategy): void {
  conflictStrategy.value = strategy
}

function closeModal(): void {
  dialogOpen.value = false
}

function confirmImport(): void {
  if (!canConfirmImport.value) return
  const drafts = buildImportedBindingDrafts(
    finalColumnsToImport.value.map((column) => ({
      deviceId: column.deviceId,
      commands: columnCommands(column),
    })),
  )
  emit('import', { drafts, mode: importMode.value })
  closeModal()
}
</script>
