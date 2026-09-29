import { useEffect, useState, type DependencyList } from 'react'
import { parseApiError } from '@/lib/apiError'

interface AsyncState<T> {
  data: T | null
  /** No data to show yet. With `keepPreviousData` this stays false on refetch. */
  loading: boolean
  error: string | null
  /** A load is in flight — true during the first load and every refetch. */
  fetching: boolean
}

interface UseAsyncDataOptions<T> {
  /** Keep showing prior data while refetching (stale-while-revalidate). */
  keepPreviousData?: boolean
  /** Hydrate from sessionStorage and write back on success. */
  sessionKey?: string
  readCache?: () => T | null
  writeCache?: (data: T) => void
}

/** Run an async loader and track loading/error, re-running when deps change. */
export function useAsyncData<T>(
  loader: () => Promise<T>,
  deps: DependencyList,
  options?: UseAsyncDataOptions<T>,
): AsyncState<T> {
  const [state, setState] = useState<AsyncState<T>>(() => {
    const cached = options?.readCache?.() ?? null
    return { data: cached, loading: cached === null, error: null, fetching: true }
  })

  useEffect(() => {
    let cancelled = false
    setState((s) => ({
      data: options?.keepPreviousData ? s.data : null,
      loading: options?.keepPreviousData ? s.data === null : true,
      error: null,
      fetching: true,
    }))
    loader()
      .then((data) => {
        if (!cancelled) {
          options?.writeCache?.(data)
          setState({ data, loading: false, error: null, fetching: false })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const { text } = parseApiError(err)
          setState((s) => ({
            data: options?.keepPreviousData ? s.data : null,
            loading: false,
            error: text,
            fetching: false,
          }))
        }
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)

  return state
}
