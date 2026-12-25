<template>
  <div class="col-span-7 flex min-h-0 flex-col rounded-xl border border-border bg-card p-4 shadow-card">
    <div class="flex items-center justify-between pb-3 border-b border-border">
      <div class="flex items-center gap-2">
        <span class="font-medium text-sm text-text-primary">回显测试面板 (Echo Test Pane)</span>
        <span v-if="selectedTpl" class="text-xs text-text-muted">
          当前载入: <Badge size="sm" class="font-mono">{{ selectedTpl.commandKey }}</Badge>
          ({{ selectedTpl.engine }})
        </span>
      </div>
      <Button variant="default" size="sm" :loading="testing" :disabled="testing" @click="$emit('run', raw)">
        <Play :size="14" aria-hidden="true" />
        运行解析测试
      </Button>
    </div>

    <div class="grid grid-rows-2 gap-3 flex-1 min-h-0 mt-3">
      <div class="flex flex-col min-h-0">
        <div class="text-xs text-text-muted mb-1 flex justify-between items-center">
          <span>原始 CLI 回显文本 (Raw Echo)</span>
          <span class="text-text-muted/60 text-[11px]">粘贴设备真实回显进行验证</span>
        </div>
        <Textarea
          v-model="raw"
          class="flex-1 min-h-0 w-full resize-none font-mono text-xs"
          placeholder="在此粘贴设备的命令原始回显文本，例如 display device、display interface 等..."
        />
      </div>

      <div class="flex flex-col min-h-0 border border-border rounded bg-bg-primary p-3">
        <div class="flex items-center justify-between pb-2 border-b border-border/50 text-xs">
          <div class="flex flex-wrap items-center gap-3">
            <span class="font-medium text-text-primary">
              解析结果
              <Badge v-if="result && result.success" size="sm" class="font-mono">
                ({{ result.count }} 行)
              </Badge>
            </span>
            <div role="group" aria-label="解析结果视图" class="flex flex-wrap items-center gap-1">
              <Button
                v-for="mode in viewModes"
                :key="mode.value"
                :variant="viewMode === mode.value ? 'default' : 'ghost'"
                size="sm"
                :aria-pressed="viewMode === mode.value"
                @click="viewMode !== mode.value && $emit('update:viewMode', mode.value)"
              >
                <component :is="mode.icon" :size="14" aria-hidden="true" />
                {{ mode.label }}
              </Button>
            </div>
          </div>
        </div>

        <Alert v-if="result?.error" variant="destructive" :title="result.error" class="mt-2 shrink-0" />

        <div class="flex-1 overflow-auto mt-2">
          <!-- 表格视图 -->
          <table v-if="viewMode === 'table' && result && result.results.length > 0" class="w-full text-xs text-left border-collapse">
            <thead>
              <tr class="bg-bg-secondary/60 text-text-muted border-b border-border font-mono">
                <th class="p-1.5 w-10 text-center">#</th>
                <th v-for="col in columns" :key="col" class="p-1.5 font-medium">{{ col }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, idx) in result.results" :key="idx" class="border-b border-border/30 hover:bg-bg-hover/50 font-mono">
                <td class="p-1.5 text-center text-text-muted/60">{{ idx + 1 }}</td>
                <td v-for="col in columns" :key="col" class="p-1.5 text-text-primary">
                  {{ row[col] !== undefined && row[col] !== '' ? row[col] : '-' }}
                </td>
              </tr>
            </tbody>
          </table>

          <!-- 树状折叠视图 -->
          <div v-else-if="viewMode === 'tree' && result && result.results.length > 0" class="space-y-2 p-1">
            <Card v-for="(row, idx) in result.results" :key="idx" :padded="false" class="overflow-hidden">
              <details class="group">
                <summary class="flex cursor-pointer list-none items-center gap-2 p-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border [&::-webkit-details-marker]:hidden">
                  <ChevronRight :size="14" class="shrink-0 text-text-muted transition-transform group-open:rotate-90" aria-hidden="true" />
                  <Badge size="sm" class="font-bold">#{{ idx + 1 }}</Badge>
                  <span class="text-text-primary font-medium">{{ rowPrimarySummary(row) }}</span>
                  <span class="text-text-muted text-[11px]">({{ Object.keys(row).length }} 字段)</span>
                </summary>
                <div class="grid grid-cols-2 gap-2 p-2 bg-bg-secondary/40 rounded text-xs font-mono">
                  <div v-for="(val, key) in row" :key="key" class="flex items-center justify-between border-b border-border/20 py-1">
                    <span class="text-text-muted">{{ key }}:</span>
                    <span class="text-text-primary font-semibold">{{ val || '-' }}</span>
                  </div>
                </div>
              </details>
            </Card>
          </div>

          <!-- JSON 格式化视图 -->
          <pre
            v-else-if="viewMode === 'json' && result && result.results.length > 0"
            class="h-full bg-bg-secondary/60 p-3 rounded text-xs font-mono overflow-auto text-text-primary select-text"
          >{{ JSON.stringify(result.results, null, 2) }}</pre>

          <!-- 匹配高亮视图 -->
          <div v-else-if="viewMode === 'highlight'" class="text-xs font-mono">
            <EmptyState
              v-if="!result || !result.matches || result.matches.length === 0"
              title="暂无匹配区间"
              description="当前模板未产出命中区间（regex/aggregate 引擎或无匹配）。"
              class="py-8"
            />
            <pre v-else class="whitespace-pre-wrap break-all leading-relaxed"><span
                v-for="(seg, i) in highlightSegments"
                :key="i"
                :class="seg.hit ? 'bg-bg-hover text-text-primary rounded px-0.5 font-semibold ring-1 ring-border' : 'text-text-secondary'"
              >{{ seg.text }}</span></pre>
          </div>

          <!-- 空状态 -->
          <EmptyState
            v-else-if="!testing && (!result || result.results.length === 0)"
            title="暂无解析结果"
            description="点击上方&quot;运行解析测试&quot;查看解析结果。"
            class="h-full"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { ChevronRight, FileJson, Highlighter, ListTree, Play, Table2 } from '@lucide/vue'
import { Alert, Badge, Button, Card, EmptyState, Textarea } from '@/shared/components/ui'
import type { UserParseTemplateVO, TestParseTemplateResult } from '@/services/parseTemplateApi'

const props = defineProps<{
  selectedTpl: UserParseTemplateVO | null
  result: TestParseTemplateResult | null
  testing: boolean
  columns: string[]
  viewMode: 'table' | 'tree' | 'json' | 'highlight'
}>()

defineEmits<{
  (e: 'run', raw: string): void
  (e: 'update:viewMode', mode: 'table' | 'tree' | 'json' | 'highlight'): void
}>()

const raw = defineModel<string>('raw', { default: '' })

const viewModes = [
  { value: 'table', label: '表格', icon: Table2 },
  { value: 'tree', label: '树状', icon: ListTree },
  { value: 'json', label: 'JSON', icon: FileJson },
  { value: 'highlight', label: '高亮', icon: Highlighter },
] as const

const highlightSegments = computed(() => {
  const text = raw.value
  const matches = props.result?.matches ?? []
  if (!text || matches.length === 0) return [{ text, hit: false }]
  const segs: { text: string; hit: boolean }[] = []
  let cursor = 0
  for (const m of matches) {
    if (m.start < cursor || m.start > text.length) continue
    if (m.start > cursor) segs.push({ text: text.slice(cursor, m.start), hit: false })
    segs.push({ text: text.slice(m.start, Math.min(m.end, text.length)), hit: true })
    cursor = Math.max(cursor, m.end)
  }
  if (cursor < text.length) segs.push({ text: text.slice(cursor), hit: false })
  return segs
})

function rowPrimarySummary(row: Record<string, unknown>) {
  const keys = Object.keys(row)
  const first = keys[0]
  if (!first) return '(空)'
  const second = keys[1]
  return row[first] || (second ? row[second] : '') || JSON.stringify(row).slice(0, 40)
}
</script>
