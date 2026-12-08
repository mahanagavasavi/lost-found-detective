import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createSupabaseBootstrap } from '../src/auth/supabase-bootstrap.ts'

const withRole = { token: 'authorized-test-token', claims: { role: 'authenticated' } }
const withoutRole = { token: 'unprovisioned-test-token', claims: {} }

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fixture(user = { getIdTokenResult: async () => withRole }, request = async () => ({ status: 204 }), timeout) {
  let currentUser = user
  const bootstrap = createSupabaseBootstrap(() => currentUser, request, timeout)
  bootstrap.setUser(user)
  return {
    bootstrap, user,
    changeUser(next) {
      currentUser = next
      bootstrap.setUser(next)
    },
  }
}

async function waitFor(bootstrap, status) {
  if (bootstrap.getSnapshot().state.status === status) return
  await new Promise(resolve => {
    const unsubscribe = bootstrap.subscribe(() => {
      if (bootstrap.getSnapshot().state.status !== status) return
      unsubscribe()
      resolve()
    })
  })
}

for (const event of ['retry', 'logout', 'account switch', 'unmount']) {
  test(`invalidates retained and in-flight getters on ${event}`, { timeout: 2000 }, async t => {
    const reading = deferred()
    let nextToken = Promise.resolve(withRole)
    const user = { getIdTokenResult: () => nextToken }
    const { bootstrap, changeUser } = fixture(user)
    t.after(bootstrap.dispose)
    bootstrap.setUser(user)
    await waitFor(bootstrap, 'ready')
    const retained = bootstrap.getSnapshot().getAccessToken
    assert.equal(await retained(), withRole.token)

    nextToken = reading.promise
    const inFlight = retained()
    nextToken = Promise.resolve(withRole)
    switch (event) {
      case 'retry':
        bootstrap.retry()
        await waitFor(bootstrap, 'ready')
        assert.equal(await bootstrap.getSnapshot().getAccessToken(), withRole.token)
        break
      case 'logout':
        // AuthProvider clears access before Firebase's signOut completes.
        bootstrap.clear()
        bootstrap.retry()
        assert.equal(bootstrap.getSnapshot().state.status, 'idle')
        break
      case 'account switch':
        changeUser({ getIdTokenResult: async () => withRole })
        await waitFor(bootstrap, 'ready')
        break
      case 'unmount':
        bootstrap.dispose()
        bootstrap.setUser(user)
        bootstrap.retry()
        assert.equal(bootstrap.getSnapshot().state.status, 'idle')
        break
    }

    await assert.rejects(retained, /not ready/)
    reading.resolve(withRole)
    await assert.rejects(inFlight, /not ready/)
  })
}

test('a stale successful bootstrap cannot replace the newer failed attempt', { timeout: 2000 }, async t => {
  const first = deferred()
  let requests = 0
  const { bootstrap } = fixture(undefined, () => ++requests === 1 ? first.promise : Promise.resolve({ status: 503 }))
  t.after(bootstrap.dispose)
  await setImmediate()
  bootstrap.retry()
  await waitFor(bootstrap, 'error')
  const current = bootstrap.getSnapshot()
  first.resolve({ status: 204 })
  await setImmediate()
  assert.equal(bootstrap.getSnapshot(), current)
})

test('a stale failed bootstrap cannot replace the newer ready attempt', { timeout: 2000 }, async t => {
  const first = deferred()
  let requests = 0
  const { bootstrap } = fixture(undefined, () => ++requests === 1 ? first.promise : Promise.resolve({ status: 204 }))
  t.after(bootstrap.dispose)
  await setImmediate()
  bootstrap.retry()
  await waitFor(bootstrap, 'ready')
  const current = bootstrap.getSnapshot()
  first.reject(new Error('stale network failure'))
  await setImmediate()
  assert.equal(bootstrap.getSnapshot(), current)
})

test('a Firebase token refresh without the role invalidates readiness and allows retry', { timeout: 2000 }, async t => {
  let activeToken = withRole
  const user = { getIdTokenResult: async () => activeToken }
  const { bootstrap } = fixture(user)
  t.after(bootstrap.dispose)
  await waitFor(bootstrap, 'ready')
  const retained = bootstrap.getSnapshot().getAccessToken

  activeToken = withoutRole
  bootstrap.checkToken(user)
  await waitFor(bootstrap, 'error')
  assert.match(bootstrap.getSnapshot().state.message, /role is unavailable/)
  await assert.rejects(retained, /not ready/)

  activeToken = withRole
  bootstrap.retry()
  await waitFor(bootstrap, 'ready')
  assert.equal(await bootstrap.getSnapshot().getAccessToken(), withRole.token)
})

test('the getter refuses a refreshed token missing the role and marks readiness as an error', { timeout: 2000 }, async t => {
  let activeToken = withRole
  const { bootstrap } = fixture({ getIdTokenResult: async () => activeToken })
  t.after(bootstrap.dispose)
  await waitFor(bootstrap, 'ready')
  activeToken = withoutRole
  await assert.rejects(bootstrap.getSnapshot().getAccessToken, /role is unavailable/)
  assert.equal(bootstrap.getSnapshot().state.status, 'error')
})

test('bootstrap HTTP success cannot authorize access if the forced refresh still lacks the role', { timeout: 2000 }, async t => {
  const refreshes = []
  const user = { getIdTokenResult: async force => { refreshes.push(force); return withoutRole } }
  const { bootstrap } = fixture(user)
  t.after(bootstrap.dispose)
  await waitFor(bootstrap, 'error')
  assert.deepEqual(refreshes, [undefined, true])
  assert.match(bootstrap.getSnapshot().state.message, /role is unavailable/)
  await assert.rejects(bootstrap.getSnapshot().getAccessToken, /not ready/)
})

for (const phase of ['initial Firebase token', 'HTTP request', 'forced Firebase refresh']) {
  test(`times out during the ${phase} and discards the late result after retry`, { timeout: 2000 }, async t => {
    const stalled = deferred()
    let retrying = false
    let requests = 0
    let forced = 0
    let requestSignal
    const user = {
      getIdTokenResult(force) {
        if (retrying) return Promise.resolve(withRole)
        if (force) {
          forced++
          return stalled.promise
        }
        if (phase === 'initial Firebase token') return stalled.promise
        return Promise.resolve(phase === 'forced Firebase refresh' ? withoutRole : withRole)
      },
    }
    const { bootstrap } = fixture(user, (_token, signal) => {
      requests++
      requestSignal = signal
      return !retrying && phase === 'HTTP request' ? stalled.promise : Promise.resolve({ status: 204 })
    }, 25)
    t.after(bootstrap.dispose)
    await waitFor(bootstrap, 'error')
    assert.match(bootstrap.getSnapshot().state.message, /timed out/)
    assert.equal(requests, phase === 'initial Firebase token' ? 0 : 1)
    assert.equal(forced, phase === 'forced Firebase refresh' ? 1 : 0)
    if (requestSignal) assert.equal(requestSignal.aborted, true)

    retrying = true
    bootstrap.retry()
    await waitFor(bootstrap, 'ready')
    const current = bootstrap.getSnapshot()
    stalled.resolve(phase === 'HTTP request' ? { status: 204 } : withRole)
    await setImmediate()
    assert.equal(bootstrap.getSnapshot(), current)
    assert.equal(requests, phase === 'initial Firebase token' ? 1 : 2)
  })
}
