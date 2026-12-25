<template>
  <div class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card">
    <!-- 头部 -->
    <div class="flex shrink-0 items-center justify-between border-b border-border/80 bg-muted/30 px-3.5 py-2">
      <span class="text-xs font-semibold text-foreground">{{ title }}</span>
      <span class="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-text-secondary tabular-nums">{{ items.length }}</span>
    </div>

    <!-- 列表 -->
    <div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto p-1.5">
      <div
        v-for="item in items"
        :key="item.key"
        v-memo="[selected.has(item.key)]"
        :class="[
          'mb-0.5 flex cursor-pointer items-center gap-2.5 rounded-lg border-l-2 px-2.5 py-1.5 transition-colors',
          selected.has(item.key)
            ? 'border-l-accent bg-accent-bg'
            : 'border-l-transparent hover:bg-bg-hover/60',
          { 'cursor-not-allowed opacity-50': item.disabled },
        ]"
        @click="!item.disabled && $emit('toggle', item.key)"
      >
        <!-- 复选框 -->
        <div
          :class="[
            'flex size-4 shrink-0 items-center justify-center rounded border transition-colors',
            selected.has(item.key)
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-input bg-card',
          ]"
        >
          <Check v-if="selected.has(item.key)" class="size-3" :stroke-width="3" aria-hidden="true" />
        </div>

        <!-- 内容 -->
        <div class="min-w-0 flex-1">
          <div class="truncate text-[13px] text-foreground">{{ item.label }}</div>
          <div v-if="item.description" class="truncate text-xs text-muted-foreground">
            {{ item.description }}
          </div>
        </div>

        <!-- 标签 -->
        <div v-if="item.tags?.length" class="flex shrink-0 gap-1">
          <span
            v-for="tag in item.tags"
            :key="tag"
            class="rounded-md bg-accent-bg px-1.5 py-0.5 text-[10px] font-medium text-accent"
          >
            {{ tag }}
          </span>
        </div>
      </div>

      <!-- 空状态 -->
      <div
        v-if="items.length === 0"
        class="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground"
      >
        <Inbox class="size-7 opacity-40" aria-hidden="true" />
        <span class="text-xs">暂无数据</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { Check, Inbox } from "@lucide/vue";
import type { ListItem, ItemKey } from "../types/dualListSelector";

interface Props {
  title: string;
  items: ListItem[];
  selected: Set<ItemKey>;
  stats: { total: number; filtered: number; selected: number };
}

defineProps<Props>();

defineEmits<{
  toggle: [key: ItemKey];
}>();
</script>
