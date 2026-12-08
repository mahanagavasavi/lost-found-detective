import type { AnalyzePair, MatchPhoto } from './gemini.js'
import { shortlist, summarizeMatch, type MatchReport } from './scoring.js'
import type { MatchStore } from './store.js'

type WorkerStore = Pick<MatchStore, 'claim' | 'finish' | 'getReport' | 'candidates' | 'photo' | 'existing' | 'save'>

function compareRevision(a: string, b: string) {
  const submillis = (value: string) => (value.match(/\.(\d+)/)?.[1] ?? '').padEnd(6, '0').slice(3)
  return Date.parse(a) - Date.parse(b) || submillis(a).localeCompare(submillis(b))
}

export async function scanNextReport(store: WorkerStore, analyze: AnalyzePair) {
  const job = await store.claim()
  if (!job) return
  let succeeded = true
  try {
    const source = await store.getReport(job.report_id)
    if (!source) return
    const candidates = shortlist(source, await store.candidates(source))
    const photos = new Map<string, Promise<MatchPhoto | null>>()

    function loadPhoto(report: MatchReport) {
      const existing = photos.get(report.id)
      if (existing) return existing
      const loaded = store.photo(report)
      photos.set(report.id, loaded)
      return loaded
    }

    for (const candidate of candidates) {
      const [lost, found] = source.kind === 'lost' ? [source, candidate.report] : [candidate.report, source]
      const revision = [lost.updated_at, found.updated_at, lost.photos[0]?.ready_at, found.photos[0]?.ready_at]
        .filter((value): value is string => Boolean(value))
        .sort((a, b) => compareRevision(b, a))[0]
      try {
        const previous = await store.existing(lost.id, found.id)
        if (previous && (previous.lost_response !== 'pending' || previous.found_response !== 'pending' ||
            compareRevision(previous.evidence_revision, revision) >= 0)) continue
        const pairPhotos = await Promise.all([loadPhoto(lost), loadPhoto(found)])
        const analysis = await analyze(lost, found, pairPhotos)
        const result = summarizeMatch(candidate.score, analysis, pairPhotos.filter(Boolean).length)
        if (result || previous) await store.save(lost.id, found.id, result, revision)
      } catch {
        // Keep successful pairs. Delay and retry this scan without logging reports or model output.
        succeeded = false
      }
    }
  } catch {
    succeeded = false
  } finally {
    await store.finish(job, succeeded)
  }
}

export function startMatchWorker(store: WorkerStore, analyze: AnalyzePair) {
  let running = false
  async function tick() {
    if (running) return
    running = true
    try {
      await scanNextReport(store, analyze)
    } catch {
      // A database outage or missing migration must not interrupt the HTTP API.
      // An unfinished scan becomes eligible again when its lease expires.
    } finally {
      running = false
    }
  }
  void tick()
  const timer = setInterval(() => void tick(), 15000)
  timer.unref()
}
