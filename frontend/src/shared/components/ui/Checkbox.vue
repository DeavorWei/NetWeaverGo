<script setup lang="ts">
import { useId } from 'vue'
import { CheckboxRoot, CheckboxIndicator } from 'reka-ui'
import { Check, Minus } from '@lucide/vue'
import { cn } from '@/shared/utils/cn'

defineOptions({ inheritAttrs: false })
const props = defineProps<{ disabled?: boolean; label?: string; id?: string; class?: string }>()
const model = defineModel<boolean | 'indeterminate'>({ default: false })
const generatedId = useId()
</script>

<template>
  <div class="inline-flex items-center gap-2">
    <CheckboxRoot
      v-bind="$attrs"
      :id="id ?? generatedId"
      v-model="model"
      :disabled="disabled"
      :class="cn('flex size-4 shrink-0 items-center justify-center rounded border border-input bg-background text-primary-foreground outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary disabled:cursor-not-allowed disabled:opacity-50', props.class)"
    >
      <CheckboxIndicator class="flex items-center justify-center">
        <Minus v-if="model === 'indeterminate'" class="size-3.5" aria-hidden="true" />
        <Check v-else class="size-3.5" aria-hidden="true" />
      </CheckboxIndicator>
    </CheckboxRoot>
    <label v-if="label || $slots.default" :for="id ?? generatedId" :class="cn('text-sm text-foreground', disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer')"><slot>{{ label }}</slot></label>
  </div>
</template>
