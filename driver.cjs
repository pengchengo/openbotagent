const { performance } = require('node:perf_hooks')

const minimumWheel = 0.6

const wheelTargets = new Map([
  ['forward', [minimumWheel, minimumWheel]],
  ['arc_left', [minimumWheel, 0.90]],
  ['arc_right', [0.90, minimumWheel]],
  ['turn_left', [-minimumWheel, minimumWheel]],
  ['turn_right', [minimumWheel, -minimumWheel]],
  ['reverse', [-minimumWheel, -minimumWheel]]
])
const tickMs = 50
const wheelStep = 0.06
const arcWheelStep = 0.12
const videoTimeoutMs = 550

function actionPlan (decision, allowReverse) {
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
    const { move, duration_ms, bend } = segment
    const isArc = move.startsWith('arc_')
    if (bend !== undefined && (!isArc || !['gentle', 'firm'].includes(bend))) return null
    if (!Number.isInteger(duration_ms) || duration_ms < 200 || duration_ms > 800 || duration_ms % tickMs !== 0) return null
    if (move === 'reverse' && (!allowReverse || actions.length !== 1 || duration_ms !== 200)) return null
    if ((move === 'turn_left' || move === 'turn_right') && duration_ms > 300) return null
    const effectiveMs = bend === 'firm' ? 500 : move === 'forward' || isArc ? Math.max(500, duration_ms) : duration_ms
    durationMs += effectiveMs
    segments.push(bend === undefined ? { move, duration_ms: effectiveMs } : { move, duration_ms: effectiveMs, bend })
  }
  if (durationMs > 1500) return null
  return { actions: segments, durationMs }
}

function approach (current, target, step) {
  if (current === 0) return Math.sign(target) * minimumWheel
  if (Math.sign(current) !== Math.sign(target)) {
    target = Math.abs(current) > minimumWheel ? Math.sign(current) * minimumWheel : 0
    if (target === 0) return 0
  }
  return Math.round(100 * (current + Math.max(-step, Math.min(step, target - current)))) / 100
}

module.exports = function createDriver ({ decide, drive, stop, connected, log = () => {} }) {
  let run
  let request
  let motion

  function cancel (reason = 'controller_stop') {
    if (run) log('run_stopped', { runId: run.id, reason })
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
      if (stale(current, now)) return cancel('video_or_connection_lost')
      const elapsed = now - started
      const remaining = plan.durationMs - elapsed
      if (remaining <= 0) {
        log('motion_completed', { runId: current.id })
        motion = undefined
        stop()
        return
      }

      let segmentEnd = 0
      const segment = plan.actions.find(action => {
        segmentEnd += action.duration_ms
        return elapsed < segmentEnd
      })
      let [targetLeft, targetRight] = wheelTargets.get(segment.move)
      if (segment.bend === 'firm') {
        if (segment.move === 'arc_left') targetRight = 0.96
        else targetLeft = 0.96
      }
      const rampStep = segment.move.startsWith('arc_') ? arcWheelStep : wheelStep
      const brakingLimit = minimumWheel + rampStep * (Math.ceil(remaining / tickMs) - 1)
      const nextLeft = approach(left, Math.max(-brakingLimit, Math.min(targetLeft, brakingLimit)), rampStep)
      const nextRight = approach(right, Math.max(-brakingLimit, Math.min(targetRight, brakingLimit)), rampStep)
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
        if (run?.id === message.id) cancel('browser_stop')
        return { state: 'stopped' }
      case 'start':
        cancel('new_run')
        if (typeof message.id !== 'string' || !connected()) {
          log('run_rejected', { reason: 'vehicle_or_browser_unavailable' })
          return { state: 'stopped', reason: '请先连接车载手机' }
        }
        run = {
          id: message.id,
          live: message.live === true,
          reverseUntil: message.live === true && message.fullSpeedTest !== true && message.allowReverse === true ? performance.now() + 5000 : 0,
          fullSpeedTest: message.live === true && message.fullSpeedTest === true,
          seen: performance.now()
        }
        log('run_started', { runId: run.id, live: run.live, allowReverse: Boolean(run.reverseUntil), fullSpeedTest: run.fullSpeedTest })
        return { state: 'ready' }
      case 'heartbeat':
        if (!run || run.id !== message.id) return { state: 'stopped' }
        if (stale(run)) {
          cancel('video_or_connection_lost')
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
      cancel('video_or_connection_lost')
      return { state: 'stopped', reason: '车辆或视频连接已中断' }
    }
    if (typeof message.image !== 'string' || !/^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(message.image)) {
      cancel('invalid_video_frame')
      return { state: 'stopped', reason: '无效视频帧' }
    }
    const controller = new AbortController()
    request = controller
    const started = performance.now()
    const reverseUntil = current.reverseUntil
    current.reverseUntil = 0
    const maxAge = current.live ? 4000 : 25000
    log('decision_requested', { runId: current.id, maxAgeMs: maxAge })
    const timer = setTimeout(() => controller.abort(), maxAge)
    try {
      const signal = controller.signal
      const decision = await Promise.race([
        decide(message.image, signal, started < reverseUntil),
        new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      ])
      if (run !== current) return { state: 'stopped' }
      if (performance.now() - started >= maxAge) controller.abort()
      signal.throwIfAborted()
      if (stale(current)) {
        cancel('stale_decision_or_video')
        return { state: 'stopped', reason: '决策已过期或视频中断' }
      }
      const plan = actionPlan(decision, performance.now() < reverseUntil)
      if (!plan) {
        cancel('invalid_model_action')
        return { state: 'stopped', reason: 'Codex 返回了无效动作' }
      }
      current.timeoutRetried = false
      if (current.fullSpeedTest) {
        if (plan.actions.some(action => action.move !== 'forward')) {
          cancel('full_speed_test_requires_forward')
          return { state: 'stopped', reason: '满速测试结束 · 本次决策不是直行' }
        }
        const durationMs = 250
        const actions = [{ move: 'forward', duration_ms: durationMs }]
        log('decision_received', { runId: current.id, elapsedMs: Math.round(performance.now() - started), actions, executing: true, fullSpeedTest: true })
        drive(1, 1)
        motion = { timer: setTimeout(() => cancel('full_speed_test_completed'), durationMs) }
        return { state: 'decision', actions, durationMs, reason: '满速起转测试', executing: true }
      }
      const executing = current.live && plan.durationMs > 0
      log('decision_received', { runId: current.id, elapsedMs: Math.round(performance.now() - started), actions: plan.actions, executing })
      if (executing) execute(current, plan)
      return { state: 'decision', ...plan, reason: decision.reason.slice(0, 160), executing }
    } catch (error) {
      if (run !== current) return { state: 'stopped' }
      const timedOut = controller.signal.aborted
      const httpStatus = Number.isInteger(error?.status) ? error.status : undefined
      log('decision_failed', { runId: current.id, elapsedMs: Math.round(performance.now() - started), timedOut, httpStatus })
      if (timedOut && current.live && !current.fullSpeedTest && !current.timeoutRetried && !stale(current)) {
        current.timeoutRetried = true
        stop()
        log('decision_retry_scheduled', { runId: current.id, reason: 'codex_timeout' })
        return { state: 'retry' }
      }
      cancel(timedOut ? 'codex_timeout' : 'codex_failure')
      return { state: 'stopped', reason: timedOut
        ? 'Codex 响应超时，车辆已停车'
          : 'Codex 决策失败 · ' + (error.message.match(/^Codex HTTP \d+$/)?.[0] || '请检查连接状态后重试') }
    } finally {
      clearTimeout(timer)
      if (request === controller) request = undefined
    }
  }
  function check () {
    if (run && stale(run)) cancel('video_or_connection_lost')
  }
  return { handle, cancel, check, active: () => Boolean(run) }
}