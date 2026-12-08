import type { SupabaseAccess, SupabaseAuthState } from './context'

interface TokenUser {
  getIdTokenResult(forceRefresh?: boolean): Promise<{ token: string; claims: Record<string, unknown> }>
}

interface BootstrapSnapshot {
  state: SupabaseAuthState
  getAccessToken: () => Promise<string>
  access: SupabaseAccess | null
}

const unavailable = 'Data access is temporarily unavailable. Try again.'
const missingRole = 'Your data access role is unavailable. Try again.'
const notReady = async (): Promise<string> => { throw new Error('Data access is not ready.') }

function requestBootstrap(token: string, signal: AbortSignal) {
  return fetch('/api/auth/bootstrap', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    signal,
  })
}

export function createSupabaseBootstrap<User extends TokenUser>(
  currentUser: () => User | null,
  request: (token: string, signal: AbortSignal) => Promise<{ status: number }> = requestBootstrap,
  timeoutMs = 15000,
) {
  interface Attempt {
    user: User
    controller: AbortController
    timer: ReturnType<typeof setTimeout>
  }

  let active: Attempt | null = null
  let sessionUser: User | null = null
  let enabled = true
  let snapshot: BootstrapSnapshot = { state: { status: 'idle' }, getAccessToken: notReady, access: null }
  const listeners = new Set<() => void>()

  function publish(state: SupabaseAuthState, getAccessToken = notReady, access: SupabaseAccess | null = null) {
    snapshot = { state, getAccessToken, access }
    listeners.forEach(listener => listener())
  }

  function isActive(attempt: Attempt) {
    return active === attempt && currentUser() === attempt.user && !attempt.controller.signal.aborted
  }

  function cancel() {
    const previous = active
    active = null
    if (!previous) return
    clearTimeout(previous.timer)
    previous.controller.abort()
  }

  function fail(attempt: Attempt, message: string) {
    if (!isActive(attempt)) return
    cancel()
    publish({ status: 'error', message })
  }

  function ready(attempt: Attempt) {
    const isCurrent = () => isActive(attempt) && snapshot.getAccessToken === getAccessToken

    async function getAccessToken() {
      function requireReady() {
        if (!isCurrent()) {
          throw new Error('Data access is not ready.')
        }
      }

      requireReady()
      let token
      try {
        token = await attempt.user.getIdTokenResult()
      } catch {
        requireReady()
        fail(attempt, unavailable)
        throw new Error(unavailable)
      }
      requireReady()
      if (token.claims.role !== 'authenticated') {
        fail(attempt, missingRole)
        throw new Error(missingRole)
      }
      return token.token
    }

    publish({ status: 'ready' }, getAccessToken, { signal: attempt.controller.signal, isCurrent })
  }

  async function run(attempt: Attempt) {
    try {
      if (!isActive(attempt)) return
      const initial = await attempt.user.getIdTokenResult()
      if (!isActive(attempt)) return
      const response = await request(initial.token, attempt.controller.signal)
      if (!isActive(attempt)) return

      if (response.status === 409) {
        return fail(attempt, 'Your account has a conflicting data access role. Contact support, then retry.')
      }
      if (response.status === 401) {
        return fail(attempt, 'Your session could not be verified for data access. Log in again, or retry.')
      }
      if (response.status !== 204) return fail(attempt, unavailable)

      const token = initial.claims.role === 'authenticated' ? initial : await attempt.user.getIdTokenResult(true)
      if (!isActive(attempt)) return
      if (token.claims.role !== 'authenticated') return fail(attempt, missingRole)
      ready(attempt)
    } catch {
      fail(attempt, unavailable)
    } finally {
      clearTimeout(attempt.timer)
    }
  }

  function start(user: User | null) {
    if (!enabled) return
    cancel()
    if (!user || user !== currentUser()) {
      publish({ status: 'idle' })
      return
    }

    const attempt: Attempt = {
      user,
      controller: new AbortController(),
      timer: setTimeout(() => {
        if (!isActive(attempt)) return
        cancel()
        publish({ status: 'error', message: 'Preparing data access timed out. Try again.' })
      }, timeoutMs),
    }
    active = attempt
    publish({ status: 'pending' })
    void run(attempt)
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setUser(user: User | null) {
      if (!enabled || user !== currentUser() || sessionUser === user) return
      sessionUser = user
      start(user)
    },
    checkToken(user: User | null) {
      if (user && active?.user === user && snapshot.state.status === 'ready') {
        void snapshot.getAccessToken().catch(() => {
          // The getter publishes failures for the active attempt.
        })
      }
    },
    retry() {
      if (sessionUser && sessionUser === currentUser()) start(sessionUser)
    },
    clear() {
      sessionUser = null
      start(null)
    },
    resume() { enabled = true },
    dispose() {
      enabled = false
      sessionUser = null
      cancel()
      publish({ status: 'idle' })
    },
  }
}
