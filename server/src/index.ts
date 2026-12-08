import { createServer } from 'node:http'
import { createApp } from './app.js'
import { startMatchWorker } from './matches/worker.js'

const port = Number(process.env.PORT ?? 8787)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid TCP port.')

const { handler, matchStore, analyzePair } = createApp()
if (analyzePair) startMatchWorker(matchStore, analyzePair)

createServer((request, response) => {
  void handler(request, response)
}).listen(port, '127.0.0.1', () => {
  console.log(`Local API listening on http://127.0.0.1:${port}`)
})
