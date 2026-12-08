import { useEffect, useMemo, useRef, useState } from 'react'
import { Radar, ShieldCheck } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { ReviewDecision, VerificationAnswerInput, VerificationSummary } from '../../shared/verification.ts'
import { useAuth } from '../auth/context'
import { VerificationCard } from '../verifications/card'
import { createVerificationsClient, type VerificationsClient } from '../verifications/data'
import { createMatchesClient, type MatchPage, type MatchResponse } from './data'

type MatchesClient = ReturnType<typeof createMatchesClient>
const formatDate = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'UTC' })

export default function Matches() {
  const { user, supabaseAuth, supabaseAccess, getSupabaseAccessToken } = useAuth()
  const clients = useMemo(() => {
    if (supabaseAuth.status !== 'ready' || !supabaseAccess?.isCurrent()) return null
    return {
      matches: createMatchesClient(supabaseAccess, getSupabaseAccessToken),
      verifications: createVerificationsClient(supabaseAccess, getSupabaseAccessToken),
    }
  }, [supabaseAuth.status, supabaseAccess, getSupabaseAccessToken])

  if (!clients) return <p className="panel empty" role="status">Matches will appear when data access is ready.</p>
  return <MatchList key={user?.uid} client={clients.matches} verificationsClient={clients.verifications} />
}

function MatchList({
  client,
  verificationsClient,
}: {
  client: MatchesClient
  verificationsClient: VerificationsClient
}) {
  const [offset, setOffset] = useState(0)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{
    client: MatchesClient
    revision: number
    offset: number
    data?: MatchPage
    verifications?: Record<string, VerificationSummary>
    verificationEnabled?: boolean
    error?: string
  }>()
  const [localVerifications, setLocalVerifications] = useState<Record<string, VerificationSummary>>({})
  const [pending, setPending] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ error: boolean; message: string } | null>(null)
  const action = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const matchesPromise = client.list(offset, controller.signal)
    const verificationsPromise = verificationsClient.list(0, controller.signal).catch(() => null)
    void Promise.all([matchesPromise, verificationsPromise]).then(
      ([data, verificationPage]) => {
        if (controller.signal.aborted) return
        const byMatch: Record<string, VerificationSummary> = {}
        if (verificationPage) {
          for (const item of verificationPage.verifications) byMatch[item.matchId] = item
        }
        setResult({
          client,
          revision,
          offset,
          data,
          verifications: byMatch,
          verificationEnabled: verificationPage?.verificationEnabled ?? true,
        })
      },
      failure => {
        if (!controller.signal.aborted) setResult({ client, revision, offset, error: errorMessage(failure) })
      },
    )
    return () => controller.abort()
  }, [client, verificationsClient, revision, offset])

  useEffect(() => () => action.current?.abort(), [client, verificationsClient])

  async function respond(id: string, response: MatchResponse) {
    if (action.current) return
    const controller = new AbortController()
    action.current = controller
    setPending(id)
    setNotice(null)
    try {
      await client.respond(id, response, controller.signal)
      if (controller.signal.aborted) return
      setNotice({ error: false, message: response === 'interested' ? 'Interest recorded.' : 'Match dismissed.' })
      setRevision(current => current + 1)
    } catch (failure) {
      if (!controller.signal.aborted) setNotice({ error: true, message: errorMessage(failure) })
    } finally {
      if (action.current === controller) action.current = null
      if (!controller.signal.aborted) setPending(null)
    }
  }

  async function initiateVerification(matchId: string) {
    if (action.current) return
    const controller = new AbortController()
    action.current = controller
    setPending(matchId)
    setNotice(null)
    try {
      const created = await verificationsClient.initiate(matchId, controller.signal)
      if (controller.signal.aborted) return
      setLocalVerifications(current => ({ ...current, [matchId]: created }))
      setNotice({ error: false, message: 'Verification questions generated. Answer them below to verify ownership.' })
    } catch (failure) {
      if (!controller.signal.aborted) setNotice({ error: true, message: errorMessage(failure) })
    } finally {
      if (action.current === controller) action.current = null
      if (!controller.signal.aborted) setPending(null)
    }
  }

  async function submitVerificationAnswers(verificationId: string, answers: VerificationAnswerInput[]) {
    if (action.current) return
    const controller = new AbortController()
    action.current = controller
    setPending(verificationId)
    setNotice(null)
    try {
      const updated = await verificationsClient.submitAnswers(verificationId, answers, controller.signal)
      if (controller.signal.aborted) return
      setLocalVerifications(current => ({ ...current, [updated.matchId]: updated }))
      setNotice({
        error: false,
        message: updated.status === 'passed'
          ? 'Ownership verified.'
          : updated.status === 'manual_review'
            ? 'Answers submitted for manual review.'
            : 'Verification did not pass.',
      })
    } catch (failure) {
      if (!controller.signal.aborted) setNotice({ error: true, message: errorMessage(failure) })
    } finally {
      if (action.current === controller) action.current = null
      if (!controller.signal.aborted) setPending(null)
    }
  }

  async function reviewVerification(verificationId: string, decision: ReviewDecision) {
    if (action.current) return
    const controller = new AbortController()
    action.current = controller
    setPending(verificationId)
    setNotice(null)
    try {
      const updated = await verificationsClient.review(verificationId, decision, controller.signal)
      if (controller.signal.aborted) return
      setLocalVerifications(current => ({ ...current, [updated.matchId]: updated }))
      setNotice({ error: false, message: updated.status === 'passed' ? 'Claim approved.' : 'Claim rejected.' })
    } catch (failure) {
      if (!controller.signal.aborted) setNotice({ error: true, message: errorMessage(failure) })
    } finally {
      if (action.current === controller) action.current = null
      if (!controller.signal.aborted) setPending(null)
    }
  }

  const refresh = () => setRevision(current => current + 1)
  if (result?.client !== client || result.revision !== revision || result.offset !== offset) {
    return <p className="panel empty" role="status">Loading matches…</p>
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
  const mergedVerifications = { ...(result.verifications ?? {}), ...localVerifications }

  return (
    <section className="grid gap-4">
      <button className="button secondary justify-self-start" type="button" disabled={Boolean(pending)} onClick={refresh}>
        Refresh matches
      </button>
      {notice && <p className="notice" role={notice.error ? 'alert' : 'status'}>{notice.message}</p>}
      {!data.matches.length ? (
        <div className="panel empty">
          <span className="tile-icon"><Radar size={26} /></span>
          <h2>No matches to review</h2>
          <p>{data.matchingEnabled ? 'New reports and photos are checked in the background.' : 'Automatic matching is currently unavailable.'}</p>
        </div>
      ) : (
        <ul className="grid gap-3" aria-label="Potential matches">
          {data.matches.map(match => {
            const verification = mergedVerifications[match.id]
            return (
              <li key={match.id} className="panel grid gap-3 p-4">
                <div>
                  <h2>{match.ownKind === 'lost' ? 'Found' : 'Lost'} item · {match.category}</h2>
                  <p>{[match.otherRegion, match.otherDate && formatDate.format(new Date(match.otherDate + 'T00:00:00Z'))].filter(Boolean).join(' · ')}</p>
                </div>
                <p>{match.explanation}</p>
                <p className="text-sm">
                  {match.status === 'dismissed'
                    ? 'Dismissed'
                    : match.status === 'both_interested'
                      ? 'Both people are interested'
                      : match.response === 'interested'
                        ? 'Interest recorded'
                        : 'Potential match'} · Ranking score {match.score}/100
                </p>
                {match.status === 'potential' && match.response === 'pending' && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      className="button primary"
                      type="button"
                      disabled={Boolean(pending)}
                      onClick={() => void respond(match.id, 'interested')}
                    >
                      {pending === match.id ? 'Saving…' : 'Interested'}
                    </button>
                    <button
                      className="button secondary"
                      type="button"
                      disabled={Boolean(pending)}
                      onClick={() => void respond(match.id, 'dismissed')}
                    >
                      Dismiss
                    </button>
                  </div>
                )}

                {!verification && match.ownKind === 'lost' && match.status !== 'dismissed' && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-[#ebe8f3] pt-3">
                    {result.verificationEnabled ? (
                      <button
                        className="button secondary"
                        type="button"
                        disabled={Boolean(pending)}
                        onClick={() => void initiateVerification(match.id)}
                      >
                        <ShieldCheck size={17} aria-hidden="true" />
                        {pending === match.id ? 'Preparing verification…' : 'Verify ownership'}
                      </button>
                    ) : (
                      <p className="text-sm">Ownership verification is currently unavailable.</p>
                    )}
                  </div>
                )}

                {verification && (
                  <>
                    <VerificationCard
                      compact
                      verification={verification}
                      busy={pending === verification.id}
                      onSubmitAnswers={submitVerificationAnswers}
                      onReview={reviewVerification}
                    />
                    <Link className="text-link justify-self-start" to="/recovery">Open Recovery tracking</Link>
                  </>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {(offset > 0 || data.hasNext) && (
        <nav className="report-actions" aria-label="Match pages">
          <button className="button secondary" type="button" disabled={offset === 0 || Boolean(pending)} onClick={() => setOffset(offset - 20)}>
            Previous
          </button>
          <button className="button secondary" type="button" disabled={!data.hasNext || Boolean(pending)} onClick={() => setOffset(offset + 20)}>
            Next
          </button>
        </nav>
      )}
    </section>
  )
}

function errorMessage(failure: unknown) {
  return failure instanceof Error && failure.name === 'Error' ? failure.message : 'Matches are temporarily unavailable. Try again.'
}
