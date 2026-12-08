export const challengeModes = ['exact_normalized', 'numeric_or_code', 'keyword_set', 'semantic'] as const
export type ChallengeMode = typeof challengeModes[number]
export type DeterministicVerdict = 'pass' | 'partial' | 'fail' | 'uncertain'
export type AiChallengeVerdict = 'match' | 'partial' | 'mismatch' | 'uncertain'
export type AiOverallAssessment = 'consistent' | 'partial' | 'inconsistent' | 'uncertain'

export interface GeneratedChallenge {
  prompt: string
  expected_answer: string
  match_mode: ChallengeMode
  required_tokens: string[]
}

export interface StoredChallenge extends GeneratedChallenge {
  id: string
  position: number
}

export interface AiEvaluationResult {
  assessments: Array<{
    question_id: string
    verdict: AiChallengeVerdict
    confidence: number
  }>
  overall_assessment: AiOverallAssessment
  confidence: number
}

export interface VerificationDecision {
  status: 'passed' | 'failed' | 'manual_review'
  deterministicScore: number
  aiAssessment: AiOverallAssessment | 'unavailable'
  aiConfidence: number | null
  decisionCode: string
  challengeResults: Array<{
    question_id: string
    claimant_answer: string
    deterministic_verdict: DeterministicVerdict
    ai_verdict: AiChallengeVerdict
  }>
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'onto', 'near',
  'are', 'was', 'were', 'has', 'have', 'had', 'its', 'there', 'their', 'about',
  'your', 'you', 'what', 'which', 'where', 'when', 'how', 'describe', 'item',
])

const REFUSAL_PHRASES = new Set([
  'dont know', 'do not know', 'not sure', 'no idea', 'unknown', 'na', 'n/a', 'none', 'nothing',
])

export function normalizeText(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
}

function stripNonAlnum(value: string): string {
  return normalizeText(value).replace(/[^\p{L}\p{N}]+/gu, '')
}

function extractCodes(value: string): string[] {
  const norm = normalizeText(value)
  const matches = norm.match(/\b[\p{L}\p{N}-]*\d[\p{L}\p{N}-]*\b/gu) ?? []
  const codes = new Set<string>()
  for (const m of matches) {
    const compact = m.replace(/[^\p{L}\p{N}]/gu, '')
    if (compact) codes.add(compact)
  }
  const mergedDigits = norm.replace(/[-\s]+/g, '').match(/\d{3,}/g) ?? []
  for (const d of mergedDigits) codes.add(d)
  return [...codes]
}

function extractWords(value: string): string[] {
  const matches = normalizeText(value).match(/[\p{L}\p{N}]{2,}/gu) ?? []
  return [...new Set(matches.filter(word => !STOPWORDS.has(word)))]
}

function editDistanceOne(a: string, b: string): boolean {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0
  let j = 0
  let diffs = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++
      j++
    } else {
      diffs++
      if (diffs > 1) return false
      if (a.length > b.length) i++
      else if (b.length > a.length) j++
      else { i++; j++ }
    }
  }
  if (i < a.length || j < b.length) diffs++
  return diffs <= 1
}

function wordMatches(target: string, candidateWords: string[]): boolean {
  for (const candidate of candidateWords) {
    if (candidate === target) return true
    if (target.length >= 4 && candidate.length >= 4) {
      if ((candidate.startsWith(target) || target.startsWith(candidate)) && Math.abs(candidate.length - target.length) <= 3) {
        return true
      }
      if (target.length >= 5 && editDistanceOne(target, candidate)) {
        return true
      }
    }
  }
  return false
}

export function hasSensitiveLeak(
  prompt: string,
  expectedAnswer: string,
  requiredTokens: string[],
  privateDetails: string | null,
  sensitiveContext: Array<string | null> = [],
): boolean {
  const normPrompt = normalizeText(prompt)
  const normExpected = normalizeText(expectedAnswer)
  const compactPrompt = stripNonAlnum(prompt)
  const compactExpected = stripNonAlnum(expectedAnswer)

  if (/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/i.test(prompt) || /https?:\/\/\S+/i.test(prompt)) {
    return true
  }
  if (compactExpected.length >= 3 && compactPrompt.includes(compactExpected)) {
    return true
  }

  const secretSources = [expectedAnswer, privateDetails ?? '', ...sensitiveContext.map(v => v ?? '')]
  for (const source of secretSources) {
    for (const code of extractCodes(source)) {
      if (code.length >= 2 && compactPrompt.includes(code)) {
        return true
      }
    }
  }

  if (privateDetails) {
    const compactPrivate = stripNonAlnum(privateDetails)
    if (compactPrivate.length >= 14) {
      for (let i = 0; i <= compactPrivate.length - 14; i++) {
        if (compactPrompt.includes(compactPrivate.slice(i, i + 14))) return true
      }
    }
  }

  for (const ctx of sensitiveContext) {
    if (!ctx) continue
    const compactCtx = stripNonAlnum(ctx)
    if (compactCtx.length >= 6 && compactPrompt.includes(compactCtx)) {
      return true
    }
  }

  const promptWords = extractWords(prompt)
  const expectedTokens = [...new Set([
    ...extractWords(expectedAnswer),
    ...requiredTokens.flatMap(t => extractWords(t)),
  ])]

  if (expectedTokens.length > 0) {
    const leakedCount = expectedTokens.filter(token => promptWords.includes(token)).length
    if (leakedCount >= 2 || (expectedTokens.length <= 2 && leakedCount >= 1 && (normPrompt.startsWith('is ') || normPrompt.startsWith('does ')))) {
      return true
    }
    if (leakedCount / expectedTokens.length >= 0.5 && leakedCount >= 1) {
      return true
    }
  }

  if (normExpected.length >= 5 && normPrompt.includes(normExpected)) {
    return true
  }

  return false
}

export function parseGeneratedChallenges(
  text: string | undefined,
  privateDetails: string | null,
  sensitiveContext: Array<string | null> = [],
): GeneratedChallenge[] {
  if (!text || text.length > 8000) throw new Error('Invalid verification questions.')
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid verification questions.')
  }
  const obj = parsed as Record<string, unknown>
  if (Object.keys(obj).length !== 1 || !Array.isArray(obj.questions)) {
    throw new Error('Invalid verification questions.')
  }
  if (obj.questions.length < 1 || obj.questions.length > 4) {
    throw new Error('Invalid verification questions.')
  }

  const valid: GeneratedChallenge[] = []
  const seenPrompts = new Set<string>()

  for (const raw of obj.questions) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Invalid verification questions.')
    }
    const q = raw as Record<string, unknown>
    if (Object.keys(q).length !== 4
      || typeof q.prompt !== 'string'
      || typeof q.expected_answer !== 'string'
      || !challengeModes.some(m => m === q.match_mode)
      || !Array.isArray(q.required_tokens)) {
      throw new Error('Invalid verification questions.')
    }

    const prompt = q.prompt.trim()
    const expectedAnswer = q.expected_answer.trim()
    const matchMode = q.match_mode as ChallengeMode
    const requiredTokens = q.required_tokens
      .filter((t): t is string => typeof t === 'string')
      .map(t => normalizeText(t))
      .filter(Boolean)
      .slice(0, 12)

    if (prompt.length < 5 || prompt.length > 300 || prompt.includes('\0')
      || expectedAnswer.length < 1 || expectedAnswer.length > 500 || expectedAnswer.includes('\0')) {
      throw new Error('Invalid verification questions.')
    }

    if (hasSensitiveLeak(prompt, expectedAnswer, requiredTokens, privateDetails, sensitiveContext)) {
      continue
    }

    const dedupeKey = normalizeText(prompt)
    if (seenPrompts.has(dedupeKey)) continue
    seenPrompts.add(dedupeKey)

    valid.push({
      prompt,
      expected_answer: expectedAnswer,
      match_mode: matchMode,
      required_tokens: [...new Set(requiredTokens)],
    })
  }

  if (valid.length === 0) {
    throw new Error('Invalid verification questions.')
  }

  return valid
}

export function evaluateChallengeDeterministic(
  challenge: Pick<StoredChallenge, 'expected_answer' | 'match_mode' | 'required_tokens'>,
  claimantAnswer: string,
): { verdict: DeterministicVerdict; score: number } {
  const normClaimant = normalizeText(claimantAnswer)
  const normExpected = normalizeText(challenge.expected_answer)
  const compactClaimant = stripNonAlnum(claimantAnswer)
  const compactExpected = stripNonAlnum(challenge.expected_answer)

  if (!compactClaimant) return { verdict: 'fail', score: 0 }
  if (REFUSAL_PHRASES.has(normClaimant) && normExpected !== 'none') {
    return { verdict: 'fail', score: 0 }
  }
  if (compactClaimant === compactExpected) {
    return { verdict: 'pass', score: 1 }
  }

  const expectedCodes = [...new Set([
    ...extractCodes(challenge.expected_answer),
    ...challenge.required_tokens.flatMap(t => extractCodes(t)),
  ])]
  const claimantCodes = extractCodes(claimantAnswer)

  if (challenge.match_mode === 'numeric_or_code') {
    if (expectedCodes.length > 0) {
      const allExpectedMatched = expectedCodes.every(code => claimantCodes.includes(code))
      const hasWrongCode = claimantCodes.some(code => !expectedCodes.includes(code))
      if (allExpectedMatched && !hasWrongCode) return { verdict: 'pass', score: 1 }
      return { verdict: 'fail', score: 0 }
    }
  }

  if (challenge.match_mode === 'exact_normalized') {
    const escaped = normExpected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (normExpected.length >= 2 && new RegExp(`(?:^|\\b)${escaped}(?:\\b|$)`, 'u').test(normClaimant)) {
      return { verdict: 'pass', score: 1 }
    }
  }

  if (expectedCodes.length > 0 && claimantCodes.length > 0) {
    const anyExpectedMatched = expectedCodes.some(code => claimantCodes.includes(code))
    const hasWrongCode = claimantCodes.some(code => !expectedCodes.includes(code))
    if (!anyExpectedMatched && hasWrongCode) {
      return { verdict: 'fail', score: 0 }
    }
  }

  const targetTokens = challenge.required_tokens.length > 0
    ? [...new Set(challenge.required_tokens.flatMap(t => extractWords(t)))]
    : extractWords(challenge.expected_answer)
  const claimantWords = extractWords(claimantAnswer)

  if (targetTokens.length === 0) {
    return { verdict: 'uncertain', score: 0.4 }
  }

  const matchedCount = targetTokens.filter(token => wordMatches(token, claimantWords)).length
  const recall = matchedCount / targetTokens.length

  if (recall >= 0.8 && (expectedCodes.length === 0 || expectedCodes.every(code => claimantCodes.includes(code)))) {
    return { verdict: 'pass', score: 1 }
  }
  if (recall >= 0.35) {
    return { verdict: 'partial', score: recall }
  }
  if (recall > 0) {
    return { verdict: 'uncertain', score: recall }
  }
  return { verdict: 'fail', score: 0 }
}

const aiVerdicts = ['match', 'partial', 'mismatch', 'uncertain'] as const
const overallAssessments = ['consistent', 'partial', 'inconsistent', 'uncertain'] as const

export function parseEvaluationResponse(text: string | undefined, questionIds: string[]): AiEvaluationResult {
  if (!text || text.length > 6000) throw new Error('Invalid evaluation analysis.')
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid evaluation analysis.')
  }
  const obj = parsed as Record<string, unknown>
  if (Object.keys(obj).length !== 3
    || !Array.isArray(obj.assessments)
    || !overallAssessments.some(a => a === obj.overall_assessment)
    || typeof obj.confidence !== 'number'
    || !Number.isFinite(obj.confidence)
    || obj.confidence < 0
    || obj.confidence > 1) {
    throw new Error('Invalid evaluation analysis.')
  }

  if (obj.assessments.length !== questionIds.length) {
    throw new Error('Invalid evaluation analysis.')
  }

  const expectedIds = new Set(questionIds)
  const seenIds = new Set<string>()
  const assessments: AiEvaluationResult['assessments'] = []

  for (const item of obj.assessments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid evaluation analysis.')
    }
    const a = item as Record<string, unknown>
    if (Object.keys(a).length !== 3
      || typeof a.question_id !== 'string'
      || !expectedIds.has(a.question_id)
      || seenIds.has(a.question_id)
      || !aiVerdicts.some(v => v === a.verdict)
      || typeof a.confidence !== 'number'
      || !Number.isFinite(a.confidence)
      || a.confidence < 0
      || a.confidence > 1) {
      throw new Error('Invalid evaluation analysis.')
    }
    seenIds.add(a.question_id)
    assessments.push({
      question_id: a.question_id,
      verdict: a.verdict as AiChallengeVerdict,
      confidence: a.confidence,
    })
  }

  return {
    assessments,
    overall_assessment: obj.overall_assessment as AiOverallAssessment,
    confidence: obj.confidence,
  }
}

export function decideVerificationOutcome(
  challenges: StoredChallenge[],
  answersByQuestionId: Map<string, string>,
  aiEvaluation: AiEvaluationResult | null,
  usedPrivateDetails: boolean,
): VerificationDecision {
  const detResults = challenges.map(challenge => {
    const answer = answersByQuestionId.get(challenge.id) ?? ''
    const det = evaluateChallengeDeterministic(challenge, answer)
    return { challenge, answer, det }
  })

  const total = detResults.length
  const deterministicScore = Math.round(
    (detResults.reduce((sum, item) => sum + item.det.score, 0) / Math.max(1, total)) * 100,
  )
  const passCount = detResults.filter(item => item.det.verdict === 'pass').length
  const partialCount = detResults.filter(item => item.det.verdict === 'partial').length
  const failCount = detResults.filter(item => item.det.verdict === 'fail').length
  const codeFail = detResults.some(
    item => item.challenge.match_mode === 'numeric_or_code' && item.det.verdict === 'fail',
  )

  const aiById = new Map(aiEvaluation?.assessments.map(a => [a.question_id, a.verdict]) ?? [])

  const challengeResults = detResults.map(item => ({
    question_id: item.challenge.id,
    claimant_answer: item.answer,
    deterministic_verdict: item.det.verdict,
    ai_verdict: aiById.get(item.challenge.id) ?? 'uncertain',
  }))

  let status: 'passed' | 'failed' | 'manual_review'
  let decisionCode: string

  // Deterministic checks always gate ownership: Gemini alone can never approve.
  if (deterministicScore === 0 || failCount === total || (failCount > 0 && passCount === 0 && partialCount === 0)) {
    status = 'failed'
    decisionCode = 'deterministic_mismatch'
  } else if (codeFail && passCount === 0) {
    status = 'failed'
    decisionCode = 'deterministic_code_mismatch'
  } else if (!aiEvaluation) {
    status = 'manual_review'
    decisionCode = 'ai_unavailable_manual_review'
  } else if (
    usedPrivateDetails
    && deterministicScore >= 80
    && failCount === 0
    && partialCount === 0
    && passCount === total
    && aiEvaluation.overall_assessment === 'consistent'
    && aiEvaluation.confidence >= 0.7
    && !aiEvaluation.assessments.some(a => a.verdict === 'mismatch')
  ) {
    status = 'passed'
    decisionCode = 'deterministic_and_ai_passed'
  } else if (deterministicScore < 50 && aiEvaluation.overall_assessment === 'inconsistent' && passCount === 0) {
    status = 'failed'
    decisionCode = 'deterministic_and_ai_failed'
  } else {
    status = 'manual_review'
    decisionCode = !usedPrivateDetails
      ? 'no_private_details_manual_review'
      : 'uncertain_manual_review'
  }

  return {
    status,
    deterministicScore,
    aiAssessment: aiEvaluation ? aiEvaluation.overall_assessment : 'unavailable',
    aiConfidence: aiEvaluation ? Number(aiEvaluation.confidence.toFixed(3)) : null,
    decisionCode,
    challengeResults,
  }
}
