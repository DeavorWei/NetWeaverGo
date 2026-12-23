<template>
  <Card class="mb-3 space-y-2 p-3">
    <div class="flex items-center justify-between gap-3">
      <span class="text-xs font-medium text-foreground">单条正则匹配定义</span>
      <label class="flex items-center gap-2 text-xs text-foreground">
        <Switch v-model="multilineModel" />
        <span>启用多行匹配 (Multiline)</span>
      </label>
    </div>
    <label class="block space-y-1 text-xs text-foreground">
      <span>正则模式</span>
      <Textarea
        v-model="patternModel"
        :rows="3"
        placeholder="如 (?m)^(?P<interface>\S+)\s+(?P<status>UP|DOWN)\s+(?P<protocol>UP|DOWN)"
      />
    </label>
    <Alert v-if="checkUnsupportedRegex(pattern)" variant="warning" class="text-[11px]">
      检测到模式中包含 Go RE2 不支持的前瞻 (?= 或后顾 (?&lt;= 语法，请改写为捕获组。
    </Alert>
    <div class="flex items-start gap-1.5 text-[11px] text-muted-foreground">
      <Info class="mt-0.5 size-3 shrink-0" aria-hidden="true" />
      <p>
        支持 Go 语法命名捕获组 <code class="font-mono text-foreground">(?P&lt;name&gt;...)</code> 或顺序捕获组（无命名组将按 "1", "2" 数字键输出）。
      </p>
    </div>
  </Card>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Info } from '@lucide/vue'
import { Alert, Card, Switch, Textarea } from '@/shared/components/ui'

const props = defineProps<{
  pattern: string
  multiline: boolean
}>()

const emit = defineEmits<{
  (e: 'update:pattern', v: string): void
  (e: 'update:multiline', v: boolean): void
}>()

const patternModel = computed({
  get: () => props.pattern,
  set: (value: string) => emit('update:pattern', value),
})

const multilineModel = computed({
  get: () => props.multiline,
  set: (value: boolean) => emit('update:multiline', !!value),
})

function checkUnsupportedRegex(pat?: string): boolean {
  if (!pat) return false
  return /\(\?[<>=!]/.test(pat)
}
</script>
