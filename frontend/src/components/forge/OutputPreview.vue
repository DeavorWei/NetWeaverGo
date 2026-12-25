<script setup lang="ts">
import { Check, Code2, Copy, Download, Files, Play, Terminal } from '@lucide/vue'
import { Badge, Button, Tooltip } from '@/shared/components/ui'

defineProps<{
  outputBlocks: string[]
  isBuilding: boolean
  ipBindingEnabled: boolean
  isCopied: boolean
}>()

const emit = defineEmits<{
  sendCommand: []
  sendTask: []
  downloadAll: []
  downloadSplit: []
  copyAll: []
}>()
</script>

<template>
  <div class="relative flex min-h-[320px] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card md:h-full md:min-h-0">
    <div class="card-header">
      <h2 class="card-header-title shrink-0">
        <Code2 class="size-4 text-success" aria-hidden="true" />
        生成预览
        <Badge size="sm" variant="info" class="ml-1 font-mono tabular-nums">
          {{ outputBlocks.length }} blocks
        </Badge>
        <span v-if="isBuilding" class="ml-1 text-xs font-normal text-muted-foreground animate-pulse">
          构建中...
        </span>
      </h2>

      <!-- 功能按钮区 -->
      <div v-if="outputBlocks.length > 0" class="flex items-center gap-1">
        <Tooltip v-if="ipBindingEnabled" content="发送到任务执行">
          <Button variant="outline" size="icon" class="size-7 text-warning hover:text-warning" aria-label="发送到任务执行" @click="emit('sendTask')">
            <Play class="size-3.5" aria-hidden="true" />
          </Button>
        </Tooltip>
        <Tooltip content="发送到命令管理">
          <Button variant="outline" size="icon" class="size-7 text-success hover:text-success" aria-label="发送到命令管理" @click="emit('sendCommand')">
            <Terminal class="size-3.5" aria-hidden="true" />
          </Button>
        </Tooltip>
        <Tooltip content="分块下载">
          <Button variant="outline" size="icon" class="size-7 text-accent hover:text-accent" aria-label="分块下载" @click="emit('downloadSplit')">
            <Files class="size-3.5" aria-hidden="true" />
          </Button>
        </Tooltip>
        <Tooltip content="合并下载">
          <Button variant="outline" size="icon" class="size-7 text-info hover:text-info" aria-label="合并下载" @click="emit('downloadAll')">
            <Download class="size-3.5" aria-hidden="true" />
          </Button>
        </Tooltip>
        <Tooltip :content="isCopied ? '已复制' : '复制全部'">
          <Button
            :variant="isCopied ? 'secondary' : 'default'"
            size="icon"
            :class="isCopied ? 'size-7 bg-success text-white hover:bg-success/90' : 'size-7'"
            aria-label="复制全部"
            @click="emit('copyAll')"
          >
            <Check v-if="isCopied" class="size-3.5" aria-hidden="true" />
            <Copy v-else class="size-3.5" aria-hidden="true" />
          </Button>
        </Tooltip>
      </div>
    </div>

    <div class="scrollbar-custom flex-1 overflow-y-auto p-4">
      <template v-if="outputBlocks.length > 0">
        <div
          v-for="(block, idx) in outputBlocks"
          :key="idx"
          class="mb-3 whitespace-pre-wrap rounded-lg border border-border bg-muted/50 p-3 font-mono text-xs text-foreground last:mb-0"
        >
          {{ block }}
        </div>
      </template>
      <div v-else class="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
        <Code2 class="size-8 opacity-40" aria-hidden="true" />
        <span class="text-xs">配置等待生成...</span>
      </div>
    </div>
  </div>
</template>
