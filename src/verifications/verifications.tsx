import { useEffect, useMemo, useRef, useState } from 'react'
import { Route } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { ReviewDecision, VerificationAnswerInput } from '../../shared/verification.ts'
import { useAuth } from '../auth/context'
import { VerificationCard } from './card'
import { createVerificationsClient, type VerificationPage, type VerificationsClient } from './data'

const formatDate = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'UTC' })

export default function Verifications() {
  const { user, supabaseAuth, supabaseAccess, getSupabaseAccessToken } = useAuth()
  const client = useMemo(
    () => supabaseAuth.status === 'ready' && supabaseAccess?.isCurrent()
      ? createVerificationsClient(supabaseAccess, getSupabaseAccessToken)
      : null,
    [supabaseAuth.status, supabaseAccess, getSupabaseAccessToken],
  )

  if (!client) return <p className="panel empty" role="status">Recovery tracking will appear when data access is ready.</p>
  return <VerificationList key={user?.uid} client={client} />
}

function VerificationList({ client }: { client: VerificationsClient }) {
  const [offset, setOffset] = useState(0)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{
    client: VerificationsClient
    revision: number
    offset: number
    data?: VerificationPage
    error?: string
  }>()
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ error: boolean; message: string } | null>(null)
  const action = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void client.list(offset, controller.signal).then(
      data => { if (!controller.signal.aborted) setResult({ client, revision, offset, data }) },
      failure => {
        if (!controller.signal.aborted) setResult({ client, revision, offset, error: errorMessage(failure) })
      },
    )
    return () => controller.abort()
  }, [client, revision, offset])

  useEffect(() => () => action.current?.abort(), [client])

  async function runAction(id: string, task: (signal: AbortSignal) => Promise<string>) {
    if (action.current) return
    const controller = new AbortController()
    action.current = controller
    setPendingId(id)
    setNotice(null)
    try {
      const message = await task(controller.signal)
      if (controller.signal.aborted) return
      setNotice({ error: false, message })
      setRevision(current => current + 1)
    } catch (failure) {
      if (!controller.signal.aborted) setNotice({ error: true, message: errorMessage(failure) })
    } finally {
      if (action.current === controller) action.current = null
      if (!controller.signal.aborted) setPendingId(null)
    }
  }

  async function handleSubmitAnswers(id: string, answers: VerificationAnswerInput[]) {
    await runAction(id, async signal => {
      const updated = await client.submitAnswers(id, answers, signal)
      return updated.status === 'passed'
        ? 'Ownership verified.'
        : updated.status === 'manual_review'
          ? 'Answers submitted for manual review.'
          : 'Verification did not pass.'
    })
  }

  async function handleReview(id: string, decision: ReviewDecision) {
    await runAction(id, async signal => {
      const updated = await client.review(id, decision, signal)
      return updated.status === 'passed' ? 'Claim approved.' : 'Claim rejected.'
    })
  }

  const refresh = () => setRevision(current => current + 1)
  if (result?.client !== client || result.revision !== revision || result.offset !== offset) {
    return <p className="panel empty" role="status">Loading verifications…</p>
  }
  if (result.error) {
    return (
      <section className="panel empty">
        <p role="alert">{result.error}</p>
        <button className="button secondary" type="button" onClick={refresh}>Retry</button>
      </section>
    )
  }

  const data = result.data
  if (!data) return null

  return (
    <section className="grid gap-4">
      <button className="button secondary justify-self-start" type="button" disabled={Boolean(pendingId)} onClick={refresh}>
        Refresh verifications
      </button>
      {notice && <p className="notice" role={notice.error ? 'alert' : 'status'}>{notice.message}</p>}
      {!data.verifications.length ? (
        <div className="panel empty">
          <span className="tile-icon"><Route size={26} /></span>
          <h2>No verifications yet</h2>
          <p>
            {data.verificationEnabled
              ? 'Open Potential matches to initiate ownership verification on a matching item.'
              : 'AI-assisted ownership verification is currently unavailable.'}
          </p>
          <Link className="button secondary" to="/matches">View potential matches</Link>
        </div>
      ) : (
        <ul className="grid gap-3" aria-label="Ownership verifications">
          {data.verifications.map(verification => (
            <li key={verification.id} className="panel grid gap-3 p-4">
              <div>
                <h2>{verification.category}</h2>
                <p>
                  {[
                    verification.otherRegion,
                    verification.otherDate && formatDate.format(new Date(verification.otherDate + 'T00:00:00Z')),
                  ].filter(Boolean).join(' · ')}
                </p>
              </div>
              <VerificationCard
                verification={verification}
                busy={pendingId === verification.id}
                onSubmitAnswers={handleSubmitAnswers}
                onReview={handleReview}
              />
            </li>
          ))}
        </ul>
      )}
      {(offset > 0 || data.hasNext) && (
        <nav className="report-actions" aria-label="Verification pages">
          <button className="button secondary" type="button" disabled={offset === 0 || Boolean(pendingId)} onClick={() => setOffset(offset - 20)}>
            Previous
          </button>
          <button className="button secondary" type="button" disabled={!data.hasNext || Boolean(pendingId)} onClick={() => setOffset(offset + 20)}>
            Next
          </button>
        </nav>
      )}
    </section>
  )
}

function errorMessage(failure: unknown) {
  return failure instanceof Error && failure.name === 'Error'
    ? failure.message
    : 'Ownership verification is temporarily unavailable. Try again.'
}
