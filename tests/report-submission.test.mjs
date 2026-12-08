import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attachReportPhotos, submitReportWithPhotos } from '../src/reports/submission.ts'

const id = '30000000-0000-8000-a000-000000000001'
const nonce = '30000000-0000-4000-8000-000000000002'
const imageRoute = `/api/reports/${id}/images`
const fields = {
  kind: 'lost', title: 'Keys', category: 'Keys', description: 'A key ring',
  occurrence_date: '2026-12-01', approximate_time: null, city: 'Pune',
  state_or_union_territory: 'Maharashtra', approximate_location: 'Station',
  private_identifying_details: 'Private fixture',
}

const json = (body, status) => globalThis.Response.json(body, { status })
const photo = (name, type = 'image/png', parts = ['fixture']) => ({
  key: name, file: new globalThis.File(parts, name, { type }),
})

function fixture(makeResponse) {
  const calls = []
  const outcomes = []
  const progress = []
  const saved = []
  const auth = new globalThis.AbortController()
  const request = new globalThis.AbortController()
  const session = {
    access: { signal: auth.signal, isCurrent: () => !auth.signal.aborted },
    getAccessToken: async () => 'firebase-fixture',
    signal: request.signal,
    async send(url, options) {
      calls.push({ url, options })
      return makeResponse(url, options)
    },
  }
  return {
    calls, outcomes, progress, saved, auth, session,
    callbacks: {
      onReportSaved: reportId => saved.push(reportId),
      onProgress: event => progress.push(event),
      onPhotoComplete: (selection, error) => outcomes.push([selection.key, error]),
    },
  }
}

test('report-only submission saves the report without contacting the photo endpoint', async () => {
  const setup = fixture(() => json({ id }, 201))
  await submitReportWithPhotos(fields, nonce, [], setup.session, setup.callbacks)
  assert.deepEqual(setup.saved, [id])
  assert.deepEqual(setup.progress, [])
  assert.deepEqual(setup.outcomes, [])
  assert.deepEqual(setup.calls.map(call => call.url), ['/api/reports'])
  assert.deepEqual(JSON.parse(setup.calls[0].options.body), { ...fields, request_id: nonce })
})

test('lost and found forms attach photos only after the report ID is confirmed', async () => {
  const photos = [photo('item.jpeg', 'image/jpeg'), photo('detail.webp', 'image/webp')]
  for (const kind of ['lost', 'found']) {
    const setup = fixture(url => {
      if (url === '/api/reports') return json({ id }, 201)
      assert.deepEqual(setup.saved, [id])
      return json({ id: 'photo-fixture' }, 201)
    })
    await submitReportWithPhotos({ ...fields, kind }, nonce, photos, setup.session, setup.callbacks)
    assert.deepEqual(setup.calls.map(call => call.url), ['/api/reports', imageRoute, imageRoute])
    assert.equal(JSON.parse(setup.calls[0].options.body).kind, kind)
    for (const [index, selected] of photos.entries()) {
      const options = setup.calls[index + 1].options
      assert.equal(options.body, selected.file)
      assert.deepEqual(options.headers, { Authorization: 'Bearer firebase-fixture', 'Content-Type': selected.file.type })
    }
    assert.deepEqual(setup.progress, [{ current: 1, total: 2 }, { current: 2, total: 2 }])
    assert.deepEqual(setup.outcomes, [['item.jpeg', null], ['detail.webp', null]])
  }
})

test('invalid MIME types and images above 5 MiB fail before report creation', async () => {
  const setup = fixture(() => assert.fail('Invalid photos must not dispatch requests'))
  for (const selected of [photo('bad.svg', 'image/svg+xml'), photo('large.png', 'image/png', [new Uint8Array(5 * 1024 * 1024 + 1)])]) {
    await assert.rejects(submitReportWithPhotos(fields, nonce, [selected], setup.session, setup.callbacks), /JPEG, PNG or WebP|5 MiB/)
  }
  assert.deepEqual(setup.calls, [])
  assert.deepEqual(setup.saved, [])
})

test('a rejected report or a missing report ID prevents photo uploads', async () => {
  for (const response of [json({ message: 'Report unavailable.' }, 503), json({}, 201)]) {
    const setup = fixture(() => response)
    await assert.rejects(submitReportWithPhotos(fields, nonce, [photo('item.png')], setup.session, setup.callbacks),
      /Report unavailable|Could not confirm report submission/)
    assert.deepEqual(setup.calls.map(call => call.url), ['/api/reports'])
    assert.deepEqual(setup.saved, [])
  }
})

test('failed uploads keep the report saved and retry only the failed selections', async () => {
  let attempts = 0
  const photos = [photo('retry.png'), photo('success.png')]
  const setup = fixture((url, options) => {
    if (url === '/api/reports') return json({ id }, 201)
    if (options.body === photos[0].file && attempts++ === 0) return json({ message: 'Storage temporarily unavailable.' }, 503)
    return json({ id: 'photo-fixture' }, 201)
  })
  await submitReportWithPhotos(fields, nonce, photos, setup.session, setup.callbacks)
  assert.deepEqual(setup.saved, [id])
  assert.deepEqual(setup.outcomes, [['retry.png', 'Storage temporarily unavailable.'], ['success.png', null]])

  const failures = setup.outcomes.filter(([, error]) => error).map(([key]) => key)
  await attachReportPhotos(id, photos.filter(entry => failures.includes(entry.key)), setup.session, setup.callbacks)
  assert.deepEqual(setup.saved, [id])
  assert.deepEqual(setup.calls.map(call => call.url), ['/api/reports', imageRoute, imageRoute, imageRoute])
  assert.equal(setup.calls[3].options.body, photos[0].file)
  assert.deepEqual(setup.outcomes.at(-1), ['retry.png', null])
})

test('a session change during upload leaves a confirmed report and stops the remaining photos', async () => {
  const setup = fixture(url => {
    if (url === '/api/reports') return json({ id }, 201)
    setup.auth.abort()
    return json({ id: 'unconfirmed-photo' }, 201)
  })
  await submitReportWithPhotos(fields, nonce, [photo('first.png'), photo('second.png')], setup.session, setup.callbacks)
  assert.deepEqual(setup.saved, [id])
  assert.deepEqual(setup.calls.map(call => call.url), ['/api/reports', imageRoute])
  assert.deepEqual(setup.outcomes, [])
})
