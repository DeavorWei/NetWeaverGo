<script setup lang="ts">
import type { Component } from 'vue'
import { Inbox } from '@lucide/vue'
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  icon?: Component
  title?: string
  description?: string
  class?: string
}>(), { title: '暂无数据', icon: undefined, description: '', class: '' })
</script>

<template>
  <div :class="cn('flex flex-col items-center justify-center gap-2 px-4 py-10 text-center', props.class)">
    <component :is="icon ?? Inbox" class="mb-1 size-8 text-muted-foreground" aria-hidden="true" />
    <h3 class="text-sm font-medium text-foreground">{{ title }}</h3>
    <p v-if="description" class="max-w-sm text-xs text-muted-foreground">{{ description }}</p>
    <div v-if="$slots.action" class="mt-2"><slot name="action" /></div>
  </div>
</template>
