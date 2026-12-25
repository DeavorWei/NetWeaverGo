<template>
  <Dialog
    :open="visible"
    :title="mergedConfig.modalTitle"
    size="2xl"
    :padded="false"
    class="z-[60] h-[86vh]"
    overlay-class="z-[60]"
    body-class="flex flex-1 flex-col overflow-hidden"
    @update:open="(val) => { if (!val) handleCancel() }"
  >
    <!-- 单行紧凑筛选工具条 -->
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/80 bg-muted/20 px-4 py-2.5">
      <div
        class="inline-flex h-7 items-center gap-0.5 rounded-lg border border-border/60 bg-muted p-0.5"
        role="group"
        aria-label="筛选方式"
      >
        <button
          v-for="filter in filterOptions"
          :key="filter.value"
          type="button"
          :aria-pressed="currentFilter === filter.value"
          class="h-full rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors"
          :class="
            currentFilter === filter.value
              ? 'bg-card text-foreground shadow-xs'
              : 'text-text-secondary hover:text-foreground'
          "
          @click="handleFilterChange(filter.value)"
        >
          {{ filter.label }}
        </button>
      </div>

      <Select
        v-if="showSubFilter"
        v-model="filterValue"
        :options="subFilterSelectOptions"
        :placeholder="`全部${subFilterLabel}`"
        size="sm"
        class="w-40"
      />

      <div v-if="mergedConfig.enableSearch" class="ml-auto w-56">
        <Input
          v-model="searchKeyword"
          placeholder="搜索..."
          clearable
          size="sm"
        >
          <template #prefix>
            <Search class="size-3.5" aria-hidden="true" />
          </template>
        </Input>
      </div>
    </div>

    <!-- 主选择区（自适应高度，避免小屏截断） -->
    <div class="flex min-h-0 flex-1 items-stretch gap-3 overflow-hidden p-4">
      <SourcePanel
        :title="mergedConfig.sourceTitle"
        :items="filteredSourceData"
        :selected="sourceSelected"
        :stats="sourceStats"
        @toggle="toggleSourceSelection"
      />

      <ActionButtons
        :can-move-right="canMoveRight"
        :can-move-left="canMoveLeft"
        :can-move-all-right="canMoveAllRight"
        :can-move-all-left="canMoveAllLeft"
        @move-right="handleMoveRight"
        @move-left="handleMoveLeft"
        @move-all-right="handleMoveAllRight"
        @move-all-left="handleMoveAllLeft"
      />

      <TargetPanel
        :title="mergedConfig.targetTitle"
        :items="targetDataRef"
        :selected="targetSelected"
        :stats="targetStats"
        @toggle="toggleTargetSelection"
      />
    </div>

    <template #footer-left>
      <div class="flex flex-wrap items-center gap-3">
        <span>
          已选择
          <strong class="font-mono font-semibold text-accent tabular-nums">{{ targetDataRef.length }}</strong>
          / <span class="font-mono tabular-nums">{{ sourceData.length }}</span> 项
        </span>
        <span v-if="mergedConfig.maxSelection" class="text-muted-foreground">
          最多可选择 {{ mergedConfig.maxSelection }} 项
        </span>
      </div>
    </template>
    <template #footer>
      <Button variant="outline" @click="handleCancel">
        {{ mergedConfig.cancelText }}
      </Button>
      <Button variant="default" @click="handleConfirm">
        {{ mergedConfig.confirmText }}
      </Button>
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, ref, toRef, watch } from 'vue'
import { Search } from '@lucide/vue'
import { Button, Dialog, Input, Select } from '@/shared/components/ui'
import SourcePanel from './components/SourcePanel.vue'
import TargetPanel from './components/TargetPanel.vue'
import ActionButtons from './components/ActionButtons.vue'
import { useDualListSelection } from './composables/useDualListSelection'
import type { GroupData, ListItem, SelectorConfig } from './types/dualListSelector'
import { DEFAULT_CONFIG } from './types/dualListSelector'

interface Props {
  visible: boolean
  sourceData: ListItem[]
  targetData?: ListItem[]
  groupData?: GroupData[]
  tagData?: { key: string; label: string }[]
  protocolData?: { key: string; label: string }[]
  config?: Partial<SelectorConfig>
  loading?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  targetData: () => [],
  groupData: () => [],
  tagData: () => [],
  protocolData: () => [],
  config: () => ({}),
  loading: false,
})

const emit = defineEmits<{
  'update:visible': [value: boolean]
  confirm: [items: ListItem[]]
  cancel: []
  change: [items: ListItem[]]
}>()

const mergedConfig = computed<SelectorConfig>(() => ({
  ...DEFAULT_CONFIG,
  ...props.config,
}))

const targetDataRef = ref<ListItem[]>([...props.targetData])

watch(
  () => props.targetData,
  (newVal) => {
    targetDataRef.value = [...newVal]
  },
  { deep: true },
)

const sourceDataRef = toRef(props, 'sourceData')

const {
  currentFilter,
  filterValue,
  searchKeyword,
  sourceSelected,
  targetSelected,
  filteredSourceData,
  sourceStats,
  targetStats,
  canMoveRight,
  canMoveLeft,
  canMoveAllRight,
  canMoveAllLeft,
  toggleSourceSelection,
  toggleTargetSelection,
  moveRight,
  moveLeft,
  moveAllRight,
  moveAllLeft,
  resetState,
  applyFilter,
} = useDualListSelection(sourceDataRef, targetDataRef, mergedConfig)

const filterOptions = computed(() => {
  const options = [{ label: '全部', value: 'all' }]
  if (mergedConfig.value.enableGrouping && props.groupData.length > 0) {
    options.push({ label: '按分组', value: 'group' })
  }
  if (mergedConfig.value.enableTagFilter && props.tagData.length > 0) {
    options.push({ label: '按标签', value: 'tag' })
  }
  if (props.protocolData.length > 0) {
    options.push({ label: '按协议', value: 'protocol' })
  }
  return options
})

const showSubFilter = computed(() => {
  return (
    (currentFilter.value === 'group' && props.groupData.length > 0) ||
    (currentFilter.value === 'tag' && props.tagData.length > 0) ||
    (currentFilter.value === 'protocol' && props.protocolData.length > 0)
  )
})

const subFilterLabel = computed(() => {
  if (currentFilter.value === 'group') return '分组'
  if (currentFilter.value === 'tag') return '标签'
  if (currentFilter.value === 'protocol') return '协议'
  return ''
})

const subFilterOptions = computed(() => {
  if (currentFilter.value === 'group') {
    return props.groupData.map((group) => ({
      label: group.label,
      value: group.key,
      count: group.items.length,
    }))
  }
  if (currentFilter.value === 'tag') {
    const tagCounts = new Map<string, number>()
    props.sourceData.forEach((item) => {
      item.tags?.forEach((tag) => {
        tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1)
      })
    })
    return props.tagData.map((tag) => ({
      label: tag.label,
      value: tag.key,
      count: tagCounts.get(tag.key) || 0,
    }))
  }
  if (currentFilter.value === 'protocol') {
    const protocolCounts = new Map<string, number>()
    props.sourceData.forEach((item) => {
      if (item.protocol) {
        protocolCounts.set(item.protocol, (protocolCounts.get(item.protocol) || 0) + 1)
      }
    })
    return props.protocolData.map((protocol) => ({
      label: protocol.label,
      value: protocol.key,
      count: protocolCounts.get(protocol.key) || 0,
    }))
  }
  return []
})

const subFilterSelectOptions = computed(() => [
  { label: '全部', value: '' },
  ...subFilterOptions.value.map((opt) => ({
    label: `${opt.label} (${opt.count})`,
    value: opt.value,
  })),
])

const handleFilterChange = (filterType: string) => {
  applyFilter(filterType, '')
}

const handleMoveRight = () => {
  const itemsToMove = moveRight()
  const existingKeys = new Set(targetDataRef.value.map((item) => item.key))
  const newItems = itemsToMove.filter((item) => !existingKeys.has(item.key))
  targetDataRef.value = [...targetDataRef.value, ...newItems]
  emit('change', targetDataRef.value)
}

const handleMoveLeft = () => {
  const keysToRemove = new Set(moveLeft())
  targetDataRef.value = targetDataRef.value.filter(
    (item) => !keysToRemove.has(item.key),
  )
  emit('change', targetDataRef.value)
}

const handleMoveAllRight = () => {
  const itemsToMove = moveAllRight()
  const existingKeys = new Set(targetDataRef.value.map((item) => item.key))
  const newItems = itemsToMove.filter((item) => !existingKeys.has(item.key))
  targetDataRef.value = [...targetDataRef.value, ...newItems]
  emit('change', targetDataRef.value)
}

const handleMoveAllLeft = () => {
  moveAllLeft()
  targetDataRef.value = []
  emit('change', targetDataRef.value)
}

const handleConfirm = () => {
  emit('confirm', targetDataRef.value)
  emit('update:visible', false)
  resetState()
}

const handleCancel = () => {
  emit('cancel')
  emit('update:visible', false)
  resetState()
  targetDataRef.value = [...props.targetData]
}
</script>
