import { useEffect, useState } from 'react'
import { ClipboardList } from 'lucide-react'
import { useAuth } from '../auth/context'
import { hasSupabaseConfig, useSupabase } from '../supabase/use-supabase'
import { ReportActions } from '../ui'
import { loadReports, type ReportListClient, type ReportSummary } from './data'
import { ReportPhotos } from './report-photos'

const dateFormat = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'UTC' })

export default function ReportList({ recent = false }: { recent?: boolean }) {
  const { user } = useAuth()
  return <ReportListContent key={user?.uid} recent={recent} />
}

function ReportListContent({ recent }: { recent: boolean }) {
  const client = useSupabase()
  const [page, setPage] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{
    client: ReportListClient
    page: number
    attempt: number
    reports: ReportSummary[]
    hasNext: boolean
    error: boolean
  } | null>(null)
  const pageSize = recent ? 3 : 20

  useEffect(() => {
    if (!client) return
    const controller = new AbortController()
    void loadReports(client, page, pageSize, controller.signal).then(
      data => {
        if (!controller.signal.aborted) setResult({ client, page, attempt, ...data, error: false })
      },
      () => {
        if (!controller.signal.aborted) setResult({ client, page, attempt, reports: [], hasNext: false, error: true })
      },
    )
    return () => controller.abort()
  }, [client, page, pageSize, attempt])

  if (!hasSupabaseConfig) return <p className="panel empty" role="status">Report listing is unavailable until Supabase is configured.</p>
  if (!client) return <p className="panel empty" role="status">Reports will appear when data access is ready.</p>
  if (result?.client !== client || result.page !== page || result.attempt !== attempt) {
    return <p className="panel empty" role="status">Loading reports…</p>
  }
  if (result.error) return <section className="panel empty">
    <p role="alert">Could not load your reports.</p>
    <button type="button" className="button secondary" onClick={() => setAttempt(attempt + 1)}>Retry</button>
  </section>

  return <>
    {result.reports.length === 0 ? <section className="panel empty">
      <span className="tile-icon"><ClipboardList size={26} /></span><h2>No reports on this page</h2>
      {page === 0 && <><p>Submit a lost or found report to see it here.</p>{!recent && <ReportActions />}</>}
    </section> : <ul className="grid gap-3" aria-label="Saved reports">
      {result.reports.map(report => <li className="panel p-4" key={report.id}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3>{report.title ?? 'Untitled report'}</h3>
          <span className="capitalize text-sm font-semibold">{report.kind} · {report.status}</span>
        </div>
        <p>{[report.category, report.city, report.state_or_union_territory].filter(Boolean).join(' · ')}</p>
        {report.occurrence_date && <p><time dateTime={report.occurrence_date}>{dateFormat.format(new Date(report.occurrence_date + 'T00:00:00Z'))}</time></p>}
        {!recent && <ReportPhotos client={client} reportId={report.id} />}
      </li>)}
    </ul>}
    {!recent && (page > 0 || result.hasNext) && <nav className="report-actions mt-4" aria-label="Report pages">
      <button type="button" className="button secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
      <button type="button" className="button secondary" disabled={!result.hasNext} onClick={() => setPage(page + 1)}>Next</button>
    </nav>}
  </>
}
