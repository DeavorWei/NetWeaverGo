import { readonly, ref, type Ref } from 'vue'

export type ToastType = 'success' | 'error' | 'warning' | 'info'

export interface ToastItem {
  id: number
  type: ToastType
  message: string
  traceId?: string
}

export interface ToastOptions {
  duration?: number
  traceId?: string
}

const items = ref<ToastItem[]>([])
let nextId = 1
const timers = new Map<number, ReturnType<typeof setTimeout>>()

function dismiss(id: number): void {
  const timer = timers.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    timers.delete(id)
  }
  items.value = items.value.filter((item) => item.id !== id)
}

function add(type: ToastType, message: string, options: ToastOptions = {}): number {
  const id = nextId++
  items.value.push({ id, type, message, ...(options.traceId === undefined ? {} : { traceId: options.traceId }) })
  if (options.duration !== 0) {
    timers.set(id, setTimeout(() => dismiss(id), options.duration ?? 5000))
  }
  return id
}

function clear(): void {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  items.value = []
}

export interface ToastApi {
  readonly items: Readonly<Ref<readonly ToastItem[]>>
  success(message: string, options?: ToastOptions): number
  error(message: string, options?: ToastOptions): number
  warning(message: string, options?: ToastOptions): number
  info(message: string, options?: ToastOptions): number
  dismiss(id: number): void
  clear(): void
}

export const toast: ToastApi = {
  items: readonly(items),
  success: (message, options) => add('success', message, options),
  error: (message, options) => add('error', message, options),
  warning: (message, options) => add('warning', message, options),
  info: (message, options) => add('info', message, options),
  dismiss,
  clear,
}

export function useToast(): ToastApi {
  return toast
}
