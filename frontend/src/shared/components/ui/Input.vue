<script setup lang="ts">
import { ref } from 'vue'
import { X } from '@lucide/vue'
import { cn } from '@/shared/utils/cn'

defineOptions({ inheritAttrs: false })
const props = withDefaults(defineProps<{
  type?: string
  placeholder?: string
  disabled?: boolean
  readonly?: boolean
  clearable?: boolean
  size?: 'sm' | 'default'
  class?: string
}>(), { type: 'text', size: 'default', placeholder: '', class: '' })
const model = defineModel<string | number>({ default: '' })
const input = ref<HTMLInputElement>()

function clear(): void {
  model.value = ''
  input.value?.focus()
}
</script>

<template>
  <div class="relative w-full">
    <input
      v-bind="$attrs"
      ref="input"
      v-model="model"
      :type="type"
      :placeholder="placeholder"
      :disabled="disabled"
      :readonly="readonly"
      :class="cn('flex w-full rounded-md border border-input bg-background px-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50', size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8', clearable && 'pr-8', props.class)"
    />
    <button
      v-if="clearable && !disabled && !readonly && model !== ''"
      type="button"
      aria-label="清空输入"
      class="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      @click="clear"
    >
      <X class="size-3.5" aria-hidden="true" />
    </button>
  </div>
</template>
