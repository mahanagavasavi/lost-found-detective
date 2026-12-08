import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createSupabaseBootstrap } from '../src/auth/supabase-bootstrap.ts'
import { createFirebaseSupabaseClient } from '../src/supabase/client.ts'
import { validateBrowserSupabaseKey, validateBrowserSupabaseUrl } from '../src/supabase/config.ts'
import { loadReports } from '../src/reports/data.ts'
import { imageFileError, listReportPhotos, downloadReportPhoto, uploadReportPhoto } from '../src/reports/images.ts'

const project = 'https://project.example.test'
const publishable = 'sb_publishable_fixture_key'
const token = claims => ['eyJhbGciOiJSUzI1NiJ9', globalThis.btoa(JSON.stringify(claims)).replace(/=+$/, ''), 'signature'].join('.')

function deferred() {
  let resolve
  const promise = new Promise(yes => { resolve = yes })
  return { promise, resolve }
}

const response = () => new globalThis.Response('[]', { headers: { 'Content-Type': 'application/json' } })

test('submits a photo only through the trusted endpoint and fences session changes', { timeout: 2000 }, async t => {
  const { bootstrap, setUser, currentUser } = fixture()
  t.after(bootstrap.dispose)
  setUser(currentUser())
  await waitFor(bootstrap, 'ready')
  const { access, getAccessToken } = bootstrap.getSnapshot()
  const photo = new globalThis.File(['fixture'], 'private-filename.png', { type: 'image/png' })
  const signal = new globalThis.AbortController().signal
  assert.equal(imageFileError({ type: 'image/jpeg', size: 5 * 1024 * 1024 }), null)
  assert.match(imageFileError({ type: 'image/jpeg', size: 5 * 1024 * 1024 + 1 }), /5 MiB/)
  assert.match(imageFileError({ type: 'image/svg+xml', size: 1 }), /JPEG, PNG or WebP/)

  let sends = 0
  await uploadReportPhoto('report-id', photo, access, getAccessToken, signal, async (url, options) => {
    sends++
    assert.equal(url, '/api/reports/report-id/images')
    assert.equal(options.method, 'POST')
    assert.equal(options.body, photo)
    assert.deepEqual(options.headers, {
      Authorization: 'Bearer ' + token(currentUser().claims), 'Content-Type': 'image/png',
    })
    return new globalThis.Response(null, { status: 201 })
  })
  await assert.rejects(uploadReportPhoto('report-id', photo, access, async () => {
    const credential = await getAccessToken()
    bootstrap.clear()
    return credential
  }, signal, async () => { sends++; return response() }))
  assert.equal(sends, 1)
})

test('loads only ready image metadata and downloads through the Firebase-authenticated Storage client', { timeout: 2000 }, async t => {
  const { bootstrap, setUser, currentUser } = fixture()
  t.after(bootstrap.dispose)
  setUser(currentUser())
  await waitFor(bootstrap, 'ready')
  const signal = new globalThis.AbortController().signal
  const requests = []
  const client = makeClient(bootstrap, async (input, options) => {
    const url = new globalThis.URL(String(input))
    requests.push(url)
    const headers = new globalThis.Headers(options.headers)
    assert.equal(headers.get('Authorization'), 'Bearer ' + token(currentUser().claims))
    if (url.pathname === '/rest/v1/report_images') {
      return globalThis.Response.json([{ id: 'photo', object_path: 'owned-report/photo' }])
    }
    if (url.pathname.endsWith('/owned-report/photo')) {
      return new globalThis.Response('fixture bytes', { headers: { 'Content-Type': 'image/png' } })
    }
    return globalThis.Response.json({ message: 'Object not found' }, { status: 404 })
  })
  const images = await listReportPhotos(client, 'owned-report', signal)
  assert.equal(requests[0].searchParams.get('report_id'), 'eq.owned-report')
  assert.equal(requests[0].searchParams.get('status'), 'eq.ready')
  assert.equal(requests[0].searchParams.get('select'), 'id,object_path')
  assert.equal(await (await downloadReportPhoto(client, images[0].object_path, signal)).text(), 'fixture bytes')
  assert.equal(requests[1].pathname, '/storage/v1/object/item-images/owned-report/photo')
  await assert.rejects(downloadReportPhoto(client, 'other-report/photo', signal), /Could not open this photo/)
  bootstrap.clear()
  await assert.rejects(downloadReportPhoto(client, 'owned-report/photo', signal))
  assert.equal(requests.length, 3)
})

test('lists reports using only browser-readable columns and blocks a stale session', { timeout: 2000 }, async t => {
  const { bootstrap, setUser, currentUser } = fixture()
  t.after(bootstrap.dispose)
  setUser(currentUser())
  await waitFor(bootstrap, 'ready')
  const requests = []
  const rows = [{ id: 'found-report', kind: 'found' }, { id: 'lost-report', kind: 'lost' }]
  const client = makeClient(bootstrap, async (input, options) => {
    requests.push(new globalThis.URL(String(input)))
    assert.equal(new globalThis.Headers(options.headers).get('Authorization'), 'Bearer ' + token(currentUser().claims))
    return new globalThis.Response(JSON.stringify(rows), { headers: { 'Content-Type': 'application/json' } })
  })
  assert.deepEqual(await loadReports(client, 2, 1), { reports: [rows[0]], hasNext: true })
  const [request] = requests
  assert.equal(request.pathname, '/rest/v1/reports')
  assert.equal(request.searchParams.get('select'), 'id,kind,status,title,category,city,state_or_union_territory,occurrence_date')
  assert.equal(request.searchParams.get('order'), 'created_at.desc,id.desc')
  assert.equal(request.searchParams.get('offset'), '2')
  assert.equal(request.searchParams.get('limit'), '2')
  bootstrap.clear()
  await assert.rejects(loadReports(client, 0, 2), /Could not load your reports/)
  assert.equal(requests.length, 1)
})

function user(sub) {
  return {
    claims: { sub, role: 'authenticated' },
    async getIdTokenResult() {
      return { token: token(this.claims), claims: this.claims }
    },
  }
}

function fixture() {
  let currentUser = user('test-owner')
  const bootstrap = createSupabaseBootstrap(() => currentUser, async () => ({ status: 204 }))
  return {
    bootstrap,
    setUser(next) { currentUser = next; bootstrap.setUser(next) },
    currentUser: () => currentUser,
  }
}

function waitFor(bootstrap, status) {
  if (bootstrap.getSnapshot().state.status === status) return Promise.resolve()
  return new Promise(resolve => {
    const unsubscribe = bootstrap.subscribe(() => {
      if (bootstrap.getSnapshot().state.status !== status) return
      unsubscribe()
      resolve()
    })
  })
}

function makeClient(bootstrap, send, key = publishable) {
  const { access, getAccessToken } = bootstrap.getSnapshot()
  assert.ok(access)
  return createFirebaseSupabaseClient(project, key, access, getAccessToken, send)
}

test('accepts browser keys and rejects privileged or malformed keys', () => {
  assert.equal(validateBrowserSupabaseKey(publishable), publishable)
  const legacyAnon = token({ role: 'anon' })
  assert.equal(validateBrowserSupabaseKey(legacyAnon), legacyAnon)
  for (const key of ['sb_secret_fixture', token({ role: 'service_role' }), 'unknown']) {
    assert.throws(() => validateBrowserSupabaseKey(key), /publishable or legacy anon key/)
  }
  assert.equal(validateBrowserSupabaseUrl('http://127.0.0.1:54321/'), 'http://127.0.0.1:54321')
  assert.throws(() => validateBrowserSupabaseUrl('http://project.example.test'), /project origin/)
  assert.throws(() => validateBrowserSupabaseUrl('https://user:pass@project.example.test'), /project origin/)
})

test('no client is available during pending or failed bootstrap', { timeout: 2000 }, async t => {
  const request = deferred()
  const signedIn = user('test-owner')
  const bootstrap = createSupabaseBootstrap(() => signedIn, () => request.promise)
  t.after(bootstrap.dispose)
  assert.equal(bootstrap.getSnapshot().access, null)
  bootstrap.setUser(signedIn)
  assert.equal(bootstrap.getSnapshot().state.status, 'pending')
  assert.equal(bootstrap.getSnapshot().access, null)
  await assert.rejects(bootstrap.getSnapshot().getAccessToken, /not ready/)

  request.resolve({ status: 503 })
  await waitFor(bootstrap, 'error')
  assert.equal(bootstrap.getSnapshot().access, null)
  await assert.rejects(bootstrap.getSnapshot().getAccessToken, /not ready/)
})

test('fetches a current Firebase token for each Data API request, even with a legacy anon key', { timeout: 2000 }, async t => {
  const { bootstrap, setUser, currentUser } = fixture()
  t.after(bootstrap.dispose)
  setUser(currentUser())
  await waitFor(bootstrap, 'ready')
  const sent = []
  const legacyAnon = token({ role: 'anon' })
  const client = makeClient(bootstrap, async (url, options) => {
    sent.push({ url: String(url), headers: new globalThis.Headers(options.headers), redirect: options.redirect })
    return response()
  }, legacyAnon)
  const firstToken = token(currentUser().claims)
  const first = await client.from('profiles').select('firebase_uid')
    .setHeader('Authorization', 'Bearer caller-override').setHeader('apikey', 'caller-override')
  assert.equal(first.error, null)

  currentUser().claims = { ...currentUser().claims, renewed: true }
  const second = await client.from('profiles').select('firebase_uid')
  assert.equal(second.error, null)
  assert.equal(sent.length, 2)
  assert.equal(sent[0].headers.get('Authorization'), 'Bearer ' + firstToken)
  assert.equal(sent[1].headers.get('Authorization'), 'Bearer ' + token(currentUser().claims))
  assert.ok(sent.every(request => request.url.startsWith(project + '/rest/v1/') &&
    request.headers.get('apikey') === legacyAnon && request.redirect === 'error'))
})

for (const reason of ['retry', 'logout', 'account switch', 'role loss']) {
  test(`retained clients cannot dispatch after ${reason}`, { timeout: 2000 }, async t => {
    const { bootstrap, setUser, currentUser } = fixture()
    t.after(bootstrap.dispose)
    setUser(currentUser())
    await waitFor(bootstrap, 'ready')
    let requests = 0
    const client = makeClient(bootstrap, async () => { requests++; return response() })
    await setImmediate()

    switch (reason) {
      case 'retry': bootstrap.retry(); break
      case 'logout': bootstrap.clear(); break
      case 'account switch': setUser(user('other-owner')); break
      case 'role loss': currentUser().claims = { sub: 'test-owner' }; break
    }

    await assert.rejects(async () => client.from('profiles').select('firebase_uid').throwOnError(), /not ready|role is unavailable/)
    assert.equal(requests, 0)
    if (reason === 'role loss') assert.equal(bootstrap.getSnapshot().state.status, 'error')
  })
}

test('cancels an in-flight Data API request on session invalidation', { timeout: 2000 }, async t => {
  const { bootstrap, setUser, currentUser } = fixture()
  t.after(bootstrap.dispose)
  setUser(currentUser())
  await waitFor(bootstrap, 'ready')
  const dispatch = deferred()
  const client = makeClient(bootstrap, (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    dispatch.resolve(signal)
  }))
  const result = Promise.resolve(client.from('profiles').select('firebase_uid').throwOnError())
  const signal = await dispatch.promise
  bootstrap.clear()
  await assert.rejects(result)
  assert.equal(signal.aborted, true)
})

test('never falls back to the project key when the token getter returns no token', { timeout: 2000 }, async t => {
  const { bootstrap, setUser, currentUser } = fixture()
  t.after(bootstrap.dispose)
  setUser(currentUser())
  await waitFor(bootstrap, 'ready')
  let tokenReads = 0
  let requests = 0
  const { access, getAccessToken } = bootstrap.getSnapshot()
  const client = createFirebaseSupabaseClient(project, publishable, access, async () => {
    // The SDK first asks for a token to initialize its local Realtime state.
    return ++tokenReads === 1 ? getAccessToken() : ''
  }, async () => { requests++; return response() })
  await assert.rejects(async () => client.from('profiles').select('firebase_uid').throwOnError(), /did not supply a user token/)
  assert.equal(requests, 0)
})
