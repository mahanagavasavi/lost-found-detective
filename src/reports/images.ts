import {
  isReportImageMime,
  REPORT_IMAGE_BUCKET,
  REPORT_IMAGE_DIRECT_THRESHOLD_BYTES,
  REPORT_IMAGE_MAX_BYTES,
} from '../../shared/report-image.ts'
import type { SupabaseAccess } from '../auth/context'
import type { ReportListClient } from './data'

export interface ReportImageLink {
  id: string
  object_path: string
}

export function imageFileError(file: Pick<File, 'type' | 'size'>) {
  if (!isReportImageMime(file.type)) return 'Choose a JPEG, PNG or WebP image.'
  if (file.size === 0) return 'Choose a non-empty image.'
  if (file.size > REPORT_IMAGE_MAX_BYTES) return 'Choose an image of 5 MiB or less.'
  return null
}

function isAllowedSignedUploadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    return parsed.protocol === 'https:' || (local && parsed.protocol === 'http:')
  } catch {
    return false
  }
}

export async function uploadReportPhoto(
  reportId: string,
  photo: File,
  access: SupabaseAccess,
  getAccessToken: () => Promise<string>,
  signal: AbortSignal,
  send = fetch,
) {
  const invalid = imageFileError(photo)
  if (invalid) throw new Error(invalid)
  const cancellation = AbortSignal.any([access.signal, signal, AbortSignal.timeout(60000)])

  function checkAccess() {
    cancellation.throwIfAborted()
    if (!access.isCurrent()) throw new Error('Photo upload requires an active session.')
  }

  async function uploadDirectToSignedStorage() {
    checkAccess()
    const signToken = await getAccessToken()
    checkAccess()
    const signResponse = await send(`/api/reports/${encodeURIComponent(reportId)}/images/sign`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${signToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentType: photo.type, byteSize: photo.size }),
      redirect: 'error',
      signal: cancellation,
    })
    const signPayload = await signResponse.json().catch(() => null)
    checkAccess()
    if (signResponse.status !== 201
      || typeof signPayload?.id !== 'string'
      || typeof signPayload?.signedUrl !== 'string'
      || !isAllowedSignedUploadUrl(signPayload.signedUrl)) {
      throw new Error(typeof signPayload?.message === 'string' ? signPayload.message : 'Could not prepare the upload.')
    }

    const storageResponse = await send(signPayload.signedUrl, {
      method: 'PUT',
      headers: { 'Content-Type': photo.type, 'x-upsert': 'false' },
      body: photo,
      redirect: 'error',
      signal: cancellation,
    })
    checkAccess()
    if (!storageResponse.ok) {
      await storageResponse.body?.cancel()
      throw new Error('Could not upload photo bytes to storage.')
    }
    await storageResponse.body?.cancel()

    checkAccess()
    const finalizeToken = await getAccessToken()
    checkAccess()
    const finalizeResponse = await send(`/api/reports/${encodeURIComponent(reportId)}/images/finalize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${finalizeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: signPayload.id }),
      redirect: 'error',
      signal: cancellation,
    })
    checkAccess()
    if (finalizeResponse.status !== 201) {
      const failure = await finalizeResponse.json().catch(() => null)
      checkAccess()
      throw new Error(typeof failure?.message === 'string' ? failure.message : 'Could not confirm the upload.')
    }
    await finalizeResponse.body?.cancel()
    checkAccess()
  }

  if (photo.size > REPORT_IMAGE_DIRECT_THRESHOLD_BYTES) {
    return uploadDirectToSignedStorage()
  }

  checkAccess()
  const token = await getAccessToken()
  checkAccess()
  const response = await send(`/api/reports/${encodeURIComponent(reportId)}/images`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': photo.type },
    body: photo,
    redirect: 'error',
    signal: cancellation,
  })
  checkAccess()
  if (response.status === 413) {
    await response.body?.cancel()
    return uploadDirectToSignedStorage()
  }
  if (response.status !== 201) {
    const failure = await response.json().catch(() => null)
    checkAccess()
    throw new Error(typeof failure?.message === 'string' ? failure.message : 'Could not confirm the upload.')
  }
  await response.body?.cancel()
  checkAccess()
}

export async function listReportPhotos(client: ReportListClient, reportId: string, signal: AbortSignal) {
  const { data, error } = await client.from('report_images')
    .select('id,object_path').eq('report_id', reportId).eq('status', 'ready')
    .order('created_at', { ascending: false })
    .abortSignal(signal)
    .overrideTypes<ReportImageLink[], { merge: false }>()
  if (error || !data) throw new Error('Could not load report photos.')
  return data
}

export async function downloadReportPhoto(client: ReportListClient, path: string, signal: AbortSignal) {
  const { data, error } = await client.storage.from(REPORT_IMAGE_BUCKET).download(path, {}, { signal, cache: 'no-store' })
  if (error || !data || !isReportImageMime(data.type)) throw new Error('Could not open this photo.')
  return data
}
