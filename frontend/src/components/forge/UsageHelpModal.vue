<script setup lang="ts">
import { computed } from 'vue'
import { Rocket, Zap } from '@lucide/vue'
import { Alert, Badge, Button, Dialog } from '@/shared/components/ui'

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
  <Dialog v-model:open="open" title="ConfigForge 使用简介" size="md">
    <div class="space-y-4 text-xs text-muted-foreground">
      <p class="leading-relaxed">
        <strong class="text-foreground">ConfigForge</strong>
        是一款自动化配置生成工具，核心计算逻辑由后端执行，前端仅负责表单提交和结果渲染。
      </p>

      <div class="space-y-2.5 rounded-lg border border-primary/20 bg-primary/5 p-3.5">
        <h4 class="flex items-center gap-1.5 text-xs font-semibold text-primary">
          <Rocket class="size-3.5 shrink-0" aria-hidden="true" />
          核心工作流
        </h4>
        <ol class="space-y-2.5">
          <li class="space-y-1">
            <div class="flex items-center gap-1.5 font-semibold text-foreground">
              <Badge size="sm">1</Badge>
              Template Input（模板输入）
            </div>
            <p class="leading-relaxed">
              在左侧输入配置框架，使用
              <code class="rounded border border-border bg-card px-1 py-0.5 font-mono text-primary">[A]</code>、
              <code class="rounded border border-border bg-card px-1 py-0.5 font-mono text-primary">[B]</code>
              等变量占位。
            </p>
          </li>
          <li class="space-y-1">
            <div class="flex items-center gap-1.5 font-semibold text-foreground">
              <Badge size="sm">2</Badge>
              Variables Mapping（变量映射）
            </div>
            <p class="leading-relaxed">
              在中列输入变量值。后端自动处理<strong class="text-primary">语法糖展开</strong>及<strong class="text-primary">等差数列补全</strong>。
            </p>
          </li>
          <li class="space-y-1">
            <div class="flex items-center gap-1.5 font-semibold text-foreground">
              <Badge size="sm">3</Badge>
              Output Preview（输出预览）
            </div>
            <p class="leading-relaxed">
              右侧实时显示后端生成的配置块，前端无需任何计算。
            </p>
          </li>
        </ol>
      </div>

      <Alert variant="info" class="text-xs">
        <div class="flex items-start gap-2">
          <Zap class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p class="leading-relaxed">
            <strong>后端计算：</strong>变量替换、语法糖展开、等差数列推断、IP 验证等均在后端执行。
          </p>
        </div>
      </Alert>
    </div>

    <template #footer>
      <Button @click="emit('close')">我知道了</Button>
    </template>
  </Dialog>
</template>
