<script setup lang="ts">
import { computed } from 'vue'
import type { TracertConfig } from '@/bindings/github.com/NetWeaverGo/core/internal/icmp/models'
import { Button, Dialog, Input, Switch } from '@/shared/components/ui'

interface Props {
  show: boolean
  target: string
  config: TracertConfig
  continuous: boolean
  disabled: boolean
}

const props = defineProps<Props>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  'update:target': [value: string]
  'update:config': [value: TracertConfig]
  'update:continuous': [value: boolean]
  confirm: []
}>()

const dialogOpen = computed({
  get: () => props.show,
  set: (value: boolean) => emit('update:show', value),
})

const handleConfirm = () => {
  emit('confirm')
  emit('update:show', false)
}

const handleCancel = () => {
  emit('update:show', false)
}

const updateConfig = <K extends keyof TracertConfig>(key: K, value: TracertConfig[K]) => {
  emit('update:config', { ...props.config, [key]: value })
}
</script>

<template>
  <Dialog
    v-model:open="dialogOpen"
    title="Tracert 探测设置"
    size="md"
  >
    <div class="space-y-4">
      <div class="space-y-1.5">
        <label class="block text-xs font-semibold text-foreground">目标地址</label>
        <Input
          :model-value="target"
          :disabled="disabled"
          clearable
          placeholder="输入 IP 地址或域名，如: 8.8.8.8 或 www.example.com"
          class="font-mono"
          @update:model-value="emit('update:target', String($event))"
        />
      </div>

      <div class="space-y-3 border-t border-border/70 pt-3.5">
        <div class="text-xs font-semibold text-foreground">探测参数</div>
        <div class="grid grid-cols-2 gap-x-4 gap-y-3">
          <div class="space-y-1">
            <label class="block text-xs text-text-secondary">最大跳数 (1-255)</label>
            <Input
              type="number"
              size="sm"
              :min="1"
              :max="255"
              :disabled="disabled"
              :model-value="config.maxHops"
              @update:model-value="updateConfig('maxHops', Number($event))"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs text-text-secondary">超时 (ms)</label>
            <Input
              type="number"
              size="sm"
              :min="500"
              :max="30000"
              :disabled="disabled"
              :model-value="config.timeout"
              @update:model-value="updateConfig('timeout', Number($event))"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs text-text-secondary">包大小 (bytes)</label>
            <Input
              type="number"
              size="sm"
              :min="1"
              :max="65500"
              :disabled="disabled"
              :model-value="config.dataSize"
              @update:model-value="updateConfig('dataSize', Number($event))"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs text-text-secondary">探测间隔 (ms)</label>
            <Input
              type="number"
              size="sm"
              :min="1"
              :max="60000"
              :disabled="disabled"
              :model-value="config.interval"
              @update:model-value="updateConfig('interval', Number($event))"
            />
          </div>
          <div v-show="!continuous" class="space-y-1">
            <label class="block text-xs text-text-secondary">探测次数</label>
            <Input
              type="number"
              size="sm"
              :min="1"
              :max="1000000"
              :disabled="disabled"
              :model-value="config.count"
              @update:model-value="updateConfig('count', Number($event))"
            />
          </div>
          <div class="flex h-[52px] items-end">
            <div class="flex h-8 w-full items-center justify-between rounded-lg border border-border/80 bg-muted/20 px-3">
              <span class="text-xs text-foreground">持续探测</span>
              <Switch
                :model-value="continuous"
                :disabled="disabled"
                @update:model-value="emit('update:continuous', Boolean($event))"
              />
            </div>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <Button variant="outline" @click="handleCancel">取消</Button>
      <Button variant="default" @click="handleConfirm">确认</Button>
    </template>
  </Dialog>
</template>
