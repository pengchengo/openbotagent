const { appendFile, mkdir } = require('node:fs/promises')
const { homedir } = require('node:os')
const path = require('node:path')

const directory = path.join(process.env.LOCALAPPDATA || homedir(), 'OpenBotAgent', 'logs')
let pending = Promise.resolve()
let queued = 0
let reportedError = false

function log (event, fields = {}) {
  if (queued >= 256) return
  const time = new Date().toISOString()
  const line = JSON.stringify({ time, event, ...fields }) + '\n'
  const file = path.join(directory, time.slice(0, 10) + '.jsonl')
  queued++
  pending = pending.then(async () => {
    await mkdir(directory, { recursive: true })
    await appendFile(file, line, { mode: 0o600 })
  }).catch(error => {
    if (!reportedError) console.warn('Unable to write diagnostics:', error.code || 'unknown')
    reportedError = true
  }).finally(() => { queued-- })
}

module.exports = { directory, log }