import type { IncomingMessage, ServerResponse } from 'node:http'

function normalizeOrigin(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
    return url.origin
  } catch {
    return null
  }
}

export function buildAllowedOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const allowed = new Set<string>()

  const configured = env.ALLOWED_ORIGINS?.split(',') ?? []
  for (const entry of configured) {
    const origin = normalizeOrigin(entry)
    if (origin) allowed.add(origin)
  }

  for (const host of [env.VERCEL_URL, env.VERCEL_BRANCH_URL, env.VERCEL_PROJECT_PRODUCTION_URL]) {
    const trimmed = host?.trim()
    if (!trimmed) continue
    const origin = normalizeOrigin(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`)
    if (origin) allowed.add(origin)
  }

  if (env.VERCEL_ENV !== 'production' && env.NODE_ENV !== 'production') {
    allowed.add('http://localhost:5173')
    allowed.add('http://127.0.0.1:5173')
  }

  return allowed
}

function isSameHostOrigin(origin: string, request: IncomingMessage): boolean {
  const host = request.headers.host?.trim()
  if (!host) return false
  try {
    const parsed = new URL(origin)
    if (parsed.host !== host) return false
    const forwardedProto = typeof request.headers['x-forwarded-proto'] === 'string'
      ? request.headers['x-forwarded-proto'].split(',')[0].trim()
      : undefined
    const isLocalHost = host.startsWith('localhost:') || host.startsWith('127.0.0.1:') || host.startsWith('[::1]:')
      || host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
    if (parsed.protocol === 'https:') return true
    return parsed.protocol === 'http:' && (forwardedProto === 'http' || isLocalHost)
  } catch {
    return false
  }
}

export function applyCors(
  request: IncomingMessage,
  response: ServerResponse,
  allowedOrigins: Set<string>,
): { handled: boolean; allowed: boolean } {
  response.setHeader('Vary', 'Origin')
  const originHeader = request.headers.origin
  if (!originHeader) {
    if (request.method === 'OPTIONS') {
      response.writeHead(204).end()
      return { handled: true, allowed: true }
    }
    return { handled: false, allowed: true }
  }

  const normalized = normalizeOrigin(originHeader)
  const allowed = Boolean(
    normalized && (allowedOrigins.has(normalized) || isSameHostOrigin(normalized, request)),
  )

  if (allowed && normalized) {
    response.setHeader('Access-Control-Allow-Origin', normalized)
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    response.setHeader('Access-Control-Max-Age', '86400')
  }

  if (request.method === 'OPTIONS') {
    if (allowed) {
      response.writeHead(204).end()
    } else {
      response.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(JSON.stringify({ message: 'Origin not allowed.' }))
    }
    return { handled: true, allowed }
  }

  if (!allowed) {
    response.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify({ message: 'Origin not allowed.' }))
    return { handled: true, allowed: false }
  }

  return { handled: false, allowed: true }
}
