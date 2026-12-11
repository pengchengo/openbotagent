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
  assert.equal(response.durationMs, 450)
  assert.equal(response.executing, true)
  assert.deepEqual(await send('frame', { image }), { state: 'busy' })
  await wait(520)
  const speeds = sent.slice(1, -1)
  assert.deepEqual(speeds[0], [0.06, 0.06])
  assert.ok(speeds.some(([left, right]) => left === 0.18 && right === 0.18))
  assert.ok(speeds.some(([left, right]) => left === 0.12 && right === 0.18))
  assert.ok(speeds.every(([left, right]) => left > 0 && right > 0))
  for (let index = 1; index < speeds.length; index++) {
    for (const wheel of [0, 1]) {
      assert.ok(Math.abs(speeds[index][wheel] - speeds[index - 1][wheel]) <= 0.06001)
    }
  }
  assert.deepEqual(sent.at(-1), [0, 0])
})

test('preview reports a plan without executing it', async () => {
  const { send, sent } = setup()
  await send('start', { live: false })
  assert.deepEqual(await send('frame', { image }), {
    state: 'decision', actions, durationMs: 450, reason: 'clear', executing: false
  })
  assert.deepEqual(sent, [[0, 0]])
})

test('rejects invalid plans before emitting any motion', async () => {
  const invalid = [
    [{ move: 'reverse', duration_ms: 200 }],
    [{ move: 'forward', duration_ms: 201 }],
    Array(3).fill({ move: 'forward', duration_ms: 350 }),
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