<script setup lang="ts">
import { computed } from 'vue';
import { Rocket, Zap } from '@lucide/vue';
import { Alert, Badge, Button, Card, Dialog } from '@/shared/components/ui';

const props = defineProps<{
  show: boolean;
}>();

const emit = defineEmits<{
  close: [];
}>();

const open = computed({
  get: () => props.show,
  set: () => emit('close'),
});
</script>

<template>
  <Dialog
    v-model:open="open"
    title="ConfigForge 使用简介"
    size="xl"
  >
    <div class="space-y-5 text-sm text-muted-foreground">
      <p class="leading-relaxed text-base">
        <strong class="text-foreground">ConfigForge</strong>
        是一款强大的自动化配置生成工具，所有核心计算逻辑均由后端处理，前端仅负责表单提交和结果渲染。
      </p>

      <Card class="border-primary/20 bg-primary/5 p-5 shadow-inner">
        <h4 class="mb-4 flex items-center gap-1.5 font-semibold text-primary">
          <Rocket class="size-4 shrink-0" aria-hidden="true" />
          核心工作流：
        </h4>
        <ul class="space-y-4">
          <li class="flex flex-col">
            <span class="mb-1.5 flex items-center gap-2 text-sm font-bold text-foreground">
              <Badge>1.</Badge>
              Template Input (模板输入)
            </span>
            <span class="text-muted-foreground leading-relaxed"
              >在左侧输入配置框架，使用
              <code
                class="rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-primary"
                >[A]</code
              >,
              <code
                class="rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-primary"
                >[B]</code
              >
              等变量占位。</span
            >
          </li>
          <li class="flex flex-col">
            <span class="mb-1.5 flex items-center gap-2 text-sm font-bold text-foreground">
              <Badge>2.</Badge>
              Variables Mapping (变量映射)
            </span>
            <span class="text-muted-foreground leading-relaxed"
              >在中列输入变量值。后端自动处理<strong class="text-primary"
                >语法糖展开</strong
              >及<strong class="text-primary">等差数列补全</strong>。</span
            >
          </li>
          <li class="flex flex-col">
            <span class="mb-1.5 flex items-center gap-2 text-sm font-bold text-foreground">
              <Badge>3.</Badge>
              Output Preview (输出预览)
            </span>
            <span class="text-muted-foreground leading-relaxed"
              >右侧实时显示后端生成的配置块，前端无需任何计算。</span
            >
          </li>
        </ul>
      </Card>

      <Alert class="border-primary/20 bg-primary/5 p-4 text-primary shadow-sm">
        <div class="flex items-start gap-2.5">
          <Zap class="mt-0.5 size-5 shrink-0" aria-hidden="true" />
          <p class="text-sm leading-relaxed">
            <strong>后端计算：</strong
            >变量替换、语法糖展开、等差数列推断、IP验证等核心逻辑均在后端执行，前端仅负责表单提交和结果渲染。
          </p>
        </div>
      </Alert>
    </div>

    <template #footer>
      <Button @click="emit('close')">我知道了</Button>
    </template>
  </Dialog>
</template>
