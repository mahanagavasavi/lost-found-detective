import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import sharp from 'sharp'
import { REPORT_IMAGE_MAX_BYTES } from '../../shared/report-image.js'
import { createApp } from '../src/app.js'
import { buildAllowedOrigins } from '../src/cors.js'
import { initializeFirebaseAdmin, parseFirebaseServiceAccount } from '../src/firebase-admin.js'
import { createReportImageStore } from '../src/images/store.js'
import { createUploadReportImageHandler, type ImageReservation, type ReportImageStore } from '../src/images/upload.js'

const reportId = '30000000-0000-8000-a000-000000000001'
const pixels = { create: { width: 4, height: 4, channels: 3, background: 'blue' } } as const

test('parses raw and base64 Firebase service account JSON and enforces production credentials', () => {
  const sample = {
    project_id: 'lost-found-detective',
    client_email: 'firebase-adminsdk@lost-found-detective.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBg==\\n-----END PRIVATE KEY-----\\n',
  }
  const parsed = parseFirebaseServiceAccount(JSON.stringify(sample), 'lost-found-detective')
  assert.equal(parsed.projectId, 'lost-found-detective')
  assert.equal(parsed.clientEmail, sample.client_email)
  assert.ok(parsed.privateKey.includes('\nMIIEvQIBADANBg==\n'))

  const b64 = Buffer.from(JSON.stringify(sample), 'utf8').toString('base64')
  assert.equal(parseFirebaseServiceAccount(b64, 'lost-found-detective').clientEmail, sample.client_email)

  for (const invalid of [
    '',
    'not-json',
    '[]',
    JSON.stringify({ ...sample, project_id: 'other-project' }),
    JSON.stringify({ ...sample, client_email: 'invalid' }),
    JSON.stringify({ ...sample, private_key: 'SECRET_RAW_KEY_NOT_PEM' }),
  ]) {
    assert.throws(() => parseFirebaseServiceAccount(invalid, 'lost-found-detective'), error => {
      assert.ok(error instanceof Error)
      assert.doesNotMatch(error.message, /SECRET_RAW_KEY/)
      return true
    })
  }

  assert.throws(
    () => initializeFirebaseAdmin({ VERCEL: '1', FIREBASE_PROJECT_ID: 'lost-found-detective' }),
    /FIREBASE_SERVICE_ACCOUNT_JSON must be configured in production/,
  )
})

test('CORS allows configured origins and same-host requests while rejecting untrusted origins', async t => {
  const origins = buildAllowedOrigins({
    VERCEL_ENV: 'production',
    VERCEL_URL: 'preview-abc.vercel.app',
    VERCEL_PROJECT_PRODUCTION_URL: 'lost-found.example.com',
    ALLOWED_ORIGINS: 'https://custom.example.com',
  })
  assert.ok(origins.has('https://preview-abc.vercel.app'))
  assert.ok(origins.has('https://lost-found.example.com'))
  assert.ok(origins.has('https://custom.example.com'))
  assert.equal(origins.has('http://localhost:5173'), false)

  const { handler } = createApp({
    env: {
      SUPABASE_URL: 'https://project.supabase.co',
      SUPABASE_SECRET_KEY: 'sb_secret_fixture',
      ALLOWED_ORIGINS: 'https://app.example.com',
      VERCEL_ENV: 'production',
    },
    auth: {
      async verifyIdToken() { return { uid: 'u1', role: 'authenticated' } },
      async getUser() { return { disabled: false, customClaims: { role: 'authenticated' } } },
      async setCustomUserClaims() {},
    },
  })

  const server = createServer((req, res) => { void handler(req, res) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}`

  const allowedPreflight = await fetch(`${base}/api/health`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://app.example.com' },
  })
  assert.equal(allowedPreflight.status, 204)
  assert.equal(allowedPreflight.headers.get('access-control-allow-origin'), 'https://app.example.com')
  assert.equal(allowedPreflight.headers.get('vary'), 'Origin')

  const blockedPreflight = await fetch(`${base}/api/health`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example.net' },
  })
  assert.equal(blockedPreflight.status, 403)

  const blockedGet = await fetch(`${base}/api/health`, {
    headers: { Origin: 'https://evil.example.net' },
  })
  assert.equal(blockedGet.status, 403)

  const sameHost = await fetch(`${base}/api/health`, {
    headers: { Origin: base },
  })
  assert.equal(sameHost.status, 200)
  assert.equal(sameHost.headers.get('access-control-allow-origin'), base)
})

test('app serves health check, cron endpoint, and preserves API routes cleanly', async t => {
  let scans = 0
  const { handler } = createApp({
    env: {
      SUPABASE_URL: 'https://project.supabase.co',
      SUPABASE_SECRET_KEY: 'sb_secret_fixture',
      GEMINI_API_KEY: 'gemini-fixture',
      CRON_SECRET: 'cron-secret-fixture',
    },
    auth: {
      async verifyIdToken() { return { uid: 'u1', role: 'authenticated' } },
      async getUser() { return { disabled: false, customClaims: { role: 'authenticated' } } },
      async setCustomUserClaims() {},
    },
    matchStore: {
      claim: async () => { scans++; return undefined },
      finish: async () => {},
      getReport: async () => undefined,
      candidates: async () => [],
      photo: async () => null,
      existing: async () => undefined,
      save: async () => {},
      list: async () => [],
      respond: async () => false,
    },
    analyzePair: async () => ({
      reasoning: 'insufficient',
      similarities: [],
      missing_information: [],
      confidence: 0,
    }),
  })

  const server = createServer((req, res) => { void handler(req, res) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}`

  const health = await fetch(`${base}/api/health`)
  assert.equal(health.status, 200)
  const healthText = await health.text()
  assert.doesNotMatch(healthText, /sb_secret|gemini-fixture|cron-secret/)
  assert.deepEqual(JSON.parse(healthText), {
    ok: true,
    service: 'lost-found-detective-api',
    checks: {
      firebaseConfigured: true,
      supabaseConfigured: true,
      matchingEnabled: true,
      verificationEnabled: true,
    },
  })

  assert.equal((await fetch(`${base}/api/cron/match-scan`)).status, 401)
  assert.equal((await fetch(`${base}/api/cron/match-scan`, {
    headers: { Authorization: 'Bearer wrong' },
  })).status, 401)
  const cronOk = await fetch(`${base}/api/cron/match-scan`, {
    headers: { Authorization: 'Bearer cron-secret-fixture' },
  })
  assert.equal(cronOk.status, 200)
  assert.equal(scans, 3)

  // Degraded health check when Supabase secret is absent
  const degraded = createApp({
    env: {},
    auth: {
      async verifyIdToken() { return { uid: 'u1', role: 'authenticated' } },
      async getUser() { return { disabled: false, customClaims: { role: 'authenticated' } } },
      async setCustomUserClaims() {},
    },
  })
  const degradedServer = createServer((req, res) => { void degraded.handler(req, res) })
  degradedServer.listen(0, '127.0.0.1')
  await once(degradedServer, 'listening')
  t.after(() => degradedServer.close())
  const dAddr = degradedServer.address()
  assert.ok(dAddr && typeof dAddr === 'object')
  const degradedHealth = await fetch(`http://127.0.0.1:${dAddr.port}/api/health`)
  assert.equal(degradedHealth.status, 503)
  assert.equal((await degradedHealth.json()).ok, false)
})

test('signed direct-to-Supabase image upload reserves, validates, strips EXIF, and cleans up invalid files', async t => {
  const objects = new Map<string, Buffer>()
  const reservations = new Map<string, { row: ImageReservation; status: 'pending' | 'ready' | 'failed' }>()

  const store: ReportImageStore = {
    ownsReport: async (uid, rid) => uid === 'owner' && rid === reportId,
    assertPrivateBucket: async () => {},
    reserve: async row => { reservations.set(row.id, { row: { ...row }, status: 'pending' }) },
    upload: async () => {},
    createSignedUploadUrl: async row => ({
      signedUrl: `https://project.supabase.co/storage/v1/object/upload/sign/item-images/${row.object_path}?token=signed-fixture`,
    }),
    readPendingReservation: async (id, rid) => {
      const entry = reservations.get(id)
      if (!entry || entry.row.report_id !== rid || entry.status !== 'pending') return undefined
      return entry.row
    },
    downloadObject: async row => {
      const bytes = objects.get(row.object_path)
      if (!bytes) throw new Error('Missing object')
      return bytes
    },
    replaceObject: async (row, bytes) => { objects.set(row.object_path, bytes) },
    markReady: async (row, finalByteSize) => {
      const entry = reservations.get(row.id)
      if (!entry || entry.status !== 'pending') return false
      entry.status = 'ready'
      if (typeof finalByteSize === 'number') entry.row.byte_size = finalByteSize
      return true
    },
    markFailed: async row => {
      const entry = reservations.get(row.id)
      if (!entry || entry.status !== 'pending') return false
      entry.status = 'failed'
      return true
    },
    readStatus: async row => reservations.get(row.id)?.status,
    removeObject: async row => { objects.delete(row.object_path) },
  }

  const handler = createUploadReportImageHandler({
    async verifyIdToken(token) {
      if (token === 'other') return { uid: 'other', role: 'authenticated' }
      return { uid: 'owner', role: 'authenticated' }
    },
    async getUser() { return { disabled: false, customClaims: { role: 'authenticated' } } },
  }, store)

  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}/api/reports/${reportId}/images`

  // Rejects > 5 MiB or unauthorized sign requests
  const tooLarge = await fetch(`${base}/sign`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ contentType: 'image/jpeg', byteSize: REPORT_IMAGE_MAX_BYTES + 1 }),
  })
  assert.equal(tooLarge.status, 413)

  const outsider = await fetch(`${base}/sign`, {
    method: 'POST',
    headers: { Authorization: 'Bearer other', 'Content-Type': 'application/json' },
    body: JSON.stringify({ contentType: 'image/jpeg', byteSize: 4_800_000 }),
  })
  assert.equal(outsider.status, 404)

  // Valid sign + direct upload simulation + finalize strips EXIF and marks ready
  const signRes = await fetch(`${base}/sign`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ contentType: 'image/jpeg', byteSize: 4_800_000 }),
  })
  assert.equal(signRes.status, 201)
  const signed = await signRes.json()
  assert.match(signed.signedUrl, /^https:\/\/project\.supabase\.co\/storage\/v1\/object\/upload\/sign\/item-images\//)

  const jpegWithExif = await sharp(pixels).jpeg().withExif({ IFD0: { Artist: 'EXIF SECRET' } }).toBuffer()
  objects.set(signed.objectPath, jpegWithExif)

  const finRes = await fetch(`${base}/finalize`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: signed.id }),
  })
  assert.equal(finRes.status, 201)
  assert.equal(reservations.get(signed.id)?.status, 'ready')
  assert.equal((await sharp(objects.get(signed.objectPath)!).metadata()).exif, undefined)

  // Spoofed/corrupt uploaded bytes fail finalization and are deleted
  const badSignRes = await fetch(`${base}/sign`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ contentType: 'image/png', byteSize: 4_800_000 }),
  })
  const badSigned = await badSignRes.json()
  objects.set(badSigned.objectPath, Buffer.from('not-a-png'))
  const badFinRes = await fetch(`${base}/finalize`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: badSigned.id }),
  })
  assert.equal(badFinRes.status, 415)
  assert.equal(reservations.get(badSigned.id)?.status, 'failed')
  assert.equal(objects.has(badSigned.objectPath), false)
})

test('createReportImageStore signed upload methods target Supabase Storage signed-upload REST endpoints', async () => {
  const image: ImageReservation = {
    id: 'img-1', report_id: reportId, object_path: `${reportId}/img-1`, content_type: 'image/png', byte_size: 4_800_000,
  }
  const calls: string[] = []
  const store = createReportImageStore('https://project.supabase.co', 'sb_secret_fixture', async input => {
    const url = String(input)
    calls.push(url)
    if (url.includes('/object/upload/sign/')) {
      return Response.json({ url: `/object/upload/sign/item-images/${image.object_path}?token=abc` })
    }
    if (url.includes('/rest/v1/report_images?select=')) {
      return Response.json([image])
    }
    if (url.includes('/storage/v1/object/authenticated/')) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
    }
    return new Response(null, { status: 200 })
  })
  const signed = await store.createSignedUploadUrl!(image)
  assert.equal(signed.signedUrl, `https://project.supabase.co/storage/v1/object/upload/sign/item-images/${image.object_path}?token=abc`)
  assert.deepEqual(await store.readPendingReservation!(image.id, reportId), image)
  assert.deepEqual(await store.downloadObject!(image), Buffer.from([1, 2, 3]))
  await store.replaceObject!(image, Buffer.from([4, 5]))
  assert.equal(calls.length, 4)
})

test('vercel.json configures single-project API rewrites, SPA fallback, and gitignore excludes secrets', () => {
  const vercel = JSON.parse(readFileSync(new URL('../../../../vercel.json', import.meta.url), 'utf8'))
  assert.equal(vercel.outputDirectory, 'dist')
  assert.deepEqual(vercel.rewrites, [
    { source: '/api/(.*)', destination: '/api/index' },
    { source: '/((?!api/).*)', destination: '/index.html' },
  ])
  const gitignore = readFileSync(new URL('../../../../.gitignore', import.meta.url), 'utf8')
  for (const pattern of ['.env', '*service-account*.json', '*firebase-adminsdk*.json', '*.pem', '*.key']) {
    assert.ok(gitignore.includes(pattern), `Missing ${pattern} in .gitignore`)
  }
})
