<template>
  <Dialog
    v-model:open="dialogVisible"
    title="执行详情"
    size="xl"
    class="h-[85vh] overflow-hidden"
    body-class="flex flex-1 flex-col overflow-hidden"
  >
    <div v-if="dialogVisible && record" class="flex min-h-0 flex-1 flex-col gap-3">
      <!-- 紧凑顶部概要条（任务信息 + 统计 + 快捷打开回显/报告） -->
      <div class="shrink-0 rounded-xl border border-border bg-bg-secondary/50 px-3.5 py-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <span class="truncate text-sm font-semibold text-text-primary">
              {{ record.taskName }}
            </span>
            <Badge size="sm" :variant="getStatusVariant(record.status)">
              {{ getStatusText(record.status) }}
            </Badge>
            <Badge size="sm" variant="secondary">
              {{ getModeText(record.mode) }}
            </Badge>
          </div>
          <div class="flex shrink-0 items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              :loading="openingOutputFolder"
              @click="openOutputFolder"
            >
              <FolderOpen class="size-3.5" aria-hidden="true" />
              打开回显文件夹
            </Button>
            <Button
              v-if="reportPath && reportExists"
              size="sm"
              variant="outline"
              @click="openReportFile"
            >
              <ExternalLink class="size-3.5" aria-hidden="true" />
              打开报告
            </Button>
          </div>
        </div>

        <div class="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border/60 pt-2 text-xs text-text-muted">
          <div class="flex flex-wrap items-center gap-3 tabular-nums">
            <span>
              设备 <strong class="font-semibold text-text-primary">{{ record.totalDevices }}</strong>
            </span>
            <span>
              成功 <strong class="font-semibold text-success">{{ record.successCount }}</strong>
            </span>
            <span v-if="record.errorCount > 0">
              失败 <strong class="font-semibold text-error">{{ record.errorCount }}</strong>
            </span>
            <span v-if="(record.abortedCount || 0) > 0">
              中止 <strong class="font-semibold text-warning">{{ record.abortedCount }}</strong>
            </span>
            <span v-if="(record.warningCount || 0) > 0">
              告警 <strong class="font-semibold text-info">{{ record.warningCount }}</strong>
            </span>
          </div>
          <div
            class="flex flex-wrap items-center gap-2 text-[11px] tabular-nums"
            :title="`开始: ${formatTime(record.startedAt)} / 结束: ${formatTime(record.finishedAt)}`"
          >
            <span>耗时 {{ formatDuration(record.durationMs) }}</span>
            <span aria-hidden="true">·</span>
            <span>{{ formatTime(record.startedAt) }} ~ {{ formatShortTime(record.finishedAt) }}</span>
          </div>
        </div>
      </div>

      <!-- 主体：设备执行进度（占据弹窗绝大部分高度，唯一滚动容器） -->
      <div class="flex min-h-0 flex-1 flex-col gap-2">
        <div class="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <h4 class="m-0 text-xs font-semibold text-text-secondary">设备执行进度</h4>
            <div v-if="deviceDetails.length > 0" class="flex items-center gap-1">
              <button
                v-for="tab in deviceFilterTabs"
                :key="tab.value"
                type="button"
                class="rounded-md px-2 py-0.5 text-[11px] transition-colors"
                :class="
                  deviceFilter === tab.value
                    ? 'bg-accent-bg font-medium text-accent'
                    : 'text-text-muted hover:bg-bg-hover hover:text-text-primary'
                "
                @click="deviceFilter = tab.value"
              >
                {{ tab.label }} ({{ tab.count }})
              </button>
            </div>
          </div>
          <span class="text-xs text-text-muted tabular-nums">
            共 {{ filteredDeviceDetails.length }} 台设备
          </span>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto scrollbar-custom rounded-xl border border-border bg-bg-primary/40 p-2">
          <DeviceExecutionProgressList
            :run-id="record.id"
            :devices="filteredDeviceDetails"
            :selected-unit-id="selectedDevice?.unitId"
            :loading="loadingDevices"
            @select="handleDeviceSelect"
          />
        </div>
      </div>

      <!-- 底部固定条：当前选中设备的日志文件操作 -->
      <div
        v-if="selectedDevice"
        class="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-secondary/50 px-3.5 py-2"
      >
        <div class="flex items-center gap-2">
          <span class="font-mono text-xs font-semibold text-text-primary">
            {{ selectedDevice.deviceIp }}
          </span>
          <span class="text-xs text-text-muted">日志文件</span>
        </div>
        <div class="flex flex-wrap items-center gap-3">
          <div class="flex items-center gap-1.5">
            <span class="text-xs text-text-muted">详细</span>
            <FileOperationButtons
              :run-id="record.id"
              :unit-id="selectedDevice.unitId"
              file-type="detail"
              :has-file="!!selectedDevice.detailLogPath"
              :exists="selectedDevice.detailLogExists"
              size="small"
            />
          </div>
          <div v-if="selectedDevice.rawLogPath" class="flex items-center gap-1.5">
            <span class="text-xs text-text-muted">原始</span>
            <FileOperationButtons
              :run-id="record.id"
              :unit-id="selectedDevice.unitId"
              file-type="raw"
              :has-file="true"
              :exists="selectedDevice.rawLogExists"
              size="small"
            />
          </div>
          <div v-if="selectedDevice.summaryLogPath" class="flex items-center gap-1.5">
            <span class="text-xs text-text-muted">摘要</span>
            <FileOperationButtons
              :run-id="record.id"
              :unit-id="selectedDevice.unitId"
              file-type="summary"
              :has-file="true"
              :exists="selectedDevice.summaryLogExists"
              size="small"
            />
          </div>
          <div v-if="selectedDevice.journalLogPath" class="flex items-center gap-1.5">
            <span class="text-xs text-text-muted">流水</span>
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
      </div>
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
import { ExternalLink, FolderOpen } from "@lucide/vue";
import { Badge, Button, Dialog, EmptyState } from "@/shared/components/ui";
import { toast } from "@/shared/composables/useToast";
import { ExecutionHistoryAPI } from "../../services/api";
import type {
  ExecutionHistoryRecord,
  DeviceExecutionView,
} from "../../types/executionHistory";
import DeviceExecutionProgressList from "./DeviceExecutionProgressList.vue";
import FileOperationButtons from "./FileOperationButtons.vue";
import { getLogger } from "@/utils/logger";

const logger = getLogger();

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
  set: (val) => emit("update:modelValue", val),
});

// 设备详情相关
const deviceDetails = ref<DeviceExecutionView[]>([]);
const loadingDevices = ref(false);
const selectedDevice = ref<DeviceExecutionView | null>(null);
const deviceFilter = ref<"all" | "issue" | "completed">("all");
const reportPath = ref("");
const reportExists = ref(false);
const openingOutputFolder = ref(false);

const isIssueStatus = (status: string) =>
  ["failed", "partial", "cancelled", "aborted"].includes(status);

const deviceFilterTabs = computed(() => {
  const total = deviceDetails.value.length;
  const issue = deviceDetails.value.filter((d) => isIssueStatus(d.status)).length;
  const completed = deviceDetails.value.filter((d) => d.status === "completed").length;
  const tabs: Array<{ value: "all" | "issue" | "completed"; label: string; count: number }> = [
    { value: "all", label: "全部", count: total },
  ];
  if (issue > 0) {
    tabs.push({ value: "issue", label: "异常", count: issue });
  }
  if (completed > 0) {
    tabs.push({ value: "completed", label: "成功", count: completed });
  }
  return tabs;
});

const filteredDeviceDetails = computed(() => {
  if (deviceFilter.value === "issue") {
    return deviceDetails.value.filter((d) => isIssueStatus(d.status));
  }
  if (deviceFilter.value === "completed") {
    return deviceDetails.value.filter((d) => d.status === "completed");
  }
  return deviceDetails.value;
});

const closeModal = () => {
  emit("update:modelValue", false);
  emit("close");
};

// 加载设备详情
const loadDeviceDetails = async () => {
  if (!props.record?.id) return;

  loadingDevices.value = true;
  try {
    const response = await ExecutionHistoryAPI.getDeviceDetails({
      runId: props.record.id,
    });
    deviceDetails.value = response?.devices || [];
    selectedDevice.value = deviceDetails.value[0] ?? null;
  } catch (error) {
    logger.error("加载设备详情失败", "ExecutionRecordDetail", error);
    deviceDetails.value = [];
    selectedDevice.value = null;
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
    logger.error("加载报告路径失败", "ExecutionRecordDetail", error);
    reportPath.value = "";
    reportExists.value = false;
  }
};

watch(
  () => [props.modelValue, props.record?.id] as const,
  ([visible, recordId], prev) => {
    const wasVisible = prev?.[0] ?? false;
    const prevRecordId = prev?.[1];
    if (visible && recordId && (!wasVisible || recordId !== prevRecordId)) {
      deviceFilter.value = "all";
      selectedDevice.value = null;
      void loadDeviceDetails();
      void loadReportPath();
    } else if (wasVisible && !visible) {
      closeModal();
    }
  },
  { immediate: true },
);

// 处理设备选择
const handleDeviceSelect = (device: DeviceExecutionView) => {
  selectedDevice.value = device;
};

// 打开回显文件夹
const openOutputFolder = async () => {
  if (!props.record?.id) return;

  openingOutputFolder.value = true;
  try {
    const result = await ExecutionHistoryAPI.openRunOutputFolder({
      runId: props.record.id,
    });
    if (result && !result.success) {
      logger.warn(`打开回显文件夹返回失败: runId=${props.record.id}, msg=${result.message}`, "ExecutionRecordDetail");
      toast.error(result.message || "打开回显文件夹失败");
    }
  } catch (error: unknown) {
    logger.error(`打开回显文件夹失败: runId=${props.record.id}`, "ExecutionRecordDetail", error);
    const msg = error instanceof Error ? error.message : String(error);
    toast.error(`打开回显文件夹失败: ${msg}`);
  } finally {
    openingOutputFolder.value = false;
  }
};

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
      logger.warn(`打开报告文件返回失败: runId=${props.record.id}, msg=${result.message}`, "ExecutionRecordDetail");
      toast.error(result.message || "打开报告文件失败");
    }
  } catch (error: unknown) {
    logger.error(`打开报告文件失败: runId=${props.record.id}`, "ExecutionRecordDetail", error);
    const msg = error instanceof Error ? error.message : String(error);
    toast.error(`打开报告文件失败: ${msg}`);
  }
};

// 格式化时间
const formatTime = (timeStr: string) => {
  if (!timeStr) return "-";
  const date = new Date(timeStr);
  if (Number.isNaN(date.getTime())) return timeStr;
  return date.toLocaleString("zh-CN");
};

const formatShortTime = (timeStr: string) => {
  if (!timeStr) return "-";
  const date = new Date(timeStr);
  if (Number.isNaN(date.getTime())) return timeStr;
  return date.toLocaleTimeString("zh-CN", { hour12: false });
};

// 格式化时长
const formatDuration = (ms: number) => {
  if (!ms || ms < 0) return "-";
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) {
    return `${hours}小时${minutes % 60}分${seconds % 60}秒`;
  }
  if (minutes > 0) {
    return `${minutes}分${seconds % 60}秒`;
  }
  return `${seconds}秒`;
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
    aborted: "destructive",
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
