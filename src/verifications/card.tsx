import { useState, type FormEvent } from 'react'
import { CheckCircle2, Clock, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react'
import {
  InvalidVerificationInput,
  parseAnswerText,
  VERIFICATION_ANSWER_MAX_LENGTH,
  type ReviewDecision,
  type VerificationAnswerInput,
  type VerificationStatus,
  type VerificationSummary,
} from '../../shared/verification.ts'

const statusLabels: Record<VerificationStatus, string> = {
  pending: 'Pending answers',
  passed: 'Ownership verified',
  failed: 'Verification failed',
  manual_review: 'Manual review',
  rejected: 'Claim rejected',
}

function StatusBadge({ status }: { status: VerificationStatus }) {
  const Icon = status === 'passed' ? ShieldCheck
    : status === 'manual_review' ? ShieldAlert
      : status === 'failed' || status === 'rejected' ? XCircle
        : Clock
  return (
    <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
      <Icon size={16} aria-hidden="true" />
      {statusLabels[status]}
    </span>
  )
}

function statusGuidance(verification: VerificationSummary): string {
  const isClaimant = verification.role === 'claimant'
  switch (verification.status) {
    case 'pending':
      return isClaimant
        ? 'Answer the item-specific questions below to verify ownership.'
        : 'Waiting for the claimant to submit their verification answers.'
    case 'passed':
      return isClaimant
        ? 'Your ownership claim has been verified.'
        : 'Ownership has been verified for this claim.'
    case 'failed':
      return isClaimant
        ? 'Your answers did not match the private item details. Repeated submissions are closed for this claim.'
        : 'The claimant did not pass automated verification.'
    case 'manual_review':
      return isClaimant
        ? 'Your answers need review by the item holder before a decision can be made.'
        : 'Review the claimant’s answers against your item details and approve or reject this claim.'
    case 'rejected':
      return isClaimant
        ? 'This ownership claim was rejected after review.'
        : 'You rejected this ownership claim.'
  }
}

export function VerificationCard({
  verification,
  busy,
  onSubmitAnswers,
  onReview,
  compact = false,
}: {
  verification: VerificationSummary
  busy: boolean
  onSubmitAnswers: (id: string, answers: VerificationAnswerInput[]) => Promise<void>
  onReview?: (id: string, decision: ReviewDecision) => Promise<void>
  compact?: boolean
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [validationError, setValidationError] = useState('')

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setValidationError('')
    try {
      const answers = verification.questions.map(question => ({
        questionId: question.id,
        answer: parseAnswerText(drafts[question.id] ?? ''),
      }))
      void onSubmitAnswers(verification.id, answers)
    } catch (failure) {
      setValidationError(failure instanceof InvalidVerificationInput ? failure.message : 'Answer every verification question.')
    }
  }

  return (
    <div className={compact ? 'grid gap-3 border-t border-[#ebe8f3] pt-3' : 'grid gap-3'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <StatusBadge status={verification.status} />
        <span className="text-sm">
          {verification.role === 'claimant' ? 'Claimant request' : 'Found-item review'}
        </span>
      </div>
      <p className="text-sm">{statusGuidance(verification)}</p>

      {verification.role === 'claimant' && verification.status === 'pending' && verification.questions.length > 0 && (
        <form className="form-flow" onSubmit={submit} aria-busy={busy}>
          {verification.questions.map((question, index) => (
            <label key={question.id}>
              Question {index + 1}: {question.prompt}
              <textarea
                rows={2}
                required
                maxLength={VERIFICATION_ANSWER_MAX_LENGTH}
                disabled={busy}
                value={drafts[question.id] ?? ''}
                onChange={event => {
                  const value = event.currentTarget.value
                  setDrafts(current => ({ ...current, [question.id]: value }))
                  if (validationError) setValidationError('')
                }}
              />
            </label>
          ))}
          {validationError && <p className="notice auth-error" role="alert">{validationError}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="button primary" disabled={busy}>
              {busy ? 'Submitting…' : 'Submit answers'}
            </button>
          </div>
        </form>
      )}

      {verification.submittedAnswers.length > 0 && (
        <dl className="grid gap-2 rounded-lg bg-[#fbf9ff] p-3">
          {verification.submittedAnswers.map((entry, index) => (
            <div key={entry.questionId} className="grid gap-0.5">
              <dt className="text-sm font-semibold">Q{index + 1}: {entry.prompt}</dt>
              <dd className="text-sm">{entry.answer}</dd>
            </div>
          ))}
        </dl>
      )}

      {verification.role === 'reviewer' && verification.status === 'manual_review' && onReview && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => void onReview(verification.id, 'approve')}
          >
            <CheckCircle2 size={17} aria-hidden="true" />
            {busy ? 'Saving…' : 'Approve ownership'}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => void onReview(verification.id, 'reject')}
          >
            Reject claim
          </button>
        </div>
      )}
    </div>
  )
}
