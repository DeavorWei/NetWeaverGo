import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import TaskDetailModal from '../TaskDetailModal.vue'
import type { TaskGroupDetailViewModel } from '../../../services/api'

enableAutoUnmount(afterEach)

const dialogStub = {
  template: `
    <div v-if="open" data-testid="dialog" :data-size="size" :data-padded="String(padded)">
      <header>
        <h2>{{ title }}</h2>
        <slot name="title-extra" />
        <slot name="header-extra" />
      </header>
      <div data-testid="dialog-body"><slot /></div>
      <footer>
        <slot name="footer-left" />
        <slot name="footer" />
      </footer>
    </div>
  `,
  props: ['open', 'title', 'size', 'padded', 'bodyClass'],
}

function makeBaseDetail(overrides: Partial<TaskGroupDetailViewModel>): TaskGroupDetailViewModel {
  return {
    task: {
      id: 1,
      name: '模式B混合绑定任务',
      description: '分别绑定任务',
      mode: 'binding',
      tags: [],
      enableRawLog: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    itemCount: 2,
    canEdit: true,
    editDisabledReason: '',
    latestRunId: '',
    latestRunStatus: 'pending',
    activeRunCount: 0,
    items: [],
    missingDevices: [],
    missingCommandIds: [],
    ...overrides,
  } as unknown as TaskGroupDetailViewModel
}

function mountModal(detail: TaskGroupDetailViewModel) {
  return mount(TaskDetailModal, {
    props: {
      modelValue: true,
      loading: false,
      detail,
    },
    global: {
      stubs: {
        Dialog: dialogStub,
      },
    },
  })
}

function findBadge(wrapper: ReturnType<typeof mountModal>, label: string) {
  return wrapper.findAll('span').find((node) => node.text() === label)
}

describe('TaskDetailModal', () => {
  it('renders mode B mixed bindings with deduplicated summary, tab labels and command sources', async () => {
    const detail = makeBaseDetail({
      items: [
        {
          index: 0,
          mode: 'binding',
          deviceCount: 1,
          devices: [
            { id: 1, ip: '192.168.1.1', group: 'core', tags: [], missing: false },
          ],
          commandInfo: {
            id: 10,
            name: '巡检命令组',
            description: '日常巡检指令',
            commands: ['display version', 'display ip interface brief'],
            missing: false,
          },
          commands: [],
        },
        {
          index: 1,
          mode: 'binding',
          deviceCount: 2,
          devices: [
            { id: 1, ip: '192.168.1.1', group: 'core', tags: [], missing: false },
            { id: 2, ip: '192.168.1.2', group: 'access', tags: [], missing: false },
          ],
          commandInfo: undefined,
          commands: ['display cpu-usage', 'display memory'],
        },
      ],
    })

    const wrapper = mountModal(detail)

    expect(wrapper.text()).toContain('子任务 2')
    expect(wrapper.findAll('span').some((node) => node.text() === '子任务')).toBe(true)
    expect(wrapper.text()).toContain('去重设备 2 台')

    const tabLabels = wrapper.findAll('button').map((button) => button.text())
    expect(tabLabels).toContain('#1 · 192.168.1.1')
    expect(tabLabels).toContain('#2 · 2 台')

    // 选中 Item 1：引用命令组，显示命令组徽标、名称与命令列表
    const groupBadge = findBadge(wrapper, '命令组')
    expect(groupBadge).toBeDefined()
    expect(groupBadge!.classes()).toContain('bg-info-bg')
    expect(wrapper.text()).toContain('巡检命令组')
    expect(wrapper.text()).toContain('日常巡检指令')
    expect(wrapper.text()).toContain('display version')
    expect(wrapper.text()).toContain('display ip interface brief')
    expect(wrapper.text()).not.toContain('display cpu-usage')

    // 切换到 Item 2：直接命令，显示自定义命令徽标与命令列表
    const item2Button = wrapper.findAll('button').find((button) => button.text() === '#2 · 2 台')
    expect(item2Button).toBeDefined()
    await item2Button!.trigger('click')
    await nextTick()

    const customBadge = findBadge(wrapper, '自定义命令')
    expect(customBadge).toBeDefined()
    expect(customBadge!.classes()).toContain('bg-muted')
    expect(wrapper.text()).toContain('display cpu-usage')
    expect(wrapper.text()).toContain('display memory')
    expect(wrapper.text()).not.toContain('display version')
    expect(findBadge(wrapper, '命令组')).toBeUndefined()
  })

  it('renders missing command group badge and top missing alert', () => {
    const detail = makeBaseDetail({
      itemCount: 1,
      missingCommandIds: [],
      items: [
        {
          index: 0,
          mode: 'binding',
          deviceCount: 1,
          devices: [
            { id: 1, ip: '192.168.2.1', group: 'core', tags: [], missing: false },
          ],
          commandInfo: {
            id: 99,
            name: '已删除命令组',
            description: '',
            commands: [],
            missing: true,
          },
          commands: [],
        },
      ],
    })

    const wrapper = mountModal(detail)

    const missingBadge = findBadge(wrapper, '已失效')
    expect(missingBadge).toBeDefined()
    expect(missingBadge!.classes()).toContain('bg-warning-bg')
    expect(findBadge(wrapper, '命令组')).toBeDefined()

    const alerts = wrapper.findAll('[role="alert"]')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.text()).toContain('缺失命令组')
    expect(alerts[0]!.text()).toContain('99')
  })

  it('keeps the 任务项 label for mode A tasks in the summary and switch bar', () => {
    const detail = makeBaseDetail({
      task: {
        ...makeBaseDetail({}).task,
        mode: 'group',
      },
      itemCount: 2,
      items: [
        {
          index: 0,
          mode: 'group',
          deviceCount: 1,
          devices: [
            { id: 1, ip: '192.168.3.1', group: 'core', tags: [], missing: false },
          ],
          commandInfo: undefined,
          commands: ['display version'],
        },
        {
          index: 1,
          mode: 'group',
          deviceCount: 1,
          devices: [
            { id: 2, ip: '192.168.3.2', group: 'core', tags: [], missing: false },
          ],
          commandInfo: undefined,
          commands: ['display arp'],
        },
      ],
    })

    const wrapper = mountModal(detail)

    expect(wrapper.text()).toContain('任务项 2')
    expect(wrapper.findAll('span').some((node) => node.text() === '任务项')).toBe(true)
    expect(wrapper.text()).not.toContain('子任务')
  })
})
