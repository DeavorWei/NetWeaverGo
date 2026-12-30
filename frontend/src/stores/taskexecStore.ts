/**
 * 统一任务执行运行时 Store (Pinia)
 * 
 * 用于管理统一执行框架 (taskexec) 的状态
 * 这是前端唯一的执行态真相源
 */

import { defineStore } from 'pinia'
import { ref, computed, markRaw } from 'vue'
import { onDesktopEvent } from '@/shared/api/events'
import type {
  TaskEventItem,
  TaskLifecycleEvent,
  TaskScheduleEvent,
  TaskSnapshotBatchEvent,
} from '@/bindings/github.com/NetWeaverGo/core/internal/desktop/events/models'
import type {
  SnapshotDelta as BindingSnapshotDelta,
  SnapshotDeltaOp as BindingSnapshotDeltaOp,
} from '@/bindings/github.com/NetWeaverGo/core/internal/taskexec/models'
import { TaskExecutionAPI } from '../services/api'
import type { ExecutionSnapshot, SnapshotDelta, SnapshotDeltaOp } from '../types/taskexec'
import { getLogger } from '@/utils/logger'

const logger = getLogger()

// 前端事件格式
export interface TaskEvent {
  id: string
  runId: string
  stageId?: string
  unitId?: string
  type: string
  level: 'info' | 'warn' | 'error'
  message: string
  payload?: Record<string, unknown>
  timestamp: number
}

// 运行摘要
export interface RunSummary {
  runId: string
  taskGroupId: number
  taskName: string
  taskNameSnapshot: string
  runKind: 'normal' | 'topology'
  status: string
  progress: number
  totalStages: number
  completedStages: number
  totalUnits: number
  successUnits: number
  failedUnits: number
  startedAt: string
  finishedAt: string
  durationMs: number
}

export const useTaskexecStore = defineStore('taskexec', () => {
  // ================== 状态 ==================
  
  // 当前运行的快照（按runId索引）
  const snapshots = ref<Record<string, ExecutionSnapshot>>({})
  
  // 当前关注的runId
  const currentRunId = ref<string | null>(null)
  
  // 运行历史列表
  const runHistory = ref<RunSummary[]>([])
  
  // 事件日志
  const eventLogs = ref<TaskEvent[]>([])
  
  // 清理函数列表
  let cleanupFns: (() => void)[] = []

  // 在途快照刷新请求去重
  const inFlightRefresh = new Map<string, Promise<ExecutionSnapshot | null>>()

  // ================== 计算属性 ==================
  
  // 当前快照
  const currentSnapshot = computed<ExecutionSnapshot | null>(() => {
    if (!currentRunId.value) return null
    return snapshots.value[currentRunId.value] ?? null
  })
  
  // 是否正在运行
  const isRunning = computed(() => {
    const snapshot = currentSnapshot.value
    return snapshot?.status === 'running' || snapshot?.status === 'pending'
  })
  
  // 当前运行的任务列表
  const runningRuns = computed(() => {
    return Object.values(snapshots.value).filter(
      s => s.status === 'running' || s.status === 'pending'
    )
  })
  
  // 进度百分比
  const progress = computed(() => currentSnapshot.value?.progress ?? 0)
  
  // 当前stage
  const currentStage = computed(() => {
    const snapshot = currentSnapshot.value
    if (!snapshot?.stages) return null
    return snapshot.stages.find(s => s.status === 'running')
  })

  // ================== 辅助函数 ==================

  function normalizeEventLevel(level: string): TaskEvent['level'] {
    if (level === 'warn' || level === 'error') {
      return level
    }
    return 'info'
  }

  function toTaskEvent(runId: string, item: TaskEventItem): TaskEvent {
    return {
      id: item.id,
      runId,
      stageId: item.stageId,
      unitId: item.unitId,
      type: item.type,
      level: normalizeEventLevel(item.level),
      message: item.message,
      payload: item.payload,
      timestamp: item.timestamp,
    }
  }

  function normalizeSnapshotDeltaOp(
    op: SnapshotDeltaOp | BindingSnapshotDeltaOp,
  ): SnapshotDeltaOp | null {
    const opType: string = op.type
    switch (opType) {
      case 'run_patch':
      case 'stage_upsert':
      case 'unit_upsert':
      case 'event_append': {
        const normalized: SnapshotDeltaOp = {
          type: opType,
        }
        if (op.status !== undefined && op.status !== null) {
          normalized.status = op.status
        }
        if (op.currentStage !== undefined && op.currentStage !== null) {
          normalized.currentStage = op.currentStage
        }
        if (op.progress !== undefined && op.progress !== null) {
          normalized.progress = op.progress
        }
        if ('startedAt' in op) {
          normalized.startedAt = op.startedAt ?? null
        }
        if ('finishedAt' in op) {
          normalized.finishedAt = op.finishedAt ?? null
        }
        if (op.metricsJson !== undefined && op.metricsJson !== null) {
          normalized.metricsJson = op.metricsJson
        }
        if (op.stage !== undefined && op.stage !== null) {
          normalized.stage = op.stage
        }
        if (op.unit !== undefined && op.unit !== null) {
          normalized.unit = op.unit
        }
        if (op.event !== undefined && op.event !== null) {
          normalized.event = op.event
        }
        return normalized
      }
      default:
        logger.warn(`忽略未知的 SnapshotDeltaOp 类型: type=${opType}`, 'TaskExecStore')
        return null
    }
  }

  function normalizeSnapshotDelta(delta: SnapshotDelta | BindingSnapshotDelta): SnapshotDelta {
    return {
      runId: delta.runId,
      baseSeq: delta.baseSeq,
      seq: delta.seq,
      revision: delta.revision,
      updatedAt: delta.updatedAt,
      ops: delta.ops
        ?.map(normalizeSnapshotDeltaOp)
        .filter((op): op is SnapshotDeltaOp => op !== null),
      snapshot: delta.snapshot ?? undefined,
    }
  }
  
  // ================== 状态更新 ==================

  function cloneSnapshot(snapshot: ExecutionSnapshot): ExecutionSnapshot {
    return {
      ...snapshot,
      stages: (snapshot.stages ?? []).map(stage => ({ ...stage })),
      units: (snapshot.units ?? []).map(unit => ({
        ...unit,
        logs: unit.logs ? [...unit.logs] : undefined,
      })),
      events: (snapshot.events ?? []).map(event => ({ ...event })),
      lastSessionSeqByUnit: snapshot.lastSessionSeqByUnit
        ? { ...snapshot.lastSessionSeqByUnit }
        : undefined,
    }
  }

  function setCurrentRunId(runId: string | null) {
    currentRunId.value = runId
  }

  function updateSnapshot(runId: string, snapshot: ExecutionSnapshot) {
    const current = snapshots.value[runId]
    const currentSeq = current?.lastRunSeq ?? current?.revision ?? 0
    const nextSeq = snapshot.lastRunSeq ?? snapshot.revision ?? 0
    if (current && nextSeq < currentSeq) {
      return
    }
    snapshots.value[runId] = markRaw(cloneSnapshot(snapshot))
  }

  function sortStages(stages: ExecutionSnapshot['stages']) {
    stages.sort((a, b) => {
      if (a.order === b.order) {
        return a.id.localeCompare(b.id)
      }
      return a.order - b.order
    })
  }

  function upsertStage(snapshot: ExecutionSnapshot, stage: NonNullable<SnapshotDeltaOp['stage']>) {
    const idx = snapshot.stages.findIndex(item => item.id === stage.id)
    if (idx >= 0) {
      snapshot.stages[idx] = { ...stage }
    } else {
      snapshot.stages.push({ ...stage })
    }
    sortStages(snapshot.stages)
  }

  function upsertUnit(snapshot: ExecutionSnapshot, unit: NonNullable<SnapshotDeltaOp['unit']>) {
    const idx = snapshot.units.findIndex(item => item.id === unit.id)
    const existing = idx >= 0 ? snapshot.units[idx] : undefined

    const mergedUnit = {
      ...(existing ?? {}),
      ...unit,
    } as ExecutionSnapshot['units'][number]

    if (unit.logs !== undefined) {
      mergedUnit.logs = [...unit.logs]
    } else if (existing?.logs) {
      mergedUnit.logs = [...existing.logs]
    } else {
      mergedUnit.logs = undefined
    }

    if (unit.logCount === undefined && existing?.logCount !== undefined) {
      mergedUnit.logCount = existing.logCount
    }
    if (unit.truncated === undefined && existing?.truncated !== undefined) {
      mergedUnit.truncated = existing.truncated
    }
    if (unit.summaryLogPath === undefined && existing?.summaryLogPath !== undefined) {
      mergedUnit.summaryLogPath = existing.summaryLogPath
    }
    if (unit.detailLogPath === undefined && existing?.detailLogPath !== undefined) {
      mergedUnit.detailLogPath = existing.detailLogPath
    }
    if (unit.rawLogPath === undefined && existing?.rawLogPath !== undefined) {
      mergedUnit.rawLogPath = existing.rawLogPath
    }
    if (unit.journalLogPath === undefined && existing?.journalLogPath !== undefined) {
      mergedUnit.journalLogPath = existing.journalLogPath
    }

    if (idx >= 0) {
      snapshot.units[idx] = mergedUnit
      return
    }

    snapshot.units.push(mergedUnit)
  }

  function appendEvent(snapshot: ExecutionSnapshot, event: NonNullable<SnapshotDeltaOp['event']>) {
    snapshot.events = snapshot.events.filter(item => item.id !== event.id)
    snapshot.events.unshift({ ...event })
    if (snapshot.events.length > 50) {
      snapshot.events = snapshot.events.slice(0, 50)
    }
  }

  function applyDeltaOps(snapshot: ExecutionSnapshot, ops: SnapshotDeltaOp[]) {
    for (const op of ops) {
      switch (op.type) {
        case 'run_patch':
          if (op.status !== undefined) snapshot.status = op.status
          if (op.currentStage !== undefined) snapshot.currentStage = op.currentStage
          if (op.progress !== undefined) snapshot.progress = op.progress
          if ('startedAt' in op) snapshot.startedAt = op.startedAt ?? null
          if ('finishedAt' in op) snapshot.finishedAt = op.finishedAt ?? null
          if (op.metricsJson !== undefined) snapshot.metricsJson = op.metricsJson
          break
        case 'stage_upsert':
          if (op.stage) upsertStage(snapshot, op.stage)
          break
        case 'unit_upsert':
          if (op.unit) upsertUnit(snapshot, op.unit)
          break
        case 'event_append':
          if (op.event) appendEvent(snapshot, op.event)
          break
        default:
          break
      }
    }
  }

  function applySnapshotDelta(rawDelta: SnapshotDelta | BindingSnapshotDelta): boolean {
    if (!rawDelta?.runId) {
      logger.warn('收到缺少 runId 的 SnapshotDelta 载荷，已忽略', 'TaskExecStore')
      return false
    }
    const delta = normalizeSnapshotDelta(rawDelta)
    const current = snapshots.value[delta.runId]
    const currentSeq = current?.lastRunSeq ?? current?.revision ?? 0
    if (delta.seq <= currentSeq) {
      return false
    }

    if (delta.snapshot) {
      updateSnapshot(delta.runId, delta.snapshot)
      if (delta.ops && delta.ops.length > 0) {
        const base = snapshots.value[delta.runId] ?? delta.snapshot
        const nextSnapshot = cloneSnapshot(base)
        applyDeltaOps(nextSnapshot, delta.ops)
        nextSnapshot.lastRunSeq = delta.seq
        nextSnapshot.revision = delta.revision
        nextSnapshot.updatedAt = delta.updatedAt
        snapshots.value[delta.runId] = markRaw(nextSnapshot)
      }
      return true
    }

    if (!current) {
      // 没有当前快照，主动拉取全量
      logger.warn(`No current snapshot for runId=${delta.runId}, refreshing...`, 'TaskExecStore')
      refreshSnapshot(delta.runId).catch(err => logger.error(`刷新快照失败: runId=${delta.runId}`, 'TaskExecStore', err))
      return false
    }

    // 检测到 gap 时，主动刷新全量快照
    if ((delta.baseSeq ?? 0) !== currentSeq) {
      logger.warn(`Delta gap detected: runId=${delta.runId}, current=${currentSeq}, base=${delta.baseSeq}, seq=${delta.seq}, refreshing...`, 'TaskExecStore')
      refreshSnapshot(delta.runId).catch(err => logger.error(`刷新快照失败: runId=${delta.runId}`, 'TaskExecStore', err))
      return false
    }

    const nextSnapshot = cloneSnapshot(current)
    applyDeltaOps(nextSnapshot, delta.ops ?? [])
    nextSnapshot.lastRunSeq = delta.seq
    nextSnapshot.revision = delta.revision
    nextSnapshot.updatedAt = delta.updatedAt
    snapshots.value[delta.runId] = markRaw(nextSnapshot)
    return true
  }
  
  function removeSnapshot(runId: string) {
    delete snapshots.value[runId]
  }

  const LIFECYCLE_EVENT_TYPES = new Set(['run_started', 'run_finished', 'run_aborted'])

  function addEventLogs(events: TaskEvent[]) {
    if (events.length === 0) return
    const existingIds = new Set(eventLogs.value.map(item => item.id))
    let changed = false

    for (const event of events) {
      if (existingIds.has(event.id)) {
        continue
      }
      if (LIFECYCLE_EVENT_TYPES.has(event.type) && event.runId) {
        const syntheticIdPrefix = `lifecycle:${event.runId}:`
        const existingIdx = eventLogs.value.findIndex(
          item => item.runId === event.runId && item.type === event.type,
        )
        if (existingIdx >= 0) {
          const existing = eventLogs.value[existingIdx]
          if (existing?.id.startsWith(syntheticIdPrefix) && !event.id.startsWith(syntheticIdPrefix)) {
            eventLogs.value[existingIdx] = event
            existingIds.delete(existing.id)
            existingIds.add(event.id)
            changed = true
          }
          continue
        }
      }
      eventLogs.value.push(event)
      existingIds.add(event.id)
      changed = true
    }

    if (!changed) return
    // 限制日志数量，防止内存溢出
    if (eventLogs.value.length > 1000) {
      eventLogs.value = eventLogs.value.slice(-500)
    }
  }
  
  function addEventLog(event: TaskEvent) {
    addEventLogs([event])
  }
  
  function clearEventLogs() {
    eventLogs.value = []
  }
  
  function setRunHistory(runs: RunSummary[]) {
    runHistory.value = runs
  }

  // ================== 事件监听 ==================

  function handleSnapshotBatch(batch: TaskSnapshotBatchEvent) {
    if (!batch || !batch.runId) {
      logger.warn('收到无效的 task:snapshot-batch 载荷，已忽略', 'TaskExecStore')
      return
    }

    if (Array.isArray(batch.events) && batch.events.length > 0) {
      const mapped = batch.events.map(item => toTaskEvent(batch.runId, item))
      addEventLogs(mapped)
      logger.debug(
        `Batch events received: runId=${batch.runId}, seq=${batch.seq}, count=${mapped.length}`,
        'TaskExecStore',
      )
    }

    if (batch.snapshotDelta) {
      const delta = batch.snapshotDelta.runId
        ? batch.snapshotDelta
        : { ...batch.snapshotDelta, runId: batch.runId }
      applySnapshotDelta(delta)
    }
  }

  function handleLifecycleEvent(ev: TaskLifecycleEvent) {
    if (!ev?.runId) {
      logger.warn('收到缺少 runId 的 task:lifecycle 载荷，已忽略', 'TaskExecStore')
      return
    }

    switch (ev.status) {
      case 'run_started':
      case 'run_finished':
        logger.info(`任务生命周期变更: runId=${ev.runId}, status=${ev.status}, seq=${ev.seq}`, 'TaskExecStore')
        addEventLog({
          id: `lifecycle:${ev.runId}:${ev.seq}`,
          runId: ev.runId,
          type: ev.status,
          level: 'info',
          message: ev.message,
          timestamp: ev.timestamp,
        })
        break
      case 'run_aborted':
        logger.warn(`任务生命周期中止: runId=${ev.runId}, status=${ev.status}, message=${ev.message}`, 'TaskExecStore')
        addEventLog({
          id: `lifecycle:${ev.runId}:${ev.seq}`,
          runId: ev.runId,
          type: ev.status,
          level: 'warn',
          message: ev.message,
          timestamp: ev.timestamp,
        })
        break
      default:
        logger.warn(`收到未知的任务生命周期状态: runId=${ev.runId}, status=${ev.status}`, 'TaskExecStore')
        break
    }
  }

  function handleScheduleEvent(ev: TaskScheduleEvent) {
    if (!ev?.type) {
      logger.warn('收到缺少 type 的 task:schedule 载荷，已忽略', 'TaskExecStore')
      return
    }

    const level: TaskEvent['level'] =
      ev.type === 'schedule_failed'
        ? 'error'
        : ev.type === 'schedule_skipped'
          ? 'warn'
          : 'info'

    if (ev.type === 'schedule_failed') {
      logger.error(`调度失败: taskGroupId=${ev.taskGroupId}, message=${ev.message}`, 'TaskExecStore')
    } else if (ev.type === 'schedule_skipped') {
      logger.warn(`调度跳过: taskGroupId=${ev.taskGroupId}, message=${ev.message}`, 'TaskExecStore')
    } else {
      logger.info(`调度事件: type=${ev.type}, taskGroupId=${ev.taskGroupId}`, 'TaskExecStore')
    }

    addEventLog({
      id: `schedule:${ev.taskGroupId}:${ev.seq}`,
      runId: '',
      type: ev.type,
      level,
      message: ev.message,
      payload: { taskGroupId: ev.taskGroupId },
      timestamp: ev.timestamp,
    })
  }
  
  function initListeners() {
    cleanupListeners()

    cleanupFns.push(
      onDesktopEvent('task:snapshot-batch', handleSnapshotBatch),
      onDesktopEvent('task:lifecycle', handleLifecycleEvent),
      onDesktopEvent('task:schedule', handleScheduleEvent),
    )
  }
  
  function cleanupListeners() {
    cleanupFns.forEach(fn => {
      try {
        fn()
      } catch (err) {
        logger.warn('清理事件监听器时发生警告', 'TaskExecStore', err)
      }
    })
    cleanupFns = []
  }

  // ================== API 调用 ==================
  
  async function refreshSnapshot(runId: string): Promise<ExecutionSnapshot | null> {
    if (!runId) return null
    const existing = inFlightRefresh.get(runId)
    if (existing) {
      return existing
    }
    const promise = (async () => {
      try {
        const snapshot = await TaskExecutionAPI.getTaskSnapshot(runId)
        if (snapshot) {
          updateSnapshot(runId, snapshot)
        }
        return snapshot
      } catch (err) {
        logger.error(`Failed to refresh snapshot: runId=${runId}`, 'TaskExecStore', err)
        return null
      } finally {
        inFlightRefresh.delete(runId)
      }
    })()
    inFlightRefresh.set(runId, promise)
    return promise
  }
  
  async function loadRunHistory(limit: number = 50): Promise<RunSummary[]> {
    try {
      const runs = await TaskExecutionAPI.listTaskRuns(limit)
      setRunHistory(runs)
      return runs
    } catch (err) {
      logger.error(`Failed to load run history: limit=${limit}`, 'TaskExecStore', err)
      return []
    }
  }
  
  async function cancelTask(runId: string): Promise<boolean> {
    try {
      await TaskExecutionAPI.cancelTask(runId)
      logger.info(`已取消任务: runId=${runId}`, 'TaskExecStore')
      return true
    } catch (err) {
      logger.error(`Failed to cancel task: runId=${runId}`, 'TaskExecStore', err)
      return false
    }
  }

  // ================== 历史记录管理 ==================
  
  /**
   * 从历史记录中移除指定运行
   */
  function removeRunFromHistory(runId: string) {
    const index = runHistory.value.findIndex((r) => r.runId === runId)
    if (index !== -1) {
      runHistory.value.splice(index, 1)
    }
    // 同时清理快照
    removeSnapshot(runId)
  }
  
  /**
   * 清空所有历史记录
   */
  function clearAllHistory() {
    runHistory.value = []
    // 清理所有快照
    snapshots.value = {}
  }

  // ================== 导出 ==================
  return {
    // 状态
    snapshots,
    currentRunId,
    runHistory,
    eventLogs,
    
    // 计算属性
    currentSnapshot,
    isRunning,
    runningRuns,
    progress,
    currentStage,
    
    // 方法
    setCurrentRunId,
    updateSnapshot,
    removeSnapshot,
    addEventLog,
    clearEventLogs,
    setRunHistory,
    applySnapshotDelta,
    initListeners,
    cleanupListeners,
    refreshSnapshot,
    loadRunHistory,
    cancelTask,
    
    // 历史记录管理
    removeRunFromHistory,
    clearAllHistory,
  }
})
