import sharp from 'sharp'
import { isReportImageMime, REPORT_IMAGE_BUCKET, REPORT_IMAGE_MAX_BYTES } from '../../../shared/report-image.js'
import { dateOffset, maxGapDays, type MatchReport } from './scoring.js'

export interface MatchJob { report_id: string; revision: string; lease_id: string }
export interface MatchSummary {
  id: string; status: 'potential' | 'both_interested' | 'dismissed'; score: number
  explanation: string; response: 'pending' | 'interested' | 'dismissed'; ownKind: 'lost' | 'found'
  category: string; otherRegion: string | null; otherDate: string | null
}
export type MatchResponse = 'interested' | 'dismissed'

const reportSelect = [
  'id', 'reporter_uid', 'kind', 'status', 'title', 'description', 'category', 'occurrence_date',
  'city', 'state_or_union_territory', 'approximate_location', 'updated_at',
  'photos:report_images(object_path,content_type,ready_at)',
].join(',')
const photoQuery = { 'photos.status': 'eq.ready', 'photos.order': 'ready_at.desc,id.desc', 'photos.limit': '1' }

export function createMatchStore(projectUrl?: string, projectKey?: string, send = fetch) {
  async function request(path: string, params?: Record<string, string>, payload?: object) {
    const key = projectKey?.trim()
    if (!projectUrl || !key?.startsWith('sb_secret_')) throw new Error('Matching data is unavailable.')
    const project = new URL(projectUrl)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(project.hostname)
    if ((project.protocol !== 'https:' && !(local && project.protocol === 'http:')) ||
      project.username || project.password || project.pathname !== '/' || project.search || project.hash) {
      throw new Error('Matching data is unavailable.')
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
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Matching data is unavailable.')
    }
    return response
  }

  async function rpc<T>(name: string, args: object): Promise<T> {
    const response = await request('/rest/v1/rpc/' + name, undefined, args)
    if (response.status === 204) return undefined as T
    return response.json()
  }

  async function readReports(filters: Record<string, string>): Promise<MatchReport[]> {
    const response = await request('/rest/v1/reports', { select: reportSelect, ...photoQuery, ...filters })
    return response.json()
  }

  return {
    async claim() { return (await rpc<MatchJob[]>('claim_match_scan', {})).at(0) },
    async finish(job: MatchJob, succeeded: boolean) {
      await rpc('finish_match_scan', { p_report: job.report_id, p_lease: job.lease_id, p_revision: job.revision, p_succeeded: succeeded })
    },
    async getReport(id: string) {
      return (await readReports({ id: 'eq.' + id, status: 'eq.submitted', limit: '1' })).at(0)
    },
    async candidates(source: MatchReport) {
      if (!source.category || !source.state_or_union_territory || !source.occurrence_date ||
          !/^\d{4}-\d{2}-\d{2}$/.test(source.occurrence_date)) return []
      const date = source.occurrence_date
      const [from, to] = source.kind === 'lost' ? [date, dateOffset(date, maxGapDays)] : [dateOffset(date, -maxGapDays), date]
      return readReports({
        status: 'eq.submitted', kind: source.kind === 'lost' ? 'eq.found' : 'eq.lost',
        category: 'eq.' + source.category, state_or_union_territory: 'eq.' + source.state_or_union_territory,
        reporter_uid: 'neq.' + source.reporter_uid,
        and: `(occurrence_date.gte.${from},occurrence_date.lte.${to})`,
        order: source.kind === 'lost' ? 'occurrence_date.asc,id.asc' : 'occurrence_date.desc,id.asc', limit: '60',
      })
    },
    async photo(report: MatchReport) {
      const image = report.photos[0]
      if (!image || !isReportImageMime(image.content_type) || !image.object_path.startsWith(report.id + '/')) return null
      const path = image.object_path.split('/').map(encodeURIComponent).join('/')
      const response = await request('/storage/v1/object/authenticated/' + REPORT_IMAGE_BUCKET + '/' + path)
      if (Number(response.headers.get('content-length')) > REPORT_IMAGE_MAX_BYTES || !response.body) {
        await response.body?.cancel()
        throw new Error('Matching image exceeds its size limit.')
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
            throw new Error('Matching image exceeds its size limit.')
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      const reduced = await sharp(Buffer.concat(chunks), { limitInputPixels: 24_000_000 })
        .resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true })
        .jpeg().toBuffer()
      return { mimeType: 'image/jpeg', data: reduced.toString('base64') }
    },
    async existing(lost: string, found: string) {
      const response = await request('/rest/v1/match_candidates', {
        lost_report_id: 'eq.' + lost, found_report_id: 'eq.' + found,
        select: 'evidence_revision,lost_response,found_response', limit: '1',
      })
      const rows: { evidence_revision: string; lost_response: string; found_response: string }[] = await response.json()
      return rows.at(0)
    },
    async save(lost: string, found: string, result: { score: number; explanation: string } | null, revision: string) {
      await rpc('save_match_candidate', {
        p_lost: lost, p_found: found, p_score: result?.score ?? null,
        p_explanation: result?.explanation ?? null, p_revision: revision,
      })
    },
    list: (uid: string, offset: number) => rpc<MatchSummary[]>('list_user_matches', { p_uid: uid, p_offset: offset }),
    respond: (uid: string, id: string, response: MatchResponse) => rpc<boolean>('respond_to_match', {
      p_uid: uid, p_match: id, p_response: response,
    }),
  }
}

export type MatchStore = ReturnType<typeof createMatchStore>
