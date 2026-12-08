import type { IncomingMessage, ServerResponse } from 'node:http'
import { createApp } from '../server/dist/server/src/app.js'

let appPromise: Promise<ReturnType<typeof createApp>> | null = null

async function getApp() {
  appPromise ??= Promise.resolve().then(() => createApp())
  return appPromise
}

export default async function handler(request: IncomingMessage, response: ServerResponse) {
  const { handler: handle } = await getApp()
  await handle(request, response)
}
