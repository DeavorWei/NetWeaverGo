<script setup lang="ts">
import { X } from '@lucide/vue'
import { DialogRoot, DialogPortal, DialogOverlay, DialogContent, DialogTitle, DialogDescription, DialogClose } from 'reka-ui'
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  open: boolean
  title: string
  description?: string
  size?: 'sm' | 'md' | 'lg' | 'xl' | '2xl'
  padded?: boolean
  class?: string
  bodyClass?: string
  overlayClass?: string
}>(), { description: '', size: 'md', padded: true, class: '', bodyClass: '', overlayClass: '' })
defineEmits<{ 'update:open': [open: boolean] }>()
const widths = {
  sm: 'max-w-sm',
  md: 'max-w-[520px]',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
  '2xl': 'max-w-5xl',
}
</script>

<template>
  <DialogRoot :open="open" @update:open="$emit('update:open', $event)">
    <DialogPortal>
      <DialogOverlay :class="cn('fixed inset-0 z-50 bg-black/45 dark:bg-black/65', props.overlayClass)" />
      <DialogContent :class="cn('fixed left-1/2 top-1/2 z-50 flex max-h-[90vh] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-xl outline-none', widths[size], props.class)">
        <header class="flex shrink-0 items-center justify-between gap-3 border-b border-border/80 px-5 py-3">
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <DialogTitle class="truncate text-sm font-semibold text-foreground">{{ title }}</DialogTitle>
              <slot name="title-extra" />
            </div>
            <DialogDescription :class="cn('mt-0.5 text-xs text-muted-foreground', !description && 'sr-only')">{{ description || title }}</DialogDescription>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <slot name="header-extra" />
            <DialogClose aria-label="关闭对话框" class="flex size-7 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">
              <X class="size-4" aria-hidden="true" />
            </DialogClose>
          </div>
        </header>
        <div :class="cn('scrollbar-custom min-h-0 min-w-0 flex-1 overflow-y-auto', padded && 'px-5 py-4', props.bodyClass)"><slot /></div>
        <footer v-if="$slots.footer || $slots['footer-left']" class="flex shrink-0 items-center justify-between gap-3 border-t border-border/80 bg-muted/20 px-5 py-2.5">
          <div v-if="$slots['footer-left']" class="min-w-0 flex-1 text-xs text-muted-foreground"><slot name="footer-left" /></div>
          <div class="ml-auto flex shrink-0 items-center gap-2"><slot name="footer" /></div>
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
