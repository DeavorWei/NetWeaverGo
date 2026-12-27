<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Search } from '@lucide/vue';
import { Badge, Button, Dialog, EmptyState, Input } from '@/shared/components/ui';
import { SAMPLE_CATEGORIES, SAMPLE_PACKETS, type PacketSample, type PacketSampleCategory } from '@/features/packet-decoder/data/samples';

const props = defineProps<{ open: boolean }>();

const emit = defineEmits<{
  'update:open': [open: boolean];
  'load': [sample: PacketSample];
}>();

const search = ref('');
const activeCategory = ref<PacketSampleCategory | 'All'>('All');

watch(() => props.open, (open) => {
  if (open) {
    search.value = '';
    activeCategory.value = 'All';
  }
});

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  return SAMPLE_PACKETS.filter((sample) => {
    if (activeCategory.value !== 'All' && sample.category !== activeCategory.value) return false;
    if (q === '') return true;
    return (
      sample.name.toLowerCase().includes(q) ||
      sample.chineseName.toLowerCase().includes(q) ||
      sample.protocol.toLowerCase().includes(q) ||
      sample.description.toLowerCase().includes(q)
    );
  });
});

const countFor = (key: PacketSampleCategory): number => SAMPLE_PACKETS.filter((s) => s.category === key).length;

function byteLength(sample: PacketSample): number {
  return Math.floor(sample.hex.length / 2);
}
</script>

<template>
  <Dialog
    :open="props.open"
    title="样例库"
    description="精选协议样例报文，一键载入到解码器"
    size="xl"
    :padded="false"
    @update:open="emit('update:open', $event)"
  >
    <div class="flex flex-col">
      <div class="flex flex-wrap items-center gap-2 border-b border-border/80 px-4 py-2.5">
        <Input v-model="search" size="sm" clearable placeholder="搜索样例名称 / 协议 / 描述…" class="max-w-xs" aria-label="搜索样例">
          <template #prefix><Search class="size-3.5" aria-hidden="true" /></template>
        </Input>
        <div class="flex flex-wrap items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            :class="activeCategory === 'All' ? 'bg-accent-bg text-accent' : 'text-text-secondary'"
            @click="activeCategory = 'All'"
          >全部 ({{ SAMPLE_PACKETS.length }})</Button>
          <Button
            v-for="category in SAMPLE_CATEGORIES"
            :key="category.key"
            variant="ghost"
            size="sm"
            :class="activeCategory === category.key ? 'bg-accent-bg text-accent' : 'text-text-secondary'"
            @click="activeCategory = category.key"
          >{{ category.label }} ({{ countFor(category.key) }})</Button>
        </div>
      </div>
      <div class="scrollbar-custom max-h-[60vh] overflow-y-auto p-4">
        <EmptyState v-if="filtered.length === 0" title="无匹配样例" description="尝试调整分类或搜索关键词" />
        <div v-else class="grid grid-cols-1 gap-2 md:grid-cols-2">
          <button
            v-for="sample in filtered"
            :key="sample.id"
            type="button"
            class="flex flex-col gap-1.5 rounded-xl border border-border bg-bg-primary p-3 text-left outline-none transition-colors hover:border-accent/40 hover:bg-bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
            @click="emit('load', sample)"
          >
            <span class="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" size="sm">{{ sample.category }}</Badge>
              <span class="text-[13px] font-medium text-foreground">{{ sample.chineseName }}</span>
              <Badge variant="outline" size="sm">{{ byteLength(sample) }}B</Badge>
            </span>
            <span class="truncate font-mono text-[11px] text-muted-foreground">{{ sample.protocol }}</span>
            <span class="line-clamp-2 text-xs text-text-secondary">{{ sample.description }}</span>
          </button>
        </div>
      </div>
    </div>
    <template #footer-left>
      <span>{{ filtered.length }} / {{ SAMPLE_PACKETS.length }} 个样例</span>
    </template>
    <template #footer>
      <Button variant="secondary" size="sm" @click="emit('update:open', false)">关闭</Button>
    </template>
  </Dialog>
</template>
