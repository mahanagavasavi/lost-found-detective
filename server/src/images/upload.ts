import { randomUUID } from 'node:crypto'
import type { IncomingMessage, RequestListener } from 'node:http'
import { isReportImageMime, REPORT_IMAGE_MAX_BYTES, type ReportImageMime } from '../../../shared/report-image.js'
import { isFirebaseAuthRejection, type FirebaseAdminAuth } from '../auth/bootstrap.js'
import { ImageUploadError, prepareImage } from './prepare.js'

export interface ImageReservation {
  id: string
  report_id: string
  object_path: string
  content_type: ReportImageMime
  byte_size: number
}

export interface ReportImageStore {
  ownsReport(uid: string, reportId: string): Promise<boolean>
  assertPrivateBucket(): Promise<void>
  reserve(image: ImageReservation): Promise<void>
  upload(image: ImageReservation, bytes: Buffer): Promise<void>
  markReady(image: ImageReservation, finalByteSize?: number): Promise<boolean>
  markFailed(image: ImageReservation): Promise<boolean>
  readStatus(image: ImageReservation): Promise<'pending' | 'ready' | 'failed' | undefined>
  removeObject(image: ImageReservation): Promise<void>
  createSignedUploadUrl?(image: ImageReservation): Promise<{ signedUrl: string }>
  readPendingReservation?(imageId: string, reportId: string): Promise<ImageReservation | undefined>
  downloadObject?(image: ImageReservation): Promise<Buffer>
  replaceObject?(image: ImageReservation, bytes: Buffer): Promise<void>
}

export const reportImageRoute = /^\/api\/reports\/([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\/images$/i
export const reportImageSignRoute = /^\/api\/reports\/([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\/images\/sign$/i
export const reportImageFinalizeRoute = /^\/api\/reports\/([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\/images\/finalize$/i

export const isReportImageRoute = (path: string) =>
  reportImageRoute.test(path) || reportImageSignRoute.test(path) || reportImageFinalizeRoute.test(path)

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i

async function readBytes(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > REPORT_IMAGE_MAX_BYTES) {
      request.resume()
      throw new ImageUploadError(413, 'Choose an image of 5 MiB or less.')
    }
    chunks.push(chunk)
  }
  if (!size) throw new ImageUploadError(400, 'Choose an image file to upload.')
  return Buffer.concat(chunks, size)
}

async function readSmallJson(request: IncomingMessage, maxBytes = 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) {
      request.resume()
      throw new ImageUploadError(413, 'Request payload exceeds the allowed size.')
    }
    chunks.push(chunk)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch {
    throw new ImageUploadError(400, 'Send valid JSON upload details.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ImageUploadError(400, 'Send valid JSON upload details.')
  }
  return parsed as Record<string, unknown>
}

async function persistImage(store: ReportImageStore, reportId: string, mime: ReportImageMime, bytes: Buffer) {
  await store.assertPrivateBucket()
  const id = randomUUID()
  const image = { id, report_id: reportId, object_path: `${reportId}/${id}`, content_type: mime, byte_size: bytes.length }
  await store.reserve(image)

  let uploaded = false
  try {
    await store.upload(image, bytes)
    uploaded = true
    if (await store.markReady(image)) return id
  } catch {
    // Resolve an ambiguous finalization before deciding whether to delete bytes.
  }

  // Only a confirmed pending-to-failed transition authorizes cleanup.
  // If finalization already committed, leave the ready object intact.
  if (await store.markFailed(image)) {
    try {
      await store.removeObject(image)
    } catch {
      // Retain the failed row as the recovery pointer for a later cleanup.
    }
  } else if (uploaded && await store.readStatus(image) === 'ready') {
    return id
  }
  throw new ImageUploadError(503, 'Could not confirm the upload. Check the report photos before retrying.')
}

async function createSignedUpload(
  store: ReportImageStore,
  reportId: string,
  mime: ReportImageMime,
  byteSize: number,
) {
  if (!store.createSignedUploadUrl) {
    throw new ImageUploadError(503, 'Signed image uploads are unavailable.')
  }
  await store.assertPrivateBucket()
  const id = randomUUID()
  const image: ImageReservation = {
    id,
    report_id: reportId,
    object_path: `${reportId}/${id}`,
    content_type: mime,
    byte_size: byteSize,
  }
  await store.reserve(image)
  try {
    const { signedUrl } = await store.createSignedUploadUrl(image)
    return { id, signedUrl, objectPath: image.object_path }
  } catch {
    await store.markFailed(image).catch(() => false)
    throw new ImageUploadError(503, 'Could not prepare the upload. Try again.')
  }
}

async function finalizeSignedUpload(
  store: ReportImageStore,
  reportId: string,
  imageId: string,
) {
  if (!store.readPendingReservation || !store.downloadObject || !store.replaceObject) {
    throw new ImageUploadError(503, 'Signed image uploads are unavailable.')
  }
  const reservation = await store.readPendingReservation(imageId, reportId)
  if (!reservation) {
    throw new ImageUploadError(404, 'Pending photo reservation not found.')
  }

  let failureStatus = 503
  let failureMessage = 'Could not confirm the upload. Check the report photos before retrying.'
  try {
    const rawBytes = await store.downloadObject(reservation)
    const cleaned = await prepareImage(rawBytes, reservation.content_type)
    await store.replaceObject(reservation, cleaned)
    if (await store.markReady(reservation, cleaned.length)) {
      return reservation.id
    }
  } catch (failure) {
    if (failure instanceof ImageUploadError) {
      failureStatus = failure.status
      failureMessage = failure.message
    }
  }

  if (await store.markFailed(reservation)) {
    try {
      await store.removeObject(reservation)
    } catch {
      // Retain failed row as recovery pointer.
    }
  } else if (await store.readStatus(reservation) === 'ready') {
    return reservation.id
  }
  throw new ImageUploadError(failureStatus, failureMessage)
}

export function createUploadReportImageHandler(
  auth: Pick<FirebaseAdminAuth, 'verifyIdToken' | 'getUser'>,
  store: ReportImageStore,
): RequestListener {
  return async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    function error(status: number, message: string) {
      request.resume()
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message }))
    }

    const path = request.url?.split('?')[0] ?? ''
    const directMatch = path.match(reportImageRoute)
    const signMatch = path.match(reportImageSignRoute)
    const finalizeMatch = path.match(reportImageFinalizeRoute)
    const reportId = (directMatch ?? signMatch ?? finalizeMatch)?.[1].toLowerCase()
    if (!reportId) return error(404, 'Report not found.')

    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST')
      return error(405, 'Use POST to attach a photo.')
    }
    const token = request.headers.authorization?.match(/^Bearer ([^\s,]+)$/i)?.[1]
    if (!token) return error(401, 'Log in again to attach a photo.')

    const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase()

    if (directMatch) {
      if (!isReportImageMime(contentType) || (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity')) {
        return error(415, 'Choose a JPEG, PNG or WebP image.')
      }
      if (Number(request.headers['content-length']) > REPORT_IMAGE_MAX_BYTES) {
        return error(413, 'Choose an image of 5 MiB or less.')
      }
    } else if (contentType !== 'application/json') {
      return error(415, 'Send upload details as JSON.')
    }

    try {
      const identity = await auth.verifyIdToken(token, true)
      if (identity.role !== 'authenticated') return error(403, 'Finish preparing data access before uploading.')
      const user = await auth.getUser(identity.uid)
      if (user.disabled) return error(401, 'Log in again to attach a photo.')
      if (user.customClaims?.role !== 'authenticated') return error(403, 'Finish preparing data access before uploading.')
      if (!(await store.ownsReport(identity.uid, reportId))) return error(404, 'Report not found.')

      if (directMatch && isReportImageMime(contentType)) {
        const bytes = await prepareImage(await readBytes(request), contentType)
        const id = await persistImage(store, reportId, contentType, bytes)
        return response.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id }))
      }

      if (signMatch) {
        const body = await readSmallJson(request)
        if (Object.keys(body).length !== 2 || !isReportImageMime(typeof body.contentType === 'string' ? body.contentType : undefined)) {
          return error(415, 'Choose a JPEG, PNG or WebP image.')
        }
        const byteSize = body.byteSize
        if (typeof byteSize !== 'number' || !Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > REPORT_IMAGE_MAX_BYTES) {
          return error(413, 'Choose an image of 5 MiB or less.')
        }
        const signed = await createSignedUpload(store, reportId, body.contentType as ReportImageMime, byteSize)
        return response.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify(signed))
      }

      if (finalizeMatch) {
        const body = await readSmallJson(request)
        if (Object.keys(body).length !== 1 || typeof body.id !== 'string' || !uuid.test(body.id)) {
          return error(400, 'Send a valid photo reservation ID.')
        }
        const id = await finalizeSignedUpload(store, reportId, body.id.toLowerCase())
        return response.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id }))
      }

      return error(404, 'Report not found.')
    } catch (failure) {
      if (failure instanceof ImageUploadError) return error(failure.status, failure.message)
      if (isFirebaseAuthRejection(failure)) return error(401, 'Log in again to attach a photo.')
      return error(503, 'Could not confirm the upload. Check the report photos before retrying.')
    }
  }
}
