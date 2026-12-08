import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { parseReport } from '../../shared/report.js'
import { createReportStore } from '../src/reports/store.js'
import { createSubmitReportHandler } from '../src/reports/submit.js'

const request_id = '00000000-0000-4000-8000-000000000001'
const createdId = '00000000-0000-8000-a000-000000000002'
const fields = {
  kind: 'lost', category: 'Keys', title: ' Keys ', description: 'A key ring',
  city: 'Pune', state_or_union_territory: 'Maharashtra', approximate_location: 'Station',
  occurrence_date: '2026-12-01', approximate_time: '08:30', private_identifying_details: 'Hidden engraving',
} as const

async function fixture(storedRole = 'authenticated') {
  const writes: Array<{ uid: string; id: string; report: ReturnType<typeof parseReport> }> = []
  const server = createServer(createSubmitReportHandler({
    async verifyIdToken(token, checkRevoked) {
      assert.equal(checkRevoked, true)
      if (token === 'invalid') throw Object.assign(new Error('Private SDK detail'), { code: 'auth/id-token-revoked' })
      return { uid: 'verified-owner', role: token === 'ready' ? 'authenticated' : undefined }
    },
    async getUser(uid) {
      assert.equal(uid, 'verified-owner')
      return { disabled: false, customClaims: { role: storedRole } }
    },
  }, async (uid, id, report) => {
    writes.push({ uid, id, report })
    return createdId
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {
    server, writes,
    send: (token: string, input: unknown) => fetch(`http://127.0.0.1:${address.port}/api/reports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  }
}

test('submits lost and found reports for the verified owner and returns no private fields', async t => {
  const { server, send, writes } = await fixture()
  t.after(() => server.close())
  for (const kind of ['lost', 'found']) {
    const res = await send('ready', { ...fields, kind, request_id })
    assert.equal(res.status, 201)
    assert.deepEqual(await res.json(), { id: createdId })
    assert.equal(res.headers.get('cache-control'), 'no-store')
  }
  assert.deepEqual(writes, ['lost', 'found'].map(kind => ({
    uid: 'verified-owner', id: request_id, report: { ...fields, kind, title: 'Keys' },
  })))
})

test('rejects unready and revoked sessions, spoofed owner/status, and invalid required fields', async t => {
  const { server, send, writes } = await fixture()
  t.after(() => server.close())
  const valid = { ...fields, request_id }
  for (const [token, body, status] of [
    ['invalid', valid, 401], ['unready', valid, 403],
    ['ready', { ...valid, reporter_uid: 'other-owner' }, 400],
    ['ready', { ...valid, status: 'withdrawn' }, 400],
    ['ready', { ...valid, title: '  ' }, 400],
    ['ready', { ...valid, occurrence_date: '2026-02-30' }, 400],
    ['ready', { ...valid, approximate_time: '24:00' }, 400],
    ['ready', { ...valid, city: 'x'.repeat(35000) }, 413],
  ] as const) {
    const res = await send(token, body)
    assert.equal(res.status, status)
    assert.doesNotMatch(await res.text(), /Hidden engraving|Private SDK detail/)
  }
  assert.deepEqual(writes, [])
})

test('creates profiles idempotently and isolates report retry IDs by verified owner', async () => {
  const calls: Array<{ url: URL; options: RequestInit; row: Record<string, unknown> }> = []
  const store = createReportStore('https://project.example.test', 'sb_secret_test_fixture', async (input, options) => {
    assert.ok(input instanceof URL && options && typeof options.body === 'string')
    calls.push({ url: input, options, row: JSON.parse(options.body) })
    return new Response(null, { status: 201 })
  })
  const report = parseReport({ ...fields, approximate_time: '', private_identifying_details: ' ' })
  assert.equal(report.approximate_time, null)
  assert.equal(report.private_identifying_details, null)
  const first = await store('owner-a', request_id, report)
  const retry = await store('owner-a', request_id, report)
  const anotherOwner = await store('owner-b', request_id, report)
  const profiles = calls.filter(call => call.url.pathname.endsWith('/profiles'))
  const reports = calls.filter(call => call.url.pathname.endsWith('/reports'))
  assert.deepEqual(profiles.map(call => call.row), [
    { firebase_uid: 'owner-a' }, { firebase_uid: 'owner-a' }, { firebase_uid: 'owner-b' },
  ])
  assert.equal(profiles[0].url.searchParams.get('on_conflict'), 'firebase_uid')
  assert.equal(reports[0].url.searchParams.get('on_conflict'), 'id')
  assert.deepEqual(reports.map(call => call.row.reporter_uid), ['owner-a', 'owner-a', 'owner-b'])
  assert.equal(reports[0].row.id, reports[1].row.id)
  assert.notEqual(reports[0].row.id, reports[2].row.id)
  assert.deepEqual([first, retry, anotherOwner], reports.map(call => call.row.id))
  assert.equal(reports[0].row.status, 'submitted')
  assert.match(String(reports[0].row.submitted_at), /^\d{4}-\d{2}-\d{2}T/)
  for (const call of calls) {
    const headers = new Headers(call.options.headers)
    assert.equal(headers.get('Prefer'), 'resolution=ignore-duplicates,return=minimal')
    assert.equal(headers.has('Authorization'), false)
    assert.equal(call.options.redirect, 'error')
  }
})

test('rejects a token whose role no longer matches the Firebase account', async t => {
  const { server, send, writes } = await fixture('conflicting-role')
  t.after(() => server.close())
  const res = await send('ready', { ...fields, request_id })
  assert.equal(res.status, 403)
  await res.text()
  assert.deepEqual(writes, [])
})

test('does not attempt the report write if provisioning the profile fails', async () => {
  const paths: string[] = []
  const store = createReportStore('https://project.example.test', 'sb_secret_test_fixture', async input => {
    paths.push(String(input))
    return new Response('Private upstream error', { status: 500 })
  })
  await assert.rejects(store('owner-a', request_id, parseReport(fields)), /Report storage is unavailable/)
  assert.equal(paths.length, 1)
  assert.match(paths[0], /\/profiles\?/)
})
