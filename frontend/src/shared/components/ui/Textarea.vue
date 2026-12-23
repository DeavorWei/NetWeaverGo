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
    :class="cn('flex min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50', props.class)"
  />
</template>
