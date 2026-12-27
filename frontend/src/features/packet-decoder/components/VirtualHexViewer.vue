<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useVirtualizer } from '@tanstack/vue-virtual';
import { X } from '@lucide/vue';
import { Button } from '@/shared/components/ui';
import type { FieldRange } from '@/features/packet-decoder/engine';

const props = withDefaults(defineProps<{
  rawHex: string;
  highlightRange?: FieldRange | null;
  selectedRange?: FieldRange | null;
}>(), {
  highlightRange: null,
  selectedRange: null,
});

const emit = defineEmits<{
  'byte-hover': [offset: number | null];
  'byte-click': [offset: number];
  'close': [];
}>();

const ROW_BYTES = 16;
const scrollContainer = ref<HTMLElement>();

const byteCount = computed(() => Math.floor(props.rawHex.length / 2));

const rowVirtualizer = useVirtualizer(computed(() => ({
  count: Math.ceil(byteCount.value / ROW_BYTES),
  getScrollElement: () => scrollContainer.value ?? null,
  estimateSize: () => 26,
  overscan: 10,
})));

const virtualRows = computed(() => rowVirtualizer.value.getVirtualItems());
const totalSize = computed(() => rowVirtualizer.value.getTotalSize());

watch(
  () => props.selectedRange,
  (range) => {
    if (!range || range.length === 0) return;
    const row = Math.floor(range.offset / ROW_BYTES);
    void rowVirtualizer.value.scrollToIndex(row, { align: 'center' });
  },
);

// A new packet (rawHex change) starts at offset 0 instead of keeping the
// previous packet's scroll position; selection is reset by the parent.
watch(
  () => props.rawHex,
  () => {
    const container = scrollContainer.value;
    if (container !== undefined) container.scrollTop = 0;
    void rowVirtualizer.value.scrollToIndex(0, { align: 'start' });
  },
);

interface RowModel {
  row: number;
  offset: number;
  hexCells: { idx: number; hex: string; cls: string }[];
  ascii: string;
}

function byteHex(offset: number): string {
  return props.rawHex.slice(offset * 2, offset * 2 + 2).toUpperCase();
}

function byteClass(offset: number): string {
  const inSelected = rangeContains(props.selectedRange, offset);
  const inHover = rangeContains(props.highlightRange, offset);
  if (inSelected && inHover) return 'bg-accent text-primary-foreground font-semibold';
  if (inSelected) return 'bg-accent-bg text-accent font-semibold';
  if (inHover) return 'bg-warning-bg text-foreground';
  return 'text-foreground';
}

function rangeContains(range: FieldRange | null, offset: number): boolean {
  if (range === null || range.length === 0) return false;
  return offset >= range.offset && offset < range.offset + range.length;
}

function asciiChar(offset: number): string {
  const byte = parseInt(props.rawHex.slice(offset * 2, offset * 2 + 2), 16);
  if (Number.isNaN(byte)) return ' ';
  return byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '·';
}

const rows = computed<RowModel[]>(() =>
  virtualRows.value.map((virtualRow) => {
    const offset = virtualRow.index * ROW_BYTES;
    const hexCells = [];
    for (let i = 0; i < ROW_BYTES; i++) {
      const idx = offset + i;
      if (idx >= byteCount.value) break;
      hexCells.push({ idx, hex: byteHex(idx), cls: byteClass(idx) });
    }
    let ascii = '';
    for (let i = 0; i < ROW_BYTES; i++) {
      const idx = offset + i;
      if (idx >= byteCount.value) break;
      ascii += asciiChar(idx);
    }
    return { row: virtualRow.index, offset, hexCells, ascii };
  }),
);

function targetByteIdx(event: MouseEvent): number | null {
  const el = (event.target as Element | null)?.closest?.('[data-byte-idx]');
  if (el === null || el === undefined) return null;
  const value = el.getAttribute('data-byte-idx');
  if (value === null) return null;
  const idx = Number(value);
  return Number.isInteger(idx) && idx >= 0 && idx < byteCount.value ? idx : null;
}

function onMouseOver(event: MouseEvent): void {
  emit('byte-hover', targetByteIdx(event));
}

function onMouseLeave(): void {
  emit('byte-hover', null);
}

function onClick(event: MouseEvent): void {
  const idx = targetByteIdx(event);
  if (idx !== null) emit('byte-click', idx);
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const el = (event.target as Element | null)?.closest?.('[data-byte-idx]');
  if (el === null || el === undefined) return;
  const value = el.getAttribute('data-byte-idx');
  if (value === null) return;
  const idx = Number(value);
  if (Number.isInteger(idx) && idx >= 0 && idx < byteCount.value) {
    event.preventDefault();
    emit('byte-click', idx);
  }
}
</script>

<template>
  <section class="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
    <header class="flex shrink-0 items-center gap-2 border-b border-border/80 px-3 py-2">
      <span class="text-[13px] font-medium text-foreground">十六进制视图</span>
      <span class="font-mono text-[11px] text-muted-foreground tabular-nums">{{ byteCount }} 字节</span>
      <Button variant="ghost" size="icon" class="ml-auto" title="关闭十六进制面板" aria-label="关闭十六进制面板" @click="emit('close')">
        <X aria-hidden="true" />
      </Button>
    </header>
    <div class="grid shrink-0 grid-cols-[7ch_1fr_16ch] gap-2 border-b border-border/80 bg-muted/60 px-3 py-1.5 font-mono text-[11px] text-text-secondary">
      <span>偏移</span>
      <span class="grid grid-cols-16 gap-x-1.5">
        <span v-for="i in 16" :key="i" class="text-center tabular-nums">{{ ((i - 1) * 1).toString(16).toUpperCase().padStart(2, '0') }}</span>
      </span>
      <span>ASCII</span>
    </div>
    <div
      ref="scrollContainer"
      class="scrollbar-custom min-h-0 flex-1 overflow-auto px-3 py-1 font-mono text-xs"
      aria-label="十六进制字节视图"
      @mouseover="onMouseOver"
      @mouseleave="onMouseLeave"
      @click="onClick"
      @keydown="onKeyDown"
    >
      <div :style="{ height: totalSize + 'px', position: 'relative', minWidth: 'min-content' }">
        <div
          v-for="model in rows"
          :key="model.row"
          :style="{
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            height: '26px',
            transform: 'translateY(' + model.row * 26 + 'px)',
          }"
          class="grid grid-cols-[7ch_1fr_16ch] items-center gap-2 whitespace-nowrap"
        >
          <span class="text-muted-foreground tabular-nums">{{ model.offset.toString(16).toUpperCase().padStart(8, '0') }}</span>
          <span class="grid grid-cols-16 gap-x-1.5">
            <span
              v-for="cell in model.hexCells"
              :key="cell.idx"
              :data-byte-idx="cell.idx"
              role="button"
              tabindex="0"
              :aria-label="'偏移 ' + cell.idx + '，值 0x' + cell.hex"
              class="cursor-crosshair rounded px-0.5 tabular-nums outline-none focus-visible:ring-1 focus-visible:ring-ring"
              :class="cell.cls"
            >{{ cell.hex }}</span>
          </span>
          <span class="text-muted-foreground">{{ model.ascii }}</span>
        </div>
      </div>
    </div>
  </section>
</template>
