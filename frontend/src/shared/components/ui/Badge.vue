<script setup lang="ts">
import { cva } from 'class-variance-authority'
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  variant?: 'default' | 'secondary' | 'outline' | 'success' | 'warning' | 'destructive' | 'info'
  size?: 'sm' | 'default'
  class?: string
}>(), { variant: 'default', size: 'default', class: '' })
const variants = cva('inline-flex items-center gap-1 rounded-md border text-xs font-medium', {
  variants: {
    variant: {
      default: 'border-primary bg-primary text-primary-foreground',
      secondary: 'border-border bg-secondary text-secondary-foreground',
      outline: 'border-border text-foreground',
      success: 'border-success/20 bg-success-bg text-success',
      warning: 'border-warning/20 bg-warning-bg text-warning',
      destructive: 'border-destructive/20 bg-destructive/10 text-destructive',
      info: 'border-info/20 bg-info-bg text-info',
    },
    size: { sm: 'px-1.5 py-0', default: 'px-2 py-0.5' },
  },
})
</script>

<template>
  <span :class="cn(variants({ variant, size }), props.class)"><slot /></span>
</template>
