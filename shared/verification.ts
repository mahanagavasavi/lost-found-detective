export const verificationStatuses = ['pending', 'passed', 'failed', 'manual_review', 'rejected'] as const
export type VerificationStatus = typeof verificationStatuses[number]
export type VerificationRole = 'claimant' | 'reviewer'
export type ReviewDecision = 'approve' | 'reject'

export const VERIFICATION_ANSWER_MAX_LENGTH = 500

export interface VerificationQuestion {
  id: string
  prompt: string
}

export interface VerificationSubmittedAnswer {
  questionId: string
  prompt: string
  answer: string
}

export interface VerificationSummary {
  id: string
  matchId: string
  role: VerificationRole
  status: VerificationStatus
  category: string
  otherRegion: string | null
  otherDate: string | null
  createdAt: string
  submittedAt: string | null
  reviewedAt: string | null
  questions: VerificationQuestion[]
  submittedAnswers: VerificationSubmittedAnswer[]
}

export interface VerificationAnswerInput {
  questionId: string
  answer: string
}

export class InvalidVerificationInput extends Error {}

export function parseAnswerText(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidVerificationInput('Answer every verification question.')
  const trimmed = value.trim()
  if (!trimmed) throw new InvalidVerificationInput('Answer every verification question.')
  if ([...trimmed].length > VERIFICATION_ANSWER_MAX_LENGTH || trimmed.includes('\0')) {
    throw new InvalidVerificationInput(`Keep each answer within ${VERIFICATION_ANSWER_MAX_LENGTH} characters.`)
  }
  return trimmed
}

export function isVerificationSummary(value: unknown): value is VerificationSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return typeof v.id === 'string'
    && typeof v.matchId === 'string'
    && (v.role === 'claimant' || v.role === 'reviewer')
    && verificationStatuses.some(status => status === v.status)
    && typeof v.category === 'string'
    && (v.otherRegion === null || typeof v.otherRegion === 'string')
    && (v.otherDate === null || typeof v.otherDate === 'string')
    && typeof v.createdAt === 'string'
    && (v.submittedAt === null || typeof v.submittedAt === 'string')
    && (v.reviewedAt === null || typeof v.reviewedAt === 'string')
    && Array.isArray(v.questions)
    && v.questions.every(q =>
      q && typeof q === 'object' && !Array.isArray(q)
      && typeof (q as Record<string, unknown>).id === 'string'
      && typeof (q as Record<string, unknown>).prompt === 'string'
      && !Object.hasOwn(q, 'expected_answer')
      && !Object.hasOwn(q, 'expectedAnswer'))
    && Array.isArray(v.submittedAnswers)
    && v.submittedAnswers.every(a =>
      a && typeof a === 'object' && !Array.isArray(a)
      && typeof (a as Record<string, unknown>).questionId === 'string'
      && typeof (a as Record<string, unknown>).prompt === 'string'
      && typeof (a as Record<string, unknown>).answer === 'string')
}
