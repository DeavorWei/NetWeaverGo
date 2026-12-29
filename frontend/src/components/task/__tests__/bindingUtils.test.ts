import { describe, expect, it } from 'vitest'
import {
  appendSplitDraftsByDevices,
  bindingDraftsToTaskItems,
  buildImportedBindingDrafts,
  createEmptyBindingDraft,
  findConflictingDevicesForBatchAdd,
  findConflictingDevicesForItemUpdate,
  isDraftEmpty,
  mergeImportedDrafts,
  parseCustomCommands,
  taskItemsToBindingDrafts,
  validateBindingDrafts,
  type BindingDraftItem,
} from '../bindingUtils'
import type { CommandGroup, DeviceAsset, TaskItem } from '../../../services/api'

let uidSeed = 0

function makeDraft(overrides: Partial<BindingDraftItem> = {}): BindingDraftItem {
  uidSeed += 1
  return {
    uid: overrides.uid ?? 'draft-' + uidSeed,
    deviceIDs: overrides.deviceIDs ?? [],
    sourceType: overrides.sourceType ?? 'custom',
    commandGroupId: overrides.commandGroupId ?? 0,
    commandsText: overrides.commandsText ?? '',
  }
}

function makeTaskItem(overrides: Partial<TaskItem>): TaskItem {
  return {
    commandGroupId: '',
    commands: [],
    deviceIDs: [],
    ...overrides,
  } as TaskItem
}

function makeGroup(overrides: Partial<CommandGroup>): CommandGroup {
  return {
    id: 0,
    name: '',
    description: '',
    commands: [],
    tags: [],
    createdAt: '',
    updatedAt: '',
    ...overrides,
  } as CommandGroup
}

function makeDevice(id: number): DeviceAsset {
  return {
    id,
    ip: '10.0.0.' + id,
    protocol: 'SSH',
    group: '',
    vendor: '',
    tags: [],
  } as unknown as DeviceAsset
}

const groups: CommandGroup[] = [
  makeGroup({ id: 10, name: '核心巡检', commands: ['display version', 'display arp'] }),
  makeGroup({ id: 11, name: '空命令组', commands: [] }),
]

describe('parseCustomCommands', () => {
  it('splits lines, trims each line and drops blank lines', () => {
    expect(parseCustomCommands('  display version \r\n\r\n display arp \n  \n')).toEqual([
      'display version',
      'display arp',
    ])
    expect(parseCustomCommands('')).toEqual([])
    expect(parseCustomCommands('   \n\t  ')).toEqual([])
  })
})

describe('createEmptyBindingDraft', () => {
  it('defaults to custom source with empty device and command fields', () => {
    const draft = createEmptyBindingDraft()
    expect(draft).toMatchObject({
      deviceIDs: [],
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: '',
    })
    expect(draft.uid).toBeTruthy()
  })

  it('supports an explicit group source and generates unique uids', () => {
    const first = createEmptyBindingDraft('group')
    const second = createEmptyBindingDraft('group')
    expect(first.sourceType).toBe('group')
    expect(second.sourceType).toBe('group')
    expect(first.uid).not.toBe(second.uid)
  })
})

describe('isDraftEmpty', () => {
  it('detects empty drafts while considering devices, groups and commands', () => {
    expect(isDraftEmpty(createEmptyBindingDraft())).toBe(true)
    expect(isDraftEmpty(makeDraft({ commandsText: ' \n ' }))).toBe(true)
    expect(isDraftEmpty(makeDraft({ deviceIDs: [1] }))).toBe(false)
    expect(isDraftEmpty(makeDraft({ commandGroupId: 5 }))).toBe(false)
    expect(isDraftEmpty(makeDraft({ commandsText: 'show version' }))).toBe(false)
  })
})

describe('taskItemsToBindingDrafts', () => {
  it('prefers custom commands over a command group id and normalizes device ids', () => {
    const drafts = taskItemsToBindingDrafts([
      makeTaskItem({
        commandGroupId: '12',
        commands: ['  display version  ', '', ' display arp '],
        deviceIDs: [2, 2, 0, -1, 1.5, 3],
      }),
    ])

    expect(drafts).toHaveLength(1)
    expect(drafts[0]).toMatchObject({
      deviceIDs: [2, 3],
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: 'display version\ndisplay arp',
    })
    expect(drafts[0]!.uid).toBeTruthy()
  })

  it('falls back to the command group id when commands are empty or whitespace', () => {
    const drafts = taskItemsToBindingDrafts([
      makeTaskItem({
        commandGroupId: ' 24 ',
        commands: ['  ', ''],
        deviceIDs: [4, 4],
      }),
      makeTaskItem({
        commandGroupId: 'abc',
        commands: ['\t'],
        deviceIDs: [5],
      }),
      makeTaskItem({
        commandGroupId: '0',
        commands: [],
        deviceIDs: [],
      }),
    ])

    expect(drafts[0]).toMatchObject({
      deviceIDs: [4],
      sourceType: 'group',
      commandGroupId: 24,
      commandsText: '',
    })
    expect(drafts[1]).toMatchObject({
      deviceIDs: [5],
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: '',
    })
    expect(drafts[2]).toMatchObject({
      deviceIDs: [],
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: '',
    })
    expect(new Set(drafts.map((draft) => draft.uid)).size).toBe(3)
  })

  it('returns a default empty custom draft for null, undefined or empty items', () => {
    for (const items of [undefined, null, []] as Array<TaskItem[] | null | undefined>) {
      const drafts = taskItemsToBindingDrafts(items)
      expect(drafts).toHaveLength(1)
      expect(drafts[0]).toMatchObject({
        deviceIDs: [],
        sourceType: 'custom',
        commandGroupId: 0,
        commandsText: '',
      })
    }
  })
})

describe('bindingDraftsToTaskItems', () => {
  it('emits only the group id for group drafts and clears mutual fields', () => {
    const taskItems = bindingDraftsToTaskItems([
      makeDraft({
        sourceType: 'group',
        commandGroupId: 7,
        commandsText: 'display ignored',
        deviceIDs: [1, 1, 0, 2],
      }),
      makeDraft({
        sourceType: 'group',
        commandGroupId: 0,
        deviceIDs: [3],
      }),
    ])

    expect(taskItems[0]).toEqual({
      commandGroupId: '7',
      commands: [],
      deviceIDs: [1, 2],
    })
    expect(taskItems[1]).toEqual({
      commandGroupId: '',
      commands: [],
      deviceIDs: [3],
    })
  })

  it('emits parsed commands for custom drafts and clears the group id', () => {
    const taskItems = bindingDraftsToTaskItems([
      makeDraft({
        sourceType: 'custom',
        commandGroupId: 99,
        commandsText: ' a \n\n b \r\n c ',
        deviceIDs: [2, 2, 0, 1],
      }),
    ])

    expect(taskItems).toEqual([
      {
        commandGroupId: '',
        commands: ['a', 'b', 'c'],
        deviceIDs: [2, 1],
      },
    ])
  })
})

describe('validateBindingDrafts', () => {
  it('returns an empty invalid summary for no drafts', () => {
    expect(validateBindingDrafts([], groups)).toEqual({
      valid: false,
      itemStatuses: [],
      firstInvalidIndex: -1,
      invalidCount: 0,
      totalItems: 0,
      uniqueDeviceIDs: [],
      uniqueDeviceCount: 0,
      totalCommandCount: 0,
      duplicateDeviceItemIndices: {},
      duplicateDeviceCount: 0,
    })
  })

  it('reports missing devices and missing custom commands with readable labels', () => {
    const summary = validateBindingDrafts(
      [
        makeDraft({
          sourceType: 'custom',
          deviceIDs: [],
          commandsText: 'show version\n\nshow clock',
        }),
        makeDraft({
          sourceType: 'custom',
          deviceIDs: [1],
          commandsText: '  \n ',
        }),
      ],
      groups,
    )

    expect(summary.valid).toBe(false)
    expect(summary.invalidCount).toBe(2)
    expect(summary.firstInvalidIndex).toBe(0)
    expect(summary.itemStatuses[0]).toMatchObject({
      index: 0,
      missingDevices: true,
      missingCommands: false,
      missingCommandGroup: false,
      commandCount: 2,
      deviceCount: 0,
      sourceLabel: '自定义 · 2 条命令',
      valid: false,
      error: '子任务 #1 尚未选择目标设备',
    })
    expect(summary.itemStatuses[1]).toMatchObject({
      index: 1,
      missingDevices: false,
      missingCommands: true,
      missingCommandGroup: false,
      commandCount: 0,
      deviceCount: 1,
      sourceLabel: '待配置命令',
      valid: false,
      error: '子任务 #2 尚未配置执行命令',
    })
  })

  it('distinguishes an unset group, a deleted group and an empty command group', () => {
    const summary = validateBindingDrafts(
      [
        makeDraft({
          sourceType: 'group',
          commandGroupId: 0,
          deviceIDs: [1],
        }),
        makeDraft({
          sourceType: 'group',
          commandGroupId: 99,
          deviceIDs: [2],
        }),
        makeDraft({
          sourceType: 'group',
          commandGroupId: 11,
          deviceIDs: [3],
        }),
        makeDraft({
          sourceType: 'group',
          commandGroupId: 10,
          deviceIDs: [4],
        }),
      ],
      groups,
    )

    expect(summary.itemStatuses[0]).toMatchObject({
      missingCommands: true,
      missingCommandGroup: false,
      sourceLabel: '待配置命令',
      error: '子任务 #1 尚未配置执行命令',
    })
    expect(summary.itemStatuses[0]!.valid).toBe(false)

    expect(summary.itemStatuses[1]).toMatchObject({
      missingCommands: true,
      missingCommandGroup: true,
      sourceLabel: '命令组已失效',
      commandCount: 0,
      error: '子任务 #2 原关联命令组不存在',
    })
    expect(summary.itemStatuses[1]!.valid).toBe(false)

    expect(summary.itemStatuses[2]).toMatchObject({
      missingCommands: true,
      missingCommandGroup: false,
      sourceLabel: '命令组 · 空命令组 (0 条)',
      commandCount: 0,
      error: '子任务 #3 尚未配置执行命令',
    })
    expect(summary.itemStatuses[2]!.valid).toBe(false)

    expect(summary.itemStatuses[3]).toMatchObject({
      missingCommands: false,
      missingCommandGroup: false,
      sourceLabel: '命令组 · 核心巡检 (2 条)',
      commandCount: 2,
      valid: true,
      error: '',
    })
  })

  it('combines device and command errors for the same item', () => {
    const summary = validateBindingDrafts(
      [
        makeDraft({
          sourceType: 'group',
          commandGroupId: 99,
          deviceIDs: [],
        }),
      ],
      groups,
    )
    expect(summary.itemStatuses[0]!.error).toBe(
      '子任务 #1 尚未选择目标设备；子任务 #1 原关联命令组不存在',
    )
  })

  it('aggregates unique devices, duplicates and command counts', () => {
    const drafts = [
      makeDraft({ deviceIDs: [3, 1], sourceType: 'custom', commandsText: 'a\nb' }),
      makeDraft({ deviceIDs: [2, 1], sourceType: 'group', commandGroupId: 10 }),
      makeDraft({ deviceIDs: [3, 3], sourceType: 'custom', commandsText: 'c' }),
      makeDraft({ deviceIDs: [4], sourceType: 'custom', commandsText: '' }),
    ]

    const summary = validateBindingDrafts(drafts, groups)

    expect(summary.valid).toBe(false)
    expect(summary.totalItems).toBe(4)
    expect(summary.uniqueDeviceIDs).toEqual([1, 2, 3, 4])
    expect(summary.uniqueDeviceCount).toBe(4)
    expect(summary.totalCommandCount).toBe(5)
    expect(summary.duplicateDeviceItemIndices).toEqual({
      1: [0, 1],
      3: [0, 2],
    })
    expect(summary.duplicateDeviceCount).toBe(2)
    expect(summary.firstInvalidIndex).toBe(3)
    expect(summary.invalidCount).toBe(1)
    expect(summary.itemStatuses.map((status) => status.valid)).toEqual([
      true,
      true,
      true,
      false,
    ])
    expect(summary.itemStatuses.map((status) => status.uid)).toEqual(
      drafts.map((draft) => draft.uid),
    )
  })

  it('does not treat repeated ids inside one draft as cross-item duplicates', () => {
    const summary = validateBindingDrafts(
      [
        makeDraft({ deviceIDs: [1, 1], commandsText: 'show version' }),
        makeDraft({ deviceIDs: [2], commandsText: 'show clock' }),
      ],
      groups,
    )

    expect(summary.duplicateDeviceItemIndices).toEqual({})
    expect(summary.duplicateDeviceCount).toBe(0)
    expect(summary.valid).toBe(true)
    expect(summary.invalidCount).toBe(0)
    expect(summary.firstInvalidIndex).toBe(-1)
    expect(summary.itemStatuses[0]!.deviceCount).toBe(1)
    expect(summary.uniqueDeviceIDs).toEqual([1, 2])
  })

  it('marks a ready set of drafts as valid', () => {
    const summary = validateBindingDrafts(
      [
        makeDraft({ deviceIDs: [1], sourceType: 'custom', commandsText: 'show version' }),
        makeDraft({ deviceIDs: [2], sourceType: 'group', commandGroupId: 10 }),
      ],
      groups,
    )

    expect(summary.valid).toBe(true)
    expect(summary.invalidCount).toBe(0)
    expect(summary.firstInvalidIndex).toBe(-1)
    expect(summary.totalCommandCount).toBe(3)
    expect(summary.uniqueDeviceIDs).toEqual([1, 2])
    expect(summary.duplicateDeviceCount).toBe(0)
  })
})

describe('appendSplitDraftsByDevices', () => {
  it('returns the original drafts untouched when no devices are selected', () => {
    const drafts = [makeDraft({ deviceIDs: [1] })]
    const result = appendSplitDraftsByDevices(drafts, [])

    expect(result).toEqual({
      nextDrafts: drafts,
      firstAddedIndex: -1,
      addedCount: 0,
    })
    expect(result.nextDrafts).toBe(drafts)
  })

  it('replaces the initial blank draft with one single-device draft per selected device', () => {
    const initial = [createEmptyBindingDraft('custom')]
    const result = appendSplitDraftsByDevices(initial, [makeDevice(1), makeDevice(2)])

    expect(result.firstAddedIndex).toBe(0)
    expect(result.addedCount).toBe(2)
    expect(result.nextDrafts).toHaveLength(2)
    expect(result.nextDrafts.map((draft) => draft.deviceIDs)).toEqual([[1], [2]])
    expect(
      result.nextDrafts.every(
        (draft) =>
          draft.sourceType === 'custom' &&
          draft.commandGroupId === 0 &&
          draft.commandsText === '',
      ),
    ).toBe(true)
    expect(new Set(result.nextDrafts.map((draft) => draft.uid)).size).toBe(2)
    expect(result.nextDrafts[0]!.uid).not.toBe(initial[0]!.uid)
    expect(initial).toHaveLength(1)
    expect(initial[0]!.deviceIDs).toEqual([])
  })

  it('honors the default source for split drafts', () => {
    const result = appendSplitDraftsByDevices(
      [createEmptyBindingDraft('custom')],
      [makeDevice(1), makeDevice(2)],
      'group',
    )

    expect(result.nextDrafts.map((draft) => draft.sourceType)).toEqual(['group', 'group'])
    expect(result.nextDrafts.map((draft) => draft.commandGroupId)).toEqual([0, 0])
  })

  it('appends without skipping devices that already exist in other drafts (strategy B)', () => {
    const existing = makeDraft({
      deviceIDs: [1],
      sourceType: 'custom',
      commandsText: 'show version',
    })
    const result = appendSplitDraftsByDevices(
      [existing],
      [makeDevice(1), makeDevice(2)],
    )

    expect(result.firstAddedIndex).toBe(1)
    expect(result.addedCount).toBe(2)
    expect(result.nextDrafts).toHaveLength(3)
    expect(result.nextDrafts[0]).toBe(existing)
    expect(result.nextDrafts[0]!.deviceIDs).toEqual([1])
    expect(result.nextDrafts[1]!.deviceIDs).toEqual([1])
    expect(result.nextDrafts[2]!.deviceIDs).toEqual([2])
    expect(result.nextDrafts[1]!.sourceType).toBe('custom')
    expect(result.nextDrafts[1]!.commandsText).toBe('')
  })

  it('only replaces a single empty draft and appends when the list has more items', () => {
    const first = createEmptyBindingDraft('custom')
    const second = makeDraft({ deviceIDs: [3] })
    const drafts = [first, second]
    const result = appendSplitDraftsByDevices(drafts, [makeDevice(1)])

    expect(result.firstAddedIndex).toBe(2)
    expect(result.addedCount).toBe(1)
    expect(result.nextDrafts).toHaveLength(3)
    expect(result.nextDrafts[0]).toBe(first)
    expect(result.nextDrafts[1]).toBe(second)
    expect(result.nextDrafts[2]!.deviceIDs).toEqual([1])
  })
})

describe('findConflictingDevicesForBatchAdd', () => {
  it('reports selected devices that already exist in drafts in request order', () => {
    const drafts = [
      makeDraft({ deviceIDs: [1, 2] }),
      makeDraft({ deviceIDs: [2, 3] }),
      makeDraft({ deviceIDs: [1, 2, 4] }),
      makeDraft({ deviceIDs: [5] }),
    ]

    const conflicts = findConflictingDevicesForBatchAdd(drafts, [2, 2, 0, -1, 1.5, 4, 6])

    expect(conflicts).toEqual([
      { deviceId: 2, existingItemIndices: [0, 1, 2] },
      { deviceId: 4, existingItemIndices: [2] },
    ])
  })

  it('returns no conflicts for empty drafts, empty selection or devices not present', () => {
    const drafts = [makeDraft({ deviceIDs: [1] })]

    expect(findConflictingDevicesForBatchAdd(drafts, [])).toEqual([])
    expect(findConflictingDevicesForBatchAdd([], [1, 2])).toEqual([])
    expect(findConflictingDevicesForBatchAdd(drafts, [2, 3, 0, -4])).toEqual([])
  })
})

describe('findConflictingDevicesForItemUpdate', () => {
  it('reports only newly added devices that already exist in other items', () => {
    const drafts = [
      makeDraft({ deviceIDs: [1, 2] }),
      makeDraft({ deviceIDs: [3, 4] }),
      makeDraft({ deviceIDs: [1, 5] }),
    ]

    const conflicts = findConflictingDevicesForItemUpdate(drafts, 1, [3, 4, 5, 2, 2, 0])

    expect(conflicts).toEqual([
      { deviceId: 5, existingItemIndices: [2] },
      { deviceId: 2, existingItemIndices: [0] },
    ])
  })

  it('does not report devices already present in the target item even when shared', () => {
    const drafts = [
      makeDraft({ deviceIDs: [1, 2] }),
      makeDraft({ deviceIDs: [1, 9] }),
    ]

    expect(findConflictingDevicesForItemUpdate(drafts, 1, [1, 9])).toEqual([])
    expect(findConflictingDevicesForItemUpdate(drafts, 1, [9, 1, 1])).toEqual([])
  })

  it('collects every other item index in ascending order and excludes the target index', () => {
    const drafts = [
      makeDraft({ deviceIDs: [1] }),
      makeDraft({ deviceIDs: [2] }),
      makeDraft({ deviceIDs: [2] }),
      makeDraft({ deviceIDs: [2, 3] }),
    ]

    const conflicts = findConflictingDevicesForItemUpdate(drafts, 0, [2, 2, 3, 0])

    expect(conflicts).toEqual([
      { deviceId: 2, existingItemIndices: [1, 2, 3] },
      { deviceId: 3, existingItemIndices: [3] },
    ])
  })

  it('handles an out-of-range target index or an empty draft list safely', () => {
    const drafts = [makeDraft({ deviceIDs: [5] })]

    expect(findConflictingDevicesForItemUpdate(drafts, 9, [5])).toEqual([
      { deviceId: 5, existingItemIndices: [0] },
    ])
    expect(findConflictingDevicesForItemUpdate([], 0, [5])).toEqual([])
  })
})

describe('buildImportedBindingDrafts', () => {
  it('filters invalid device ids and empty command columns and trims commands', () => {
    const drafts = buildImportedBindingDrafts([
      { deviceId: 1, commands: ['  show version ', '', '   ', 'show clock'] },
      { deviceId: 0, commands: ['display version'] },
      { deviceId: -2, commands: ['display version'] },
      { deviceId: 2.5, commands: ['display version'] },
      { deviceId: 2, commands: ['', '   '] },
      { deviceId: 3, commands: [] },
      { deviceId: 4, commands: ['  display arp  '] },
    ])

    expect(drafts).toHaveLength(2)
    expect(drafts[0]).toMatchObject({
      deviceIDs: [1],
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: 'show version\nshow clock',
    })
    expect(drafts[1]).toMatchObject({
      deviceIDs: [4],
      sourceType: 'custom',
      commandGroupId: 0,
      commandsText: 'display arp',
    })
    expect(drafts.every((draft) => Boolean(draft.uid))).toBe(true)
    expect(new Set(drafts.map((draft) => draft.uid)).size).toBe(2)
  })

  it('returns an empty list when columns are empty or all invalid', () => {
    expect(buildImportedBindingDrafts([])).toEqual([])
    expect(
      buildImportedBindingDrafts([
        { deviceId: 0, commands: ['show version'] },
        { deviceId: 1, commands: [''] },
      ]),
    ).toEqual([])
  })
})

describe('mergeImportedDrafts', () => {
  it('returns existing drafts untouched with focus -1 when nothing was imported', () => {
    const existing = [makeDraft({ deviceIDs: [1], commandsText: 'show version' })]

    for (const mode of ['append', 'replace'] as const) {
      const result = mergeImportedDrafts(existing, [], mode)
      expect(result.nextDrafts).toBe(existing)
      expect(result.focusIndex).toBe(-1)
    }
  })

  it('replace mode copies imported drafts and focuses the first one', () => {
    const existing = [makeDraft({ deviceIDs: [1], commandsText: 'show version' })]
    const imported = [
      makeDraft({ deviceIDs: [2], commandsText: 'show clock' }),
      makeDraft({ deviceIDs: [3], commandsText: 'show arp' }),
    ]

    const result = mergeImportedDrafts(existing, imported, 'replace')

    expect(result.focusIndex).toBe(0)
    expect(result.nextDrafts).toEqual(imported)
    expect(result.nextDrafts).not.toBe(imported)
    expect(result.nextDrafts).not.toBe(existing)
  })

  it('append mode replaces a single blank draft and focuses index 0', () => {
    const existing = [createEmptyBindingDraft('custom')]
    const imported = [
      makeDraft({ deviceIDs: [2], commandsText: 'show clock' }),
      makeDraft({ deviceIDs: [3], commandsText: 'show arp' }),
    ]

    const result = mergeImportedDrafts(existing, imported, 'append')

    expect(result.focusIndex).toBe(0)
    expect(result.nextDrafts).toEqual(imported)
    expect(result.nextDrafts).not.toBe(imported)
    expect(result.nextDrafts).not.toBe(existing)
  })

  it('append mode appends to non-blank drafts and focuses the first imported index', () => {
    const first = makeDraft({ deviceIDs: [1], commandsText: 'show version' })
    const existing = [first]
    const imported = [
      makeDraft({ deviceIDs: [2], commandsText: 'show clock' }),
      makeDraft({ deviceIDs: [3], commandsText: 'show arp' }),
    ]

    const result = mergeImportedDrafts(existing, imported, 'append')

    expect(result.focusIndex).toBe(1)
    expect(result.nextDrafts).toHaveLength(3)
    expect(result.nextDrafts[0]).toBe(first)
    expect(result.nextDrafts.slice(1)).toEqual(imported)
  })

  it('append mode appends when multiple drafts contain a blank one', () => {
    const existing = [createEmptyBindingDraft('custom'), makeDraft({ deviceIDs: [1] })]
    const imported = [makeDraft({ deviceIDs: [2], commandsText: 'show clock' })]

    const result = mergeImportedDrafts(existing, imported, 'append')

    expect(result.focusIndex).toBe(2)
    expect(result.nextDrafts).toHaveLength(3)
    expect(result.nextDrafts[0]).toBe(existing[0])
    expect(result.nextDrafts[1]).toBe(existing[1])
    expect(result.nextDrafts[2]).toBe(imported[0])
  })
})
