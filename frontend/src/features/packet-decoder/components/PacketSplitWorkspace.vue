<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';

const props = withDefaults(defineProps<{ showHexPanel?: boolean }>(), { showHexPanel: false });

const container = ref<HTMLElement>();
const treePct = ref(26);
const hexPct = ref(30);

const treeStyle = computed(() => ({ width: treePct.value + '%' }));
const hexStyle = computed(() => ({ width: hexPct.value + '%' }));

let dragging: 'tree' | 'hex' | null = null;

function onDividerDown(which: 'tree' | 'hex'): (event: PointerEvent) => void {
  return (event: PointerEvent) => {
    dragging = which;
    event.preventDefault();
    (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('lostpointercapture', onPointerUp);
  };
}

function pctFromEvent(event: PointerEvent): number {
  const rect = container.value?.getBoundingClientRect();
  if (rect === undefined || rect.width === 0) return 0;
  return ((event.clientX - rect.left) / rect.width) * 100;
}

function onPointerMove(event: PointerEvent): void {
  if (dragging === 'tree') {
    treePct.value = Math.min(45, Math.max(16, pctFromEvent(event)));
  } else if (dragging === 'hex') {
    hexPct.value = Math.min(42, Math.max(16, 100 - pctFromEvent(event)));
  }
}

function onPointerUp(): void {
  dragging = null;
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  window.removeEventListener('pointercancel', onPointerUp);
  window.removeEventListener('lostpointercapture', onPointerUp);
}

onUnmounted(() => {
  onPointerUp();
});
</script>

<template>
  <div ref="container" class="flex min-h-0 w-full flex-1 gap-0 overflow-hidden">
    <div :style="treeStyle" class="flex min-h-0 min-w-[220px] flex-col">
      <slot name="tree" />
    </div>
    <div
      role="separator"
      aria-orientation="vertical"
      class="w-px shrink-0 cursor-col-resize bg-border transition-colors hover:bg-accent"
      @pointerdown="onDividerDown('tree')($event)"
    />
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <slot name="doc" />
    </div>
    <template v-if="props.showHexPanel">
      <div
        role="separator"
        aria-orientation="vertical"
        class="w-px shrink-0 cursor-col-resize bg-border transition-colors hover:bg-accent"
        @pointerdown="onDividerDown('hex')($event)"
      />
      <div :style="hexStyle" class="flex min-h-0 min-w-[300px] flex-col">
        <slot name="hex" />
      </div>
    </template>
  </div>
</template>
