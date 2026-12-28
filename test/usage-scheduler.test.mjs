import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createUsageScheduler } from '../lib/usage-scheduler.mjs'

// A fake clock: timers run only when the test advances time.
function fakeClock(start = Date.UTC(2026, 11, 28, 12)) {
  let time = start
  let nextId = 1
  const timers = new Map()
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }
  return {
    now: () => time,
    setTimer: (fn, ms) => {
      const id = nextId++
      timers.set(id, { at: time + ms, fn })
      return id
    },
    clearTimer: (id) => timers.delete(id),
    pending: () => timers.size,
    async advance(ms) {
      const end = time + ms
      for (;;) {
        await flush()
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        time = due[1].at
        due[1].fn()
      }
      time = end
      await flush()
    }
  }
}

function setup({ slow = false } = {}) {
  const clock = fakeClock()
  const calls = []
  const gates = []
  const reading = (kind) => () => {
    calls.push({ kind, at: clock.now() })
    if (!slow) return Promise.resolve()
    return new Promise((resolve) => gates.push(resolve))
  }
  const logs = []
  const scheduler = createUsageScheduler({
    refreshActive: reading('active'),
    refreshAll: reading('all'),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: (line) => logs.push(line)
  })
  return { clock, calls, gates, logs, scheduler, t0: clock.now() }
}

const MIN = 60_000
// A stored reading 2 min old: old enough that a ping may read at once, and the
// 30-min timer is then due at t0 + 28 min.
const twoMinAgo = (t0) => new Date(t0 - 2 * MIN).toISOString()

test('the first ping reads the active account at once', async () => {
  const { clock, calls, scheduler, t0 } = setup()
  scheduler.start(twoMinAgo(t0))
  scheduler.ping()
  await clock.advance(0)
  assert.deepEqual(calls, [{ kind: 'active', at: t0 }])
})

test('pings inside the gap collapse into one trailing reading', async () => {
  const { clock, calls, scheduler, t0 } = setup()
  scheduler.start(twoMinAgo(t0))
  scheduler.ping()
  await clock.advance(0)
  for (let i = 0; i < 10; i++) {
    await clock.advance(5_000)
    scheduler.ping()
  }
  await clock.advance(MIN)
  assert.deepEqual(calls, [
    { kind: 'active', at: t0 },
    { kind: 'active', at: t0 + MIN }
  ])
})

test('a ping while a reading runs gives exactly one reading after it, a gap later', async () => {
  const { clock, calls, gates, scheduler, t0 } = setup({ slow: true })
  scheduler.start(twoMinAgo(t0))
  scheduler.ping()
  await clock.advance(0)
  scheduler.ping()
  scheduler.ping()
  await clock.advance(3_000)
  gates.shift()() // the first reading ends at t0 + 3 s
  await clock.advance(0)
  assert.equal(calls.length, 1)
  await clock.advance(MIN)
  assert.deepEqual(calls.map((c) => c.at), [t0, t0 + 3_000 + MIN])
})

test('the timer reads through refreshAll 30 min after the last reading', async () => {
  const { clock, calls, scheduler, t0 } = setup()
  scheduler.start(twoMinAgo(t0))
  await clock.advance(28 * MIN - 1)
  assert.equal(calls.length, 0)
  await clock.advance(1)
  assert.deepEqual(calls, [{ kind: 'all', at: t0 + 28 * MIN }])
  await clock.advance(30 * MIN)
  assert.equal(calls.length, 2)
})

test('a ping reading pushes the timer forward', async () => {
  const { clock, calls, scheduler, t0 } = setup()
  scheduler.start(twoMinAgo(t0))
  await clock.advance(20 * MIN)
  scheduler.ping()
  await clock.advance(0)
  await clock.advance(29 * MIN)
  assert.deepEqual(calls.map((c) => c.kind), ['active'])
  await clock.advance(1 * MIN)
  assert.deepEqual(calls, [
    { kind: 'active', at: t0 + 20 * MIN },
    { kind: 'all', at: t0 + 50 * MIN }
  ])
})

test('noteRefreshed pushes the timer forward without reading', async () => {
  const { clock, calls, scheduler, t0 } = setup()
  scheduler.start(twoMinAgo(t0))
  await clock.advance(20 * MIN)
  scheduler.noteRefreshed()
  await clock.advance(29 * MIN)
  assert.equal(calls.length, 0)
  await clock.advance(1 * MIN)
  assert.deepEqual(calls, [{ kind: 'all', at: t0 + 50 * MIN }])
})

test('start with a recent reading waits for the interval', async () => {
  const { clock, calls, scheduler, t0 } = setup()
  scheduler.start(new Date(t0 - 10 * MIN).toISOString())
  await clock.advance(19 * MIN)
  assert.equal(calls.length, 0)
  await clock.advance(1 * MIN)
  assert.equal(calls.length, 1)
})

test('start with an old or missing reading reads all accounts after 5 s', async () => {
  for (const lastReadAt of [null, new Date(Date.UTC(2020, 0, 1)).toISOString()]) {
    const { clock, calls, scheduler, t0 } = setup()
    scheduler.start(lastReadAt)
    await clock.advance(4_999)
    assert.equal(calls.length, 0)
    await clock.advance(1)
    assert.deepEqual(calls, [{ kind: 'all', at: t0 + 5_000 }])
  }
})

test('an error is logged and later triggers still work', async () => {
  const clock = fakeClock()
  const logs = []
  let count = 0
  const scheduler = createUsageScheduler({
    refreshActive: async () => {
      count++
      if (count === 1) throw new Error('boom')
    },
    refreshAll: async () => {},
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: (line) => logs.push(line)
  })
  scheduler.start(twoMinAgo(clock.now()))
  scheduler.ping()
  await clock.advance(0)
  assert.deepEqual(logs, ['usage refresh failed: boom'])
  await clock.advance(MIN)
  scheduler.ping()
  await clock.advance(0)
  assert.equal(count, 2)
})

test('stop clears every timer and ignores later pings', async () => {
  const { clock, calls, scheduler, t0 } = setup()
  scheduler.start(twoMinAgo(t0))
  scheduler.ping()
  await clock.advance(0)
  scheduler.ping() // trailing timer
  scheduler.stop()
  assert.equal(clock.pending(), 0)
  scheduler.ping()
  await clock.advance(120 * MIN)
  assert.equal(calls.length, 1)
  assert.equal(scheduler.started, false)
})

test('the scheduler can be started again after stop', async () => {
  const { clock, calls, scheduler, t0 } = setup()
  scheduler.start(twoMinAgo(t0))
  scheduler.stop()
  scheduler.start(twoMinAgo(t0))
  scheduler.ping()
  await clock.advance(0)
  assert.equal(calls.length, 1)
})

test('a stored reading less than a minute old delays the first ping until the gap ends', async () => {
  const { clock, calls, scheduler, t0 } = setup()
  scheduler.start(new Date(t0 - 20_000).toISOString())
  scheduler.ping()
  await clock.advance(39_999)
  assert.equal(calls.length, 0)
  await clock.advance(1)
  assert.deepEqual(calls, [{ kind: 'active', at: t0 + 40_000 }])
})
