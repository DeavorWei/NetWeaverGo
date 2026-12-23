<script setup lang="ts">
import { computed } from "vue";
import { ArrowRight, Pin, WandSparkles } from "@lucide/vue";
import { Badge, Button, Card, Dialog } from "@/shared/components/ui";

const props = defineProps<{
  show: boolean;
}>();

const emit = defineEmits<{
  close: [];
}>();

const open = computed({
  get: () => props.show,
  set: () => emit("close"),
});
</script>

<template>
  <Dialog v-model:open="open" title="语法糖智能展开说明" size="xl">
    <div class="space-y-5 text-sm text-muted-foreground">
      <p class="leading-relaxed">
        语法糖展开和等差数列推断由<strong class="text-primary"
          >后端服务</strong
        >处理。输入格式后失去焦点时，后端会自动展开。
      </p>

      <Card class="rounded-xl border border-primary/20 bg-primary/5 p-5 shadow-inner">
        <h4 class="mb-4 flex items-center gap-1.5 font-semibold text-primary">
          <Pin class="size-4 shrink-0" aria-hidden="true" />
          常规连字符生成：
        </h4>
        <ul class="space-y-4">
          <li class="flex flex-col">
            <Badge class="mb-1.5 w-fit text-xs text-muted-foreground"
              >基础数字序列</Badge
            >
            <div class="flex items-center gap-2.5">
              <code
                class="rounded-lg border border-border bg-background px-2.5 py-1 font-mono text-foreground"
                >1-5</code
              >
              <ArrowRight class="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <code
                class="rounded-lg border border-border bg-muted/80 px-2.5 py-1 font-mono text-muted-foreground"
                >1, 2, 3, 4, 5</code
              >
            </div>
          </li>
          <li class="flex flex-col">
            <Badge class="mb-1.5 w-fit text-xs text-muted-foreground"
              >携带前后缀</Badge
            >
            <div class="flex items-center gap-2.5">
              <code
                class="rounded-lg border border-border bg-background px-2.5 py-1 font-mono text-foreground"
                >vlan10-12</code
              >
              <ArrowRight class="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <code
                class="rounded-lg border border-border bg-muted/80 px-2.5 py-1 font-mono text-muted-foreground"
                >vlan10, vlan11, vlan12</code
              >
            </div>
          </li>
        </ul>
      </Card>

      <Card class="rounded-xl border border-success/20 bg-success/5 p-5 shadow-inner">
        <h4 class="mb-4 flex items-center gap-1.5 font-semibold text-success">
          <WandSparkles class="size-4 shrink-0" aria-hidden="true" />
          等差数列智能补全：
        </h4>
        <p class="mb-3 text-sm leading-relaxed text-success">
          当其他变量已有确定长度时，输入
          <strong>2个及以上</strong> 构成规律的数列，后端将自动补全对齐。
        </p>
      </Card>
    </div>

    <template #footer>
      <Button @click="emit('close')">我知道了</Button>
    </template>
  </Dialog>
</template>
