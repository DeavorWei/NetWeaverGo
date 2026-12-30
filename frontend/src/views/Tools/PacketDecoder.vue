<script setup lang="ts">
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { PageHeader } from '@/shared/components/ui';
import { useToast } from '@/shared/composables/useToast';
import { selectFile } from '@/shared/api/os';
import { importPcapFile, type PcapFrame, type PcapImportResult } from '@/shared/api/packetDecoder';
import { createModuleLogger } from '@/utils/logger';
import { isLoggedError } from '@/shared/api/invoke';

const log = createModuleLogger('PacketDecoder');
import {
  extractHexFromInput,
  START_PROTOCOL_OPTIONS,
  bytesToHex,
  decodePacket,
  sanitizeHexString,
  type DecodedPacket,
  type DecodeOptions,
  type FieldRange,
  type ParsedField,
  type ParsedLayer,
} from '@/features/packet-decoder/engine';
import '@/features/packet-decoder/parsers';
import { resolveDocKeyForLayer } from '@/features/packet-decoder/utils/docFallback';
import { SAMPLE_PACKETS, type PacketSample } from '@/features/packet-decoder/data/samples';
import PacketInputBar from '@/features/packet-decoder/components/PacketInputBar.vue';
import PcapFrameStrip from '@/features/packet-decoder/components/PcapFrameStrip.vue';
import ProtocolTreePanel from '@/features/packet-decoder/components/ProtocolTreePanel.vue';
import PacketDocPanel from '@/features/packet-decoder/components/PacketDocPanel.vue';
import VirtualHexViewer from '@/features/packet-decoder/components/VirtualHexViewer.vue';
import ByteInspectorBar from '@/features/packet-decoder/components/ByteInspectorBar.vue';
import SampleLibraryDialog from '@/features/packet-decoder/components/SampleLibraryDialog.vue';
import PacketSplitWorkspace from '@/features/packet-decoder/components/PacketSplitWorkspace.vue';

defineOptions({ name: 'PacketDecoder' });

const toast = useToast();

// ---------- input & decode state (shallow: zero deep reactivity on Uint8Array) ----------
const rawHexInput = ref('');
const startProtocol = ref('');
const decoded = shallowRef<DecodedPacket | null>(null);
const showHexPanel = ref(false);
const samplesOpen = ref(false);

const pcapResult = shallowRef<PcapImportResult | null>(null);
const pcapBusy = ref(false);
const activeFrameIndex = ref<number | null>(null);

const hoverRange = shallowRef<FieldRange | null>(null);
const selectedRange = shallowRef<FieldRange | null>(null);
const selectedFieldKey = ref<string | null>(null);
const docPanel = ref<{ openDoc: (key: string) => void } | null>(null);
let activeLinkType: number | undefined;
// True while startProtocol was set implicitly by loading a sample (not chosen
// by the user in the Decode-As dropdown); editing the hex clears it.
let implicitStartProtocol = false;

// Odd-length hex is zero-padded by the decoder (e.g. 'ABC' -> 'AB0C'), so the
// displayed byte count must round up to match the decoded length.
const byteLength = computed(() => Math.ceil(sanitizeHexString(rawHexInput.value).length / 2));
const detectedProtocol = computed(() => decoded.value?.detection.initialProtocol ?? '');
const confidence = computed(() => decoded.value?.detection.confidence ?? 0);
const manualDetection = computed(() => decoded.value?.detection.manual ?? false);
const warningCount = computed(() => decoded.value?.warnings.length ?? 0);
const hasInput = computed(() => byteLength.value > 0);

function resetSelection(): void {
  selectedFieldKey.value = null;
  selectedRange.value = null;
  hoverRange.value = null;
}

/** User-edited hex (textarea): drop stale PCAP link type and sample-induced startProtocol. */
function onHexInput(value: string): void {
  rawHexInput.value = value;
  if (implicitStartProtocol) {
    startProtocol.value = '';
    implicitStartProtocol = false;
  }
  if (activeLinkType !== undefined) {
    activeLinkType = undefined;
    activeFrameIndex.value = null;
  }
}

/** Decode-As dropdown selection is an explicit user override. */
function onManualStartProtocol(value: string): void {
  startProtocol.value = value;
  implicitStartProtocol = false;
  decodeNow();
}

// ---------- decode scheduling ----------
// A single scheduler drives decoding: typing is debounced, while explicit
// actions (frame select / sample load / format / manual protocol) decode
// immediately and cancel any pending debounce so one user action never triggers
// 2-3 redundant decodes.
const DECODE_DEBOUNCE_MS = 80;
let decodeTimer: ReturnType<typeof setTimeout> | null = null;

function cancelScheduledDecode(): void {
  if (decodeTimer !== null) {
    clearTimeout(decodeTimer);
    decodeTimer = null;
  }
}

function decodeNow(): void {
  cancelScheduledDecode();
  resetSelection();
  if (rawHexInput.value.trim() === '') {
    decoded.value = null;
    return;
  }
  const options: DecodeOptions = {};
  if (startProtocol.value !== '') options.startProtocol = startProtocol.value;
  if (activeLinkType !== undefined) options.linkType = activeLinkType;
  try {
    const res = decodePacket(rawHexInput.value, options);
    decoded.value = res;
    if (res.warnings.length > 0) {
      for (const w of res.warnings) {
        if (w.includes('exception') || w.includes('异常') || w.includes('error') || w.includes('Error')) {
          log.warn(`报文解析告警: ${w}`);
        }
      }
    }
  } catch (error) {
    decoded.value = null;
    log.error('报文解码失败', error);
    toast.error('解码失败：' + (error instanceof Error ? error.message : String(error)));
  }
}

function scheduleDecode(): void {
  cancelScheduledDecode();
  decodeTimer = setTimeout(() => {
    decodeTimer = null;
    decodeNow();
  }, DECODE_DEBOUNCE_MS);
}

// Synchronous watchers keep the ordering deterministic: when an explicit
// action assigns rawHexInput/startProtocol and then calls decodeNow(), the
// watcher-scheduled timer is cancelled again by decodeNow().
watch(rawHexInput, scheduleDecode, { flush: 'sync' });
watch(startProtocol, scheduleDecode, { flush: 'sync' });

// ---------- Ctrl+K, strictly scoped to this view's lifecycle ----------
let keyListenerAttached = false;
function onKeyDown(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    samplesOpen.value = true;
  }
}

function attachKeyListener(): void {
  if (keyListenerAttached) return;
  window.addEventListener('keydown', onKeyDown);
  keyListenerAttached = true;
}

function detachKeyListener(): void {
  if (!keyListenerAttached) return;
  window.removeEventListener('keydown', onKeyDown);
  keyListenerAttached = false;
}

onMounted(attachKeyListener);
onUnmounted(() => {
  detachKeyListener();
  cancelScheduledDecode();
});
onActivated(attachKeyListener);
onDeactivated(detachKeyListener);

// ---------- input bar actions ----------
function onFormatHex(): void {
  const extracted = extractHexFromInput(rawHexInput.value);
  const cleaned = extracted.hex;
  if (cleaned === '') {
    toast.warning('未能在输入中提取有效的十六进制内容');
    return;
  }
  rawHexInput.value = cleaned.toUpperCase();
  decodeNow();
}

function onClear(): void {
  rawHexInput.value = '';
  decoded.value = null;
  activeFrameIndex.value = null;
  activeLinkType = undefined;
  startProtocol.value = '';
  implicitStartProtocol = false;
  resetSelection();
  cancelScheduledDecode();
}

async function onCopyJson(): Promise<void> {
  const current = decoded.value;
  if (current === null) {
    toast.warning('当前没有解码结果可复制');
    return;
  }
  const payload = buildJsonExport(current);
  try {
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    toast.success('解码 JSON 已复制到剪贴板');
  } catch (err) {
    log.warn('复制解码 JSON 失败', err);
    toast.error('复制失败：剪贴板不可用');
  }
}

function buildJsonExport(packet: DecodedPacket): unknown {
  return {
    rawHex: packet.rawHex,
    length: packet.length,
    detection: {
      initialProtocol: packet.detection.initialProtocol,
      confidence: packet.detection.confidence,
      reason: packet.detection.reason,
      manual: packet.detection.manual ?? false,
    },
    warnings: packet.warnings,
    layers: packet.layers.map((layer) => ({
      protocol: layer.protocol,
      category: layer.layerCategory,
      summary: layer.summary,
      offset: layer.offset,
      length: layer.length,
      fields: exportFields(layer.fields),
    })),
  };
}

interface ExportedField { name: string; value: string; offset: number; length: number; children?: ExportedField[] }

function exportFields(fields: readonly ParsedField[]): ExportedField[] {
  return fields.map((field) => ({
    name: field.name,
    value: field.displayValue ?? stringifyFieldValue(field.value),
    offset: field.offset,
    length: field.length,
    ...(field.children !== undefined && field.children.length > 0 ? { children: exportFields(field.children) } : {}),
  }));
}

function stringifyFieldValue(value: unknown): string {
  if (value === null) return '';
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return bytesToHex(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

// ---------- PCAP ----------
async function onImportPcap(): Promise<void> {
  pcapBusy.value = true;
  try {
    let path: string | null = '';
    try {
      path = await selectFile('选择 PCAP/PCAPNG 抓包文件', '抓包文件 (*.pcap;*.pcapng)', '*.pcap;*.pcapng');
    } catch {
      // selectFile() already surfaces the IPC failure through invoke()'s toast.
      return;
    }
    if (path === null || path === '') return;
    let result: PcapImportResult;
    try {
      // notify:false -> this view owns the contextual "PCAP 导入失败" toast, so
      // invoke() must not raise a second, generic one.
      result = await importPcapFile(path, 500, { notify: false });
    } catch (error) {
      if (!isLoggedError(error)) log.error('PCAP 导入失败', error);
      toast.error('PCAP 导入失败：' + (error instanceof Error ? error.message : String(error)));
      return;
    }
    pcapResult.value = result;
    activeFrameIndex.value = null;
    activeLinkType = undefined;
    log.info(`PCAP 导入成功: file=${result.fileName}, format=${result.format}, totalFrames=${result.totalFrames}, truncated=${result.truncated}`);
    toast.success('已导入 ' + result.fileName + '：' + result.totalFrames + ' 帧');
    const firstFrame = result.frames[0];
    if (firstFrame !== undefined) {
      selectFrame(firstFrame);
    } else {
      resetSelection();
    }
  } finally {
    pcapBusy.value = false;
  }
}

function onClosePcap(): void {
  pcapResult.value = null;
  activeFrameIndex.value = null;
  activeLinkType = undefined;
}

function selectFrame(frame: PcapFrame): void {
  activeFrameIndex.value = frame.index;
  rawHexInput.value = frame.hex.toUpperCase();
  startProtocol.value = '';
  implicitStartProtocol = false;
  activeLinkType = frame.linkType;
  decodeNow();
}

// ---------- samples ----------
function loadSample(sample: PacketSample): void {
  samplesOpen.value = false;
  activeFrameIndex.value = null;
  activeLinkType = undefined;
  rawHexInput.value = sample.hex.toUpperCase();
  startProtocol.value = sample.startProtocol ?? '';
  implicitStartProtocol = startProtocol.value !== '';
  decodeNow();
  toast.success('已载入样例：' + sample.chineseName);
}

function onDocLoadSample(hex: string, docStartProtocol?: string): void {
  activeFrameIndex.value = null;
  rawHexInput.value = hex.toUpperCase();
  startProtocol.value = docStartProtocol ?? '';
  implicitStartProtocol = startProtocol.value !== '';
  activeLinkType = undefined;
  decodeNow();
  toast.success('已从文档载入示例报文');
}

function fieldKeyOf(field: ParsedField): string {
  return field.name + '@' + field.offset + '+' + field.length;
}

function findDeepestFieldAt(fields: readonly ParsedField[], byteOffset: number): ParsedField | null {
  for (const field of fields) {
    if (field.length > 0 && byteOffset >= field.offset && byteOffset < field.offset + field.length) {
      if (field.children && field.children.length > 0) {
        const nested = findDeepestFieldAt(field.children, byteOffset);
        if (nested !== null) return nested;
      }
      return field;
    }
  }
  return null;
}

// ---------- selection wiring ----------
function onSelectField(field: ParsedField): void {
  selectedFieldKey.value = fieldKeyOf(field);
  selectedRange.value = {
    offset: field.offset,
    length: field.length,
    ...(field.bitOffset !== undefined ? { bitOffset: field.bitOffset } : {}),
    ...(field.bitLength !== undefined ? { bitLength: field.bitLength } : {}),
  };
}

function onSelectLayer(layer: ParsedLayer): void {
  const docKey = resolveDocKeyForLayer(layer);
  if (docKey !== null) docPanel.value?.openDoc(docKey);
}

function onByteHover(offset: number | null): void {
  hoverRange.value = offset === null ? null : { offset, length: 1 };
}

function onByteClick(offset: number): void {
  const layers = decoded.value?.layers ?? [];
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    if (layer === undefined) continue;
    const match = findDeepestFieldAt(layer.fields, offset);
    if (match !== null) {
      onSelectField(match);
      return;
    }
  }
  selectedFieldKey.value = null;
  selectedRange.value = { offset, length: 1 };
}

const sampleCount = computed(() => SAMPLE_PACKETS.length);
</script>

<template>
  <div class="flex h-full min-h-0 w-full flex-col gap-3">
    <PageHeader
      title="报文解码"
      description="支持多格式十六进制/抓包导入、多层协议精准解码与华为全量协议报文文档联动"
      compact
    >
      <template #badge>
        <span class="font-mono text-[11px] text-muted-foreground">{{ sampleCount }} 个精选样例 · Ctrl+K 打开样例库</span>
      </template>
    </PageHeader>

    <PacketInputBar
      :model-value="rawHexInput"
      :start-protocol="startProtocol"
      :byte-length="byteLength"
      :detected-protocol="detectedProtocol"
      :confidence="confidence"
      :manual="manualDetection"
      :warning-count="warningCount"
      :start-options="START_PROTOCOL_OPTIONS"
      :show-hex-panel="showHexPanel"
      :pcap-busy="pcapBusy"
      @format-hex="onFormatHex"
      @update:model-value="onHexInput"
      @update:start-protocol="onManualStartProtocol"
      @clear="onClear"
      @open-samples="samplesOpen = true"
      @import-pcap="onImportPcap"
      @copy-json="onCopyJson"
      @toggle-hex-panel="showHexPanel = !showHexPanel"
    />

    <PcapFrameStrip
      v-if="pcapResult !== null"
      :result="pcapResult"
      :active-index="activeFrameIndex"
      @select-frame="selectFrame"
      @close="onClosePcap"
    />

    <PacketSplitWorkspace :show-hex-panel="showHexPanel">
      <template #tree>
        <ProtocolTreePanel
          v-if="decoded !== null"
          :decoded="decoded"
          :selected-field-key="selectedFieldKey"
          @select-field="onSelectField"
          @hover-range="hoverRange = $event"
          @select-layer="onSelectLayer"
          @open-doc="(key) => docPanel?.openDoc(key)"
          @copied="(kind) => toast.success(kind === 'hex' ? '字段 Hex 已复制' : '字段值已复制')"
        />
        <div v-else class="flex min-h-0 flex-1 items-center justify-center rounded-xl border border-border bg-card shadow-card">
          <span class="text-sm text-muted-foreground">粘贴报文或载入样例后展示协议层结构</span>
        </div>
      </template>
      <template #doc>
        <PacketDocPanel
          ref="docPanel"
          :layers="decoded?.layers ?? []"
          @load-sample="onDocLoadSample"
        />
      </template>
      <template v-if="showHexPanel && decoded !== null" #hex>
        <VirtualHexViewer
          :raw-hex="decoded.rawHex"
          :highlight-range="hoverRange"
          :selected-range="selectedRange"
          @byte-hover="onByteHover"
          @byte-click="onByteClick"
          @close="showHexPanel = false"
        />
      </template>
    </PacketSplitWorkspace>

    <ByteInspectorBar
      :raw-hex="decoded?.rawHex ?? ''"
      :range="selectedRange"
    />

    <SampleLibraryDialog v-model:open="samplesOpen" @load="loadSample" />

    <span v-if="!hasInput" class="sr-only">输入为空</span>
  </div>
</template>
