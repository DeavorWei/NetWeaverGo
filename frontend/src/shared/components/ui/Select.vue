<script setup lang="ts">
import { computed } from 'vue'
import { Check, ChevronDown } from '@lucide/vue'
import { SelectRoot, SelectTrigger, SelectValue, SelectPortal, SelectContent, SelectViewport, SelectItem, SelectItemText, SelectItemIndicator } from 'reka-ui'
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  modelValue?: string | number
  options: { label: string; value: string | number; disabled?: boolean }[]
  placeholder?: string
  disabled?: boolean
  size?: 'sm' | 'default'
  class?: string
}>(), { modelValue: undefined, placeholder: '请选择', disabled: false, size: 'default', class: '' })
const emit = defineEmits<{ 'update:modelValue': [value: string | number] }>()
// Encode every value, preserving number/string identity and avoiding Reka's empty value.
const encode = (value: string | number): string => JSON.stringify([typeof value, value])
const value = computed(() => props.modelValue === undefined ? undefined : encode(props.modelValue))
function update(value: unknown): void {
  const option = props.options.find((option) => encode(option.value) === value)
  if (option) emit('update:modelValue', option.value)
}
</script>

<template>
  <SelectRoot :model-value="value" :disabled="disabled" @update:model-value="update">
    <SelectTrigger :class="cn('flex w-full items-center justify-between gap-2 rounded-lg border border-input bg-card px-3 text-foreground outline-none transition-colors hover:border-text-muted/40 focus-visible:border-border-focus focus-visible:ring-2 focus-visible:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-50', size === 'sm' ? 'h-7 text-xs' : 'h-8 text-[13px]', props.class)">
      <SelectValue :placeholder="placeholder" /><ChevronDown class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    </SelectTrigger>
    <SelectPortal>
      <SelectContent position="popper" :side-offset="4" class="z-[70] max-h-72 min-w-(--reka-select-trigger-width) overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md">
        <SelectViewport>
          <SelectItem v-for="option in options" :key="encode(option.value)" :value="encode(option.value)" :disabled="option.disabled ?? false" class="relative flex cursor-default items-center rounded-md py-1.5 pl-7 pr-2 text-[13px] outline-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-bg-hover">
            <SelectItemIndicator class="absolute left-2"><Check class="size-3.5 text-primary" aria-hidden="true" /></SelectItemIndicator>
            <SelectItemText>{{ option.label }}</SelectItemText>
          </SelectItem>
        </SelectViewport>
      </SelectContent>
    </SelectPortal>
  </SelectRoot>
</template>
