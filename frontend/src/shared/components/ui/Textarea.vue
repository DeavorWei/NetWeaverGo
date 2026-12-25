<script setup lang="ts">
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  rows?: number
  placeholder?: string
  disabled?: boolean
  readonly?: boolean
  class?: string
}>(), { rows: 3, placeholder: '', class: '' })
const model = defineModel<string>({ default: '' })
</script>

<template>
  <textarea
    v-model="model"
    :rows="rows"
    :placeholder="placeholder"
    :disabled="disabled"
    :readonly="readonly"
    :class="cn('flex min-h-20 w-full rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground hover:border-text-muted/40 focus-visible:border-border-focus focus-visible:ring-2 focus-visible:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-50', props.class)"
  />
</template>
