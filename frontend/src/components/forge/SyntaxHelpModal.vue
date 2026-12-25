<script setup lang="ts">
import { computed } from 'vue'
import { ArrowRight, Pin, WandSparkles } from '@lucide/vue'
import { Badge, Button, Dialog } from '@/shared/components/ui'

const props = defineProps<{
  show: boolean
}>()

const emit = defineEmits<{
  close: []
}>()

const open = computed({
  get: () => props.show,
  set: () => emit('close'),
})
</script>

<template>
  <Dialog v-model:open="open" title="语法糖智能展开说明" size="md">
    <div class="space-y-4 text-xs text-muted-foreground">
      <p class="leading-relaxed">
        语法糖展开和等差数列推断由<strong class="text-primary">后端服务</strong>处理。输入格式后失去焦点时，后端会自动展开。
      </p>

      <div class="space-y-3 rounded-lg border border-primary/20 bg-primary/5 p-3.5">
        <h4 class="flex items-center gap-1.5 text-xs font-semibold text-primary">
          <Pin class="size-3.5 shrink-0" aria-hidden="true" />
          常规连字符生成
        </h4>
        <div class="space-y-2.5">
          <div class="flex flex-col gap-1">
            <Badge size="sm" variant="secondary" class="w-fit">基础数字序列</Badge>
            <div class="flex items-center gap-2">
              <code class="rounded-md border border-border bg-card px-2 py-0.5 font-mono text-foreground">1-5</code>
              <ArrowRight class="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <code class="rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-text-secondary">1, 2, 3, 4, 5</code>
            </div>
          </div>
          <div class="flex flex-col gap-1">
            <Badge size="sm" variant="secondary" class="w-fit">携带前后缀</Badge>
            <div class="flex items-center gap-2">
              <code class="rounded-md border border-border bg-card px-2 py-0.5 font-mono text-foreground">vlan10-12</code>
              <ArrowRight class="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <code class="rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-text-secondary">vlan10, vlan11, vlan12</code>
            </div>
          </div>
        </div>
      </div>

      <div class="space-y-1.5 rounded-lg border border-success/20 bg-success-bg p-3.5">
        <h4 class="flex items-center gap-1.5 text-xs font-semibold text-success">
          <WandSparkles class="size-3.5 shrink-0" aria-hidden="true" />
          等差数列智能补全
        </h4>
        <p class="leading-relaxed text-success">
          当其他变量已有确定长度时，输入 <strong>2 个及以上</strong> 构成规律的数列，后端将自动补全对齐。
        </p>
      </div>
    </div>

    <template #footer>
      <Button @click="emit('close')">我知道了</Button>
    </template>
  </Dialog>
</template>
