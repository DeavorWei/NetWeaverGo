import * as InspectionService from "@/bindings/github.com/NetWeaverGo/core/internal/ui/inspectionservice";
import type {
  InspectionTemplate,
  InspectionItem,
  InspectionResult,
  InspectionGroup,
} from "@/bindings/github.com/NetWeaverGo/core/internal/models/models";
import type { InspectionSummaryVO } from "@/bindings/github.com/NetWeaverGo/core/internal/ui/models";
import type { TaskRun } from "@/bindings/github.com/NetWeaverGo/core/internal/taskexec/models";
import { invoke } from "@/shared/api/invoke";

export type {
  InspectionTemplate,
  InspectionItem,
  InspectionResult,
  InspectionGroup,
  InspectionSummaryVO,
  TaskRun,
};

export const InspectionAPI = {
  /**
   * 获取所有巡检模板列表
   */
  async listTemplates(): Promise<InspectionTemplate[]> {
    return invoke(() => InspectionService.ListInspectionTemplates(), {
      operation: "InspectionService.ListInspectionTemplates",
      notify: false,
    });
  },

  /**
   * 获取指定巡检模板详情
   */
  async getTemplate(id: string): Promise<InspectionTemplate | null> {
    return invoke(() => InspectionService.GetInspectionTemplate(id), {
      operation: "InspectionService.GetInspectionTemplate",
      notify: false,
    });
  },

  /**
   * 保存巡检模板
   */
  async saveTemplate(tpl: InspectionTemplate): Promise<void> {
    return invoke(() => InspectionService.SaveInspectionTemplate(tpl), {
      operation: "InspectionService.SaveInspectionTemplate",
      notify: false,
    });
  },

  /**
   * 删除巡检模板
   */
  async deleteTemplate(id: string): Promise<void> {
    return invoke(() => InspectionService.DeleteInspectionTemplate(id), {
      operation: "InspectionService.DeleteInspectionTemplate",
      notify: false,
    });
  },

  /**
   * 获取指定模板的巡检检查项
   */
  async listItems(templateId: string): Promise<InspectionItem[]> {
    return invoke(() => InspectionService.ListInspectionItems(templateId), {
      operation: "InspectionService.ListInspectionItems",
      notify: false,
    });
  },

  /**
   * 保存巡检检查项
   */
  async saveItem(item: InspectionItem): Promise<void> {
    return invoke(() => InspectionService.SaveInspectionItem(item), {
      operation: "InspectionService.SaveInspectionItem",
      notify: false,
    });
  },

  /**
   * 删除巡检检查项
   */
  async deleteItem(id: number): Promise<void> {
    return invoke(() => InspectionService.DeleteInspectionItem(id), {
      operation: "InspectionService.DeleteInspectionItem",
      notify: false,
    });
  },

  /**
   * 切换检查项启用状态
   */
  async toggleItemEnabled(id: number, enabled: boolean): Promise<void> {
    return invoke(() => InspectionService.ToggleInspectionItemEnabled(id, enabled), {
      operation: "InspectionService.ToggleInspectionItemEnabled",
      notify: false,
    });
  },

  /**
   * 触发设备巡检任务
   */
  async triggerInspection(
    templateId: string,
    deviceIps: string[],
    concurrency = 10
  ): Promise<string> {
    return invoke(() => InspectionService.TriggerInspection(templateId, deviceIps, concurrency), {
      operation: "InspectionService.TriggerInspection",
      notify: false,
    });
  },

  /**
   * 查询巡检结果列表
   */
  async getResults(
    runId = "",
    deviceIp = "",
    status = "",
    severity = ""
  ): Promise<InspectionResult[]> {
    return invoke(
      () => InspectionService.GetInspectionResults(runId, deviceIp, status, severity),
      {
        operation: "InspectionService.GetInspectionResults",
        notify: false,
      }
    );
  },

  /**
   * 获取巡检报告汇总数据
   */
  async getSummary(runId = ""): Promise<InspectionSummaryVO | null> {
    return invoke(() => InspectionService.GetInspectionSummary(runId), {
      operation: "InspectionService.GetInspectionSummary",
      notify: false,
    });
  },

  /**
   * 查询最近巡检任务执行记录
   */
  async listRecentRuns(limit = 20): Promise<TaskRun[]> {
    return invoke(() => InspectionService.ListRecentInspectionRuns(limit), {
      operation: "InspectionService.ListRecentInspectionRuns",
      notify: false,
    });
  },

  /**
   * 导出巡检报告为 CSV (带 UTF-8 BOM)
   */
  async exportCSV(runId = ""): Promise<string> {
    return invoke(() => InspectionService.ExportInspectionCSV(runId), {
      operation: "InspectionService.ExportInspectionCSV",
      notify: false,
    });
  },

  /**
   * 导出巡检报告为结构化 JSON
   */
  async exportJSON(runId = ""): Promise<string> {
    return invoke(() => InspectionService.ExportInspectionJSON(runId), {
      operation: "InspectionService.ExportInspectionJSON",
      notify: false,
    });
  },

  /**
   * 按语言导出巡检报告为 CSV（locale 为空等价于中文，行为与 exportCSV 一致）
   */
  async exportCSVWithLocale(runId = "", locale = ""): Promise<string> {
    return invoke(() => InspectionService.ExportInspectionCSVWithLocale(runId, locale), {
      operation: "InspectionService.ExportInspectionCSVWithLocale",
      notify: false,
    });
  },

  /**
   * 按语言导出巡检报告为结构化 JSON（locale 为空等价于中文）
   */
  async exportJSONWithLocale(runId = "", locale = ""): Promise<string> {
    return invoke(() => InspectionService.ExportInspectionJSONWithLocale(runId, locale), {
      operation: "InspectionService.ExportInspectionJSONWithLocale",
      notify: false,
    });
  },
};
