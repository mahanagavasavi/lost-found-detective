import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { ImagePlus, LockKeyhole, PackageCheck, Search } from 'lucide-react'
import { Link } from 'react-router-dom'
import { categories, parseReport, regions, type ReportKind } from '../shared/report'
import { REPORT_IMAGE_MIME_TYPES } from '../shared/report-image'
import { useAuth } from './auth/context'
import { imageFileError } from './reports/images'
import { attachReportPhotos, submitReportWithPhotos, type PhotoUploadProgress, type SelectedReportPhoto } from './reports/submission'
import { Heading } from './ui'

interface SavedReport {
  id: string
  total: number
  remaining: SelectedReportPhoto[]
  errors: Record<string, string>
}

export function Report({ kind }: { kind: ReportKind }) {
  const { user } = useAuth()
  return <ReportForm key={user?.uid} kind={kind} />
}

function ReportForm({ kind }: { kind: ReportKind }) {
  const { supabaseAuth, supabaseAccess, getSupabaseAccessToken } = useAuth()
  const [error, setError] = useState('')
  const [selectionError, setSelectionError] = useState('')
  const [photos, setPhotos] = useState<SelectedReportPhoto[]>([])
  const [saved, setSaved] = useState<SavedReport | null>(null)
  const [saving, setSaving] = useState(false)
  const [progress, setProgress] = useState<PhotoUploadProgress | null>(null)
  const job = useRef<AbortController | null>(null)
  const requestId = useRef<string | null>(null)
  const found = kind === 'found'
  const Icon = found ? PackageCheck : Search
  const ready = supabaseAuth.status === 'ready' && supabaseAccess !== null

  useEffect(() => () => job.current?.abort(), [])

  function selectPhotos(event: ChangeEvent<HTMLInputElement>) {
    event.stopPropagation()
    const accepted: SelectedReportPhoto[] = []
    const rejected: string[] = []
    for (const file of Array.from(event.currentTarget.files ?? [])) {
      const invalid = imageFileError(file)
      if (invalid) rejected.push(`${file.name}: ${invalid}`)
      else accepted.push({ key: crypto.randomUUID(), file })
    }
    setPhotos(current => [...current, ...accepted])
    setSelectionError(rejected.join(' '))
    event.currentTarget.value = ''
  }

  function uploadCallbacks(reportId?: string) {
    return {
      onProgress: setProgress,
      onPhotoComplete(photo: SelectedReportPhoto, failure: string | null) {
        setSaved(current => {
          if (!current || (reportId && current.id !== reportId)) return current
          const errors = { ...current.errors }
          if (failure) errors[photo.key] = failure
          else delete errors[photo.key]
          return {
            ...current, errors,
            remaining: failure ? current.remaining : current.remaining.filter(entry => entry.key !== photo.key),
          }
        })
      },
    }
  }

  async function run(operation: (session: Parameters<typeof attachReportPhotos>[2]) => Promise<void>) {
    if (job.current || !ready || !supabaseAccess.isCurrent()) return
    const controller = new AbortController()
    job.current = controller
    setError('')
    setSaving(true)
    setProgress(null)
    try {
      await operation({ access: supabaseAccess, getAccessToken: getSupabaseAccessToken, signal: controller.signal })
    } catch (failure) {
      if (!controller.signal.aborted && supabaseAccess.isCurrent()) {
        setError(failure instanceof Error && failure.name === 'Error'
          ? failure.message : 'Could not confirm report submission. Retry or check My reports.')
      }
    } finally {
      if (job.current === controller) job.current = null
      if (!controller.signal.aborted) {
        setSaving(false)
        setProgress(null)
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    void run(async session => {
      const fields = parseReport({ ...Object.fromEntries(new FormData(form)), kind })
      requestId.current ??= crypto.randomUUID()
      await submitReportWithPhotos(fields, requestId.current, photos, session, {
        ...uploadCallbacks(),
        onReportSaved(id) {
          requestId.current = null
          setSaved({ id, total: photos.length, remaining: photos, errors: {} })
          setPhotos([])
          setSelectionError('')
        },
      })
    })
  }

  function retryPhotos(report: SavedReport) {
    void run(session => attachReportPhotos(report.id, report.remaining, session, uploadCallbacks(report.id)))
  }

  return <>
    <Heading title={found ? 'Report found item' : 'Report lost item'}>{found ? 'Help its owner recognise the item with a general description.' : 'Add what you remember about the item and where it went missing.'}</Heading>
    {saved ? <section className="panel form-panel grid gap-3" aria-busy={saving}>
      <h2>Report saved</h2>
      {progress ? <p role="status">Uploading photo {progress.current} of {progress.total}…</p>
        : saved.total === 0 ? <p role="status">Your report was submitted.</p>
          : <p role="status">{saved.total - saved.remaining.length} of {saved.total} photos attached.</p>}
      {!saving && saved.remaining.length > 0 && <>
        <p role="alert">Your report is saved. Some photos still need to upload.</p>
        <ul className="list-disc pl-5">{saved.remaining.map(photo => <li key={photo.key}>
          {photo.file.name}{saved.errors[photo.key] ? ` — ${saved.errors[photo.key]}` : ''}
        </li>)}</ul>
        <button type="button" className="button primary justify-self-start" disabled={!ready} onClick={() => retryPhotos(saved)}>Retry remaining photos</button>
      </>}
      <div className="flex flex-wrap gap-3">
        <Link className="text-link" to="/reports">View my reports</Link>
        {!saving && saved.remaining.length === 0 && <button type="button" className="button secondary" onClick={() => setSaved(null)}>Submit another report</button>}
      </div>
    </section> : <form className="panel form-panel report-form" onSubmit={submit} onChange={() => {
      requestId.current = null
      setError('')
    }} aria-busy={saving}>
      <fieldset className="form-flow" disabled={saving}>
        <div className="form-heading"><span className={'tile-icon' + (found ? ' mint' : '')}><Icon size={22} /></span><h2>Item details</h2></div>
        <div className="field-grid">
          <label>Item title<input name="title" placeholder="e.g. Black backpack" required maxLength={100} /></label>
          <label>Category<select name="category" defaultValue="" required><option value="" disabled>Select a category</option>{categories.map(value => <option key={value}>{value}</option>)}</select></label>
        </div>
        <label>Detailed description<textarea name="description" rows={4} required maxLength={1500} placeholder={found ? 'Describe the general appearance. Keep unique marks private.' : 'Describe its colour, material and any features you remember.'} /></label>
        <div className="form-heading section-divider"><div><h2>When and where</h2><p>An approximate location and time can help narrow a search.</p></div></div>
        <div className="field-grid">
          <label>{found ? 'Date found' : 'Date lost'}<input name="occurrence_date" type="date" required /></label>
          <label>Approximate time <span>(optional)</span><input name="approximate_time" type="time" /></label>
          <label>City or town<input name="city" required maxLength={100} placeholder="e.g. Pune" /></label>
          <label>State or union territory<select name="state_or_union_territory" defaultValue="" required><option value="" disabled>Select a state or territory</option>{regions.map(region => <option key={region}>{region}</option>)}</select></label>
        </div>
        <label>Approximate location<input name="approximate_location" required maxLength={200} placeholder="e.g. Near the railway station entrance" /></label>
        <div className="private-field"><LockKeyhole size={19} /><label>Additional identifying information <span>(optional)</span><textarea name="private_identifying_details" rows={3} maxLength={1000} placeholder="e.g. A unique mark or a detail only the owner would know" /><span className="field-help">Private verification details stay separate from the general description.</span></label></div>
        <div className="section-divider grid gap-3">
          <div className="form-heading"><span className="tile-icon"><ImagePlus size={22} /></span><div>
            <h2>Photos</h2><p id="report-photo-help">Optional. JPEG, PNG or WebP, up to 5 MiB per image.</p>
          </div></div>
          <label>Add photos<input type="file" multiple accept={REPORT_IMAGE_MIME_TYPES.join(',')}
            aria-describedby="report-photo-help" onChange={selectPhotos} /></label>
          {selectionError && <p className="notice auth-error" role="alert">{selectionError}</p>}
          {photos.length > 0 && <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3" aria-label="Selected photos">
            {photos.map(photo => <li className="panel min-w-0 p-2" key={photo.key}>
              <PhotoPreview photo={photo.file} />
              <p className="truncate" title={photo.file.name}>{photo.file.name}</p>
              <button type="button" className="button secondary" aria-label={`Remove ${photo.file.name}`} onClick={() => {
                setPhotos(current => current.filter(entry => entry.key !== photo.key))
              }}>Remove</button>
            </li>)}
          </ul>}
        </div>
        <button type="submit" className="button primary" disabled={saving || !ready}>{saving ? 'Saving report…' : 'Submit report'}</button>
      </fieldset>
      {error && <p className="notice auth-error" role="alert">{error}</p>}
    </form>}
  </>
}

function PhotoPreview({ photo }: { photo: File }) {
  const image = useRef<HTMLImageElement>(null)
  useEffect(() => {
    const target = image.current
    if (!target) return
    const url = URL.createObjectURL(photo)
    target.src = url
    return () => URL.revokeObjectURL(url)
  }, [photo])

  return <img ref={image} className="mb-2 h-28 w-full rounded object-contain" alt={`Preview of ${photo.name}`} />
}
