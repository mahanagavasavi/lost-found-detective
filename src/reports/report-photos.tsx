import { useEffect, useRef, useState, type FormEvent } from 'react'
import { REPORT_IMAGE_MIME_TYPES } from '../../shared/report-image'
import { useAuth } from '../auth/context'
import type { ReportListClient } from './data'
import { downloadReportPhoto, imageFileError, listReportPhotos, uploadReportPhoto, type ReportImageLink } from './images'

export function ReportPhotos({ client, reportId }: { client: ReportListClient; reportId: string }) {
  const [open, setOpen] = useState(false)
  return <details className="mt-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="text-link cursor-pointer">Report photos</summary>
    {open && <PhotoPanel client={client} reportId={reportId} />}
  </details>
}

function PhotoPanel({ client, reportId }: { client: ReportListClient; reportId: string }) {
  const { supabaseAccess, getSupabaseAccessToken } = useAuth()
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ revision: number; photos: ReportImageLink[] | null }>()
  const [file, setFile] = useState<File | null>(null)
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null)
  const [pending, setPending] = useState(false)
  const job = useRef<AbortController | null>(null)
  useEffect(() => () => job.current?.abort(), [])

  useEffect(() => {
    const controller = new AbortController()
    void listReportPhotos(client, reportId, controller.signal).then(
      photos => { if (!controller.signal.aborted) setResult({ revision, photos }) },
      () => { if (!controller.signal.aborted) setResult({ revision, photos: null }) },
    )
    return () => controller.abort()
  }, [client, reportId, revision])

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (job.current || !file || !supabaseAccess?.isCurrent()) return
    const form = event.currentTarget
    const controller = new AbortController()
    job.current = controller
    setPending(true)
    setNotice(null)
    try {
      await uploadReportPhoto(reportId, file, supabaseAccess, getSupabaseAccessToken, controller.signal)
      if (controller.signal.aborted || !supabaseAccess.isCurrent()) return
      form.reset()
      setFile(null)
      setNotice({ error: false, text: 'Photo attached.' })
    } catch (error) {
      if (controller.signal.aborted || !supabaseAccess.isCurrent()) return
      setNotice({ error: true, text: error instanceof Error && error.name === 'Error'
        ? error.message : 'Could not confirm the upload. Check report photos before retrying.' })
    } finally {
      if (job.current === controller) job.current = null
      if (!controller.signal.aborted && supabaseAccess.isCurrent()) {
        setPending(false)
        setRevision(current => current + 1)
      }
    }
  }

  return <div className="grid gap-3">
    <form className="form-flow" onSubmit={upload} aria-busy={pending}>
      <label>Attach a photo <span>JPEG, PNG or WebP, up to 5 MiB</span>
        <input type="file" accept={REPORT_IMAGE_MIME_TYPES.join(',')} disabled={pending} onChange={event => {
          const selected = event.currentTarget.files?.[0] ?? null
          const invalid = selected && imageFileError(selected)
          setFile(invalid ? null : selected)
          setNotice(invalid ? { error: true, text: invalid } : null)
          if (invalid) event.currentTarget.value = ''
        }} />
      </label>
      <button type="submit" className="button secondary justify-self-start" disabled={!file || pending || !supabaseAccess}>
        {pending ? 'Uploading…' : 'Attach photo'}
      </button>
    </form>
    {notice && <p className="notice" role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
    {result?.revision !== revision ? <p role="status">Loading photos…</p> : result.photos === null
      ? <div><p role="alert">Could not load report photos.</p><button type="button" className="button secondary" onClick={() => setRevision(current => current + 1)}>Retry</button></div>
      : result.photos.length ? <ul className="grid gap-2">{result.photos.map((photo, index) =>
        <li key={photo.id}><PhotoPreview client={client} path={photo.object_path} index={index + 1} /></li>)}</ul>
        : <p>No photos attached.</p>}
  </div>
}

function PhotoPreview({ client, path, index }: { client: ReportListClient; path: string; index: number }) {
  const [visible, setVisible] = useState(false)
  return <>
    <button type="button" className="button secondary" aria-expanded={visible} onClick={() => setVisible(!visible)}>
      {visible ? 'Hide' : 'View'} photo {index}
    </button>
    {visible && <PrivatePhoto client={client} path={path} index={index} />}
  </>
}

function PrivatePhoto({ client, path, index }: { client: ReportListClient; path: string; index: number }) {
  const [result, setResult] = useState<string | null>()

  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    void downloadReportPhoto(client, path, controller.signal).then(blob => {
      if (!controller.signal.aborted) {
        url = URL.createObjectURL(blob)
        setResult(url)
      }
    }, () => { if (!controller.signal.aborted) setResult(null) })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [client, path])

  if (result === undefined) return <p role="status">Opening photo…</p>
  if (!result) return <p role="alert">Could not open this photo.</p>
  return <img className="mt-2 max-h-80 max-w-full rounded-lg" src={result} alt={`Report photo ${index}`} />
}
