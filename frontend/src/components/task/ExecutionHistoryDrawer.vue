<template>
  <Teleport to="body">
    <div
      v-if="drawerVisible"
      class="fixed inset-0 z-50 flex justify-end bg-background/60 backdrop-blur-[1px]"
      @click.self="closeDrawer"
    >
      <aside class="flex h-full w-full max-w-[500px] flex-col border-l border-border bg-card text-foreground shadow-xl">
        <header class="flex items-center justify-between border-b border-border px-5 py-4">
          <div class="flex items-center gap-2">
            <span class="text-base font-semibold text-foreground">执行历史记录</span>
            <Badge v-if="taskGroupName" variant="info" size="sm">{{ taskGroupName }}</Badge>
          </div>
          <Button variant="ghost" size="icon" aria-label="关闭抽屉" @click="closeDrawer">
            <X class="size-4" />
          </Button>
        </header>

        <div class="flex min-h-0 flex-1 flex-col p-5">
          <!-- 筛选栏 -->
          <div class="mb-4 flex items-center gap-3">
            <Select
              v-model="filterStatus"
              :options="statusFilterOptions"
              placeholder="全部状态"
              size="sm"
              class="flex-1"
              @update:model-value="handleFilterChange"
            />
            <Button
              v-if="records.length > 0"
              variant="destructive"
              size="sm"
              @click="confirmClearAllOpen = true"
            >
              清空全部
            </Button>
          </div>

          <!-- 列表内容 -->
          <div class="relative min-h-0 flex-1 overflow-auto scrollbar-custom">
            <div
              v-if="loading"
              class="absolute inset-0 z-10 flex items-center justify-center bg-card/70"
            >
              <Loader2 class="size-5 animate-spin text-primary" />
            </div>

            <div v-if="records.length === 0 && !loading" class="py-12">
              <EmptyState title="暂无历史执行记录" />
            </div>

            <div v-else class="flex flex-col gap-3 pr-1">
              <div
                v-for="record in records"
                :key="record.id"
                class="group relative cursor-pointer rounded-lg border border-border bg-background/60 p-3 transition-all hover:border-primary"
                @click="showDetail(record)"
              >
                <div class="mb-2 flex items-center justify-between">
                  <Badge :variant="getStatusVariant(record.status)" size="sm">
                    {{ getStatusText(record.status) }}
                  </Badge>
                  <span class="text-xs text-muted-foreground">{{ formatTime(record.startedAt) }}</span>
                </div>
                <div class="mb-2 text-sm font-medium text-foreground">{{ record.taskName }}</div>
                <div class="flex items-center gap-3 text-xs text-muted-foreground">
                  <span>设备: {{ record.totalDevices }}</span>
                  <span class="text-success">成功: {{ record.successCount }}</span>
                  <span v-if="record.errorCount > 0" class="text-destructive">失败: {{ record.errorCount }}</span>
                  <span class="ml-auto">{{ formatDuration(record.durationMs) }}</span>
                </div>
                <Button
                  variant="destructive"
                  size="icon"
                  class="absolute right-3 top-1/2 size-7 -translate-y-1/2 opacity-0 shadow-sm transition-opacity group-hover:opacity-100"
                  title="删除此记录"
                  @click.stop="requestDeleteRecord(record)"
                >
                  <Trash2 class="size-3.5" />
                </Button>
              </div>
            </div>
          </div>

          <!-- 分页 -->
          <div v-if="total > 0" class="mt-4 flex shrink-0 items-center justify-between border-t border-border pt-3 text-xs text-muted-foreground">
            <span>共 {{ total }} 条</span>
            <div class="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                :disabled="currentPage <= 1"
                @click="changePage(currentPage - 1)"
              >
                <ChevronLeft class="size-3.5" />
              </Button>
              <span class="px-2 font-mono text-foreground">{{ currentPage }} / {{ totalPages }}</span>
              <Button
                variant="outline"
                size="sm"
                :disabled="currentPage >= totalPages"
                @click="changePage(currentPage + 1)"
              >
                <ChevronRight class="size-3.5" />
              </Button>
            </div>
          </div>
        </div>
      </aside>
    </div>
  </Teleport>

  <!-- 详情弹窗 -->
  <ExecutionRecordDetail
    v-model="showDetailModal"
    :record="selectedRecord"
    @close="selectedRecord = null"
  />

  <ConfirmDialog
    v-model:open="confirmDeleteOpen"
    title="确认删除"
    :message="pendingDeleteRecord ? `确定要删除记录「${pendingDeleteRecord.taskName}」吗？此操作不可恢复。` : ''"
    confirm-text="确认"
    variant="destructive"
    @confirm="confirmDeleteRecord"
  />

  <ConfirmDialog
    v-model:open="confirmClearAllOpen"
    title="清空全部记录"
    :message="`确定要删除全部 ${total} 条记录吗？此操作不可恢复。`"
    confirm-text="确认删除"
    variant="destructive"
    @confirm="confirmDeleteAllRecords"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChevronLeft, ChevronRight, Loader2, Trash2, X } from '@lucide/vue'
import { Badge, Button, ConfirmDialog, EmptyState, Select } from '@/shared/components/ui'
import { toast } from '@/shared/composables/useToast'
import { ExecutionHistoryAPI } from '../../services/api'
import { useTaskexecStore } from '../../stores/taskexecStore'
import type { ExecutionHistoryRecord } from '../../types/executionHistory'
import ExecutionRecordDetail from './ExecutionRecordDetail.vue'
import { getLogger } from '@/utils/logger'

const logger = getLogger()

const props = defineProps<{
  modelValue: boolean
  taskGroupId?: string
  taskGroupName?: string
  runKind?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
}>()

const drawerVisible = computed({
  get: () => props.modelValue,
  set: (val: boolean) => emit('update:modelValue', val),
})

const taskexecStore = useTaskexecStore()

const statusFilterOptions = [
  { label: '全部状态', value: '' },
  { label: '成功', value: 'completed' },
  { label: '部分成功', value: 'partial' },
  { label: '失败', value: 'failed' },
  { label: '已取消', value: 'cancelled' },
]

const loading = ref(false)
const records = ref<ExecutionHistoryRecord[]>([])
const filterStatus = ref('')
const currentPage = ref(1)
const pageSize = 10
const total = ref(0)

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)))

const showDetailModal = ref(false)
const selectedRecord = ref<ExecutionHistoryRecord | null>(null)
const confirmDeleteOpen = ref(false)
const pendingDeleteRecord = ref<ExecutionHistoryRecord | null>(null)
const confirmClearAllOpen = ref(false)

interface RawRunRecordItem {
  id: string
  runnerSource: string
  taskGroupId?: string
  taskGroupName?: string
  taskName: string
  mode?: string
  status: string
  totalDevices: number
  finishedCount: number
  successCount: number
  errorCount: number
  startedAt: string
  finishedAt?: string
  durationMs: number
  runKind?: string
}

const showDetail = (record: ExecutionHistoryRecord): void => {
  selectedRecord.value = record
  showDetailModal.value = true
}

const loadRecords = async (): Promise<void> => {
  if (!props.modelValue) return

  loading.value = true
  try {
    const result = await ExecutionHistoryAPI.listTaskRunRecords({
      runKind: props.runKind || '',
      status: filterStatus.value,
      limit: pageSize * currentPage.value,
      taskGroupId: props.taskGroupId || '',
    })
    const items = (result?.data ?? []) as unknown as RawRunRecordItem[]
    records.value = items.map(
      (item): ExecutionHistoryRecord => ({
        id: item.id,
        runnerSource: item.runnerSource,
        runnerId: item.id,
        taskGroupId: item.taskGroupId ?? '',
        taskGroupName: item.taskGroupName ?? '',
        taskName: item.taskName,
        mode: item.mode ?? '',
        status: item.status,
        totalDevices: item.totalDevices,
        finishedCount: item.finishedCount,
        successCount: item.successCount,
        errorCount: item.errorCount,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt ?? '',
        durationMs: item.durationMs,
        runKind: item.runKind ?? '',
        devices: [],
        reportPath: '',
        abortedCount: 0,
        warningCount: 0,
        createdAt: item.startedAt,
      }),
    )
    total.value = result?.total || 0
  } catch (error) {
    logger.error('加载历史记录失败', 'ExecutionHistoryDrawer', error)
  } finally {
    loading.value = false
  }
}

const handleFilterChange = (): void => {
  currentPage.value = 1
  void loadRecords()
}

const changePage = (page: number): void => {
  if (page < 1 || page > totalPages.value) return
  currentPage.value = page
  void loadRecords()
}

const closeDrawer = (): void => {
  emit('update:modelValue', false)
}

const requestDeleteRecord = (record: ExecutionHistoryRecord): void => {
  pendingDeleteRecord.value = record
  confirmDeleteOpen.value = true
}

const confirmDeleteRecord = async (): Promise<void> => {
  const record = pendingDeleteRecord.value
  confirmDeleteOpen.value = false
  if (!record) return
  try {
    const result = await ExecutionHistoryAPI.deleteRunRecord({
      runId: record.id,
      taskGroupId: props.taskGroupId || '',
    })
    if (result?.success) {
      toast.success('删除成功')
      const index = records.value.findIndex((r) => r.id === record.id)
      if (index !== -1) {
        records.value.splice(index, 1)
        total.value = Math.max(0, total.value - 1)
      }
      taskexecStore.removeRunFromHistory(record.id)
    } else {
      toast.error(result?.message || '删除失败')
    }
  } catch (error) {
    logger.error('删除记录失败', 'ExecutionHistoryDrawer', error)
    toast.error('删除失败')
  } finally {
    pendingDeleteRecord.value = null
  }
}

const confirmDeleteAllRecords = async (): Promise<void> => {
  confirmClearAllOpen.value = false
  if (records.value.length === 0) {
    toast.warning('暂无记录可删除')
    return
  }
  try {
    const result = await ExecutionHistoryAPI.deleteAllRunRecords({
      taskGroupId: props.taskGroupId || '',
      runKind: props.runKind || '',
    })
    if (result?.success) {
      toast.success(result.message || '删除成功')
      records.value = []
      total.value = 0
      taskexecStore.clearAllHistory()
    } else {
      toast.error(result?.message || '删除失败')
    }
  } catch (error) {
    logger.error('清空记录失败', 'ExecutionHistoryDrawer', error)
    toast.error('删除失败')
  }
}

const formatTime = (timeStr: string): string => {
  if (!timeStr) return '-'
  const date = new Date(timeStr)
  return date.toLocaleString('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

const formatDuration = (ms: number): string => {
  if (!ms || ms < 0) return '-'
  const seconds = Math.floor(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)

  if (hours > 0) return `${hours}小时${minutes % 60}分`
  if (minutes > 0) return `${minutes}分${seconds % 60}秒`
  return `${seconds}秒`
}

const getStatusText = (status: string): string => {
  const statusMap: Record<string, string> = {
    pending: '等待中',
    running: '执行中',
    completed: '成功',
    partial: '部分成功',
    failed: '失败',
    aborted: '已中止',
    cancelled: '已取消',
  }
  return statusMap[status] || status
}

const getStatusVariant = (status: string): 'success' | 'warning' | 'destructive' | 'info' => {
  const typeMap: Record<string, 'success' | 'warning' | 'destructive' | 'info'> = {
    completed: 'success',
    partial: 'warning',
    failed: 'destructive',
    cancelled: 'info',
  }
  return typeMap[status] || 'info'
}

watch(
  () => props.modelValue,
  (visible) => {
    if (visible) {
      currentPage.value = 1
      filterStatus.value = ''
      void loadRecords()
    }
  },
)
</script>
