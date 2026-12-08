import assert from 'node:assert/strict'
import { test } from 'node:test'
import { REPORT_IMAGE_DIRECT_THRESHOLD_BYTES } from '../shared/report-image.ts'
import { uploadReportPhoto } from '../src/reports/images.ts'

const reportId = '30000000-0000-8000-a000-000000000001'

test('uploads images above 3.5 MB up to 5 MiB via signed direct-to-Supabase upload flow', async () => {
  const calls = []
  const largeSize = REPORT_IMAGE_DIRECT_THRESHOLD_BYTES + 100_000
  const largeFile = new globalThis.File([new Uint8Array(largeSize)], 'large.jpg', { type: 'image/jpeg' })
  const auth = new globalThis.AbortController()
  const request = new globalThis.AbortController()

  await uploadReportPhoto(
    reportId,
    largeFile,
    { signal: auth.signal, isCurrent: () => true },
    async () => 'firebase-token',
    request.signal,
    async (url, options) => {
      calls.push({ url, options })
      if (url === `/api/reports/${reportId}/images/sign`) {
        return globalThis.Response.json({
          id: 'img-uuid',
          signedUrl: 'https://project.supabase.co/storage/v1/object/upload/sign/item-images/path?token=t1',
          objectPath: 'path',
        }, { status: 201 })
      }
      if (String(url).startsWith('https://project.supabase.co/')) {
        assert.equal(options.method, 'PUT')
        assert.equal(options.headers['Content-Type'], 'image/jpeg')
        assert.equal(options.headers['x-upsert'], 'false')
        assert.equal(options.body, largeFile)
        return new globalThis.Response(null, { status: 200 })
      }
      if (url === `/api/reports/${reportId}/images/finalize`) {
        assert.deepEqual(JSON.parse(options.body), { id: 'img-uuid' })
        return globalThis.Response.json({ id: 'img-uuid' }, { status: 201 })
      }
      return globalThis.Response.json({ message: 'Unexpected route' }, { status: 404 })
    },
  )

  assert.deepEqual(calls.map(c => c.url), [
    `/api/reports/${reportId}/images/sign`,
    'https://project.supabase.co/storage/v1/object/upload/sign/item-images/path?token=t1',
    `/api/reports/${reportId}/images/finalize`,
  ])
})

test('falls back to signed direct upload if direct POST returns HTTP 413 and rejects unsafe signed URLs', async () => {
  const file = new globalThis.File([new Uint8Array(1024)], 'photo.png', { type: 'image/png' })
  const auth = new globalThis.AbortController()
  const request = new globalThis.AbortController()
  const seen = []

  await uploadReportPhoto(
    reportId,
    file,
    { signal: auth.signal, isCurrent: () => true },
    async () => 'firebase-token',
    request.signal,
    async url => {
      seen.push(url)
      if (url === `/api/reports/${reportId}/images`) return new globalThis.Response(null, { status: 413 })
      if (url === `/api/reports/${reportId}/images/sign`) {
        return globalThis.Response.json({
          id: 'img-uuid',
          signedUrl: 'https://project.supabase.co/storage/v1/object/upload/sign/item-images/path?token=t1',
        }, { status: 201 })
      }
      if (String(url).startsWith('https://project.supabase.co/')) return new globalThis.Response(null, { status: 200 })
      return globalThis.Response.json({ id: 'img-uuid' }, { status: 201 })
    },
  )
  assert.equal(seen.length, 4)

  await assert.rejects(
    uploadReportPhoto(
      reportId,
      new globalThis.File([new Uint8Array(REPORT_IMAGE_DIRECT_THRESHOLD_BYTES + 1)], 'huge.png', { type: 'image/png' }),
      { signal: auth.signal, isCurrent: () => true },
      async () => 'firebase-token',
      request.signal,
      async () => globalThis.Response.json({
        id: 'img-uuid',
        signedUrl: 'http://evil.example.com/upload',
      }, { status: 201 }),
    ),
    /Could not prepare the upload/,
  )
})
