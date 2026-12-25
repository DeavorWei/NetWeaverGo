<template>
  <div class="col-span-5 flex min-h-0 flex-col rounded-xl border border-border bg-card p-4 shadow-card">
    <div class="flex items-center justify-between border-b border-border pb-3">
      <span class="text-sm font-medium text-foreground">模板列表 ({{ templates.length }})</span>
      <Button variant="ghost" size="sm" @click="$emit('refresh')">
        <RefreshCw class="size-3.5" aria-hidden="true" />
        刷新
      </Button>
    </div>
    <div class="mt-2 flex-1 space-y-2 overflow-y-auto pr-1">
      <div
        v-for="tpl in templateItems"
        :key="tpl.id || tpl.commandKey"
        @click="$emit('select', tpl)"
        :class="[
          'cursor-pointer rounded border p-3 transition-colors',
          selectedId === tpl.id
            ? 'border-primary/50 bg-primary/10'
            : 'border-border bg-background/50 hover:border-muted-foreground/40'
        ]"
      >
        <div class="flex items-center justify-between">
          <span class="font-mono text-sm font-medium text-foreground">{{ tpl.commandKey }}</span>
          <div class="flex items-center gap-1.5">
            <Badge class="font-mono text-xs" :class="engineBadgeClass(tpl.engine)">
              {{ tpl.engine }}
            </Badge>
            <Badge v-if="tpl.source" class="border-primary/20 bg-primary/10 text-[10px] text-primary">
              {{ sourceLabel(tpl.source) }}
            </Badge>
            <span v-if="tpl.enabled" class="inline-flex items-center gap-1 text-xs text-success">
              <CircleCheck class="size-3" aria-hidden="true" />
              启用
            </span>
            <span v-else class="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Circle class="size-3" aria-hidden="true" />
              停用
            </span>
          </div>
        </div>
        <div class="mt-1 truncate text-xs text-muted-foreground">
          {{ tpl.description || '无描述' }}
        </div>
        <div v-if="appliesToText(tpl.appliesTo)" class="mt-1 truncate font-mono text-[11px] text-primary">
          <span class="inline-flex max-w-full items-center gap-1 rounded border border-primary/20 bg-primary/10 px-1.5 py-0.5">
            <Target class="size-3 shrink-0" aria-hidden="true" />
            <span class="truncate">{{ appliesToText(tpl.appliesTo) }}</span>
          </span>
        </div>
        <div class="mt-2 flex items-center justify-between border-t border-border/50 pt-2 text-xs">
          <span class="font-mono text-[11px] text-muted-foreground/60">rev.{{ tpl.revision ?? '-' }}</span>
          <div class="flex gap-2">
            <Button variant="ghost" size="sm" class="text-primary" @click.stop="$emit('edit', tpl)">
              <Pencil class="size-3.5" aria-hidden="true" />
              编辑
            </Button>
            <Button variant="ghost" size="sm" class="text-destructive hover:bg-destructive/10 hover:text-destructive" @click.stop="$emit('delete', tpl)">
              <Trash2 class="size-3.5" aria-hidden="true" />
              删除
            </Button>
          </div>
        </div>
      </div>
      <EmptyState
        v-if="templates.length === 0"
        title="当前厂商暂无自定义模板"
        description="采集时将采用系统内置模板。"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Circle, CircleCheck, Pencil, RefreshCw, Target, Trash2 } from '@lucide/vue'
import { Badge, Button, EmptyState } from '@/shared/components/ui'
import type { UserParseTemplateVO } from '@/services/parseTemplateApi'

type TemplateListItem = UserParseTemplateVO & {
  id?: number | null
  commandKey?: string
  engine?: string | null
  source?: string | null
  enabled?: boolean
  description?: string | null
  appliesTo?: { models?: string[]; versions?: string[] } | null
  revision?: number | string | null
}

const props = defineProps<{
  templates: UserParseTemplateVO[]
  selectedId?: number | null
}>()

defineEmits<{
  (e: 'refresh'): void
  (e: 'select', tpl: UserParseTemplateVO): void
  (e: 'edit', tpl: UserParseTemplateVO): void
  (e: 'delete', tpl: UserParseTemplateVO): void
}>()

const templateItems = computed(() => props.templates as TemplateListItem[])

function engineBadgeClass(engine?: string | null): string {
  switch (engine) {
    case 'tree': return 'border-success/20 bg-success/10 text-success'
    case 'aggregate': return 'border-warning/20 bg-warning/10 text-warning'
    default: return 'border-primary/20 bg-primary/10 text-primary'
  }
}

function sourceLabel(source?: string | null): string {
  switch (source) {
    case 'builtin': return '内置'
    case 'override': return '覆盖内置'
    case 'user': return '自定义'
    default: return source ?? ''
  }
}

function appliesToText(appliesTo?: { models?: string[]; versions?: string[] } | null): string {
  if (!appliesTo) return ''
  const parts: string[] = []
  if (appliesTo.models && appliesTo.models.length > 0) parts.push(`款型: ${appliesTo.models.join(', ')}`)
  if (appliesTo.versions && appliesTo.versions.length > 0) parts.push(`版本: ${appliesTo.versions.join(', ')}`)
  return parts.join(' | ')
}
</script>
