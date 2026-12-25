<script setup lang="ts">
import { HelpCircle, Plus, Terminal, Trash2 } from '@lucide/vue'
import { Badge, Button, Input, Switch, Textarea } from '@/shared/components/ui'
import type { VarInput } from '../../services/api'

const variables = defineModel<VarInput[]>('variables', { required: true })
const ipBindingEnabled = defineModel<boolean>('ipBindingEnabled', {
  default: false,
})

const emit = defineEmits<{
  addVariable: []
  removeVariable: [index: number]
  expandSyntax: [variable: VarInput]
  showSyntaxHelp: []
}>()
</script>

<template>
  <div class="flex min-h-[320px] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card md:h-full md:min-h-0">
    <div class="card-header">
      <h2 class="card-header-title">
        <Terminal class="size-4 text-info" aria-hidden="true" />
        变量映射
        <button
          type="button"
          class="ml-1 inline-flex cursor-help items-center text-muted-foreground transition-colors hover:text-accent"
          title="语法说明"
          aria-label="语法说明"
          @click="emit('showSyntaxHelp')"
        >
          <HelpCircle class="size-3.5" aria-hidden="true" />
        </button>
      </h2>
      <Button variant="outline" size="sm" @click="emit('addVariable')">
        <Plus class="size-3.5 text-accent" aria-hidden="true" />
        添加变量
      </Button>
    </div>

    <div class="scrollbar-custom flex-1 space-y-3 overflow-y-auto p-3.5">
      <div
        v-for="(v, index) in variables"
        :key="index"
        class="flex flex-col overflow-hidden rounded-lg border bg-muted/30 transition-colors"
        :class="
          ipBindingEnabled && index === 0
            ? 'border-warning/40 ring-1 ring-warning/20'
            : 'border-border hover:border-text-muted/40'
        "
      >
        <div class="flex items-center justify-between gap-2 border-b border-border/80 bg-bg-tertiary/40 px-2.5 py-2">
          <div class="flex min-w-0 items-center gap-2">
            <Input
              :model-value="v.name"
              size="sm"
              :class="ipBindingEnabled && index === 0 ? 'w-36 font-mono text-center tracking-wider font-bold text-warning' : 'w-36 font-mono text-center tracking-wider'"
              :readonly="ipBindingEnabled && index === 0"
              @update:model-value="(val) => {
                const newVars = [...variables]
                newVars[index] = {
                  name: String(val),
                  valueString: variables[index]!.valueString,
                }
                variables = newVars
              }"
            />
            <div v-if="index === 0" class="flex shrink-0 items-center gap-1.5">
              <Switch v-model="ipBindingEnabled" aria-label="启用 IP 绑定" />
              <Badge v-if="ipBindingEnabled" size="sm" variant="warning">IP绑定</Badge>
            </div>
          </div>

          <Button
            variant="ghost"
            size="icon"
            class="size-6 shrink-0 text-muted-foreground hover:bg-error-bg hover:text-destructive"
            title="删除变量"
            aria-label="删除变量"
            :disabled="ipBindingEnabled && index === 0"
            @click="emit('removeVariable', index)"
          >
            <Trash2 class="size-3.5" aria-hidden="true" />
          </Button>
        </div>

        <Textarea
          :model-value="v.valueString"
          :rows="2"
          class="min-h-16 rounded-none border-0 bg-transparent font-mono text-xs focus-visible:ring-0"
          :placeholder="
            ipBindingEnabled && index === 0
              ? '192.168.1.1, 192.168.1.2, ...'
              : index === 0
                ? '1, 2, 3...'
                : index === 1
                  ? '1-3'
                  : index === 2
                    ? 'vlan10-13'
                    : index === 3
                      ? '192.168.1.1-3'
                      : '...'
          "
          spellcheck="false"
          @update:model-value="(val) => {
            const newVars = [...variables]
            newVars[index] = {
              name: variables[index]!.name,
              valueString: val,
            }
            variables = newVars
          }"
          @blur="emit('expandSyntax', v)"
        />
      </div>
    </div>
  </div>
</template>
