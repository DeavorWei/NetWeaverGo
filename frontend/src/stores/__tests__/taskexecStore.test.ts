import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { DesktopEventHandler, DesktopEventName } from '@/shared/api/events'
import type {
  TaskLifecycleEvent,
  TaskScheduleEvent,
  TaskSnapshotBatchEvent,
} from '@/bindings/github.com/NetWeaverGo/core/internal/desktop/events/models'
import type {
  ExecutionSnapshot as BindingExecutionSnapshot,
  SnapshotDeltaOpType,
} from '@/bindings/github.com/NetWeaverGo/core/internal/taskexec/models'
import type { ExecutionSnapshot } from '@/types/taskexec'

const {
  getBatchHandler,
  getLifecycleHandler,
  getScheduleHandler,
  unlistenSpies,
  mockOnDesktopEvent,
  mockGetTaskSnapshot,
  mockListTaskRuns,
  mockCancelTask,
  resetMocks,
} = vi.hoisted(() => {
  let batchHandler: DesktopEventHandler<'task:snapshot-batch'> | undefined
  let lifecycleHandler: DesktopEventHandler<'task:lifecycle'> | undefined
  let scheduleHandler: DesktopEventHandler<'task:schedule'> | undefined
  const spies = new Map<DesktopEventName, ReturnType<typeof vi.fn<() => void>>>()
  const getTaskSnapshot = vi.fn<(runId: string) => Promise<ExecutionSnapshot | null>>()
  const listTaskRuns = vi.fn()
  const cancelTask = vi.fn()

  const onDesktopEvent = vi.fn(
    <K extends DesktopEventName>(name: K, handler: DesktopEventHandler<K>): (() => void) => {
      if (name === 'task:snapshot-batch') {
        batchHandler = handler as DesktopEventHandler<'task:snapshot-batch'>
      } else if (name === 'task:lifecycle') {
        lifecycleHandler = handler as DesktopEventHandler<'task:lifecycle'>
      } else if (name === 'task:schedule') {
        scheduleHandler = handler as DesktopEventHandler<'task:schedule'>
      }
      const unlisten = vi.fn<() => void>()
      spies.set(name, unlisten)
      return unlisten
    },
  )

  return {
    getBatchHandler: () => batchHandler,
    getLifecycleHandler: () => lifecycleHandler,
    getScheduleHandler: () => scheduleHandler,
    unlistenSpies: spies,
    mockOnDesktopEvent: onDesktopEvent,
    mockGetTaskSnapshot: getTaskSnapshot,
    mockListTaskRuns: listTaskRuns,
    mockCancelTask: cancelTask,
    resetMocks: () => {
      batchHandler = undefined
      lifecycleHandler = undefined
      scheduleHandler = undefined
      spies.clear()
      onDesktopEvent.mockClear()
      getTaskSnapshot.mockReset()
      listTaskRuns.mockReset()
      cancelTask.mockReset()
    },
  }
})

vi.mock('@/shared/api/events', () => ({
  onDesktopEvent: mockOnDesktopEvent,
}))

vi.mock('@/services/api', () => ({
  TaskExecutionAPI: {
    getTaskSnapshot: mockGetTaskSnapshot,
    listTaskRuns: mockListTaskRuns,
    cancelTask: mockCancelTask,
  },
}))

vi.mock('@/utils/logger', () => ({
  getLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }),
}))

import { useTaskexecStore } from '../taskexecStore'

function createSnapshot(overrides: Partial<ExecutionSnapshot> = {}): ExecutionSnapshot {
  return {
    runId: 'run-1',
    taskName: 'Demo Task',
    runKind: 'normal',
    status: 'running',
    progress: 10,
    revision: 1,
    lastRunSeq: 1,
    updatedAt: '2026-01-01T00:00:01.000Z',
    currentStage: 'stage-1',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: null,
    stages: [
      {
        id: 'stage-1',
        kind: 'device_command',
        name: 'Command Execution',
        order: 1,
        status: 'running',
        progress: 10,
        totalUnits: 1,
        completedUnits: 0,
        successUnits: 0,
        failedUnits: 0,
        cancelledUnits: 0,
        partialUnits: 0,
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: null,
      },
    ],
    units: [
      {
        id: 'unit-1',
        stageId: 'stage-1',
        kind: 'device',
        targetType: 'device_ip',
        targetKey: '10.0.0.1',
        status: 'running',
        progress: 10,
        totalSteps: 2,
        doneSteps: 0,
        errorMessage: '',
        logs: ['initial log'],
        logCount: 1,
        truncated: false,
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: null,
      },
    ],
    events: [],
    ...overrides,
  }
}

describe('useTaskexecStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetMocks()
  })

  afterEach(() => {
    const store = useTaskexecStore()
    store.cleanupListeners()
  })

  it('registers strongly typed desktop event listeners and cleans them up properly', () => {
    const store = useTaskexecStore()

    store.initListeners()

    expect(mockOnDesktopEvent).toHaveBeenCalledTimes(3)
    expect(mockOnDesktopEvent).toHaveBeenCalledWith('task:snapshot-batch', expect.any(Function))
    expect(mockOnDesktopEvent).toHaveBeenCalledWith('task:lifecycle', expect.any(Function))
    expect(mockOnDesktopEvent).toHaveBeenCalledWith('task:schedule', expect.any(Function))

    const firstBatchUnlisten = unlistenSpies.get('task:snapshot-batch')
    const firstLifecycleUnlisten = unlistenSpies.get('task:lifecycle')
    const firstScheduleUnlisten = unlistenSpies.get('task:schedule')

    // Calling initListeners again must dispose previous subscriptions first
    store.initListeners()

    expect(firstBatchUnlisten).toHaveBeenCalledTimes(1)
    expect(firstLifecycleUnlisten).toHaveBeenCalledTimes(1)
    expect(firstScheduleUnlisten).toHaveBeenCalledTimes(1)

    const secondBatchUnlisten = unlistenSpies.get('task:snapshot-batch')
    const secondLifecycleUnlisten = unlistenSpies.get('task:lifecycle')
    const secondScheduleUnlisten = unlistenSpies.get('task:schedule')

    store.cleanupListeners()

    expect(secondBatchUnlisten).toHaveBeenCalledTimes(1)
    expect(secondLifecycleUnlisten).toHaveBeenCalledTimes(1)
    expect(secondScheduleUnlisten).toHaveBeenCalledTimes(1)
  })

  it('merges batch events and applies incremental snapshotDelta on task:snapshot-batch', () => {
    const store = useTaskexecStore()
    store.updateSnapshot('run-1', createSnapshot())
    store.setCurrentRunId('run-1')
    store.initListeners()

    const batchHandler = getBatchHandler()
    expect(batchHandler).toBeDefined()

    const batch: TaskSnapshotBatchEvent = {
      seq: 10,
      runId: 'run-1',
      timestamp: 1700000001000,
      events: [
        {
          id: 'evt-1',
          stageId: 'stage-1',
          unitId: 'unit-1',
          type: 'unit_progress',
          level: 'info',
          message: 'Step 1 completed',
          payload: { doneSteps: 1 },
          timestamp: 1700000000500,
        },
        {
          id: 'evt-2',
          stageId: 'stage-1',
          unitId: 'unit-1',
          type: 'unit_warning',
          level: 'warn',
          message: 'Slow device response',
          timestamp: 1700000000900,
        },
      ],
      snapshotDelta: {
        runId: 'run-1',
        baseSeq: 1,
        seq: 2,
        revision: 2,
        updatedAt: '2026-01-01T00:00:02.000Z',
        ops: [
          {
            type: 'run_patch' as SnapshotDeltaOpType,
            status: 'running',
            progress: 65,
            currentStage: 'stage-1',
            metricsJson: '{"totalDevices":1}',
          },
          {
            type: 'unit_upsert' as SnapshotDeltaOpType,
            unit: {
              id: 'unit-1',
              stageId: 'stage-1',
              kind: 'device',
              targetType: 'device_ip',
              targetKey: '10.0.0.1',
              status: 'running',
              progress: 50,
              totalSteps: 2,
              doneSteps: 1,
              errorMessage: '',
              logCount: 1,
              truncated: false,
              startedAt: '2026-01-01T00:00:00.000Z',
              finishedAt: null,
            },
          },
          {
            type: 'event_append' as SnapshotDeltaOpType,
            event: {
              id: 'evt-1',
              seq: 2,
              type: 'unit_progress',
              level: 'info',
              stageId: 'stage-1',
              unitId: 'unit-1',
              message: 'Step 1 completed',
              timestamp: '2026-01-01T00:00:02.000Z',
            },
          },
        ],
      },
    }

    batchHandler?.(batch)

    expect(store.eventLogs).toHaveLength(2)
    expect(store.eventLogs[0]).toMatchObject({
      id: 'evt-1',
      runId: 'run-1',
      stageId: 'stage-1',
      unitId: 'unit-1',
      type: 'unit_progress',
      level: 'info',
      message: 'Step 1 completed',
      payload: { doneSteps: 1 },
    })
    expect(store.eventLogs[1]).toMatchObject({
      id: 'evt-2',
      runId: 'run-1',
      level: 'warn',
      message: 'Slow device response',
    })

    const updated = store.currentSnapshot
    expect(updated).not.toBeNull()
    expect(updated?.progress).toBe(65)
    expect(updated?.lastRunSeq).toBe(2)
    expect(updated?.revision).toBe(2)
    expect(updated?.metricsJson).toBe('{"totalDevices":1}')
    expect(updated?.units[0]?.doneSteps).toBe(1)
    expect(updated?.units[0]?.logs).toEqual(['initial log'])
    expect(updated?.events[0]?.id).toBe('evt-1')
    expect(mockGetTaskSnapshot).not.toHaveBeenCalled()
  })

  it('refreshes snapshot once when task:snapshot-batch reports a delta gap and ignores stale deltas', async () => {
    const store = useTaskexecStore()
    store.updateSnapshot('run-1', createSnapshot({ lastRunSeq: 2, revision: 2 }))
    store.initListeners()

    const refreshed = createSnapshot({ lastRunSeq: 6, revision: 6, progress: 100, status: 'completed' })
    mockGetTaskSnapshot.mockResolvedValueOnce(refreshed)

    const batchHandler = getBatchHandler()

    // Stale delta (seq <= currentSeq) should be ignored without refreshing
    batchHandler?.({
      seq: 11,
      runId: 'run-1',
      timestamp: 1700000002000,
      events: [],
      snapshotDelta: {
        runId: 'run-1',
        baseSeq: 1,
        seq: 2,
        revision: 2,
        updatedAt: '2026-01-01T00:00:02.000Z',
        ops: [],
      },
    })
    expect(mockGetTaskSnapshot).not.toHaveBeenCalled()

    // Gap delta (baseSeq=5 !== currentSeq=2) should trigger a single snapshot refresh
    batchHandler?.({
      seq: 12,
      runId: 'run-1',
      timestamp: 1700000003000,
      events: [],
      snapshotDelta: {
        runId: 'run-1',
        baseSeq: 5,
        seq: 6,
        revision: 6,
        updatedAt: '2026-01-01T00:00:06.000Z',
        ops: [],
      },
    })

    await vi.waitFor(() => {
      expect(mockGetTaskSnapshot).toHaveBeenCalledTimes(1)
      expect(store.snapshots['run-1']?.status).toBe('completed')
      expect(store.snapshots['run-1']?.lastRunSeq).toBe(6)
    })
  })

  it('records run_started, run_finished, and run_aborted events on task:lifecycle', () => {
    const store = useTaskexecStore()
    store.initListeners()

    const lifecycleHandler = getLifecycleHandler()
    expect(lifecycleHandler).toBeDefined()

    const events: TaskLifecycleEvent[] = [
      {
        seq: 1,
        runId: 'run-1',
        status: 'run_started',
        message: 'Task started',
        timestamp: 1700000000000,
      },
      {
        seq: 2,
        runId: 'run-1',
        status: 'run_finished',
        message: 'Task finished',
        timestamp: 1700000005000,
      },
      {
        seq: 3,
        runId: 'run-2',
        status: 'run_aborted',
        message: 'Task aborted',
        timestamp: 1700000006000,
      },
    ]

    events.forEach(ev => lifecycleHandler?.(ev))

    expect(store.eventLogs).toEqual([
      {
        id: 'lifecycle:run-1:1',
        runId: 'run-1',
        type: 'run_started',
        level: 'info',
        message: 'Task started',
        timestamp: 1700000000000,
      },
      {
        id: 'lifecycle:run-1:2',
        runId: 'run-1',
        type: 'run_finished',
        level: 'info',
        message: 'Task finished',
        timestamp: 1700000005000,
      },
      {
        id: 'lifecycle:run-2:3',
        runId: 'run-2',
        type: 'run_aborted',
        level: 'warn',
        message: 'Task aborted',
        timestamp: 1700000006000,
      },
    ])
  })

  it('applies delta ops on top of delta.snapshot when both are present', () => {
    const store = useTaskexecStore()
    store.updateSnapshot('run-1', createSnapshot({ lastRunSeq: 1, revision: 1, progress: 10 }))
    store.setCurrentRunId('run-1')
    store.initListeners()

    const batchHandler = getBatchHandler()
    batchHandler?.({
      seq: 20,
      runId: 'run-1',
      timestamp: 1700000005000,
      events: [],
      snapshotDelta: {
        runId: 'run-1',
        baseSeq: 1,
        seq: 5,
        revision: 5,
        updatedAt: '2026-01-01T00:00:05.000Z',
        snapshot: createSnapshot({
          lastRunSeq: 3,
          revision: 3,
          progress: 40,
          status: 'running',
        }) as unknown as BindingExecutionSnapshot,
        ops: [
          {
            type: 'run_patch' as SnapshotDeltaOpType,
            status: 'completed',
            progress: 100,
          },
        ],
      },
    })

    const updated = store.currentSnapshot
    expect(updated?.status).toBe('completed')
    expect(updated?.progress).toBe(100)
    expect(updated?.lastRunSeq).toBe(5)
    expect(updated?.revision).toBe(5)
    expect(updated?.updatedAt).toBe('2026-01-01T00:00:05.000Z')
  })

  it('deduplicates lifecycle events arriving from both task:snapshot-batch and task:lifecycle', () => {
    const store = useTaskexecStore()
    store.initListeners()

    const batchHandler = getBatchHandler()
    const lifecycleHandler = getLifecycleHandler()

    // Case 1: batch arrives before lifecycle
    batchHandler?.({
      seq: 1,
      runId: 'run-1',
      timestamp: 1700000000000,
      events: [
        {
          id: 'evt-start-1',
          type: 'run_started',
          level: 'info',
          message: 'Task started (batch)',
          payload: { source: 'batch' },
          timestamp: 1700000000000,
        },
      ],
    })
    lifecycleHandler?.({
      seq: 1,
      runId: 'run-1',
      status: 'run_started',
      message: 'Task started (lifecycle)',
      timestamp: 1700000000001,
    })

    expect(store.eventLogs.filter(e => e.runId === 'run-1' && e.type === 'run_started')).toHaveLength(1)
    expect(store.eventLogs[0]?.id).toBe('evt-start-1')

    // Case 2: lifecycle arrives before batch (synthetic entry gets replaced by richer batch event)
    lifecycleHandler?.({
      seq: 2,
      runId: 'run-2',
      status: 'run_finished',
      message: 'Task finished (lifecycle)',
      timestamp: 1700000002000,
    })
    batchHandler?.({
      seq: 2,
      runId: 'run-2',
      timestamp: 1700000002001,
      events: [
        {
          id: 'evt-finish-2',
          type: 'run_finished',
          level: 'info',
          message: 'Task finished (batch)',
          payload: { source: 'batch' },
          timestamp: 1700000002001,
        },
      ],
    })

    const run2Finished = store.eventLogs.filter(e => e.runId === 'run-2' && e.type === 'run_finished')
    expect(run2Finished).toHaveLength(1)
    expect(run2Finished[0]?.id).toBe('evt-finish-2')
  })

  it('records schedule events with appropriate severity on task:schedule', () => {
    const store = useTaskexecStore()
    store.initListeners()

    const scheduleHandler = getScheduleHandler()
    expect(scheduleHandler).toBeDefined()

    const scheduleEvents: TaskScheduleEvent[] = [
      {
        seq: 1,
        taskGroupId: 42,
        type: 'schedule_triggered',
        message: 'Triggered',
        timestamp: 1700000010000,
      },
      {
        seq: 2,
        taskGroupId: 42,
        type: 'schedule_skipped',
        message: 'Skipped due to active run',
        timestamp: 1700000011000,
      },
      {
        seq: 3,
        taskGroupId: 42,
        type: 'schedule_failed',
        message: 'Launch failed',
        timestamp: 1700000012000,
      },
    ]

    scheduleEvents.forEach(ev => scheduleHandler?.(ev))

    expect(store.eventLogs.map(item => ({ type: item.type, level: item.level, payload: item.payload }))).toEqual([
      { type: 'schedule_triggered', level: 'info', payload: { taskGroupId: 42 } },
      { type: 'schedule_skipped', level: 'warn', payload: { taskGroupId: 42 } },
      { type: 'schedule_failed', level: 'error', payload: { taskGroupId: 42 } },
    ])
  })
})
