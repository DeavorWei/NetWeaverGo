<script setup lang="ts">
import Dialog from './Dialog.vue'
import Button from './Button.vue'
const props = withDefaults(defineProps<{
  open: boolean
  title?: string
  message?: string
  confirmText?: string
  cancelText?: string
  variant?: 'default' | 'destructive'
  loading?: boolean
}>(), { title: '确认操作', message: '', confirmText: '确认', cancelText: '取消', variant: 'default', loading: false })
const emit = defineEmits<{ 'update:open': [open: boolean]; confirm: []; cancel: [] }>()
function close(open: boolean): void {
  if (props.loading) return
  emit('update:open', open)
  if (!open) emit('cancel')
}
</script>

<template>
  <Dialog :open="open" :title="title" :description="message" size="sm" @update:open="close">
    <slot />
    <template #footer>
      <Button variant="outline" :disabled="loading" @click="close(false)">{{ cancelText }}</Button>
      <Button :variant="variant" :loading="loading" @click="emit('confirm')">{{ confirmText }}</Button>
    </template>
  </Dialog>
</template>
