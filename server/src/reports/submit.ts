import type { IncomingMessage, RequestListener } from 'node:http'
import { InvalidReport, parseReport } from '../../../shared/report.js'
import { isFirebaseAuthRejection, type FirebaseAdminAuth } from '../auth/bootstrap.js'
import type { SubmitReport } from './store.js'

const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i
const maxBodyBytes = 32 * 1024

async function readReportInput(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBodyBytes) {
      request.resume()
      throw new InvalidReport('The report exceeds the allowed size.')
    }
    chunks.push(chunk)
  }

  let input: unknown
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new InvalidReport('Send valid report details.')
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InvalidReport('Send valid report details.')
  const { request_id: id, ...fields } = input as Record<string, unknown>
  if (typeof id !== 'string' || !uuid.test(id)) throw new InvalidReport('Start a new report and retry.')
  const report = parseReport(fields)
  if (Object.keys(fields).some(key => !Object.hasOwn(report, key))) {
    throw new InvalidReport('Remove unsupported report fields and retry.')
  }
  return { id: id.toLowerCase(), report }
}

export function createSubmitReportHandler(
  auth: Pick<FirebaseAdminAuth, 'verifyIdToken' | 'getUser'>,
  submitReport: SubmitReport,
): RequestListener {
  return async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')

    function error(status: number, message: string) {
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message }))
    }

    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST')
      return error(405, 'Use POST to submit a report.')
    }
    const token = request.headers.authorization?.match(/^Bearer ([^\s,]+)$/i)?.[1]
    if (!token) return error(401, 'Log in again to submit a report.')
    if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      return error(415, 'Send report details as JSON.')
    }
    if (Number(request.headers['content-length']) > maxBodyBytes) {
      request.resume()
      return error(413, 'The report exceeds the allowed size.')
    }

    try {
      const identity = await auth.verifyIdToken(token, true)
      if (identity.role !== 'authenticated') return error(403, 'Finish preparing data access before submitting.')
      const { id, report } = await readReportInput(request)
      const owner = await auth.getUser(identity.uid)
      if (owner.disabled) return error(401, 'Log in again to submit a report.')
      if (owner.customClaims?.role !== 'authenticated') {
        return error(403, 'Finish preparing data access before submitting.')
      }
      const reportId = await submitReport(identity.uid, id, report)
      response.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: reportId }))
    } catch (failure) {
      if (failure instanceof InvalidReport) return error(400, failure.message)
      if (isFirebaseAuthRejection(failure)) return error(401, 'Log in again to submit a report.')
      return error(503, 'Could not confirm report submission. Retry or check My reports.')
    }
  }
}
