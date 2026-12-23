import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Button, Toaster } from '@/shared/components/ui'
import CodeDiff from '@/shared/components/code-diff/CodeDiff.vue'
import { toast } from '@/shared/composables/useToast'

enableAutoUnmount(afterEach)

beforeEach(() => toast.clear())
afterEach(() => {
  toast.clear()
  vi.useRealTimers()
})

describe('Button', () => {
  it('renders its label and forwards clicks and accessible attributes', async () => {
    const wrapper = mount(Button, {
      props: { variant: 'outline', size: 'sm' },
      attrs: { 'aria-label': '保存配置' },
      slots: { default: '保存' },
    })

    expect(wrapper.get('button').text()).toBe('保存')
    expect(wrapper.get('button').attributes('aria-label')).toBe('保存配置')
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('click')).toHaveLength(1)
  })

  it.each(['disabled', 'loading'] as const)('prevents clicks while %s', async (state) => {
    const wrapper = mount(Button, {
      props: { [state]: true },
      slots: { default: '执行' },
    })

    expect(wrapper.get('button').element.disabled).toBe(true)
    expect(wrapper.text()).toContain('执行')
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('click')).toBeUndefined()
  })

  it('becomes interactive again when loading finishes', async () => {
    const wrapper = mount(Button, { props: { loading: true } })

    await wrapper.setProps({ loading: false })
    expect(wrapper.get('button').element.disabled).toBe(false)
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('click')).toHaveLength(1)
  })
})

describe('Toaster', () => {
  const mountToaster = () => mount(Toaster, {
    global: { stubs: { teleport: true } },
  })

  it.each(['success', 'error', 'warning', 'info'] as const)('renders %s notifications as text', (type) => {
    const message = `<strong>${type} 通知</strong>`
    toast[type](message, { duration: 0 })
    const wrapper = mountToaster()

    expect(wrapper.text()).toContain(message)
    expect(wrapper.find('strong').exists()).toBe(false)
  })

  it('updates when a toast is added and lets the user dismiss it', async () => {
    const wrapper = mountToaster()
    expect(wrapper.text()).not.toContain('保存成功')

    toast.success('保存成功', { duration: 0 })
    await nextTick()
    expect(wrapper.text()).toContain('保存成功')

    await wrapper.get('button').trigger('click')
    expect(wrapper.text()).not.toContain('保存成功')
    expect(toast.items.value).toHaveLength(0)
  })

  it('removes timed notifications without removing persistent ones', async () => {
    vi.useFakeTimers()
    toast.warning('即将消失', { duration: 100 })
    toast.info('持续显示', { duration: 0 })
    const wrapper = mountToaster()

    expect(wrapper.text()).toContain('即将消失')
    vi.advanceTimersByTime(100)
    await nextTick()

    expect(wrapper.text()).not.toContain('即将消失')
    expect(wrapper.text()).toContain('持续显示')
  })
})

describe('CodeDiff', () => {
  it('shows an accessible empty state', () => {
    const wrapper = mount(CodeDiff)

    expect(wrapper.get('[role="region"]').attributes('aria-label')).toBe('代码差异')
    expect(wrapper.text()).toContain('无差异内容')
    expect(wrapper.find('table').exists()).toBe(false)
  })

  it('renders unchanged, removed and added lines with their line numbers', () => {
    const wrapper = mount(CodeDiff, {
      props: { before: 'hostname router\nshutdown', after: 'hostname router\nno shutdown' },
    })
    const rows = wrapper.findAll('tbody tr')

    expect(rows.map((row) => row.attributes('data-type'))).toEqual(['equal', 'remove', 'add'])
    expect(rows.map((row) => row.findAll('td').map((cell) => cell.text()))).toEqual([
      ['1', '1', '', 'hostname router'],
      ['2', '', '-', 'shutdown'],
      ['', '2', '+', 'no shutdown'],
    ])
    expect(wrapper.get('[aria-label="新增"]').text()).toBe('+')
    expect(wrapper.get('[aria-label="删除"]').text()).toBe('-')
  })

  it('normalizes Windows line endings and reacts to changed input', async () => {
    const wrapper = mount(CodeDiff, {
      props: { before: 'first\r\nsecond', after: 'first\nsecond' },
    })

    expect(wrapper.findAll('tr[data-type="equal"]')).toHaveLength(2)
    expect(wrapper.find('tr[data-type="add"]').exists()).toBe(false)
    expect(wrapper.find('tr[data-type="remove"]').exists()).toBe(false)

    await wrapper.setProps({ after: 'first\nsecond\nthird' })
    expect(wrapper.get('tr[data-type="add"]').text()).toContain('third')
  })

  it('uses supplied diff lines and escapes their content', () => {
    const content = '<img src="invalid" onerror="alert(1)">'
    const wrapper = mount(CodeDiff, {
      props: {
        before: 'ignored before',
        after: 'ignored after',
        lines: [{ type: 'add', newLine: 7, content }],
      },
    })

    expect(wrapper.findAll('tbody tr')).toHaveLength(1)
    expect(wrapper.get('tbody tr').findAll('td').map((cell) => cell.text())).toEqual(['', '7', '+', content])
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('ignored')
  })
})
