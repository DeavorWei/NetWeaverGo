import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockLog = vi.fn<(...args: unknown[]) => Promise<void>>()
const mockLogBatch = vi.fn<(...args: unknown[]) => Promise<void>>()
const mockFlush = vi.fn<() => Promise<void>>()

vi.mock('@/bindings/github.com/NetWeaverGo/core/internal/ui/frontendlogservice', () => ({
  Log: (...args: unknown[]) => mockLog(...args),
  LogBatch: (...args: unknown[]) => mockLogBatch(...args),
  Flush: () => mockFlush(),
}))

import { FrontendLogger, serializeError } from '../logger'

describe('FrontendLogger', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLog.mockResolvedValue(undefined)
    mockLogBatch.mockResolvedValue(undefined)
    mockFlush.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('visibilitychange hidden flushes without preventing subsequent beforeunload flush', async () => {
    const logger = new FrontendLogger({
      enableBackendLog: true,
      enableConsole: false,
      batchSize: 50,
      batchInterval: 60_000,
      captureGlobalErrors: true,
    })

    logger.setupGlobalErrorCapture()

    // Emit first info log, then hide tab
    logger.info('before hide', 'Test')
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))

    await vi.waitFor(() => {
      expect(mockLogBatch).toHaveBeenCalledTimes(1)
    })

    // Emit second info log, then beforeunload
    logger.info('before unload', 'Test')
    window.dispatchEvent(new Event('beforeunload'))

    await vi.waitFor(() => {
      expect(mockLogBatch).toHaveBeenCalledTimes(2)
    })
  })

  it('flush() waits for in-flight LogBatch before calling backend Flush()', async () => {
    const order: string[] = []
    let resolveBatch!: () => void
    const batchDeferred = new Promise<void>((resolve) => {
      resolveBatch = () => {
        order.push('batch-done')
        resolve()
      }
    })
    mockLogBatch.mockImplementationOnce(() => {
      order.push('batch-start')
      return batchDeferred
    })
    mockFlush.mockImplementationOnce(async () => {
      order.push('flush-called')
    })

    const logger = new FrontendLogger({
      enableBackendLog: true,
      enableConsole: false,
      batchSize: 50,
      batchInterval: 60_000,
    })

    logger.info('queued entry', 'Test')
    const flushPromise = logger.flush()

    // Wait until dynamic import resolves and LogBatch starts
    await vi.waitFor(() => {
      expect(order).toEqual(['batch-start'])
    })

    resolveBatch()
    await flushPromise

    expect(order).toEqual(['batch-start', 'batch-done', 'flush-called'])
  })

  it('serializeError handles non-Error objects, redacts secrets, and traverses Error.cause', () => {
    const rootCause = new Error('tcp refused')
    const midCause = new Error('connect failed') as Error & { cause?: unknown }
    midCause.cause = rootCause
    const topErr = new Error('login failed') as Error & {
      code?: string
      traceId?: string
      cause?: unknown
    }
    topErr.cause = midCause
    topErr.code = 'E_AUTH'
    topErr.traceId = 'trace-123'

    const serializedErr = serializeError(topErr)
    expect(serializedErr.detail).toContain('login failed')
    expect(serializedErr.detail).toContain('code=E_AUTH')
    expect(serializedErr.detail).toContain('traceId=trace-123')
    expect(serializedErr.detail).toContain('cause[1]=connect failed')
    expect(serializedErr.detail).toContain('cause[2]=tcp refused')
    expect(serializedErr.stack).toBeTruthy()

    const redacted = serializeError({
      host: '10.0.0.1',
      password: 'secret-password',
      community: 'private-comm',
      authPassword: 'ap',
      privPassword: 'pp',
      token: 'tok-xyz',
      nested: { apiKey: 'ak-1', ok: true },
    })
    expect(redacted.detail).toContain('10.0.0.1')
    expect(redacted.detail).not.toContain('secret-password')
    expect(redacted.detail).not.toContain('private-comm')
    expect(redacted.detail).not.toContain('tok-xyz')
    expect(redacted.detail).not.toContain('ak-1')
    expect(redacted.detail).toContain('****')

    // Circular object should not throw
    const circular: Record<string, unknown> = { name: 'loop' }
    circular.self = circular
    const circSerialized = serializeError(circular)
    expect(circSerialized.detail).toContain('[Circular]')
  })

  it('minLevel filters debug before buffering and console output', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const logger = new FrontendLogger({
      enableBackendLog: true,
      enableConsole: true,
      minLevel: 'info',
      batchSize: 50,
      batchInterval: 60_000,
    })

    logger.debug('should be dropped', 'Test')
    logger.info('should be kept', 'Test')

    expect(debugSpy).not.toHaveBeenCalled()
    await logger.flush()
    expect(mockLogBatch).toHaveBeenCalledTimes(1)
    const sent = mockLogBatch.mock.calls[0]?.[0] as Array<{ level: string; message: string }>
    expect(sent).toHaveLength(1)
    expect(sent[0]?.message).toBe('should be kept')
  })

  it('maxBufferSize caps buffer and drops oldest low-severity entries first', async () => {
    const logger = new FrontendLogger({
      enableBackendLog: true,
      enableConsole: false,
      minLevel: 'debug',
      batchSize: 100,
      maxBufferSize: 3,
      batchInterval: 60_000,
    })

    logger.debug('d1', 'Test')
    logger.warn('w1', 'Test')
    logger.info('i1', 'Test')
    logger.warn('w2', 'Test')

    await logger.flush()
    expect(mockLogBatch).toHaveBeenCalledTimes(1)
    const sent = mockLogBatch.mock.calls[0]?.[0] as Array<{ level: string; message: string }>
    expect(sent).toHaveLength(3)
    expect(sent.map((e) => e.message)).toEqual(['w1', 'i1', 'w2'])
  })

  it('setupGlobalErrorCapture is idempotent', () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const logger = new FrontendLogger({
      enableBackendLog: false,
      enableConsole: false,
      captureGlobalErrors: true,
    })

    logger.setupGlobalErrorCapture()
    const countAfterFirst = addSpy.mock.calls.length
    logger.setupGlobalErrorCapture()
    expect(addSpy.mock.calls.length).toBe(countAfterFirst)
  })
})
