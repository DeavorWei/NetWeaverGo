<template>
  <div
    class="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border overflow-hidden lg:divide-x lg:divide-y-0"
    :class="compact ? 'lg:grid-cols-[272px_1fr]' : 'lg:grid-cols-[310px_1fr]'"
    data-testid="binding-items-editor"
  >
    <!-- 左栏：绑定子任务列表 -->
    <div class="flex min-h-0 flex-col overflow-hidden bg-muted/10">
      <div class="shrink-0 space-y-2 border-b border-border/70 bg-muted/20 px-3 py-2.5">
        <div class="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
          <span>共 {{ modelValue.length }} 个子任务 · {{ validation.uniqueDeviceCount }} 台设备</span>
          <Badge v-if="validation.duplicateDeviceCount > 0" size="sm" variant="info">
            {{ validation.duplicateDeviceCount }} 台串行
          </Badge>
        </div>
        <div class="flex items-center gap-1.5">
          <Button variant="outline" size="sm" class="flex-1" data-testid="add-binding" @click="addDraft">
            <Plus class="size-3.5" aria-hidden="true" />
            新增子任务
          </Button>
          <Tooltip content="批量多选设备，为每台设备生成独立子任务">
            <span class="flex flex-1">
              <Button variant="outline" size="sm" class="w-full" data-testid="split-binding" @click="openSplitSelector">
                <Layers class="size-3.5" aria-hidden="true" />
                批量新增子任务
              </Button>
            </span>
          </Tooltip>
        </div>
        <Button
          variant="outline"
          size="sm"
          class="w-full"
          data-testid="open-excel-import"
          @click="excelImportOpen = true"
        >
          <FileSpreadsheet class="size-3.5" aria-hidden="true" />
          Excel / CSV 导入
        </Button>
      </div>

      <div v-if="showSearch" class="shrink-0 border-b border-border/70 px-3 py-2">
        <Input
          v-model="searchQuery"
          placeholder="搜索 IP、命令组、命令或 #序号..."
          clearable
          size="sm"
          data-testid="binding-search"
        >
          <template #prefix>
            <Search class="size-3.5" aria-hidden="true" />
          </template>
        </Input>
      </div>

      <div class="scrollbar-custom min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2">
        <div
          v-for="entry in filteredEntries"
          :key="entry.item.uid"
          role="button"
          tabindex="0"
          :data-testid="'binding-item-' + entry.index"
          :aria-current="currentIndex === entry.index ? 'true' : undefined"
          class="group relative flex w-full cursor-pointer flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          :class="currentIndex === entry.index ? 'border-accent/50 bg-accent-bg' : 'border-transparent hover:bg-bg-hover/60'"
          @click="selectIndex(entry.index)"
          @keydown.enter.prevent="selectIndex(entry.index)"
          @keydown.space.prevent="selectIndex(entry.index)"
        >
          <div class="flex min-w-0 items-center gap-1.5 pr-10">
            <span class="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-[10px] font-semibold text-text-secondary tabular-nums">
              #{{ entry.index + 1 }}
            </span>
            <span
              class="min-w-0 flex-1 truncate text-xs font-medium"
              :class="itemDeviceCount(entry.item) > 0 ? 'font-mono text-foreground' : 'text-muted-foreground'"
            >
              {{ itemDeviceSummary(entry.item) }}
            </span>
            <span
              class="size-1.5 shrink-0 rounded-full"
              :class="statusFor(entry.index)?.valid ? 'bg-success' : 'bg-warning'"
              aria-hidden="true"
            />
          </div>
          <div class="flex min-w-0 items-center gap-1.5 pr-10">
            <span class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
              {{ statusFor(entry.index)?.sourceLabel ?? '待配置命令' }}
            </span>
            <Badge v-if="itemHasDuplicateDevice(entry.index)" size="sm" variant="info" class="px-1 text-[10px] leading-4">
              含串行
            </Badge>
          </div>

          <div
            class="absolute right-1 top-1/2 -translate-y-1/2 grid-cols-2 gap-0.5 rounded-md bg-card/95 p-0.5 shadow-xs"
            :class="currentIndex === entry.index ? 'grid' : 'hidden group-hover:grid group-focus-within:grid'"
          >
            <Tooltip content="复制子任务">
              <button
                type="button"
                aria-label="复制子任务"
                :data-testid="'copy-binding-' + entry.index"
                class="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                @click.stop="cloneDraft(entry.index)"
              >
                <Copy class="size-3" aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content="上移">
              <button
                type="button"
                aria-label="上移"
                :data-testid="'move-up-' + entry.index"
                :disabled="entry.index === 0"
                class="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-30"
                @click.stop="moveDraft(entry.index, -1)"
              >
                <ArrowUp class="size-3" aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content="移除子任务">
              <button
                type="button"
                aria-label="移除子任务"
                :data-testid="'remove-binding-' + entry.index"
                class="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-bg-hover hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/40"
                @click.stop="removeDraft(entry.index)"
              >
                <Trash2 class="size-3" aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content="下移">
              <button
                type="button"
                aria-label="下移"
                :data-testid="'move-down-' + entry.index"
                :disabled="entry.index === modelValue.length - 1"
                class="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-30"
                @click.stop="moveDraft(entry.index, 1)"
              >
                <ArrowDown class="size-3" aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        </div>

        <div v-if="modelValue.length === 0" class="py-8 text-center text-xs text-muted-foreground">
          暂无子任务
        </div>
        <div v-else-if="filteredEntries.length === 0" class="py-8 text-center text-xs text-muted-foreground">
          未找到匹配子任务
        </div>
      </div>
    </div>

    <!-- 右栏：当前子任务配置工作台 -->
    <div v-if="currentItem" class="flex min-h-0 flex-col overflow-hidden">
      <section class="shrink-0 border-b border-border/70 bg-muted/10 px-4 py-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex min-w-0 items-center gap-2">
            <h4 class="truncate text-sm font-semibold text-foreground">
              子任务 #{{ currentIndex + 1 }} · 目标设备
            </h4>
            <Badge variant="info" size="sm" class="font-mono tabular-nums">
              已选 {{ currentDeviceEntries.length }} 台
            </Badge>
          </div>
          <div class="flex shrink-0 items-center gap-1.5">
            <Button variant="outline" size="sm" @click="openItemSelector">
              <Search class="size-3.5" aria-hidden="true" />
              选择设备
            </Button>
            <Button
              v-if="currentDeviceEntries.length > 0"
              variant="ghost"
              size="sm"
              class="text-muted-foreground hover:text-destructive"
              @click="clearCurrentDevices"
            >
              清空
            </Button>
          </div>
        </div>

        <div class="mt-2.5">
          <div v-if="currentDeviceEntries.length > 0" class="scrollbar-custom flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
            <div
              v-for="entry in currentDeviceEntries"
              :key="entry.id"
              class="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs"
              :class="entry.missing ? 'border-warning/30 bg-warning-bg text-warning' : 'border-border/70 bg-card'"
            >
              <template v-if="!entry.missing">
                <span class="font-mono font-medium text-foreground">{{ entry.ip }}</span>
                <Badge size="sm" variant="secondary" class="px-1 text-[10px] leading-4">
                  {{ entry.protocol || '—' }}
                </Badge>
                <Tooltip
                  v-if="duplicateIndicesFor(entry.id).length > 1"
                  :content="duplicateChipTooltip(entry.id)"
                >
                  <Badge size="sm" variant="info" class="cursor-default font-mono tabular-nums">
                    ×{{ duplicateIndicesFor(entry.id).length }}
                  </Badge>
                </Tooltip>
              </template>
              <template v-else>
                <span class="font-mono">ID: {{ entry.id }}</span>
                <Badge size="sm" variant="warning" class="px-1 text-[10px] leading-4">已失效</Badge>
              </template>
              <button
                type="button"
                :aria-label="entry.missing ? '移除失效设备 ' + entry.id : '移除设备 ' + entry.ip"
                class="ml-0.5 flex size-4 items-center justify-center rounded-sm text-muted-foreground transition-colors outline-none hover:bg-bg-hover hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/40"
                @click="removeCurrentDevice(entry.id)"
              >
                <X class="size-3" aria-hidden="true" />
              </button>
            </div>
          </div>
          <div
            v-else
            class="flex items-center gap-1.5 rounded-lg border border-dashed border-border/80 px-3 py-2 text-xs text-muted-foreground"
          >
            <span>尚未选择设备，点击「选择设备」为该子任务添加执行目标</span>
          </div>
        </div>
      </section>

      <section class="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/20 px-4 py-2">
          <div class="flex min-w-0 items-center gap-2">
            <span class="shrink-0 text-xs font-semibold text-foreground">执行命令</span>
            <div
              role="tablist"
              aria-label="执行命令来源"
              class="inline-flex h-7 items-center gap-0.5 rounded-lg border border-border/60 bg-muted p-0.5"
            >
              <button
                v-for="tab in sourceTabs"
                :key="tab.value"
                type="button"
                role="tab"
                :aria-selected="currentSourceType === tab.value"
                class="inline-flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                :class="currentSourceType === tab.value ? 'bg-card text-foreground shadow-xs' : 'text-text-secondary hover:text-foreground'"
                @click="switchSource(tab.value)"
              >
                {{ tab.label }}
              </button>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <template v-if="currentSourceType === 'group'">
              <template v-if="hasCurrentGroup">
                <span class="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {{ currentGroupCommands.length }} 条
                </span>
                <Button variant="outline" size="sm" @click="convertCurrentToCustom">
                  转为自定义编辑
                </Button>
              </template>
            </template>
            <template v-else>
              <span class="font-mono text-[11px] text-muted-foreground tabular-nums">
                有效 {{ currentStatus?.commandCount ?? 0 }} 条
              </span>
              <div class="w-40" data-testid="binding-import-select">
                <Select
                  :key="importSelectKey"
                  :model-value="importGroupId"
                  :options="importSelectOptions"
                  :disabled="commandGroups.length === 0"
                  placeholder="从命令组导入..."
                  size="sm"
                  @update:model-value="handleImportGroup"
                />
              </div>
              <Button
                v-if="currentHasCommandsText"
                variant="ghost"
                size="sm"
                class="h-7 px-2 text-muted-foreground hover:text-destructive"
                data-testid="clear-commands"
                @click="clearCurrentCommands"
              >
                清空
              </Button>
            </template>
          </div>
        </div>

        <div class="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
          <template v-if="currentSourceType === 'group'">
            <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
              <div class="shrink-0" data-testid="binding-group-select">
                <Select
                  :model-value="currentGroupId"
                  :options="groupSelectOptions"
                  placeholder="请选择命令组"
                  @update:model-value="handleGroupChange"
                />
              </div>

              <Alert v-if="currentStatus?.missingCommandGroup" variant="warning" class="shrink-0">
                原关联命令组 (ID: {{ currentGroupId }}) 不存在，请重新选择或切换为自定义命令。
              </Alert>

              <EmptyState
                v-if="commandGroups.length === 0"
                title="暂无可用命令组"
                description="当前没有可引用的命令组，可改用自定义命令逐行输入。"
                class="py-6"
              >
                <template #action>
                  <Button variant="outline" size="sm" @click="convertCurrentToCustom">
                    改用自定义命令
                  </Button>
                </template>
              </EmptyState>

              <template v-else-if="hasCurrentGroup">
                <div class="shrink-0 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs">
                  <p class="text-muted-foreground">{{ currentGroupDescription }}</p>
                  <div v-if="currentGroupTags.length > 0" class="mt-1.5 flex flex-wrap gap-1">
                    <Badge v-for="tag in currentGroupTags" :key="tag" size="sm" variant="secondary">
                      {{ tag }}
                    </Badge>
                  </div>
                </div>

                <div
                  v-if="currentGroupCommands.length > 0"
                  class="scrollbar-custom min-h-0 flex-1 overflow-y-auto rounded-lg border border-border/70 bg-terminal-bg/40 p-2 font-mono text-xs"
                >
                  <div
                    v-for="(command, commandIndex) in currentGroupCommands"
                    :key="currentGroupId + '-' + commandIndex"
                    class="flex items-start gap-2.5 rounded px-2 py-1.5 text-foreground transition-colors hover:bg-bg-hover/50"
                  >
                    <span class="w-5 shrink-0 text-right text-muted-foreground select-none tabular-nums">
                      {{ commandIndex + 1 }}.
                    </span>
                    <span class="min-w-0 flex-1 break-all">{{ command }}</span>
                  </div>
                </div>
                <EmptyState
                  v-else
                  title="当前命令组暂无命令"
                  description="请在命令管理中补充命令，或切换为自定义命令。"
                  class="py-6"
                />
              </template>

              <div
                v-else-if="!currentStatus?.missingCommandGroup"
                class="rounded-lg border border-dashed border-border/80 px-3 py-6 text-center text-xs text-muted-foreground"
              >
                请选择要引用的命令组
              </div>

              <div
                v-if="currentMergedDeviceCount > 0"
                class="shrink-0 text-[11px] text-muted-foreground"
              >
                含 {{ currentMergedDeviceCount }} 台跨子任务设备，执行时将按子任务顺序依次建立独立会话串行执行
              </div>
            </div>
          </template>

          <template v-else>
            <Textarea
              :model-value="currentCommandsText"
              placeholder="每行输入一条 CLI 命令，空行将自动忽略"
              class="min-h-0 flex-1 resize-none bg-terminal-bg/60 font-mono text-xs leading-relaxed text-terminal-text"
              data-testid="binding-commands"
              @update:model-value="handleCommandsTextUpdate"
            />
            <div class="mt-2 flex shrink-0 flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span class="tabular-nums">
                有效命令 {{ currentStatus?.commandCount ?? 0 }} 条 · 每行一条，保存时自动忽略空行
              </span>
              <span v-if="currentMergedDeviceCount > 0">
                含 {{ currentMergedDeviceCount }} 台跨子任务设备，执行时将按子任务顺序依次建立独立会话串行执行
              </span>
            </div>
          </template>
        </div>
      </section>
    </div>

    <div v-else class="flex min-h-0 items-center justify-center">
      <EmptyState
        title="暂无子任务"
        description="点击左侧「新增子任务」开始配置设备与执行命令"
        class="h-full"
      />
    </div>
  </div>

  <DeviceSelectorModal
    v-model:visible="selectorVisible"
    :devices="allDevices"
    :selected-i-ps="selectorInitialIPs"
    :title="selectorTitle"
    @confirm="handleSelectorConfirm"
  />

  <Dialog v-model:open="conflictDialogOpen" title="检测到重复设备" size="md">
    <div class="space-y-3">
      <Alert variant="warning">
        以下设备已存在于其他子任务中。同一设备若保留在多个子任务中，执行时将按子任务顺序依次建立独立会话串行执行，避免跨子任务视图互相影响。
      </Alert>
      <div data-testid="conflict-device-list" class="scrollbar-custom max-h-48 space-y-1.5 overflow-y-auto">
        <div
          v-for="entry in conflictDeviceEntries"
          :key="entry.deviceId"
          class="flex items-center justify-between gap-3 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs"
        >
          <span class="font-mono font-medium text-foreground">{{ entry.label }}</span>
          <span class="text-muted-foreground">已存在于子任务 {{ entry.existingLabel }}</span>
        </div>
      </div>
    </div>
    <template #footer-left>
      <span v-if="conflictSkipDisabled">所选设备均已存在，没有可新增的新设备</span>
    </template>
    <template #footer>
      <Button variant="outline" size="sm" data-testid="conflict-cancel" @click="cancelConflict">
        取消
      </Button>
      <Button
        variant="outline"
        size="sm"
        data-testid="conflict-skip"
        :disabled="conflictSkipDisabled"
        @click="skipConflictingDevices"
      >
        跳过已存在设备
      </Button>
      <Button size="sm" data-testid="conflict-confirm" @click="confirmPendingConflict">
        {{ conflictConfirmLabel }}
      </Button>
    </template>
  </Dialog>

  <BindingExcelImportModal
    v-model="excelImportOpen"
    :existing-drafts="modelValue"
    :all-devices="allDevices"
    @import="handleExcelImport"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ArrowDown, ArrowUp, Copy, FileSpreadsheet, Layers, Plus, Search, Trash2, X } from '@lucide/vue'
import {
  Alert,
  Badge,
  Button,
  Dialog,
  EmptyState,
  Input,
  Select,
  Textarea,
  Tooltip,
} from '@/shared/components/ui'
import DeviceSelectorModal from './DeviceSelectorModal.vue'
import BindingExcelImportModal from './BindingExcelImportModal.vue'
import {
  appendSplitDraftsByDevices,
  createEmptyBindingDraft,
  findConflictingDevicesForBatchAdd,
  findConflictingDevicesForItemUpdate,
  mergeImportedDrafts,
  validateBindingDrafts,
} from './bindingUtils'
import type { BindingCommandSource, BindingDeviceConflict, BindingDraftItem } from './bindingUtils'
import { toast } from '@/shared/composables/useToast'
import type { CommandGroup, DeviceAsset } from '../../services/api'

interface DeviceChipEntry {
  id: number
  ip: string
  protocol: string
  missing: boolean
}

const props = withDefaults(defineProps<{
  modelValue: BindingDraftItem[]
  allDevices: DeviceAsset[]
  commandGroups: CommandGroup[]
  activeIndex?: number
  compact?: boolean
}>(), {
  activeIndex: undefined,
  compact: false,
})

const emit = defineEmits<{
  'update:modelValue': [items: BindingDraftItem[]]
  'update:activeIndex': [index: number]
}>()

const sourceTabs: Array<{ value: BindingCommandSource; label: string }> = [
  { value: 'group', label: '引用命令组' },
  { value: 'custom', label: '自定义命令' },
]

const innerActiveIndex = ref(
  typeof props.activeIndex === 'number' && Number.isFinite(props.activeIndex)
    ? Math.max(0, Math.trunc(props.activeIndex))
    : 0,
)
const searchQuery = ref('')
const selectorVisible = ref(false)
const selectorMode = ref<'item' | 'split'>('item')
const importGroupId = ref<string | number | undefined>(undefined)
const importSelectKey = ref(0)
const excelImportOpen = ref(false)
const conflictDialogOpen = ref(false)
const pendingConflict = ref<{
  mode: 'item' | 'split'
  devices: DeviceAsset[]
  conflicts: BindingDeviceConflict[]
} | null>(null)

const deviceByID = computed(() => new Map(props.allDevices.map((device) => [device.id, device])))
const commandGroupByID = computed(
  () => new Map(props.commandGroups.map((group) => [group.id, group])),
)
const validation = computed(() => validateBindingDrafts(props.modelValue, props.commandGroups))
const showSearch = computed(() => props.modelValue.length > 6)

const currentIndex = computed(() => {
  const length = props.modelValue.length
  if (length === 0) return 0
  const raw = props.activeIndex ?? innerActiveIndex.value
  const safe = Number.isFinite(raw) ? Math.trunc(raw) : 0
  return Math.min(Math.max(safe, 0), length - 1)
})
const currentItem = computed<BindingDraftItem | undefined>(
  () => props.modelValue[currentIndex.value],
)
const currentStatus = computed(() => validation.value.itemStatuses[currentIndex.value])

const filteredEntries = computed(() => {
  const entries = props.modelValue.map((item, index) => ({ item, index }))
  if (!showSearch.value) return entries
  const query = searchQuery.value.trim().toLowerCase()
  if (!query) return entries
  return entries.filter(({ item, index }) => {
    const deviceText = normalizePositiveIDs(item.deviceIDs)
      .map((id) => deviceByID.value.get(id)?.ip ?? 'id:' + id)
      .join(' ')
      .toLowerCase()
    const group = item.sourceType === 'group'
      ? commandGroupByID.value.get(item.commandGroupId)
      : undefined
    const groupName = (group?.name ?? '').toLowerCase()
    const commandText = item.sourceType === 'group'
      ? (group?.commands ?? []).join('\n').toLowerCase()
      : item.commandsText.toLowerCase()
    return (
      deviceText.includes(query) ||
      groupName.includes(query) ||
      commandText.includes(query) ||
      ('#' + (index + 1)).includes(query)
    )
  })
})

const currentDeviceIDs = computed(() => normalizePositiveIDs(currentItem.value?.deviceIDs ?? []))
const currentDeviceEntries = computed<DeviceChipEntry[]>(() =>
  currentDeviceIDs.value.map((id) => {
    const device = deviceByID.value.get(id)
    if (!device) {
      return { id, ip: '', protocol: '', missing: true }
    }
    return { id, ip: device.ip, protocol: device.protocol, missing: false }
  }),
)
const currentSourceType = computed<BindingCommandSource>(
  () => currentItem.value?.sourceType ?? 'custom',
)
const currentGroupId = computed(() => currentItem.value?.commandGroupId ?? 0)
const currentCommandsText = computed(() => currentItem.value?.commandsText ?? '')
const currentHasCommandsText = computed(() => currentCommandsText.value.trim().length > 0)
const currentGroup = computed(() => {
  if (currentSourceType.value !== 'group' || currentGroupId.value <= 0) return undefined
  return commandGroupByID.value.get(currentGroupId.value)
})
const hasCurrentGroup = computed(() => Boolean(currentGroup.value))
const currentGroupCommands = computed(() => currentGroup.value?.commands ?? [])
const currentGroupDescription = computed(
  () => currentGroup.value?.description || '暂无描述说明',
)
const currentGroupTags = computed(() => currentGroup.value?.tags ?? [])
const groupSelectOptions = computed(() => [
  { label: '请选择命令组', value: 0 },
  ...props.commandGroups.map((group) => ({
    label: group.name + ' (' + group.commands.length + ' 条命令)',
    value: group.id,
  })),
])
const importSelectOptions = computed(() =>
  props.commandGroups.map((group) => ({
    label: group.name + ' (' + group.commands.length + ' 条)',
    value: group.id,
  })),
)
const currentMergedDeviceCount = computed(() => {
  const duplicateMap = validation.value.duplicateDeviceItemIndices
  return currentDeviceIDs.value.filter((id) => (duplicateMap[id]?.length ?? 0) > 1).length
})
const selectorInitialIPs = computed(() => {
  if (selectorMode.value !== 'item') return []
  return currentDeviceIDs.value
    .map((id) => deviceByID.value.get(id)?.ip)
    .filter((ip): ip is string => Boolean(ip))
})
const selectorTitle = computed(() =>
  selectorMode.value === 'split' ? '批量新增子任务' : '选择目标设备',
)
const conflictDeviceEntries = computed(() =>
  (pendingConflict.value?.conflicts ?? []).map((conflict) => ({
    deviceId: conflict.deviceId,
    label: deviceByID.value.get(conflict.deviceId)?.ip ?? 'ID: ' + conflict.deviceId,
    existingLabel: conflict.existingItemIndices.map((index) => '#' + (index + 1)).join('、'),
  })),
)
const conflictSkipDisabled = computed(() => {
  const pending = pendingConflict.value
  if (!pending || pending.mode !== 'split') return false
  const conflictIDs = new Set(pending.conflicts.map((conflict) => conflict.deviceId))
  return pending.devices.every((device) => conflictIDs.has(device.id))
})
const conflictConfirmLabel = computed(() =>
  pendingConflict.value?.mode === 'split' ? '仍作为新子任务添加' : '仍然绑定（按顺序串行）',
)

watch(conflictDialogOpen, (open) => {
  if (!open) pendingConflict.value = null
})

watch(
  () => props.activeIndex,
  (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      innerActiveIndex.value = Math.max(0, Math.trunc(value))
    }
  },
)

watch(
  () => props.modelValue.length,
  (length) => {
    if (length === 0) return
    if (innerActiveIndex.value > length - 1) {
      innerActiveIndex.value = length - 1
      emit('update:activeIndex', length - 1)
    }
  },
)

function normalizePositiveIDs(rawIDs: unknown): number[] {
  if (!Array.isArray(rawIDs)) return []
  const seen = new Set<number>()
  const result: number[] = []
  for (const rawID of rawIDs) {
    if (typeof rawID !== 'number' || !Number.isInteger(rawID) || rawID <= 0) continue
    if (seen.has(rawID)) continue
    seen.add(rawID)
    result.push(rawID)
  }
  return result
}

function emitActiveIndex(index: number): void {
  const safe = Math.max(0, Math.trunc(index))
  innerActiveIndex.value = safe
  emit('update:activeIndex', safe)
}

function selectIndex(index: number): void {
  const length = props.modelValue.length
  if (length === 0 || index < 0 || index >= length) return
  emitActiveIndex(index)
}

function statusFor(index: number) {
  return validation.value.itemStatuses[index]
}

function itemDeviceCount(item: BindingDraftItem): number {
  return normalizePositiveIDs(item.deviceIDs).length
}

function itemDeviceSummary(item: BindingDraftItem): string {
  const ids = normalizePositiveIDs(item.deviceIDs)
  if (ids.length === 0) return '未选择设备'
  const firstID = ids[0]!
  const first = deviceByID.value.get(firstID)?.ip ?? 'ID: ' + firstID
  if (ids.length === 1) return first
  return first + ' 等 ' + ids.length + ' 台'
}

function itemHasDuplicateDevice(index: number): boolean {
  const item = props.modelValue[index]
  if (!item) return false
  const duplicateMap = validation.value.duplicateDeviceItemIndices
  return normalizePositiveIDs(item.deviceIDs).some(
    (id) => (duplicateMap[id]?.length ?? 0) > 1,
  )
}

function duplicateIndicesFor(deviceID: number): number[] {
  return validation.value.duplicateDeviceItemIndices[deviceID] ?? []
}

function duplicateChipTooltip(deviceID: number): string {
  const labels = duplicateIndicesFor(deviceID)
    .map((index) => '#' + (index + 1))
    .join('、')
  return '同时位于子任务 ' + labels + '，执行时将按子任务顺序依次建立独立会话串行执行'
}

function updateCurrent(patch: Partial<BindingDraftItem>): void {
  const index = currentIndex.value
  const item = props.modelValue[index]
  if (!item) return
  const next = props.modelValue.map((entry, entryIndex) =>
    entryIndex === index ? { ...entry, ...patch } : entry,
  )
  emit('update:modelValue', next)
}

function addDraft(): void {
  const next = [...props.modelValue, createEmptyBindingDraft('custom')]
  emit('update:modelValue', next)
  emitActiveIndex(next.length - 1)
}

function cloneDraft(index: number): void {
  const source = props.modelValue[index]
  if (!source) return
  const clone: BindingDraftItem = {
    ...createEmptyBindingDraft(source.sourceType),
    deviceIDs: [],
    commandGroupId: source.commandGroupId,
    commandsText: source.commandsText,
  }
  const next = [...props.modelValue]
  next.splice(index + 1, 0, clone)
  emit('update:modelValue', next)
  emitActiveIndex(index + 1)
}

function moveDraft(index: number, offset: -1 | 1): void {
  const target = index + offset
  if (target < 0 || target >= props.modelValue.length) return
  const previousActiveUid = props.modelValue[currentIndex.value]?.uid
  const next = [...props.modelValue]
  const [moved] = next.splice(index, 1)
  if (!moved) return
  next.splice(target, 0, moved)
  emit('update:modelValue', next)
  if (previousActiveUid) {
    const nextActiveIndex = next.findIndex((item) => item.uid === previousActiveUid)
    if (nextActiveIndex >= 0 && nextActiveIndex !== currentIndex.value) {
      emitActiveIndex(nextActiveIndex)
    }
  }
}

function removeDraft(index: number): void {
  if (props.modelValue.length <= 1) {
    emit('update:modelValue', [createEmptyBindingDraft('custom')])
    emitActiveIndex(0)
    return
  }
  const next = props.modelValue.filter((_, entryIndex) => entryIndex !== index)
  emit('update:modelValue', next)
  let nextActiveIndex = currentIndex.value
  if (nextActiveIndex > index) nextActiveIndex -= 1
  if (nextActiveIndex >= next.length) nextActiveIndex = next.length - 1
  if (nextActiveIndex < 0) nextActiveIndex = 0
  emitActiveIndex(nextActiveIndex)
}

function focusItem(index: number): void {
  if (props.modelValue.length === 0) return
  const target = Math.min(Math.max(0, Math.trunc(index)), props.modelValue.length - 1)
  searchQuery.value = ''
  selectIndex(target)
}

defineExpose({ focusItem })

function switchSource(source: BindingCommandSource): void {
  if (currentSourceType.value === source) return
  if (source === 'custom') {
    updateCurrent({ sourceType: 'custom', commandGroupId: 0 })
    return
  }
  updateCurrent({ sourceType: 'group' })
}

function handleGroupChange(value: string | number): void {
  const parsed = Number(value)
  const groupID = Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
  updateCurrent({ commandGroupId: groupID })
}

function handleImportGroup(value: string | number): void {
  importGroupId.value = undefined
  importSelectKey.value += 1
  const group = commandGroupByID.value.get(Number(value))
  if (!group) return
  const addition = group.commands.join('\n')
  if (!addition) return
  const currentText = currentCommandsText.value
  const nextText = currentText.trim().length === 0
    ? addition
    : currentText.replace(/\s+$/, '') + '\n' + addition
  updateCurrent({ commandsText: nextText })
}

function convertCurrentToCustom(): void {
  const group = currentGroup.value
  updateCurrent({
    sourceType: 'custom',
    commandGroupId: 0,
    commandsText: group ? group.commands.join('\n') : currentCommandsText.value,
  })
}

function handleCommandsTextUpdate(value: string): void {
  updateCurrent({ commandsText: value })
}

function clearCurrentCommands(): void {
  updateCurrent({ commandsText: '' })
}

function removeCurrentDevice(deviceID: number): void {
  updateCurrent({
    deviceIDs: currentDeviceIDs.value.filter((id) => id !== deviceID),
  })
}

function clearCurrentDevices(): void {
  updateCurrent({ deviceIDs: [] })
}

function openItemSelector(): void {
  selectorMode.value = 'item'
  selectorVisible.value = true
}

function openSplitSelector(): void {
  selectorMode.value = 'split'
  selectorVisible.value = true
}

function applySplitDevices(devices: DeviceAsset[]): void {
  const { nextDrafts, firstAddedIndex, addedCount } = appendSplitDraftsByDevices(
    props.modelValue,
    devices,
  )
  if (addedCount === 0) return
  emit('update:modelValue', nextDrafts)
  emitActiveIndex(firstAddedIndex >= 0 ? firstAddedIndex : 0)
}

function cancelConflict(): void {
  conflictDialogOpen.value = false
  pendingConflict.value = null
}

function confirmPendingConflict(): void {
  const pending = pendingConflict.value
  if (!pending) return
  if (pending.mode === 'split') {
    applySplitDevices(pending.devices)
  } else {
    updateCurrent({
      deviceIDs: normalizePositiveIDs(pending.devices.map((device) => device.id)),
    })
  }
  conflictDialogOpen.value = false
  pendingConflict.value = null
}

function skipConflictingDevices(): void {
  const pending = pendingConflict.value
  if (!pending) return
  const conflictIDs = new Set(pending.conflicts.map((conflict) => conflict.deviceId))
  if (pending.mode === 'split') {
    const remainingDevices = pending.devices.filter((device) => !conflictIDs.has(device.id))
    if (remainingDevices.length > 0) applySplitDevices(remainingDevices)
  } else {
    const remainingIDs = normalizePositiveIDs(
      pending.devices
        .map((device) => device.id)
        .filter((deviceID) => !conflictIDs.has(deviceID)),
    )
    updateCurrent({ deviceIDs: remainingIDs })
  }
  conflictDialogOpen.value = false
  pendingConflict.value = null
}

function handleSelectorConfirm(devices: DeviceAsset[]): void {
  selectorVisible.value = false
  if (selectorMode.value === 'split') {
    const ids = normalizePositiveIDs(devices.map((device) => device.id))
    const conflicts = findConflictingDevicesForBatchAdd(props.modelValue, ids)
    if (conflicts.length > 0) {
      pendingConflict.value = { mode: 'split', devices, conflicts }
      conflictDialogOpen.value = true
      return
    }
    applySplitDevices(devices)
    return
  }
  const ids = normalizePositiveIDs(devices.map((device) => device.id))
  const conflicts = findConflictingDevicesForItemUpdate(
    props.modelValue,
    currentIndex.value,
    ids,
  )
  if (conflicts.length > 0) {
    pendingConflict.value = { mode: 'item', devices, conflicts }
    conflictDialogOpen.value = true
    return
  }
  updateCurrent({ deviceIDs: ids })
}

function handleExcelImport(payload: {
  drafts: BindingDraftItem[]
  mode: 'append' | 'replace'
}): void {
  const { nextDrafts, focusIndex } = mergeImportedDrafts(
    props.modelValue,
    payload.drafts,
    payload.mode,
  )
  if (focusIndex >= 0) {
    emit('update:modelValue', nextDrafts)
    emitActiveIndex(focusIndex)
  }
  toast.success(
    payload.mode === 'replace'
      ? '已替换并导入 ' + payload.drafts.length + ' 个子任务'
      : '已导入 ' + payload.drafts.length + ' 个子任务',
  )
}
</script>
