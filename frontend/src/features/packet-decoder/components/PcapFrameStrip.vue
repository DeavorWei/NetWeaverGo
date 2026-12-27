<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useVirtualizer } from '@tanstack/vue-virtual';
import { ChevronDown, ChevronRight, FileText, TriangleAlert, X } from '@lucide/vue';
import { Badge, Button, EmptyState } from '@/shared/components/ui';
import type { VirtualItem } from '@tanstack/vue-virtual';
import type { PcapFrame, PcapImportResult } from '@/shared/api/packetDecoder';

const props = defineProps<{ result: PcapImportResult; activeIndex: number | null }>();

const emit = defineEmits<{
  'select-frame': [frame: PcapFrame];
  'close': [];
}>();

const expanded = ref(true);
const listContainer = ref<HTMLElement>();

const frames = computed(() => props.result.frames);

const rowVirtualizer = useVirtualizer(computed(() => ({
  count: frames.value.length,
  getScrollElement: () => listContainer.value ?? null,
  estimateSize: () => 26,
  overscan: 12,
})));

const virtualRows = computed(() => rowVirtualizer.value.getVirtualItems());
const totalSize = computed(() => rowVirtualizer.value.getTotalSize());

interface FrameRow { row: VirtualItem; frame: PcapFrame }

const frameRows = computed<FrameRow[]>(() =>
  virtualRows.value
    .map((row) => ({ row, frame: frames.value[row.index] }))
    .filter((entry): entry is FrameRow => entry.frame !== undefined),
);

watch(() => props.result, () => {
  expanded.value = true;
});

function isActive(frame: PcapFrame): boolean {
  return props.activeIndex === frame.index;
}
</script>

<template>
  <section class="flex shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
    <header class="flex shrink-0 items-center gap-2 px-3 py-2">
      <button
        type="button"
        class="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left text-[13px] text-foreground outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-ring/40"
        @click="expanded = !expanded"
      >
        <ChevronRight v-if="!expanded" class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <ChevronDown v-else class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <FileText class="size-4 shrink-0 text-accent" aria-hidden="true" />
        <span class="truncate font-medium">{{ props.result.fileName }}</span>
        <Badge variant="secondary" size="sm">{{ props.result.format }}</Badge>
        <span class="shrink-0 text-xs text-muted-foreground">{{ props.result.totalFrames }} 帧 · {{ props.result.linkTypeName }}</span>
        <Badge v-if="props.result.truncated" variant="warning" size="sm">
          <TriangleAlert aria-hidden="true" />已截断
        </Badge>
      </button>
      <Button variant="ghost" size="icon" title="关闭抓包" aria-label="关闭抓包" @click="emit('close')">
        <X aria-hidden="true" />
      </Button>
    </header>
    <div v-if="expanded" class="border-t border-border/80">
      <div class="grid grid-cols-[3.5rem_4.5rem_7.5rem_1fr] gap-2 border-b border-border/80 bg-muted/60 px-3 py-1.5 text-[11px] font-medium text-text-secondary">
        <span>#</span>
        <span>长度</span>
        <span>链路类型</span>
        <span>Hex 预览</span>
      </div>
      <div ref="listContainer" class="scrollbar-custom h-44 overflow-y-auto">
        <div v-if="frames.length === 0" class="h-full">
          <EmptyState title="无帧数据" description="该抓包文件没有可解码的帧" class="h-full" />
        </div>
        <div v-else :style="{ height: totalSize + 'px', position: 'relative' }">
          <div
            v-for="entry in frameRows"
            :key="String(entry.row.key)"
            :style="{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              height: entry.row.size + 'px',
              transform: 'translateY(' + entry.row.start + 'px)',
            }"
          >
            <button
              type="button"
              class="grid h-full w-full grid-cols-[3.5rem_4.5rem_7.5rem_1fr] cursor-pointer items-center gap-2 px-3 text-left font-mono text-xs outline-none hover:bg-bg-hover focus-visible:bg-bg-hover"
              :class="isActive(entry.frame) ? 'bg-accent-bg text-accent' : 'text-text-secondary'"
              :aria-current="isActive(entry.frame) ? 'true' : undefined"
              @click="emit('select-frame', entry.frame)"
            >
              <span class="tabular-nums">{{ entry.frame.index }}</span>
              <span class="tabular-nums">{{ entry.frame.capturedLen }}</span>
              <span class="truncate">{{ entry.frame.linkTypeName }}</span>
              <span class="truncate text-muted-foreground">{{ entry.frame.hex.slice(0, 80) }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
