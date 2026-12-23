<template>
  <div class="border border-border rounded p-3 bg-bg-secondary/40 mb-3">
    <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
      <div class="flex flex-wrap items-center gap-3">
        <span class="font-medium text-xs text-text-primary">规则树规则定义 (Tree Rules)</span>
        <div class="flex items-center gap-1.5">
          <span class="text-xs text-text-muted">拍平最大深度 (MaxLevel):</span>
          <Input
            v-model="maxLevelInput"
            placeholder="0"
            size="sm"
            class="w-20"
            aria-label="拍平最大深度，0 至 10"
          />
          <span class="text-[11px] text-text-muted">(0 为不限深度)</span>
        </div>
      </div>
      <Button variant="ghost" size="sm" @click="emit('add')">
        <Plus class="size-3.5" aria-hidden="true" />
        添加规则项
      </Button>
    </div>

    <div class="max-h-[260px] overflow-auto rounded border border-border">
      <table v-if="rules.length" class="w-full min-w-[880px] border-collapse text-xs text-text-primary">
        <thead class="sticky top-0 z-10 bg-bg-secondary">
          <tr class="border-b border-border text-left text-text-muted">
            <th scope="col" class="min-w-[95px] border-r border-border px-2 py-2 font-medium">字段名</th>
            <th scope="col" class="min-w-[85px] border-r border-border px-2 py-2 font-medium">父字段</th>
            <th scope="col" class="w-[55px] border-r border-border px-2 py-2 text-center font-medium">列表?</th>
            <th scope="col" class="min-w-[135px] border-r border-border px-2 py-2 font-medium">分块正则 (SplitRegex)</th>
            <th scope="col" class="min-w-[135px] border-r border-border px-2 py-2 font-medium">取值正则 (ParseRegex)</th>
            <th scope="col" class="w-[70px] border-r border-border px-2 py-2 text-center font-medium">组号</th>
            <th scope="col" class="w-[55px] border-r border-border px-2 py-2 text-center font-medium">输出?</th>
            <th scope="col" class="min-w-[70px] border-r border-border px-2 py-2 font-medium">默认值</th>
            <th scope="col" class="w-[180px] px-2 py-2 text-center font-medium">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, index) in rules" :key="index" class="border-b border-border last:border-b-0 hover:bg-bg-secondary/50">
            <td class="border-r border-border p-1.5 align-top">
              <Input v-model="row.parseItem" size="sm" placeholder="如 slot" />
            </td>
            <td class="border-r border-border p-1.5 align-top">
              <Input v-model="row.parentItem" size="sm" placeholder="空为根" />
            </td>
            <td class="border-r border-border p-1.5 text-center">
              <div class="flex justify-center"><Checkbox v-model="row.isList" aria-label="列表" /></div>
            </td>
            <td class="border-r border-border p-1.5 align-top">
              <Input v-model="row.splitRegex" size="sm" placeholder="如 (?m)^Slot\s+(\d+):" />
              <div v-if="checkUnsupportedRegex(row.splitRegex)" class="mt-1 flex items-center gap-1 text-[10px] text-amber-400">
                <TriangleAlert class="size-3 shrink-0" aria-hidden="true" />
                包含不支持的前瞻/后顾
              </div>
            </td>
            <td class="border-r border-border p-1.5 align-top">
              <Input v-model="row.parseRegex" size="sm" placeholder="如 Type:\s*(\S+)" />
              <div v-if="checkUnsupportedRegex(row.parseRegex)" class="mt-1 flex items-center gap-1 text-[10px] text-amber-400">
                <TriangleAlert class="size-3 shrink-0" aria-hidden="true" />
                包含不支持的前瞻/后顾
              </div>
            </td>
            <td class="border-r border-border p-1.5 align-top">
              <Input
                :model-value="String(row.groupIndex ?? '')"
                placeholder="1"
                size="sm"
                class="w-full"
                aria-label="捕获组号，1 至 9"
                @update:model-value="updateGroupIndex(row, $event)"
              />
            </td>
            <td class="border-r border-border p-1.5 text-center">
              <div class="flex justify-center"><Checkbox v-model="row.isOutput" aria-label="输出" /></div>
            </td>
            <td class="border-r border-border p-1.5 align-top">
              <Input v-model="row.defaultValue" size="sm" placeholder="空或N/A" />
            </td>
            <td class="p-1.5">
              <div class="flex items-center justify-center gap-1 whitespace-nowrap">
                <Button variant="ghost" size="sm" :disabled="index === 0" @click="emit('move', index, -1)">
                  <ArrowUp class="size-3.5" aria-hidden="true" />
                  上移
                </Button>
                <Button variant="ghost" size="sm" :disabled="index === rules.length - 1" @click="emit('move', index, 1)">
                  <ArrowDown class="size-3.5" aria-hidden="true" />
                  下移
                </Button>
                <Button variant="ghost" size="sm" class="text-red-400 hover:text-red-300" @click="emit('remove', index)">
                  <Trash2 class="size-3.5" aria-hidden="true" />
                  删
                </Button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      <EmptyState v-else title="暂无规则" description="点击“添加规则项”开始定义规则" />
    </div>

    <div class="mt-2 flex items-start gap-1 text-[11px] text-text-muted">
      <Lightbulb class="mt-0.5 size-3 shrink-0" aria-hidden="true" />
      <span>规则说明：分块正则 (SplitRegex) 匹配各块头；取值正则 (ParseRegex) 匹配属性；组号指定抽取第几捕获组（缺省 1）；Go RE2 建议使用 <code class="text-amber-300">(?m)</code> 开启多行，不支持正向/负向预查。</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { ArrowDown, ArrowUp, Lightbulb, Plus, Trash2, TriangleAlert } from '@lucide/vue'
import { Button, Checkbox, EmptyState, Input } from '@/shared/components/ui'
import type { TreeRule } from '@/services/parseTemplateApi'

const props = defineProps<{
  rules: TreeRule[]
  maxLevel: number
}>()

const emit = defineEmits<{
  (e: 'update:maxLevel', v: number): void
  (e: 'add'): void
  (e: 'remove', index: number): void
  // delta = -1 上移 / 1 下移；父组件负责重排数组并同步 order 字段
  (e: 'move', index: number, delta: -1 | 1): void
}>()

type NumericInputValue = string | number | null | undefined

const maxLevelInput = computed({
  get: () => String(props.maxLevel),
  set: (value: NumericInputValue) => emit('update:maxLevel', clampNumber(value, 0, 10, 0)),
})

function clampNumber(value: NumericInputValue, min: number, max: number, fallback: number): number {
  const numberValue = Number(value)
  return Number.isFinite(numberValue) ? Math.min(max, Math.max(min, numberValue)) : fallback
}

function updateGroupIndex(rule: TreeRule, value: NumericInputValue): void {
  rule.groupIndex = clampNumber(value, 1, 9, 1)
}

function checkUnsupportedRegex(pat?: string): boolean {
  if (!pat) return false
  return /\(\?[<>=!]/.test(pat)
}
</script>
