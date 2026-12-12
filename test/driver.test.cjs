const test = require('node:test')
const assert = require('node:assert/strict')
const { setTimeout: wait } = require('node:timers/promises')
const createDriver = require('../driver.cjs')

const image = 'data:image/jpeg;base64,AAAA'
const actions = [
  { move: 'forward', duration_ms: 200 },
  { move: 'arc_left', duration_ms: 250 }
]

function setup (plan = actions) {
  const sent = []
  let connected = true
  const driver = createDriver({
    decide: async () => ({ actions: plan, reason: 'clear' }),
    drive: (left, right) => sent.push([left, right]),
    stop: () => sent.push([0, 0]),
    connected: () => connected
  })
  const send = (type, extra = {}) => driver.handle({ type, id: 'test', ...extra })
  return { driver, send, sent, disconnect: () => { connected = false } }
}

test('drives through consecutive segments with bounded wheel changes', async () => {
  const { send, sent } = setup()
  await send('start', { live: true })
  const response = await send('frame', { image })
  assert.equal(response.durationMs, 1000)
  assert.equal(response.executing, true)
  assert.deepEqual(await send('frame', { image }), { state: 'busy' })
  for (let i = 0; i < 5; i++) {
    await wait(200)
    await send('heartbeat')
  }
  await wait(70)
  const speeds = sent.slice(1, -1)
  assert.deepEqual(speeds[0], [0.6, 0.6])
  assert.ok(speeds.some(([left, right]) => left === 0.6 && right === 0.6))
  assert.ok(speeds.some(([left, right]) => left === 0.6 && right === 0.90))
  assert.ok(speeds.every(([left, right]) => left >= 0.6 && right >= 0.6))
  for (let index = 1; index < speeds.length; index++) {
    for (const wheel of [0, 1]) {
      assert.ok(Math.abs(speeds[index][wheel] - speeds[index - 1][wheel]) <= 0.12001)
    }
  }
  assert.deepEqual(sent.at(-1), [0, 0])
})

test('preview reports a plan without executing it', async () => {
  const { send, sent } = setup()
  await send('start', { live: false })
  assert.deepEqual(await send('frame', { image }), {
    state: 'decision', actions: actions.map(x => ({ ...x, duration_ms: 500 })), durationMs: 1000, reason: 'clear', executing: false
  })
  assert.deepEqual(sent, [[0, 0]])
})

test('rejects invalid plans before emitting any motion', async () => {
  const invalid = [
    [{ move: 'reverse', duration_ms: 200 }],
    [{ move: 'forward', duration_ms: 201 }],
    Array(3).fill({ move: 'forward', duration_ms: 550 }),
    [{ move: 'forward', duration_ms: 400 }, { move: 'stop', duration_ms: 0 }]
  ]
  for (const plan of invalid) {
    const { send, sent } = setup(plan)
    await send('start', { live: true })
    assert.equal((await send('frame', { image })).state, 'stopped')
    assert.ok(sent.every(([left, right]) => left === 0 && right === 0))
  }
})

test('a request to stop or a disconnect cancels all outstanding motor commands', async () => {
  for (const interrupted of ['stop', 'disconnect']) {
    const { driver, send, sent, disconnect } = setup()
    await send('start', { live: true })
    await send('frame', { image })
    if (interrupted === 'stop') driver.cancel()
    else {
      disconnect()
      driver.check()
    }
    const before = sent.length
    await wait(250)
    assert.equal(sent.length, before)
    assert.deepEqual(sent.at(-1), [0, 0])
  }
})
test('in-place left and right turns command opposite wheel directions', async () => {
  for (const [move, initial] of [['turn_left', [-0.6, 0.6]], ['turn_right', [0.6, -0.6]]]) {
    const { driver, send, sent } = setup([{ move, duration_ms: 200 }])
    await send('start', { live: true })
    assert.equal((await send('frame', { image })).executing, true)
    assert.deepEqual(sent.at(-1), initial)
    driver.cancel()
  }
})

test('reverse permission applies only to the first decision', async () => {
  const { send, sent } = setup([{ move: 'reverse', duration_ms: 200 }])
  await send('start', { live: true, allowReverse: true })
  assert.equal((await send('frame', { image })).executing, true)
  assert.deepEqual(sent.at(-1), [-0.6, -0.6])
  await wait(280)
  assert.deepEqual(sent.at(-1), [0, 0])
  assert.equal((await send('frame', { image })).state, 'stopped')
})

test('rejects longer reverse, mixed reverse, and longer turns even when reverse is authorized', async () => {
  const invalid = [
    [{ move: 'reverse', duration_ms: 250 }],
    [{ move: 'reverse', duration_ms: 200 }, { move: 'forward', duration_ms: 300 }],
    [{ move: 'turn_left', duration_ms: 350 }]
  ]
  for (const plan of invalid) {
    const { send, sent } = setup(plan)
    await send('start', { live: true, allowReverse: true })
    assert.equal((await send('frame', { image })).state, 'stopped')
    assert.ok(sent.every(([left, right]) => left === 0 && right === 0))
  }
})

test('full-speed test sends one capped forward pulse then disarms', async () => {
  const { send, sent } = setup([{ move: 'forward', duration_ms: 800 }])
  await send('start', { live: true, fullSpeedTest: true })
  const result = await send('frame', { image })
  assert.equal(result.durationMs, 250)
  assert.deepEqual(sent.at(-1), [1, 1])
  await wait(320)
  assert.deepEqual(sent.at(-1), [0, 0])
  assert.equal((await send('frame', { image })).state, 'stopped')
})

test('full-speed test rejects turns', async () => {
  const { send, sent } = setup([{ move: 'turn_left', duration_ms: 200 }])
  await send('start', { live: true, fullSpeedTest: true })
  assert.equal((await send('frame', { image })).state, 'stopped')
  assert.ok(sent.every(([l, r]) => l === 0 && r === 0))
})

test('firm visual turns use a larger bounded differential in either direction', async () => {
  for (const [move, expected] of [['arc_left', [0.6, 0.96]], ['arc_right', [0.96, 0.6]]]) {
    const { driver, send, sent } = setup([{ move, duration_ms: 800, bend: 'firm' }])
    await send('start', { live: true })
    const decision = await send('frame', { image })
    assert.equal(decision.durationMs, 500)
    assert.equal(decision.actions[0].bend, 'firm')
    await wait(270)
    assert.ok(sent.some(([l, r]) => l === expected[0] && r === expected[1]))
    driver.cancel()
  }
})

test('rejects unrecognized bend settings', async () => {
  const { send, sent } = setup([{ move: 'arc_left', duration_ms: 500, bend: 'maximum' }])
  await send('start', { live: true })
  assert.equal((await send('frame', { image })).state, 'stopped')
  assert.ok(sent.every(([l, r]) => l === 0 && r === 0))
})
