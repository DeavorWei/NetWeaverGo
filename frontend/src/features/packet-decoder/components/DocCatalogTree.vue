<script setup lang="ts">
import { ref } from 'vue';
import { ChevronDown, ChevronRight, FileText } from '@lucide/vue';
import type { DocNavNode } from '@/shared/api/packetDecoder';

const props = withDefaults(defineProps<{
  nodes: DocNavNode[];
  depth?: number;
  activeKey?: string | null;
}>(), {
  depth: 0,
  activeKey: null,
});

const emit = defineEmits<{ 'open': [key: string] }>();

const expandedMap = ref<Record<string, boolean>>({});

function isExpanded(key: string): boolean {
  const explicit = expandedMap.value[key];
  return explicit !== undefined ? explicit : props.depth < 1;
}

function toggle(key: string): void {
  expandedMap.value = {
    ...expandedMap.value,
    [key]: !isExpanded(key),
  };
}
</script>

<template>
  <ul class="m-0 list-none p-0">
    <li v-for="node in props.nodes" :key="node.key">
      <div class="flex items-center gap-1 rounded-md" :style="{ paddingLeft: props.depth * 14 + 2 + 'px' }">
        <button
          v-if="node.children?.length"
          type="button"
          class="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
          :aria-label="isExpanded(node.key) ? '折叠目录' : '展开目录'"
          :aria-expanded="isExpanded(node.key)"
          @click="toggle(node.key)"
        >
          <ChevronDown v-if="isExpanded(node.key)" class="size-3" aria-hidden="true" />
          <ChevronRight v-else class="size-3" aria-hidden="true" />
        </button>
        <span v-else class="size-4 shrink-0" />
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-1 text-left text-[12px] outline-none hover:bg-bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
          :class="props.activeKey === node.key ? 'font-medium text-accent' : 'text-text-secondary'"
          @click="emit('open', node.key)"
        >
          <FileText class="size-3 shrink-0" aria-hidden="true" />
          <span class="truncate">{{ node.title }}</span>
        </button>
      </div>
      <DocCatalogTree
        v-if="node.children?.length && isExpanded(node.key)"
        :nodes="node.children ?? []"
        :depth="props.depth + 1"
        :active-key="props.activeKey"
        @open="emit('open', $event)"
      />
    </li>
  </ul>
</template>
