import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { cn } from '../utils/cn'
import { toast } from '../composables/useToast'
import { useZodForm } from '../composables/useZodForm'
import { invoke } from '../api/invoke'

vi.mock('@/utils/logger', () => ({
  getLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }),
}))

describe('shared foundation', () => {
  it('merges class names with Tailwind precedence', () => {
    const isHidden = false
    expect(cn('px-2 text-sm', 'px-4', isHidden ? 'hidden' : undefined)).toBe('text-sm px-4')
  })

  it('manages the toast queue and auto dismissal', () => {
    vi.useFakeTimers()
    toast.clear()
    const id = toast.success('Saved', { duration: 100, traceId: 'trace-1' })
    expect(toast.items.value).toHaveLength(1)
    expect(toast.items.value[0]?.traceId).toBe('trace-1')
    vi.advanceTimersByTime(100)
    expect(toast.items.value).toHaveLength(0)
    toast.info('Persistent', { duration: 0 })
    toast.dismiss(id)
    toast.clear()
    vi.useRealTimers()
  })

  it('validates and resets a zod form', async () => {
    const form = useZodForm(z.object({ name: z.string().min(2) }), { name: '' })
    expect(await form.validate()).toBe(false)
    expect(form.errors.name).toBeDefined()
    form.values.name = 'NetWeaver'
    expect(await form.validateField('name')).toBe(true)
    form.reset()
    expect(form.values.name).toBe('')
  })

  it('extracts AppError fields from binding JSON errors', async () => {
    await expect(invoke(
      () => Promise.reject(new Error(JSON.stringify({ code: 'E_IO', message: 'Open failed', traceId: 'trace-42' }))),
      { notify: false },
    )).rejects.toMatchObject({ code: 'E_IO', message: 'Open failed', traceId: 'trace-42' })
  })
})
