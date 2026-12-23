<script setup lang="ts">
import { ref } from 'vue'
import { CircleCheck, CircleAlert, Info, TriangleAlert, Copy, Check, X } from '@lucide/vue'
import { useToast } from '@/shared/composables/useToast'
import { cn } from '@/shared/utils/cn'

const { items, dismiss } = useToast()
const copiedId = ref<number>()
const copyErrorId = ref<number>()
const icons = { success: CircleCheck, error: CircleAlert, warning: TriangleAlert, info: Info }
const colors = { success: 'text-success', error: 'text-destructive', warning: 'text-warning', info: 'text-info' }

async function copyTrace(id: number, traceId: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(traceId)
    copiedId.value = id
    copyErrorId.value = undefined
  } catch {
    copyErrorId.value = id
    copiedId.value = undefined
  }
}
</script>

<template>
  <Teleport to="body">
    <section aria-label="通知" tabindex="-1" class="pointer-events-none fixed right-4 top-4 z-100 flex max-h-[calc(100vh-2rem)] w-88 max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-y-auto">
      <div v-for="item in items" :key="item.id" :role="item.type === 'error' ? 'alert' : 'status'" aria-atomic="true" class="pointer-events-auto flex items-start gap-2 rounded-md border border-border bg-popover p-3 text-sm text-popover-foreground shadow-md">
        <component :is="icons[item.type]" :class="cn('mt-0.5 size-4 shrink-0', colors[item.type])" aria-hidden="true" />
        <div class="min-w-0 flex-1">
          <p class="whitespace-pre-wrap break-words">{{ item.message }}</p>
          <button
            v-if="item.traceId"
            type="button"
            :aria-label="`复制追踪 ID：${item.traceId}`"
            class="mt-1 flex max-w-full items-center gap-1 rounded-md text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            @click="copyTrace(item.id, item.traceId)"
          >
            <span class="truncate font-mono">traceId: {{ item.traceId }}</span>
            <Check v-if="copiedId === item.id" class="size-3 shrink-0 text-success" aria-hidden="true" />
            <Copy v-else class="size-3 shrink-0" aria-hidden="true" />
          </button>
          <span v-if="copiedId === item.id" role="status" class="text-xs text-success">已复制</span>
          <span v-if="copyErrorId === item.id" role="status" class="text-xs text-destructive">复制失败，请手动复制追踪 ID</span>
        </div>
        <button type="button" aria-label="关闭通知" class="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" @click="dismiss(item.id)">
          <X class="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </section>
  </Teleport>
</template>
