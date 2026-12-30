import { getLogger } from '@/utils/logger'
import { toast } from '../composables/useToast'

export interface AppError {
  code?: string
  message: string
  traceId?: string
}

export interface InvokeOptions {
  notify?: boolean
  operation?: string
  module?: string
}

const LOGGED_ERROR_FLAG = Symbol('netweaver.ipc.logged')

export function isLoggedError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as Record<symbol, unknown>)[LOGGED_ERROR_FLAG] === true
  )
}

function parseAppError(cause: unknown): AppError {
  const fallback = cause instanceof Error ? cause.message : String(cause)
  const candidates = [fallback, typeof cause === 'string' ? cause : '']
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (typeof parsed === 'object' && parsed !== null && 'message' in parsed) {
        const value = parsed as Record<string, unknown>
        return {
          code: typeof value.code === 'string' ? value.code : undefined,
          message: typeof value.message === 'string' ? value.message : fallback,
          traceId: typeof value.traceId === 'string' ? value.traceId : undefined,
        }
      }
    } catch {
      // Binding errors are commonly plain text; retain the fallback below.
    }
  }
  return { message: fallback }
}

export async function invoke<TResult>(
  binding: () => Promise<TResult>,
  options: InvokeOptions = {},
): Promise<TResult> {
  try {
    return await binding()
  } catch (cause: unknown) {
    const appError = parseAppError(cause)
    const op = options.operation ?? 'unknown'
    const codePart = appError.code ? `code=${appError.code} ` : ''
    const tracePart = appError.traceId ? `traceId=${appError.traceId} ` : ''
    getLogger().error(
      `[${op}] ${codePart}${tracePart}${appError.message}`,
      options.module ?? 'IPC',
      cause,
    )
    if (options.notify !== false) toast.error(appError.message, { traceId: appError.traceId })
    const err = Object.assign(new Error(appError.message), appError)
    Object.defineProperty(err, LOGGED_ERROR_FLAG, {
      value: true,
      enumerable: false,
      configurable: false,
    })
    throw err
  }
}

export { parseAppError }
