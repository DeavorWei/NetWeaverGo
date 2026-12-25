<template>
  <div class="flex w-11 shrink-0 flex-col items-center justify-center gap-2">
    <Button
      variant="default"
      size="icon"
      :disabled="!canMoveRight"
      title="右移选中项"
      aria-label="右移选中项"
      @click="$emit('move-right')"
    >
      <ChevronRight class="size-4" aria-hidden="true" />
    </Button>

    <Button
      variant="default"
      size="icon"
      :disabled="!canMoveLeft"
      title="左移选中项"
      aria-label="左移选中项"
      @click="$emit('move-left')"
    >
      <ChevronLeft class="size-4" aria-hidden="true" />
    </Button>

    <div class="my-1 h-px w-6 bg-border"></div>

    <Button
      variant="outline"
      size="icon"
      :disabled="!canMoveAllRight"
      title="全部右移"
      aria-label="全部右移"
      @click="$emit('move-all-right')"
    >
      <ChevronsRight class="size-4" aria-hidden="true" />
    </Button>

    <Button
      variant="outline"
      size="icon"
      :disabled="!canMoveAllLeft"
      title="全部左移"
      aria-label="全部左移"
      @click="$emit('move-all-left')"
    >
      <ChevronsLeft class="size-4" aria-hidden="true" />
    </Button>
  </div>
</template>

<script setup lang="ts">
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from "@lucide/vue";
import { Button } from "@/shared/components/ui";

interface Props {
  canMoveRight: boolean;
  canMoveLeft: boolean;
  canMoveAllRight: boolean;
  canMoveAllLeft: boolean;
}

defineProps<Props>();

defineEmits<{
  "move-right": [];
  "move-left": [];
  "move-all-right": [];
  "move-all-left": [];
}>();
</script>
