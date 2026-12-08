import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createMatchesHandler } from '../src/matches/api.js'
import { geminiParts } from '../src/matches/gemini.js'
import { candidateScore, parseAnalysis, shortlist, summarizeMatch, type MatchReport } from '../src/matches/scoring.js'
import { createMatchStore, type MatchSummary } from '../src/matches/store.js'
import { scanNextReport } from '../src/matches/worker.js'

const report = (kind: 'lost' | 'found', changes: Partial<MatchReport> = {}): MatchReport => ({
  id: kind + '-report', reporter_uid: kind + '-owner', kind, status: 'submitted',
  title: 'Black leather wallet', description: 'Black leather wallet near the station.',
  category: 'Wallets and purses', occurrence_date: '2026-12-01',
  city: 'Pune', state_or_union_territory: 'Maharashtra', approximate_location: 'PRIVATE PRECISE LOCATION',
  updated_at: '2026-12-02T00:00:00Z', photos: [], ...changes,
})
const analysis = parseAnalysis(JSON.stringify({
  reasoning: 'consistent_description', similarities: ['description', 'area'], missing_information: ['photos'], confidence: 0.8,
}))

test('selects eligible opposite reports and rejects self, same owner, malformed timeline and unrelated reports', () => {
  const lost = report('lost')
  const found = report('found')
  assert.ok(candidateScore(lost, found)! >= 65)
  for (const invalid of [
    lost, report('found', { reporter_uid: lost.reporter_uid }), report('found', { category: 'Keys' }),
    report('found', { occurrence_date: '2026-11-30' }), report('found', { occurrence_date: '2027-02-01' }),
    report('found', { state_or_union_territory: 'Goa' }), report('found', { status: 'draft' }),
    report('found', { title: 'belt', description: 'unrelated' }),
  ]) assert.equal(candidateScore(lost, invalid), null)
  assert.equal(shortlist(lost, [found, ...Array.from({ length: 6 }, (_, i) => report('found', { id: 'found' + i }))]).length, 3)
  assert.equal(summarizeMatch(50, { ...analysis, reasoning: 'contradictory', confidence: 1 }, 2), null)
})

test('validates Gemini schema and prevents model output or sensitive inputs from becoming a public explanation', () => {
  for (const invalid of [
    'not JSON', JSON.stringify({ ...analysis, confidence: 1.5 }),
    JSON.stringify({ ...analysis, reasoning: 'PRIVATE MARK' }),
    JSON.stringify({ ...analysis, similarities: ['description', 'description'] }),
    JSON.stringify({ ...analysis, secret: 'private detail' }),
  ]) assert.throws(() => parseAnalysis(invalid))
  const sensitive = { ...report('lost', { description: 'Wallet. Email person@example.test.' }), private_identifying_details: 'PRIVATE MARK' }
  const parts = geminiParts(sensitive, report('found'), [{ data: 'fake-inline-image', mimeType: 'image/jpeg' }, null])
  const serialized = JSON.stringify(parts)
  assert.doesNotMatch(serialized, /PRIVATE MARK|PRIVATE PRECISE LOCATION|person@example|lost-owner|lost-report/)
  assert.match(serialized, /fake-inline-image/)
  assert.match(summarizeMatch(74, analysis, 0)!.explanation, /descriptions appear consistent/)
  assert.doesNotMatch(summarizeMatch(74, analysis, 0)!.explanation, /PRIVATE|example/)
})

test('worker keeps canonical pairs and skips an existing evaluation of the same revision', async () => {
  const migration = readFileSync(new URL('../../../../supabase/migrations/20261208000200_match_candidates.sql', import.meta.url), 'utf8')
  assert.match(migration, /unique \(lost_report_id, found_report_id\)/)
  assert.match(migration, /on conflict \(lost_report_id, found_report_id\) do update/)
  const saved: string[][] = []
  let revision: string | undefined
  const lost = report('lost')
  const found = report('found')
  const worker = {
    claim: async () => ({ report_id: found.id, revision: found.updated_at, lease_id: 'lease' }),
    finish: async (_job: unknown, success: boolean) => { assert.equal(success, true) },
    getReport: async () => found,
    candidates: async () => [lost],
    photo: async () => null,
    existing: async () => revision ? { evidence_revision: revision, lost_response: 'pending', found_response: 'pending' } : undefined,
    save: async (a: string, b: string, _result: unknown, checked: string) => { saved.push([a, b]); revision = checked },
  }
  let analyses = 0
  const analyze = async () => { analyses++; return analysis }
  await scanNextReport(worker, analyze)
  await scanNextReport(worker, analyze)
  assert.deepEqual(saved, [[lost.id, found.id]])
  assert.equal(analyses, 1)
})

test('Gemini failure and malformed response keep work retryable without persisting a fabricated score', async () => {
  for (const model of [async () => { throw new Error('Provider unavailable') }, async () => parseAnalysis('{}')]) {
    let finished: boolean | undefined
    await scanNextReport({
      claim: async () => ({ report_id: 'lost-report', revision: '2026-12-02T00:00:00Z', lease_id: 'lease' }),
      finish: async (_job, success) => { finished = success },
      getReport: async () => report('lost'),
      candidates: async () => [report('found')],
      photo: async () => null,
      existing: async () => undefined,
      save: async () => assert.fail('No score may be saved when analysis fails'),
    }, model)
    assert.equal(finished, false)
  }
})

test('Supabase read boundaries exclude private fields and scope responses to the verified UID', async () => {
  const calls: string[] = []
  const store = createMatchStore('https://project.example.test', 'sb_secret_fixture', async (input, options) => {
    calls.push(String(input))
    if (String(input).includes('/rpc/respond_to_match')) {
      assert.deepEqual(JSON.parse(String(options?.body)), { p_uid: 'verified', p_match: 'match', p_response: 'interested' })
      return Response.json(false)
    }
    return Response.json([])
  })
  await store.candidates(report('lost'))
  const query = new URL(calls[0]).searchParams
  assert.equal(query.get('kind'), 'eq.found')
  assert.equal(query.get('reporter_uid'), 'neq.lost-owner')
  assert.doesNotMatch(query.get('select')!, /private_identifying_details/)
  assert.equal(await store.respond('verified', 'match', 'interested'), false)
})

test('matches API verifies ownership context, filters private data and handles API failure', async t => {
  const id = '30000000-0000-4000-8000-000000000001'
  const row = {
    id, status: 'potential', score: 80, explanation: 'Descriptions appear consistent.', response: 'pending',
    ownKind: 'lost', category: 'Keys', otherRegion: 'Delhi', otherDate: '2026-12-01',
    private_identifying_details: 'PRIVATE MARK', approximate_location: 'PRIVATE PRECISE LOCATION',
  } satisfies MatchSummary & Record<string, unknown>
  let unavailable = false
  const server = createServer(createMatchesHandler({
    async verifyIdToken(token, checkRevoked) { assert.equal(checkRevoked, true); return { uid: token, role: 'authenticated' } },
    async getUser() { return { disabled: false, customClaims: { role: 'authenticated' } } },
  }, {
    list: async uid => {
      if (unavailable) throw new Error('PRIVATE SERVICE ERROR')
      return uid === 'owner' ? [row] : []
    },
    respond: async (uid, matchId, response) => uid === 'owner' && matchId === id && response === 'interested',
  }, true))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}/api/matches`
  assert.equal((await fetch(origin)).status, 401)
  const list = await fetch(origin, { headers: { Authorization: 'Bearer owner' } })
  const payload = await list.text()
  assert.match(payload, /Descriptions appear consistent/)
  assert.doesNotMatch(payload, /PRIVATE|approximate_location/)
  const outsider = await fetch(origin, { headers: { Authorization: 'Bearer other' } })
  assert.deepEqual((await outsider.json()).matches, [])
  const answer = (uid: string, body: object) => fetch(origin + '/' + id + '/response', {
    method: 'POST', headers: { Authorization: 'Bearer ' + uid, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal((await answer('other', { response: 'interested' })).status, 404)
  assert.equal((await answer('other', { response: 'interested', uid: 'owner' })).status, 400)
  assert.equal((await answer('owner', { response: 'interested' })).status, 204)
  unavailable = true
  const failure = await fetch(origin, { headers: { Authorization: 'Bearer owner' } })
  assert.equal(failure.status, 503)
  assert.doesNotMatch(await failure.text(), /PRIVATE SERVICE ERROR/)
})
