<template>
  <Dialog
    v-model:open="dialogOpen"
    title="设备详情"
    size="md"
  >
    <template #title-extra>
      <Badge size="sm" :variant="isInferred ? 'warning' : 'info'">
        {{ isInferred ? '推断节点' : '采集设备' }}
      </Badge>
    </template>

    <div v-if="loading" class="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
      <Loader2 class="size-4 animate-spin text-accent" aria-hidden="true" />
      <span>加载中...</span>
    </div>

    <div v-else-if="deviceDetail || nodeInfo" class="space-y-4">
      <!-- 顶部标识 -->
      <div class="flex items-center gap-3 pb-3 border-b border-border/70">
        <div
          class="flex size-9 shrink-0 items-center justify-center rounded-lg"
          :class="isInferred ? 'bg-warning-bg text-warning' : 'bg-accent-bg text-accent'"
        >
          <Server class="size-4" aria-hidden="true" />
        </div>
        <div class="min-w-0 flex-1">
          <div class="truncate text-sm font-semibold text-foreground">
            {{ deviceDetail?.identity?.hostname || nodeInfo?.label || deviceId }}
          </div>
          <div class="font-mono text-xs text-muted-foreground">
            {{ deviceDetail?.deviceIp || deviceId }}
          </div>
        </div>
        <div v-if="!isInferred && deviceDetail" class="flex shrink-0 items-center gap-3 text-[11px] text-muted-foreground tabular-nums">
          <span>接口 <strong class="font-mono text-foreground">{{ deviceDetail.interfaces?.length || 0 }}</strong></span>
          <span>LLDP <strong class="font-mono text-foreground">{{ deviceDetail.lldpNeighbors?.length || 0 }}</strong></span>
          <span>聚合 <strong class="font-mono text-foreground">{{ deviceDetail.aggregates?.length || 0 }}</strong></span>
        </div>
      </div>

      <!-- 推断节点信息 -->
      <Alert v-if="isInferred" variant="warning" title="推断节点">
        <div class="space-y-1 text-xs">
          <p>此设备通过 FDB/ARP 数据推断，未直接采集设备信息。</p>
          <div v-if="nodeInfo?.macAddress" class="font-mono">MAC: {{ nodeInfo.macAddress }}</div>
          <div v-if="nodeInfo && (nodeInfo.macAddresses?.length ?? 0) > 1" class="font-mono break-all">
            多MAC: {{ nodeInfo.macAddresses?.join(', ') }}
          </div>
          <div v-if="nodeInfo?.vendor">厂商推断: {{ nodeInfo.vendor }}</div>
        </div>
      </Alert>

      <!-- 基本信息 -->
      <dl v-if="!isInferred && deviceDetail?.identity" class="divide-y divide-border/60 text-xs">
        <div class="flex items-center justify-between gap-4 py-2">
          <dt class="text-muted-foreground">厂商</dt>
          <dd class="capitalize text-foreground">{{ deviceDetail.identity.vendor || '-' }}</dd>
        </div>
        <div class="flex items-center justify-between gap-4 py-2">
          <dt class="text-muted-foreground">型号</dt>
          <dd class="text-foreground">{{ deviceDetail.identity.model || '-' }}</dd>
        </div>
        <div class="flex items-center justify-between gap-4 py-2">
          <dt class="text-muted-foreground">归一化系列</dt>
          <dd class="font-medium text-accent">{{ deviceDetail.identity.modelSeries || deviceDetail.identity.deviceRef?.series || '-' }}</dd>
        </div>
        <div class="flex items-center justify-between gap-4 py-2">
          <dt class="text-muted-foreground">软件版本</dt>
          <dd class="text-foreground">{{ deviceDetail.identity.version || '-' }}</dd>
        </div>
        <div class="flex items-center justify-between gap-4 py-2">
          <dt class="text-muted-foreground">补丁版本</dt>
          <dd class="font-mono text-foreground">{{ deviceDetail.identity.patchVersion || deviceDetail.identity.deviceRef?.patch || '-' }}</dd>
        </div>
        <div class="flex items-center justify-between gap-4 py-2">
          <dt class="text-muted-foreground">主机名</dt>
          <dd class="text-foreground">{{ deviceDetail.identity.hostname || '-' }}</dd>
        </div>
        <div class="flex items-center justify-between gap-4 py-2">
          <dt class="text-muted-foreground">管理 IP</dt>
          <dd class="font-mono text-foreground">{{ deviceDetail.identity.mgmtIp || '-' }}</dd>
        </div>
      </dl>

      <!-- 画像匹配与证据 -->
      <div
        v-if="!isInferred && (deviceDetail?.identity?.identityEvidence || deviceDetail?.identity?.profileMatchPath)"
        class="space-y-2 border-t border-border/70 pt-3 text-xs"
      >
        <div class="font-semibold text-text-secondary">画像匹配与证据</div>
        <div v-if="deviceDetail?.identity?.profileMatchPath" class="flex flex-wrap items-center gap-2">
          <span class="text-muted-foreground">匹配路径</span>
          <span class="rounded bg-accent-bg px-1.5 py-0.5 font-mono text-[11px] text-accent">
            {{ deviceDetail.identity.profileMatchPath }}
          </span>
        </div>
        <div v-if="deviceDetail?.identity?.identityEvidence || deviceDetail?.identity?.deviceRef?.evidence?.length" class="space-y-1">
          <span class="text-muted-foreground">形态识别证据</span>
          <div class="break-all rounded-lg border border-border/70 bg-muted/30 p-2 font-mono text-[11px] text-text-secondary">
            {{ deviceDetail.identity.identityEvidence || deviceDetail.identity.deviceRef?.evidence?.join('; ') }}
          </div>
        </div>
      </div>

      <!-- 拓扑属性 -->
      <div
        v-if="nodeInfo?.role || nodeInfo?.site"
        class="flex flex-wrap items-center gap-3 border-t border-border/70 pt-3 text-xs"
      >
        <span class="font-semibold text-text-secondary">拓扑属性</span>
        <span v-if="nodeInfo?.role" class="flex items-center gap-1.5 text-muted-foreground">
          角色 <Badge size="sm" variant="info">{{ nodeInfo.role }}</Badge>
        </span>
        <span v-if="nodeInfo?.site" class="flex items-center gap-1.5 text-muted-foreground">
          站点 <Badge size="sm" variant="secondary">{{ nodeInfo.site }}</Badge>
        </span>
      </div>
    </div>

    <EmptyState v-else title="无设备信息" />

    <template #footer>
      <Button variant="outline" @click="closeModal">关闭</Button>
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Loader2, Server } from '@lucide/vue'
import { Alert, Badge, Button, Dialog, EmptyState } from '@/shared/components/ui'
import type { ParsedResult } from '../../services/api'
import type { GraphNode } from './TopologyGraph.vue'

const props = defineProps<{
  show: boolean
  loading: boolean
  deviceDetail: ParsedResult | null
  nodeInfo: GraphNode | undefined
  deviceId: string
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
}>()

const dialogOpen = computed({
  get: () => props.show,
  set: (value: boolean) => emit('update:show', value),
})

const isInferred = computed(() => {
  return props.nodeInfo?.nodeType === 'inferred' || props.nodeInfo?.nodeType === 'unknown'
})

function closeModal() {
  emit('update:show', false)
}
</script>
