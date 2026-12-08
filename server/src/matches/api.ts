import type { IncomingMessage, RequestListener } from 'node:http'
import { isFirebaseAuthRejection, type FirebaseAdminAuth } from '../auth/bootstrap.js'
import type { MatchStore } from './store.js'

const responseRoute = /^\/api\/matches\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/response$/i
export const matchesRoute = (path: string) => path === '/api/matches' || responseRoute.test(path)

async function readResponse(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > 1024) { request.resume(); return null }
    chunks.push(chunk)
  }
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!input || Object.keys(input).length !== 1) return null
    return input.response === 'interested' || input.response === 'dismissed' ? input.response : null
  } catch {
    return null
  }
}

export function createMatchesHandler(
  auth: Pick<FirebaseAdminAuth, 'verifyIdToken' | 'getUser'>,
  store: Pick<MatchStore, 'list' | 'respond'>,
  matchingEnabled: boolean,
): RequestListener {
  return async (request, reply) => {
    reply.setHeader('Cache-Control', 'no-store')
    function json(code: number, body: unknown) {
      reply.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    }

    const [path, query] = (request.url ?? '/').split('?')
    const id = path.match(responseRoute)?.[1]
    const method = id ? 'POST' : 'GET'
    if (!matchesRoute(path)) return json(404, { message: 'Match not found.' })
    if (request.method !== method) {
      reply.setHeader('Allow', method)
      return json(405, { message: 'Method not supported.' })
    }
    const token = request.headers.authorization?.match(/^Bearer ([^\s,]+)$/i)?.[1]
    if (!token) return json(401, { message: 'Log in to access matches.' })

    try {
      const identity = await auth.verifyIdToken(token, true)
      if (identity.role !== 'authenticated') return json(403, { message: 'Finish preparing data access first.' })
      const user = await auth.getUser(identity.uid)
      if (user.disabled) return json(401, { message: 'Log in to access matches.' })
      if (user.customClaims?.role !== 'authenticated') return json(403, { message: 'Finish preparing data access first.' })

      if (!id) {
        const offset = Number(new URLSearchParams(query).get('offset') ?? 0)
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483626) {
          return json(400, { message: 'Invalid matches page.' })
        }
        const rows = await store.list(identity.uid, offset)
        const matches = rows.slice(0, 20).map(row => ({
          id: row.id, score: row.score, status: row.status, explanation: row.explanation,
          response: row.response, ownKind: row.ownKind, category: row.category,
          otherRegion: row.otherRegion, otherDate: row.otherDate,
        }))
        return json(200, { matches, hasNext: rows.length > 20, matchingEnabled })
      }

      if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        return json(415, { message: 'Send a JSON response.' })
      }
      const response = await readResponse(request)
      if (!response) return json(400, { message: 'Choose Interested or Dismiss.' })
      if (!await store.respond(identity.uid, id, response)) {
        return json(404, { message: 'This match is unavailable or has already been reviewed.' })
      }
      reply.writeHead(204).end()
    } catch (failure) {
      if (isFirebaseAuthRejection(failure)) return json(401, { message: 'Log in to access matches.' })
      return json(503, { message: 'Matches are temporarily unavailable. Try again.' })
    }
  }
}
