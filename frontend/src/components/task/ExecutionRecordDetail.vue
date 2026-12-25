<template>
  <Dialog
    v-model:open="dialogVisible"
    title="执行详情"
    size="xl"
  >
    <div v-if="dialogVisible && record" class="flex flex-col gap-4">
      <!-- 基本信息 -->
      <Card>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div class="text-sm">
            <span class="text-text-muted mr-2 inline-block w-16">任务名称</span>
            <span class="text-text-primary font-medium">{{ record.taskName }}</span>
          </div>
          <div class="text-sm">
            <span class="text-text-muted mr-2 inline-block w-16">执行模式</span>
            <span class="text-text-primary">{{ getModeText(record.mode) }}</span>
          </div>
          <div class="text-sm flex items-center">
            <span class="text-text-muted mr-2 inline-block w-16">执行状态</span>
            <Badge size="sm" :variant="getStatusVariant(record.status)">
              {{ getStatusText(record.status) }}
            </Badge>
          </div>
          <div class="text-sm">
            <span class="text-text-muted mr-2 inline-block w-16">执行时长</span>
            <span class="text-text-primary">{{ formatDuration(record.durationMs) }}</span>
          </div>
          <div class="text-sm">
            <span class="text-text-muted mr-2 inline-block w-16">开始时间</span>
            <span class="text-text-primary">{{ formatTime(record.startedAt) }}</span>
          </div>
          <div class="text-sm">
            <span class="text-text-muted mr-2 inline-block w-16">结束时间</span>
            <span class="text-text-primary">{{ formatTime(record.finishedAt) }}</span>
          </div>
          <div class="flex min-w-0 items-center gap-2 text-sm sm:col-span-2" v-if="record.reportPath">
            <span class="text-text-muted mr-2 inline-block w-16 shrink-0">报告文件</span>
            <span class="font-mono text-[11px] text-text-primary truncate" :title="record.reportPath">
              {{ record.reportPath }}
            </span>
            <Button size="sm" variant="secondary" @click="openReportFile" class="ml-2 shrink-0">
              <ExternalLink class="size-3.5" aria-hidden="true" />
              打开报告
            </Button>
          </div>
        </div>
      </Card>

      <!-- 统计信息 -->
      <Card>
        <div class="flex flex-wrap items-center gap-6">
          <h4 class="text-sm font-semibold text-text-primary m-0 border-r border-border pr-6">执行统计</h4>
          <div class="flex flex-wrap items-center gap-6">
            <div class="flex items-baseline gap-2">
              <span class="text-xs text-text-muted">设备总数</span>
              <span class="text-base font-semibold text-text-primary">{{ record.totalDevices }}</span>
            </div>
            <div class="flex items-baseline gap-2">
              <span class="text-xs text-text-muted">成功</span>
              <span class="text-base font-semibold text-success">{{ record.successCount }}</span>
            </div>
            <div class="flex items-baseline gap-2" v-if="record.errorCount > 0">
              <span class="text-xs text-text-muted">失败</span>
              <span class="text-base font-semibold text-error">{{ record.errorCount }}</span>
            </div>
            <div class="flex items-baseline gap-2" v-if="(record.abortedCount || 0) > 0">
              <span class="text-xs text-text-muted">中止</span>
              <span class="text-base font-semibold text-warning">{{ record.abortedCount || 0 }}</span>
            </div>
            <div class="flex items-baseline gap-2" v-if="(record.warningCount || 0) > 0">
              <span class="text-xs text-text-muted">告警</span>
              <span class="text-base font-semibold text-info">{{ record.warningCount || 0 }}</span>
            </div>
          </div>
        </div>
      </Card>

      <!-- 设备执行进度列表 -->
      <div class="min-h-0 flex flex-col h-[400px]">
        <div class="flex justify-between items-center mb-3 shrink-0">
          <h4 class="text-sm font-semibold text-text-primary">设备执行进度</h4>
          <span class="text-xs text-text-secondary">{{ deviceDetails.length }} 台设备</span>
        </div>
        <Card :padded="false" class="min-h-0 flex-1 overflow-auto">
          <DeviceExecutionProgressList
            :run-id="record.id"
            :devices="deviceDetails"
            :loading="loadingDevices"
            @select="handleDeviceSelect"
          />
        </Card>
      </div>

      <!-- 选中设备的文件操作 -->
      <Card v-if="selectedDevice">
        <template #header>
          <h4 class="text-sm font-semibold text-text-primary">{{ selectedDevice.deviceIp }} - 文件操作</h4>
        </template>
        <div class="flex flex-wrap gap-4">
          <!-- 详细日志 -->
          <div class="flex items-center gap-2">
            <span class="text-xs text-text-muted">详细日志</span>
            <FileOperationButtons
              :run-id="record.id"
              :unit-id="selectedDevice.unitId"
              file-type="detail"
              :has-file="!!selectedDevice.detailLogPath"
              :exists="selectedDevice.detailLogExists"
              size="small"
            />
          </div>
          <!-- 原始日志 -->
          <div v-if="selectedDevice.rawLogPath" class="flex items-center gap-2">
            <span class="text-xs text-text-muted">原始日志</span>
            <FileOperationButtons
              :run-id="record.id"
              :unit-id="selectedDevice.unitId"
              file-type="raw"
              :has-file="true"
              :exists="selectedDevice.rawLogExists"
              size="small"
            />
          </div>
          <!-- 摘要日志 -->
          <div v-if="selectedDevice.summaryLogPath" class="flex items-center gap-2">
            <span class="text-xs text-text-muted">摘要日志</span>
            <FileOperationButtons
              :run-id="record.id"
              :unit-id="selectedDevice.unitId"
              file-type="summary"
              :has-file="true"
              :exists="selectedDevice.summaryLogExists"
              size="small"
            />
          </div>
          <!-- 流水日志 -->
          <div v-if="selectedDevice.journalLogPath" class="flex items-center gap-2">
            <span class="text-xs text-text-muted">流水日志</span>
            <FileOperationButtons
              :run-id="record.id"
              :unit-id="selectedDevice.unitId"
              file-type="journal"
              :has-file="true"
              :exists="selectedDevice.journalLogExists"
              size="small"
            />
          </div>
        </div>
      </Card>

      <!-- 报告文件操作 -->
      <Card v-if="reportPath">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <h4 class="text-sm font-semibold text-text-primary m-0">执行报告</h4>
          <FileOperationButtons
            :run-id="record.id"
            file-type="report"
            :has-file="true"
            :exists="reportExists"
            size="medium"
            show-text
          />
        </div>
      </Card>
    </div>
    <EmptyState
      v-else-if="dialogVisible"
      title="暂无执行记录"
      description="请选择一条执行记录查看详情"
    />
  </Dialog>
</template>

<script setup lang="ts">
import { ref, watch, computed } from "vue";
import { ExternalLink } from "@lucide/vue";
import { Badge, Button, Card, Dialog, EmptyState } from "@/shared/components/ui";
import { toast } from "@/shared/composables/useToast";
import { ExecutionHistoryAPI } from "../../services/api";
import type {
  ExecutionHistoryRecord,
  DeviceExecutionView,
} from "../../types/executionHistory";
import DeviceExecutionProgressList from "./DeviceExecutionProgressList.vue";
import FileOperationButtons from "./FileOperationButtons.vue";
import { getLogger } from '@/utils/logger'

const logger = getLogger()

const props = defineProps<{
  modelValue: boolean;
  record: ExecutionHistoryRecord | null;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "close"): void;
}>();

const dialogVisible = computed({
  get: () => props.modelValue,
  set: (val) => emit("update:modelValue", val)
});

// 设备详情相关
const deviceDetails = ref<DeviceExecutionView[]>([]);
const loadingDevices = ref(false);
const selectedDevice = ref<DeviceExecutionView | null>(null);
const reportPath = ref("");
const reportExists = ref(false);

const closeModal = () => {
  emit("update:modelValue", false);
  emit("close");
};

watch(
  () => props.modelValue,
  (visible, wasVisible) => {
    if (wasVisible && !visible) {
      closeModal();
    }
  },
);

// 加载设备详情
const loadDeviceDetails = async () => {
  if (!props.record?.id) return;

  loadingDevices.value = true;
  try {
    const response = await ExecutionHistoryAPI.getDeviceDetails({
      runId: props.record.id,
    });
    deviceDetails.value = response?.devices || [];
  } catch (error) {
    logger.error("加载设备详情失败", 'ExecutionRecordDetail', error);
    deviceDetails.value = [];
  } finally {
    loadingDevices.value = false;
  }
};

// 加载报告路径
const loadReportPath = async () => {
  if (!props.record?.id) return;

  try {
    const response = await ExecutionHistoryAPI.getReportPath({
      runId: props.record.id,
    });
    reportPath.value = response?.reportPath || "";
    reportExists.value = response?.exists || false;
  } catch (error) {
    logger.error("加载报告路径失败", 'ExecutionRecordDetail', error);
    reportPath.value = "";
    reportExists.value = false;
  }
};

// 处理设备选择
const handleDeviceSelect = (device: DeviceExecutionView) => {
  selectedDevice.value = device;
};

// 监听记录变化，重新加载数据
watch(
  () => props.record?.id,
  () => {
    if (props.modelValue && props.record) {
      loadDeviceDetails();
      loadReportPath();
      selectedDevice.value = null;
    }
  },
  { immediate: true },
);

// 打开报告文件
const openReportFile = async () => {
  if (!props.record?.id) return;

  try {
    const result = await ExecutionHistoryAPI.openFileWithDefaultApp({
      runId: props.record.id,
      unitId: "",
      fileType: "report",
    });
    if (result && !result.success) {
      toast.error(result.message || "打开报告文件失败");
    }
  } catch (error) {
    toast.error(`打开报告文件失败: ${error}`);
  }
};

// 格式化时间
const formatTime = (timeStr: string) => {
  if (!timeStr) return "-";
  const date = new Date(timeStr);
  return date.toLocaleString("zh-CN");
};

// 格式化时长
const formatDuration = (ms: number) => {
  if (!ms || ms < 0) return "-";
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) {
    return `${hours}小时${minutes % 60}分${seconds % 60}秒`;
  } else if (minutes > 0) {
    return `${minutes}分${seconds % 60}秒`;
  } else {
    return `${seconds}秒`;
  }
};

// 获取状态文本
const getStatusText = (status: string) => {
  const statusMap: Record<string, string> = {
    pending: "等待中",
    running: "执行中",
    completed: "成功",
    partial: "部分成功",
    failed: "失败",
    aborted: "已中止",
    cancelled: "已取消",
  };
  return statusMap[status] || status;
};

const getStatusVariant = (status: string) => {
  const typeMap: Record<string, "success" | "warning" | "destructive" | "info"> = {
    completed: "success",
    partial: "warning",
    failed: "destructive",
    cancelled: "info",
  };
  return typeMap[status] || "info";
};

// 获取模式文本
const getModeText = (mode: string) => {
  const modeMap: Record<string, string> = {
    group: "任务组模式A",
    binding: "任务组模式B",
    manual: "普通执行",
    normal: "常规执行",
    topology: "拓扑采集",
    ceas: "CEAS 硬件采集",
    inspection: "智能巡检",
    backup: "备份执行",
  };
  return modeMap[mode] || mode;
};
</script>
