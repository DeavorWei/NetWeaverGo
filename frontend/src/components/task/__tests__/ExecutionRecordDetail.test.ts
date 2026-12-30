import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ExecutionRecordDetail from '../ExecutionRecordDetail.vue'
import { ExecutionHistoryAPI } from '../../../services/api'

enableAutoUnmount(afterEach)

vi.mock('@/utils/logger', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
  createModuleLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('../../../services/api', () => ({
  ExecutionHistoryAPI: {
    getDeviceDetails: vi.fn(),
    getReportPath: vi.fn(),
    openRunOutputFolder: vi.fn(),
    openFileWithDefaultApp: vi.fn(),
    openFileLocation: vi.fn(),
  },
}))

const dialogStub = {
  template: `
    <div v-if="open" data-testid="dialog" :data-class="$attrs.class" :data-body-class="bodyClass">
      <h2>{{ title }}</h2>
      <slot />
      <slot name="footer" />
    </div>
  `,
  props: ['open', 'title', 'size', 'bodyClass'],
}

describe('ExecutionRecordDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(ExecutionHistoryAPI.getDeviceDetails).mockResolvedValue({
      runId: 'run-1',
      runStatus: 'partial',
      devices: [
        {
          unitId: 'u-1',
          deviceIp: '192.168.58.200',
          status: 'partial',
          progress: 100,
          totalSteps: 6,
          doneSteps: 6,
          errorMessage: 'disp mac: 命令不完整',
          startedAt: '2026-12-25 16:53:20',
          finishedAt: '2026-12-25 16:53:31',
          durationMs: 11000,
          detailLogPath: '/logs/192.168.58.200_detail.log',
          rawLogPath: '',
          summaryLogPath: '/logs/192.168.58.200_summary.log',
          journalLogPath: '',
          detailLogExists: true,
          rawLogExists: false,
          summaryLogExists: true,
          journalLogExists: false,
        },
        {
          unitId: 'u-2',
          deviceIp: '192.168.58.201',
          status: 'completed',
          progress: 100,
          totalSteps: 6,
          doneSteps: 6,
          errorMessage: '',
          startedAt: '2026-12-25 16:53:20',
          finishedAt: '2026-12-25 16:53:29',
          durationMs: 9000,
          detailLogPath: '/logs/192.168.58.201_detail.log',
          rawLogPath: '',
          summaryLogPath: '',
          journalLogPath: '',
          detailLogExists: true,
          rawLogExists: false,
          summaryLogExists: false,
          journalLogExists: false,
        },
      ],
    })
    vi.mocked(ExecutionHistoryAPI.getReportPath).mockResolvedValue({
      reportPath: '/logs/report.csv',
      exists: true,
    })
    vi.mocked(ExecutionHistoryAPI.openRunOutputFolder).mockResolvedValue({
      success: true,
      message: '已打开回显文件夹',
    })
  })

  it('uses a single scrollable device container without nested overflow and supports status filtering & opening output folder', async () => {
    const wrapper = mount(ExecutionRecordDetail, {
      props: {
        modelValue: true,
        record: {
          id: 'run-1',
          runnerSource: 'taskexec',
          taskGroupId: '1',
          taskGroupName: '巡检',
          taskName: '巡检',
          mode: 'normal',
          runKind: 'normal',
          status: 'partial',
          totalDevices: 2,
          finishedCount: 2,
          successCount: 1,
          errorCount: 1,
          startedAt: '2026-12-25 16:53:20',
          finishedAt: '2026-12-25 16:53:31',
          durationMs: 11000,
        },
      },
      global: {
        stubs: {
          Dialog: dialogStub,
        },
      },
    })

    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await nextTick()

    // 外层 Dialog 禁止自身滚动，内部仅设备列表单容器滚动
    const dialog = wrapper.get('[data-testid="dialog"]')
    expect(dialog.attributes('data-class')).toContain('overflow-hidden')
    expect(dialog.attributes('data-body-class')).toContain('overflow-hidden')
    expect(wrapper.findAll('.overflow-y-auto')).toHaveLength(1)

    // 默认自动选中首台设备并在底部固定条展示其日志操作
    expect(wrapper.text()).toContain('192.168.58.200')
    expect(wrapper.text()).toContain('192.168.58.201')
    expect(wrapper.text()).toContain('日志文件')

    // 点击“异常 (1)”仅保留异常设备
    const issueBtn = wrapper.findAll('button').find((b) => b.text().includes('异常 (1)'))
    expect(issueBtn).toBeDefined()
    await issueBtn!.trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('共 1 台设备')

    // 点击“打开回显文件夹”调用后端接口
    const folderBtn = wrapper.findAll('button').find((b) => b.text().includes('打开回显文件夹'))
    expect(folderBtn).toBeDefined()
    await folderBtn!.trigger('click')
    expect(ExecutionHistoryAPI.openRunOutputFolder).toHaveBeenCalledWith({ runId: 'run-1' })
  })
})
