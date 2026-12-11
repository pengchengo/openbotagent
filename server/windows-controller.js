const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const fs = require('node:fs')
const readline = require('node:readline')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { Commands } = require('./commands')
const RemoteKeyboard = require('./remote-keyboard')
const advertise = require('./lan-discovery')

const webPort = 8081
const robotPort = 19400
const webHost = '127.0.0.1'
const origin = 'http://' + webHost + ':' + webPort
const root = path.resolve(__dirname, '../client')
const stop = '{"driveCmd":{"l":0,"r":0}}'
let robot
let viewer
let keyboard
let lastInput = 0
let moving = false
let videoMessages = []

const agentRoot = path.resolve(__dirname, '..')
let codex
let codexStatus = { state: 'checking', text: '正在初始化 Codex…' }
const agentLifetime = new AbortController()
const agent = require('../driver.cjs')({
  decide: (image, signal) => codex.decide(image, signal),
  connected: () => Boolean(robot?.writable && viewer),
  drive: (l, r) => sendRobot(JSON.stringify({ driveCmd: { l, r } })),
  stop: resetDrive
})

function sendRobot (message) {
  if (robot?.writable) robot.write(message + '\n')
}

function resetDrive () {
  sendRobot(stop)
  moving = false
  keyboard = new RemoteKeyboard(new Commands(message => {
    moving = message.startsWith('{"driveCmd"') ? message !== stop : moving
    sendRobot(message)
  }).getCommandHandler())
}

function publish (message) {
  viewer?.response.write('data: ' + JSON.stringify(message) + '\n\n')
}

const receiver = net.createServer(socket => {
  if (robot) {
    socket.destroy()
    return
  }
  robot = socket
  socket.setNoDelay(true)
  videoMessages = []
  resetDrive()
  publish({ robotConnected: true })
  console.log('Robot connected from ' + socket.remoteAddress)
  const lines = readline.createInterface({ input: socket, crlfDelay: Infinity })
  lines.on('line', line => {
    if (robot !== socket) return
    try {
      const message = JSON.parse(line)
      const status = message.status
      if (!status || typeof status !== 'object') return
      if (status.VIDEO_COMMAND) videoMessages = []
      if (status.VIDEO_COMMAND === 'STOP') agent.cancel()
      if (status.VIDEO_COMMAND === 'START' || status.WEB_RTC_EVENT) {
        if (videoMessages.length < 100) videoMessages.push(message)
      }
      publish(message)
    } catch (error) {
      console.warn('Invalid robot message:', error.message)
    }
  })
  socket.on('error', error => console.warn('Robot TCP:', error.message))
  socket.on('close', () => {
    robot = undefined
    agent.cancel()
    moving = false
    videoMessages = []
    publish({ robotConnected: false })
    console.log('Robot disconnected')
  })
})

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf'
}

const web = http.createServer(async (request, response) => {
  if (![webHost + ':' + webPort, 'localhost:' + webPort].includes(request.headers.host)) {
    response.writeHead(403).end()
    return
  }
  if (request.method === 'GET' && request.url === '/events') {
    agent.cancel()
    const previous = viewer
    viewer = { id: randomUUID(), response }
    resetDrive()
    previous?.response.end('data: {"replaced":true}\n\n')
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    publish({ session: viewer.id, robotConnected: Boolean(robot), agentEnabled: true })
    publish({ codexStatus })
    for (const message of videoMessages) publish(message)
    response.on('close', () => {
      if (viewer?.response !== response) return
      viewer = undefined
      agent.cancel()
      resetDrive()
    })
    return
  }
  if (request.method === 'POST' && request.url === '/command') {
    if (![origin, 'http://localhost:' + webPort].includes(request.headers.origin)) {
      response.writeHead(403).end()
      return
    }
    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 262144) {
          response.writeHead(413).end()
          return
        }
      }
      const { session, message } = JSON.parse(body)
      if (!viewer || session !== viewer.id) {
        response.writeHead(409).end()
        return
      }
      if (message.agent) {
        if (message.agent.type === 'login') {
          if (codexStatus.state === 'error') codex?.retry()
          response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(codexStatus))
          return
        }
        if (message.agent.type === 'start' && codexStatus.state !== 'online') {
          response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            state: 'stopped', reason: '请先完成 Codex 连接'
          }))
          return
        }
        const result = await agent.handle(message.agent)
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
        return
      }
      if (robot) {
        const key = message.KEYPRESS
        if (message.stop === true) {
          agent.cancel()
          resetDrive()
        }
        else if (key && ['keydown', 'keyup'].includes(key.type) && typeof key.key === 'string') {
          if (['w', 'a', 's', 'd', 'Escape'].includes(key.key)) {
            if (agent.active()) agent.cancel()
          }
          lastInput = Date.now()
          keyboard.processKey(key)
        } else if (message.webrtc_event || message.command === 'SWITCH_CAMERA') {
          if (message.command === 'SWITCH_CAMERA') agent.cancel()
          sendRobot(JSON.stringify(message))
        }
      }
      response.writeHead(204).end()
    } catch {
      response.writeHead(400).end()
    }
    return
  }
  const url = request.url === '/' ? '/index.html' : request.url
  const file = path.resolve(root, '.' + url)
  const type = types[path.extname(file)]
  if (request.method !== 'GET' || !file.startsWith(root + path.sep) || !type) {
    response.writeHead(404).end()
    return
  }
  fs.readFile(file, (error, content) => {
    if (error) response.writeHead(404).end()
    else response.writeHead(200, { 'Content-Type': type }).end(content)
  })
})

resetDrive()
const watchdog = setInterval(() => {
  agent.check()
  if (moving && Date.now() - lastInput > 1200) resetDrive()
}, 100)
watchdog.unref()
const keepAlive = setInterval(() => viewer?.response.write(': keepalive\n\n'), 10000)
keepAlive.unref()

let discovery
function shutdown () {
  agentLifetime.abort()
  agent.cancel()
  resetDrive()
  discovery?.close()
  viewer?.response.end()
  robot?.end()
  receiver.close()
  web.close()
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown)
for (const server of [web, receiver]) {
  server.on('error', error => {
    console.error(error.message)
    process.exitCode = 1
    shutdown()
  })
}
web.listen(webPort, webHost, async () => {
  console.log('OpenBot Controller: ' + origin)
  try {
    const { startCodex } = await import(pathToFileURL(path.join(agentRoot, 'codex.mjs')).href)
    if (agentLifetime.signal.aborted) return
    codex = startCodex({
      origin,
      signal: agentLifetime.signal,
      update: status => {
        codexStatus = status
        if (status.state !== 'online' && agent.active()) agent.cancel()
        publish({ codexStatus })
        console.log(status.text)
      }
    })
  } catch (error) {
    codexStatus = { state: 'error', text: 'OpenBot Agent 启动失败 · ' + error.message }
    publish({ codexStatus })
    console.error(codexStatus.text)
  }
})
receiver.listen(robotPort, '0.0.0.0', () => {
  discovery = advertise(robotPort, process.argv[2])
})