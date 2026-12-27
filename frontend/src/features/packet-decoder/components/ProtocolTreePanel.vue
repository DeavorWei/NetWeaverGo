<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { ChevronDown, ChevronUp, ChevronsDownUp, ChevronsUpDown, Filter, Highlighter, Search, TriangleAlert } from '@lucide/vue';
import { Badge, Button, EmptyState, Input } from '@/shared/components/ui';
import type { DecodedPacket, ParsedField, ParsedLayer } from '@/features/packet-decoder/engine';
import { resolveDocKeyForLayer } from '@/features/packet-decoder/utils/docFallback';
import FieldTreeNode from './FieldTreeNode.vue';

const props = withDefaults(defineProps<{
  decoded: DecodedPacket;
  selectedFieldKey?: string | null;
}>(), {
  selectedFieldKey: null,
});

const emit = defineEmits<{
  'select-field': [field: ParsedField];
  'hover-range': [range: { offset: number; length: number; bitOffset?: number; bitLength?: number } | null];
  'select-layer': [layer: ParsedLayer];
  'open-doc': [docKey: string];
  'copied': [kind: 'value' | 'hex'];
}>();

const search = ref('');
const filterMode = ref(false);
const highlightMode = ref(true);
const expandCommand = ref({ action: 'expand' as 'expand' | 'collapse', seq: 0 });
const activeMatchIndex = ref(0);
const selectedFieldKey = ref<string | null>(props.selectedFieldKey);
const treeContainer = ref<HTMLElement | null>(null);
const EMPTY_SET: ReadonlySet<string> = new Set<string>();

watch(() => props.selectedFieldKey, (nextKey) => {
  selectedFieldKey.value = nextKey;
  if (nextKey !== null) {
    void nextTick(() => {
      const el = treeContainer.value?.querySelector('[data-field-id="' + CSS.escape(nextKey) + '"]');
      el?.scrollIntoView({ block: 'nearest' });
    });
  }
});

interface FieldMatch { layer: ParsedLayer; field: ParsedField; key: string }

function fieldKey(field: ParsedField): string {
  return field.name + '@' + field.offset + '+' + field.length;
}

function collectFields(fields: readonly ParsedField[], out: ParsedField[]): void {
  for (const field of fields) {
    out.push(field);
    if (field.children) collectFields(field.children, out);
  }
}

const normalizedQuery = computed(() => search.value.trim().toLowerCase());

function isMatchField(field: ParsedField): boolean {
  const q = normalizedQuery.value;
  if (q === '') return false;
  const name = field.name.toLowerCase();
  const display = (field.displayValue ?? '').toLowerCase();
  const value = typeof field.value === 'string' ? field.value.toLowerCase() : '';
  const description = (field.description ?? '').toLowerCase();
  return name.includes(q) || display.includes(q) || value.includes(q) || description.includes(q);
}

const matchIdsPerLayer = computed(() => {
  const result = new Map<ParsedLayer, Set<string>>();
  for (const layer of props.decoded.layers) {
    const fields: ParsedField[] = [];
    collectFields(layer.fields, fields);
    result.set(layer, new Set(fields.filter(isMatchField).map(fieldKey)));
  }
  return result;
});

const matchList = computed<FieldMatch[]>(() => {
  const list: FieldMatch[] = [];
  for (const layer of props.decoded.layers) {
    const fields: ParsedField[] = [];
    collectFields(layer.fields, fields);
    for (const field of fields) {
      if (matchIdsPerLayer.value.get(layer)?.has(fieldKey(field))) {
        list.push({ layer, field, key: fieldKey(field) });
      }
    }
  }
  return list;
});

const matchCount = computed(() => matchList.value.length);

watch(normalizedQuery, () => {
  activeMatchIndex.value = 0;
});

watch(matchList, (list) => {
  if (activeMatchIndex.value >= list.length) activeMatchIndex.value = 0;
});

const activeMatchId = computed(() => {
  const list = matchList.value;
  if (list.length === 0) return null;
  const clamped = Math.min(activeMatchIndex.value, list.length - 1);
  return list[clamped]?.key ?? null;
});

function gotoMatch(step: number): void {
  const count = matchCount.value;
  if (count === 0) return;
  activeMatchIndex.value = (activeMatchIndex.value + step + count) % count;
  void nextTick(() => {
    const key = activeMatchId.value;
    if (key === null) return;
    const el = treeContainer.value?.querySelector('[data-field-id="' + CSS.escape(key) + '"]');
    el?.scrollIntoView({ block: 'nearest' });
  });
}

function collectAncestorKeys(fields: readonly ParsedField[], targetKey: string, out: Set<string>): boolean {
  for (const field of fields) {
    const key = fieldKey(field);
    if (key === targetKey) return true;
    if (field.children && collectAncestorKeys(field.children, targetKey, out)) {
      out.add(key);
      return true;
    }
  }
  return false;
}

/** Ancestor keys forced open for filter mode, active search match, or Hex→Tree selection. */
const forceExpandIdsPerLayer = computed(() => {
  const result = new Map<ParsedLayer, Set<string>>();
  for (const layer of props.decoded.layers) {
    const forced = new Set<string>();
    const visible = visibleIdsPerLayer.value?.get(layer);
    if (visible) {
      for (const k of visible) forced.add(k);
    }
    if (activeMatchId.value !== null) {
      collectAncestorKeys(layer.fields, activeMatchId.value, forced);
    }
    if (selectedFieldKey.value !== null) {
      collectAncestorKeys(layer.fields, selectedFieldKey.value, forced);
    }
    if (forced.size > 0) result.set(layer, forced);
  }
  return result;
});

/** In filter mode: matches plus every ancestor key needed to reach them. */
const visibleIdsPerLayer = computed(() => {
  if (!filterMode.value || normalizedQuery.value === '') return null;
  const result = new Map<ParsedLayer, Set<string>>();
  for (const layer of props.decoded.layers) {
    const fields: ParsedField[] = [];
    collectFields(layer.fields, fields);
    const visible = new Set<string>();
    for (const field of fields) {
      if (!matchIdsPerLayer.value.get(layer)?.has(fieldKey(field))) continue;
      let current: ParsedField | undefined = field;
      while (current !== undefined) {
        visible.add(fieldKey(current));
        current = fields.find((candidate) => candidate.children?.includes(current as ParsedField));
      }
    }
    result.set(layer, visible);
  }
  return result;
});

const hasLayers = computed(() => props.decoded.layers.length > 0);

const categoryVariant = computed(() => {
  const map: Record<string, 'default' | 'secondary' | 'outline' | 'success' | 'warning' | 'destructive' | 'info'> = {
    Link: 'info',
    Network: 'secondary',
    Transport: 'success',
    MPLS: 'warning',
    Routing: 'default',
    Application: 'outline',
    Payload: 'outline',
  };
  return (category: string) => map[category] ?? 'secondary';
});

function layerDocKey(layer: ParsedLayer): string | null {
  return resolveDocKeyForLayer(layer);
}

function onSelectField(field: ParsedField): void {
  selectedFieldKey.value = fieldKey(field);
  emit('select-field', field);
}

function expandAll(): void {
  expandCommand.value = { action: 'expand', seq: expandCommand.value.seq + 1 };
}

function collapseAll(): void {
  expandCommand.value = { action: 'collapse', seq: expandCommand.value.seq + 1 };
}
</script>

<template>
  <section class="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
    <header class="flex shrink-0 flex-col gap-2 border-b border-border/80 px-3 py-2">
      <div class="flex items-center gap-2">
        <Input v-model="search" size="sm" clearable placeholder="搜索字段 / 值 / 描述…" aria-label="搜索协议字段">
          <template #prefix><Search class="size-3.5" aria-hidden="true" /></template>
        </Input>
        <div class="flex shrink-0 items-center gap-0.5">
          <Button variant="ghost" size="icon" :class="filterMode ? 'text-accent' : ''" title="仅显示匹配字段" aria-label="过滤模式" @click="filterMode = !filterMode">
            <Filter aria-hidden="true" />
          </Button>
          <Button variant="ghost" size="icon" :class="highlightMode ? 'text-accent' : ''" title="高亮匹配" aria-label="高亮模式" @click="highlightMode = !highlightMode">
            <Highlighter aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div class="flex items-center gap-1.5">
        <span class="font-mono text-[11px] text-muted-foreground tabular-nums">
          {{ matchCount === 0 ? '0 / 0' : Math.min(activeMatchIndex + 1, matchCount) + ' / ' + matchCount }}
        </span>
        <Button variant="ghost" size="icon" title="上一个匹配" aria-label="上一个匹配" :disabled="matchCount === 0" @click="gotoMatch(-1)">
          <ChevronUp aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="icon" title="下一个匹配" aria-label="下一个匹配" :disabled="matchCount === 0" @click="gotoMatch(1)">
          <ChevronDown aria-hidden="true" />
        </Button>
        <span class="mx-1 h-4 w-px bg-border" />
        <Button variant="ghost" size="icon" title="全部展开" aria-label="全部展开" @click="expandAll">
          <ChevronsUpDown aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="icon" title="全部折叠" aria-label="全部折叠" @click="collapseAll">
          <ChevronsDownUp aria-hidden="true" />
        </Button>
      </div>
    </header>

    <div ref="treeContainer" class="scrollbar-custom min-h-0 flex-1 overflow-auto px-1.5 py-2">
      <EmptyState v-if="!hasLayers" title="尚未解码" description="粘贴十六进制报文或载入样例后展示协议层结构" />
      <div v-else class="flex flex-col gap-1">
        <div
          v-for="layer in props.decoded.layers"
          :key="layer.id"
          class="rounded-lg border border-border/70"
          role="group"
          :aria-label="'协议层 ' + layer.protocol"
        >
          <button
            type="button"
            class="flex w-full flex-wrap items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
            @click="emit('select-layer', layer)"
          >
            <Badge :variant="categoryVariant(layer.layerCategory)" size="sm">{{ layer.layerCategory }}</Badge>
            <span class="text-[13px] font-semibold text-foreground">{{ layer.protocol }}</span>
            <span v-if="layer.truncated" class="shrink-0"><TriangleAlert class="size-3.5 text-warning" aria-hidden="true" /></span>
            <span class="ml-auto font-mono text-[10px] text-muted-foreground tabular-nums">{{ layer.offset }} + {{ layer.length }}B</span>
            <span
              v-if="layerDocKey(layer)"
              role="button"
              tabindex="0"
              class="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] text-accent hover:bg-accent-bg"
              title="查看协议文档"
              @click.stop="emit('open-doc', layerDocKey(layer) ?? '')"
              @keydown.enter.stop="emit('open-doc', layerDocKey(layer) ?? '')"
              @keydown.space.prevent.stop="emit('open-doc', layerDocKey(layer) ?? '')"
            >文档</span>
          </button>
          <div v-if="layer.warnings !== undefined && layer.warnings.length > 0" class="flex items-start gap-1 px-2 pb-1 text-[11px] text-warning">
            <TriangleAlert class="mt-0.5 size-3 shrink-0" aria-hidden="true" />
            <span>{{ layer.warnings.join('；') }}</span>
          </div>
          <div class="px-1 pb-1">
            <FieldTreeNode
              v-for="field in layer.fields"
              :key="fieldKey(field)"
              :field="field"
              :depth="0"
              :raw-hex="props.decoded.rawHex"
              :selected-field-id="selectedFieldKey"
              :match-ids="matchIdsPerLayer.get(layer) ?? EMPTY_SET"
              :active-match-id="activeMatchId"
              :visible-ids="visibleIdsPerLayer?.get(layer) ?? null"
              :force-expand-ids="forceExpandIdsPerLayer.get(layer) ?? EMPTY_SET"
              :highlight-mode="highlightMode"
              :expand-command="expandCommand"
              @select-field="onSelectField"
              @hover-range="emit('hover-range', $event)"
              @copied="emit('copied', $event)"
            />
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
