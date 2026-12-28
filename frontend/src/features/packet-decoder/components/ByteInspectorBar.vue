<script setup lang="ts">
import { computed } from 'vue';
import { Binary } from '@lucide/vue';
import { Badge } from '@/shared/components/ui';
import type { FieldRange } from '@/features/packet-decoder/engine';

const props = withDefaults(defineProps<{
  rawHex: string;
  range?: FieldRange | null;
}>(), {
  range: null,
});

interface Cell { label: string; value: string }

interface BitCell { index: number; bit: number; inBitSel: boolean }
interface BitStrip { byteOffset: number; bits: BitCell[] }

/** Upper bound for the hex preview; `range.length` itself is kept verbatim. */
const MAX_PREVIEW_BYTES = 32;
/** Upper bound for the number of byte strips rendered for a bit-level selection. */
const MAX_BIT_STRIP_BYTES = 4;

function byteAt(list: number[], index: number): number {
  const value = list[index];
  return value ?? 0;
}

function bytesAt(offset: number, count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const v = parseInt(props.rawHex.slice((offset + i) * 2, (offset + i) * 2 + 2), 16);
    if (Number.isNaN(v)) return out;
    out.push(v);
  }
  return out;
}

const bytes = computed(() => {
  if (props.range === null) return [];
  return bytesAt(props.range.offset, Math.min(Math.max(props.range.length, 0), MAX_PREVIEW_BYTES));
});

const offsetText = computed(() => (props.range === null ? '—' : String(props.range.offset)));
const lengthText = computed(() => (props.range === null ? '—' : String(props.range.length)));
const truncated = computed(() => props.range !== null && props.range.length > MAX_PREVIEW_BYTES);
const hexText = computed(() => {
  if (bytes.value.length === 0) return '';
  const joined = bytes.value.map((v) => v.toString(16).padStart(2, '0').toUpperCase()).join(' ');
  return truncated.value ? joined + ' …' : joined;
});

const uint8 = computed(() => (bytes.value.length >= 1 ? String(byteAt(bytes.value, 0)) : '—'));
const int8 = computed(() => (bytes.value.length >= 1 ? String((byteAt(bytes.value, 0) << 24) >> 24) : '—'));
const uint16BE = computed(() => (bytes.value.length >= 2 ? String((byteAt(bytes.value, 0) << 8) | byteAt(bytes.value, 1)) : '—'));
const uint16LE = computed(() => (bytes.value.length >= 2 ? String((byteAt(bytes.value, 1) << 8) | byteAt(bytes.value, 0)) : '—'));
const uint32BE = computed(() => {
  if (bytes.value.length < 4) return '—';
  return String(((byteAt(bytes.value, 0) << 24) | (byteAt(bytes.value, 1) << 16) | (byteAt(bytes.value, 2) << 8) | byteAt(bytes.value, 3)) >>> 0);
});
const uint32LE = computed(() => {
  if (bytes.value.length < 4) return '—';
  return String(((byteAt(bytes.value, 3) << 24) | (byteAt(bytes.value, 2) << 16) | (byteAt(bytes.value, 1) << 8) | byteAt(bytes.value, 0)) >>> 0);
});
const ipv4 = computed(() => (bytes.value.length >= 4 ? bytes.value.slice(0, 4).join('.') : '—'));
const ascii = computed(() => bytes.value
  .slice(0, 16)
  .map((v) => (v >= 0x20 && v <= 0x7e ? String.fromCharCode(v) : '·'))
  .join(''));

function byteValueAt(offset: number): number {
  const value = parseInt(props.rawHex.slice(offset * 2, offset * 2 + 2), 16);
  return Number.isNaN(value) ? 0 : value;
}

/**
 * 8-bit visual bars: one for the first preview byte, or one per byte (max 4)
 * covered by a cross-byte bit-level selection. Bit offsets are MSB-0 and
 * relative to the range's first byte, so globalBit = relativeByte * 8 + localBit.
 */
const bitStrips = computed<BitStrip[]>(() => {
  const range = props.range;
  if (range === null) return [];
  const hasBitRange = range.bitOffset !== undefined && range.bitLength !== undefined;
  if (!hasBitRange) {
    if (bytes.value.length < 1) return [];
    const firstByte = byteAt(bytes.value, 0);
    return [{
      byteOffset: range.offset,
      bits: Array.from({ length: 8 }, (_, i) => ({
        index: i,
        bit: (firstByte >> (7 - i)) & 1,
        inBitSel: false,
      })),
    }];
  }
  const bitOffset = range.bitOffset as number;
  const rawBitLength = range.bitLength as number;
  const bitLength = Math.max(1, rawBitLength);
  const startByteOffset = range.offset + Math.floor(bitOffset / 8);
  const endByteOffset = range.offset + Math.floor((bitOffset + bitLength - 1) / 8);
  const availableEndByteOffset = Math.min(endByteOffset, Math.floor(props.rawHex.length / 2) - 1);
  const byteCount = Math.min(availableEndByteOffset - startByteOffset + 1, MAX_BIT_STRIP_BYTES);
  if (byteCount <= 0) return [];
  const strips: BitStrip[] = [];
  for (let k = 0; k < byteCount; k++) {
    const byteOffset = startByteOffset + k;
    const relativeByte = byteOffset - range.offset;
    const value = byteValueAt(byteOffset);
    strips.push({
      byteOffset,
      bits: Array.from({ length: 8 }, (_, i) => {
        const globalBit = relativeByte * 8 + i;
        return {
          index: i,
          bit: (value >> (7 - i)) & 1,
          inBitSel: globalBit >= bitOffset && globalBit < bitOffset + rawBitLength,
        };
      }),
    });
  }
  return strips;
});

const hasRange = computed(() => props.range !== null && (bytes.value.length > 0 || bitStrips.value.length > 0));

const cells = computed<Cell[]>(() => [
  { label: 'uint8', value: uint8.value },
  { label: 'int8', value: int8.value },
  { label: 'u16 BE', value: uint16BE.value },
  { label: 'u16 LE', value: uint16LE.value },
  { label: 'u32 BE', value: uint32BE.value },
  { label: 'u32 LE', value: uint32LE.value },
]);
</script>

<template>
  <section class="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border border-border bg-card px-3 py-2 shadow-card" aria-label="字节检查器">
    <span class="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
      <Binary class="size-4 text-accent" aria-hidden="true" />字节检查
    </span>
    <template v-if="hasRange">
      <span class="font-mono text-[11px] text-text-secondary">
        偏移 <span class="text-foreground">{{ offsetText }}</span>
        · 长度 <span class="text-foreground">{{ lengthText }}</span>
        · <span class="text-foreground" data-testid="byte-inspector-hex">{{ hexText || '—' }}</span>
        <span v-if="truncated" class="text-muted-foreground" data-testid="byte-inspector-truncated">（仅预览前 {{ MAX_PREVIEW_BYTES }} 字节）</span>
      </span>
      <span v-if="bitStrips.length" class="flex items-center gap-2" aria-label="二进制位视图">
        <span
          v-for="strip in bitStrips"
          :key="strip.byteOffset"
          class="flex items-center gap-1"
          :data-bit-byte-offset="strip.byteOffset"
        >
          <span
            v-for="bit in strip.bits"
            :key="bit.index"
            class="flex h-4 w-4 items-center justify-center rounded font-mono text-[10px]"
            :class="bit.inBitSel ? 'bg-accent text-primary-foreground font-bold' : bit.bit === 1 ? 'bg-muted text-foreground' : 'bg-muted/50 text-muted-foreground'"
            :data-bit-index="bit.index"
            :data-bit-in-selection="bit.inBitSel ? 'true' : 'false'"
            :title="'bit ' + bit.index + ' = ' + bit.bit"
          >{{ bit.bit }}</span>
        </span>
      </span>
      <span v-for="cell in cells" :key="cell.label" class="font-mono text-[11px] text-text-secondary">
        {{ cell.label }} <span class="text-foreground">{{ cell.value }}</span>
      </span>
      <span class="font-mono text-[11px] text-text-secondary">IPv4 <span class="text-foreground">{{ ipv4 }}</span></span>
      <span class="font-mono text-[11px] text-text-secondary">ASCII <span class="text-foreground">{{ ascii }}</span></span>
      <Badge v-if="props.range?.bitLength !== undefined" variant="info" size="sm">
        位级 {{ props.range?.bitOffset }}..{{ (props.range?.bitOffset ?? 0) + (props.range?.bitLength ?? 0) }}
      </Badge>
    </template>
    <span v-else class="text-[12px] text-muted-foreground">点击十六进制面板或协议字段查看字节详情</span>
  </section>
</template>
