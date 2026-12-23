<script setup lang="ts">
import { computed } from 'vue'
import { cn } from '@/shared/utils/cn'

interface DiffLine { type: 'equal' | 'add' | 'remove'; oldLine?: number; newLine?: number; content: string }
const props = withDefaults(defineProps<{
  lines?: DiffLine[]
  before?: string
  after?: string
  class?: string
}>(), { lines: undefined, before: '', after: '', class: '' })

// Linear-space LCS reconstruction avoids allocating a quadratic matrix for configs.
function lengths(left: string[], right: string[]): number[] {
  let previous = new Array<number>(right.length + 1).fill(0)
  for (const line of left) {
    const current = new Array<number>(right.length + 1).fill(0)
    for (let index = 1; index <= right.length; index++) {
      current[index] = line === right[index - 1] ? (previous[index - 1] ?? 0) + 1 : Math.max(previous[index] ?? 0, current[index - 1] ?? 0)
    }
    previous = current
  }
  return previous
}
function common(left: string[], right: string[]): string[] {
  if (!left.length || !right.length) return []
  if (left.length === 1) return right.includes(left[0] ?? '') ? [left[0] ?? ''] : []
  const middle = Math.floor(left.length / 2)
  const prefix = lengths(left.slice(0, middle), right)
  const suffix = lengths(left.slice(middle).reverse(), [...right].reverse())
  let split = 0
  let best = -1
  for (let index = 0; index <= right.length; index++) {
    const score = (prefix[index] ?? 0) + (suffix[right.length - index] ?? 0)
    if (score > best) { best = score; split = index }
  }
  return [...common(left.slice(0, middle), right.slice(0, split)), ...common(left.slice(middle), right.slice(split))]
}
const displayLines = computed<DiffLine[]>(() => {
  if (props.lines !== undefined) return props.lines
  const split = (value: string): string[] => value === '' ? [] : value.replace(/\r\n/g, '\n').split('\n')
  const before = split(props.before)
  const after = split(props.after)
  const result: DiffLine[] = []
  let oldIndex = 0
  let newIndex = 0
  for (const content of common(before, after)) {
    while (oldIndex < before.length && before[oldIndex] !== content) result.push({ type: 'remove', oldLine: oldIndex + 1, content: before[oldIndex++] ?? '' })
    while (newIndex < after.length && after[newIndex] !== content) result.push({ type: 'add', newLine: newIndex + 1, content: after[newIndex++] ?? '' })
    result.push({ type: 'equal', oldLine: ++oldIndex, newLine: ++newIndex, content })
  }
  while (oldIndex < before.length) result.push({ type: 'remove', oldLine: oldIndex + 1, content: before[oldIndex++] ?? '' })
  while (newIndex < after.length) result.push({ type: 'add', newLine: newIndex + 1, content: after[newIndex++] ?? '' })
  return result
})
const colors = { equal: 'text-foreground', add: 'bg-success-bg text-success', remove: 'bg-error-bg text-destructive' }
const markers = { equal: ' ', add: '+', remove: '-' }
</script>

<template>
  <div role="region" aria-label="代码差异" tabindex="0" :class="cn('overflow-auto rounded-md border border-border bg-background font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring', props.class)">
    <p v-if="!displayLines.length" class="p-4 text-center text-muted-foreground">无差异内容</p>
    <table v-else class="w-full border-collapse" aria-label="逐行差异">
      <thead class="sr-only"><tr><th>旧行号</th><th>新行号</th><th>变更</th><th>内容</th></tr></thead>
      <tbody>
        <tr v-for="(line, index) in displayLines" :key="index" :data-type="line.type" :class="colors[line.type]">
          <td class="w-10 select-none border-r border-border px-2 text-right align-top text-muted-foreground">{{ line.oldLine }}</td>
          <td class="w-10 select-none border-r border-border px-2 text-right align-top text-muted-foreground">{{ line.newLine }}</td>
          <td class="w-6 select-none px-2 align-top" :aria-label="line.type === 'add' ? '新增' : line.type === 'remove' ? '删除' : '未变更'">{{ markers[line.type] }}</td>
          <td class="whitespace-pre px-2 leading-6">{{ line.content }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
