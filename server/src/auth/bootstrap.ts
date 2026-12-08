import type { RequestListener } from 'node:http'

export interface FirebaseAdminAuth {
  verifyIdToken(token: string, checkRevoked: true): Promise<{ uid: string; role?: unknown }>
  getUser(uid: string): Promise<{ disabled: boolean; customClaims?: Record<string, unknown> }>
  setCustomUserClaims(uid: string, claims: Record<string, unknown>): Promise<void>
}

const unauthorizedCodes = new Set([
  'auth/argument-error',
  'auth/invalid-argument',
  'auth/invalid-id-token',
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/user-disabled',
  'auth/user-not-found',
  'auth/tenant-id-mismatch',
])

export function isFirebaseAuthRejection(failure: unknown) {
  const code = typeof failure === 'object' && failure !== null && 'code' in failure
    ? failure.code : undefined
  return typeof code === 'string' && unauthorizedCodes.has(code)
}

type BootstrapResult = 'ready' | 'role-conflict' | 'unauthorized'

export function createBootstrapHandler(auth: FirebaseAdminAuth): RequestListener {
  // This is the sole claim writer. Coordination here is local to this process.
  const pending = new Map<string, Promise<BootstrapResult>>()

  async function assignRole(uid: string): Promise<BootstrapResult> {
    const user = await auth.getUser(uid)
    if (user.disabled) return 'unauthorized'

    const claims = user.customClaims ?? {}
    if (claims.role === 'authenticated') return 'ready'
    if (Object.hasOwn(claims, 'role')) return 'role-conflict'

    await auth.setCustomUserClaims(uid, { ...claims, role: 'authenticated' })
    return 'ready'
  }

  async function provision(uid: string) {
    const existing = pending.get(uid)
    if (existing) return existing

    const operation = assignRole(uid)
    pending.set(uid, operation)
    try {
      return await operation
    } finally {
      pending.delete(uid)
    }
  }

  return async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')

    function error(status: number, code: string) {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ code }))
    }

    if (request.url?.split('?')[0] !== '/api/auth/bootstrap') {
      return error(404, 'not_found')
    }
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST')
      return error(405, 'method_not_allowed')
    }
    if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0) {
      request.resume()
      return error(400, 'unexpected_body')
    }

    const token = request.headers.authorization?.match(/^Bearer ([^\s,]+)$/i)?.[1]
    if (!token) return error(401, 'invalid_token')

    try {
      const { uid } = await auth.verifyIdToken(token, true)
      const result = await provision(uid)
      if (result === 'unauthorized') return error(401, 'invalid_token')
      if (result === 'role-conflict') return error(409, 'role_conflict')
      response.writeHead(204).end()
    } catch (failure) {
      if (isFirebaseAuthRejection(failure)) {
        return error(401, 'invalid_token')
      }
      return error(503, 'bootstrap_unavailable')
    }
  }
}
