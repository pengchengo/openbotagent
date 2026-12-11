import { ErrorDisplay } from './error-display.js'

export function Connection () {
  let session
  let events
  let pending = Promise.resolve()
  const display = new ErrorDisplay()

  this.start = onData => {
    events = new EventSource('/events')
    events.onmessage = event => {
      const message = JSON.parse(event.data)
      if (message.replaced) {
        this.stop()
        display.set('控制权已切换到另一个页面。')
        onData({ robotConnected: false })
        return
      }
      if ('session' in message) session = message.session
      if ('robotConnected' in message) {
        if (message.robotConnected) display.set('车辆已连接，等待实时画面…')
        else display.set('等待车载手机连接 · 在 Robot App 选择 Phone 控制器')
      }
      onData(message)
    }
    events.onerror = () => {
      session = undefined
      display.set('电脑端服务已断开，请重新打开控制器。')
      onData({ robotConnected: false })
    }
    document.getElementById('video').addEventListener('playing', () => display.reset())
  }

  this.send = data => {
    const id = session
    if (!id) return
    pending = pending.then(() => {
      if (session !== id) return
      return fetch('/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: id, message: JSON.parse(data) })
      })
    }).catch(error => console.warn('Command failed:', error))
  }

  this.agent = async message => {
    if (!session) throw new Error('Controller disconnected')
    const response = await fetch('/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session, message: { agent: message } }),
      signal: AbortSignal.timeout(message.type === 'frame' ? 28000 : 1000)
    })
    if (!response.ok) throw new Error('Agent HTTP ' + response.status)
    return response.json()
  }

  this.stop = () => {
    events?.close()
    session = undefined
  }
}