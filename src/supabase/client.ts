import { createClient } from '@supabase/supabase-js'
import type { SupabaseAccess } from '../auth/context'
import { validateBrowserSupabaseKey, validateBrowserSupabaseUrl } from './config.ts'

export function createFirebaseSupabaseClient(
  projectUrl: string,
  projectKey: string,
  access: SupabaseAccess,
  getAccessToken: () => Promise<string>,
  send: typeof fetch = fetch,
) {
  const origin = validateBrowserSupabaseUrl(projectUrl)
  const key = validateBrowserSupabaseKey(projectKey)

  function requireCurrentSession() {
    if (!access.isCurrent() || access.signal.aborted) throw new Error('Supabase data access is not ready.')
  }

  async function firebaseToken() {
    requireCurrentSession()
    const token = await getAccessToken()
    requireCurrentSession()
    if (typeof token !== 'string' || !token.trim() || token === key) {
      throw new Error('Firebase did not supply a user token for Supabase.')
    }
    return token
  }

  requireCurrentSession()
  const client = createClient(origin, key, {
    accessToken: firebaseToken,
    db: { retry: false },
    global: {
      async fetch(input, init) {
        const request = input instanceof Request ? input : undefined
        const url = new URL(request ? request.url : String(input))
        if (url.origin !== origin) throw new Error('Supabase requests must stay on the project origin.')

        // Recheck at dispatch and replace any Authorization header supplied by a caller.
        const token = await firebaseToken()
        requireCurrentSession()
        const headers = new Headers(init?.headers ?? request?.headers)
        headers.set('Authorization', `Bearer ${token}`)
        headers.set('apikey', key)
        const requestSignal = init?.signal ?? request?.signal
        const signal = requestSignal ? AbortSignal.any([access.signal, requestSignal]) : access.signal
        signal.throwIfAborted()
        return send(input, { ...init, headers, signal, redirect: 'error', credentials: 'omit' })
      },
    },
  })

  return {
    from: (table: string) => client.from(table),
    storage: { from: (bucket: string) => client.storage.from(bucket) },
  }
}
