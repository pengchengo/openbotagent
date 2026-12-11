const { performance } = require('node:perf_hooks')

const actions = new Map([
  ['stop', [0, 0]],
  ['forward', [0.18, 0.18]],
  ['left', [-0.16, 0.16]],
  ['right', [0.16, -0.16]]
])

module.exports = function createDriver ({ decide, drive, stop, connected }) {
  let run
  let request
  let pulse

  function cancel () {
    run = undefined
    request?.abort()
    clearTimeout(pulse)
    pulse = undefined
    stop()
  }

  async function handle (message) {
    switch (message.type) {
      case 'stop':
        if (run?.id === message.id) cancel()
        return { state: 'stopped' }
      case 'start':
        cancel()
        if (typeof message.id !== 'string' || !connected()) return { state: 'stopped', reason: '请先连接车载手机' }
        run = { id: message.id, live: message.live === true, seen: performance.now() }
        return { state: 'ready' }
      case 'heartbeat':
        if (!run || run.id !== message.id) return { state: 'stopped' }
        run.seen = performance.now()
        return { state: 'ready' }
      case 'frame':
        break
      default:
        return { state: 'stopped', reason: '无效请求' }
    }

    const current = run
    if (!current || current.id !== message.id) return { state: 'stopped' }
    if (request || pulse) return { state: 'busy' }
    if (!connected() || performance.now() - current.seen > 550) {
      cancel()
      return { state: 'stopped', reason: '车辆或视频连接已中断' }
    }
    if (typeof message.image !== 'string' || !/^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(message.image)) {
      cancel()
      return { state: 'stopped', reason: '无效视频帧' }
    }
    const controller = new AbortController()
    request = controller
    const started = performance.now()
    const maxAge = current.live ? 4000 : 25000
    const timer = setTimeout(() => controller.abort(), maxAge)
    try {
      const signal = controller.signal
      const decision = await Promise.race([
        decide(message.image, signal),
        new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      ])
      if (run !== current) return { state: 'stopped' }
      if (!connected() || signal.aborted || performance.now() - started >= maxAge ||
        performance.now() - current.seen > 550) {
        cancel()
        return { state: 'stopped', reason: '决策已过期或视频中断' }
      }
      if (!decision || typeof decision.reason !== 'string' || !actions.has(decision.action)) {
        cancel()
        return { state: 'stopped', reason: 'Codex 返回了无效动作' }
      }
      const { action } = decision
      if (current.live && action !== 'stop') {
        drive(...actions.get(action))
        pulse = setTimeout(() => {
          pulse = undefined
          stop()
        }, 200)
      }
      return { state: 'decision', action, reason: decision.reason.slice(0, 160), executed: current.live && action !== 'stop' }
    } catch (error) {
      if (run !== current) return { state: 'stopped' }
      cancel()
      return { state: 'stopped', reason: controller.signal.aborted
        ? 'Codex 响应超时，车辆已停车'
          : 'Codex 决策失败 · ' + (error.message.match(/^Codex HTTP \d+$/)?.[0] || '请检查连接状态后重试') }
    } finally {
      clearTimeout(timer)
      if (request === controller) request = undefined
    }
  }
  function check () {
    if (run && (!connected() || performance.now() - run.seen > 550)) cancel()
  }
  return { handle, cancel, check, active: () => Boolean(run) }
}