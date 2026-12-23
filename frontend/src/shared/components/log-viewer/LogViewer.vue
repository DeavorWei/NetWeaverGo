<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useVirtualizer } from '@tanstack/vue-virtual'
import { Search, Trash2 } from '@lucide/vue'
import { cn } from '@/shared/utils/cn'
import Button from '../ui/Button.vue'

interface LogEntry { id?: string | number; timestamp?: string | number; level?: string; source?: string; message: string }
const props = withDefaults(defineProps<{
  entries: LogEntry[]
  autoScroll?: boolean
  class?: string
}>(), { autoScroll: true, class: '' })
defineEmits<{ clear: [] }>()
const search = ref('')
const viewport = ref<HTMLDivElement | null>(null)
const filtered = computed(() => {
  const query = search.value.trim().toLowerCase()
  return props.entries.filter(entry => !query || [entry.message, entry.level, entry.source, entry.timestamp].join(' ').toLowerCase().includes(query))
})
const virtualizer = useVirtualizer(computed(() => ({
  count: filtered.value.length,
  getScrollElement: () => viewport.value,
  estimateSize: () => 24,
  overscan: 12,
  getItemKey: (index: number) => filtered.value[index]?.id ?? index,
})))
function levelClass(level = ''): string {
  switch (level.toLowerCase()) {
    case 'error': case 'fatal': return 'text-destructive'
    case 'warn': case 'warning': return 'text-warning'
    case 'info': return 'text-info'
    case 'success': return 'text-success'
    default: return 'text-muted-foreground'
  }
}
watch(() => [filtered.value.length, props.autoScroll], async () => {
  await nextTick()
  if (props.autoScroll && filtered.value.length) virtualizer.value.scrollToIndex(filtered.value.length - 1, { align: 'end' })
}, { immediate: true, flush: 'post' })
</script>

<template>
  <section :class="cn('flex min-h-0 flex-col rounded-md border border-border bg-background text-foreground', props.class)">
    <div class="flex items-center gap-2 border-b border-border p-2">
      <label class="relative min-w-0 flex-1">
        <Search class="absolute left-2 top-2 size-3.5 text-muted-foreground" aria-hidden="true" />
        <input v-model="search" type="search" aria-label="搜索日志" placeholder="搜索日志…" class="h-7 w-full rounded-md border border-input bg-background pl-7 pr-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      </label>
      <span class="text-xs text-muted-foreground">{{ filtered.length }} 条</span>
      <slot name="clear" :clear="() => $emit('clear')"><Button variant="ghost" size="sm" aria-label="清空日志" @click="$emit('clear')"><Trash2 class="size-3.5" aria-hidden="true" /></Button></slot>
    </div>
    <div ref="viewport" role="log" aria-label="日志" aria-live="off" tabindex="0" class="relative h-80 min-h-0 flex-1 overflow-auto font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <div v-if="!filtered.length" class="p-6 text-center text-muted-foreground">暂无日志</div>
      <div v-else :style="{ height: `${virtualizer.getTotalSize()}px` }" class="relative min-w-full">
        <div v-for="item in virtualizer.getVirtualItems()" :key="String(item.key)" :ref="element => virtualizer.measureElement(element as Element | null)" :data-index="item.index" :style="{ transform: `translateY(${item.start}px)` }" class="absolute left-0 top-0 flex min-h-6 w-full gap-2 px-2 py-1 leading-4">
          <template v-if="filtered[item.index]">
            <span v-if="filtered[item.index]?.timestamp !== undefined" class="shrink-0 text-muted-foreground">{{ filtered[item.index]?.timestamp }}</span>
            <span v-if="filtered[item.index]?.level" :class="cn('shrink-0 uppercase', levelClass(filtered[item.index]?.level))">{{ filtered[item.index]?.level }}</span>
            <span v-if="filtered[item.index]?.source" class="shrink-0 text-muted-foreground">[{{ filtered[item.index]?.source }}]</span>
            <span class="min-w-0 whitespace-pre-wrap break-words">{{ filtered[item.index]?.message }}</span>
          </template>
        </div>
      </div>
    </div>
  </section>
</template>
