<script setup lang="ts">
import { computed } from 'vue';
import { Braces, Copy, Eraser, Library, Upload, Wand2 } from '@lucide/vue';
import { Badge, Button, Select, Textarea } from '@/shared/components/ui';
import type { StartProtocolOption } from '@/features/packet-decoder/engine';

const props = withDefaults(defineProps<{
  modelValue: string;
  byteLength?: number;
  detectedProtocol?: string;
  confidence?: number;
  manual?: boolean;
  warningCount?: number;
  startProtocol?: string;
  startOptions: StartProtocolOption[];
  showHexPanel?: boolean;
  pcapBusy?: boolean;
}>(), {
  byteLength: 0,
  detectedProtocol: '',
  confidence: 0,
  manual: false,
  warningCount: 0,
  startProtocol: '',
  showHexPanel: false,
  pcapBusy: false,
});

const emit = defineEmits<{
  'update:modelValue': [value: string];
  'update:startProtocol': [value: string];
  'format-hex': [];
  'clear': [];
  'open-samples': [];
  'import-pcap': [];
  'copy-json': [];
  'toggle-hex-panel': [];
}>();

const confidenceVariant = computed(() => {
  if (props.confidence >= 0.8) return 'success';
  if (props.confidence >= 0.5) return 'warning';
  return 'destructive';
});

const startOptions = computed(() => [
  { label: '自动检测', value: '', category: undefined },
  ...props.startOptions.map((option) => ({ label: option.label, value: option.value, category: option.category as string | undefined })),
]);

function confidenceText(confidence: number): string {
  return Math.round(confidence * 100) + '%';
}
</script>

<template>
  <section class="flex shrink-0 flex-col gap-2 rounded-xl border border-border bg-card p-3 shadow-card">
    <div class="flex flex-wrap items-center gap-2">
      <Badge variant="secondary" size="sm">{{ props.byteLength }} 字节</Badge>
      <Badge v-if="props.manual" variant="warning" size="sm">手动指定</Badge>
      <Badge v-else-if="props.detectedProtocol" :variant="confidenceVariant" size="sm">
        {{ props.detectedProtocol }} · {{ confidenceText(props.confidence) }}
      </Badge>
      <Badge v-if="props.warningCount > 0" variant="destructive" size="sm">{{ props.warningCount }} 条告警</Badge>
      <div class="ml-auto flex flex-wrap items-center gap-1.5">
        <Select
          class="w-44"
          size="sm"
          :options="startOptions"
          :model-value="props.startProtocol"
          placeholder="Start Protocol / Decode As"
          aria-label="起始协议"
          @update:model-value="emit('update:startProtocol', String($event))"
        />
        <Button variant="ghost" size="sm" title="格式化 Hex（去空白/前缀）" @click="emit('format-hex')">
          <Wand2 aria-hidden="true" />格式化
        </Button>
        <Button variant="ghost" size="sm" title="清空输入" @click="emit('clear')">
          <Eraser aria-hidden="true" />清空
        </Button>
        <Button variant="outline" size="sm" title="样例库 (Ctrl+K)" @click="emit('open-samples')">
          <Library aria-hidden="true" />样例库
        </Button>
        <Button variant="outline" size="sm" :loading="props.pcapBusy" title="导入 PCAP/PCAPNG" @click="emit('import-pcap')">
          <Upload aria-hidden="true" />导入 PCAP
        </Button>
        <Button variant="ghost" size="sm" title="复制解码 JSON" @click="emit('copy-json')">
          <Braces aria-hidden="true" />JSON
        </Button>
        <Button
          variant="ghost"
          size="sm"
          title="切换十六进制面板"
          :class="props.showHexPanel ? 'text-accent' : ''"
          @click="emit('toggle-hex-panel')"
        >
          <Copy aria-hidden="true" />十六进制
        </Button>
      </div>
    </div>
    <Textarea
      :model-value="props.modelValue"
      :rows="4"
      class="scrollbar-custom font-mono text-[13px]"
      placeholder="粘贴十六进制报文（支持 0x / 空格 / 换行 / Wireshark 复制格式），或从样例库载入…"
      aria-label="报文十六进制输入"
      @update:model-value="emit('update:modelValue', $event)"
    />
  </section>
</template>
