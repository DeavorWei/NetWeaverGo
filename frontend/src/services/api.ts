/**
 * 统一的后端 API 导出文件
 *
 * 采用命名空间模式组织，提供类型安全的 API 调用
 * 每个命名空间对应后端的一个独立服务
 *
 * 类型来源规则：
 * 1. 后端 DTO 类型：全部从 bindings 导出，不在本文件重复定义
 * 2. 前端视图态/表单态类型：定义在 types/ 目录
 * 3. 本文件仅负责聚合导出，保持类型来源唯一
 *
 * @example
 * ```ts
 * // 后端 DTO 从 api.ts 导入
 * import type { DeviceAsset, CommandGroup } from './services/api'
 *
 * // 前端特有类型从 types/ 导入
 * import type { DeviceFormData } from './types/command'
 * ```
 */

// ==================== 服务命名空间导入 ====================
import * as DeviceServiceBinding from '../bindings/github.com/NetWeaverGo/core/internal/ui/deviceservice'
import * as CommandGroupServiceBinding from '../bindings/github.com/NetWeaverGo/core/internal/ui/commandgroupservice'
import * as SettingsServiceBinding from '../bindings/github.com/NetWeaverGo/core/internal/ui/settingsservice'
import * as TaskGroupServiceBinding from '../bindings/github.com/NetWeaverGo/core/internal/ui/taskgroupservice'
import * as ForgeServiceBinding from '../bindings/github.com/NetWeaverGo/core/internal/ui/forgeservice'
import * as QueryServiceBinding from '../bindings/github.com/NetWeaverGo/core/internal/ui/queryservice'
import * as ExecutionHistoryServiceBinding from '../bindings/github.com/NetWeaverGo/core/internal/ui/executionhistoryservice'
import * as PlanCompareServiceBinding from '../bindings/github.com/NetWeaverGo/core/internal/ui/plancompareservice'
import * as TaskExecutionUIServiceBinding from '../bindings/github.com/NetWeaverGo/core/internal/ui/taskexecutionuiservice'
import * as TopologyCommandServiceBinding from '../bindings/github.com/NetWeaverGo/core/internal/ui/topologycommandservice'
import { invoke } from '@/shared/api/invoke'

function wrap<TArgs extends unknown[], TResult>(
  operation: string,
  fn: (...args: TArgs) => Promise<TResult>,
): (...args: TArgs) => Promise<TResult> {
  return (...args: TArgs) => invoke(() => fn(...args), { operation, notify: false })
}

// ==================== 设备管理 API ====================
/**
 * 设备管理 API
 * @description 提供设备的增删改查操作
 */
export const DeviceAPI = {
  /** 获取设备列表 */
  listDevices: wrap('DeviceService.ListDevices', DeviceServiceBinding.ListDevices),
  /** 根据 ID 获取单个设备详情（包含密码，用于编辑） */
  getDeviceById: wrap('DeviceService.GetDeviceByID', DeviceServiceBinding.GetDeviceByID),
  /** 重置指定设备的 SSH 主机密钥 */
  resetDeviceSSHHostKey: wrap('DeviceService.ResetDeviceSSHHostKey', DeviceServiceBinding.ResetDeviceSSHHostKey),
  /** 新增设备 */
  addDevice: wrap('DeviceService.AddDevice', DeviceServiceBinding.AddDevice),
  /** 批量新增设备 */
  addDevices: wrap('DeviceService.AddDevices', DeviceServiceBinding.AddDevices),
  /** 更新设备 */
  updateDevice: wrap('DeviceService.UpdateDevice', DeviceServiceBinding.UpdateDevice),
  /** 批量更新设备 */
  updateDevices: wrap('DeviceService.UpdateDevices', DeviceServiceBinding.UpdateDevices),
  /** 批量修改设备连接属性 */
  batchUpdateDeviceConnections: wrap('DeviceService.BatchUpdateDeviceConnections', DeviceServiceBinding.BatchUpdateDeviceConnections),
  /** 删除单台设备 */
  deleteDevice: wrap('DeviceService.DeleteDevice', DeviceServiceBinding.DeleteDevice),
  /** 批量删除设备 */
  deleteDevices: wrap('DeviceService.DeleteDevices', DeviceServiceBinding.DeleteDevices),
  /** 获取协议默认端口映射 */
  getProtocolDefaultPorts: wrap('DeviceService.GetProtocolDefaultPorts', DeviceServiceBinding.GetProtocolDefaultPorts),
  /** 获取有效协议列表 */
  getValidProtocols: wrap('DeviceService.GetValidProtocols', DeviceServiceBinding.GetValidProtocols),
} as const

// ==================== 命令组管理 API ====================
/**
 * 命令组管理 API
 * @description 提供命令组的增删改查和导入导出操作
 */
export const CommandGroupAPI = {
  /** 获取所有命令组 */
  listCommandGroups: wrap('CommandGroupService.ListCommandGroups', CommandGroupServiceBinding.ListCommandGroups),
  /** 获取单个命令组详情 */
  getCommandGroup: wrap('CommandGroupService.GetCommandGroup', CommandGroupServiceBinding.GetCommandGroup),
  /** 创建命令组 */
  createCommandGroup: wrap('CommandGroupService.CreateCommandGroup', CommandGroupServiceBinding.CreateCommandGroup),
  /** 更新命令组 */
  updateCommandGroup: wrap('CommandGroupService.UpdateCommandGroup', CommandGroupServiceBinding.UpdateCommandGroup),
  /** 删除命令组 */
  deleteCommandGroup: wrap('CommandGroupService.DeleteCommandGroup', CommandGroupServiceBinding.DeleteCommandGroup),
  /** 复制命令组 */
  duplicateCommandGroup: wrap('CommandGroupService.DuplicateCommandGroup', CommandGroupServiceBinding.DuplicateCommandGroup),
  /** 导入命令组 */
  importCommandGroup: wrap('CommandGroupService.ImportCommandGroup', CommandGroupServiceBinding.ImportCommandGroup),
  /** 导出命令组 */
  exportCommandGroup: wrap('CommandGroupService.ExportCommandGroup', CommandGroupServiceBinding.ExportCommandGroup),
} as const

// ==================== 设置管理 API ====================
/**
 * 设置管理 API
 * @description 提供应用配置的加载和保存操作
 */
export const SettingsAPI = {
  /** 加载设置 */
  loadSettings: wrap('SettingsService.LoadSettings', SettingsServiceBinding.LoadSettings),
  /** 获取 SSH 算法候选列表 */
  getSSHAlgorithmOptions: wrap('SettingsService.GetSSHAlgorithmOptions', SettingsServiceBinding.GetSSHAlgorithmOptions),
  /** 保存设置 */
  saveSettings: wrap('SettingsService.SaveSettings', SettingsServiceBinding.SaveSettings),
  /** 确保配置文件存在 */
  ensureConfig: wrap('SettingsService.EnsureConfig', SettingsServiceBinding.EnsureConfig),
  /** 获取应用信息 */
  getAppInfo: wrap('SettingsService.GetAppInfo', SettingsServiceBinding.GetAppInfo),
  /** 记录 INFO 级别日志 */
  logInfo: SettingsServiceBinding.LogInfo,
  /** 记录 WARN 级别日志 */
  logWarn: SettingsServiceBinding.LogWarn,
  /** 记录 ERROR 级别日志 */
  logError: SettingsServiceBinding.LogError,
  /** 获取运行时配置 */
  getRuntimeConfig: wrap('SettingsService.GetRuntimeConfig', SettingsServiceBinding.GetRuntimeConfig),
  /** 更新运行时配置 */
  updateRuntimeConfig: wrap('SettingsService.UpdateRuntimeConfig', SettingsServiceBinding.UpdateRuntimeConfig),
  /** 重置运行时配置为默认值 */
  resetRuntimeConfigToDefault: wrap('SettingsService.ResetRuntimeConfigToDefault', SettingsServiceBinding.ResetRuntimeConfigToDefault),
} as const

// 导出运行时配置与任务请求 DTO 类型（类需要作为值导出以支持 new 构造）
export {
  BatchUpdateDeviceConnectionRequest,
  RuntimeConfigData,
  SaveTaskGroupRequest,
} from '../bindings/github.com/NetWeaverGo/core/internal/ui/models.js'

// ==================== 任务组管理 API ====================
/**
 * 任务组管理 API
 * @description 提供任务组的增删改查和执行操作
 */
export const TaskGroupAPI = {
  /** 获取所有任务组 */
  listTaskGroups: wrap('TaskGroupService.ListTaskGroups', TaskGroupServiceBinding.ListTaskGroups),
  /** 获取单个任务组详情 */
  getTaskGroup: wrap('TaskGroupService.GetTaskGroup', TaskGroupServiceBinding.GetTaskGroup),
  /** 获取任务详情聚合数据 */
  getTaskGroupDetail: wrap('TaskGroupService.GetTaskGroupDetail', TaskGroupServiceBinding.GetTaskGroupDetail),
  /** 创建任务组 */
  createTaskGroup: wrap('TaskGroupService.CreateTaskGroup', TaskGroupServiceBinding.CreateTaskGroup),
  /** 更新任务组 */
  updateTaskGroup: wrap('TaskGroupService.UpdateTaskGroup', TaskGroupServiceBinding.UpdateTaskGroup),
  /** 删除任务组 */
  deleteTaskGroup: wrap('TaskGroupService.DeleteTaskGroup', TaskGroupServiceBinding.DeleteTaskGroup),
  /** 启动任务组执行 */
  startTaskGroup: (id: number): Promise<string> =>
    invoke(() => TaskGroupServiceBinding.StartTaskGroup(id) as unknown as Promise<string>, {
      operation: 'TaskGroupService.StartTaskGroup',
      notify: false,
    }),
  /** 解析模式 B 子任务的 Excel / CSV 导入文件 */
  parseBindingSpreadsheet: wrap('TaskGroupService.ParseBindingSpreadsheet', TaskGroupServiceBinding.ParseBindingSpreadsheet),
  /** 导出模式 B 子任务 Excel 导入模板 */
  exportBindingExcelTemplate: wrap('TaskGroupService.ExportBindingExcelTemplate', TaskGroupServiceBinding.ExportBindingExcelTemplate),
} as const

// ==================== 统一任务执行 API (阶段2/3) ====================
/**
 * 统一任务执行 API
 * @description 提供统一运行时的任务执行、状态查询和控制功能
 * @note 此API绑定由Wails自动生成，需要在构建后更新
 */
export const TaskExecutionAPI = {
  /** 获取任务快照 */
  getTaskSnapshot: wrap('TaskExecutionUIService.GetTaskSnapshot', TaskExecutionUIServiceBinding.GetTaskSnapshot),
  /** 列出正在运行的任务 */
  listRunningTasks: async (): Promise<any[]> =>
    (
      await invoke(() => TaskExecutionUIServiceBinding.ListRunningTasks(), {
        operation: 'TaskExecutionUIService.ListRunningTasks',
        notify: false,
      })
    ).filter(Boolean),
  /** 获取历史运行记录 */
  listTaskRuns: async (limit: number = 50): Promise<any[]> =>
    (
      await invoke(() => TaskExecutionUIServiceBinding.ListTaskRuns(limit), {
        operation: 'TaskExecutionUIService.ListTaskRuns',
        notify: false,
      })
    ).filter(Boolean),
  /** 取消任务 */
  cancelTask: wrap('TaskExecutionUIService.CancelTask', TaskExecutionUIServiceBinding.CancelTask),
  /** 订阅任务事件 */
  subscribeRunEvents: wrap('TaskExecutionUIService.SubscribeRunEvents', TaskExecutionUIServiceBinding.SubscribeRunEvents),
  /** 取消订阅任务事件 */
  unsubscribeRunEvents: wrap('TaskExecutionUIService.UnsubscribeRunEvents', TaskExecutionUIServiceBinding.UnsubscribeRunEvents),
  /** 获取拓扑图 */
  getTopologyGraph: wrap('TaskExecutionUIService.GetTopologyGraph', TaskExecutionUIServiceBinding.GetTopologyGraph),
  /** 获取链路详情 */
  getTopologyEdgeDetail: wrap('TaskExecutionUIService.GetTopologyEdgeDetail', TaskExecutionUIServiceBinding.GetTopologyEdgeDetail),
  /** 获取设备拓扑详情 */
  getTopologyDeviceDetail: wrap('TaskExecutionUIService.GetTopologyDeviceDetail', TaskExecutionUIServiceBinding.GetTopologyDeviceDetail),
  /** 获取支持的厂商列表 */
  getSupportedTopologyVendors: wrap('TaskExecutionUIService.GetSupportedTopologyVendors', TaskExecutionUIServiceBinding.GetSupportedTopologyVendors),
  /** 获取运行产物索引 */
  getRunArtifacts: wrap('TaskExecutionUIService.GetRunArtifacts', TaskExecutionUIServiceBinding.GetRunArtifacts),


  // 决策轨迹
  /** 获取边解释视图（包含候选和决策轨迹） */
  getTopologyEdgeExplain: wrap('TaskExecutionUIService.GetTopologyEdgeExplain', TaskExecutionUIServiceBinding.GetTopologyEdgeExplain),
  /** 获取运行的所有决策轨迹 */
  getTopologyDecisionTracesByRun: wrap('TaskExecutionUIService.GetTopologyDecisionTracesByRun', TaskExecutionUIServiceBinding.GetTopologyDecisionTracesByRun),

  // 挂起审批流
  /** 获取待处理的挂起请求列表 */
  listPendingSuspendRequests: wrap('TaskExecutionUIService.ListPendingSuspendRequests', TaskExecutionUIServiceBinding.ListPendingSuspendRequests),
  /** 提交挂起设备的用户决策（continue 或 abort） */
  submitSuspendDecision: wrap('TaskExecutionUIService.SubmitSuspendDecision', TaskExecutionUIServiceBinding.SubmitSuspendDecision),
  /** 批量提交挂起设备的用户决策（continue 或 abort） */
  submitBatchSuspendDecision: wrap('TaskExecutionUIService.SubmitBatchSuspendDecision', TaskExecutionUIServiceBinding.SubmitBatchSuspendDecision),
} as const

// ==================== 拓扑命令 API ====================
/**
 * 拓扑命令配置 API
 * @description 提供字段目录、厂商默认命令查询/保存/重置能力
 */
export const TopologyCommandConfigAPI = {
  /** 获取支持的拓扑厂商列表 */
  getSupportedTopologyVendors: wrap('TopologyCommandService.GetSupportedTopologyVendors', TopologyCommandServiceBinding.GetSupportedTopologyVendors),
  /** 获取拓扑字段目录 */
  getTopologyFieldCatalog: wrap('TopologyCommandService.GetTopologyFieldCatalog', TopologyCommandServiceBinding.GetTopologyFieldCatalog),
  /** 获取厂商默认命令配置 */
  getVendorCommandConfig: wrap('TopologyCommandService.GetVendorCommandConfig', TopologyCommandServiceBinding.GetVendorCommandConfig),
  /** 保存厂商默认命令配置 */
  saveVendorCommandConfig: wrap('TopologyCommandService.SaveVendorCommandConfig', TopologyCommandServiceBinding.SaveVendorCommandConfig),
  /** 重置厂商默认命令配置 */
  resetVendorCommandConfig: wrap('TopologyCommandService.ResetVendorCommandConfig', TopologyCommandServiceBinding.ResetVendorCommandConfig),
} as const

/**
 * 拓扑命令预览 API
 * @description 提供任务级拓扑命令解析预览
 */
export const TopologyCommandAPI = {
  /** 获取任务创建/编辑可选厂商列表（系统支持 + 资产厂商并集） */
  getTaskTopologyVendors: wrap('TopologyCommandService.GetTaskTopologyVendors', TopologyCommandServiceBinding.GetTaskTopologyVendors),
  /** 预览当前任务配置下的拓扑命令解析结果 */
  previewTopologyCommands: wrap('TopologyCommandService.PreviewTopologyCommands', TopologyCommandServiceBinding.PreviewTopologyCommands),
} as const

// ==================== ConfigForge 服务 API ====================
/**
 * ConfigForge 服务 API
 * @description 提供配置生成、语法糖展开、IP验证等功能
 * 
 * @note 核心计算逻辑已迁移至后端，前端仅负责表单提交和结果渲染
 */
export const ForgeAPI = {
  /** 构建配置 */
  buildConfig: wrap('ForgeService.BuildConfig', ForgeServiceBinding.BuildConfig),
  /** 展开变量值 */
  expandValues: wrap('ForgeService.ExpandValues', ForgeServiceBinding.ExpandValues),
  /** 验证IP格式 */
  validateIP: wrap('ForgeService.ValidateIP', ForgeServiceBinding.ValidateIP),
  /** 解析IP范围语法 */
  parseIPRange: wrap('ForgeService.ParseIPRange', ForgeServiceBinding.ParseIPRange),
  /** 批量验证IP */
  validateIPs: wrap('ForgeService.ValidateIPs', ForgeServiceBinding.ValidateIPs),
  /** 生成绑定模式预览 */
  generateBindingPreview: wrap('ForgeService.GenerateBindingPreview', ForgeServiceBinding.GenerateBindingPreview),
  /** IPv4 子网计算（后端计算，前端只渲染） */
  calculateIPv4: wrap('ForgeService.CalculateIPv4', ForgeServiceBinding.CalculateIPv4),
  /** 导出 IPv4 子网 CSV（后端生成） */
  exportIPv4SubnetsCSV: wrap('ForgeService.ExportIPv4SubnetsCSV', ForgeServiceBinding.ExportIPv4SubnetsCSV),
  /** IPv6 子网计算（后端计算，前端只渲染） */
  calculateIPv6: wrap('ForgeService.CalculateIPv6', ForgeServiceBinding.CalculateIPv6),
} as const

// 导出 Forge 相关类型（从正确的 models 文件导入）
export type {
  BuildRequest,
  VarInput,
  BuildResult,
  ExpandRequest,
  ExpandResult,
} from '../bindings/github.com/NetWeaverGo/core/internal/forge/models.js'

export type {
  ForgeIPValidationResult,
  IPRangeResult,
  IPsValidationResult,
  BindingPreview,
  TaskCommandOverview,
  TaskDeviceOverview,
  TaskGroupDetailViewModel,
  TaskGroupItemDetailViewModel,
  TaskGroupListView,
} from '../bindings/github.com/NetWeaverGo/core/internal/ui/models.js'

// ExecutionSnapshot 从统一运行时导出
export type { ExecutionSnapshot, StageSnapshot, UnitSnapshot, EventSnapshot } from '../types/taskexec'

export interface TopologyBuildResult {
  taskId: string
  totalEdges: number
  confirmedEdges: number
  semiConfirmedEdges: number
  inferredEdges: number
  conflictEdges: number
  buildTime: number
  errors?: string[]
}

export type {
  DeviceAssetResponse,
} from '../bindings/github.com/NetWeaverGo/core/internal/models/models'

// ==================== 历史执行记录 API ====================
/**
 * 历史执行记录 API
 * @description 提供历史执行记录的查询和管理
 */
export const ExecutionHistoryAPI = {
  /** 从统一运行时查询历史记录（阶段5） */
  listTaskRunRecords: wrap('ExecutionHistoryService.ListTaskRunRecords', ExecutionHistoryServiceBinding.ListTaskRunRecords),
  /** 使用系统默认应用打开文件 */
  openFileWithDefaultApp: wrap('ExecutionHistoryService.OpenFileWithDefaultApp', ExecutionHistoryServiceBinding.OpenFileWithDefaultApp),
  /** 删除单条运行记录 */
  deleteRunRecord: wrap('ExecutionHistoryService.DeleteRunRecord', ExecutionHistoryServiceBinding.DeleteRunRecord),
  /** 删除所有运行记录 */
  deleteAllRunRecords: wrap('ExecutionHistoryService.DeleteAllRunRecords', ExecutionHistoryServiceBinding.DeleteAllRunRecords),
  /** 获取任务设备执行详情 */
  getDeviceDetails: wrap('ExecutionHistoryService.GetDeviceDetails', ExecutionHistoryServiceBinding.GetDeviceDetails),
  /** 获取任务报告路径 */
  getReportPath: wrap('ExecutionHistoryService.GetReportPath', ExecutionHistoryServiceBinding.GetReportPath),
  /** 打开文件所在文件夹并选中文件（安全版：通过 RunID+UnitID+FileType 解析路径） */
  openFileLocation: wrap('ExecutionHistoryService.OpenFileLocation', ExecutionHistoryServiceBinding.OpenFileLocation),
  /** 打开本次运行对应的回显/日志输出文件夹 */
  openRunOutputFolder: wrap('ExecutionHistoryService.OpenRunOutputFolder', ExecutionHistoryServiceBinding.OpenRunOutputFolder),
} as const

// 导出历史执行记录相关类型
export type {
  ListTaskRunRecordsRequest,
  ListTaskRunRecordsResponse,
  TaskRunRecordView,
  DeviceDetailsRequest,
  DeviceDetailsResponse,
  DeviceExecutionView,
  FileLocationRequest,
  FileLocationResponse,
  OpenFileWithDefaultAppRequest,
  ReportPathRequest,
  ReportPathResponse,
  RunOutputFolderRequest,
} from '../bindings/github.com/NetWeaverGo/core/internal/ui/models.js'

// ==================== 查询服务 API ====================
/**
 * 查询服务 API
 * @description 提供带条件的列表查询，后端处理过滤、排序、分页
 *
 * @note 所有过滤、分页逻辑已迁移至后端 QueryService
 */

/**
 * QueryAPI - 后端查询实现
 * @description 后端处理过滤、排序、分页，前端无需本地计算
 */
export const QueryAPI = {
  /** 查询设备列表（后端过滤） */
  listDevices: wrap('QueryService.ListDevices', QueryServiceBinding.ListDevices),
  
  /** 查询任务组列表（后端过滤） */
  listTaskGroups: wrap('QueryService.ListTaskGroups', QueryServiceBinding.ListTaskGroups),
  
  /** 查询命令组列表（后端过滤） */
  listCommandGroups: wrap('QueryService.ListCommandGroups', QueryServiceBinding.ListCommandGroups),
  
  /** 获取所有设备分组名称（后端聚合） */
  getDeviceGroups: wrap('QueryService.GetDeviceGroups', QueryServiceBinding.GetDeviceGroups),
  
  /** 获取所有设备标签（后端聚合） */
  getDeviceTags: wrap('QueryService.GetDeviceTags', QueryServiceBinding.GetDeviceTags),
} as const

// 导出 Query 相关类型（从 bindings 导入，保持类型来源唯一）
export type {
  QueryOptions,
  QueryResult,
} from '../bindings/github.com/NetWeaverGo/core/internal/ui/models.js'

// ==================== 规划比对 API ====================
/**
 * 规划比对 API
 * @description 提供 CSV 导入、拓扑比对、差异报告导出能力
 */
export const PlanCompareAPI = {
  /** 导入规划 CSV */
  importPlanCSV: wrap('PlanCompareService.ImportPlanCSV', PlanCompareServiceBinding.ImportPlanCSV),
  /** 列出规划文件 */
  listPlanFiles: wrap('PlanCompareService.ListPlanFiles', PlanCompareServiceBinding.ListPlanFiles),
  /** 执行规划比对 */
  compare: wrap('PlanCompareService.Compare', PlanCompareServiceBinding.Compare),
  /** 获取报告摘要 */
  getDiffReport: wrap('PlanCompareService.GetDiffReport', PlanCompareServiceBinding.GetDiffReport),
  /** 获取报告明细 */
  getCompareResult: wrap('PlanCompareService.GetCompareResult', PlanCompareServiceBinding.GetCompareResult),
  /** 导出报告 */
  exportDiffReport: wrap('PlanCompareService.ExportDiffReport', PlanCompareServiceBinding.ExportDiffReport),
  /** 删除规划文件 */
  deletePlanFiles: wrap('PlanCompareService.DeletePlanFiles', PlanCompareServiceBinding.DeletePlanFiles),
  /** 获取规划文件预览 */
  getPlanFilePreview: wrap('PlanCompareService.GetPlanFilePreview', PlanCompareServiceBinding.GetPlanFilePreview),
} as const

// ==================== 类型导出 ====================
export type {
  DeviceAsset,
  GlobalSettings,
  CommandGroup,
  TaskGroup,
  TaskItem,
  SSHAlgorithmSettings,
  TopologyGraphView,
  TopologyEdgeDetailView,
  PlanImportResult,
  PlanUploadView,
  CompareResult,
  DiffReportView,
  DiffItem,
  TopologyTaskFieldOverride,
} from '../bindings/github.com/NetWeaverGo/core/internal/models/models.js'

export type {
  BindingSpreadsheetColumn,
  BindingSpreadsheetIssue,
  BindingSpreadsheetParseResult,
  BindingSpreadsheetSheet,
  TopologyCommandPreviewView,
  TopologyCommandResolutionView,
  TopologyPreviewDeviceView,
  TopologyResolvedCommandView,
  TopologyVendorCommandItemView,
  TopologyVendorCommandSaveRequest,
  TopologyVendorCommandSetView,
} from '../bindings/github.com/NetWeaverGo/core/internal/ui/models.js'

export type {
  TaskArtifact,
} from '../bindings/github.com/NetWeaverGo/core/internal/taskexec/models.js'

export type { ParsedResult } from '../bindings/github.com/NetWeaverGo/core/internal/parser/models.js'
