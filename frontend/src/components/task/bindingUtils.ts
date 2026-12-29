import type { CommandGroup, DeviceAsset, TaskItem } from '../../services/api'

export type BindingCommandSource = 'group' | 'custom'

export interface BindingDraftItem {
  uid: string
  deviceIDs: number[]
  sourceType: BindingCommandSource
  commandGroupId: number
  commandsText: string
}

export interface BindingItemStatus {
  index: number
  uid: string
  valid: boolean
  missingDevices: boolean
  missingCommands: boolean
  missingCommandGroup: boolean
  error: string
  commandCount: number
  deviceCount: number
  sourceLabel: string
}

export interface BindingValidationSummary {
  valid: boolean
  itemStatuses: BindingItemStatus[]
  firstInvalidIndex: number
  invalidCount: number
  totalItems: number
  uniqueDeviceIDs: number[]
  uniqueDeviceCount: number
  totalCommandCount: number
  duplicateDeviceItemIndices: Record<number, number[]>
  duplicateDeviceCount: number
}

export interface BindingDeviceConflict {
  deviceId: number
  existingItemIndices: number[]
}

let bindingDraftUidCounter = 0

function nextBindingDraftUid(): string {
  bindingDraftUidCounter += 1
  return `binding-${bindingDraftUidCounter}`
}

function normalizePositiveIDs(rawIDs: unknown): number[] {
  if (!Array.isArray(rawIDs)) return []
  const seen = new Set<number>()
  const result: number[] = []
  for (const rawID of rawIDs) {
    if (typeof rawID !== 'number' || !Number.isInteger(rawID) || rawID <= 0) continue
    if (seen.has(rawID)) continue
    seen.add(rawID)
    result.push(rawID)
  }
  return result
}

function parsePositiveInteger(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : 0
  }
  if (typeof value !== 'string') return 0
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return 0
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}

export function createEmptyBindingDraft(defaultSource: BindingCommandSource = 'custom'): BindingDraftItem {
  return {
    uid: nextBindingDraftUid(),
    deviceIDs: [],
    sourceType: defaultSource,
    commandGroupId: 0,
    commandsText: '',
  }
}

export function parseCustomCommands(commandsText: string): string[] {
  return String(commandsText ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

export function isDraftEmpty(draft: BindingDraftItem): boolean {
  return (
    draft.deviceIDs.length === 0 &&
    draft.commandGroupId <= 0 &&
    parseCustomCommands(draft.commandsText).length === 0
  )
}

export function taskItemsToBindingDrafts(items?: TaskItem[] | null): BindingDraftItem[] {
  if (!items || items.length === 0) {
    return [createEmptyBindingDraft('custom')]
  }

  return items.map((item) => {
    const deviceIDs = normalizePositiveIDs(item.deviceIDs)
    const rawCommands = Array.isArray(item.commands) ? item.commands : []
    const commands = rawCommands
      .map((command) => String(command ?? '').trim())
      .filter((command) => command.length > 0)

    if (commands.length > 0) {
      return {
        uid: nextBindingDraftUid(),
        deviceIDs,
        sourceType: 'custom',
        commandGroupId: 0,
        commandsText: commands.join('\n'),
      } satisfies BindingDraftItem
    }

    const commandGroupId = parsePositiveInteger(item.commandGroupId)
    if (commandGroupId > 0) {
      return {
        uid: nextBindingDraftUid(),
        deviceIDs,
        sourceType: 'group',
        commandGroupId,
        commandsText: '',
      } satisfies BindingDraftItem
    }

    return {
      uid: nextBindingDraftUid(),
      deviceIDs,
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: '',
    } satisfies BindingDraftItem
  })
}

export function bindingDraftsToTaskItems(drafts: BindingDraftItem[]): TaskItem[] {
  return drafts.map((item) => {
    const deviceIDs = normalizePositiveIDs(item.deviceIDs)
    if (item.sourceType === 'group') {
      return {
        commandGroupId: item.commandGroupId > 0 ? String(item.commandGroupId) : '',
        commands: [],
        deviceIDs,
      }
    }
    return {
      commandGroupId: '',
      commands: parseCustomCommands(item.commandsText),
      deviceIDs,
    }
  })
}

export function validateBindingDrafts(
  drafts: BindingDraftItem[],
  commandGroups: CommandGroup[],
): BindingValidationSummary {
  const groupByID = new Map<number, CommandGroup>()
  for (const group of commandGroups) {
    const groupID = Number(group.id)
    if (Number.isInteger(groupID) && groupID > 0) {
      groupByID.set(groupID, group)
    }
  }

  const deviceItemIndices = new Map<number, number[]>()
  const itemStatuses: BindingItemStatus[] = []
  let totalCommandCount = 0

  drafts.forEach((draft, index) => {
    const itemNumber = index + 1
    const deviceIDs = normalizePositiveIDs(draft.deviceIDs)
    const missingDevices = deviceIDs.length === 0
    let missingCommands = false
    let missingCommandGroup = false
    let commandCount = 0
    let sourceLabel: string

    for (const deviceID of deviceIDs) {
      const indices = deviceItemIndices.get(deviceID)
      if (indices) {
        if (indices[indices.length - 1] !== index) indices.push(index)
      } else {
        deviceItemIndices.set(deviceID, [index])
      }
    }

    if (draft.sourceType === 'group') {
      const groupID = Number.isFinite(draft.commandGroupId)
        ? Math.trunc(draft.commandGroupId)
        : 0
      if (groupID <= 0) {
        missingCommands = true
        sourceLabel = '待配置命令'
      } else {
        const group = groupByID.get(groupID)
        if (!group) {
          missingCommandGroup = true
          missingCommands = true
          sourceLabel = '命令组已失效'
        } else {
          const commands = Array.isArray(group.commands) ? group.commands : []
          commandCount = commands.length
          if (commandCount === 0) missingCommands = true
          sourceLabel = `命令组 · ${group.name} (${commandCount} 条)`
        }
      }
    } else {
      commandCount = parseCustomCommands(draft.commandsText).length
      if (commandCount === 0) {
        missingCommands = true
        sourceLabel = '待配置命令'
      } else {
        sourceLabel = `自定义 · ${commandCount} 条命令`
      }
    }

    const errors: string[] = []
    if (missingDevices) {
      errors.push(`子任务 #${itemNumber} 尚未选择目标设备`)
    }
    if (missingCommandGroup) {
      errors.push(`子任务 #${itemNumber} 原关联命令组不存在`)
    } else if (missingCommands) {
      errors.push(`子任务 #${itemNumber} 尚未配置执行命令`)
    }
    const error = errors.join('；')
    const valid = !missingDevices && !missingCommands && !missingCommandGroup

    totalCommandCount += commandCount
    itemStatuses.push({
      index,
      uid: draft.uid,
      valid,
      missingDevices,
      missingCommands,
      missingCommandGroup,
      error,
      commandCount,
      deviceCount: deviceIDs.length,
      sourceLabel,
    })
  })

  const uniqueDeviceIDs = Array.from(deviceItemIndices.keys()).sort((a, b) => a - b)
  const duplicateDeviceItemIndices: Record<number, number[]> = {}
  let duplicateDeviceCount = 0
  for (const [deviceID, indices] of deviceItemIndices) {
    if (indices.length >= 2) {
      duplicateDeviceItemIndices[deviceID] = [...indices].sort((a, b) => a - b)
      duplicateDeviceCount += 1
    }
  }

  const firstInvalidIndex = itemStatuses.findIndex((status) => !status.valid)
  const invalidCount = itemStatuses.filter((status) => !status.valid).length

  return {
    valid: drafts.length > 0 && invalidCount === 0,
    itemStatuses,
    firstInvalidIndex,
    invalidCount,
    totalItems: drafts.length,
    uniqueDeviceIDs,
    uniqueDeviceCount: uniqueDeviceIDs.length,
    totalCommandCount,
    duplicateDeviceItemIndices,
    duplicateDeviceCount,
  }
}

export function appendSplitDraftsByDevices(
  drafts: BindingDraftItem[],
  devices: DeviceAsset[],
  defaultSource: BindingCommandSource = 'custom',
): { nextDrafts: BindingDraftItem[]; firstAddedIndex: number; addedCount: number } {
  if (devices.length === 0) {
    return { nextDrafts: drafts, firstAddedIndex: -1, addedCount: 0 }
  }

  const newDrafts: BindingDraftItem[] = devices.map((device) => ({
    uid: nextBindingDraftUid(),
    deviceIDs: [device.id],
    sourceType: defaultSource,
    commandGroupId: 0,
    commandsText: '',
  }))

  if (drafts.length === 1 && isDraftEmpty(drafts[0]!)) {
    return {
      nextDrafts: newDrafts,
      firstAddedIndex: 0,
      addedCount: newDrafts.length,
    }
  }

  return {
    nextDrafts: [...drafts, ...newDrafts],
    firstAddedIndex: drafts.length,
    addedCount: newDrafts.length,
  }
}

export function findConflictingDevicesForBatchAdd(
  drafts: BindingDraftItem[],
  selectedDeviceIDs: number[],
): BindingDeviceConflict[] {
  const deviceIDs = normalizePositiveIDs(selectedDeviceIDs)
  if (deviceIDs.length === 0 || drafts.length === 0) return []

  const conflicts: BindingDeviceConflict[] = []
  for (const deviceId of deviceIDs) {
    const existingItemIndices: number[] = []
    drafts.forEach((draft, index) => {
      if (normalizePositiveIDs(draft.deviceIDs).includes(deviceId)) {
        existingItemIndices.push(index)
      }
    })
    if (existingItemIndices.length > 0) {
      conflicts.push({ deviceId, existingItemIndices })
    }
  }
  return conflicts
}

export function findConflictingDevicesForItemUpdate(
  drafts: BindingDraftItem[],
  targetIndex: number,
  nextDeviceIDs: number[],
): BindingDeviceConflict[] {
  const targetDraft = drafts[targetIndex]
  const originalDeviceIDs = new Set(normalizePositiveIDs(targetDraft?.deviceIDs ?? []))
  const newDeviceIDs = normalizePositiveIDs(nextDeviceIDs).filter(
    (deviceID) => !originalDeviceIDs.has(deviceID),
  )
  if (newDeviceIDs.length === 0 || drafts.length === 0) return []

  const conflicts: BindingDeviceConflict[] = []
  for (const deviceId of newDeviceIDs) {
    const existingItemIndices: number[] = []
    drafts.forEach((draft, index) => {
      if (index === targetIndex) return
      if (normalizePositiveIDs(draft.deviceIDs).includes(deviceId)) {
        existingItemIndices.push(index)
      }
    })
    if (existingItemIndices.length > 0) {
      conflicts.push({ deviceId, existingItemIndices })
    }
  }
  return conflicts
}

export function buildImportedBindingDrafts(
  columns: Array<{ deviceId: number; commands: string[] }>,
): BindingDraftItem[] {
  const drafts: BindingDraftItem[] = []
  for (const column of columns) {
    const deviceId = column?.deviceId
    if (typeof deviceId !== 'number' || !Number.isInteger(deviceId) || deviceId <= 0) continue
    const rawCommands = Array.isArray(column.commands) ? column.commands : []
    const commands = rawCommands
      .map((command) => String(command ?? '').trim())
      .filter((command) => command.length > 0)
    if (commands.length === 0) continue
    drafts.push({
      uid: nextBindingDraftUid(),
      deviceIDs: [deviceId],
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: commands.join('\n'),
    })
  }
  return drafts
}

export function mergeImportedDrafts(
  existingDrafts: BindingDraftItem[],
  importedDrafts: BindingDraftItem[],
  mode: 'append' | 'replace',
): { nextDrafts: BindingDraftItem[]; focusIndex: number } {
  if (importedDrafts.length === 0) {
    return { nextDrafts: existingDrafts, focusIndex: -1 }
  }
  if (mode === 'replace') {
    return { nextDrafts: [...importedDrafts], focusIndex: 0 }
  }
  if (existingDrafts.length === 1 && isDraftEmpty(existingDrafts[0]!)) {
    return { nextDrafts: [...importedDrafts], focusIndex: 0 }
  }
  return {
    nextDrafts: [...existingDrafts, ...importedDrafts],
    focusIndex: existingDrafts.length,
  }
}
