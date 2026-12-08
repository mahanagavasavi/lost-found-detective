import type { IncomingMessage, RequestListener } from 'node:http'
import {
  InvalidVerificationInput,
  parseAnswerText,
  type ReviewDecision,
  type VerificationAnswerInput,
  type VerificationSummary,
} from '../../../shared/verification.js'
import { isFirebaseAuthRejection, type FirebaseAdminAuth } from '../auth/bootstrap.js'
import { decideVerificationOutcome } from './evaluate.js'
import type { EvaluateAnswersWithAi, GenerateChallenges } from './gemini.js'
import { DuplicateVerificationError, type VerificationStore } from './store.js'

const uuidPattern = '[\\da-f]{8}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{12}'
const uuidRegex = new RegExp(`^${uuidPattern}$`, 'i')
const initiateRoute = new RegExp(`^\\/api\\/matches\\/(${uuidPattern})\\/verification$`, 'i')
const detailRoute = new RegExp(`^\\/api\\/verifications\\/(${uuidPattern})$`, 'i')
const answersRoute = new RegExp(`^\\/api\\/verifications\\/(${uuidPattern})\\/answers$`, 'i')
const reviewRoute = new RegExp(`^\\/api\\/verifications\\/(${uuidPattern})\\/review$`, 'i')

export const verificationRoute = (path: string) =>
  path === '/api/verifications'
  || initiateRoute.test(path)
  || detailRoute.test(path)
  || answersRoute.test(path)
  || reviewRoute.test(path)

function sanitizeSummary(summary: VerificationSummary): VerificationSummary {
  return {
    id: summary.id,
    matchId: summary.matchId,
    role: summary.role,
    status: summary.status,
    category: summary.category,
    otherRegion: summary.otherRegion,
    otherDate: summary.otherDate,
    createdAt: summary.createdAt,
    submittedAt: summary.submittedAt,
    reviewedAt: summary.reviewedAt,
    questions: summary.questions.map(q => ({ id: q.id, prompt: q.prompt })),
    submittedAnswers: summary.submittedAnswers.map(a => ({
      questionId: a.questionId,
      prompt: a.prompt,
      answer: a.answer,
    })),
  }
}

async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) {
      request.resume()
      throw new InvalidVerificationInput('Request payload is too large.')
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    throw new InvalidVerificationInput('Send valid JSON data.')
  }
}

function parseAnswersPayload(input: unknown): VerificationAnswerInput[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidVerificationInput('Submit your verification answers.')
  }
  const obj = input as Record<string, unknown>
  if (Object.keys(obj).length !== 1 || !Array.isArray(obj.answers)) {
    throw new InvalidVerificationInput('Submit valid verification answers.')
  }
  if (obj.answers.length < 1 || obj.answers.length > 5) {
    throw new InvalidVerificationInput('Submit valid verification answers.')
  }
  const seen = new Set<string>()
  const parsed: VerificationAnswerInput[] = []
  for (const item of obj.answers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new InvalidVerificationInput('Submit valid verification answers.')
    }
    const entry = item as Record<string, unknown>
    if (Object.keys(entry).length !== 2 || typeof entry.questionId !== 'string' || !uuidRegex.test(entry.questionId)) {
      throw new InvalidVerificationInput('Submit valid verification answers.')
    }
    const id = entry.questionId.toLowerCase()
    if (seen.has(id)) {
      throw new InvalidVerificationInput('Submit one answer per question.')
    }
    seen.add(id)
    parsed.push({ questionId: id, answer: parseAnswerText(entry.answer) })
  }
  return parsed
}

function parseReviewPayload(input: unknown): ReviewDecision {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidVerificationInput('Choose Approve or Reject.')
  }
  const obj = input as Record<string, unknown>
  if (Object.keys(obj).length !== 1 || (obj.decision !== 'approve' && obj.decision !== 'reject')) {
    throw new InvalidVerificationInput('Choose Approve or Reject.')
  }
  return obj.decision
}

export type VerificationApiStore = Pick<
  VerificationStore,
  'list' | 'get' | 'getMatchContext' | 'loadPhoto' | 'create' | 'getForEvaluation' | 'recordEvaluation' | 'review'
>

export function createVerificationsHandler(
  auth: Pick<FirebaseAdminAuth, 'verifyIdToken' | 'getUser'>,
  store: VerificationApiStore,
  ai: { generateChallenges: GenerateChallenges; evaluateAnswers: EvaluateAnswersWithAi } | null,
): RequestListener {
  const inFlightInitiations = new Set<string>()
  const inFlightSubmissions = new Set<string>()
  const inFlightReviews = new Set<string>()

  return async (request, reply) => {
    reply.setHeader('Cache-Control', 'no-store')
    function json(code: number, body: unknown) {
      reply.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    }

    const [path, query] = (request.url ?? '/').split('?')
    if (!verificationRoute(path)) return json(404, { message: 'Verification not found.' })

    const initiateMatchId = path.match(initiateRoute)?.[1]?.toLowerCase()
    const detailId = path.match(detailRoute)?.[1]?.toLowerCase()
    const answersId = path.match(answersRoute)?.[1]?.toLowerCase()
    const reviewId = path.match(reviewRoute)?.[1]?.toLowerCase()
    const expectedMethod = path === '/api/verifications' || detailId ? 'GET' : 'POST'

    if (request.method !== expectedMethod) {
      reply.setHeader('Allow', expectedMethod)
      return json(405, { message: 'Method not supported.' })
    }

    const token = request.headers.authorization?.match(/^Bearer ([^\s,]+)$/i)?.[1]
    if (!token) return json(401, { message: 'Log in to access ownership verification.' })

    try {
      const identity = await auth.verifyIdToken(token, true)
      if (identity.role !== 'authenticated') return json(403, { message: 'Finish preparing data access first.' })
      const user = await auth.getUser(identity.uid)
      if (user.disabled) return json(401, { message: 'Log in to access ownership verification.' })
      if (user.customClaims?.role !== 'authenticated') return json(403, { message: 'Finish preparing data access first.' })

      if (path === '/api/verifications') {
        const offset = Number(new URLSearchParams(query).get('offset') ?? 0)
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483626) {
          return json(400, { message: 'Invalid verification page.' })
        }
        const rows = await store.list(identity.uid, offset)
        return json(200, {
          verifications: rows.slice(0, 20).map(sanitizeSummary),
          hasNext: rows.length > 20,
          verificationEnabled: Boolean(ai),
        })
      }

      if (detailId) {
        const verification = await store.get(identity.uid, detailId)
        if (!verification) return json(404, { message: 'Verification not found.' })
        return json(200, { verification: sanitizeSummary(verification) })
      }

      if (initiateMatchId) {
        if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) > 1024) {
          request.resume()
          return json(400, { message: 'Unexpected request body.' })
        }
        const body = await readJsonBody(request, 1024)
        if (body !== null && (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0)) {
          return json(400, { message: 'Unexpected request body.' })
        }
        if (inFlightInitiations.has(initiateMatchId)) {
          return json(409, { message: 'Ownership verification is already being prepared for this match.' })
        }
        inFlightInitiations.add(initiateMatchId)
        try {
          const context = await store.getMatchContext(identity.uid, initiateMatchId)
          if (!context) return json(404, { message: 'Match not found.' })
          if (!context.isClaimant) {
            return json(403, { message: 'Only the lost-item reporter can request ownership verification.' })
          }
          if (context.existingVerificationId) {
            return json(409, { message: 'Ownership verification has already been requested for this match.' })
          }
          if (context.matchStatus === 'dismissed') {
            return json(409, { message: 'Verification cannot be requested for a dismissed match.' })
          }
          if (!context.foundReport || !context.lostReport) {
            return json(404, { message: 'Match not found.' })
          }
          if (!ai) {
            return json(503, { message: 'Ownership verification is currently unavailable.' })
          }

          let foundPhoto = null
          try {
            foundPhoto = await store.loadPhoto(context.foundReport.id, context.foundReport.photoPath)
          } catch {
            foundPhoto = null
          }

          let challenges
          try {
            challenges = await ai.generateChallenges(context.foundReport, context.lostReport, foundPhoto)
          } catch {
            return json(503, { message: 'Could not generate verification questions. Try again.' })
          }

          const usedPrivateDetails = Boolean(context.foundReport.private_identifying_details?.trim())
          const created = await store.create(identity.uid, initiateMatchId, usedPrivateDetails, challenges)
          if (!created) return json(404, { message: 'Match not found.' })
          return json(201, { verification: sanitizeSummary(created) })
        } finally {
          inFlightInitiations.delete(initiateMatchId)
        }
      }

      if (answersId) {
        if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
          return json(415, { message: 'Send verification answers as JSON.' })
        }
        const answers = parseAnswersPayload(await readJsonBody(request, 16 * 1024))
        if (inFlightSubmissions.has(answersId)) {
          return json(409, { message: 'Verification answers are already being processed.' })
        }
        inFlightSubmissions.add(answersId)
        try {
          const record = await store.getForEvaluation(identity.uid, answersId)
          if (!record) return json(404, { message: 'Verification not found.' })
          if (!record.isClaimant) {
            return json(403, { message: 'Only the claimant can submit verification answers.' })
          }
          if (record.matchStatus === 'dismissed') {
            return json(409, { message: 'This match has been dismissed.' })
          }
          if (record.status !== 'pending') {
            return json(409, { message: 'Answers have already been submitted for this verification.' })
          }
          const challengeIds = new Set(record.challenges.map(c => c.id.toLowerCase()))
          if (answers.length !== challengeIds.size || answers.some(a => !challengeIds.has(a.questionId))) {
            return json(400, { message: 'Answer every verification question for this claim.' })
          }
          const answersByQuestionId = new Map(
            record.challenges.map(c => [
              c.id,
              answers.find(a => a.questionId === c.id.toLowerCase())!.answer,
            ]),
          )

          let aiEvaluation = null
          if (ai) {
            try {
              aiEvaluation = await ai.evaluateAnswers(record.challenges, record.privateDetails, answersByQuestionId)
            } catch {
              // Assistive AI failure or malformed output must never auto-approve or block safe review handling.
              aiEvaluation = null
            }
          }

          const decision = decideVerificationOutcome(
            record.challenges,
            answersByQuestionId,
            aiEvaluation,
            record.usedPrivateDetails,
          )
          const updated = await store.recordEvaluation(identity.uid, answersId, decision)
          if (!updated) {
            return json(409, { message: 'Answers have already been submitted for this verification.' })
          }
          return json(200, { verification: sanitizeSummary(updated) })
        } finally {
          inFlightSubmissions.delete(answersId)
        }
      }

      if (reviewId) {
        if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
          return json(415, { message: 'Send the review decision as JSON.' })
        }
        const decision = parseReviewPayload(await readJsonBody(request, 1024))
        if (inFlightReviews.has(reviewId)) {
          return json(409, { message: 'This verification is already being reviewed.' })
        }
        inFlightReviews.add(reviewId)
        try {
          const existing = await store.get(identity.uid, reviewId)
          if (!existing) return json(404, { message: 'Verification not found.' })
          if (existing.role !== 'reviewer') {
            return json(403, { message: 'Only the item holder can complete manual review.' })
          }
          if (existing.status !== 'manual_review') {
            return json(409, { message: 'This verification is not awaiting manual review.' })
          }
          const updated = await store.review(identity.uid, reviewId, decision === 'approve' ? 'passed' : 'rejected')
          if (!updated) {
            return json(409, { message: 'This verification is not awaiting manual review.' })
          }
          return json(200, { verification: sanitizeSummary(updated) })
        } finally {
          inFlightReviews.delete(reviewId)
        }
      }

      return json(404, { message: 'Verification not found.' })
    } catch (failure) {
      if (failure instanceof InvalidVerificationInput) return json(400, { message: failure.message })
      if (failure instanceof DuplicateVerificationError) return json(409, { message: failure.message })
      if (isFirebaseAuthRejection(failure)) return json(401, { message: 'Log in to access ownership verification.' })
      return json(503, { message: 'Ownership verification is temporarily unavailable. Try again.' })
    }
  }
}
