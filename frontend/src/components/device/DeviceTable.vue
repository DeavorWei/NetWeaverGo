<template>
  <div class="flex flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
    <!-- 选中提示与批量操作 -->
    <div
      v-if="selectedCount > 0"
      class="flex shrink-0 items-center justify-between border-b border-accent/15 bg-accent-bg px-4 py-2"
    >
      <div class="flex items-center gap-2">
        <CheckSquare class="size-4 text-accent" />
        <span class="text-[13px] font-medium text-accent">
          已选中 <strong class="tabular-nums">{{ selectedCount }}</strong> 台设备
        </span>
        <Button variant="link" size="sm" @click="clearSelection">
          清空选择
        </Button>
      </div>
      <div class="flex items-center gap-2">
        <Button variant="default" size="sm" @click="$emit('batch-edit-connection')">
          <SlidersHorizontal class="size-3.5" aria-hidden="true" />
          批量修改连接属性
        </Button>
        <Button variant="outline" size="sm" @click="$emit('batch-reset-ssh-key')">
          重置主机SSH密钥
        </Button>
        <Button variant="destructive" size="sm" @click="$emit('batch-delete')">
          批量删除
        </Button>
      </div>
    </div>

    <!-- 表格区域 -->
    <div class="scrollbar-custom relative min-h-0 flex-1 overflow-auto">
      <div
        v-if="loading"
        class="absolute inset-0 z-10 flex items-center justify-center bg-card/75"
      >
        <Loader2 class="size-5 animate-spin text-primary" />
      </div>

      <table class="w-full border-collapse text-left text-[13px]">
        <thead class="sticky top-0 z-[5] bg-muted text-xs font-medium text-text-secondary">
          <tr class="border-b border-border">
            <th class="w-12 px-3 py-2.5">
              <Checkbox
                :model-value="headerCheckState"
                aria-label="全选当前页"
                @update:model-value="toggleAllCurrentPage"
              />
            </th>
            <th class="w-14 px-2 py-2.5">#</th>
            <th class="min-w-[120px] px-3 py-2.5">
              <div class="flex items-center gap-1">
                <span>分组</span>
                <button
                  type="button"
                  :disabled="selectedCount === 0"
                  :title="selectedCount === 0 ? '请先勾选设备' : '批量修改'"
                  :class="batchBtnClass"
                  @click="$emit('batch-edit', 'group')"
                >
                  <Pencil class="size-3.5" />
                </button>
              </div>
            </th>
            <th class="min-w-[140px] px-3 py-2.5">IP 地址</th>
            <th class="w-24 px-3 py-2.5">厂商</th>
            <th class="min-w-[140px] px-3 py-2.5">款型 / 系列</th>
            <th class="min-w-[160px] px-3 py-2.5">版本 / 补丁</th>
            <th class="w-24 px-3 py-2.5">
              <div class="flex items-center gap-1">
                <span>协议</span>
                <button
                  type="button"
                  :disabled="selectedCount === 0"
                  :title="selectedCount === 0 ? '请先勾选设备' : '批量修改'"
                  :class="batchBtnClass"
                  @click="$emit('batch-edit', 'protocol')"
                >
                  <Pencil class="size-3.5" />
                </button>
              </div>
            </th>
            <th class="w-24 px-3 py-2.5">
              <div class="flex items-center gap-1">
                <span>端口</span>
                <button
                  type="button"
                  :disabled="selectedCount === 0"
                  :title="selectedCount === 0 ? '请先勾选设备' : '批量修改'"
                  :class="batchBtnClass"
                  @click="$emit('batch-edit', 'port')"
                >
                  <Pencil class="size-3.5" />
                </button>
              </div>
            </th>
            <th class="min-w-[120px] px-3 py-2.5">
              <div class="flex items-center gap-1">
                <span>用户名</span>
                <button
                  type="button"
                  :disabled="selectedCount === 0"
                  :title="selectedCount === 0 ? '请先勾选设备' : '批量修改'"
                  :class="batchBtnClass"
                  @click="$emit('batch-edit', 'username')"
                >
                  <Pencil class="size-3.5" />
                </button>
              </div>
            </th>
            <th class="w-24 px-3 py-2.5">
              <div class="flex items-center gap-1">
                <span>密码</span>
                <button
                  type="button"
                  :disabled="selectedCount === 0"
                  :title="selectedCount === 0 ? '请先勾选设备' : '批量修改'"
                  :class="batchBtnClass"
                  @click="$emit('batch-edit', 'password')"
                >
                  <Pencil class="size-3.5" />
                </button>
              </div>
            </th>
            <th class="min-w-[150px] px-3 py-2.5">
              <div class="flex items-center gap-1">
                <span>Tag</span>
                <button
                  type="button"
                  :disabled="selectedCount === 0"
                  :title="selectedCount === 0 ? '请先勾选设备' : '批量修改'"
                  :class="batchBtnClass"
                  @click="$emit('batch-edit', 'tag')"
                >
                  <Pencil class="size-3.5" />
                </button>
              </div>
            </th>
            <th class="sticky right-0 w-40 border-l border-border/60 bg-muted px-3 py-2.5 text-center">操作</th>
          </tr>
        </thead>
        <tbody v-if="devices.length > 0" class="divide-y divide-border">
          <tr
            v-for="(row, index) in devices"
            :key="row.id"
            class="transition-colors hover:bg-muted/40"
          >
            <td class="px-3 py-2">
              <Checkbox
                :model-value="selectedIds.has(row.id)"
                :aria-label="`选择 ${row.ip}`"
                @update:model-value="toggleRow(row.id, Boolean($event))"
              />
            </td>
            <td class="px-2 py-2 font-mono text-xs text-muted-foreground tabular-nums">
              {{ (page - 1) * pageSize + index + 1 }}
            </td>
            <td class="px-3 py-2 text-xs text-muted-foreground">
              {{ row.group || '-' }}
            </td>
            <td class="px-3 py-2 font-mono font-medium text-primary">
              {{ row.ip }}
            </td>
            <td class="px-3 py-2">
              <Badge v-if="row.vendor" variant="outline" size="sm" class="capitalize">
                {{ row.vendor }}
              </Badge>
              <span v-else class="text-muted-foreground/50">-</span>
            </td>
            <td class="px-3 py-2">
              <div class="flex flex-col">
                <span class="text-xs font-medium text-foreground">{{ row.model || '-' }}</span>
                <span v-if="row.modelSeries" class="text-[11px] text-muted-foreground">
                  系列: {{ row.modelSeries }}
                </span>
              </div>
            </td>
            <td class="px-3 py-2">
              <div class="flex flex-col">
                <span class="text-xs text-muted-foreground">{{ row.version || '-' }}</span>
                <span v-if="row.patchVersion" class="font-mono text-[11px] text-primary">
                  补丁: {{ row.patchVersion }}
                </span>
              </div>
            </td>
            <td class="px-3 py-2">
              <div class="flex flex-col items-start gap-1">
                <Badge :variant="getProtocolBadgeVariant(row.protocol)" size="sm">
                  {{ row.protocol }}
                </Badge>
                <div
                  v-if="hasExtraConnectionMeta(row)"
                  class="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground"
                >
                  <span
                    v-if="row.connectMode === 'jumphost'"
                    class="rounded bg-muted px-1 py-0.5"
                    title="通过跳板机连接"
                  >
                    跳板机
                  </span>
                  <span
                    v-else-if="row.connectMode === 'proxy'"
                    class="rounded bg-muted px-1 py-0.5"
                    title="通过全局代理连接"
                  >
                    代理
                  </span>
                  <span
                    v-if="row.charset"
                    class="rounded bg-muted px-1 py-0.5 font-mono uppercase"
                    :title="`字符集: ${row.charset}`"
                  >
                    {{ row.charset }}
                  </span>
                </div>
              </div>
            </td>
            <td class="px-3 py-2 font-mono text-xs text-muted-foreground tabular-nums">
              {{ row.port }}
            </td>
            <td class="px-3 py-2 text-xs text-muted-foreground">
              {{ row.username || '-' }}
            </td>
            <td class="px-3 py-2 font-mono text-xs tracking-widest text-muted-foreground">-</td>
            <td class="px-3 py-2">
              <div class="flex flex-wrap gap-1">
                <Badge v-for="tag in row.tags" :key="tag" variant="secondary" size="sm">
                  {{ tag }}
                </Badge>
                <span v-if="!row.tags || row.tags.length === 0" class="text-muted-foreground/50">-</span>
              </div>
            </td>
            <td class="sticky right-0 border-l border-border/60 bg-card px-3 py-2">
              <div class="flex items-center justify-center gap-1">
                <Tooltip content="发起巡检">
                  <Button
                    variant="ghost"
                    size="icon"
                    class="size-7 text-warning hover:text-warning"
                    @click="goToInspection(row.ip)"
                  >
                    <ClipboardCheck class="size-4" />
                  </Button>
                </Tooltip>
                <Tooltip content="查看硬件清单">
                  <Button
                    variant="ghost"
                    size="icon"
                    class="size-7 text-success hover:text-success"
                    @click="goToHardware(row.ip)"
                  >
                    <Cpu class="size-4" />
                  </Button>
                </Tooltip>
                <Tooltip content="编辑">
                  <Button
                    variant="ghost"
                    size="icon"
                    class="size-7 text-primary hover:text-primary"
                    @click="$emit('edit', row)"
                  >
                    <Pencil class="size-4" />
                  </Button>
                </Tooltip>
                <Tooltip content="删除">
                  <Button
                    variant="ghost"
                    size="icon"
                    class="size-7 text-destructive hover:text-destructive"
                    @click="$emit('delete', row)"
                  >
                    <Trash2 class="size-4" />
                  </Button>
                </Tooltip>
              </div>
            </td>
          </tr>
        </tbody>
      </table>

      <div v-if="!loading && devices.length === 0" class="py-12">
        <EmptyState title="暂无设备数据" description="可点击上方按钮新增或批量导入设备资产" />
      </div>
    </div>

    <!-- 分页 -->
    <div class="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-card px-5 py-3 text-xs text-muted-foreground">
      <div class="flex items-center gap-3">
        <span>共 {{ total }} 条</span>
        <div class="flex items-center gap-1.5">
          <span>每页</span>
          <Select
            :model-value="pageSize"
            :options="pageSizeOptions"
            size="sm"
            class="w-20"
            @update:model-value="handleSizeChange(Number($event))"
          />
          <span>条</span>
        </div>
      </div>

      <div class="flex items-center gap-1.5">
        <Button
          variant="outline"
          size="sm"
          :disabled="page <= 1"
          @click="handleCurrentChange(page - 1)"
        >
          <ChevronLeft class="size-3.5" />
          上一页
        </Button>
        <span class="px-2 font-mono text-foreground">
          {{ page }} / {{ totalPages }}
        </span>
        <Button
          variant="outline"
          size="sm"
          :disabled="page >= totalPages"
          @click="handleCurrentChange(page + 1)"
        >
          下一页
          <ChevronRight class="size-3.5" />
        </Button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import {
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Cpu,
  Loader2,
  Pencil,
  SlidersHorizontal,
  Trash2,
} from '@lucide/vue'
import { Badge, Button, Checkbox, EmptyState, Select, Tooltip } from '@/shared/components/ui'
import type { DeviceAsset } from '@/services/api'

interface Props {
  devices: DeviceAsset[]
  loading: boolean
  selectedIds: Set<number>
  selectedCount: number
  page: number
  total: number
  pageSize: number
}

const props = defineProps<Props>()

const emit = defineEmits<{
  'update-selection': [ids: number[]]
  edit: [device: DeviceAsset]
  delete: [device: DeviceAsset]
  'batch-edit': [field: string]
  'batch-edit-connection': []
  'batch-reset-ssh-key': []
  'batch-delete': []
  'page-change': [page: number]
  'size-change': [size: number]
}>()

const router = useRouter()

const pageSizeOptions = [
  { label: '10', value: 10 },
  { label: '20', value: 20 },
  { label: '50', value: 50 },
  { label: '100', value: 100 },
]

const totalPages = computed(() => Math.max(1, Math.ceil(props.total / Math.max(1, props.pageSize))))

const batchBtnClass = computed(() =>
  props.selectedCount === 0
    ? 'ml-1 inline-flex cursor-not-allowed items-center justify-center rounded p-0.5 text-muted-foreground/40'
    : 'ml-1 inline-flex cursor-pointer items-center justify-center rounded p-0.5 text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary',
)

const headerCheckState = computed<boolean | 'indeterminate'>(() => {
  if (props.devices.length === 0) return false
  const selectedOnPage = props.devices.filter((d) => props.selectedIds.has(d.id)).length
  if (selectedOnPage === 0) return false
  if (selectedOnPage === props.devices.length) return true
  return 'indeterminate'
})

function toggleRow(id: number, checked: boolean): void {
  const next = new Set(props.selectedIds)
  if (checked) next.add(id)
  else next.delete(id)
  emit('update-selection', Array.from(next))
}

function toggleAllCurrentPage(checked: boolean | 'indeterminate'): void {
  const next = new Set(props.selectedIds)
  const shouldSelect = checked === true
  for (const device of props.devices) {
    if (shouldSelect) next.add(device.id)
    else next.delete(device.id)
  }
  emit('update-selection', Array.from(next))
}

function clearSelection(): void {
  emit('update-selection', [])
}

function handleCurrentChange(val: number): void {
  if (val >= 1 && val <= totalPages.value) {
    emit('page-change', val)
  }
}

function handleSizeChange(val: number): void {
  emit('size-change', val)
}

function goToHardware(ip: string): void {
  router.push(`/hardware-inventory?ip=${ip}`)
}

function goToInspection(ip: string): void {
  router.push(`/inspection?ip=${ip}`)
}

function hasExtraConnectionMeta(row: DeviceAsset): boolean {
  return (
    row.connectMode === 'jumphost' ||
    row.connectMode === 'proxy' ||
    Boolean(row.charset)
  )
}

function getProtocolBadgeVariant(protocol: string): 'success' | 'info' | 'warning' {
  const map: Record<string, 'success' | 'info' | 'warning'> = {
    SSH: 'success',
    SNMP: 'info',
    TELNET: 'warning',
  }
  return map[protocol] ?? 'info'
}
</script>
