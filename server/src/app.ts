import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createBootstrapHandler, type FirebaseAdminAuth } from './auth/bootstrap.js'
import { applyCors, buildAllowedOrigins } from './cors.js'
import { initializeFirebaseAdmin } from './firebase-admin.js'
import { createReportImageStore } from './images/store.js'
import { createUploadReportImageHandler, isReportImageRoute } from './images/upload.js'
import { createMatchesHandler, matchesRoute } from './matches/api.js'
import { createGeminiAnalyzer, type AnalyzePair } from './matches/gemini.js'
import { createMatchStore, type MatchStore } from './matches/store.js'
import { scanNextReport } from './matches/worker.js'
import { createReportStore } from './reports/store.js'
import { createSubmitReportHandler } from './reports/submit.js'
import { createVerificationsHandler, verificationRoute } from './verifications/api.js'
import { createGeminiVerificationService } from './verifications/gemini.js'
import { createVerificationStore } from './verifications/store.js'

export interface AppDependencies {
  env?: NodeJS.ProcessEnv
  auth?: FirebaseAdminAuth
  matchStore?: MatchStore
  analyzePair?: AnalyzePair
}

function hasValidCronBearer(header: string | undefined, secret: string | undefined): boolean {
  const expected = secret?.trim()
  if (!expected) return false
  const provided = header?.match(/^Bearer\s+(\S+)$/i)?.[1]
  if (!provided) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function createApp(deps: AppDependencies = {}) {
  const env = deps.env ?? process.env
  const allowedOrigins = buildAllowedOrigins(env)
  const supabaseUrl = env.SUPABASE_URL?.trim()
  const supabaseKey = env.SUPABASE_SECRET_KEY?.trim()
  const geminiKey = env.GEMINI_API_KEY?.trim()
  const geminiModel = env.GEMINI_MODEL?.trim() || undefined
  const supabaseConfigured = Boolean(supabaseUrl && supabaseKey?.startsWith('sb_secret_'))

  let authError: Error | null = null
  let auth: FirebaseAdminAuth | null = deps.auth ?? null
  if (!auth) {
    try {
      auth = initializeFirebaseAdmin(env)
    } catch (failure) {
      authError = failure instanceof Error ? failure : new Error('Firebase Admin initialization failed.')
    }
  }

  const matchStore = deps.matchStore ?? createMatchStore(supabaseUrl, supabaseKey)
  const analyzePair = deps.analyzePair ?? (geminiKey ? createGeminiAnalyzer(geminiKey, geminiModel) : undefined)

  const bootstrap = auth ? createBootstrapHandler(auth) : null
  const submitReport = auth ? createSubmitReportHandler(auth, createReportStore(supabaseUrl, supabaseKey)) : null
  const uploadImage = auth ? createUploadReportImageHandler(auth, createReportImageStore(supabaseUrl, supabaseKey)) : null
  const matches = auth ? createMatchesHandler(auth, matchStore, Boolean(geminiKey)) : null
  const verifications = auth
    ? createVerificationsHandler(
        auth,
        createVerificationStore(supabaseUrl, supabaseKey),
        geminiKey ? createGeminiVerificationService(geminiKey, geminiModel) : null,
      )
    : null

  async function handler(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Cache-Control', 'no-store')
    const cors = applyCors(request, response, allowedOrigins)
    if (cors.handled) return

    const path = request.url?.split('?')[0] ?? '/'

    if (path === '/api/health') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.setHeader('Allow', 'GET, HEAD')
        response.writeHead(405, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Method not supported.' }))
        return
      }
      const ok = Boolean(auth && !authError && supabaseConfigured)
      response.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' })
      if (request.method === 'HEAD') {
        response.end()
        return
      }
      response.end(JSON.stringify({
        ok,
        service: 'lost-found-detective-api',
        checks: {
          firebaseConfigured: Boolean(auth && !authError),
          supabaseConfigured,
          matchingEnabled: Boolean(geminiKey),
          verificationEnabled: Boolean(geminiKey),
        },
      }))
      return
    }

    if (path === '/api/cron/match-scan') {
      if (request.method !== 'GET' && request.method !== 'POST') {
        response.setHeader('Allow', 'GET, POST')
        response.writeHead(405, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Method not supported.' }))
        return
      }
      if (!hasValidCronBearer(request.headers.authorization, env.CRON_SECRET)) {
        response.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Unauthorized.' }))
        return
      }
      if (!analyzePair || !supabaseConfigured) {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, scanned: 0, matchingEnabled: false }))
        return
      }
      let scanned = 0
      try {
        for (let i = 0; i < 3; i++) {
          await scanNextReport(matchStore, analyzePair)
          scanned++
        }
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, scanned, matchingEnabled: true }))
      } catch {
        response.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, message: 'Match scan temporarily unavailable.' }))
      }
      return
    }

    if (!bootstrap || !submitReport || !uploadImage || !matches || !verifications) {
      response.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Server configuration is unavailable.' }))
      return
    }

    if (verificationRoute(path)) {
      await verifications(request, response)
      return
    }
    if (matchesRoute(path)) {
      await matches(request, response)
      return
    }
    if (path === '/api/reports') {
      await submitReport(request, response)
      return
    }
    if (isReportImageRoute(path)) {
      await uploadImage(request, response)
      return
    }
    await bootstrap(request, response)
  }

  return { handler, matchStore, analyzePair }
}
