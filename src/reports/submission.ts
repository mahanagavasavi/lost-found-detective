import type { ReportFields } from '../../shared/report'
import type { SupabaseAccess } from '../auth/context'
import { imageFileError, uploadReportPhoto } from './images.ts'

export interface SelectedReportPhoto {
  key: string
  file: File
}

export interface PhotoUploadProgress {
  current: number
  total: number
}

interface SubmissionSession {
  access: SupabaseAccess
  getAccessToken: () => Promise<string>
  signal: AbortSignal
  send?: typeof fetch
}

interface PhotoUploadCallbacks {
  onProgress: (progress: PhotoUploadProgress) => void
  onPhotoComplete: (photo: SelectedReportPhoto, error: string | null) => void
}

export async function attachReportPhotos(
  reportId: string,
  photos: readonly SelectedReportPhoto[],
  { access, getAccessToken, signal, send = fetch }: SubmissionSession,
  { onProgress, onPhotoComplete }: PhotoUploadCallbacks,
) {
  for (const [index, photo] of photos.entries()) {
    if (signal.aborted || !access.isCurrent()) return
    onProgress({ current: index + 1, total: photos.length })
    try {
      await uploadReportPhoto(reportId, photo.file, access, getAccessToken, signal, send)
      if (signal.aborted || !access.isCurrent()) return
      onPhotoComplete(photo, null)
    } catch (error) {
      if (signal.aborted || !access.isCurrent()) return
      onPhotoComplete(photo, error instanceof Error && error.name === 'Error'
        ? error.message : 'Could not confirm this upload. Check My reports before retrying.')
    }
  }
}

export async function submitReportWithPhotos(
  fields: ReportFields,
  requestId: string,
  photos: readonly SelectedReportPhoto[],
  session: SubmissionSession,
  callbacks: PhotoUploadCallbacks & { onReportSaved: (id: string) => void },
) {
  for (const { file } of photos) {
    const error = imageFileError(file)
    if (error) throw new Error(error)
  }

  const { access, getAccessToken, signal, send = fetch } = session
  const cancellation = AbortSignal.any([signal, access.signal, AbortSignal.timeout(30000)])
  function checkSession() {
    cancellation.throwIfAborted()
    if (!access.isCurrent()) throw new Error('Report submission requires an active session.')
  }

  checkSession()
  const token = await getAccessToken()
  checkSession()
  const response = await send('/api/reports', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...fields, request_id: requestId }),
    signal: cancellation,
    redirect: 'error',
  })
  const payload = await response.json().catch(() => null)
  checkSession()
  if (response.status !== 201 || typeof payload?.id !== 'string' ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(payload.id)) {
    throw new Error(typeof payload?.message === 'string' ? payload.message
      : 'Could not confirm report submission. Retry or check My reports.')
  }

  callbacks.onReportSaved(payload.id)
  await attachReportPhotos(payload.id, photos, session, callbacks)
}
