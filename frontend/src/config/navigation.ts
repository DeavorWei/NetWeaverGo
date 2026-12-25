import type { Component } from "vue";
import {
  Activity,
  BookOpen,
  ClipboardCheck,
  Cpu,
  Crosshair,
  FileDiff,
  FolderOpen,
  Globe,
  LayoutTemplate,
  Network,
  Play,
  Plus,
  Search,
  Server,
  Settings,
  Terminal,
  Wrench,
} from "@lucide/vue";

export interface NavItem {
  key: string;
  label: string;
  icon: Component;
  group: string;
}

export interface NavGroup {
  id: string;
  label: string;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    id: "assets",
    label: "资产与巡检",
    items: [
      { key: "Devices", label: "设备资产", icon: Server, group: "资产与巡检" },
      { key: "HardwareInventory", label: "硬件清单", icon: Cpu, group: "资产与巡检" },
      { key: "Inspection", label: "设备巡检", icon: ClipboardCheck, group: "资产与巡检" },
    ],
  },
  {
    id: "automation",
    label: "自动化编排",
    items: [
      { key: "Commands", label: "命令管理", icon: Terminal, group: "自动化编排" },
      { key: "ParseTemplates", label: "解析模板", icon: LayoutTemplate, group: "自动化编排" },
      { key: "Tasks", label: "任务创建", icon: Plus, group: "自动化编排" },
      { key: "TaskExecution", label: "任务执行", icon: Play, group: "自动化编排" },
    ],
  },
  {
    id: "topology",
    label: "拓扑与比对",
    items: [
      { key: "Topology", label: "拓扑图谱", icon: Network, group: "拓扑与比对" },
      { key: "PlanCompare", label: "规划比对", icon: FileDiff, group: "拓扑与比对" },
    ],
  },
  {
    id: "tools",
    label: "网络工具",
    items: [
      { key: "BatchPing", label: "批量 Ping", icon: Crosshair, group: "网络工具" },
      { key: "Tracert", label: "路径探测", icon: Activity, group: "网络工具" },
      { key: "SNMPQuery", label: "SNMP 查询", icon: Search, group: "网络工具" },
      { key: "ConfigForge", label: "配置生成", icon: Wrench, group: "网络工具" },
      { key: "NetworkCalc", label: "子网计算", icon: Globe, group: "网络工具" },
      { key: "ProtocolRef", label: "端口速查", icon: BookOpen, group: "网络工具" },
      { key: "FileServers", label: "文件服务器", icon: FolderOpen, group: "网络工具" },
    ],
  },
];

export const SYSTEM_NAV_ITEMS: NavItem[] = [
  { key: "Settings", label: "系统设置", icon: Settings, group: "系统" },
];

const ALL_NAV_ITEMS: NavItem[] = [
  ...NAV_GROUPS.flatMap((group) => group.items),
  ...SYSTEM_NAV_ITEMS,
];

export function findNavMeta(routeName: string | symbol | null | undefined): NavItem | undefined {
  if (typeof routeName !== "string") return undefined;
  return ALL_NAV_ITEMS.find((item) => item.key === routeName);
}
