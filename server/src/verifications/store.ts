import sharp from 'sharp'
import { REPORT_IMAGE_BUCKET, REPORT_IMAGE_MAX_BYTES } from '../../../shared/report-image.js'
import type { VerificationSummary } from '../../../shared/verification.js'
import type { GeneratedChallenge, StoredChallenge, VerificationDecision } from './evaluate.js'
import type { FoundReportEvidence, LostReportContext, VerificationPhoto } from './gemini.js'

export interface VerificationMatchContext {
  matchId: string
  matchStatus: 'potential' | 'both_interested' | 'dismissed'
  isClaimant: boolean
  existingVerificationId: string | null
  foundReport: (FoundReportEvidence & { photoPath: string | null }) | null
  lostReport: LostReportContext | null
}

export interface VerificationForEvaluation {
  id: string
  isClaimant: boolean
  status: 'pending' | 'passed' | 'failed' | 'manual_review' | 'rejected'
  matchStatus: 'potential' | 'both_interested' | 'dismissed'
  usedPrivateDetails: boolean
  privateDetails: string | null
  challenges: StoredChallenge[]
}

export class DuplicateVerificationError extends Error {}

export function createVerificationStore(projectUrl?: string, projectKey?: string, send = fetch) {
  async function request(path: string, params?: Record<string, string>, payload?: object, allowConflict = false) {
    const key = projectKey?.trim()
    if (!projectUrl || !key?.startsWith('sb_secret_')) throw new Error('Verification data is unavailable.')
    const project = new URL(projectUrl)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(project.hostname)
    if ((project.protocol !== 'https:' && !(local && project.protocol === 'http:'))
      || project.username || project.password || project.pathname !== '/' || project.search || project.hash) {
      throw new Error('Verification data is unavailable.')
    }
    const endpoint = new URL(path, project)
    if (params) endpoint.search = new URLSearchParams(params).toString()
    const response = await send(endpoint, {
      method: payload ? 'POST' : 'GET',
      headers: { apikey: key, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    })
    if (allowConflict && response.status === 409) {
      await response.body?.cancel()
      throw new DuplicateVerificationError('Ownership verification has already been requested for this match.')
    }
    if (!response.ok) {
      const errorText = allowConflict ? await response.text().catch(() => '') : ''
      if (!allowConflict) await response.body?.cancel()
      if (allowConflict && errorText.includes('23505')) {
        throw new DuplicateVerificationError('Ownership verification has already been requested for this match.')
      }
      throw new Error('Verification data is unavailable.')
    }
    return response
  }

  async function rpc<T>(name: string, args: object, allowConflict = false): Promise<T> {
    const response = await request('/rest/v1/rpc/' + name, undefined, args, allowConflict)
    if (response.status === 204) return undefined as T
    return response.json()
  }

  return {
    list: (uid: string, offset: number) =>
      rpc<VerificationSummary[]>('list_user_verifications', { p_uid: uid, p_offset: offset }),
    get: (uid: string, verificationId: string) =>
      rpc<VerificationSummary | null>('get_user_verification', { p_uid: uid, p_verification: verificationId }),
    getMatchContext: (uid: string, matchId: string) =>
      rpc<VerificationMatchContext | null>('get_verification_match_context', { p_uid: uid, p_match: matchId }),
    async loadPhoto(reportId: string, objectPath: string | null): Promise<VerificationPhoto | null> {
      if (!objectPath || !objectPath.startsWith(reportId + '/')) return null
      const path = objectPath.split('/').map(encodeURIComponent).join('/')
      const response = await request('/storage/v1/object/authenticated/' + REPORT_IMAGE_BUCKET + '/' + path)
      if (Number(response.headers.get('content-length')) > REPORT_IMAGE_MAX_BYTES || !response.body) {
        await response.body?.cancel()
        throw new Error('Verification image exceeds its size limit.')
      }
      const chunks = []
      let length = 0
      const reader = response.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          length += value.byteLength
          if (length > REPORT_IMAGE_MAX_BYTES) {
            await reader.cancel()
            throw new Error('Verification image exceeds its size limit.')
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      const reduced = await sharp(Buffer.concat(chunks), { limitInputPixels: 24_000_000 })
        .resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true })
        .jpeg()
        .toBuffer()
      return { mimeType: 'image/jpeg', data: reduced.toString('base64') }
    },
    create: (uid: string, matchId: string, usedPrivateDetails: boolean, challenges: GeneratedChallenge[]) =>
      rpc<VerificationSummary | null>('create_ownership_verification', {
        p_uid: uid,
        p_match: matchId,
        p_used_private_details: usedPrivateDetails,
        p_challenges: challenges,
      }, true),
    getForEvaluation: (uid: string, verificationId: string) =>
      rpc<VerificationForEvaluation | null>('get_verification_for_evaluation', {
        p_uid: uid,
        p_verification: verificationId,
      }),
    recordEvaluation: (uid: string, verificationId: string, decision: VerificationDecision) =>
      rpc<VerificationSummary | null>('record_verification_evaluation', {
        p_uid: uid,
        p_verification: verificationId,
        p_status: decision.status,
        p_deterministic_score: decision.deterministicScore,
        p_ai_assessment: decision.aiAssessment,
        p_ai_confidence: decision.aiConfidence,
        p_decision_code: decision.decisionCode,
        p_results: decision.challengeResults,
      }),
    review: (uid: string, verificationId: string, decision: 'passed' | 'rejected') =>
      rpc<VerificationSummary | null>('review_ownership_verification', {
        p_uid: uid,
        p_verification: verificationId,
        p_decision: decision,
      }),
  }
}

export type VerificationStore = ReturnType<typeof createVerificationStore>
