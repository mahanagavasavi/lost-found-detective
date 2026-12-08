import { applicationDefault, cert, getApp, getApps, initializeApp, type ServiceAccount } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'

const defaultProjectId = 'lost-found-detective'

export interface ParsedServiceAccount extends ServiceAccount {
  projectId: string
  clientEmail: string
  privateKey: string
}

export function isProductionEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VERCEL === '1' || env.VERCEL === 'true' || env.NODE_ENV === 'production'
}

export function parseFirebaseServiceAccount(raw: string, expectedProjectId: string): ParsedServiceAccount {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must not be empty.')
  }

  let jsonText = trimmed
  if (!trimmed.startsWith('{')) {
    try {
      jsonText = Buffer.from(trimmed, 'base64').toString('utf8').trim()
    } catch {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is invalid.')
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must be valid JSON.')
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must be a JSON object.')
  }

  const record = parsed as Record<string, unknown>
  const projectId = typeof record.project_id === 'string' ? record.project_id.trim() : ''
  const clientEmail = typeof record.client_email === 'string' ? record.client_email.trim() : ''
  const rawPrivateKey = typeof record.private_key === 'string' ? record.private_key : ''
  const privateKey = rawPrivateKey.replace(/\\n/g, '\n').trim()

  if (!projectId || !clientEmail || !clientEmail.includes('@') || !privateKey) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is missing required service account fields.')
  }
  if (!privateKey.includes('-----BEGIN') || !privateKey.includes('PRIVATE KEY-----')) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON contains an invalid private key format.')
  }
  if (projectId !== expectedProjectId) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON project_id does not match FIREBASE_PROJECT_ID.')
  }

  return { projectId, clientEmail, privateKey }
}

export function initializeFirebaseAdmin(env: NodeJS.ProcessEnv = process.env) {
  if (env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error('The server requires live Firebase token verification.')
  }

  const projectId = env.FIREBASE_PROJECT_ID?.trim() || defaultProjectId
  const serviceAccountRaw = env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()

  if (!serviceAccountRaw && isProductionEnvironment(env)) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must be configured in production.')
  }

  const app = getApps().length
    ? getApp()
    : initializeApp({
        projectId,
        credential: serviceAccountRaw
          ? cert(parseFirebaseServiceAccount(serviceAccountRaw, projectId))
          : applicationDefault(),
      })

  return getAuth(app)
}
