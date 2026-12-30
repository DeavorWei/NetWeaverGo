<template>
  <div class="inline-flex items-center gap-1.5">
    <template v-if="hasFile">
      <!-- 打开文件按钮 -->
      <Tooltip :content="`打开${fileTypeText}`">
        <span class="inline-flex">
          <Button
            variant="ghost"
            :size="buttonSize"
            class="gap-1.5"
            :aria-label="`打开${fileTypeText}`"
            :disabled="!exists"
            @click="handleOpenFile"
          >
            <ExternalLink class="size-3.5 shrink-0" aria-hidden="true" />
            <span v-if="showText">打开</span>
          </Button>
        </span>
      </Tooltip>

      <!-- 打开文件夹按钮 -->
      <Tooltip :content="`打开${fileTypeText}所在文件夹`">
        <span class="inline-flex">
          <Button
            variant="ghost"
            :size="buttonSize"
            class="gap-1.5"
            :aria-label="`打开${fileTypeText}所在文件夹`"
            :disabled="!exists"
            @click="handleOpenFolder"
          >
            <FolderOpen class="size-3.5 shrink-0" aria-hidden="true" />
            <span v-if="showText">文件夹</span>
          </Button>
        </span>
      </Tooltip>
    </template>

    <!-- 文件不存在提示 -->
    <span v-if="hasFile && !exists" class="text-xs text-text-muted italic">
      文件不存在
    </span>

    <!-- 无文件提示 -->
    <span v-else-if="!hasFile" class="text-xs text-text-muted italic">
      无{{ fileTypeText }}
    </span>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { createModuleLogger } from "@/utils/logger";
import { isLoggedError } from "@/shared/api/invoke";

const log = createModuleLogger("FileOperationButtons");
import { ExternalLink, FolderOpen } from "@lucide/vue";
import { Button, Tooltip } from "@/shared/components/ui";
import { toast } from "@/shared/composables/useToast";
import { ExecutionHistoryAPI } from "../../services/api";
import type { FileType } from "../../types/executionHistory";

const props = defineProps<{
  runId: string;
  unitId?: string;
  fileType: FileType;
  hasFile?: boolean; // 是否有该类型文件
  exists?: boolean; // 文件是否存在
  size?: "small" | "medium" | "large";
  showText?: boolean;
}>();

const buttonSize = computed(() => {
  if (props.size === "small") return "sm";
  if (props.size === "large") return "lg";
  return undefined;
});

const fileTypeText = computed(() => {
  const textMap: Record<string, string> = {
    detail: "详细日志",
    raw: "原始日志",
    report: "报告",
    summary: "摘要日志",
    journal: "流水日志",
  };
  return textMap[props.fileType] || "文件";
});

// 打开文件 - 使用系统默认应用打开
const handleOpenFile = async () => {
  try {
    const result = await ExecutionHistoryAPI.openFileWithDefaultApp({
      runId: props.runId,
      unitId: props.unitId || "",
      fileType: props.fileType,
    });

    if (result && !result.success) {
      log.warn(`打开文件返回失败: runId=${props.runId}, fileType=${props.fileType}, msg=${result.message}`);
      toast.error(result.message || "打开文件失败");
    }
  } catch (error: unknown) {
    if (!isLoggedError(error)) log.error(`打开文件失败: runId=${props.runId}, fileType=${props.fileType}`, error);
    toast.error(`打开${fileTypeText.value}失败: ${String(error)}`);
  }
};

// 打开文件夹 - 打开所在文件夹并选中文件
const handleOpenFolder = async () => {
  try {
    const result = await ExecutionHistoryAPI.openFileLocation({
      runId: props.runId,
      unitId: props.unitId || "",
      fileType: props.fileType,
    });

    if (result && !result.success) {
      log.warn(`打开文件夹返回失败: runId=${props.runId}, fileType=${props.fileType}, msg=${result.message}`);
      toast.error(result.message || "打开文件夹失败");
    }
  } catch (error: unknown) {
    if (!isLoggedError(error)) log.error(`打开文件夹失败: runId=${props.runId}, fileType=${props.fileType}`, error);
    toast.error(`打开文件夹失败: ${String(error)}`);
  }
};
</script>
