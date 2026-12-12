export function addAgentPanel (request) {
  const video = document.getElementById('video')
  const panel = document.createElement('section')
  panel.setAttribute('aria-label', 'OpenBot Agent')
  panel.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:5;background:white;color:#202124;padding:12px;border-radius:6px;max-width:min(400px,90vw);box-shadow:0 1px 8px #0003'
  panel.innerHTML = '<strong>OpenBot Agent</strong> <button type="button" data-mode="preview">观察</button> <button type="button" data-mode="drive">试驾</button> <button type="button" data-mode="stop">停止</button><button type="button" data-mode="login" hidden>重试连接</button><label style="display:block"><input type="checkbox" data-reverse> 允许首轮决策短倒车</label><label style="display:block"><input type="checkbox" data-full-speed> 满速直行测试（仅架空车轮）</label><div data-codex role="status">正在检查 Codex…</div><div data-agent role="status">观察模式只显示建议。</div>'
  document.body.append(panel)
  const status = panel.querySelector('[data-agent]')
  const codex = panel.querySelector('[data-codex]')
  const reverse = panel.querySelector('[data-reverse]')
  const fullSpeed = panel.querySelector('[data-full-speed]')
  const driveButton = panel.querySelector('[data-mode=drive]')
  let confirmingDrive = false
  const reconnect = panel.querySelector('[data-mode=login]')
  const modeButtons = panel.querySelectorAll('[data-mode=preview], [data-mode=drive]')
  const overlay = document.createElement('div')
  overlay.style.cssText = 'position:absolute;z-index:2;left:12px;right:12px;top:12px;pointer-events:none;display:flex;gap:8px;align-items:flex-start;color:white'
  const actionLabel = document.createElement('strong')
  const detail = document.createElement('span')
  actionLabel.style.cssText = 'background:#102032e8;padding:7px 10px;border-radius:5px;flex:none'
  detail.style.cssText = 'background:#102032e8;padding:7px 10px;border-radius:5px;overflow-wrap:anywhere'
  overlay.append(actionLabel, detail)
  overlay.style.display = 'none'
  video.parentElement.append(overlay)
  let online = false
  function connectionStatus ({ state, text }) {
    online = state === 'online'
    codex.textContent = text
    reconnect.hidden = state !== 'error'
    for (const button of modeButtons) button.disabled = !online
    if (!online && (active || confirmingDrive)) stop('Codex 已断开')
  }
  for (const button of modeButtons) button.disabled = true
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  let active
  let lastFrame = -Infinity
  let frameNumber = 0

  if (typeof video.requestVideoFrameCallback !== 'function') {
    status.textContent = '请用支持视频帧回调的 Chrome 或 Edge。'
    for (const button of panel.querySelectorAll('button')) button.disabled = true
    return { stop () {}, connectionStatus () {} }
  }

  function onFrame () {
    lastFrame = performance.now()
    frameNumber++
    video.requestVideoFrameCallback(onFrame)
  }
  video.requestVideoFrameCallback(onFrame)

  function fresh () {
    return !document.hidden && document.hasFocus() && !video.paused &&
      video.videoWidth > 0 && performance.now() - lastFrame < 450
  }
  function stop (reason = '已停止', notify = true) {
    confirmingDrive = false
    fullSpeed.disabled = false
    driveButton.textContent = '试驾'
    const previous = active
    active = undefined
    status.textContent = reason
    overlay.style.display = 'none'
    if (previous && notify) request({ type: 'stop', id: previous.id }).catch(() => {})
  }
  async function start (live, allowReverse = false, fullSpeedTest = false) {
    if (active || !online) return
    if (!fresh()) {
      status.textContent = '等待实时画面播放，并保持控制器在前台。'
      return
    }
    const state = { id: crypto.randomUUID(), live, ready: false, busy: false, last: -1, next: 0 }
    active = state
    try {
      const result = await request({ type: 'start', live, allowReverse, fullSpeedTest, id: state.id })
      if (active !== state) return
      if (result.state !== 'ready') return stop(result.reason || '车辆未就绪', false)
      state.ready = true
      status.textContent = live ? '试驾中 · 等待 Codex 决策' : '观察中 · 等待 Codex 决策'
    } catch {
      if (active === state) stop('控制器连接失败')
    }
  }
  panel.addEventListener('click', event => {
    const mode = event.target.dataset.mode
    if (mode === 'stop') stop()
    if (mode === 'login') request({ type: 'login' }).then(connectionStatus).catch(() => {
      codex.textContent = '电脑控制器连接失败'
    })
    if (mode === 'preview' && !confirmingDrive) start(false)
    if (mode === 'drive') {
      if (active?.live) {
        status.textContent = '正在试驾，点击停止可退出。'
        return
      }
      if (!online || !fresh()) {
        request({ type: 'diagnostic', event: online ? 'drive_blocked_video' : 'drive_blocked_codex' }).catch(() => {})
        stop(online ? '试驾需要实时画面和前台窗口。' : '试驾需要先连接 Codex。')
        return
      }
      if (!confirmingDrive) {
        // The page remains focused while the operator confirms.
        stop('请确认周围空旷、能随时停车，再点击「确认试驾」。若勾选倒车，也请确认车后方空旷。')
        request({ type: 'diagnostic', event: 'drive_confirmation_shown' }).catch(() => {})
        if (fullSpeed.checked) status.textContent = '请架空驱动轮，确认后将测试一次满速直行（250 ms）。'
        confirmingDrive = true
        fullSpeed.disabled = true
        driveButton.textContent = '确认试驾'
        return
      }
      const fullSpeedTest = fullSpeed.checked
      const allowReverse = !fullSpeedTest && reverse.checked
      confirmingDrive = false
      fullSpeed.disabled = false
      driveButton.textContent = '试驾'
      reverse.checked = false
      fullSpeed.checked = false
      request({ type: 'diagnostic', event: 'drive_confirmation_accepted' }).catch(() => {})
      start(true, allowReverse, fullSpeedTest)
    }
  })
  setInterval(async () => {
    const state = active
    if (!state?.ready) return
    if (!fresh()) return stop('画面暂停或窗口失焦，已停止')
    if (!state.heartbeatPending) {
      state.heartbeatPending = true
      request({ type: 'heartbeat', id: state.id }).then(result => {
        if (active === state && result.state === 'stopped') stop('试驾或观察已停止', false)
      }).catch(() => {
        if (active === state) stop('控制器连接失败')
      }).finally(() => { state.heartbeatPending = false })
    }
    if (state.busy || state.last === frameNumber || performance.now() < state.next) return
    state.busy = true
    if (state.live) status.textContent = state.retrying
      ? '车辆保持停车 · 正在用新画面重试 Codex（最多 4 秒）'
      : '试驾中 · 正在等待 Codex 决策（最多 4 秒）'
    state.last = frameNumber
    try {
      canvas.width = Math.min(video.videoWidth, 512)
      canvas.height = Math.round(video.videoHeight * canvas.width / video.videoWidth)
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const result = await request({ type: 'frame', id: state.id, image: canvas.toDataURL('image/jpeg', 0.67) })
      if (active !== state) return
      if (result.state === 'stopped') return stop(result.reason || '试驾或观察已停止', false)
      if (result.state === 'retry') {
        state.retrying = true
        overlay.style.display = 'none'
        status.textContent = 'Codex 超时 · 车辆保持停车，等待新画面重试一次'
      }
      if (result.state === 'decision') {
        state.retrying = false
        const labels = {
          stop: '停车', forward: '直行', arc_left: '左弯', arc_right: '右弯',
          turn_left: '原地左转', turn_right: '原地右转', reverse: '后退'
        }
        const sequence = result.actions.map(({ move, duration_ms, bend }) => {
          const label = (bend === 'firm' ? '紧' : '') + labels[move]
          return duration_ms ? label + ' ' + duration_ms + ' ms' : label
        }).join(' → ')
        actionLabel.textContent = result.executing ? '执行动作块' : state.live ? '保持停车' : '观察建议'
        detail.textContent = sequence + ' · ' + result.reason
        overlay.style.display = 'flex'
        status.textContent = state.live && !result.executing
          ? '最新决策 · 停车 · ' + result.reason
          : '最新决策 · ' + sequence
        state.next = performance.now() + (state.live ? Math.max(result.durationMs, 150) : 900)
      }
    } catch {
      if (active === state) stop('无法读取画面或连接控制器')
    } finally {
      state.busy = false
    }
  }, 150)
  return { stop, connectionStatus }
}