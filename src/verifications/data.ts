import type { SupabaseAccess } from '../auth/context'
import {
  isVerificationSummary,
  type ReviewDecision,
  type VerificationAnswerInput,
  type VerificationSummary,
} from '../../shared/verification.ts'

export interface VerificationPage {
  verifications: VerificationSummary[]
  hasNext: boolean
  verificationEnabled: boolean
}

export function createVerificationsClient(access: SupabaseAccess, getToken: () => Promise<string>, send = fetch) {
  async function request(path: string, signal: AbortSignal, method: 'GET' | 'POST' = 'GET', body?: unknown) {
    const combined = AbortSignal.any([signal, access.signal, AbortSignal.timeout(20000)])
    function requireCurrent() {
      combined.throwIfAborted()
      if (!access.isCurrent()) throw new Error('Verification access is not ready.')
    }
    requireCurrent()
    const token = await getToken()
    requireCurrent()
    const result = await send(path, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: combined,
      cache: 'no-store',
      redirect: 'error',
    })
    const payload = await result.json().catch(() => null)
    requireCurrent()
    if (!result.ok || !payload || typeof payload !== 'object') {
      throw new Error(typeof payload?.message === 'string' ? payload.message : 'Could not access ownership verification. Try again.')
    }
    return payload as Record<string, unknown>
  }

  return {
    async list(offset: number, signal: AbortSignal): Promise<VerificationPage> {
      const page = await request('/api/verifications?offset=' + offset, signal)
      if (!Array.isArray(page.verifications)
        || !page.verifications.every(isVerificationSummary)
        || typeof page.hasNext !== 'boolean'
        || typeof page.verificationEnabled !== 'boolean') {
        throw new Error('Could not read verifications. Try again.')
      }
      return {
        verifications: page.verifications,
        hasNext: page.hasNext,
        verificationEnabled: page.verificationEnabled,
      }
    },

    async get(id: string, signal: AbortSignal): Promise<VerificationSummary> {
      const payload = await request('/api/verifications/' + encodeURIComponent(id), signal)
      if (!isVerificationSummary(payload.verification)) {
        throw new Error('Could not read verification details. Try again.')
      }
      return payload.verification
    },

    async initiate(matchId: string, signal: AbortSignal): Promise<VerificationSummary> {
      const payload = await request('/api/matches/' + encodeURIComponent(matchId) + '/verification', signal, 'POST')
      if (!isVerificationSummary(payload.verification)) {
        throw new Error('Could not start ownership verification. Try again.')
      }
      return payload.verification
    },

    async submitAnswers(id: string, answers: VerificationAnswerInput[], signal: AbortSignal): Promise<VerificationSummary> {
      const payload = await request(
        '/api/verifications/' + encodeURIComponent(id) + '/answers',
        signal,
        'POST',
        { answers },
      )
      if (!isVerificationSummary(payload.verification)) {
        throw new Error('Could not verify your answers. Try again.')
      }
      return payload.verification
    },

    async review(id: string, decision: ReviewDecision, signal: AbortSignal): Promise<VerificationSummary> {
      const payload = await request(
        '/api/verifications/' + encodeURIComponent(id) + '/review',
        signal,
        'POST',
        { decision },
      )
      if (!isVerificationSummary(payload.verification)) {
        throw new Error('Could not save your review decision. Try again.')
      }
      return payload.verification
    },
  }
}

export type VerificationsClient = ReturnType<typeof createVerificationsClient>
