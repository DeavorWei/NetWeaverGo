<template>
  <div class="animate-slide-in flex h-full flex-col gap-4">
    <PageHeader
      title="规划比对"
      description="导入固定模板 CSV，执行实际拓扑与规划链路的差异比对"
    />

    <div class="flex min-h-0 flex-1 gap-4">
    <!-- 左侧面板 -->
    <div class="scrollbar-custom flex w-[340px] shrink-0 flex-col gap-4 overflow-y-auto pr-1">

      <!-- 1. 数据准备 -->
      <Card>
        <template #header>
          <div class="flex items-center gap-2 text-sm font-semibold">
            <span class="inline-flex size-5 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground">1</span>
            数据准备
          </div>
        </template>
        <div class="flex flex-col gap-3">
          <div class="text-xs text-muted-foreground">请先下载模板，填写后一键导入系统</div>
          <div class="flex items-center gap-2">
            <Button variant="outline" size="sm" @click="downloadTemplate" class="flex-1">
              <Download class="size-3.5" aria-hidden="true" />
              下载模板
            </Button>
            <Button variant="default" size="sm" @click="selectAndImportCSV" :loading="importing" class="flex-1">
              <FolderOpen class="size-3.5" aria-hidden="true" />
              导入数据
            </Button>
            <Button variant="outline" size="sm" @click="showManageDialog = true" class="flex-1">
              <Settings class="size-3.5" aria-hidden="true" />
              管理
            </Button>
          </div>
        </div>
      </Card>

      <!-- 2. 比对参数 -->
      <Card>
        <template #header>
          <div class="flex items-center gap-2 text-sm font-semibold">
            <span class="inline-flex size-5 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground">2</span>
            比对参数
          </div>
        </template>
        <div class="flex flex-col gap-3.5">
          <div>
            <div class="mb-1.5 text-xs text-muted-foreground">拓扑运行任务（实际数据）</div>
            <Select
              :model-value="selectedRunId"
              @update:model-value="(val) => { selectedRunId = String(val); }"
              placeholder="请选择拓扑运行记录"
              class="w-full"
              :options="topologyRunOptions"
            />
          </div>
          <div>
            <div class="mb-1.5 text-xs text-muted-foreground">规划文件（期望数据）</div>
            <Select
              :model-value="selectedPlanID"
              @update:model-value="(val) => { selectedPlanID = String(val); }"
              placeholder="请选择规划文件"
              class="w-full"
              :options="planOptions"
            />
          </div>
        </div>
      </Card>

      <!-- 3. 执行与导出 -->
      <Card>
        <div class="flex flex-col gap-3.5">
          <Button
            variant="default"
            size="lg"
            class="w-full font-medium"
            @click="compareNow"
            :disabled="!selectedRunId || !selectedPlanID"
            :loading="comparing"
          >
            <ChartLine class="size-4" aria-hidden="true" />
            开始比对
          </Button>

          <div class="flex items-center justify-between gap-3">
            <span class="text-xs text-muted-foreground">比对完成后可导出报告</span>
            <details class="relative">
              <summary
                class="inline-flex h-8 list-none items-center rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors"
                :class="compareResult.reportId ? 'cursor-pointer hover:bg-bg-hover' : 'cursor-not-allowed opacity-50'"
                :aria-disabled="!compareResult.reportId"
                @click="!compareResult.reportId && $event.preventDefault()"
              >
                导出报告<ChevronDown class="ml-1 size-3.5" aria-hidden="true" />
              </summary>
              <div
                v-if="compareResult.reportId"
                class="absolute right-0 z-10 mt-1 w-40 rounded-xl border border-border bg-popover p-1 shadow-lg"
                @click="($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open')"
              >
                <Button variant="ghost" size="sm" class="w-full justify-start" @click="exportReport('html')">导出为 HTML</Button>
                <Button variant="ghost" size="sm" class="w-full justify-start" @click="exportReport('csv')">导出为 CSV</Button>
                <Button variant="ghost" size="sm" class="w-full justify-start" @click="exportReport('json')">导出为 JSON</Button>
              </div>
            </details>
          </div>
          <div v-if="lastExportPath" class="break-all text-xs text-success">
            已导出: {{ lastExportPath }}
          </div>
        </div>
      </Card>
    </div>

    <!-- 右侧结果展示区 -->
    <div class="flex min-w-0 flex-1 flex-col gap-4">
      <!-- 统计指标 -->
      <div class="grid shrink-0 grid-cols-4 gap-3">
        <div class="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
          <div class="text-xs text-muted-foreground">规划链路</div>
          <div class="mt-1 font-mono text-2xl font-semibold text-foreground tabular-nums">{{ compareResult.totalPlanned }}</div>
        </div>
        <div class="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
          <div class="text-xs text-muted-foreground">实际链路</div>
          <div class="mt-1 font-mono text-2xl font-semibold text-foreground tabular-nums">{{ compareResult.totalActual }}</div>
        </div>
        <div class="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
          <div class="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span class="size-1.5 rounded-full bg-success" aria-hidden="true" />完全匹配
          </div>
          <div class="mt-1 font-mono text-2xl font-semibold text-success tabular-nums">{{ compareResult.matched }}</div>
        </div>
        <div class="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
          <div class="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span class="size-1.5 rounded-full bg-error" aria-hidden="true" />差异总数
          </div>
          <div class="mt-1 font-mono text-2xl font-semibold text-error tabular-nums">{{ totalDiff }}</div>
        </div>
      </div>

      <!-- 差异明细表格 -->
      <Card
        :padded="false"
        class="flex min-h-0 flex-1 flex-col [&>div]:flex [&>div]:min-h-0 [&>div]:flex-1 [&>div]:flex-col"
      >
        <template #header>
          <div class="flex items-center gap-2 px-4 py-3 text-sm font-medium">
            <List class="size-4 text-text-secondary" aria-hidden="true" />
            差异明细
          </div>
        </template>
        <EmptyState
          v-if="allDiffItems.length === 0 && !compareResult.reportId"
          :icon="ChartColumn"
          title="等待执行比对"
          description="请在左侧配置参数并执行比对，结果将显示在这里"
          class="flex-1"
        />
        <EmptyState
          v-else-if="allDiffItems.length === 0"
          :icon="Check"
          title="完全匹配，暂无差异"
          class="flex-1"
        />
        <div v-else class="scrollbar-custom min-h-0 flex-1 overflow-auto">
          <table class="w-full border-collapse text-left text-[13px]">
            <thead class="sticky top-0 z-10 border-b border-border bg-muted text-xs font-medium text-text-secondary">
              <tr>
                <th class="w-[150px] px-4 py-2.5 font-medium">差异类型</th>
                <th class="min-w-[140px] px-4 py-2.5 font-medium">源设备 IP</th>
                <th class="min-w-[130px] px-4 py-2.5 font-medium">源接口</th>
                <th class="min-w-[140px] px-4 py-2.5 font-medium">目标设备 IP</th>
                <th class="min-w-[130px] px-4 py-2.5 font-medium">目标接口</th>
                <th class="min-w-[240px] px-4 py-2.5 font-medium">原因说明</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border/70">
              <tr
                v-for="(row, idx) in allDiffItems"
                :key="`${row.diffType}-${row.aMgmtIp}-${row.aIf}-${row.bMgmtIp}-${row.bIf}-${idx}`"
                class="transition-colors hover:bg-bg-hover/40"
              >
                <td class="px-4 py-2.5 align-top">
                  <Badge size="sm" :variant="diffBadgeVariant(row.diffType)">
                    {{ row.diffType }}
                  </Badge>
                </td>
                <td class="px-4 py-2.5 align-top">
                  <div class="inline-block whitespace-normal break-all rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                    {{ formatDeviceIP(row.aMgmtIp, row.aDeviceName) }}
                  </div>
                </td>
                <td class="px-4 py-2.5 align-top">
                  <div class="inline-block whitespace-normal break-all rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                    {{ row.aIf }}
                  </div>
                </td>
                <td class="px-4 py-2.5 align-top">
                  <div class="inline-block whitespace-normal break-all rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                    {{ formatDeviceIP(row.bMgmtIp, row.bDeviceName) }}
                  </div>
                </td>
                <td class="px-4 py-2.5 align-top">
                  <div class="inline-block whitespace-normal break-all rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                    {{ row.bIf }}
                  </div>
                </td>
                <td class="px-4 py-2.5 align-top text-xs text-text-secondary">
                  <div class="whitespace-pre-wrap">{{ row.reason }}</div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </Card>
    </div>
    </div>

    <!-- 管理弹窗 -->
    <Dialog
      v-model:open="showManageDialog"
      title="规划文件管理"
      size="xl"
      :padded="false"
      class="h-[84vh]"
      body-class="flex flex-1 flex-col overflow-hidden"
    >
      <div class="flex shrink-0 items-center justify-between border-b border-border/80 bg-muted/20 px-4 py-2.5">
        <Button variant="destructive" size="sm" :disabled="selectedFiles.length === 0" @click="batchDelete">
          批量删除
        </Button>
        <span v-if="selectedFiles.length > 0" class="text-xs text-muted-foreground tabular-nums">
          已选择 {{ selectedFiles.length }} 项
        </span>
      </div>
      <div class="scrollbar-custom min-h-0 flex-1 overflow-auto">
        <EmptyState
          v-if="plans.length === 0"
          title="暂无规划文件"
          description="请先在主界面导入 CSV 规划文件"
          class="h-full"
        />
        <table v-else class="w-full border-collapse text-left text-xs">
          <thead class="sticky top-0 z-10 border-b border-border bg-muted text-xs font-medium text-text-secondary">
            <tr>
              <th class="w-11 px-3 py-2">
                <Checkbox
                  :model-value="selectAllState"
                  aria-label="全选规划文件"
                  @update:model-value="toggleSelectAll"
                />
              </th>
              <th class="min-w-[200px] px-3 py-2 font-medium">文件名</th>
              <th class="w-[90px] px-3 py-2 font-medium">链路数</th>
              <th class="w-[170px] px-3 py-2 font-medium">导入时间</th>
              <th class="w-[120px] px-3 py-2 font-medium">操作</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-border/70">
            <tr
              v-for="row in plans"
              :key="row.id"
              class="transition-colors hover:bg-muted/40"
            >
              <td class="px-3 py-2">
                <Checkbox
                  :model-value="isFileSelected(row.id)"
                  :aria-label="`选择 ${row.fileName}`"
                  @update:model-value="(checked) => toggleFileSelection(row.id, checked)"
                />
              </td>
              <td class="px-3 py-2 break-all text-foreground">{{ row.fileName }}</td>
              <td class="px-3 py-2 font-mono tabular-nums">{{ row.totalLinks }}</td>
              <td class="px-3 py-2 whitespace-nowrap text-muted-foreground">{{ new Date(row.importedAt).toLocaleString() }}</td>
              <td class="px-3 py-2 whitespace-nowrap">
                <div class="flex items-center gap-2">
                  <Button variant="link" size="sm" class="h-auto px-1 py-0" @click="previewPlan(row)">预览</Button>
                  <Button variant="link" size="sm" class="h-auto px-1 py-0 text-destructive hover:text-destructive/80" @click="deletePlan(row)">删除</Button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </Dialog>

    <!-- 预览弹窗 -->
    <Dialog
      v-model:open="showPreviewDialog"
      :title="`预览: ${previewTitle}`"
      size="xl"
      :padded="false"
      class="h-[84vh]"
      body-class="flex flex-1 flex-col overflow-hidden"
    >
      <div class="scrollbar-custom min-h-0 flex-1 overflow-auto">
        <div v-if="previewLoading" class="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 class="size-4 animate-spin" aria-hidden="true" />
          <span>正在加载预览数据...</span>
        </div>
        <EmptyState
          v-else-if="previewData.length === 0"
          title="暂无预览数据"
          class="h-full"
        />
        <table v-else class="w-full border-collapse text-left text-xs">
          <thead class="sticky top-0 z-10 border-b border-border bg-muted text-xs font-medium text-text-secondary">
            <tr>
              <th class="min-w-[140px] px-3 py-2 font-medium">源设备IP</th>
              <th class="min-w-[120px] px-3 py-2 font-medium">源接口</th>
              <th class="min-w-[140px] px-3 py-2 font-medium">目标设备IP</th>
              <th class="min-w-[120px] px-3 py-2 font-medium">目标接口</th>
              <th class="w-[100px] px-3 py-2 font-medium">类型</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-border/70">
            <tr
              v-for="(row, idx) in previewData"
              :key="`${row.aMgmtIp}-${row.aIf}-${row.bMgmtIp}-${row.bIf}-${idx}`"
              class="transition-colors hover:bg-muted/40"
            >
              <td class="px-3 py-2 font-mono">{{ row.aMgmtIp }}</td>
              <td class="px-3 py-2 font-mono">{{ row.aIf }}</td>
              <td class="px-3 py-2 font-mono">{{ row.bMgmtIp }}</td>
              <td class="px-3 py-2 font-mono">{{ row.bIf }}</td>
              <td class="px-3 py-2">{{ row.linkType }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </Dialog>

    <!-- 删除确认弹窗 -->
    <ConfirmDialog
      v-model:open="confirmDialogOpen"
      :title="confirmDialogTitle"
      :message="confirmDialogMessage"
      confirm-text="确定"
      cancel-text="取消"
      variant="destructive"
      :loading="confirmDialogLoading"
      @confirm="handleConfirmAction"
      @cancel="handleConfirmCancel"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { createModuleLogger } from "@/utils/logger";
import { isLoggedError } from "@/shared/api/invoke";

const log = createModuleLogger("PlanCompare");
import {
  ChartColumn,
  ChartLine,
  Check,
  ChevronDown,
  Download,
  FolderOpen,
  List,
  Loader2,
  Settings,
} from "@lucide/vue";
import { Dialogs } from "@wailsio/runtime";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Select,
  PageHeader,
} from "@/shared/components/ui";
import { toast } from "@/shared/composables/useToast";
import {
  PlanCompareAPI,
  type CompareResult,
  type DiffItem,
  type PlanUploadView,
} from "../services/api";
import { useTaskexecStore } from "../stores/taskexecStore";

const taskexecStore = useTaskexecStore();

function formatTime(timeStr?: string) {
  if (!timeStr) return "";
  const d = new Date(timeStr);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatFileName(fileName: string) {
  if (!fileName) return "";
  return fileName.replace(/^\d{8}_\d{6}_/, "");
}

const importPath = ref("");
const importing = ref(false);
const comparing = ref(false);
const lastExportPath = ref("");

const selectedPlanID = ref("");
const selectedRunId = ref("");
const plans = ref<PlanUploadView[]>([]);

const showManageDialog = ref(false);
const showPreviewDialog = ref(false);
const selectedFileIds = ref<Set<string>>(new Set());
const previewData = ref<Awaited<ReturnType<typeof PlanCompareAPI.getPlanFilePreview>>>([]);
const previewTitle = ref("");
const previewLoading = ref(false);

const confirmDialogOpen = ref(false);
const confirmDialogTitle = ref("提示");
const confirmDialogMessage = ref("");
const confirmDialogLoading = ref(false);
const pendingConfirmAction = ref<(() => Promise<void>) | null>(null);

// 从统一运行时获取拓扑运行记录
const topologyRuns = computed(() => {
  return taskexecStore.runHistory.filter(
    (run) => run.runKind === "topology" && run.status !== "running"
  );
});

const topologyRunOptions = computed(() => [
  { label: "请选择拓扑运行记录", value: "" },
  ...topologyRuns.value.map((run) => ({
    label: `[${formatTime(run.startedAt)}] ${run.taskName || run.runId.slice(0, 8)} - ${run.status} (${run.successUnits}/${run.totalUnits})`,
    value: run.runId,
  })),
]);

const planOptions = computed(() => [
  { label: "请选择规划文件", value: "" },
  ...plans.value.map((plan) => ({
    label: `[${formatTime(plan.importedAt)}] ${formatFileName(plan.fileName)} (${plan.totalLinks})`,
    value: plan.id,
  })),
]);

const selectedFiles = computed(() => {
  return plans.value.filter((plan) => selectedFileIds.value.has(plan.id));
});

const selectAllState = computed<boolean | "indeterminate">(() => {
  if (plans.value.length === 0 || selectedFileIds.value.size === 0) return false;
  if (selectedFileIds.value.size === plans.value.length) return true;
  return "indeterminate";
});

function isFileSelected(id: string): boolean {
  return selectedFileIds.value.has(id);
}

function toggleFileSelection(id: string, checked: boolean | "indeterminate") {
  const next = new Set(selectedFileIds.value);
  if (checked === true) {
    next.add(id);
  } else {
    next.delete(id);
  }
  selectedFileIds.value = next;
}

function toggleSelectAll(checked: boolean | "indeterminate") {
  if (checked === true) {
    selectedFileIds.value = new Set(plans.value.map((plan) => plan.id));
  } else {
    selectedFileIds.value = new Set();
  }
}

const compareResult = ref<CompareResult>({
  reportId: "",
  totalPlanned: 0,
  totalActual: 0,
  matched: 0,
  missingLinks: [],
  unexpectedLinks: [],
  inconsistentItems: [],
});

const allDiffItems = computed<DiffItem[]>(() => {
  return [
    ...(compareResult.value.missingLinks || []),
    ...(compareResult.value.unexpectedLinks || []),
    ...(compareResult.value.inconsistentItems || []),
  ];
});

const totalDiff = computed(() => allDiffItems.value.length);

function diffBadgeVariant(diffType: string): "destructive" | "warning" | "info" {
  if (diffType.includes("missing") || diffType.includes("mismatch")) {
    return "destructive";
  }
  if (diffType.includes("unexpected") || diffType.includes("one_side")) {
    return "warning";
  }
  return "info";
}

function formatDeviceIP(ip?: string, name?: string) {
  let val = ip || name || "";
  // 移除结尾的空格和多余的 .
  val = val.replace(/[\s.]+$/, "");
  // 移除可能存在的设备类型前缀 (如 endpoint:192.168.1.1 -> 192.168.1.1)
  const match = val.match(/^[a-zA-Z]+:(.*)$/);
  if (match) {
    val = match[1] || "";
  }
  return val;
}

async function loadBaseData() {
  try {
    const [planList] = await Promise.all([
      PlanCompareAPI.listPlanFiles(50),
      taskexecStore.loadRunHistory(50), // 加载统一运行时历史
    ]);
    plans.value = planList || [];
    const validIds = new Set(plans.value.map((plan) => plan.id));
    const nextSelected = new Set<string>();
    for (const id of selectedFileIds.value) {
      if (validIds.has(id)) nextSelected.add(id);
    }
    selectedFileIds.value = nextSelected;
  } catch (err) {
    if (!isLoggedError(err)) log.error("加载规划比对基础数据失败", err);
    toast.error("加载规划文件或运行历史失败");
  }
}

async function selectAndImportCSV() {
  if (importing.value) return;
  try {
    const file = await Dialogs.OpenFile({
      Title: "选择规划文件 (CSV)",
      Filters: [{ DisplayName: "CSV Files (*.csv)", Pattern: "*.csv" }],
      CanChooseFiles: true,
      CanChooseDirectories: false,
      AllowsMultipleSelection: false,
    });
    if (file) {
      importPath.value = Array.isArray(file) ? file[0] : file;
      if (importPath.value) {
        await importPlan();
      }
    }
  } catch (err: any) {
    if (!isLoggedError(err)) log.error("选择并导入规划文件异常", err);
    toast.error(err.message || String(err));
  }
}

async function importPlan() {
  if (!importPath.value || importing.value) return;
  importing.value = true;
  try {
    const result = await PlanCompareAPI.importPlanCSV(importPath.value);
    if (result?.planFileId) {
      selectedPlanID.value = result.planFileId;
      log.info(`导入规划 CSV 成功: planFileId=${result.planFileId}, totalLinks=${result.totalLinks}`);
      toast.success(`导入成功，共 ${result.totalLinks} 条链路`);
    }
    await loadBaseData();
  } catch (error: any) {
    if (!isLoggedError(error)) log.error("导入规划文件失败", error);
    toast.error(error?.message || "导入失败，请检查文件路径和格式");
  } finally {
    importing.value = false;
  }
}

async function downloadTemplate() {
  const header = ["源设备IP", "源接口", "目标设备IP", "目标接口"];
  const csvContent = "\uFEFF" + header.join(",") + "\n";
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const fileName = "规划导入模板.csv";

  try {
    if ("showSaveFilePicker" in window) {
      const handle = await (window as any).showSaveFilePicker({
        suggestedName: fileName,
        types: [
          {
            description: "CSV 文件",
            accept: { "text/csv": [".csv"] },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
    } else {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.setAttribute("href", url);
      link.setAttribute("download", fileName);
      link.style.visibility = "hidden";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    }
  } catch (err: any) {
    if (err.name !== "AbortError") {
      log.error("下载规划模板失败", err);
    }
  }
}

async function compareNow() {
  if (!selectedRunId.value || !selectedPlanID.value || comparing.value) return;
  comparing.value = true;
  try {
    const result = await PlanCompareAPI.compare(selectedRunId.value, selectedPlanID.value);
    if (result) {
      compareResult.value = result;
      log.info(`规划比对完成: runId=${selectedRunId.value}, planId=${selectedPlanID.value}, reportId=${result.reportId}, matched=${result.matched}`);
      toast.success(`比对完成，匹配 ${result.matched} 条链路`);
    }
  } catch (error: any) {
    if (!isLoggedError(error)) log.error("规划比对失败", error);
    toast.error(error?.message || "比对失败，请重试");
  } finally {
    comparing.value = false;
  }
}

async function exportReport(format: "json" | "csv" | "html") {
  if (!compareResult.value.reportId) return;

  const defaultExt = format === "html" ? "html" : format;
  try {
    const savePath = await Dialogs.SaveFile({
      Title: "导出报告",
      Filename: `规划比对差异_${compareResult.value.reportId.slice(5, 13)}.${defaultExt}`,
      Filters: [{ DisplayName: `${format.toUpperCase()} 文件`, Pattern: `*.${defaultExt}` }],
    });

    if (!savePath) return; // 用户取消

    lastExportPath.value = await PlanCompareAPI.exportDiffReport(
      compareResult.value.reportId,
      format,
      savePath
    );
    log.info(`导出规划比对报告成功: reportId=${compareResult.value.reportId}, format=${format}`);
    toast.success("报告导出成功");
  } catch (err: any) {
    const errMsg = err.message || String(err);
    if (errMsg === "cancel" || errMsg.includes("cancelled by user")) {
      toast.info("用户已取消");
    } else {
      if (!isLoggedError(err)) log.error(`导出规划比对报告失败: format=${format}`, err);
      toast.error(errMsg || "导出报告失败");
    }
  }
}

function openConfirmDialog(title: string, message: string, action: () => Promise<void>) {
  confirmDialogTitle.value = title;
  confirmDialogMessage.value = message;
  pendingConfirmAction.value = action;
  confirmDialogOpen.value = true;
}

function handleConfirmCancel() {
  pendingConfirmAction.value = null;
}

async function handleConfirmAction() {
  if (!pendingConfirmAction.value || confirmDialogLoading.value) return;
  confirmDialogLoading.value = true;
  try {
    await pendingConfirmAction.value();
    confirmDialogOpen.value = false;
    pendingConfirmAction.value = null;
  } finally {
    confirmDialogLoading.value = false;
  }
}

function batchDelete() {
  if (selectedFiles.value.length === 0) return;
  const ids = selectedFiles.value.map((f) => f.id);
  openConfirmDialog("提示", `确定删除选中的 ${ids.length} 个文件吗？`, async () => {
    try {
      await PlanCompareAPI.deletePlanFiles(ids);
      toast.success("批量删除成功");
      if (ids.includes(selectedPlanID.value)) {
        selectedPlanID.value = "";
      }
      selectedFileIds.value = new Set();
      await loadBaseData();
    } catch (e) {
      if (!isLoggedError(e)) log.error(`批量删除规划文件失败: count=${ids.length}`, e);
      toast.error("批量删除失败");
    }
  });
}

function deletePlan(row: PlanUploadView) {
  openConfirmDialog("提示", `确定删除文件 ${row.fileName} 吗？`, async () => {
    try {
      await PlanCompareAPI.deletePlanFiles([row.id]);
      toast.success("删除成功");
      if (selectedPlanID.value === row.id) {
        selectedPlanID.value = "";
      }
      const next = new Set(selectedFileIds.value);
      next.delete(row.id);
      selectedFileIds.value = next;
      await loadBaseData();
    } catch (e) {
      if (!isLoggedError(e)) log.error(`删除规划文件失败: id=${row.id}`, e);
      toast.error("删除失败");
    }
  });
}

async function previewPlan(row: PlanUploadView) {
  previewTitle.value = row.fileName;
  showPreviewDialog.value = true;
  previewLoading.value = true;
  try {
    previewData.value = (await PlanCompareAPI.getPlanFilePreview(row.id, 100)) || [];
  } catch (e) {
    if (!isLoggedError(e)) log.error(`预览规划文件失败: id=${row.id}`, e);
    toast.error("获取预览数据失败");
  } finally {
    previewLoading.value = false;
  }
}

onMounted(() => {
  void loadBaseData();
});
</script>
