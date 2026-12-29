<template>
  <Dialog
    v-model:open="dialogOpen"
    :title="detail?.task?.name || '任务详情'"
    size="xl"
    :padded="false"
    class="h-[86vh]"
    body-class="flex flex-1 flex-col overflow-hidden"
  >
    <template #title-extra>
      <template v-if="detail">
        <Badge size="sm" :variant="detail.task.mode === 'group' ? 'info' : 'warning'">
          {{ modeLabel(detail.task.mode) }}
        </Badge>
        <Badge size="sm" :variant="statusVariant(detail.latestRunStatus || 'pending')">
          {{ statusLabel(detail.latestRunStatus || 'pending') }}
        </Badge>
      </template>
    </template>

    <div v-if="loading" class="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
      <Loader2 class="size-4 animate-spin text-accent" aria-hidden="true" />
      <span>正在加载任务详情...</span>
    </div>

    <EmptyState
      v-else-if="!detail"
      title="暂无任务详情"
      class="flex-1"
    />

    <template v-else>
      <!-- 顶部紧凑概要条 -->
      <div class="shrink-0 space-y-2 border-b border-border/80 bg-muted/20 px-5 py-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="min-w-0 flex-1 text-xs text-text-secondary">
            {{ detail.task.description || '暂无任务描述' }}
          </p>
          <div v-if="detail.task.tags.length > 0" class="flex flex-wrap items-center gap-1">
            <Badge v-for="tag in detail.task.tags" :key="tag" size="sm" variant="secondary">
              {{ tag }}
            </Badge>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
          <span>
            {{ itemLabel }} <strong class="font-mono font-semibold text-foreground">{{ detail.itemCount }}</strong>
          </span>
          <span>
            去重设备 <strong class="font-mono font-semibold text-foreground">{{ uniqueDeviceCount }}</strong> 台
          </span>
          <span>
            原始日志
            <strong :class="detail.task.enableRawLog ? 'font-semibold text-warning' : 'font-medium text-foreground'">
              {{ detail.task.enableRawLog ? '已开启' : '已关闭' }}
            </strong>
          </span>
          <span>创建 {{ formatDate(detail.task.createdAt) }}</span>
          <span>更新 {{ formatDate(detail.task.updatedAt) }}</span>
        </div>

        <Alert
          v-if="missingDeviceIds.length > 0 || missingCommandIds.length > 0"
          variant="warning"
          class="py-2 text-xs"
        >
          <div class="space-y-0.5">
            <div v-if="missingDeviceIds.length > 0">
              缺失设备: <span class="font-mono">{{ missingDeviceIds.join(', ') }}</span>
            </div>
            <div v-if="missingCommandIds.length > 0">
              缺失命令组: <span class="font-mono">{{ missingCommandIds.join(', ') }}</span>
            </div>
          </div>
        </Alert>
      </div>

      <!-- 多任务项切换条（仅多组合项时展示） -->
      <div
        v-if="detail.items.length > 1"
        class="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border/70 px-5 py-2"
      >
        <span class="mr-1 shrink-0 text-[11px] text-muted-foreground">{{ itemLabel }}</span>
        <button
          v-for="(item, idx) in detail.items"
          :key="item.index"
          type="button"
          class="shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
          :class="selectedItemIdx === idx ? 'bg-accent-bg text-accent' : 'text-text-secondary hover:bg-bg-hover hover:text-foreground'"
          @click="selectedItemIdx = idx"
        >
          {{ itemTabLabel(item) }}
        </button>
      </div>

      <!-- 主体双栏：目标设备 + 执行命令一屏全览 -->
      <div
        v-if="activeItem"
        class="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border overflow-hidden lg:grid-cols-[320px_1fr] lg:divide-x lg:divide-y-0"
      >
        <!-- 左栏：目标设备 -->
        <div class="flex min-h-0 flex-col overflow-hidden">
          <div class="flex shrink-0 items-center justify-between border-b border-border/70 bg-muted/10 px-4 py-2 text-xs">
            <span class="font-semibold text-foreground">目标设备</span>
            <span class="font-mono text-muted-foreground tabular-nums">{{ activeItem.deviceCount }} 台</span>
          </div>
          <div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto p-2">
            <div v-if="activeItem.devices.length > 0" class="space-y-1">
              <div
                v-for="device in activeItem.devices"
                :key="`${activeItem.index}-${device.ip}`"
                class="rounded-lg border px-2.5 py-2 text-xs"
                :class="device.missing ? 'border-warning/40 bg-warning-bg/50' : 'border-transparent hover:bg-bg-hover/50'"
              >
                <div class="flex items-center justify-between gap-2">
                  <span class="whitespace-nowrap font-mono font-medium text-foreground">{{ device.ip }}</span>
                  <div class="flex shrink-0 items-center gap-1">
                    <Badge v-if="device.missing" size="sm" variant="warning">已失效</Badge>
                    <span class="text-[11px] text-muted-foreground">{{ device.group || '未分组' }}</span>
                  </div>
                </div>
                <div v-if="device.tags.length > 0" class="mt-1 flex flex-wrap gap-1">
                  <Badge v-for="tag in device.tags" :key="tag" size="sm" variant="secondary" class="px-1 text-[10px] leading-4">
                    {{ tag }}
                  </Badge>
                </div>
              </div>
            </div>
            <EmptyState v-else title="未绑定设备" class="h-full" />
          </div>
        </div>

        <!-- 右栏：执行命令 -->
        <div class="flex min-h-0 flex-col overflow-hidden">
          <div class="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-muted/10 px-4 py-2 text-xs">
            <div class="flex min-w-0 items-center gap-2">
              <span class="shrink-0 font-semibold text-foreground">执行命令</span>
              <template v-if="activeCommandSource === 'custom'">
                <Badge size="sm" variant="secondary">自定义命令</Badge>
              </template>
              <template v-else-if="activeCommandSource === 'group' && activeItem.commandInfo">
                <Badge size="sm" variant="info">命令组</Badge>
                <span class="truncate text-text-secondary">{{ activeItem.commandInfo.name }}</span>
                <Badge v-if="activeItem.commandInfo.missing" size="sm" variant="warning">已失效</Badge>
              </template>
            </div>
            <span class="shrink-0 font-mono text-muted-foreground tabular-nums">
              {{ activeCommands.length }} 条
            </span>
          </div>
          <div
            v-if="activeCommandSource === 'group' && activeItem.commandInfo?.description"
            class="shrink-0 border-b border-border/60 px-4 py-1.5 text-[11px] text-muted-foreground"
          >
            {{ activeItem.commandInfo.description }}
          </div>
          <div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto bg-terminal-bg p-3 font-mono text-xs text-terminal-text">
            <div
              v-for="(command, index) in activeCommands"
              :key="`${activeItem.index}-${index}`"
              class="flex items-start gap-2.5 rounded px-2 py-1 hover:bg-white/5"
            >
              <span class="w-5 shrink-0 text-right text-text-muted select-none tabular-nums">{{ index + 1 }}.</span>
              <span class="min-w-0 flex-1 break-all">{{ command }}</span>
            </div>
            <div v-if="activeCommands.length === 0" class="py-10 text-center text-text-muted">
              当前任务项暂无命令
            </div>
          </div>
        </div>
      </div>
    </template>

    <template #footer-left>
      <span v-if="detail && !detail.canEdit && detail.editDisabledReason" class="text-warning">
        {{ detail.editDisabledReason }}
      </span>
      <span v-else-if="detail">存在活跃运行时不可编辑，状态来源于最近一次运行。</span>
    </template>
    <template #footer>
      <Button variant="outline" @click="closeModal">关闭</Button>
      <Button v-if="detail?.canEdit" variant="default" @click="emit('edit')">
        编辑任务
      </Button>
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Loader2 } from '@lucide/vue'
import { Alert, Badge, Button, Dialog, EmptyState } from '@/shared/components/ui'
import type { TaskGroupDetailViewModel } from '../../services/api'

const props = defineProps<{
  modelValue: boolean
  loading: boolean
  detail: TaskGroupDetailViewModel | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'edit'): void
}>()

const dialogOpen = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const selectedItemIdx = ref(0)

const itemLabel = computed(() =>
  props.detail?.task?.mode === 'binding' ? '子任务' : '任务项',
)

const activeItem = computed(() => {
  const items = props.detail?.items ?? []
  return items[selectedItemIdx.value] ?? items[0] ?? null
})

const uniqueDeviceCount = computed(() => {
  const ids = new Set<number>()
  for (const item of props.detail?.items ?? []) {
    for (const device of item.devices ?? []) {
      ids.add(Number(device.id))
    }
  }
  return ids.size
})

const missingCommandIds = computed(() => {
  const ids = new Set<number>()
  for (const id of props.detail?.missingCommandIds ?? []) {
    ids.add(Number(id))
  }
  for (const item of props.detail?.items ?? []) {
    if (item.commandInfo?.missing) {
      ids.add(Number(item.commandInfo.id))
    }
  }
  return Array.from(ids).filter((id) => Number.isFinite(id))
})

const missingDeviceIds = computed(() => {
  const ids = new Set<number>()
  for (const id of props.detail?.missingDevices ?? []) {
    ids.add(Number(id))
  }
  for (const item of props.detail?.items ?? []) {
    for (const device of item.devices ?? []) {
      if (device.missing) {
        ids.add(Number(device.id))
      }
    }
  }
  return Array.from(ids).filter((id) => Number.isFinite(id))
})

const activeCommandSource = computed<'custom' | 'group' | 'none'>(() => {
  const item = activeItem.value
  if (!item) return 'none'
  if ((item.commands?.length ?? 0) > 0) return 'custom'
  if (item.commandInfo) return 'group'
  return 'none'
})

const activeCommands = computed(() => {
  const item = activeItem.value
  if (!item) return []
  if ((item.commands?.length ?? 0) > 0) return item.commands
  return item.commandInfo?.commands ?? []
})

watch(
  () => [props.modelValue, props.detail?.task?.id] as const,
  ([visible]) => {
    if (visible) {
      selectedItemIdx.value = 0
    }
  },
)

function closeModal() {
  emit('update:modelValue', false)
}

function modeLabel(mode: string) {
  return mode === 'group' ? '模式A' : mode === 'binding' ? '模式B' : mode
}

function itemTabLabel(item: TaskGroupDetailViewModel['items'][number]) {
  const firstDevice = item.devices?.[0]
  if ((item.devices?.length ?? 0) === 1) {
    return `#${item.index + 1} · ${firstDevice?.ip || `ID:${firstDevice?.id}`}`
  }
  return `#${item.index + 1} · ${item.deviceCount} 台`
}

function statusLabel(status: string) {
  const mapping: Record<string, string> = {
    pending: '待执行',
    running: '执行中',
    completed: '已完成',
    partial: '部分成功',
    failed: '失败',
    cancelled: '已取消',
    aborted: '已中止',
  }
  return mapping[status] ?? status
}

function statusVariant(status: string): 'secondary' | 'info' | 'success' | 'warning' | 'destructive' {
  switch (status) {
    case 'running':
      return 'info'
    case 'completed':
      return 'success'
    case 'partial':
      return 'warning'
    case 'failed':
    case 'aborted':
      return 'destructive'
    default:
      return 'secondary'
  }
}

function formatDate(value: string) {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
</script>
