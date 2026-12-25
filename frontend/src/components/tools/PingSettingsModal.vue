<script setup lang="ts">
import { computed, ref } from 'vue'
import { Check, Loader2, Users, X } from '@lucide/vue'
import type { PingConfig } from '@/bindings/github.com/NetWeaverGo/core/internal/icmp/models'
import * as PingService from '@/bindings/github.com/NetWeaverGo/core/internal/ui/pingservice'
import { Alert, Button, Dialog, Input, Switch, Textarea } from '@/shared/components/ui'
import { getLogger } from '@/utils/logger'

const logger = getLogger()

const RECOMMENDED_MAX_SIZE = 8000
const MTU_LIMIT = 1472

interface Props {
  show: boolean
  targetInput: string
  config: PingConfig
  resolveHostName: boolean
  enableRealtime: boolean
  realtimeThrottle: number
  disabled: boolean
}

const props = defineProps<Props>()

const emit = defineEmits<{
  'update:show': [value: boolean]
  'update:targetInput': [value: string]
  'update:config': [value: PingConfig]
  'update:resolveHostName': [value: boolean]
  'update:enableRealtime': [value: boolean]
  'update:realtimeThrottle': [value: number]
  confirm: []
  importDevices: []
}>()

const dialogOpen = computed({
  get: () => props.show,
  set: (value: boolean) => emit('update:show', value),
})

const expandStatus = ref<'idle' | 'expanding' | 'done' | 'error'>('idle')
const expandMessage = ref('')

const dataSizeWarning = computed(() => {
  const size = props.config.DataSize
  if (size > RECOMMENDED_MAX_SIZE) {
    return {
      variant: 'destructive' as const,
      message: `数据包大小超过推荐值 ${RECOMMENDED_MAX_SIZE} 字节，可能因 MTU 限制或系统资源不足而失败`,
    }
  } else if (size > MTU_LIMIT) {
    return {
      variant: 'warning' as const,
      message: `数据包大小超过 ${MTU_LIMIT} 字节，需要 IP 分片，可能在某些网络环境下失败`,
    }
  }
  return null
})

const concurrencyWarning = computed(() => {
  const concurrency = props.config.Concurrency
  if (concurrency > 256) {
    return `高并发设置 (${concurrency})，可能影响系统稳定性或触发网络设备防护`
  }
  return null
})

const handleTargetBlur = async () => {
  const input = props.targetInput.trim()
  if (!input) return

  const hasSyntaxSugar = /[-~/,]/.test(input)
  if (!hasSyntaxSugar) return

  expandStatus.value = 'expanding'
  try {
    const result = await PingService.ExpandPingTargets(input)
    if (result && result.ips && result.ips.length > 0) {
      emit('update:targetInput', result.ips.join('\n'))
      expandStatus.value = 'done'
      expandMessage.value = result.message || `已展开为 ${result.count} 个 IP`
    } else {
      expandStatus.value = 'error'
      expandMessage.value = result?.message || '无法展开'
    }
  } catch (err) {
    expandStatus.value = 'error'
    expandMessage.value = '展开失败'
    logger.error('ExpandPingTargets failed', 'PingSettingsModal', err)
  }
}

const handleConfirm = () => {
  emit('confirm')
  emit('update:show', false)
}

const handleCancel = () => {
  emit('update:show', false)
}

const updateConfig = <K extends keyof PingConfig>(key: K, value: PingConfig[K]) => {
  emit('update:config', { ...props.config, [key]: value })
}
</script>

<template>
  <Dialog
    v-model:open="dialogOpen"
    title="Ping 检测设置"
    size="md"
    class="h-[80vh]"
    body-class="flex flex-col overflow-hidden"
  >
    <div class="flex min-h-0 flex-1 flex-col gap-4">
      <!-- 目标输入 -->
      <div class="flex min-h-0 flex-1 flex-col gap-2">
        <div class="flex shrink-0 items-center justify-between gap-2">
          <label class="text-xs font-semibold text-foreground">目标地址</label>
          <Button
            variant="outline"
            size="sm"
            :disabled="disabled"
            @click="emit('importDevices')"
          >
            <Users class="size-3.5" aria-hidden="true" />
            导入设备
          </Button>
        </div>
        <Textarea
          :model-value="targetInput"
          :disabled="disabled"
          placeholder="支持单个 IP、CIDR (192.168.1.0/24)、范围 (192.168.1.1-100) 或逗号分隔；失焦自动展开"
          class="min-h-0 flex-1 resize-none font-mono text-xs"
          @update:model-value="emit('update:targetInput', $event)"
          @blur="handleTargetBlur"
        />
        <div
          v-if="expandStatus !== 'idle'"
          class="flex shrink-0 items-center gap-1.5 text-[11px]"
          :class="{
            'text-muted-foreground': expandStatus === 'expanding',
            'text-success': expandStatus === 'done',
            'text-error': expandStatus === 'error',
          }"
        >
          <Loader2 v-if="expandStatus === 'expanding'" class="size-3 animate-spin" aria-hidden="true" />
          <Check v-else-if="expandStatus === 'done'" class="size-3" aria-hidden="true" />
          <X v-else-if="expandStatus === 'error'" class="size-3" aria-hidden="true" />
          <span>{{ expandMessage }}</span>
        </div>
      </div>

      <!-- 参数配置（2 列紧凑网格） -->
      <div class="shrink-0 space-y-3 border-t border-border/70 pt-3.5">
        <div class="text-xs font-semibold text-foreground">检测参数</div>
        <div class="grid grid-cols-2 gap-x-4 gap-y-3">
          <div class="space-y-1">
            <label class="block text-xs text-text-secondary">超时 (ms)</label>
            <Input
              type="number"
              size="sm"
              :min="100"
              :max="30000"
              :disabled="disabled"
              :model-value="config.Timeout"
              @update:model-value="updateConfig('Timeout', Number($event))"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs text-text-secondary">重试次数</label>
            <Input
              type="number"
              size="sm"
              :min="1"
              :max="1000"
              :disabled="disabled"
              :model-value="config.Count"
              @update:model-value="updateConfig('Count', Number($event))"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs text-text-secondary">
              并发数 <span class="text-muted-foreground">(0=自动)</span>
            </label>
            <Input
              type="number"
              size="sm"
              :min="0"
              placeholder="自动"
              :disabled="disabled"
              :model-value="config.Concurrency"
              @update:model-value="updateConfig('Concurrency', Number($event))"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs text-text-secondary">包大小 (bytes)</label>
            <Input
              type="number"
              size="sm"
              :min="32"
              :max="65500"
              :disabled="disabled"
              :model-value="config.DataSize"
              @update:model-value="updateConfig('DataSize', Number($event))"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs text-text-secondary">发包间隔 (ms)</label>
            <Input
              type="number"
              size="sm"
              :min="0"
              :max="5000"
              :disabled="disabled"
              :model-value="config.Interval"
              @update:model-value="updateConfig('Interval', Number($event))"
            />
          </div>
          <div v-if="enableRealtime" class="space-y-1">
            <label class="block text-xs text-text-secondary">刷新间隔 (ms)</label>
            <Input
              type="number"
              size="sm"
              :min="10"
              :max="5000"
              :disabled="disabled"
              :model-value="realtimeThrottle"
              @update:model-value="emit('update:realtimeThrottle', Number($event))"
            />
          </div>
        </div>

        <Alert v-if="concurrencyWarning" variant="warning" class="py-2 text-xs">
          {{ concurrencyWarning }}
        </Alert>
        <Alert v-if="dataSizeWarning" :variant="dataSizeWarning.variant" class="py-2 text-xs">
          {{ dataSizeWarning.message }}
        </Alert>

        <div class="grid grid-cols-2 gap-3 pt-1">
          <div class="flex items-center justify-between rounded-lg border border-border/80 bg-muted/20 px-3 py-2">
            <span class="text-xs text-foreground">解析主机名</span>
            <Switch
              :model-value="resolveHostName"
              :disabled="disabled"
              @update:model-value="emit('update:resolveHostName', Boolean($event))"
            />
          </div>
          <div class="flex items-center justify-between rounded-lg border border-border/80 bg-muted/20 px-3 py-2">
            <span class="text-xs text-foreground">实时进度</span>
            <Switch
              :model-value="enableRealtime"
              :disabled="disabled"
              @update:model-value="emit('update:enableRealtime', Boolean($event))"
            />
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <Button variant="outline" @click="handleCancel">取消</Button>
      <Button variant="default" @click="handleConfirm">确定</Button>
    </template>
  </Dialog>
</template>
