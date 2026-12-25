<script setup lang="ts">
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  title: string
  description?: string
  compact?: boolean
  class?: string
}>(), { description: '', compact: false, class: '' })
</script>

<template>
  <header
    :class="cn(
      'flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/80',
      compact ? 'pb-3' : 'pb-4',
      props.class,
    )"
  >
    <div class="min-w-0 flex-1">
      <div class="flex flex-wrap items-center gap-2">
        <h1 class="truncate text-lg font-semibold tracking-tight text-foreground">{{ title }}</h1>
        <slot name="badge" />
      </div>
      <p v-if="description" class="mt-0.5 text-xs text-muted-foreground">{{ description }}</p>
    </div>
    <div v-if="$slots.actions" class="flex shrink-0 flex-wrap items-center gap-2">
      <slot name="actions" />
    </div>
  </header>
</template>
