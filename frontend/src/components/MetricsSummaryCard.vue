<template>
  <Card v-if="parsed">
    <template #header>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-sm font-semibold text-text-primary">本次运行指标</span>
        <div class="flex flex-wrap items-center gap-2">
          <Badge variant="secondary" size="sm">计数器 {{ counterEntries.length }} 项</Badge>
          <Badge variant="outline" size="sm">标签 {{ labelEntries.length }} 组</Badge>
        </div>
      </div>
    </template>

    <div class="space-y-3">
      <div>
        <div class="text-xs text-text-muted mb-1.5">计数器</div>
        <div v-if="counterEntries.length === 0" class="text-xs text-text-muted">无</div>
        <div v-else class="grid grid-cols-2 md:grid-cols-3 gap-2">
          <div
            v-for="[key, value] in counterEntries"
            :key="key"
            class="px-3 py-2 rounded-lg border border-border/70 bg-muted/50"
          >
            <div class="truncate text-xs text-muted-foreground" :title="key">{{ metricLabel(key) }}</div>
            <div class="font-mono text-sm font-medium text-foreground tabular-nums">{{ value }}</div>
          </div>
        </div>
      </div>

      <div v-if="labelEntries.length > 0">
        <div class="text-xs text-text-muted mb-1.5">标签分布</div>
        <div class="grid grid-cols-2 md:grid-cols-3 gap-2">
          <div
            v-for="[key, value] in labelEntries"
            :key="key"
            class="px-3 py-2 rounded-lg border border-border/70 bg-muted/50"
          >
            <div class="truncate text-xs text-muted-foreground" :title="key">{{ key }}</div>
            <div class="font-mono text-sm font-medium text-foreground tabular-nums">{{ value }}</div>
          </div>
        </div>
      </div>
    </div>
  </Card>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Badge, Card } from '@/shared/components/ui'
import { parseMetrics, metricLabel } from '@/utils/metrics'

const props = defineProps<{ metricsJson?: string | null }>()

const parsed = computed(() => parseMetrics(props.metricsJson))

function sortedEntries(map: Record<string, number>): [string, number][] {
  return Object.entries(map).sort((left, right) => left[0].localeCompare(right[0]))
}

const counterEntries = computed<[string, number][]>(() => sortedEntries(parsed.value?.counters ?? {}))
const labelEntries = computed<[string, number][]>(() => sortedEntries(parsed.value?.labels ?? {}))
</script>
