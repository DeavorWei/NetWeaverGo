import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseErrorMessage, safeCall } from '../errorHandler'

const { logError } = vi.hoisted(() => ({ logError: vi.fn() }))
vi.mock('../logger', () => ({ getLogger: () => ({ error: logError }) }))

beforeEach(() => vi.clearAllMocks())

describe('parseErrorMessage', () => {
  it.each([
    [new Error('failed'), 'failed'],
    ['plain message', 'plain message'],
    ['{"message":"nested"}', 'nested'],
    ['{"error":"unchanged"}', '{"error":"unchanged"}'],
    [{ message: 'object message' }, 'object message'],
    [{ error: 'object error' }, 'object error'],
    [{ message: 42 }, '42'],
    [null, '未知错误'],
    [undefined, '未知错误'],
    [42, '未知错误'],
    [false, '未知错误'],
    [{}, '未知错误'],
    ['', '未知错误'],
  ])('parses %s', (input, expected) => {
    expect(parseErrorMessage(input)).toBe(expected)
  })
})

describe('safeCall', () => {
  it('returns data and invokes the success callback', async () => {
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const data = { count: 3 }
    await expect(safeCall(async () => data, { onSuccess, onError })).resolves.toEqual({ success: true, data })
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith(data)
    expect(onError).not.toHaveBeenCalled()
    expect(logError).not.toHaveBeenCalled()
  })

  it('logs failures and invokes the error callback with a custom message', async () => {
    const error = new Error('failed')
    const onError = vi.fn()
    const onSuccess = vi.fn()
    await expect(safeCall(async () => { throw error }, {
      customMessage: '加载失败', onError, onSuccess,
    })).resolves.toEqual({ success: false, error: '加载失败: failed' })
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, '加载失败: failed')
    expect(logError).toHaveBeenCalledExactlyOnceWith('加载失败: failed', 'API', error)
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('normalizes non-Error failures without requiring callbacks', async () => {
    await expect(safeCall(async () => { throw 'string failure' })).resolves.toEqual({
      success: false, error: 'string failure',
    })
    expect(logError).toHaveBeenCalledWith('string failure', 'API', expect.any(Error))
  })
})
