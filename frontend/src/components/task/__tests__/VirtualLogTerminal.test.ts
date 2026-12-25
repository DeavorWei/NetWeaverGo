import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import VirtualLogTerminal from '../VirtualLogTerminal.vue'

enableAutoUnmount(afterEach)

function mockScrollMetrics(
  el: HTMLElement,
  metrics: { scrollHeight: number; clientHeight: number; scrollTop?: number },
) {
  let currentScrollTop = metrics.scrollTop ?? 0
  let currentScrollHeight = metrics.scrollHeight
  const currentClientHeight = metrics.clientHeight

  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () => currentScrollHeight,
  })
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    get: () => currentClientHeight,
  })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => currentScrollTop,
    set: (val: number) => {
      const maxTop = Math.max(0, currentScrollHeight - currentClientHeight)
      currentScrollTop = Math.min(Math.max(0, val), maxTop)
    },
  })

  return {
    setScrollHeight(nextHeight: number) {
      currentScrollHeight = nextHeight
    },
    setScrollTopRaw(nextTop: number) {
      currentScrollTop = nextTop
    },
  }
}

async function flushScrollPass() {
  await nextTick()
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, 25))
  await nextTick()
}

describe('VirtualLogTerminal auto-scroll behavior', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('auto-scrolls to bottom on mount and follows new logs including truncated sliding windows', async () => {
    const initialLogs = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
    const wrapper = mount(VirtualLogTerminal, {
      props: {
        logs: initialLogs,
        totalCount: 20,
        truncated: false,
        deviceIp: '10.0.0.1',
      },
    })

    const container = wrapper.get('div.overflow-y-auto').element as HTMLElement
    const metrics = mockScrollMetrics(container, {
      scrollHeight: 600,
      clientHeight: 208,
      scrollTop: 0,
    })

    // 触发挂载后的滚底
    await flushScrollPass()
    expect(container.scrollTop).toBe(600 - 208)

    // 新增日志时自动滚到底部
    metrics.setScrollHeight(720)
    await wrapper.setProps({
      logs: [...initialLogs, 'line 21', 'line 22'],
      totalCount: 22,
    })
    await flushScrollPass()
    expect(container.scrollTop).toBe(720 - 208)

    // 达到截断窗口上限（logs.length 不变，仅 totalCount 与尾部内容更新）时仍继续滚底
    metrics.setScrollHeight(760)
    const shifted = [...initialLogs.slice(1), 'line 21', 'line 22', 'line 23']
    await wrapper.setProps({
      logs: shifted.slice(-22),
      totalCount: 23,
      truncated: true,
    })
    await flushScrollPass()
    expect(container.scrollTop).toBe(760 - 208)
  })

  it('pauses auto-scroll when user scrolls up and auto-snaps back when scrolling to bottom', async () => {
    const initialLogs = Array.from({ length: 30 }, (_, i) => `log ${i + 1}`)
    const wrapper = mount(VirtualLogTerminal, {
      props: {
        logs: initialLogs,
        totalCount: 30,
        truncated: false,
        deviceIp: '10.0.0.2',
      },
    })

    const container = wrapper.get('div.overflow-y-auto').element as HTMLElement
    const metrics = mockScrollMetrics(container, {
      scrollHeight: 800,
      clientHeight: 208,
      scrollTop: 0,
    })

    await flushScrollPass()
    expect(container.scrollTop).toBe(800 - 208)

    // 用户向上滚动查看历史日志
    metrics.setScrollTopRaw(120)
    await wrapper.get('div.overflow-y-auto').trigger('scroll')
    await nextTick()

    // 此时应显示“回到底部”按钮
    expect(wrapper.text()).toContain('回到底部')

    // 期间有新日志到达，不应强制滚动到底部
    metrics.setScrollHeight(960)
    await wrapper.setProps({
      logs: [...initialLogs, 'log 31', 'log 32'],
      totalCount: 32,
    })
    await flushScrollPass()
    expect(container.scrollTop).toBe(120)

    // 用户手动滚回底部（距离底部 <= 16px）-> 自动吸附恢复自动滚动
    metrics.setScrollTopRaw(960 - 208 - 8)
    await wrapper.get('div.overflow-y-auto').trigger('scroll')
    await nextTick()

    expect(wrapper.text()).not.toContain('回到底部')

    // 之后再有新日志到达，应重新自动滚动到底部
    metrics.setScrollHeight(1040)
    await wrapper.setProps({
      logs: [...initialLogs, 'log 31', 'log 32', 'log 33'],
      totalCount: 33,
    })
    await flushScrollPass()
    expect(container.scrollTop).toBe(1040 - 208)
  })

  it('clicking the back-to-bottom button immediately snaps to bottom and re-enables auto-scroll', async () => {
    const initialLogs = Array.from({ length: 25 }, (_, i) => `entry ${i + 1}`)
    const wrapper = mount(VirtualLogTerminal, {
      props: {
        logs: initialLogs,
        totalCount: 25,
        truncated: false,
        deviceIp: '10.0.0.3',
      },
    })

    const container = wrapper.get('div.overflow-y-auto').element as HTMLElement
    const metrics = mockScrollMetrics(container, {
      scrollHeight: 700,
      clientHeight: 208,
      scrollTop: 0,
    })

    await flushScrollPass()

    // 用户上滑
    metrics.setScrollTopRaw(50)
    await wrapper.get('div.overflow-y-auto').trigger('scroll')
    await nextTick()

    const backBtn = wrapper.find('button')
    expect(backBtn.exists()).toBe(true)
    await backBtn.trigger('click')
    await flushScrollPass()

    expect(container.scrollTop).toBe(700 - 208)
    expect(wrapper.find('button').exists()).toBe(false)
  })
})
