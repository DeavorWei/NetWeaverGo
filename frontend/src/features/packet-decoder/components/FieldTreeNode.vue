<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { createModuleLogger } from '@/utils/logger';

const log = createModuleLogger('FieldTreeNode');
import { ChevronDown, ChevronRight, CircleAlert, Copy, Hash } from '@lucide/vue';
import { Badge, Tooltip } from '@/shared/components/ui';
import type { ParsedField } from '@/features/packet-decoder/engine';

const props = withDefaults(defineProps<{
  field: ParsedField;
  depth?: number;
  rawHex?: string;
  selectedFieldId?: string | null;
  matchIds: ReadonlySet<string>;
  activeMatchId?: string | null;
  visibleIds?: ReadonlySet<string> | null;
  forceExpandIds?: ReadonlySet<string>;
  highlightMode?: boolean;
  expandCommand?: { action: 'expand' | 'collapse'; seq: number };
}>(), {
  depth: 0,
  rawHex: '',
  selectedFieldId: null,
  activeMatchId: null,
  visibleIds: null,
  forceExpandIds: undefined,
  highlightMode: false,
  expandCommand: () => ({ action: 'expand' as const, seq: 0 }),
});

const emit = defineEmits<{
  'select-field': [field: ParsedField];
  'hover-range': [range: { offset: number; length: number; bitOffset?: number; bitLength?: number } | null];
  'copied': [kind: 'value' | 'hex'];
}>();

// A tree-wide expand/collapse issued before this node mounts must win over the
// depth-based default so lazily mounted deep descendants stay expanded.
const expanded = ref(
  props.expandCommand.seq > 0
    ? props.expandCommand.action === 'expand'
    : props.depth < 2,
);
watch(
  () => props.expandCommand,
  (cmd) => {
    if (cmd.seq > 0) expanded.value = cmd.action === 'expand';
  },
);

const hasChildren = computed(() => (props.field.children?.length ?? 0) > 0);
const fieldKey = computed(() => props.field.name + '@' + props.field.offset + '+' + props.field.length);
watch(
  () => props.forceExpandIds,
  (ids) => {
    if (ids?.has(fieldKey.value)) expanded.value = true;
  },
  { immediate: true },
);
const isMatch = computed(() => props.matchIds.has(fieldKey.value));
const isVisible = computed(() => props.visibleIds === null || props.visibleIds.has(fieldKey.value));
const isSelected = computed(() => props.selectedFieldId === fieldKey.value);
const isActiveMatch = computed(() => props.activeMatchId === fieldKey.value);

const displayValue = computed(() => {
  if (props.field.displayValue !== undefined) return props.field.displayValue;
  const value = props.field.value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) {
    let hex = '';
    for (const byte of value.subarray(0, 32)) hex += byte.toString(16).padStart(2, '0');
    return value.length > 32 ? hex + '…' : hex;
  }
  if (value === null) return '';
  return String(value);
});

const fieldHex = computed(() => {
  const start = props.field.offset * 2;
  const end = (props.field.offset + props.field.length) * 2;
  if (props.rawHex === '' || end > props.rawHex.length) return '';
  return props.rawHex.slice(start, end);
});

const checksumVariant = computed(() => {
  const status = props.field.checksumStatus;
  if (status === 'valid') return 'success';
  if (status === 'invalid') return 'destructive';
  return 'outline';
});

function toggle(): void {
  expanded.value = !expanded.value;
}

function range(): { offset: number; length: number; bitOffset?: number; bitLength?: number } {
  return {
    offset: props.field.offset,
    length: props.field.length,
    ...(props.field.bitOffset !== undefined ? { bitOffset: props.field.bitOffset } : {}),
    ...(props.field.bitLength !== undefined ? { bitLength: props.field.bitLength } : {}),
  };
}

function onHover(enter: boolean): void {
  emit('hover-range', enter ? range() : null);
}

async function copyValue(): Promise<void> {
  try { await navigator.clipboard.writeText(displayValue.value); emit('copied', 'value'); } catch (err) { log.warn('复制字段值到剪贴板失败', err); }
}

async function copyHex(): Promise<void> {
  if (fieldHex.value === '') return;
  try { await navigator.clipboard.writeText(fieldHex.value); emit('copied', 'hex'); } catch (err) { log.warn('复制字段十六进制到剪贴板失败', err); }
}
</script>

<template>
  <div v-if="isVisible">
    <div
      :data-field-id="fieldKey"
      tabindex="0"
      class="group flex min-h-6 items-center gap-1 rounded-md pr-1 text-[12px] leading-5 outline-none"
      :class="[
        isSelected ? 'bg-accent-bg' : '',
        isActiveMatch ? 'bg-warning-bg' : '',
        isMatch && highlightMode && !isActiveMatch ? 'bg-warning-bg/50' : '',
        !isSelected && !isActiveMatch ? 'hover:bg-bg-hover' : '',
      ]"
      :style="{ paddingLeft: props.depth * 14 + 4 + 'px' }"
      @click="emit('select-field', props.field)"
      @keydown.enter.prevent.self="emit('select-field', props.field)"
      @keydown.space.prevent.self="emit('select-field', props.field)"
      @mouseover="onHover(true)"
      @mouseleave="onHover(false)"
    >
      <button
        v-if="hasChildren"
        type="button"
        class="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
        :aria-label="expanded ? '折叠字段' : '展开字段'"
        :aria-expanded="expanded"
        @click.stop="toggle"
      >
        <ChevronDown v-if="expanded" class="size-3" aria-hidden="true" />
        <ChevronRight v-else class="size-3" aria-hidden="true" />
      </button>
      <span v-else class="size-4 shrink-0" />
      <span class="shrink-0 truncate" :class="props.field.isError ? 'font-medium text-destructive' : 'text-foreground'" :title="props.field.name">
        {{ props.field.name }}
      </span>
      <span v-if="props.field.isError" class="shrink-0"><CircleAlert class="size-3 text-destructive" aria-hidden="true" /></span>
      <span class="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground" :title="displayValue">
        {{ displayValue }}
      </span>
      <span class="shrink-0 font-mono text-[10px] text-muted-foreground/70 tabular-nums">
        {{ props.field.offset }}+{{ props.field.length }}<template v-if="props.field.bitLength !== undefined">.{{ props.field.bitOffset }}-{{ props.field.bitLength }}b</template>
      </span>
      <Badge v-if="props.field.checksumStatus === 'valid'" :variant="checksumVariant" size="sm">✓</Badge>
      <Badge v-else-if="props.field.checksumStatus === 'invalid'" :variant="checksumVariant" size="sm">✗</Badge>
      <Badge v-else-if="props.field.tags?.length" variant="outline" size="sm">{{ props.field.tags?.[0] }}</Badge>
      <span class="hidden shrink-0 items-center gap-0.5 group-hover:flex">
        <Tooltip content="复制值">
          <button type="button" class="flex size-4 items-center justify-center rounded text-muted-foreground hover:text-accent" aria-label="复制字段值" @click.stop="copyValue">
            <Copy class="size-3" aria-hidden="true" />
          </button>
        </Tooltip>
        <Tooltip content="复制 Hex">
          <button type="button" class="flex size-4 items-center justify-center rounded text-muted-foreground hover:text-accent" aria-label="复制字段十六进制" @click.stop="copyHex">
            <Hash class="size-3" aria-hidden="true" />
          </button>
        </Tooltip>
      </span>
    </div>
    <template v-if="hasChildren && expanded">
      <FieldTreeNode
        v-for="child in props.field.children"
        :key="child.name + '@' + child.offset + '+' + child.length"
        :field="child"
        :depth="props.depth + 1"
        :raw-hex="props.rawHex"
        :selected-field-id="props.selectedFieldId"
        :match-ids="props.matchIds"
        :active-match-id="props.activeMatchId"
        :visible-ids="props.visibleIds"
        :force-expand-ids="props.forceExpandIds"
        :highlight-mode="props.highlightMode"
        :expand-command="props.expandCommand"
        @select-field="emit('select-field', $event)"
        @hover-range="emit('hover-range', $event)"
        @copied="emit('copied', $event)"
      />
    </template>
  </div>
</template>
