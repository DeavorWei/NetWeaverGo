<script setup lang="ts">
import { ref } from 'vue'
import { CircleCheck, CircleAlert, Info, TriangleAlert, X } from '@lucide/vue'
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  variant?: 'info' | 'success' | 'warning' | 'destructive'
  title?: string
  closable?: boolean
  class?: string
}>(), { variant: 'info', title: '', class: '' })
const emit = defineEmits<{ close: [] }>()
const visible = ref(true)
const styles = {
  info: 'border-info/20 bg-info-bg text-info',
  success: 'border-success/20 bg-success-bg text-success',
  warning: 'border-warning/20 bg-warning-bg text-warning',
  destructive: 'border-destructive/20 bg-destructive/10 text-destructive',
}
const icons = { info: Info, success: CircleCheck, warning: TriangleAlert, destructive: CircleAlert }

function close(): void {
  visible.value = false
  emit('close')
}
</script>

<template>
  <div v-if="visible" :role="variant === 'destructive' || variant === 'warning' ? 'alert' : 'status'" :class="cn('flex items-start gap-2 rounded-md border p-3 text-sm', styles[variant], props.class)">
    <component :is="icons[variant]" class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
    <div class="min-w-0 flex-1">
      <h5 v-if="title" class="mb-1 font-medium">{{ title }}</h5>
      <div class="break-words text-sm"><slot /></div>
    </div>
    <button v-if="closable" type="button" aria-label="关闭提示" class="flex size-5 shrink-0 items-center justify-center rounded-md outline-none hover:bg-background/50 focus-visible:ring-2 focus-visible:ring-ring" @click="close">
      <X class="size-3.5" aria-hidden="true" />
    </button>
  </div>
</template>
