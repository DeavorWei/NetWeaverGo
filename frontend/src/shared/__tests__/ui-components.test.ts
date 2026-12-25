import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Button, Checkbox, Dialog, Drawer, Input, Toaster } from '@/shared/components/ui'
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

describe('Input', () => {
  it('emits clear and empties value when clear button is clicked', async () => {
    const wrapper = mount(Input, {
      props: { modelValue: 'hello', clearable: true },
    })

    await wrapper.get('button[aria-label="清空输入"]').trigger('click')
    expect(wrapper.emitted('clear')).toHaveLength(1)
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([''])
  })

  it('toggles password visibility when showPassword is enabled', async () => {
    const wrapper = mount(Input, {
      props: { type: 'password', showPassword: true, modelValue: 'secret' },
    })

    expect(wrapper.get('input').attributes('type')).toBe('password')
    await wrapper.get('button[aria-label="显示密码"]').trigger('click')
    expect(wrapper.get('input').attributes('type')).toBe('text')
    await wrapper.get('button[aria-label="隐藏密码"]').trigger('click')
    expect(wrapper.get('input').attributes('type')).toBe('password')
  })

  it('renders prefix slot content and adds left padding', () => {
    const wrapper = mount(Input, {
      slots: { prefix: '<span data-test="prefix-icon">Q</span>' },
    })

    expect(wrapper.get('[data-test="prefix-icon"]').text()).toBe('Q')
    expect(wrapper.get('input').classes()).toContain('pl-8')
  })
})

describe('Checkbox', () => {
  it('renders label prop when provided', () => {
    const wrapper = mount(Checkbox, {
      props: { label: '记住我' },
    })

    expect(wrapper.get('label').text()).toBe('记住我')
  })

  it('renders default slot content inside label', () => {
    const wrapper = mount(Checkbox, {
      props: { label: '忽略我' },
      slots: { default: '<span data-test="slot-label">自定义标签</span>' },
    })

    expect(wrapper.get('label [data-test="slot-label"]').text()).toBe('自定义标签')
    expect(wrapper.get('label').text()).not.toContain('忽略我')
  })
})

describe('Dialog', () => {
  it('renders fixed header/footer slots, title-extra, header-extra, footer-left, and supports padded=false', () => {
    const wrapper = mount(Dialog, {
      props: {
        open: true,
        title: '编辑任务',
        size: '2xl',
        padded: false,
      },
      slots: {
        'title-extra': '<span data-test="title-badge">模式A</span>',
        'header-extra': '<div data-test="header-tabs">Tab栏</div>',
        default: '<div data-test="body-content">主体</div>',
        'footer-left': '<span data-test="footer-hint">提示信息</span>',
        footer: '<button data-test="save-btn">保存</button>',
      },
      global: { stubs: { DialogPortal: { template: '<div><slot /></div>' } } },
    })

    const content = wrapper.get('[role="dialog"]')
    expect(content.classes()).toContain('max-w-5xl')
    expect(content.classes()).toContain('overflow-hidden')
    expect(wrapper.get('[data-test="title-badge"]').text()).toBe('模式A')
    expect(wrapper.get('[data-test="header-tabs"]').text()).toBe('Tab栏')
    expect(wrapper.get('[data-test="footer-hint"]').text()).toBe('提示信息')
    expect(wrapper.get('[data-test="save-btn"]').text()).toBe('保存')

    const body = wrapper.get('[data-test="body-content"]').element.parentElement!
    expect(body.className).not.toContain('px-5')
    expect(body.className).toContain('overflow-y-auto')
  })
})

describe('Drawer', () => {
  it('renders right-aligned drawer with fixed header, body, and footer slots', () => {
    const wrapper = mount(Drawer, {
      props: {
        open: true,
        title: '执行历史',
        size: 'md',
      },
      slots: {
        'title-extra': '<span data-test="drawer-badge">巡检</span>',
        default: '<div data-test="drawer-body">列表</div>',
        'footer-left': '<span>共 2 条</span>',
        footer: '<button>下一页</button>',
      },
      global: { stubs: { DialogPortal: { template: '<div><slot /></div>' } } },
    })

    const content = wrapper.get('[role="dialog"]')
    expect(content.classes()).toContain('right-0')
    expect(content.classes()).toContain('max-w-[500px]')
    expect(wrapper.get('[data-test="drawer-badge"]').text()).toBe('巡检')
    expect(wrapper.get('[data-test="drawer-body"]').text()).toBe('列表')
    expect(wrapper.text()).toContain('共 2 条')
    expect(wrapper.text()).toContain('下一页')
  })
})
