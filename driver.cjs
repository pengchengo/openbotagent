const { performance } = require('node:perf_hooks')

const wheelTargets = new Map([
  ['forward', [0.18, 0.18]],
  ['arc_left', [0.12, 0.18]],
  ['arc_right', [0.18, 0.12]]
])
const tickMs = 50
const wheelStep = 0.06
const videoTimeoutMs = 550

function actionPlan (decision) {
  if (typeof decision?.reason !== 'string' || !Array.isArray(decision.actions)) return null
  const { actions } = decision
  if (actions.length < 1 || actions.length > 3) return null
  if (actions.length === 1 && actions[0]?.move === 'stop' && actions[0].duration_ms === 0) {
    return { actions: [{ move: 'stop', duration_ms: 0 }], durationMs: 0 }
  }
  let durationMs = 0
  const segments = []
  for (const segment of actions) {
    if (!wheelTargets.has(segment?.move)) return null
    const { move, duration_ms } = segment
    if (!Number.isInteger(duration_ms) || duration_ms < 200 || duration_ms > 500 || duration_ms % tickMs !== 0) return null
    durationMs += duration_ms
    segments.push({ move, duration_ms })
  }
  if (durationMs > 1000) return null
  return { actions: segments, durationMs }
}

function approach (current, target) {
  return Math.round(100 * (current + Math.max(-wheelStep, Math.min(wheelStep, target - current)))) / 100
}

module.exports = function createDriver ({ decide, drive, stop, connected }) {
  let run
  let request
  let motion

  function cancel () {
    run = undefined
    request?.abort()
    clearTimeout(motion?.timer)
    motion = undefined
    stop()
  }

  function stale (current, now = performance.now()) {
    return !connected() || now - current.seen > videoTimeoutMs
  }

  function execute (current, plan) {
    const started = performance.now()
    const execution = { timer: undefined }
    motion = execution
    let left = 0
    let right = 0

    function step () {
      if (run !== current || motion !== execution) return
      const now = performance.now()
      if (stale(current, now)) return cancel()
      const elapsed = now - started
      const remaining = plan.durationMs - elapsed
      if (remaining <= 0) {
        motion = undefined
        stop()
        return
      }

      let segmentEnd = 0
      const segment = plan.actions.find(action => {
        segmentEnd += action.duration_ms
        return elapsed < segmentEnd
      })
      const [targetLeft, targetRight] = wheelTargets.get(segment.move)
      const brakingLimit = wheelStep * Math.ceil(remaining / tickMs)
      const nextLeft = approach(left, Math.min(targetLeft, brakingLimit))
      const nextRight = approach(right, Math.min(targetRight, brakingLimit))
      if (left !== nextLeft || right !== nextRight) drive(nextLeft, nextRight)
      left = nextLeft
      right = nextRight
      execution.timer = setTimeout(step, Math.min(tickMs, remaining))
    }

    step()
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
        if (stale(run)) {
          cancel()
          return { state: 'stopped' }
        }
        run.seen = performance.now()
        return { state: 'ready' }
      case 'frame':
        break
      default:
        return { state: 'stopped', reason: '无效请求' }
    }

    const current = run
    if (!current || current.id !== message.id) return { state: 'stopped' }
    if (request || motion) return { state: 'busy' }
    if (stale(current)) {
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
      if (signal.aborted || performance.now() - started >= maxAge || stale(current)) {
        cancel()
        return { state: 'stopped', reason: '决策已过期或视频中断' }
      }
      const plan = actionPlan(decision)
      if (!plan) {
        cancel()
        return { state: 'stopped', reason: 'Codex 返回了无效动作' }
      }
      const executing = current.live && plan.durationMs > 0
      if (executing) execute(current, plan)
      return { state: 'decision', ...plan, reason: decision.reason.slice(0, 160), executing }
    } catch (error) {
      if (run !== current) return { state: 'stopped' }
      const timedOut = controller.signal.aborted
      cancel()
      return { state: 'stopped', reason: timedOut
        ? 'Codex 响应超时，车辆已停车'
          : 'Codex 决策失败 · ' + (error.message.match(/^Codex HTTP \d+$/)?.[0] || '请检查连接状态后重试') }
    } finally {
      clearTimeout(timer)
      if (request === controller) request = undefined
    }
  }
  function check () {
    if (run && stale(run)) cancel()
  }
  return { handle, cancel, check, active: () => Boolean(run) }
}