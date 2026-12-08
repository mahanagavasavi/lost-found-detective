import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createBootstrapHandler, type FirebaseAdminAuth } from '../src/auth/bootstrap.js'

const uid = 'uid-from-verified-token'
const validToken = 'verified-test-token'
const route = '/api/auth/bootstrap'

async function fixture(initialClaims: Record<string, unknown> = {}, disabled = false) {
  let stored = structuredClone(initialClaims)
  const writes: Array<{ uid: string; claims: Record<string, unknown> }> = []
  const reads: string[] = []
  const verifications: Array<{ token: string; checkRevoked: boolean }> = []
  const auth: FirebaseAdminAuth = {
    async verifyIdToken(token, checkRevoked) {
      verifications.push({ token, checkRevoked })
      const failures: Record<string, string> = {
        invalid: 'auth/invalid-id-token',
        'wrong-project': 'auth/argument-error',
        expired: 'auth/id-token-expired',
        revoked: 'auth/id-token-revoked',
        'disabled-token': 'auth/user-disabled',
        outage: 'auth/internal-error',
      }
      if (token !== validToken) {
        throw Object.assign(new Error('private SDK detail'), { code: failures[token] })
      }
      return { uid }
    },
    async getUser(verifiedUid) {
      reads.push(verifiedUid)
      return { disabled, customClaims: structuredClone(stored) }
    },
    async setCustomUserClaims(verifiedUid, claims) {
      await delay(20)
      writes.push({ uid: verifiedUid, claims })
      stored = structuredClone(claims)
    },
  }
  const server = createServer(createBootstrapHandler(auth))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}`
  return {
    server, auth, writes, reads, verifications,
    request: (token?: string, options: RequestInit = {}, path = route) => fetch(url + path, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...options,
    }),
  }
}

test('preserves existing claims and skips subsequent writes', async t => {
  const existing = { preferences: { locale: 'en-IN' }, flags: ['member'], staff: false }
  const { server, request, writes, reads, verifications } = await fixture(existing)
  t.after(() => server.close())

  const response = await request(validToken)
  assert.equal(response.status, 204)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(await response.text(), '')
  assert.equal((await request(validToken)).status, 204)
  assert.deepEqual(writes, [{ uid, claims: { ...existing, role: 'authenticated' } }])
  assert.deepEqual(reads, [uid, uid])
  assert.deepEqual(verifications, [
    { token: validToken, checkRevoked: true }, { token: validToken, checkRevoked: true },
  ])
})

test('coalesces concurrent calls for the same verified UID', async t => {
  const { server, request, writes, verifications } = await fixture({ staff: false })
  t.after(() => server.close())
  const responses = await Promise.all([request(validToken), request(validToken), request(validToken)])
  assert.deepEqual(responses.map(response => response.status), [204, 204, 204])
  assert.equal(verifications.length, 3)
  assert.equal(writes.length, 1)
})

test('leaves existing roles and other claims intact', async t => {
  for (const [role, status] of [['authenticated', 204], ['custom-role', 409], [null, 409]] as const) {
    const { server, request, writes } = await fixture({ role, projectFlag: true })
    t.after(() => server.close())
    const response = await request(validToken)
    assert.equal(response.status, status)
    if (status === 409) assert.deepEqual(await response.json(), { code: 'role_conflict' })
    assert.deepEqual(writes, [])
  }
})

test('rejects missing, invalid, wrong-project, expired, revoked and disabled tokens', async t => {
  const { server, request, writes, reads } = await fixture()
  t.after(() => server.close())
  for (const token of [undefined, 'invalid', 'wrong-project', 'expired', 'revoked', 'disabled-token']) {
    const response = await request(token)
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { code: 'invalid_token' })
  }
  assert.deepEqual(reads, [])
  assert.deepEqual(writes, [])
})

test('rejects a disabled account even if the token verifier returned a UID', async t => {
  const { server, request, writes } = await fixture({}, true)
  t.after(() => server.close())
  assert.equal((await request(validToken)).status, 401)
  assert.deepEqual(writes, [])
})

test('rejects request bodies and leaves SDK details out of failure responses', async t => {
  const { server, request, writes, verifications } = await fixture()
  t.after(() => server.close())
  const forged = await request(validToken, { body: JSON.stringify({ uid: 'someone-else', role: 'service_role' }) })
  assert.equal(forged.status, 400)
  assert.deepEqual(await forged.json(), { code: 'unexpected_body' })
  assert.deepEqual(verifications, [])

  const outage = await request('outage')
  assert.equal(outage.status, 503)
  assert.deepEqual(await outage.json(), { code: 'bootstrap_unavailable' })
  assert.deepEqual(writes, [])

  const wrongMethod = await request(validToken, { method: 'GET' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'POST')
  assert.equal((await request(validToken, {}, '/unknown')).status, 404)
})
