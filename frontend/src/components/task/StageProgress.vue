<template>
  <div v-if="stages.length > 0" class="flex items-center gap-1.5 overflow-x-auto scrollbar-custom">
    <template v-for="(stage, idx) in stages" :key="stage.id">
      <div
        class="inline-flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1 text-xs transition-colors"
        :class="getStagePillClass(stage.status)"
      >
        <span
          class="flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold"
          :class="getStageNumberClass(stage.status)"
        >
          {{ stage.order }}
        </span>
        <span class="whitespace-nowrap font-medium text-text-primary">
          {{ StageKindNames[stage.kind] || stage.name }}
        </span>
        <span class="whitespace-nowrap text-[11px]" :class="getStatusTextClass(stage.status)">
          {{ StatusNames[stage.status] || stage.status }}
        </span>
        <span
          v-if="stage.totalUnits > 0"
          class="font-mono text-[11px] text-text-muted tabular-nums"
        >
          {{ stage.completedUnits }}/{{ stage.totalUnits }}
        </span>
        <span
          v-else-if="stage.progress > 0"
          class="font-mono text-[11px] text-text-muted tabular-nums"
        >
          {{ stage.progress }}%
        </span>
      </div>
      <ChevronRight
        v-if="idx < stages.length - 1"
        class="size-3.5 shrink-0 text-text-muted/60"
        aria-hidden="true"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { ChevronRight } from '@lucide/vue'
import type { StageSnapshot, UnitSnapshot } from '../../types/taskexec'
import { StageKindNames, StatusNames } from '../../types/taskexec'

defineProps<{
  stages: StageSnapshot[]
  units?: UnitSnapshot[]
}>()

const getStagePillClass = (status: string): string => {
  switch (status) {
    case 'running':
      return 'border-accent/40 bg-accent/10'
    case 'completed':
      return 'border-success/30 bg-success/5'
    case 'partial':
      return 'border-warning/40 bg-warning/10'
    case 'failed':
      return 'border-error/40 bg-error/10'
    default:
      return 'border-border bg-bg-panel/60'
  }
}

const getStageNumberClass = (status: string): string => {
  switch (status) {
    case 'completed':
      return 'bg-success text-white'
    case 'running':
      return 'bg-accent text-white'
    case 'partial':
      return 'bg-warning text-white'
    case 'failed':
      return 'bg-error text-white'
    default:
      return 'bg-muted text-text-muted'
  }
}

const getStatusTextClass = (status: string): string => {
  switch (status) {
    case 'running':
      return 'text-accent'
    case 'completed':
      return 'text-success'
    case 'partial':
      return 'text-warning'
    case 'failed':
      return 'text-error'
    default:
      return 'text-text-muted'
  }
}
</script>
