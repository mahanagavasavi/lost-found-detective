import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAnswerText, InvalidVerificationInput } from '../shared/verification.ts'
import { createVerificationsClient } from '../src/verifications/data.ts'

const matchId = '40000000-0000-4000-8000-000000000001'
const verificationId = '40000000-0000-4000-8000-000000000010'
const questionId = '40000000-0000-4000-8000-000000000011'

const sampleVerification = (overrides = {}) => ({
  id: verificationId,
  matchId,
  role: 'claimant',
  status: 'pending',
  category: 'Electronics',
  otherRegion: 'Maharashtra',
  otherDate: '2026-12-01',
  createdAt: '2026-12-02T00:00:00Z',
  submittedAt: null,
  reviewedAt: null,
  questions: [{ id: questionId, prompt: 'What sticker is on the back?' }],
  submittedAnswers: [],
  ...overrides,
})

test('initiates, lists, submits answers, and reviews verifications using current Firebase token', async () => {
  const session = new globalThis.AbortController()
  const signal = new globalThis.AbortController().signal
  let token = 'token-1'
  const calls = []

  const client = createVerificationsClient(
    { signal: session.signal, isCurrent: () => !session.signal.aborted },
    async () => token,
    async (url, options) => {
      calls.push({ url, options })
      if (url === `/api/matches/${matchId}/verification`) {
        return globalThis.Response.json({ verification: sampleVerification() }, { status: 201 })
      }
      if (url.startsWith('/api/verifications?offset=')) {
        return globalThis.Response.json({
          verifications: [sampleVerification()],
          hasNext: false,
          verificationEnabled: true,
        })
      }
      if (url === `/api/verifications/${verificationId}/answers`) {
        return globalThis.Response.json({
          verification: sampleVerification({
            status: 'manual_review',
            submittedAt: '2026-12-02T01:00:00Z',
            submittedAnswers: [{ questionId, prompt: 'What sticker is on the back?', answer: 'Blue butterfly' }],
          }),
        })
      }
      if (url === `/api/verifications/${verificationId}/review`) {
        return globalThis.Response.json({
          verification: sampleVerification({
            role: 'reviewer',
            status: 'passed',
            submittedAt: '2026-12-02T01:00:00Z',
            reviewedAt: '2026-12-02T02:00:00Z',
          }),
        })
      }
      return globalThis.Response.json({ message: 'Not found' }, { status: 404 })
    },
  )

  const initiated = await client.initiate(matchId, signal)
  assert.equal(initiated.status, 'pending')
  token = 'token-2'
  const page = await client.list(0, signal)
  assert.equal(page.verifications.length, 1)
  const answered = await client.submitAnswers(verificationId, [{ questionId, answer: 'Blue butterfly' }], signal)
  assert.equal(answered.status, 'manual_review')
  const reviewed = await client.review(verificationId, 'approve', signal)
  assert.equal(reviewed.status, 'passed')

  assert.equal(calls[0].options.headers.Authorization, 'Bearer token-1')
  assert.equal(calls[1].options.headers.Authorization, 'Bearer token-2')
  assert.deepEqual(JSON.parse(calls[2].options.body), {
    answers: [{ questionId, answer: 'Blue butterfly' }],
  })
  assert.deepEqual(JSON.parse(calls[3].options.body), { decision: 'approve' })

  session.abort()
  await assert.rejects(client.list(0, signal))
})

test('rejects API failures, malformed envelopes, and responses containing leaked expected answers', async () => {
  const signal = new globalThis.AbortController().signal
  const access = { signal, isCurrent: () => true }
  const getToken = async () => 'fixture-token'

  const unavailable = createVerificationsClient(
    access,
    getToken,
    async () => globalThis.Response.json({ message: 'Ownership verification is temporarily unavailable.' }, { status: 503 }),
  )
  await assert.rejects(unavailable.initiate(matchId, signal), /temporarily unavailable/)

  const leaked = createVerificationsClient(
    access,
    getToken,
    async () => globalThis.Response.json({
      verification: sampleVerification({
        questions: [{ id: questionId, prompt: 'What code?', expected_answer: '4821' }],
      }),
    }),
  )
  await assert.rejects(leaked.get(verificationId, signal), /Could not read verification details/)

  const malformedList = createVerificationsClient(
    access,
    getToken,
    async () => globalThis.Response.json({ wrong: true }),
  )
  await assert.rejects(malformedList.list(0, signal), /Could not read verifications/)

  assert.throws(() => parseAnswerText('   '), InvalidVerificationInput)
  assert.throws(() => parseAnswerText('x'.repeat(501)), InvalidVerificationInput)
  assert.throws(() => parseAnswerText('bad\0text'), InvalidVerificationInput)
  assert.equal(parseAnswerText('  4821  '), '4821')
})
