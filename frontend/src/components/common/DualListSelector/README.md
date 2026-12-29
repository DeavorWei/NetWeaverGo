# DualListSelector 双列表选择器

基于 Reka UI `Dialog`（经 `@/shared/components/ui` 封装）与 Tailwind CSS v4 设计令牌实现的双列表选择器，支持分组/标签/协议筛选、关键词搜索、批量移动与已选去重。

## 目录结构

```text
DualListSelector/
├── DualListSelector.vue            # 弹窗容器、工具栏与移动逻辑
├── components/
│   ├── SourcePanel.vue             # 左侧可选列表
│   ├── TargetPanel.vue             # 右侧已选列表
│   └── ActionButtons.vue           # 右移/左移/全部右移/全部左移按钮
├── composables/
│   └── useDualListSelection.ts     # 筛选、搜索、选中与统计状态
├── types/
│   └── dualListSelector.ts         # 类型与 DEFAULT_CONFIG
└── index.ts                        # 组件、类型、常量与 composable 导出
```

## 基础用法

```vue
<template>
  <div>
    <button @click="showSelector = true">打开选择器</button>

    <DualListSelector
      v-model:visible="showSelector"
      :source-data="deviceList"
      :target-data="selectedDevices"
      :group-data="groupData"
      :tag-data="tagData"
      :protocol-data="protocolData"
      :config="selectorConfig"
      @confirm="handleConfirm"
      @cancel="handleCancel"
      @change="handleChange"
    />
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { DualListSelector } from "@/components/common/DualListSelector";
import type {
  ListItem,
  GroupData,
  SelectorConfig,
} from "@/components/common/DualListSelector";

const showSelector = ref(false);

const deviceList: ListItem[] = [
  { key: "1", label: "Router-01", group: "core", protocol: "SSH", tag: "华为", tags: ["华为", "核心"] },
  { key: "2", label: "Switch-01", group: "access", protocol: "SSH", tag: "H3C", tags: ["H3C", "接入"] },
  { key: "3", label: "Firewall-01", group: "security", protocol: "SSH", tag: "思科", tags: ["思科", "安全"] },
];

const selectedDevices = ref<ListItem[]>([]);

const groupData: GroupData[] = [
  {
    key: "core",
    label: "核心层",
    items: [deviceList[0]!],
  },
];
const tagData = [
  { key: "华为", label: "华为" },
  { key: "H3C", label: "H3C" },
];
const protocolData = [
  { key: "SSH", label: "SSH" },
  { key: "Telnet", label: "Telnet" },
];

const selectorConfig: Partial<SelectorConfig> = {
  modalTitle: "选择设备",
  sourceTitle: "可用设备",
  targetTitle: "已选设备",
  enableSearch: true,
  enableGrouping: true,
  enableTagFilter: true,
  searchFields: ["label", "key", "description"],
  maxSelection: 50,
};

const handleConfirm = (items: ListItem[]) => {
  selectedDevices.value = items;
};
const handleCancel = () => {
  // 取消时组件内部已恢复为 props.targetData，并发出 update:visible=false
};
const handleChange = (items: ListItem[]) => {
  selectedDevices.value = items;
};
</script>
```

## 带分组数据用法

```vue
<template>
  <DualListSelector
    v-model:visible="showSelector"
    :source-data="allCommands"
    :target-data="selectedCommands"
    :group-data="commandGroups"
    :config="config"
    @confirm="handleConfirm"
  />
</template>

<script setup lang="ts">
import { ref } from "vue";
import type { ListItem, GroupData, SelectorConfig } from "@/components/common/DualListSelector";

const showSelector = ref(false);
const selectedCommands = ref<ListItem[]>([]);
const allCommands: ListItem[] = [
  { key: "sys-1", label: "display version", group: "system" },
  { key: "sys-2", label: "display clock", group: "system" },
  { key: "if-1", label: "display interface", group: "interface" },
  { key: "if-2", label: "display ip interface", group: "interface" },
];
const commandGroups: GroupData[] = [
  { key: "system", label: "系统命令", items: [allCommands[0]!, allCommands[1]!] },
  { key: "interface", label: "接口命令", items: [allCommands[2]!, allCommands[3]!] },
];
const config: Partial<SelectorConfig> = { enableGrouping: true, enableSearch: true };
const handleConfirm = (items: ListItem[]) => {
  selectedCommands.value = items;
};
</script>
```

## Props

| 属性 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `visible` | `boolean` | 必填 | 是否显示弹窗，支持 `v-model:visible` |
| `sourceData` | `ListItem[]` | 必填 | 源数据列表（全量候选） |
| `targetData` | `ListItem[]` | `[]` | 初始已选数据；组件内部复制一份工作副本，并深度监听该 prop 同步 |
| `groupData` | `GroupData[]` | `[]` | 分组元数据，用于“按分组”筛选项与计数 |
| `tagData` | `{ key: string; label: string }[]` | `[]` | 标签元数据，用于“按标签”筛选项与计数 |
| `protocolData` | `{ key: string; label: string }[]` | `[]` | 协议元数据，用于“按协议”筛选项与计数 |
| `config` | `Partial<SelectorConfig>` | `{}` | 组件配置，与 `DEFAULT_CONFIG` 合并 |
| `loading` | `boolean` | `false` | 加载状态占位；当前模板未渲染加载指示，仅保留 prop 接口 |

## Events

| 事件 | 参数 | 说明 |
| --- | --- | --- |
| `update:visible` | `boolean` | 确认、取消或关闭弹窗时发出 `false` |
| `confirm` | `ListItem[]` | 确认时发出当前已选列表（组件内部副本） |
| `cancel` | 无 | 取消或关闭弹窗时发出，内部已恢复为 `props.targetData` |
| `change` | `ListItem[]` | 右移、左移、全部右移、全部左移后发出当前已选列表 |

## SelectorConfig 配置项

默认值来自 `types/dualListSelector.ts` 的 `DEFAULT_CONFIG`：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enableGrouping` | `boolean` | `true` | 是否显示“按分组”筛选（需传入分组数据） |
| `enableTagFilter` | `boolean` | `true` | 是否显示“按标签”筛选（需传入标签数据） |
| `enableSearch` | `boolean` | `true` | 是否启用关键词搜索 |
| `searchFields` | `string[]` | `["label", "key"]` | 搜索字段，按 `String(item[field])` 小写包含匹配 |
| `sourceTitle` | `string` | `"可选项"` | 左栏标题 |
| `targetTitle` | `string` | `"已选项"` | 右栏标题 |
| `showCount` | `boolean` | `true` | 配置项保留；当前模板未读取该字段，左右栏均直接展示数量徽标 |
| `maxSelection` | `number` | 无 | 最大选择数量；当前仅在底部展示“最多可选择 N 项”，未在移动时强制截断 |
| `modalTitle` | `string` | `"选择项目"` | 弹窗标题 |
| `confirmText` | `string` | `"确认"` | 确认按钮文本 |
| `cancelText` | `string` | `"取消"` | 取消按钮文本 |

## 筛选与搜索行为

- 工具条按数据动态生成筛选方式：始终有“全部”；`enableGrouping && groupData.length > 0` 时出现“按分组”；`enableTagFilter && tagData.length > 0` 时出现“按标签”；`protocolData.length > 0` 时出现“按协议”。
- 选择分组/标签/协议后出现子筛选 `Select`，选项文案为 `label (count)`；分组计数取 `group.items.length`，标签计数按源数据 `item.tags` 统计，协议计数按源数据 `item.protocol` 统计。
- 实际过滤逻辑由 `useDualListSelection` 执行：当筛选值非空时，按 `item[currentFilter] === filterValue` 过滤，即分组读取 `item.group`、标签读取 `item.tag`、协议读取 `item.protocol`。因此使用“按标签”筛选时，源数据项应提供单值 `tag` 字段（`tags` 数组仅用于列表展示）。
- 搜索仅在 `config.enableSearch` 为 true 时生效，遍历 `searchFields` 做不区分大小写的包含匹配。
- 切换筛选方式会清空左侧选中集合，但不会清除已选（右侧）数据。
- 左侧仅展示未被右侧已选中的源项（按 `key` 去重）。

## 选择与移动行为

- 左/右列表项点击切换选中状态（`Set<ItemKey>`）；`disabled` 项不可点击。
- 右移：把左侧选中项追加到右侧，按 `key` 去重，然后清空左侧选中。
- 左移：把右侧选中项从右侧移除，然后清空右侧选中。
- 全部右移：把当前**筛选后**的左侧数据全部追加到右侧（去重）。
- 全部左移：清空右侧已选。
- 每次移动后发出 `change`。
- 确认：发出 `confirm`、`update:visible(false)`，并重置筛选/搜索/选中状态（右侧工作副本保留本次选择，等待父组件回写 `targetData`）。
- 取消/关闭：发出 `cancel`、`update:visible(false)`，重置筛选/搜索/选中状态，并把右侧工作副本恢复为 `props.targetData`。

## 类型导出

`index.ts` 导出：

- 组件：`DualListSelector`
- 类型：`ListItem`、`ItemKey`、`GroupData`、`FilterConfig`、`SelectorConfig`、`SelectorState`
- 常量：`DEFAULT_CONFIG`
- Composable：`useDualListSelection`

`ListItem` 结构：

```ts
export type ItemKey = string | number;

export interface ListItem {
  key: ItemKey;
  label: string;
  disabled?: boolean;
  description?: string;
  tags?: string[];
  [key: string]: any;
}

export interface GroupData {
  key: string;
  label: string;
  items: ListItem[];
}
```

## useDualListSelection

`useDualListSelection(sourceData, targetData, config)` 接收三个 `Ref`，返回：

- 状态：`currentFilter`、`filterValue`、`searchKeyword`、`sourceSelected`、`targetSelected`
- 计算属性：`filteredSourceData`、`selectedItems`、`sourceStats`、`targetStats`、`canMoveRight`、`canMoveLeft`、`canMoveAllRight`、`canMoveAllLeft`
- 方法：`toggleSourceSelection`、`toggleTargetSelection`、`moveRight`、`moveLeft`、`moveAllRight`、`moveAllLeft`、`resetState`、`applyFilter`

## 样式说明

- 使用 Tailwind CSS v4 工具类与 `border` / `card` / `muted` / `accent` / `terminal` 等设计令牌；滚动区域使用 `scrollbar-custom`。
- 弹窗基于共享 `Dialog`（Reka UI `DialogRoot` 等），尺寸 `2xl`、高度 `86vh`、无内边距并设置 `overlay-class` 与 `body-class` 以支撑双栏自适应布局。
- 列表项采用自定义行（非复选框组件），使用 `v-memo` 仅依赖选中态，减少长列表重渲染；空状态使用 `Inbox` 图标。
- 移动按钮使用共享 `Button`，禁用态由 `canMove*` 控制。
