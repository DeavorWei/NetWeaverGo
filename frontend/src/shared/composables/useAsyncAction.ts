import { readonly, ref, type Ref } from 'vue'

export interface AsyncAction<TArgs extends unknown[], TResult> {
  loading: Readonly<Ref<boolean>>
  error: Readonly<Ref<Error | null>>
  execute(...args: TArgs): Promise<TResult>
}

export function useAsyncAction<TArgs extends unknown[], TResult>(
  action: (...args: TArgs) => Promise<TResult>,
): AsyncAction<TArgs, TResult> {
  const loading = ref(false)
  const error = ref<Error | null>(null)

  async function execute(...args: TArgs): Promise<TResult> {
    loading.value = true
    error.value = null
    try {
      return await action(...args)
    } catch (cause: unknown) {
      error.value = cause instanceof Error ? cause : new Error(String(cause))
      throw cause
    } finally {
      loading.value = false
    }
  }

  return { loading: readonly(loading), error: readonly(error), execute }
}
