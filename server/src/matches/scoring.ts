import type { ReportKind } from '../../../shared/report.js'

export const maxGapDays = 30
export const reasons = ['consistent_appearance', 'consistent_description', 'mixed_evidence', 'contradictory', 'insufficient'] as const
export const similarities = ['appearance', 'item_type', 'description', 'timing', 'area'] as const
export const missingFields = ['photos', 'distinctive_features', 'timing', 'appearance'] as const

export interface MatchReport {
  id: string
  reporter_uid: string
  kind: ReportKind
  status: string
  title: string | null
  description: string | null
  category: string | null
  occurrence_date: string | null
  city: string | null
  state_or_union_territory: string | null
  approximate_location: string | null
  updated_at: string
  photos: { object_path: string; content_type: string; ready_at: string }[]
}

export interface Analysis {
  reasoning: typeof reasons[number]
  similarities: typeof similarities[number][]
  missing_information: typeof missingFields[number][]
  confidence: number
}

export function dateOffset(date: string, days: number) {
  return new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10)
}

function normalize(text: string | null) {
  return (text ?? '').normalize('NFKC').trim().toLowerCase()
}

function terms(report: MatchReport) {
  return new Set(normalize(`${report.title ?? ''} ${report.description ?? ''}`).match(/[\p{L}]{3,}/gu) ?? [])
}

export function candidateScore(a: MatchReport, b: MatchReport): number | null {
  if (a.id === b.id || a.reporter_uid === b.reporter_uid || a.kind === b.kind ||
      a.status !== 'submitted' || b.status !== 'submitted' || !a.category || a.category !== b.category ||
      !a.state_or_union_territory || a.state_or_union_territory !== b.state_or_union_territory) return null
  const [lost, found] = a.kind === 'lost' ? [a, b] : [b, a]
  if (!lost.occurrence_date || !found.occurrence_date) return null
  const gap = (Date.parse(found.occurrence_date) - Date.parse(lost.occurrence_date)) / 86400000
  if (!Number.isFinite(gap) || gap < 0 || gap > maxGapDays) return null
  const left = terms(a)
  const right = terms(b)
  const shared = [...left].filter(word => right.has(word)).length
  if (!shared && !(a.photos.length && b.photos.length)) return null
  const sameCity = Boolean(normalize(a.city) && normalize(a.city) === normalize(b.city))
  const sameApproximateArea = sameCity && Boolean(normalize(a.approximate_location) &&
    normalize(a.approximate_location) === normalize(b.approximate_location))
  return Math.min(85, 35 + (sameCity ? 15 : 0) + (sameApproximateArea ? 5 : 0)
    + Math.round(20 * (1 - gap / maxGapDays)) + Math.min(shared * 4, 15))
}

export function shortlist(source: MatchReport, candidates: MatchReport[]) {
  return candidates.flatMap(report => {
    const score = candidateScore(source, report)
    return score === null || score < 50 ? [] : [{ report, score }]
  }).sort((a, b) => b.score - a.score || a.report.id.localeCompare(b.report.id)).slice(0, 3)
}

export function parseAnalysis(text: string | undefined): Analysis {
  if (!text || text.length > 4000) throw new Error('Invalid matching analysis.')
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid matching analysis.')
  const v = value as Record<string, unknown>
  function allowed<const T extends readonly string[]>(list: T, candidate: unknown): candidate is T[number] {
    return list.some(item => item === candidate)
  }
  function allowedList<const T extends readonly string[]>(list: T, input: unknown): input is T[number][] {
    return Array.isArray(input) && input.length <= list.length && new Set(input).size === input.length
      && input.every(item => allowed(list, item))
  }
  if (Object.keys(v).length !== 4 || !allowed(reasons, v.reasoning) ||
    !allowedList(similarities, v.similarities) || !allowedList(missingFields, v.missing_information) ||
    typeof v.confidence !== 'number' || !Number.isFinite(v.confidence) || v.confidence < 0 || v.confidence > 1) {
    throw new Error('Invalid matching analysis.')
  }
  return { reasoning: v.reasoning, similarities: v.similarities, missing_information: v.missing_information, confidence: v.confidence }
}

export function summarizeMatch(deterministic: number, analysis: Analysis, photoCount: number) {
  if (analysis.reasoning === 'contradictory' || analysis.reasoning === 'insufficient') return null
  const signals = analysis.similarities.filter(signal => signal !== 'appearance' || photoCount === 2)
  const score = Math.min(100, deterministic + Math.round(analysis.confidence * 15))
  if (!signals.length || score < 65) return null
  const labels = { appearance: 'visible appearance', item_type: 'item type', description: 'description', timing: 'timing', area: 'general area' }
  const missing = { photos: 'photos', distinctive_features: 'distinctive features', timing: 'more precise timing', appearance: 'appearance details' }
  const lead = analysis.reasoning === 'consistent_appearance' && photoCount === 2
    ? 'The photos appear consistent.' : analysis.reasoning === 'consistent_description'
      ? 'The descriptions appear consistent.' : 'The available evidence is mixed.'
  return {
    score,
    explanation: `${lead} Similar signals include ${signals.map(signal => labels[signal]).join(', ')}.` +
      (analysis.missing_information.length ? ` More information needed: ${analysis.missing_information.map(key => missing[key]).join(', ')}.` : ''),
  }
}
