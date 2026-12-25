<script setup lang="ts">
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{ padded?: boolean; class?: string }>(), { padded: true, class: '' })
</script>

<template>
  <section :class="cn('rounded-xl border border-border bg-card text-sm text-card-foreground shadow-card', props.class)">
    <header v-if="$slots.header" :class="cn('border-b border-border/80', padded && 'px-4 py-3')"><slot name="header" /></header>
    <div :class="cn(padded && 'p-4')"><slot /></div>
    <footer v-if="$slots.footer" :class="cn('border-t border-border/80', padded && 'px-4 py-3')"><slot name="footer" /></footer>
  </section>
</template>
