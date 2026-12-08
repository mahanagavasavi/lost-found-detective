import type { SupabaseAccess } from '../auth/context'

export type MatchResponse = 'interested' | 'dismissed'
export interface MatchSummary {
  id: string
  status: 'potential' | 'both_interested' | 'dismissed'
  score: number
  explanation: string
  response: 'pending' | MatchResponse
  ownKind: 'lost' | 'found'
  category: string
  otherRegion: string | null
  otherDate: string | null
}
export interface MatchPage { matches: MatchSummary[]; hasNext: boolean; matchingEnabled: boolean }

export function createMatchesClient(access: SupabaseAccess, getToken: () => Promise<string>, send = fetch) {
  async function request(path: string, signal: AbortSignal, response?: MatchResponse) {
    const combined = AbortSignal.any([signal, access.signal, AbortSignal.timeout(15000)])
    function requireCurrent() {
      combined.throwIfAborted()
      if (!access.isCurrent()) throw new Error('Match access is not ready.')
    }
    requireCurrent()
    const token = await getToken()
    requireCurrent()
    const result = await send(path, {
      method: response ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, ...(response ? { 'Content-Type': 'application/json' } : {}) },
      body: response ? JSON.stringify({ response }) : undefined,
      signal: combined,
      cache: 'no-store',
      redirect: 'error',
    })
    const payload = result.status === 204 ? null : await result.json().catch(() => null)
    requireCurrent()
    if (!result.ok || (!response && !payload)) {
      throw new Error(typeof payload?.message === 'string' ? payload.message : 'Could not access matches. Try again.')
    }
    return payload
  }

  return {
    async list(offset: number, signal: AbortSignal): Promise<MatchPage> {
      const page = await request('/api/matches?offset=' + offset, signal)
      if (!Array.isArray(page.matches) || typeof page.hasNext !== 'boolean' || typeof page.matchingEnabled !== 'boolean') {
        throw new Error('Could not read matches. Try again.')
      }
      return page
    },
    async respond(id: string, response: MatchResponse, signal: AbortSignal) {
      await request('/api/matches/' + encodeURIComponent(id) + '/response', signal, response)
    },
  }
}
