import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMatchesClient } from '../src/matches/data.ts'

const id = '30000000-0000-4000-8000-000000000001'

test('lists and responds to matches using the current Firebase token and no user-supplied owner', async () => {
  const session = new globalThis.AbortController()
  const signal = new globalThis.AbortController().signal
  let token = 'first-fixture'
  const calls = []
  const client = createMatchesClient({ signal: session.signal, isCurrent: () => !session.signal.aborted }, async () => token,
    async (url, options) => {
      calls.push({ url, options })
      return options.method === 'GET'
        ? globalThis.Response.json({ matches: [], hasNext: false, matchingEnabled: true })
        : new globalThis.Response(null, { status: 204 })
    })
  assert.deepEqual((await client.list(20, signal)).matches, [])
  token = 'refreshed-fixture'
  await client.respond(id, 'interested', signal)
  assert.deepEqual(calls.map(call => call.url), ['/api/matches?offset=20', '/api/matches/' + id + '/response'])
  assert.equal(calls[0].options.headers.Authorization, 'Bearer first-fixture')
  assert.equal(calls[1].options.headers.Authorization, 'Bearer refreshed-fixture')
  assert.deepEqual(JSON.parse(calls[1].options.body), { response: 'interested' })
  session.abort()
  await assert.rejects(client.list(0, signal))
  assert.equal(calls.length, 2)
})

test('surfaces endpoint failures and malformed envelopes without returning match data', async () => {
  const signal = new globalThis.AbortController().signal
  const access = { signal, isCurrent: () => true }
  const getToken = async () => 'fixture'
  const unavailable = createMatchesClient(access, getToken,
    async () => globalThis.Response.json({ message: 'Matches are temporarily unavailable.' }, { status: 503 }))
  await assert.rejects(unavailable.list(0, signal), /temporarily unavailable/)
  const malformed = createMatchesClient(access, getToken, async () => globalThis.Response.json({ wrong: true }))
  await assert.rejects(malformed.list(0, signal), /Could not read matches/)
})
