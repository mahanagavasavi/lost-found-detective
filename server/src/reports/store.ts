import { createHash } from 'node:crypto'
import type { ReportFields } from '../../../shared/report.js'

export type SubmitReport = (uid: string, requestId: string, fields: ReportFields) => Promise<string>

function reportId(uid: string, requestId: string) {
  const hex = createHash('sha256').update(JSON.stringify([uid, requestId])).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function createReportStore(projectUrl?: string, projectKey?: string, send = fetch): SubmitReport {
  return async (uid, requestId, fields) => {
    const key = projectKey?.trim()
    if (!projectUrl || !key?.startsWith('sb_secret_')) throw new Error('Report storage is unavailable.')
    const url = new URL(projectUrl)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('Report storage is unavailable.')
    }

    async function insert(table: string, conflictKey: string, row: object, apiKey: string) {
      const endpoint = new URL('/rest/v1/' + table, url)
      endpoint.searchParams.set('on_conflict', conflictKey)
      const response = await send(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          apikey: apiKey,
          'Content-Type': 'application/json',
          Prefer: 'resolution=ignore-duplicates,return=minimal',
        },
        body: JSON.stringify(row),
        signal: AbortSignal.timeout(10000),
      })
      await response.body?.cancel()
      if (!response.ok) throw new Error('Report storage is unavailable.')
    }

    await insert('profiles', 'firebase_uid', { firebase_uid: uid }, key)
    const id = reportId(uid, requestId)
    await insert('reports', 'id', {
      ...fields,
      id,
      reporter_uid: uid,
      status: 'submitted',
      submitted_at: new Date().toISOString(),
    }, key)
    return id
  }
}
