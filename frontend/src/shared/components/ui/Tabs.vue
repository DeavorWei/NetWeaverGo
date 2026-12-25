<script setup lang="ts">
import { TabsRoot, TabsList, TabsTrigger, TabsContent } from 'reka-ui'
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  modelValue?: string
  tabs: { value: string; label: string; badge?: string | number; disabled?: boolean }[]
  variant?: 'segmented' | 'underline'
  class?: string
}>(), { modelValue: undefined, variant: 'segmented', class: '' })
defineEmits<{ 'update:modelValue': [value: string] }>()
</script>

<template>
  <TabsRoot :model-value="modelValue" :default-value="tabs.find(tab => !tab.disabled)?.value" :class="cn('min-w-0', props.class)" @update:model-value="$emit('update:modelValue', String($event))">
    <TabsList
      aria-label="选项卡"
      :class="cn(
        variant === 'underline'
          ? 'flex w-full items-center gap-5 border-b border-border bg-transparent p-0 text-muted-foreground'
          : 'inline-flex h-8 items-center gap-0.5 rounded-lg border border-border/60 bg-muted p-0.5 text-muted-foreground',
      )"
    >
      <TabsTrigger
        v-for="tab in tabs"
        :key="tab.value"
        :value="tab.value"
        :disabled="tab.disabled ?? false"
        :class="cn(
          'inline-flex items-center gap-1.5 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50',
          variant === 'underline'
            ? '-mb-px border-b-2 border-transparent px-0.5 pb-2.5 pt-1 text-text-secondary hover:text-foreground data-[state=active]:border-accent data-[state=active]:text-foreground'
            : 'h-full rounded-md px-2.5 text-xs data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-xs hover:text-foreground',
        )"
      >
        {{ tab.label }}<span v-if="tab.badge !== undefined" class="rounded-md bg-bg-hover px-1.5 py-0.5 font-mono text-[11px] leading-none text-text-secondary tabular-nums">{{ tab.badge }}</span>
      </TabsTrigger>
    </TabsList>
    <TabsContent v-for="tab in tabs" :key="tab.value" :value="tab.value" class="mt-3 outline-none empty:mt-0 focus-visible:ring-2 focus-visible:ring-ring/40">
      <slot :name="tab.value" :tab="tab"><slot :tab="tab" /></slot>
    </TabsContent>
  </TabsRoot>
</template>
