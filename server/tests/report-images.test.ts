import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { test } from 'node:test'
import sharp from 'sharp'
import { REPORT_IMAGE_MAX_BYTES, type ReportImageMime } from '../../shared/report-image.js'
import { createReportImageStore } from '../src/images/store.js'
import { createUploadReportImageHandler, type ImageReservation, type ReportImageStore } from '../src/images/upload.js'

const reportId = '30000000-0000-8000-a000-000000000001'
const pixels = { create: { width: 4, height: 4, channels: 3, background: 'green' } } as const
const picture = (format: 'jpeg' | 'png' | 'webp') => sharp(pixels).toFormat(format).toBuffer()

type Failure = 'upload' | 'ready' | 'ready-ack' | 'cleanup' | 'unknown-state' | 'public-bucket'

async function fixture(failure?: Failure) {
  const events: string[] = []
  const images = new Map<string, { row: ImageReservation; status: 'pending' | 'ready' | 'failed'; bytes?: Buffer }>()
  const store: ReportImageStore = {
    async ownsReport(uid, report) {
      events.push('owner')
      return uid === 'firebase-owner' && report === reportId
    },
    async assertPrivateBucket() {
      events.push('bucket')
      if (failure === 'public-bucket') throw new Error('Unexpected public bucket')
    },
    async reserve(row) {
      events.push('pending')
      images.set(row.id, { row, status: 'pending' })
    },
    async upload(row, bytes) {
      events.push('upload')
      const image = images.get(row.id)!
      assert.equal(image.status, 'pending')
      image.bytes = bytes
      if (failure === 'upload' || failure === 'cleanup') throw new Error('Private upstream error')
    },
    async markReady(row) {
      events.push('ready')
      if (failure === 'ready' || failure === 'unknown-state') throw new Error('Write unavailable')
      const image = images.get(row.id)!
      assert.ok(image.bytes)
      image.status = 'ready'
      if (failure === 'ready-ack') throw new Error('Lost response to committed metadata write')
      return true
    },
    async markFailed(row) {
      events.push('failed')
      if (failure === 'unknown-state') throw new Error('Write unavailable')
      const image = images.get(row.id)!
      if (image.status !== 'pending') return false
      image.status = 'failed'
      return true
    },
    async readStatus(row) { return images.get(row.id)?.status },
    async removeObject(row) {
      events.push('delete')
      const image = images.get(row.id)!
      assert.equal(image.status, 'failed')
      if (failure === 'cleanup') throw new Error('Cleanup temporarily unavailable')
      delete image.bytes
    },
  }
  const server = createServer(createUploadReportImageHandler({
    async verifyIdToken(token, checkRevoked) {
      events.push('verify')
      assert.equal(checkRevoked, true)
      if (token === 'revoked') throw Object.assign(new Error('Private detail'), { code: 'auth/id-token-revoked' })
      return { uid: token === 'other' ? 'firebase-other' : 'firebase-owner', role: token === 'unready' ? undefined : 'authenticated' }
    },
    async getUser(uid) {
      return { disabled: false, customClaims: { role: uid === 'firebase-owner' || uid === 'firebase-other' ? 'authenticated' : undefined } }
    },
  }, store))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/api/reports/${reportId}/images`
  return { server, events, images, url, send: (bytes: Buffer, mime: string, token: string | null = 'owner') => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': mime, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: new Uint8Array(bytes),
  }) }
}

test('uploads JPEG, PNG and WebP with unique report paths, metadata stripping and confirmed ready state', async t => {
  const { server, send, events, images } = await fixture()
  t.after(() => server.close())
  const jpeg = await sharp(pixels).jpeg().withExif({ IFD0: { Artist: 'Private fixture author' } }).toBuffer()
  assert.ok((await sharp(jpeg).metadata()).exif)
  for (const format of ['jpeg', 'png', 'webp'] as const) {
    const mime = `image/${format}` as ReportImageMime
    const uploaded = await send(format === 'jpeg' ? jpeg : await picture(format), mime)
    assert.equal(uploaded.status, 201)
    assert.equal(uploaded.headers.get('cache-control'), 'no-store')
    const { id, ...extra } = await uploaded.json()
    assert.deepEqual(extra, {})
    assert.match(id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
    const image = images.get(id)!
    assert.deepEqual(image.row, {
      id, report_id: reportId, object_path: `${reportId}/${id}`, content_type: mime, byte_size: image.bytes!.length,
    })
    assert.equal(image.status, 'ready')
    assert.equal((await sharp(image.bytes!).metadata()).format, format)
    assert.equal((await sharp(image.bytes!).metadata()).exif, undefined)
  }
  assert.equal(images.size, 3)
  assert.deepEqual(events, Array(3).fill(['verify', 'owner', 'bucket', 'pending', 'upload', 'ready']).flat())
})

test('rejects unsupported MIME, spoofed MIME, corrupt image bytes, and oversized bodies before reserving anything', async t => {
  const { server, send, images, url } = await fixture()
  t.after(() => server.close())
  const jpeg = await picture('jpeg')
  for (const [bytes, mime, status] of [
    [jpeg, 'image/gif', 415],
    [jpeg, 'image/png', 415],
    [jpeg.subarray(0, 12), 'image/jpeg', 422],
    [Buffer.alloc(REPORT_IMAGE_MAX_BYTES + 1), 'image/jpeg', 413],
  ] as const) {
    const response = await send(bytes, mime)
    assert.equal(response.status, status)
    await response.text()
  }

  const streamed = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(url, { method: 'POST', headers: {
      Authorization: 'Bearer owner', 'Content-Type': 'image/jpeg',
    } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)) })
    request.on('error', reject)
    request.write(Buffer.alloc(REPORT_IMAGE_MAX_BYTES))
    request.end(Buffer.from([0]))
  })
  assert.equal(streamed, 413)
  assert.equal(images.size, 0)
})

test('rejects unauthenticated, revoked, unready and cross-user upload requests', async t => {
  const { server, send, images, events } = await fixture()
  t.after(() => server.close())
  const bytes = await picture('png')
  for (const [token, status] of [[null, 401], ['revoked', 401], ['unready', 403], ['other', 404]] as const) {
    const response = await send(bytes, 'image/png', token)
    assert.equal(response.status, status)
    assert.doesNotMatch(await response.text(), /Private detail/)
  }
  assert.equal(images.size, 0)
  assert.deepEqual(events, ['verify', 'verify', 'verify', 'owner'])
})

test('refuses a nonprivate bucket before reserving or writing bytes', async t => {
  const { server, send, images, events } = await fixture('public-bucket')
  t.after(() => server.close())
  const result = await send(await picture('png'), 'image/png')
  assert.equal(result.status, 503)
  await result.text()
  assert.deepEqual(events, ['verify', 'owner', 'bucket'])
  assert.equal(images.size, 0)
})

for (const failure of ['upload', 'ready', 'cleanup', 'unknown-state', 'ready-ack'] as const) {
  test(`preserves safe metadata and object state when ${failure} fails`, async t => {
    const { server, send, images, events } = await fixture(failure)
    t.after(() => server.close())
    const response = await send(await picture('webp'), 'image/webp')
    assert.equal(response.status, failure === 'ready-ack' ? 201 : 503)
    assert.doesNotMatch(await response.text(), /Private upstream error/)
    const [image] = images.values()
    assert.equal(image.status, failure === 'ready-ack' ? 'ready' : failure === 'unknown-state' ? 'pending' : 'failed')
    assert.equal(Boolean(image.bytes), ['ready-ack', 'unknown-state', 'cleanup'].includes(failure))
    assert.equal(events.includes('delete'), !['ready-ack', 'unknown-state'].includes(failure))
  })
}

test('uses an owner-scoped lookup and conditional metadata transitions in the Supabase adapter', async () => {
  const image: ImageReservation = {
    id: 'image-id', report_id: reportId, object_path: `${reportId}/image-id`, content_type: 'image/png', byte_size: 3,
  }
  const calls: Array<{ url: URL; options: RequestInit }> = []
  const store = createReportImageStore('https://project.example.test', 'sb_secret_fixture', async (url, options) => {
    assert.ok(url instanceof URL && options)
    calls.push({ url, options })
    if (url.pathname.endsWith('/reports')) return Response.json([{ id: reportId }])
    if (url.pathname.endsWith('/bucket/item-images')) return Response.json({ id: 'item-images', public: false })
    if (options.method === 'PATCH') return Response.json([{ id: image.id }])
    return new Response(null, { status: 200 })
  })
  assert.equal(await store.ownsReport('firebase-owner', reportId), true)
  await store.assertPrivateBucket()
  await store.reserve(image)
  await store.upload(image, Buffer.from([1, 2, 3]))
  assert.equal(await store.markReady(image), true)
  assert.equal(await store.markFailed(image), true)
  await store.removeObject(image)
  assert.equal(calls[0].url.searchParams.get('reporter_uid'), 'eq.firebase-owner')
  assert.equal(calls[0].url.searchParams.get('id'), 'eq.' + reportId)
  assert.equal(JSON.parse(String(calls[2].options.body)).status, 'pending')
  assert.equal(calls[3].url.pathname, '/storage/v1/object/item-images/' + image.object_path)
  assert.equal(new Headers(calls[3].options.headers).get('x-upsert'), 'false')
  assert.deepEqual(calls.slice(4, 6).map(call => call.url.searchParams.get('status')), ['eq.pending', 'eq.pending'])
  assert.equal(JSON.parse(String(calls[5].options.body)).ready_at, null)
  assert.deepEqual(JSON.parse(String(calls[6].options.body)), { prefixes: [image.object_path] })
  assert.ok(calls.every(call => new Headers(call.options.headers).has('apikey') && call.options.redirect === 'error'))
})
