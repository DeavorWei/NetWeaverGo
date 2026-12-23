<script setup lang="ts">
import { X } from '@lucide/vue'
import { DialogRoot, DialogPortal, DialogOverlay, DialogContent, DialogTitle, DialogDescription, DialogClose } from 'reka-ui'
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  open: boolean
  title: string
  description?: string
  size?: 'sm' | 'md' | 'lg' | 'xl'
  class?: string
}>(), { description: '', size: 'md', class: '' })
defineEmits<{ 'update:open': [open: boolean] }>()
const widths = { sm: 'max-w-sm', md: 'max-w-md', lg: 'max-w-2xl', xl: 'max-w-4xl' }
</script>

<template>
  <DialogRoot :open="open" @update:open="$emit('update:open', $event)">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 bg-background/80 backdrop-blur-sm" />
      <DialogContent :aria-describedby="description ? undefined : undefined" :class="cn('fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto rounded-lg border border-border bg-background p-5 text-foreground shadow-lg', widths[size], props.class)">
        <header class="pr-6">
          <DialogTitle class="text-base font-semibold">{{ title }}</DialogTitle>
          <DialogDescription :class="cn('mt-1 text-sm text-muted-foreground', !description && 'sr-only')">{{ description || title }}</DialogDescription>
        </header>
        <DialogClose aria-label="关闭对话框" class="absolute right-3 top-3 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"><X class="size-4" aria-hidden="true" /></DialogClose>
        <div class="min-h-0 min-w-0"><slot /></div>
        <footer v-if="$slots.footer" class="flex justify-end gap-2"><slot name="footer" /></footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
