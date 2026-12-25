<template>
  <Dialog
    v-model:open="dialogOpen"
    title="链路详情"
    description="链路证据与连接信息"
    size="lg"
  >
    <EmptyState v-if="!edgeDetail" title="无链路信息" />

    <div v-else class="space-y-4">
      <!-- 连接关系概要 -->
      <div class="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5">
        <div class="flex items-center justify-between gap-3">
          <div class="min-w-0 flex-1 text-center">
            <button
              type="button"
              class="truncate text-sm font-semibold text-accent hover:underline"
              @click="handleDeviceClick(edgeDetail.aDevice.id)"
            >
              {{ edgeDetail.aDevice.label || edgeDetail.aDevice.id }}
            </button>
            <div class="mt-0.5 font-mono text-xs text-muted-foreground">
              {{ edgeDetail.aIf || '-' }}
            </div>
          </div>

          <div class="flex shrink-0 items-center gap-1.5 text-muted-foreground">
            <span class="h-px w-6 bg-border" />
            <Link2 class="size-4" :class="statusColorClass" aria-hidden="true" />
            <span class="h-px w-6 bg-border" />
          </div>

          <div class="min-w-0 flex-1 text-center">
            <button
              type="button"
              class="truncate text-sm font-semibold text-accent hover:underline"
              @click="handleDeviceClick(edgeDetail.bDevice.id)"
            >
              {{ edgeDetail.bDevice.label || edgeDetail.bDevice.id }}
            </button>
            <div class="mt-0.5 font-mono text-xs text-muted-foreground">
              {{ edgeDetail.bIf || '-' }}
            </div>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 border-t border-border/70 pt-2.5 text-xs">
          <span class="flex items-center gap-1 text-muted-foreground">
            类型 <Badge size="sm" variant="secondary">{{ edgeDetail.edgeType }}</Badge>
          </span>
          <span class="flex items-center gap-1 text-muted-foreground">
            状态 <Badge size="sm" :variant="statusBadgeVariant">{{ edgeDetail.status }}</Badge>
          </span>
          <span class="text-muted-foreground tabular-nums">
            置信度 <strong class="font-mono text-foreground">{{ edgeDetail.confidence.toFixed(2) }}</strong>
          </span>
          <span v-if="edgeDetail.role" class="flex items-center gap-1 text-muted-foreground">
            角色 <Badge size="sm" variant="info">{{ edgeDetail.role }}</Badge>
          </span>
          <span v-if="edgeDetail.discoveryMethods?.length" class="text-muted-foreground">
            发现方式
            <code class="ml-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
              {{ Array.isArray(edgeDetail.discoveryMethods) ? edgeDetail.discoveryMethods.join(', ') : edgeDetail.discoveryMethods }}
            </code>
          </span>
        </div>
      </div>

      <!-- 证据列表 -->
      <div class="space-y-2">
        <div class="flex items-center justify-between text-xs">
          <span class="font-semibold text-text-secondary">证据列表</span>
          <span class="font-mono text-muted-foreground tabular-nums">{{ edgeDetail.evidence?.length || 0 }} 条</span>
        </div>

        <div v-if="edgeDetail.evidence?.length" class="divide-y divide-border/70 rounded-lg border border-border">
          <div
            v-for="(ev, idx) in edgeDetail.evidence"
            :key="idx"
            class="space-y-1.5 p-3 text-xs"
          >
            <div class="flex items-center gap-2">
              <Badge size="sm" :variant="getEvidenceBadgeVariant(ev.type)">{{ ev.type }}</Badge>
              <span class="font-medium text-foreground">{{ ev.summary || '-' }}</span>
            </div>
            <div class="space-y-0.5 font-mono text-[11px] text-muted-foreground">
              <div>device: {{ ev.deviceId }}</div>
              <div>command: {{ ev.command }}</div>
              <div v-if="ev.rawRefId">raw: {{ ev.rawRefId }}</div>
            </div>
            <div
              v-if="ev.remoteName || ev.remoteIf || ev.remoteMac || ev.remoteIp"
              class="flex flex-wrap gap-x-3 gap-y-0.5 border-t border-border/50 pt-1.5 font-mono text-[11px] text-text-secondary"
            >
              <span v-if="ev.remoteName">远端设备: {{ ev.remoteName }}</span>
              <span v-if="ev.remoteIf">接口: {{ ev.remoteIf }}</span>
              <span v-if="ev.remoteMac">MAC: {{ ev.remoteMac }}</span>
              <span v-if="ev.remoteIp">IP: {{ ev.remoteIp }}</span>
            </div>
          </div>
        </div>
        <EmptyState v-else title="暂无证据数据" />
      </div>
    </div>

    <template #footer>
      <Button variant="outline" @click="closeModal">关闭</Button>
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Link2 } from '@lucide/vue'
import { Badge, Button, Dialog, EmptyState } from '@/shared/components/ui'
import type { TopologyEdgeDetailView } from '../../services/api'

const props = defineProps<{
  show: boolean
  edgeDetail: TopologyEdgeDetailView | null
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  'device-click': [deviceId: string]
}>()

const dialogOpen = computed({
  get: () => props.show,
  set: (value: boolean) => emit('update:show', value),
})

const statusColorClass = computed(() => {
  const map: Record<string, string> = {
    confirmed: 'text-success',
    semi_confirmed: 'text-warning',
    inferred: 'text-warning',
    conflict: 'text-error',
  }
  return props.edgeDetail ? map[props.edgeDetail.status] || 'text-muted-foreground' : 'text-muted-foreground'
})

const statusBadgeVariant = computed<'success' | 'warning' | 'destructive' | 'secondary'>(() => {
  const map: Record<string, 'success' | 'warning' | 'destructive'> = {
    confirmed: 'success',
    semi_confirmed: 'warning',
    inferred: 'warning',
    conflict: 'destructive',
  }
  return props.edgeDetail ? map[props.edgeDetail.status] || 'secondary' : 'secondary'
})

function getEvidenceBadgeVariant(type: string): 'success' | 'info' | 'warning' | 'secondary' {
  const map: Record<string, 'success' | 'info' | 'warning' | 'secondary'> = {
    LLDP: 'success',
    CDP: 'success',
    FDB: 'info',
    ARP: 'warning',
    CONFIG: 'secondary',
  }
  return map[type.toUpperCase()] || 'secondary'
}

function closeModal() {
  emit('update:show', false)
}

function handleDeviceClick(deviceId: string) {
  emit('device-click', deviceId)
}
</script>
