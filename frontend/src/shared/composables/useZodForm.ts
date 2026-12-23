import { reactive, toRaw } from 'vue'
import { z, type ZodType } from 'zod'

export type FormErrors<T> = Partial<Record<keyof T, string>>

export interface ZodForm<T extends Record<string, unknown>> {
  values: T
  errors: FormErrors<T>
  validate(): Promise<boolean>
  validateField(field: keyof T): Promise<boolean>
  reset(): void
}

export function useZodForm<T extends Record<string, unknown>>(
  schema: ZodType<T>,
  initialValues: T,
): ZodForm<T> {
  const values = reactive({ ...initialValues }) as T
  const errors = reactive<Record<string, string | undefined>>({})
  const initial = { ...initialValues }

  function clearErrors(): void {
    for (const key of Object.keys(errors)) delete errors[key]
  }

  function setIssues(issues: z.core.$ZodIssue[]): void {
    for (const issue of issues) {
      const segment = issue.path[0]
      if (segment === undefined) continue
      const field = String(segment)
      if (errors[field] === undefined) errors[field] = issue.message
    }
  }

  async function validate(): Promise<boolean> {
    clearErrors()
    const result = await schema.safeParseAsync(toRaw(values))
    if (!result.success) setIssues(result.error.issues)
    return result.success
  }

  async function validateField(field: keyof T): Promise<boolean> {
    delete errors[String(field)]
    const result = await schema.safeParseAsync(toRaw(values))
    if (!result.success) {
      const issues = result.error.issues.filter((issue) => issue.path[0] === field)
      setIssues(issues)
      return issues.length === 0
    }
    return true
  }

  function reset(): void {
    Object.assign(values, initial)
    clearErrors()
  }

  return { values, errors: errors as unknown as FormErrors<T>, validate, validateField, reset }
}
