<template>
  <div class="flex flex-col gap-1.5">
    <!-- 加载状态 -->
    <div v-if="loading" class="flex flex-col items-center justify-center gap-2 py-12 text-text-muted">
      <div class="size-6 animate-spin rounded-full border-2 border-border border-t-accent"></div>
      <span class="text-xs">加载设备执行详情...</span>
    </div>

    <!-- 空状态 -->
    <div v-else-if="devices.length === 0" class="flex flex-col items-center justify-center gap-2 py-12 text-text-muted">
      <Monitor class="size-8 opacity-40" aria-hidden="true" />
      <p class="m-0 text-xs">暂无设备执行记录</p>
    </div>

    <!-- 紧凑设备进度列表（由外层唯一滚动容器控制滚动，避免嵌套双滚动条） -->
    <template v-else>
      <div
        v-for="device in devices"
        :key="device.unitId"
        role="button"
        tabindex="0"
        class="cursor-pointer rounded-lg border px-3 py-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        :class="
          isSelected(device)
            ? 'border-accent bg-accent-bg/70'
            : 'border-border/80 bg-bg-secondary/60 hover:border-accent/50 hover:bg-bg-tertiary/60'
        "
        @click="selectDevice(device)"
        @keydown.enter.prevent="selectDevice(device)"
        @keydown.space.prevent="selectDevice(device)"
      >
        <div class="flex items-center justify-between gap-3">
          <!-- 左侧：状态点 + IP + 状态标签 -->
          <div class="flex min-w-0 items-center gap-2">
            <span class="size-2 shrink-0 rounded-full" :class="statusDotClass(device.status)"></span>
            <span class="truncate font-mono text-sm font-semibold text-text-primary">
              {{ device.deviceIp }}
            </span>
            <span
              v-if="device.unitLabel"
              class="shrink-0 rounded border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-text-secondary"
            >
              {{ device.unitLabel }}
            </span>
            <span
              class="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium"
              :class="statusBadgeClass(device.status)"
            >
              {{ getStatusText(device.status) }}
            </span>
          </div>

          <!-- 右侧：步数 + 单条紧凑进度条 + 耗时 -->
          <div class="flex shrink-0 items-center gap-3">
            <div class="flex items-center gap-2">
              <span class="font-mono text-xs text-text-secondary tabular-nums">
                {{ device.doneSteps }}/{{ device.totalSteps }}
              </span>
              <div class="h-1.5 w-20 overflow-hidden rounded-full bg-bg-tertiary">
                <div
                  class="h-full rounded-full transition-[width] duration-300"
                  :class="progressBarClass(device.status)"
                  :style="{ width: `${Math.min(100, Math.max(0, device.progress))}%` }"
                ></div>
              </div>
            </div>
            <span class="w-12 text-right font-mono text-[11px] text-text-muted tabular-nums">
              {{ device.durationMs ? formatDuration(device.durationMs) : "-" }}
            </span>
          </div>
        </div>

        <!-- 错误信息（仅出错时展示） -->
        <div
          v-if="device.errorMessage"
          class="mt-1.5 flex items-start gap-1.5 rounded bg-error-bg px-2 py-1 text-xs text-error"
          :title="device.errorMessage"
        >
          <AlertCircle class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span class="line-clamp-2 break-all">{{ device.errorMessage }}</span>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { AlertCircle, Monitor } from "@lucide/vue";
import type { DeviceExecutionView } from "../../types/executionHistory";

const props = defineProps<{
  runId: string;
  devices: DeviceExecutionView[];
  loading: boolean;
  selectedUnitId?: string;
}>();

const emit = defineEmits<{
  (e: "select", device: DeviceExecutionView): void;
}>();

const internalSelectedId = ref<string>("");

const isSelected = (device: DeviceExecutionView): boolean => {
  const activeId = props.selectedUnitId ?? internalSelectedId.value;
  return activeId === device.unitId;
};

const selectDevice = (device: DeviceExecutionView) => {
  internalSelectedId.value = device.unitId;
  emit("select", device);
};

const getStatusText = (status: string): string => {
  const statusMap: Record<string, string> = {
    pending: "等待中",
    running: "执行中",
    completed: "已完成",
    failed: "失败",
    cancelled: "已取消",
    partial: "部分完成",
  };
  return statusMap[status] || status;
};

const statusDotClass = (status: string): string => {
  switch (status) {
    case "running":
      return "bg-accent animate-pulse";
    case "completed":
      return "bg-success";
    case "partial":
      return "bg-warning";
    case "failed":
    case "cancelled":
      return "bg-error";
    default:
      return "bg-text-muted";
  }
};

const statusBadgeClass = (status: string): string => {
  switch (status) {
    case "running":
      return "bg-accent-bg text-accent";
    case "completed":
      return "bg-success-bg text-success";
    case "partial":
      return "bg-warning-bg text-warning";
    case "failed":
    case "cancelled":
      return "bg-error-bg text-error";
    default:
      return "bg-bg-hover text-text-muted";
  }
};

const progressBarClass = (status: string): string => {
  switch (status) {
    case "running":
      return "bg-accent";
    case "completed":
      return "bg-success";
    case "partial":
      return "bg-warning";
    case "failed":
    case "cancelled":
      return "bg-error";
    default:
      return "bg-text-muted";
  }
};

const formatDuration = (ms: number): string => {
  if (!ms || ms < 0) return "-";
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) {
    return `${hours}h${minutes % 60}m`;
  }
  if (minutes > 0) {
    return `${minutes}m${seconds % 60}s`;
  }
  return `${seconds}s`;
};
</script>
