import * as HardwareInventoryService from "@/bindings/github.com/NetWeaverGo/core/internal/ui/hardwareinventoryservice";
import type { CEASDeviceOverviewVO } from "@/bindings/github.com/NetWeaverGo/core/internal/ui/models";
import type { HardwareTreeVO, NodeVO, BOMAlertVO } from "@/bindings/github.com/NetWeaverGo/core/internal/ceas/models";
import type { BOMWatchlistItem } from "@/bindings/github.com/NetWeaverGo/core/internal/models/models";
import { invoke } from "@/shared/api/invoke";

export type { CEASDeviceOverviewVO, HardwareTreeVO, NodeVO, BOMAlertVO, BOMWatchlistItem };

export const HardwareInventoryAPI = {
  /**
   * 列出所有设备及 CEAS 采集状态概览
   */
  async listCEASDevices(): Promise<CEASDeviceOverviewVO[]> {
    return invoke(() => HardwareInventoryService.ListCEASDevices(), {
      operation: "HardwareInventoryService.ListCEASDevices",
      notify: false,
    });
  },

  /**
   * 获取指定设备的完整硬件树
   */
  async getHardwareTree(deviceIP: string): Promise<HardwareTreeVO | null> {
    return invoke(() => HardwareInventoryService.GetHardwareTree(deviceIP), {
      operation: "HardwareInventoryService.GetHardwareTree",
      notify: false,
    });
  },

  /**
   * 获取指定设备的硬件树，并按 Item / BarCode 白名单过滤（规划方案 §7.2 P3-1）
   */
  async getHardwareTreeFiltered(deviceIP: string, itemWhitelist: string[], barcodeWhitelist: string[]): Promise<HardwareTreeVO | null> {
    return invoke(
      () => HardwareInventoryService.GetHardwareTreeFiltered(deviceIP, itemWhitelist, barcodeWhitelist),
      {
        operation: "HardwareInventoryService.GetHardwareTreeFiltered",
        notify: false,
      }
    );
  },

  /**
   * 懒加载获取子节点
   */
  async getHardwareNodeChildren(deviceIP: string, parentID: string): Promise<(NodeVO | null)[]> {
    return invoke(() => HardwareInventoryService.GetHardwareNodeChildren(deviceIP, parentID), {
      operation: "HardwareInventoryService.GetHardwareNodeChildren",
      notify: false,
    });
  },

  /**
   * 查询 BOM 观察清单列表
   */
  async listBOMWatchlist(): Promise<BOMWatchlistItem[]> {
    return invoke(() => HardwareInventoryService.ListBOMWatchlist(), {
      operation: "HardwareInventoryService.ListBOMWatchlist",
      notify: false,
    });
  },

  /**
   * 新增或更新 BOM 观察清单条目
   */
  async saveBOMWatchlistItem(item: BOMWatchlistItem): Promise<void> {
    return invoke(() => HardwareInventoryService.SaveBOMWatchlistItem(item), {
      operation: "HardwareInventoryService.SaveBOMWatchlistItem",
      notify: false,
    });
  },

  /**
   * 删除 BOM 观察清单条目
   */
  async deleteBOMWatchlistItem(id: number): Promise<void> {
    return invoke(() => HardwareInventoryService.DeleteBOMWatchlistItem(id), {
      operation: "HardwareInventoryService.DeleteBOMWatchlistItem",
      notify: false,
    });
  },

  /**
   * 切换 BOM 观察清单启用状态
   */
  async toggleBOMWatchlistEnabled(id: number, enabled: boolean): Promise<void> {
    return invoke(() => HardwareInventoryService.ToggleBOMWatchlistEnabled(id, enabled), {
      operation: "HardwareInventoryService.ToggleBOMWatchlistEnabled",
      notify: false,
    });
  },

  /**
   * 查询 BOM 批次预警命中明细
   */
  async listBOMAlerts(deviceIP = "", severity = ""): Promise<BOMAlertVO[]> {
    return invoke(() => HardwareInventoryService.ListBOMAlerts(deviceIP, severity), {
      operation: "HardwareInventoryService.ListBOMAlerts",
      notify: false,
    });
  },

  /**
   * 导出预警清单为 CSV
   */
  async exportBOMAlertsCSV(deviceIP = "", severity = ""): Promise<string> {
    return invoke(() => HardwareInventoryService.ExportBOMAlertsCSV(deviceIP, severity), {
      operation: "HardwareInventoryService.ExportBOMAlertsCSV",
      notify: false,
    });
  },

  /**
   * 导出指定设备硬件清单为 CSV
   */
  async exportHardwareInventoryCSV(deviceIP: string): Promise<string> {
    return invoke(() => HardwareInventoryService.ExportHardwareInventoryCSV(deviceIP), {
      operation: "HardwareInventoryService.ExportHardwareInventoryCSV",
      notify: false,
    });
  },

  /**
   * 触发设备 CEAS 硬件采集任务
   */
  async triggerCEASCollect(deviceIPs: string[]): Promise<string> {
    return invoke(() => HardwareInventoryService.TriggerCEASCollect(deviceIPs), {
      operation: "HardwareInventoryService.TriggerCEASCollect",
      notify: false,
    });
  },
};
