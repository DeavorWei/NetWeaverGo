import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import DeviceBatchConnectionModal from '../DeviceBatchConnectionModal.vue'
import type { DeviceAssetListItem } from '@/bindings/github.com/NetWeaverGo/core/internal/models/models'

enableAutoUnmount(afterEach)

function makeDevice(id: number, ip: string, group = ''): DeviceAssetListItem {
  return {
    id,
    ip,
    port: 22,
    username: 'admin',
    password: '',
    protocol: 'SSH',
    connectMode: 'direct',
    jumpHostID: null,
    charset: '',
    group,
    displayName: '',
    vendor: '',
    role: '',
    site: '',
    description: '',
    tags: [],
    model: '',
    modelSeries: '',
    version: '',
    patchVersion: '',
    esn: '',
    formFactor: '',
    lastSeen: '0001-01-01T00:00:00.000Z',
    createdAt: '0001-01-01T00:00:00.000Z',
    updatedAt: '0001-01-01T00:00:00.000Z',
  }
}

const dialogStub = {
  template: `
    <div v-if="open" data-testid="dialog">
      <h2>{{ title }}</h2>
      <slot />
      <slot name="footer" />
    </div>
  `,
  props: ['open', 'title', 'description', 'size'],
}

describe('DeviceBatchConnectionModal', () => {
  const mountModal = (propsOverride: Record<string, unknown> = {}) =>
    mount(DeviceBatchConnectionModal, {
      props: {
        show: true,
        selectedCount: 2,
        selectedIds: new Set([1, 2]),
        validProtocols: ['SSH', 'SNMP', 'TELNET'],
        protocolDefaultPorts: { SSH: 22, SNMP: 161, TELNET: 23 },
        jumpHostCandidates: [
          makeDevice(1, '10.0.0.1', 'core'),
          makeDevice(2, '10.0.0.2', 'core'),
          makeDevice(3, '10.0.0.254', 'bastion'),
        ],
        ...propsOverride,
      },
      global: {
        stubs: {
          Dialog: dialogStub,
        },
      },
    })

  it('blocks submit when no connection attribute is checked', async () => {
    const wrapper = mountModal()

    const submitBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('确认修改'))
    expect(submitBtn).toBeDefined()
    await submitBtn!.trigger('click')
    await nextTick()

    expect(wrapper.emitted('save')).toBeUndefined()
    expect(wrapper.text()).toContain('请至少勾选一项需要修改的连接属性')
  })

  it('emits only checked attributes and supports clearing username/password', async () => {
    const wrapper = mountModal()

    const checkboxes = wrapper.findAll('button[role="checkbox"]')
    // Order: protocol(0), port(1), username(2), password(3), connectMode(4), charset(5)
    expect(checkboxes).toHaveLength(6)

    // Enable port (1) and username (2)
    await checkboxes[1]!.trigger('click')
    await checkboxes[2]!.trigger('click')
    await nextTick()

    const portInput = wrapper.get('input[aria-label="连接端口"]')
    await portInput.setValue('2222')
    const usernameInput = wrapper.get('input[aria-label="用户名"]')
    await usernameInput.setValue('netops')

    const submitBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('确认修改'))
    await submitBtn!.trigger('click')
    await nextTick()

    const emitted = wrapper.emitted('save')
    expect(emitted).toHaveLength(1)
    expect(emitted![0]![0]).toEqual({
      port: 2222,
      username: 'netops',
    })
    expect(emitted![0]![1]).toEqual(['端口', '用户名'])
  })

  it('rejects out-of-range port values', async () => {
    const wrapper = mountModal()
    const checkboxes = wrapper.findAll('button[role="checkbox"]')
    await checkboxes[1]!.trigger('click')
    await nextTick()

    const portInput = wrapper.get('input[aria-label="连接端口"]')
    await portInput.setValue('70000')

    const submitBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('确认修改'))
    await submitBtn!.trigger('click')
    await nextTick()

    expect(wrapper.emitted('save')).toBeUndefined()
    expect(wrapper.text()).toContain('端口号必须在 1-65535 之间')
  })

  it('clears jumpHostID when connectMode is switched to direct', async () => {
    const wrapper = mountModal()
    const checkboxes = wrapper.findAll('button[role="checkbox"]')
    // Enable connectMode (4) — default value is 'direct'
    await checkboxes[4]!.trigger('click')
    await nextTick()

    const submitBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('确认修改'))
    await submitBtn!.trigger('click')
    await nextTick()

    const emitted = wrapper.emitted('save')
    expect(emitted).toHaveLength(1)
    expect(emitted![0]![0]).toEqual({
      connectMode: 'direct',
      jumpHostID: null,
    })
    expect(emitted![0]![1]).toEqual(['连接模式'])
  })
})
