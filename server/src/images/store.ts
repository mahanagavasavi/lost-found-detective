import { REPORT_IMAGE_BUCKET, REPORT_IMAGE_MAX_BYTES, type ReportImageMime } from '../../../shared/report-image.js'
import type { ImageReservation, ReportImageStore } from './upload.js'

export function createReportImageStore(projectUrl?: string, projectKey?: string, send = fetch): ReportImageStore {
  const table = '/rest/v1/report_images'
  const objects = '/storage/v1/object/' + REPORT_IMAGE_BUCKET

  function resolveProjectUrl() {
    const key = projectKey?.trim()
    if (!projectUrl || !key?.startsWith('sb_secret_')) throw new Error('Image storage is unavailable.')
    const project = new URL(projectUrl)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(project.hostname)
    if ((project.protocol !== 'https:' && !(local && project.protocol === 'http:'))
      || project.username || project.password || project.pathname !== '/' || project.search || project.hash) {
      throw new Error('Image storage is unavailable.')
    }
    return { project, key }
  }

  async function request(path: string, method: string, params?: Record<string, string>, body?: BodyInit, extra?: HeadersInit) {
    const { project, key } = resolveProjectUrl()
    const endpoint = new URL(path, project)
    if (params) endpoint.search = new URLSearchParams(params).toString()
    const headers = new Headers(extra)
    headers.set('apikey', key)
    const response = await send(endpoint, {
      method, headers, body, redirect: 'error', signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Image storage is unavailable.')
    }
    return response
  }

  async function transition(image: ImageReservation, status: 'ready' | 'failed', finalByteSize?: number) {
    const patch: Record<string, unknown> = {
      status,
      ready_at: status === 'ready' ? new Date().toISOString() : null,
    }
    if (status === 'ready' && typeof finalByteSize === 'number') {
      patch.byte_size = finalByteSize
    }
    const response = await request(table, 'PATCH', {
      id: `eq.${image.id}`, report_id: `eq.${image.report_id}`, status: 'eq.pending', select: 'id',
    }, JSON.stringify(patch), { 'Content-Type': 'application/json', Prefer: 'return=representation' })
    const rows: Array<{ id: string }> = await response.json()
    return rows.length === 1 && rows[0].id === image.id
  }

  return {
    async ownsReport(uid, reportId) {
      const response = await request('/rest/v1/reports', 'GET', {
        select: 'id', id: `eq.${reportId}`, reporter_uid: `eq.${uid}`, limit: '1',
      })
      const rows: Array<{ id: string }> = await response.json()
      return rows.length === 1 && rows[0].id === reportId
    },
    async assertPrivateBucket() {
      const response = await request('/storage/v1/bucket/' + REPORT_IMAGE_BUCKET, 'GET')
      const bucket = await response.json()
      if (bucket.id !== REPORT_IMAGE_BUCKET || bucket.public !== false) throw new Error('Image bucket must be private.')
    },
    async reserve(image) {
      const response = await request(table, 'POST', undefined, JSON.stringify({ ...image, status: 'pending' }),
        { 'Content-Type': 'application/json', Prefer: 'return=minimal' })
      await response.body?.cancel()
    },
    async upload(image, bytes) {
      const response = await request(objects + '/' + image.object_path, 'POST', undefined,
        new Uint8Array(bytes), { 'Content-Type': image.content_type, 'x-upsert': 'false' })
      await response.body?.cancel()
    },
    async createSignedUploadUrl(image) {
      const { project } = resolveProjectUrl()
      const response = await request('/storage/v1/object/upload/sign/' + REPORT_IMAGE_BUCKET + '/' + image.object_path,
        'POST', undefined, '{}', { 'Content-Type': 'application/json', 'x-upsert': 'false' })
      const payload = await response.json() as { url?: unknown }
      if (typeof payload?.url !== 'string' || !payload.url) {
        throw new Error('Could not create signed upload URL.')
      }
      const normalizedPath = payload.url.startsWith('/storage/v1/')
        ? payload.url
        : '/storage/v1' + (payload.url.startsWith('/') ? payload.url : '/' + payload.url)
      return { signedUrl: new URL(normalizedPath, project).toString() }
    },
    async readPendingReservation(imageId, reportId) {
      const response = await request(table, 'GET', {
        select: 'id,report_id,object_path,content_type,byte_size',
        id: `eq.${imageId}`,
        report_id: `eq.${reportId}`,
        status: 'eq.pending',
        limit: '1',
      })
      const rows: Array<{
        id: string
        report_id: string
        object_path: string
        content_type: ReportImageMime
        byte_size: number
      }> = await response.json()
      return rows[0]
    },
    async downloadObject(image) {
      const response = await request('/storage/v1/object/authenticated/' + REPORT_IMAGE_BUCKET + '/' + image.object_path, 'GET')
      if (Number(response.headers.get('content-length')) > REPORT_IMAGE_MAX_BYTES || !response.body) {
        await response.body?.cancel()
        throw new Error('Uploaded image exceeds its size limit.')
      }
      const chunks: Uint8Array[] = []
      let length = 0
      const reader = response.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          length += value.byteLength
          if (length > REPORT_IMAGE_MAX_BYTES) {
            await reader.cancel()
            throw new Error('Uploaded image exceeds its size limit.')
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      return Buffer.concat(chunks, length)
    },
    async replaceObject(image, bytes) {
      const response = await request(objects + '/' + image.object_path, 'POST', undefined,
        new Uint8Array(bytes), { 'Content-Type': image.content_type, 'x-upsert': 'true' })
      await response.body?.cancel()
    },
    markReady: (image, finalByteSize) => transition(image, 'ready', finalByteSize),
    markFailed: image => transition(image, 'failed'),
    async readStatus(image) {
      const response = await request(table, 'GET', { select: 'status', id: `eq.${image.id}`, report_id: `eq.${image.report_id}` })
      const rows: Array<{ status: 'pending' | 'ready' | 'failed' }> = await response.json()
      return rows[0]?.status
    },
    async removeObject(image) {
      const response = await request(objects, 'DELETE', undefined, JSON.stringify({ prefixes: [image.object_path] }),
        { 'Content-Type': 'application/json' })
      await response.body?.cancel()
    },
  }
}
