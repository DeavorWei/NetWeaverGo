<template>
  <div class="w-full space-y-4">
    <!-- 独立模式：紧凑头部操作栏 -->
    <div v-if="!props.hideActions" class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0 space-y-1">
        <div class="flex items-center gap-2">
          <Zap class="size-4 text-warning" aria-hidden="true" />
          <h2 class="text-sm font-semibold text-foreground">运行时配置（热更新）</h2>
        </div>
        <p class="text-xs leading-relaxed text-muted-foreground">
          修改这些配置将立即生效，无需重启应用。引擎工作协程数与事件缓冲会直接驱动执行链。
        </p>
      </div>
      <div class="flex shrink-0 flex-wrap items-center gap-2">
        <Button variant="outline" :disabled="saving" @click="reloadConfig">
          刷新配置
        </Button>
        <Button variant="outline" :disabled="saving" @click="openResetConfirm">
          重置默认
        </Button>
        <Button variant="default" :loading="saving" :disabled="!hasChanges" @click="saveConfig">
          保存配置
        </Button>
      </div>
    </div>
    <Alert v-else variant="info">
      <p class="text-xs leading-relaxed">修改运行时配置保存后将立即热更新生效，无需重启应用。引擎工作协程数与事件缓冲会直接驱动执行链。</p>
    </Alert>

    <div class="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
      <!-- 左列 -->
      <div class="flex flex-col gap-4">
        <Card>
          <template #header>
            <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Clock class="size-4 text-warning" aria-hidden="true" />
              超时设置（毫秒）
            </h3>
          </template>
          <div class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                命令执行超时 <HelpTip text="单条命令执行最长等待时间，默认 30000 毫秒。" />
              </label>
              <Input v-model.number="config.timeouts.command" type="number" :min="1000" :step="1000" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                连接超时 <HelpTip text="建立 SSH/SFTP 网络连接的最长等待时间，默认 10000 毫秒。" />
              </label>
              <Input v-model.number="config.timeouts.connection" type="number" :min="1000" :step="1000" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                握手超时 <HelpTip text="SSH 协议握手阶段的最长等待时间，默认 10000 毫秒。" />
              </label>
              <Input v-model.number="config.timeouts.handshake" type="number" :min="1000" :step="1000" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                短命令超时 <HelpTip text="用于快速命令的超时阈值，默认 10000 毫秒。" />
              </label>
              <Input v-model.number="config.timeouts.shortCmd" type="number" :min="1000" :step="1000" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                长命令超时 <HelpTip text="用于大输出或慢设备命令的超时阈值，默认 60000 毫秒。" />
              </label>
              <Input v-model.number="config.timeouts.longCmd" type="number" :min="1000" :step="1000" />
            </div>
          </div>
        </Card>
        <Card>
          <template #header>
            <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Radar class="size-4 text-warning" aria-hidden="true" />
              发现任务设置
            </h3>
          </template>
          <div class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                发现并发数 <HelpTip text="发现任务默认并发设备数，未在任务启动时指定时生效。" />
              </label>
              <Input v-model.number="config.discovery.workerCount" type="number" :min="1" :max="200" :step="1" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                单设备超时（毫秒） <HelpTip text="单台设备从连接到采集完成的最长允许时间。" />
              </label>
              <Input v-model.number="config.discovery.perDeviceTimeout" type="number" :min="10000" :step="1000" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                命令超时上限（毫秒） <HelpTip text="发现命令执行超时上限，会约束命令 profile 超时配置。" />
              </label>
              <Input v-model.number="config.discovery.commandTimeout" type="number" :min="1000" :step="1000" />
            </div>
          </div>
        </Card>
        <Card>
          <template #header>
            <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
              <List class="size-4 text-muted-foreground" aria-hidden="true" />
              分页检测设置
            </h3>
          </template>
          <div class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                行数阈值 <HelpTip text="输出行数超过该阈值后触发分页检测，默认 50 行。" />
              </label>
              <Input v-model.number="config.pagination.lineThreshold" type="number" :min="10" :max="200" :step="10" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                检测间隔（毫秒） <HelpTip text="分页检测轮询间隔，越小响应越快但开销更高，默认 100ms。" />
              </label>
              <Input v-model.number="config.pagination.checkInterval" type="number" :min="10" :max="1000" :step="10" />
            </div>
          </div>
        </Card>
      </div>

      <!-- 右列 -->
      <div class="flex flex-col gap-4">
        <Card>
          <template #header>
            <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Gauge class="size-4 text-primary" aria-hidden="true" />
              限制设置
            </h3>
          </template>
          <div class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                每设备最大日志数 <HelpTip text="单台设备缓存的最大日志条目数，超过后会按策略截断，默认 500。" />
              </label>
              <Input v-model.number="config.limits.maxLogsPerDevice" type="number" :min="100" :step="100" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                最大日志长度 <HelpTip text="单条日志保留的最大字符数，默认 2000。" />
              </label>
              <Input v-model.number="config.limits.maxLogLength" type="number" :min="1000" :step="1000" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                日志截断阈值 <HelpTip text="当日志接近上限时触发截断的百分比阈值，默认 95%。" />
              </label>
              <Input v-model.number="config.limits.logTruncateThreshold" type="number" :min="50" :max="100" :step="5" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                最大并发设备数 <HelpTip text="执行任务时同时处理的设备数量上限，默认 32。" />
              </label>
              <Input v-model.number="config.limits.maxConcurrentDevices" type="number" :min="1" :max="500" :step="1" />
            </div>
          </div>
        </Card>
        <Card>
          <template #header>
            <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Cpu class="size-4 text-info" aria-hidden="true" />
              引擎设置
            </h3>
          </template>
          <div class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                工作协程数 <HelpTip text="引擎用于并发执行的协程数量，默认 10。" />
              </label>
              <Input v-model.number="config.engine.workerCount" type="number" :min="1" :max="100" :step="1" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                事件缓冲区大小 <HelpTip text="主事件队列容量，过小会增加阻塞风险，默认 1000。" />
              </label>
              <Input v-model.number="config.engine.eventBufferSize" type="number" :min="100" :max="10000" :step="100" />
            </div>
          </div>
        </Card>
        <Card>
          <template #header>
            <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Database class="size-4 text-success" aria-hidden="true" />
              缓冲区设置（字节）
            </h3>
          </template>
          <div class="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                默认缓冲区大小 <HelpTip text="通用场景的基础缓冲区大小，默认 4096 字节。" />
              </label>
              <Input v-model.number="config.buffers.defaultSize" type="number" :min="1024" :max="65536" :step="1024" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                小缓冲区大小 <HelpTip text="轻量任务使用的小缓冲区大小，默认 1024 字节。" />
              </label>
              <Input v-model.number="config.buffers.smallSize" type="number" :min="512" :max="32768" :step="512" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                大缓冲区大小 <HelpTip text="大数据量输出场景使用的大缓冲区，默认 8192 字节。" />
              </label>
              <Input v-model.number="config.buffers.largeSize" type="number" :min="2048" :max="131072" :step="2048" />
            </div>
          </div>
        </Card>
        <Card>
          <template #header>
            <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Network class="size-4 text-primary" aria-hidden="true" />
              拓扑推理设置
            </h3>
          </template>
          <div class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div class="min-w-0 space-y-1.5">
              <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                最大推断候选数 <HelpTip text="FDB 推断时候选设备超过该值将跳过推断，避免误判。" />
              </label>
              <Input v-model.number="config.topology.maxInferenceCandidates" type="number" :min="1" :max="100" :step="1" />
            </div>
          </div>
        </Card>
      </div>
    </div>

    <ConfirmDialog
      v-model:open="resetConfirmOpen"
      title="重置运行时配置"
      message="确定要重置为默认值吗？所有自定义配置将丢失。"
      confirm-text="重置"
      cancel-text="取消"
      variant="destructive"
      :loading="saving"
      @confirm="confirmResetToDefault"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { Alert, Button, Card, ConfirmDialog, Input } from "@/shared/components/ui";
import { Clock, Cpu, Database, Gauge, List, Network, Radar, Zap } from "@lucide/vue";
import { toast } from "@/shared/composables/useToast";
import { RuntimeConfigData, SettingsAPI } from "../../services/api";
import HelpTip from "../common/HelpTip.vue";
import { getLogger } from "@/utils/logger";

const logger = getLogger();

const props = withDefaults(defineProps<{
  hideActions?: boolean
}>(), { hideActions: false });

const config = ref({
  timeouts: {
    command: 30000,
    connection: 10000,
    handshake: 10000,
    shortCmd: 10000,
    longCmd: 60000,
  },
  limits: {
    maxLogsPerDevice: 500,
    maxLogLength: 2000,
    logTruncateThreshold: 95,
    maxConcurrentDevices: 32,
  },
  engine: {
    workerCount: 10,
    eventBufferSize: 1000,
  },
  discovery: {
    workerCount: 10,
    perDeviceTimeout: 180000,
    commandTimeout: 30000,
  },
  topology: {
    maxInferenceCandidates: 8,
  },
  buffers: {
    defaultSize: 4096,
    smallSize: 1024,
    largeSize: 8192,
  },
  pagination: {
    lineThreshold: 50,
    checkInterval: 100,
  },
});

const originalConfig = ref("");
const saving = ref(false);
const resetConfirmOpen = ref(false);

const hasChanges = computed(() => {
  return JSON.stringify(config.value) !== originalConfig.value;
});

function openResetConfirm() {
  resetConfirmOpen.value = true;
}

async function loadConfig() {
  try {
    const data = await SettingsAPI.getRuntimeConfig();
    config.value = {
      timeouts: {
        command: data.timeouts?.command || 30000,
        connection: data.timeouts?.connection || 10000,
        handshake: data.timeouts?.handshake || 10000,
        shortCmd: data.timeouts?.shortCmd || 10000,
        longCmd: data.timeouts?.longCmd || 60000,
      },
      limits: {
        maxLogsPerDevice: data.limits?.maxLogsPerDevice || 500,
        maxLogLength: data.limits?.maxLogLength || 2000,
        logTruncateThreshold: data.limits?.logTruncateThreshold || 95,
        maxConcurrentDevices: data.limits?.maxConcurrentDevices || 32,
      },
      engine: {
        workerCount: data.engine?.workerCount || 10,
        eventBufferSize: data.engine?.eventBufferSize || 1000,
      },
      discovery: {
        workerCount: data.discovery?.workerCount || 10,
        perDeviceTimeout: data.discovery?.perDeviceTimeout || 180000,
        commandTimeout: data.discovery?.commandTimeout || 30000,
      },
      topology: {
        maxInferenceCandidates: data.topology?.maxInferenceCandidates || 8,
      },
      buffers: {
        defaultSize: data.buffers?.defaultSize || 4096,
        smallSize: data.buffers?.smallSize || 1024,
        largeSize: data.buffers?.largeSize || 8192,
      },
      pagination: {
        lineThreshold: data.pagination?.lineThreshold || 50,
        checkInterval: data.pagination?.checkInterval || 100,
      },
    };
    originalConfig.value = JSON.stringify(config.value);
  } catch (err) {
    logger.error("加载配置失败", "RuntimeConfigPanel", err);
    toast.error("加载配置失败");
  }
}

async function saveConfig() {
  saving.value = true;
  try {
    const data = new RuntimeConfigData({
      timeouts: { ...config.value.timeouts },
      limits: { ...config.value.limits },
      engine: { ...config.value.engine },
      discovery: { ...config.value.discovery },
      topology: { ...config.value.topology },
      buffers: { ...config.value.buffers },
      pagination: { ...config.value.pagination },
    });
    await SettingsAPI.updateRuntimeConfig(data);
    originalConfig.value = JSON.stringify(config.value);
    toast.success("配置保存成功，已立即生效");
  } catch (err) {
    logger.error("保存配置失败", "RuntimeConfigPanel", err);
    toast.error("保存配置失败");
  } finally {
    saving.value = false;
  }
}

async function confirmResetToDefault() {
  resetConfirmOpen.value = false;
  saving.value = true;
  try {
    await SettingsAPI.resetRuntimeConfigToDefault();
    await loadConfig();
    toast.success("已重置为默认值");
  } catch (err) {
    logger.error("重置配置失败", "RuntimeConfigPanel", err);
    toast.error("重置配置失败");
  } finally {
    saving.value = false;
  }
}

async function reloadConfig() {
  await loadConfig();
  toast.success("配置已刷新");
}

onMounted(() => {
  void loadConfig();
});

defineExpose({
  hasChanges,
  saving,
  reloadConfig,
  openResetConfirm,
  saveConfig,
});
</script>