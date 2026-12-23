<script setup lang="ts">
import { TabsRoot, TabsList, TabsTrigger, TabsContent } from 'reka-ui'
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  modelValue?: string
  tabs: { value: string; label: string; badge?: string | number; disabled?: boolean }[]
  class?: string
}>(), { modelValue: undefined, class: '' })
defineEmits<{ 'update:modelValue': [value: string] }>()
</script>

<template>
  <TabsRoot :model-value="modelValue" :default-value="tabs.find(tab => !tab.disabled)?.value" :class="cn('min-w-0', props.class)" @update:model-value="$emit('update:modelValue', String($event))">
    <TabsList aria-label="选项卡" class="inline-flex h-8 items-center gap-1 rounded-md bg-muted p-1 text-muted-foreground">
      <TabsTrigger v-for="tab in tabs" :key="tab.value" :value="tab.value" :disabled="tab.disabled ?? false" class="inline-flex items-center gap-1.5 rounded-sm px-2 py-1 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm">
        {{ tab.label }}<span v-if="tab.badge !== undefined" class="rounded bg-secondary px-1 text-secondary-foreground">{{ tab.badge }}</span>
      </TabsTrigger>
    </TabsList>
    <TabsContent v-for="tab in tabs" :key="tab.value" :value="tab.value" class="mt-3 outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <slot :name="tab.value" :tab="tab"><slot :tab="tab" /></slot>
    </TabsContent>
  </TabsRoot>
</template>
