/**
 * 前端日志工具类
 * @description 提供统一的日志记录接口，自动发送到后端持久化
 */

import { FrontendLogEntry as BindingFrontendLogEntry } from '@/bindings/github.com/NetWeaverGo/core/internal/logger/models'

/** 日志级别 */
export type LogLevel = 'error' | 'warn' | 'info' | 'debug'

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

const SENSITIVE_KEY_RE =
  /(password|passwd|pwd|community|passphrase|authpass|privpass|secret|token|credential|apikey|privatekey)/i

const MAX_CAUSE_DEPTH = 3

/**
 * 递归脱敏敏感键名（避免在日志中泄露凭据/密码/社区名）
 */
function redactValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (depth > 6) return '[MaxDepth]'
  if (value === null || value === undefined) return value
  if (typeof value !== 'object') return value

  if (seen.has(value)) return '[Circular]'
  seen.add(value)

  if (value instanceof Error) {
    return serializeErrorObject(value, seen, depth)
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen, depth + 1))
  }

  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '****'
    } else {
      out[k] = redactValue(v, seen, depth + 1)
    }
  }
  return out
}

function serializeErrorObject(
  err: Error,
  seen: WeakSet<object>,
  depth: number,
): Record<string, unknown> {
  const rec: Record<string, unknown> = {
    name: err.name,
    message: err.message,
  }
  const anyErr = err as Error & { code?: unknown; traceId?: unknown; cause?: unknown }
  if (anyErr.code !== undefined) rec.code = anyErr.code
  if (anyErr.traceId !== undefined) rec.traceId = anyErr.traceId
  if (anyErr.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
    rec.cause =
      anyErr.cause instanceof Error
        ? serializeErrorObject(anyErr.cause, seen, depth + 1)
        : redactValue(anyErr.cause, seen, depth + 1)
  }
  return rec
}

export interface SerializedError {
  detail: string
  stack?: string
}

/**
 * 安全序列化任意错误对象，支持 Error.cause 链、循环引用与敏感键脱敏
 */
export function serializeError(err: unknown): SerializedError {
  if (err === undefined || err === null) {
    return { detail: '' }
  }
  if (typeof err === 'string') {
    return { detail: err }
  }
  if (err instanceof Error) {
    const parts: string[] = []
    const anyErr = err as Error & { code?: unknown; traceId?: unknown; cause?: unknown }
    const header = err.name && err.name !== 'Error' ? `${err.name}: ${err.message}` : err.message
    if (header) parts.push(header)
    if (anyErr.code !== undefined && String(anyErr.code)) {
      parts.push(`code=${String(anyErr.code)}`)
    }
    if (anyErr.traceId !== undefined && String(anyErr.traceId)) {
      parts.push(`traceId=${String(anyErr.traceId)}`)
    }

    let cause = anyErr.cause
    let depth = 0
    while (cause !== undefined && cause !== null && depth < MAX_CAUSE_DEPTH) {
      depth++
      if (cause instanceof Error) {
        const causeHeader = cause.name && cause.name !== 'Error' ? `${cause.name}: ${cause.message}` : cause.message
        parts.push(`cause[${depth}]=${causeHeader}`)
        cause = (cause as Error & { cause?: unknown }).cause
      } else {
        const serializedCause = serializeError(cause)
        parts.push(`cause[${depth}]=${serializedCause.detail}`)
        break
      }
    }

    return {
      detail: parts.join(' | '),
      stack: err.stack,
    }
  }

  if (typeof err === 'object') {
    try {
      const redacted = redactValue(err)
      return { detail: JSON.stringify(redacted) }
    } catch {
      return { detail: String(err) }
    }
  }

  return { detail: String(err) }
}

/** 将未知级别字符串规范化为受支持的 LogLevel */
export function normalizeLogLevel(level: string | undefined, fallback: LogLevel = 'info'): LogLevel {
  if (!level) return fallback
  const lower = level.trim().toLowerCase()
  if (lower === 'error' || lower === 'warn' || lower === 'info' || lower === 'debug') {
    return lower
  }
  if (lower === 'verbose' || lower === 'trace') return 'debug'
  if (lower === 'warning') return 'warn'
  if (lower === 'fatal') return 'error'
  return fallback
}

/** 前端日志条目 (与后端 FrontendLogEntry 结构匹配) */
export interface FrontendLogEntry {
  /** 日志级别: error, warn, info, debug */
  level: LogLevel
  /** 日志消息 */
  message: string
  /** ISO 8601 时间戳 */
  timestamp: string
  /** 来源模块 */
  module: string
  /** 堆栈信息 (错误时提供) */
  stack?: string
  /** 当前页面 URL */
  url?: string
  /** 用户代理 */
  userAgent?: string
}

/**
 * 将前端日志条目转换为绑定类型
 */
function toBindingEntry(entry: FrontendLogEntry): BindingFrontendLogEntry {
  const bindingEntry = new BindingFrontendLogEntry()
  bindingEntry.level = entry.level
  bindingEntry.message = entry.message
  bindingEntry.timestamp = entry.timestamp
  bindingEntry.module = entry.module
  if (entry.stack !== undefined) {
    bindingEntry.stack = entry.stack
  }
  if (entry.url !== undefined) {
    bindingEntry.url = entry.url
  }
  if (entry.userAgent !== undefined) {
    bindingEntry.userAgent = entry.userAgent
  }
  return bindingEntry
}

/** Logger 配置 */
export interface LoggerConfig {
  /** 是否启用后端日志 (默认 true) */
  enableBackendLog: boolean
  /** 是否启用控制台输出 (默认 true) */
  enableConsole: boolean
  /** 最低日志级别 (默认 'info') */
  minLevel: LogLevel
  /** 批量发送缓冲区大小 (默认 50) */
  batchSize: number
  /** 批量缓冲区最大容量 (默认 500) */
  maxBufferSize: number
  /** 批量发送间隔 (毫秒, 默认 2000) */
  batchInterval: number
  /** 是否捕获全局错误 (默认 true) */
  captureGlobalErrors: boolean
}

/** 默认配置 */
const defaultConfig: LoggerConfig = {
  enableBackendLog: true,
  enableConsole: true,
  minLevel: 'info',
  batchSize: 50,
  maxBufferSize: 500,
  batchInterval: 2000,
  captureGlobalErrors: true,
}

type FrontendLogServiceModule = typeof import('@/bindings/github.com/NetWeaverGo/core/internal/ui/frontendlogservice')

/**
 * 前端日志记录器类
 * @description 提供日志缓冲、批量发送、全局错误捕获等功能
 */
export class FrontendLogger {
  private config: LoggerConfig
  private buffer: FrontendLogEntry[] = []
  private batchTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight = new Set<Promise<void>>()
  private servicePromise: Promise<FrontendLogServiceModule> | null = null
  private isShuttingDown = false
  private globalCaptureInstalled = false
  private droppedCount = 0
  private lastDropReportAt = 0

  constructor(config: Partial<LoggerConfig> = {}) {
    this.config = { ...defaultConfig, ...config }
  }

  /**
   * 配置 Logger
   */
  configure(newConfig: Partial<LoggerConfig>): void {
    this.config = { ...this.config, ...newConfig }
  }

  /**
   * 获取当前配置
   */
  getConfig(): Readonly<LoggerConfig> {
    return { ...this.config }
  }

  /**
   * 信息日志
   */
  info(message: string, module = 'App'): void {
    this.log('info', message, module)
  }

  /**
   * 警告日志
   */
  warn(message: string, module = 'App', err?: unknown): void {
    if (err !== undefined) {
      const serialized = serializeError(err)
      const finalMsg =
        serialized.detail && !message.includes(serialized.detail)
          ? `${message} | ${serialized.detail}`
          : message
      this.log('warn', finalMsg, module, serialized.stack)
      return
    }
    this.log('warn', message, module)
  }

  /**
   * 错误日志
   * @param message 错误消息
   * @param module 来源模块
   * @param err 错误对象 (可选)
   */
  error(message: string, module = 'App', err?: Error | unknown): void {
    if (err !== undefined) {
      const serialized = serializeError(err)
      const finalMsg =
        serialized.detail && !message.includes(serialized.detail)
          ? `${message} | ${serialized.detail}`
          : message
      this.log('error', finalMsg, module, serialized.stack)
      return
    }
    this.log('error', message, module)
  }

  /**
   * 调试日志
   */
  debug(message: string, module = 'App'): void {
    this.log('debug', message, module)
  }

  /**
   * 判断指定级别是否达到输出门槛
   */
  private shouldLog(level: LogLevel): boolean {
    return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[this.config.minLevel]
  }

  /**
   * 获取并缓存后端日志服务绑定模块
   */
  private getService(): Promise<FrontendLogServiceModule> {
    if (!this.servicePromise) {
      this.servicePromise = import(
        '@/bindings/github.com/NetWeaverGo/core/internal/ui/frontendlogservice'
      ).catch((err) => {
        // 允许后续重试，不将拒绝的 promise 永久缓存
        this.servicePromise = null
        throw err
      })
    }
    return this.servicePromise
  }

  /**
   * 核心日志方法
   */
  private log(level: LogLevel, message: string, module: string, stack?: string): void {
    if (!this.shouldLog(level)) return

    const entry = this.createEntry(level, message, module, stack)

    // 控制台输出
    this.writeToConsole(entry)

    // error 级别立即发送，其他级别进入缓冲队列
    if (level === 'error') {
      this.trackInFlight(this.sendToBackend(entry))
    } else {
      this.addToBatch(entry)
    }
  }

  /**
   * 创建日志条目
   */
  private createEntry(level: LogLevel, message: string, module: string, stack?: string): FrontendLogEntry {
    return {
      level,
      message,
      timestamp: new Date().toISOString(),
      module,
      stack,
      url: typeof window !== 'undefined' ? window.location.href : undefined,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
    }
  }

  /**
   * 输出到控制台
   */
  private writeToConsole(entry: FrontendLogEntry): void {
    if (!this.config.enableConsole) return

    const prefix = `[${entry.timestamp}] [${entry.level.toUpperCase()}] [${entry.module}]`
    const method = entry.level === 'error' ? 'error' :
                   entry.level === 'warn' ? 'warn' :
                   entry.level === 'debug' ? 'debug' : 'log'

    console[method](prefix, entry.message)
    if (entry.stack) {
      console[method]('Stack:', entry.stack)
    }
  }

  /**
   * 跟踪在途后端 IPC 请求
   */
  private trackInFlight(promise: Promise<void>): void {
    this.inFlight.add(promise)
    promise.finally(() => {
      this.inFlight.delete(promise)
    })
  }

  /**
   * 丢弃最旧的低优先级条目以控制缓冲上限
   */
  private evictForCapacity(): void {
    let idx = this.buffer.findIndex((e) => e.level === 'debug')
    if (idx === -1) {
      idx = this.buffer.findIndex((e) => e.level === 'info')
    }
    if (idx === -1) {
      idx = 0
    }
    this.buffer.splice(idx, 1)
    this.droppedCount++

    const now = Date.now()
    if (this.config.enableConsole && now - this.lastDropReportAt >= 10_000) {
      this.lastDropReportAt = now
      console.warn(`[Logger] 日志缓冲区已满 (max=${this.config.maxBufferSize})，累计丢弃 ${this.droppedCount} 条`)
    }
  }

  /**
   * 添加到批量缓冲区
   */
  private addToBatch(entry: FrontendLogEntry): void {
    if (!this.config.enableBackendLog) return

    if (this.config.maxBufferSize > 0 && this.buffer.length >= this.config.maxBufferSize) {
      this.evictForCapacity()
    }

    this.buffer.push(entry)

    // 达到批次大小时立即发送
    if (this.buffer.length >= this.config.batchSize) {
      this.flushBatch()
    } else {
      // 启动定时器
      this.scheduleBatchFlush()
    }
  }

  /**
   * 安排批量刷新
   */
  private scheduleBatchFlush(): void {
    if (this.batchTimer === null) {
      this.batchTimer = setTimeout(() => {
        this.flushBatch()
      }, this.config.batchInterval)
    }
  }

  /**
   * 刷新批量缓冲区
   */
  private flushBatch(): void {
    if (this.batchTimer !== null) {
      clearTimeout(this.batchTimer)
      this.batchTimer = null
    }

    if (this.buffer.length === 0) return

    const entries = [...this.buffer]
    this.buffer = []

    this.trackInFlight(this.sendBatchToBackend(entries))
  }

  /**
   * 发送单条日志到后端
   */
  private async sendToBackend(entry: FrontendLogEntry): Promise<void> {
    if (!this.config.enableBackendLog) return

    try {
      const { Log } = await this.getService()
      await Log(toBindingEntry(entry))
    } catch {
      // 后端调用失败，仅输出到控制台，严禁调用 this.error/this.warn 防止无限循环
      if (this.config.enableConsole) {
        console.error('[Logger] 后端日志发送失败:', entry.message)
      }
    }
  }

  /**
   * 批量发送日志到后端
   */
  private async sendBatchToBackend(entries: FrontendLogEntry[]): Promise<void> {
    if (!this.config.enableBackendLog || entries.length === 0) return

    try {
      const { LogBatch } = await this.getService()
      await LogBatch(entries.map(toBindingEntry))
    } catch {
      // 后端调用失败，仅输出到控制台，严禁调用 this.error/this.warn 防止无限循环
      if (this.config.enableConsole) {
        console.error('[Logger] 批量日志发送失败，条数:', entries.length)
      }
    }
  }

  /**
   * 强制刷新缓冲区 (包括等待所有在途 IPC 及后端 Flush)
   */
  async flush(): Promise<void> {
    // 先刷新前端缓冲区
    this.flushBatch()

    // 等待所有在途的 Log / LogBatch 请求结算
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight])
    }

    // 刷新后端缓冲区
    if (this.config.enableBackendLog) {
      try {
        const { Flush } = await this.getService()
        await Flush()
      } catch {
        // 忽略刷新失败，严禁调用 this.error/this.warn 防止无限循环
      }
    }
  }

  /**
   * 页面隐藏时刷新日志 (不置 isShuttingDown，以免后续隐藏/关闭不再刷新)
   */
  private flushOnHide(): void {
    this.flushBatch()
  }

  /**
   * 初始化全局错误捕获 (幂等)
   */
  setupGlobalErrorCapture(): void {
    if (!this.config.captureGlobalErrors || this.globalCaptureInstalled) return
    this.globalCaptureInstalled = true

    // 捕获 JavaScript 运行时错误
    window.onerror = (message, source, lineno, colno, err) => {
      const loc = source ? `${source}:${lineno ?? 0}:${colno ?? 0}` : `unknown:${lineno ?? 0}:${colno ?? 0}`
      this.error(`${String(message)} (${loc})`, 'GlobalError', err || new Error(String(message)))
      return false
    }

    // 捕获未处理的 Promise 拒绝
    window.addEventListener('unhandledrejection', (event) => {
      const serialized = serializeError(event.reason)
      const msg = serialized.detail
        ? `Unhandled Promise Rejection: ${serialized.detail}`
        : 'Unhandled Promise Rejection'
      this.error(msg, 'Promise', event.reason instanceof Error ? event.reason : undefined)
    })

    // 页面卸载前刷新日志
    window.addEventListener('beforeunload', () => {
      this.handleShutdown()
    })
    window.addEventListener('pagehide', () => {
      this.handleShutdown()
    })

    // 页面隐藏时仅刷新缓冲区，不标记关闭
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.flushOnHide()
      }
    })
  }

  /**
   * 处理关闭逻辑
   */
  private handleShutdown(): void {
    if (this.isShuttingDown) return
    this.isShuttingDown = true

    // 同步触发刷新缓冲区 (beforeunload 中不能等待异步操作)
    this.flushBatch()

    // 尝试使用 sendBeacon 发送 (如果可用)
    this.trySendBeacon()
  }

  /**
   * 尝试使用 sendBeacon 发送剩余日志
   */
  private trySendBeacon(): void {
    // Wails 环境下 sendBeacon 可能不可用，这里仅作为备用方案
    // 实际日志已在 flushBatch 中处理
  }

  /**
   * 创建模块专用 Logger
   */
  createModuleLogger(module: string): ModuleLogger {
    return new ModuleLogger(this, module)
  }
}

/**
 * 模块专用 Logger
 */
export class ModuleLogger {
  private logger: FrontendLogger
  private module: string

  constructor(logger: FrontendLogger, module: string) {
    this.logger = logger
    this.module = module
  }

  info(message: string): void {
    this.logger.info(message, this.module)
  }

  warn(message: string, err?: unknown): void {
    this.logger.warn(message, this.module, err)
  }

  error(message: string, err?: Error | unknown): void {
    this.logger.error(message, this.module, err)
  }

  debug(message: string): void {
    this.logger.debug(message, this.module)
  }
}

// ==================== 单例实例 ====================

/** 全局 Logger 实例 */
let globalLogger: FrontendLogger | null = null

/**
 * 获取全局 Logger 实例
 */
export function getLogger(): FrontendLogger {
  if (!globalLogger) {
    globalLogger = new FrontendLogger()
  }
  return globalLogger
}

/**
 * 配置全局 Logger
 */
export function configureLogger(config: Partial<LoggerConfig>): void {
  const logger = getLogger()
  logger.configure(config)
}

/**
 * 初始化全局错误捕获
 */
export function setupGlobalErrorCapture(): void {
  const logger = getLogger()
  logger.setupGlobalErrorCapture()
}

/**
 * 创建模块专用 Logger
 */
export function createModuleLogger(module: string): ModuleLogger {
  return getLogger().createModuleLogger(module)
}

// ==================== 便捷导出 ====================

/** 默认导出：全局 Logger 实例的便捷方法 */
const logger = {
  info: (message: string, module?: string) => getLogger().info(message, module),
  warn: (message: string, module?: string, err?: unknown) => getLogger().warn(message, module, err),
  error: (message: string, module?: string, err?: Error | unknown) => getLogger().error(message, module, err),
  debug: (message: string, module?: string) => getLogger().debug(message, module),
  flush: () => getLogger().flush(),
  configure: (config: Partial<LoggerConfig>) => configureLogger(config),
  setupGlobalErrorCapture: () => setupGlobalErrorCapture(),
  createModuleLogger: (module: string) => createModuleLogger(module),
}

export default logger
