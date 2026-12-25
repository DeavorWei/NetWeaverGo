<script setup lang="ts">
import { computed, ref, useSlots } from 'vue'
import { Eye, EyeOff, X } from '@lucide/vue'
import { cn } from '@/shared/utils/cn'

defineOptions({ inheritAttrs: false })
const props = withDefaults(defineProps<{
  type?: string
  placeholder?: string
  disabled?: boolean
  readonly?: boolean
  clearable?: boolean
  showPassword?: boolean
  size?: 'sm' | 'default'
  class?: string
}>(), { type: 'text', size: 'default', placeholder: '', class: '' })
const emit = defineEmits<{ clear: [] }>()
const model = defineModel<string | number>({ default: '' })
const slots = useSlots()
const input = ref<HTMLInputElement>()
const passwordVisible = ref(false)

const isPasswordToggleable = computed(() => props.type === 'password' && props.showPassword)
const inputType = computed(() =>
  isPasswordToggleable.value
    ? (passwordVisible.value ? 'text' : 'password')
    : props.type,
)

function clear(): void {
  model.value = ''
  emit('clear')
  input.value?.focus()
}
</script>

<template>
  <div class="relative w-full">
    <span
      v-if="slots.prefix"
      class="pointer-events-none absolute left-2.5 top-1/2 flex -translate-y-1/2 items-center text-muted-foreground"
    >
      <slot name="prefix" />
    </span>
    <input
      v-bind="$attrs"
      ref="input"
      v-model="model"
      :type="inputType"
      :placeholder="placeholder"
      :disabled="disabled"
      :readonly="readonly"
      :class="cn(
        'flex w-full rounded-lg border border-input bg-card px-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground hover:border-text-muted/40 focus-visible:border-border-focus focus-visible:ring-2 focus-visible:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-50',
        size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8',
        slots.prefix && 'pl-8',
        clearable && isPasswordToggleable ? 'pr-14' : (clearable || isPasswordToggleable) && 'pr-8',
        props.class,
      )"
    />
    <button
      v-if="clearable && !disabled && !readonly && model !== ''"
      type="button"
      aria-label="清空输入"
      :class="cn(
        'absolute top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
        isPasswordToggleable ? 'right-7' : 'right-1',
      )"
      @click="clear"
    >
      <X class="size-3.5" aria-hidden="true" />
    </button>
    <button
      v-if="isPasswordToggleable"
      type="button"
      :aria-label="passwordVisible ? '隐藏密码' : '显示密码'"
      class="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      @click="passwordVisible = !passwordVisible"
    >
      <EyeOff v-if="passwordVisible" class="size-3.5" aria-hidden="true" />
      <Eye v-else class="size-3.5" aria-hidden="true" />
    </button>
  </div>
</template>
