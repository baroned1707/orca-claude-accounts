# Automatic Usage Refresh Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Read Claude usage automatically: after every Claude Code reply (through a `Stop` hook, at most once per 60 s) and every 30 minutes. The panel shows when usage was last read ("Usage updated 5 min ago") and has controls to turn this off or narrow the 30-minute reading to the active account.

**Architecture:** A `Stop` hook in `~/.claude/settings.json` touches a ping file in the plugin's folder. The worker already watches files (`lib/store-watch.mjs`); a new watcher on the ping file calls a scheduler (`lib/usage-scheduler.mjs`, pure, timers injected). The scheduler throttles readings and owns the 30-minute timer. Readings go through the existing `serial` queue and `publisher`, so the panel and the status bar update the way they do today. The hook JSON is built by pure functions (`lib/usage-hook.mjs`), and the store does the file I/O.

**Tech Stack:** Node 18+ ES modules, `node:test`, Orca plugin API 1 (`orca plugin test .`), Claude Code hooks (`Stop`, `async: true`, `shell: "powershell"` on Windows; checked against the Claude Code hooks docs on 2026-12-28).

**Spec:** `docs/superpowers/specs/2026-12-28-usage-auto-refresh-design.md`

## Global Constraints

- Hook-triggered readings: at most one per **60 s** (`MIN_GAP_MS = 60_000`), fixed.
- Timer: **30 min** after the last reading of any kind (`INTERVAL_MS = 30 * 60_000`). At start, if the newest stored reading is older than that or missing, read after **5 s** (`START_DELAY_MS = 5_000`).
- Defaults: `usageSettings = { autoRefresh: true, intervalScope: 'all' }`, stored in `accounts.json`.
- A hook ping reads the **active** account only. The timer reads all accounts, or only the active one when `intervalScope` is `'active'`.
- The plugin edits only its own hook entry: the one whose `command` contains the ping file's path. It never writes a `settings.json` that does not parse, and it never touches `env`.
- The panel copy is English: `Usage updated {rel}`, `Usage update failed {rel}`, `Usage not read yet`, `Usage read {rel} ({absolute})`, where `{rel}` is `just now` / `N min ago` / `N h ago` / `N d ago`. Each unit is rounded down, and a future time reads `just now`.
- Snapshots carry no error text, token, email or org id (the existing rule in `lib/snapshot.mjs`).
- Tests never touch the real `~/.claude` or keyring: they use `CLAUDE_ACCOUNTS_ROOT` temp folders, and accounts with `secretBackend: 'file'` whose token file does not exist, so a reading fails with "no stored token" and needs no network.
- Commit messages are English and end with the `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` trailer.

## Verified before writing

Every code block and patch below was applied to a scratch copy of `main` at `de49b04` and run there:
- `orca plugin test .` → 12 files, **100 tests pass**. The baseline is 9 files, 57 tests.
- `orca plugin validate .` → ok.
- `panel.html` was rendered in headless Chrome with a fake `window.orca`, both in the normal state and in the "failed + auto-refresh off" state.
- `claude-accounts autorefresh` was run against a temp root and wrote the hook shown in Task 1.

The patches assume the files are as they are at `de49b04`. Each file is changed by exactly one task, so the patches apply in task order.

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `lib/usage-hook.mjs` | create | Pure: build, detect, add and remove the plugin's `Stop` hook in a parsed `settings.json` |
| `lib/usage-scheduler.mjs` | create | Pure: when to read usage (throttled pings, 30-min timer, start, stop) |
| `lib/store.mjs` | modify | `usagePingPath`, `usageSettings` in `accounts.json`, `install/removeUsageHook`, `get/setUsageSettings`, `refreshActiveUsage`, `status().usageSettings` |
| `lib/snapshot.mjs` | modify | `usageSettings`, `lastUsageRead`, per-account `usageReadAt` |
| `lib/accounts-api.mjs` | modify | `accounts.setUsageSettings` handler; `onUsageSettings` / `onUsageRefreshed` hooks |
| `main.mjs` | modify | Create the scheduler, watch the ping file, install the hook at start, follow setting changes |
| `panel.html` | modify | Status line, relative-time tick, auto-refresh checkbox and scope select |
| `bin/claude-accounts.mjs` | modify | `claude-accounts autorefresh [on|off|all|active]` |
| `README.md` | modify | Document auto-refresh, the hook it writes and how to turn it off |
| `test/usage-hook.test.mjs`, `test/usage-scheduler.test.mjs`, `test/store-usage.test.mjs` | create | Tests |
| `test/snapshot.test.mjs`, `test/accounts-api.test.mjs`, `test/panel.test.mjs`, `test/worker.test.ts` | modify | Tests |

---

### Task 0: Branch and baseline

**Files:** none

- [ ] **Step 1: Create a branch**

```bash
git switch -c feat/usage-auto-refresh
```

- [ ] **Step 2: Confirm the baseline**

Run: `orca plugin test .`
Expected: `9 test file(s) passed (node).` with `ℹ pass 57`.

---

### Task 1: The `Stop` hook as data (`lib/usage-hook.mjs`)

**Files:**
- Create: `lib/usage-hook.mjs`
- Test: `test/usage-hook.test.mjs`

**Interfaces:**
- Produces:
  - `hookHandler(pingPath: string, platform = process.platform) → object`: the handler object for `settings.hooks.Stop[].hooks[]`.
  - `hasUsageHook(settings, pingPath, platform?) → boolean`
  - `withUsageHook(settings, pingPath, platform?) → { settings, changed: boolean }`: never mutates its input; when `changed` is false it returns the same object.
  - `withoutUsageHook(settings, pingPath) → { settings, changed: boolean }`

On Linux and macOS the hook written to `settings.json` looks like this:

```json
{ "hooks": { "Stop": [ { "hooks": [ { "type": "command", "async": true, "timeout": 5, "command": "touch '/home/u/.config/orca-claude-accounts/usage-ping'" } ] } ] } }
```

- [ ] **Step 1: Write the failing test**

Create `test/usage-hook.test.mjs`:

```js
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hasUsageHook, hookHandler, withUsageHook, withoutUsageHook } from '../lib/usage-hook.mjs'

const PING = '/home/u/.config/orca-claude-accounts/usage-ping'
const OTHER_STOP = { hooks: [{ type: 'command', command: 'say done' }] }
const OTHER_EVENT = { matcher: 'Write', hooks: [{ type: 'command', command: 'lint' }] }

test('POSIX hook touches the ping file in the background', () => {
  assert.deepEqual(hookHandler(PING, 'linux'), { type: 'command', async: true, timeout: 5, command: `touch '${PING}'` })
})

test('Windows hook runs in PowerShell', () => {
  const handler = hookHandler('C:\\Users\\u\\AppData\\Roaming\\orca-claude-accounts\\usage-ping', 'win32')
  assert.equal(handler.shell, 'powershell')
  assert.equal(handler.async, true)
  assert.equal(
    handler.command,
    "New-Item -ItemType File -Force -Path 'C:\\Users\\u\\AppData\\Roaming\\orca-claude-accounts\\usage-ping' | Out-Null"
  )
})

test('quotes in the path cannot break out of the command', () => {
  assert.equal(hookHandler("/home/o'neil/ping", 'linux').command, `touch '/home/o'\\''neil/ping'`)
  assert.match(hookHandler("C:\\o'neil\\ping", 'win32').command, /'C:\\o''neil\\ping'/)
})

test('adds the hook to empty settings without touching env', () => {
  const { settings, changed } = withUsageHook({ env: { A: '1' } }, PING, 'linux')
  assert.equal(changed, true)
  assert.deepEqual(settings.env, { A: '1' })
  assert.deepEqual(settings.hooks.Stop, [{ hooks: [hookHandler(PING, 'linux')] }])
})

test('keeps other Stop hooks and hooks for other events', () => {
  const input = { hooks: { Stop: [OTHER_STOP], PostToolUse: [OTHER_EVENT] } }
  const { settings } = withUsageHook(input, PING, 'linux')
  assert.deepEqual(settings.hooks.Stop[0], OTHER_STOP)
  assert.deepEqual(settings.hooks.PostToolUse, [OTHER_EVENT])
  assert.equal(settings.hooks.Stop.length, 2)
  assert.equal(input.hooks.Stop.length, 1, 'input is not mutated')
})

test('a second install changes nothing', () => {
  const once = withUsageHook({}, PING, 'linux').settings
  const twice = withUsageHook(once, PING, 'linux')
  assert.equal(twice.changed, false)
  assert.equal(twice.settings, once)
  assert.equal(hasUsageHook(once, PING, 'linux'), true)
})

test('an older form of the plugin hook is replaced in place', () => {
  const old = { hooks: { Stop: [{ hooks: [OTHER_STOP.hooks[0], { type: 'command', command: `touch ${PING}` }] }] } }
  const { settings, changed } = withUsageHook(old, PING, 'linux')
  assert.equal(changed, true)
  assert.equal(settings.hooks.Stop.length, 1)
  assert.deepEqual(settings.hooks.Stop[0].hooks, [OTHER_STOP.hooks[0], hookHandler(PING, 'linux')])
})

test('remove takes out only the plugin hook and empty containers', () => {
  const installed = withUsageHook({ env: { A: '1' } }, PING, 'linux').settings
  const { settings, changed } = withoutUsageHook(installed, PING)
  assert.equal(changed, true)
  assert.deepEqual(settings, { env: { A: '1' } })

  const shared = withUsageHook({ hooks: { Stop: [OTHER_STOP], PostToolUse: [OTHER_EVENT] } }, PING, 'linux').settings
  assert.deepEqual(withoutUsageHook(shared, PING).settings, { hooks: { Stop: [OTHER_STOP], PostToolUse: [OTHER_EVENT] } })
})

test('remove without the hook changes nothing', () => {
  const input = { hooks: { Stop: [OTHER_STOP] } }
  assert.deepEqual(withoutUsageHook(input, PING), { settings: input, changed: false })
  assert.deepEqual(withoutUsageHook({}, PING), { settings: {}, changed: false })
})
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --test test/usage-hook.test.mjs`
Expected: FAIL with `Cannot find module '…/lib/usage-hook.mjs'`.

- [ ] **Step 3: Implement**

Create `lib/usage-hook.mjs`:

```js
// The Claude Code `Stop` hook that tells the worker a turn ended. It only touches
// a file in the plugin's folder (the "ping file"); the worker watches that file
// and reads usage. Pure functions over the parsed settings.json: no I/O here.
//
// The plugin's entry is the one whose command contains the ping file's path. No
// other hook is edited, reordered or removed.

const quotePosix = (text) => `'${text.replaceAll("'", `'\\''`)}'`
const quotePowerShell = (text) => `'${text.replaceAll("'", "''")}'`

/** The hook handler for a ping file, as Claude Code's settings.json expects it. */
export function hookHandler(pingPath, platform = process.platform) {
  if (platform === 'win32') {
    return {
      type: 'command',
      shell: 'powershell',
      async: true,
      timeout: 5,
      command: `New-Item -ItemType File -Force -Path ${quotePowerShell(pingPath)} | Out-Null`
    }
  }
  return { type: 'command', async: true, timeout: 5, command: `touch ${quotePosix(pingPath)}` }
}

const isOurs = (handler, pingPath) => typeof handler?.command === 'string' && handler.command.includes(pingPath)

const stopGroups = (settings) => (Array.isArray(settings?.hooks?.Stop) ? settings.hooks.Stop : [])

/** True when settings.json already has the plugin's hook, exactly as `hookHandler` builds it. */
export function hasUsageHook(settings, pingPath, platform = process.platform) {
  const wanted = JSON.stringify(hookHandler(pingPath, platform))
  return stopGroups(settings).some((group) =>
    (Array.isArray(group?.hooks) ? group.hooks : []).some((handler) => JSON.stringify(handler) === wanted)
  )
}

/**
 * Settings with the plugin's hook added, or replaced in place when an older form
 * of it is there. `changed` is false when nothing needs writing.
 */
export function withUsageHook(settings, pingPath, platform = process.platform) {
  if (hasUsageHook(settings, pingPath, platform)) return { settings, changed: false }
  const handler = hookHandler(pingPath, platform)
  const next = structuredClone(settings ?? {})
  next.hooks = next.hooks && typeof next.hooks === 'object' ? next.hooks : {}
  const groups = Array.isArray(next.hooks.Stop) ? next.hooks.Stop : []
  let replaced = false
  for (const group of groups) {
    if (!Array.isArray(group?.hooks)) continue
    group.hooks = group.hooks.map((existing) => {
      if (replaced || !isOurs(existing, pingPath)) return existing
      replaced = true
      return handler
    })
  }
  if (!replaced) groups.push({ hooks: [handler] })
  next.hooks.Stop = groups
  return { settings: next, changed: true }
}

/**
 * Settings without the plugin's hook. Groups, `hooks.Stop` and `hooks` are
 * dropped only when they become empty because of it.
 */
export function withoutUsageHook(settings, pingPath) {
  const groups = stopGroups(settings)
  const ours = groups.some((group) => Array.isArray(group?.hooks) && group.hooks.some((h) => isOurs(h, pingPath)))
  if (!ours) return { settings, changed: false }
  const next = structuredClone(settings)
  next.hooks.Stop = next.hooks.Stop.flatMap((group) => {
    if (!Array.isArray(group?.hooks) || !group.hooks.some((h) => isOurs(h, pingPath))) return [group]
    const kept = group.hooks.filter((h) => !isOurs(h, pingPath))
    return kept.length ? [{ ...group, hooks: kept }] : []
  })
  if (!next.hooks.Stop.length) delete next.hooks.Stop
  if (!Object.keys(next.hooks).length) delete next.hooks
  return { settings: next, changed: true }
}
```

- [ ] **Step 4: Run it to see it pass**

Run: `node --test test/usage-hook.test.mjs`
Expected: `ℹ pass 9`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add lib/usage-hook.mjs test/usage-hook.test.mjs
git commit -m "Build the usage Stop hook for settings.json" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: The scheduler (`lib/usage-scheduler.mjs`)

**Files:**
- Create: `lib/usage-scheduler.mjs`
- Test: `test/usage-scheduler.test.mjs`

**Interfaces:**
- Produces:
  - `createUsageScheduler({ refreshActive, refreshAll, minGapMs?, intervalMs?, startDelayMs?, now?, setTimer?, clearTimer?, log? }) → { start(lastReadAt: string|null), stop(), ping(), noteRefreshed(), started: boolean }`
  - `refreshActive` and `refreshAll` are `() => Promise<unknown>`. Errors are logged as `usage refresh failed: <message>` and never stop the timers.
  - Exports `MIN_GAP_MS`, `INTERVAL_MS`, `START_DELAY_MS`.

Behavior:
- `ping()` reads at once when the last reading, stored or live, is at least 60 s old. Otherwise it schedules one trailing reading for when the gap ends. A ping during a reading gets one reading a gap after that reading ends.
- Every reading moves the 30-min timer forward.

- [ ] **Step 1: Write the failing test**

Create `test/usage-scheduler.test.mjs`. The fake clock runs timers only when the test advances time, and it starts in 2026, because a stored reading must not look like it is in the future:

```js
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
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --test test/usage-scheduler.test.mjs`
Expected: FAIL with `Cannot find module '…/lib/usage-scheduler.mjs'`.

- [ ] **Step 3: Implement**

Create `lib/usage-scheduler.mjs`:

```js
// Decides when to read usage. Two triggers:
//  - ping(): a Claude Code turn ended (the Stop hook touched the ping file). Reads
//    the active account, at most once per `minGapMs`; pings that arrive in
//    between collapse into one trailing reading, so the last turn of a burst is
//    always reflected.
//  - a timer that fires `intervalMs` after the last reading of any kind and reads
//    through `refreshAll` (all accounts, or the active one: main.mjs decides).
// Readings never overlap. Clock and timers are injected for tests.
export const MIN_GAP_MS = 60_000
export const INTERVAL_MS = 30 * 60_000
export const START_DELAY_MS = 5_000

export function createUsageScheduler({
  refreshActive,
  refreshAll,
  minGapMs = MIN_GAP_MS,
  intervalMs = INTERVAL_MS,
  startDelayMs = START_DELAY_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {}
}) {
  let started = false
  let busy = false
  let lastAt = Number.NEGATIVE_INFINITY
  let pendingActive = false // a ping is waiting for its reading
  let trailingTimer = null
  let intervalTimer = null

  const unref = (timer) => {
    timer?.unref?.()
    return timer
  }

  function clearTrailing() {
    clearTimer(trailingTimer)
    trailingTimer = null
  }

  function scheduleInterval(delay = lastAt + intervalMs - now()) {
    clearTimer(intervalTimer)
    intervalTimer = null
    if (!started) return
    intervalTimer = unref(
      setTimer(() => {
        intervalTimer = null
        void run('all')
      }, Math.max(0, delay))
    )
  }

  function scheduleTrailing(delay) {
    if (trailingTimer || !started) return
    trailingTimer = unref(
      setTimer(() => {
        trailingTimer = null
        if (pendingActive) void run('active')
      }, Math.max(0, delay))
    )
  }

  async function run(kind) {
    if (busy || !started) return
    busy = true
    // The reading about to start covers every ping so far and replaces the timer.
    clearTrailing()
    clearTimer(intervalTimer)
    intervalTimer = null
    pendingActive = false
    try {
      await (kind === 'all' ? refreshAll() : refreshActive())
    } catch (error) {
      log(`usage refresh failed: ${error?.message ?? error}`)
    } finally {
      lastAt = now()
      busy = false
      if (started) {
        scheduleInterval()
        // A ping that came in during the reading gets one more, after the gap.
        if (pendingActive) scheduleTrailing(minGapMs)
      }
    }
  }

  return {
    /** Starts the triggers. `lastReadAt` is the newest stored reading (ISO) or null. */
    start(lastReadAt = null) {
      if (started) return
      started = true
      const stored = Date.parse(lastReadAt ?? '')
      if (Number.isFinite(stored)) lastAt = Math.max(lastAt, stored)
      if (now() - lastAt >= intervalMs) scheduleInterval(startDelayMs)
      else scheduleInterval()
    },

    /** Stops both triggers. A reading already running finishes. */
    stop() {
      started = false
      pendingActive = false
      clearTrailing()
      clearTimer(intervalTimer)
      intervalTimer = null
    },

    /** A Claude Code turn ended. */
    ping() {
      if (!started) return
      pendingActive = true
      if (busy) return
      const wait = lastAt + minGapMs - now()
      if (wait <= 0) void run('active')
      else scheduleTrailing(wait)
    },

    /** Usage was read some other way (the panel's button): restart the timer. */
    noteRefreshed() {
      lastAt = now()
      if (started && !busy) scheduleInterval()
    },

    get started() {
      return started
    }
  }
}
```

- [ ] **Step 4: Run it to see it pass**

Run: `node --test test/usage-scheduler.test.mjs`
Expected: `ℹ pass 12`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add lib/usage-scheduler.mjs test/usage-scheduler.test.mjs
git commit -m "Add the usage refresh scheduler (60 s throttle, 30 min timer)" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Store — settings, hook install and remove, active-only reading

**Files:**
- Modify: `lib/store.mjs`. Imports; after `claudeSettingsPath`; the end of `loadMetadata`; before `writeClaudeToken`; before `refreshUsage`; inside `status()`.
- Test: `test/store-usage.test.mjs` (create)

**Interfaces:**
- Consumes: `withUsageHook`, `withoutUsageHook` from Task 1.
- Produces, all exported from `lib/store.mjs`:
  - `usagePingPath() → string`: `<configDir>/usage-ping`.
  - `DEFAULT_USAGE_SETTINGS = { autoRefresh: true, intervalScope: 'all' }`
  - `getUsageSettings() → Promise<{ autoRefresh: boolean, intervalScope: 'all'|'active' }>`
  - `setUsageSettings(patch) → Promise<settings>`. It throws `autoRefresh must be true or false` or `intervalScope must be "all" or "active"`. It installs or removes the hook **before** saving, so a broken `settings.json` leaves the setting unchanged.
  - `installUsageHook() → Promise<boolean>` and `removeUsageHook() → Promise<boolean>`. They return whether the file was written, and throw the existing `… settings.json is not valid JSON …` error.
  - `refreshActiveUsage() → Promise<account[]>`: `[]` when no account is in use.
  - `status()` gains `usageSettings`.
  - `loadMetadata()` keeps a stored `usageSettings` as written, so `saveMetadata` never drops it.

- [ ] **Step 1: Write the failing test**

Create `test/store-usage.test.mjs`. It sets `CLAUDE_ACCOUNTS_ROOT` **before** importing the store:

```js
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, beforeEach, test } from 'node:test'

// One temp store for the whole file, set before the store is imported: nothing
// here reads the real ~/.claude or the keyring.
const root = await mkdtemp(join(tmpdir(), 'claude-accounts-usage-'))
process.env.CLAUDE_ACCOUNTS_ROOT = root
const store = await import('../lib/store.mjs')

after(async () => {
  delete process.env.CLAUDE_ACCOUNTS_ROOT
  await rm(root, { recursive: true, force: true })
})

beforeEach(async () => {
  await rm(join(root, '.config'), { recursive: true, force: true })
  await rm(join(root, '.claude'), { recursive: true, force: true })
})

const writeJson = async (path, value) => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value))
}
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))

// An account whose token "lives" in a file that does not exist: reading usage
// fails with "no stored token" without any network request.
const account = (id) => ({ id, label: id, addedAt: '2026-12-01T00:00:00.000Z', secretBackend: 'file' })

test('usage settings default to auto-refresh on, all accounts', async () => {
  assert.deepEqual(await store.getUsageSettings(), { autoRefresh: true, intervalScope: 'all' })
  await writeJson(store.metadataPath(), { active: null, accounts: [], usageSettings: { autoRefresh: 'yes', intervalScope: 'x' } })
  assert.deepEqual(await store.getUsageSettings(), { autoRefresh: true, intervalScope: 'all' })
})

test('usage settings survive other writes to accounts.json', async () => {
  await writeJson(store.metadataPath(), { active: null, accounts: [account('acct-a')] })
  await store.setUsageSettings({ intervalScope: 'active' })
  await store.renameAccount('acct-a', 'Renamed')
  assert.deepEqual(await store.getUsageSettings(), { autoRefresh: true, intervalScope: 'active' })
  assert.deepEqual((await readJson(store.metadataPath())).usageSettings, { autoRefresh: true, intervalScope: 'active' })
})

test('setUsageSettings rejects bad values and writes nothing', async () => {
  await assert.rejects(store.setUsageSettings({ autoRefresh: 'on' }), /^Error: autoRefresh must be true or false$/)
  await assert.rejects(store.setUsageSettings({ intervalScope: 'some' }), /^Error: intervalScope must be "all" or "active"$/)
  await assert.rejects(stat(store.metadataPath()), { code: 'ENOENT' })
})

test('turning auto-refresh off removes the hook, on adds it back', async () => {
  await writeJson(store.claudeSettingsPath(), { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-keep' } })
  await store.installUsageHook()
  const hasHook = async () => JSON.stringify(await readJson(store.claudeSettingsPath())).includes(store.usagePingPath())
  assert.equal(await hasHook(), true)

  await store.setUsageSettings({ autoRefresh: false })
  assert.equal(await hasHook(), false)
  assert.deepEqual(await readJson(store.claudeSettingsPath()), { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-keep' } })

  await store.setUsageSettings({ autoRefresh: true })
  assert.equal(await hasHook(), true)
  assert.equal((await readJson(store.claudeSettingsPath())).env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-keep')
})

test('a second install does not rewrite settings.json', async () => {
  assert.equal(await store.installUsageHook(), true)
  const before = (await stat(store.claudeSettingsPath())).mtimeMs
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(await store.installUsageHook(), false)
  assert.equal((await stat(store.claudeSettingsPath())).mtimeMs, before)
})

test('an unreadable settings.json is never written and the setting stays', async () => {
  await mkdir(dirname(store.claudeSettingsPath()), { recursive: true })
  await writeFile(store.claudeSettingsPath(), '{ not json')
  await assert.rejects(store.installUsageHook(), /settings\.json is not valid JSON/)
  await assert.rejects(store.setUsageSettings({ autoRefresh: false }), /settings\.json is not valid JSON/)
  assert.equal(await readFile(store.claudeSettingsPath(), 'utf8'), '{ not json')
  assert.equal((await store.getUsageSettings()).autoRefresh, true)
})

test('refreshActiveUsage reads only the account in use', async () => {
  await writeJson(store.metadataPath(), { active: 'acct-b', accounts: [account('acct-a'), account('acct-b')] })
  const read = await store.refreshActiveUsage()
  assert.deepEqual(read.map((a) => a.id), ['acct-b'])
  const saved = await readJson(store.metadataPath())
  assert.equal(saved.accounts[0].usage ?? null, null)
  assert.equal(saved.accounts[1].usage.ok, false)
  assert.match(saved.accounts[1].usage.at, /^\d{4}-/)
})

test('refreshActiveUsage does nothing without an account in use', async () => {
  await writeJson(store.metadataPath(), { active: null, accounts: [account('acct-a')] })
  assert.deepEqual(await store.refreshActiveUsage(), [])
})

test('status carries the usage settings', async () => {
  assert.deepEqual((await store.status()).usageSettings, { autoRefresh: true, intervalScope: 'all' })
})
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --test test/store-usage.test.mjs`
Expected: FAIL. `store.getUsageSettings is not a function` (and similar).

- [ ] **Step 3: Implement**

Save this as `/tmp/lib_store.mjs.diff` and run `git apply /tmp/lib_store.mjs.diff` (or make the same edits by hand):

```diff
--- a/lib/store.mjs
+++ b/lib/store.mjs
@@ -10,6 +10,7 @@
 import { HOME, PLATFORM, appConfigDir } from './platform.mjs'
 import { createSecrets } from './secrets.mjs'
 import { fetchUsage } from './usage.mjs'
+import { withUsageHook, withoutUsageHook } from './usage-hook.mjs'
 import { checkToken } from './validate.mjs'
 
 export const TOKEN_ENV_KEY = 'CLAUDE_CODE_OAUTH_TOKEN'
@@ -58,6 +59,19 @@
 export const metadataPath = () => join(configDir(), 'accounts.json')
 // Claude Code keeps settings in ~/.claude on every platform.
 export const claudeSettingsPath = () => join(home(), '.claude', 'settings.json')
+/** The file the Claude Code Stop hook touches after every turn (see usage-hook.mjs). */
+export const usagePingPath = () => join(configDir(), 'usage-ping')
+
+export const DEFAULT_USAGE_SETTINGS = Object.freeze({ autoRefresh: true, intervalScope: 'all' })
+const INTERVAL_SCOPES = ['all', 'active']
+
+/** Usage settings from accounts.json; anything missing or invalid falls back to the default. */
+function normalizeUsageSettings(raw) {
+  return {
+    autoRefresh: typeof raw?.autoRefresh === 'boolean' ? raw.autoRefresh : DEFAULT_USAGE_SETTINGS.autoRefresh,
+    intervalScope: INTERVAL_SCOPES.includes(raw?.intervalScope) ? raw.intervalScope : DEFAULT_USAGE_SETTINGS.intervalScope
+  }
+}
 
 const secrets = () => createSecrets(configDir())
 
@@ -107,7 +121,12 @@
     // Last usage reading (see lib/usage.mjs); percentages and reset times only.
     usage: account.usage ?? null
   }))
-  return { active: typeof parsed.active === 'string' ? parsed.active : null, accounts }
+  return {
+    active: typeof parsed.active === 'string' ? parsed.active : null,
+    accounts,
+    // Kept as written so a save never drops it; read through normalizeUsageSettings.
+    ...(parsed.usageSettings ? { usageSettings: parsed.usageSettings } : {})
+  }
 }
 
 async function saveMetadata(meta) {
@@ -164,6 +183,20 @@
   }
 }
 
+/** Adds the usage Stop hook to settings.json. Writes only when it is missing or outdated. */
+export async function installUsageHook() {
+  const { settings, changed } = withUsageHook(await readClaudeSettings(), usagePingPath())
+  if (changed) await atomicWriteJson(claudeSettingsPath(), settings, 0o600)
+  return changed
+}
+
+/** Removes the usage Stop hook from settings.json; other hooks stay. */
+export async function removeUsageHook() {
+  const { settings, changed } = withoutUsageHook(await readClaudeSettings(), usagePingPath())
+  if (changed) await atomicWriteJson(claudeSettingsPath(), settings, 0o600)
+  return changed
+}
+
 async function writeClaudeToken(token) {
   const settings = await readClaudeSettings()
   const env = { ...(settings.env ?? {}) }
@@ -287,6 +320,41 @@
   return targets
 }
 
+export async function getUsageSettings() {
+  return normalizeUsageSettings((await loadMetadata()).usageSettings)
+}
+
+/**
+ * Changes the usage settings. Turning auto-refresh on or off installs or removes
+ * the Stop hook first, so a settings.json that cannot be read leaves the setting
+ * as it was.
+ */
+export async function setUsageSettings(patch = {}) {
+  if (patch.autoRefresh !== undefined && typeof patch.autoRefresh !== 'boolean') {
+    throw new Error('autoRefresh must be true or false')
+  }
+  if (patch.intervalScope !== undefined && !INTERVAL_SCOPES.includes(patch.intervalScope)) {
+    throw new Error('intervalScope must be "all" or "active"')
+  }
+  const meta = await loadMetadata()
+  const current = normalizeUsageSettings(meta.usageSettings)
+  const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) }
+  if (next.autoRefresh !== current.autoRefresh) {
+    if (next.autoRefresh) await installUsageHook()
+    else await removeUsageHook()
+  }
+  meta.usageSettings = next
+  await saveMetadata(meta)
+  return next
+}
+
+/** Reads usage for the active account only; [] when no account is in use. */
+export async function refreshActiveUsage() {
+  const meta = await loadMetadata()
+  if (!meta.active || !meta.accounts.some((account) => account.id === meta.active)) return []
+  return refreshUsage(meta.active)
+}
+
 /** Reads usage for one account, or all when `ref` is omitted (one tiny request each). */
 export async function refreshUsage(ref) {
   const meta = await loadMetadata()
@@ -340,6 +408,7 @@
   return {
     active: activeAccount,
     drift: expected !== settingsToken,
+    usageSettings: normalizeUsageSettings(meta.usageSettings),
     accounts: meta.accounts.map((account, index) => ({
       ...account,
       slot: index + 1,
```

- [ ] **Step 4: Run it to see it pass**

Run: `node --test test/store-usage.test.mjs`
Expected: `ℹ pass 9`, `ℹ fail 0`.

Run: `orca plugin test .`
Expected: every file passes. Nothing that already exists changed behavior.

- [ ] **Step 5: Commit**

```bash
git add lib/store.mjs test/store-usage.test.mjs
git commit -m "Store usage settings and install the usage Stop hook" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Snapshot — last reading and settings for the panel

**Files:**
- Modify: `lib/snapshot.mjs` (`toPanelSnapshot`)
- Test: `test/snapshot.test.mjs` (append)

**Interfaces:**
- Consumes: `status().usageSettings` from Task 3. It may be missing: the fake stores in other tests don't have it.
- Produces, as new snapshot fields:
  - `usageSettings: { autoRefresh, intervalScope }`: defaults are merged in.
  - `lastUsageRead: { at: string, ok: boolean } | null`: the newest `usage.at` over all accounts, failed readings included, with no error text.
  - per account `usageReadAt: string | null`.

- [ ] **Step 1: Write the failing tests**

Save this as `/tmp/test_snapshot.test.mjs.diff` and run `git apply /tmp/test_snapshot.test.mjs.diff` (or make the same edits by hand):

```diff
--- a/test/snapshot.test.mjs
+++ b/test/snapshot.test.mjs
@@ -88,3 +88,28 @@
   const snapshot = await readSnapshot({ status: async () => status })
   assert.ok(snapshot.seq >= before)
 })
+
+test('lastUsageRead is the newest reading over all accounts, failed ones included', () => {
+  const accounts = [
+    { ...status.accounts[0], usage: { ...status.accounts[0].usage, at: '2026-01-03T00:00:00.000Z' } },
+    { ...status.accounts[1], usage: { ok: false, error: 'offline /secret/path', at: '2026-01-04T00:00:00.000Z' } }
+  ]
+  const snapshot = toPanelSnapshot({ drift: false, accounts })
+  assert.deepEqual(snapshot.lastUsageRead, { at: '2026-01-04T00:00:00.000Z', ok: false })
+  assert.ok(!JSON.stringify(snapshot).includes('/secret/path'), 'no error text')
+  assert.equal(snapshot.accounts[1].usageReadAt, '2026-01-04T00:00:00.000Z')
+  assert.equal(snapshot.accounts[1].usage, null)
+})
+
+test('lastUsageRead is null when no account was ever read', () => {
+  const accounts = status.accounts.map(({ usage, ...rest }) => rest)
+  const snapshot = toPanelSnapshot({ drift: false, accounts })
+  assert.equal(snapshot.lastUsageRead, null)
+  assert.equal(snapshot.accounts[0].usageReadAt, null)
+})
+
+test('usage settings fall back to the defaults', () => {
+  assert.deepEqual(toPanelSnapshot(status).usageSettings, { autoRefresh: true, intervalScope: 'all' })
+  const off = toPanelSnapshot({ ...status, usageSettings: { autoRefresh: false, intervalScope: 'active' } })
+  assert.deepEqual(off.usageSettings, { autoRefresh: false, intervalScope: 'active' })
+})
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test test/snapshot.test.mjs`
Expected: 3 failures (`lastUsageRead` / `usageSettings` undefined).

- [ ] **Step 3: Implement**

Save this as `/tmp/lib_snapshot.mjs.diff` and run `git apply /tmp/lib_snapshot.mjs.diff` (or make the same edits by hand):

```diff
--- a/lib/snapshot.mjs
+++ b/lib/snapshot.mjs
@@ -17,11 +17,27 @@
   return lastSeq
 }
 
+const DEFAULT_USAGE_SETTINGS = { autoRefresh: true, intervalScope: 'all' }
+
+// The newest usage reading over all accounts, failed ones included. Only the time
+// and whether it worked: an error text may hold details a remote panel must not see.
+function lastUsageReadOf(accounts) {
+  let newest = null
+  for (const account of accounts) {
+    const at = account.usage?.at
+    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) continue
+    if (!newest || Date.parse(at) > Date.parse(newest.at)) newest = { at, ok: Boolean(account.usage.ok) }
+  }
+  return newest
+}
+
 export function toPanelSnapshot(status, seq) {
   return {
     seq,
     generatedAt: new Date().toISOString(),
     drift: Boolean(status.drift),
+    usageSettings: { ...DEFAULT_USAGE_SETTINGS, ...(status.usageSettings ?? {}) },
+    lastUsageRead: lastUsageReadOf(status.accounts),
     accounts: status.accounts.map((account) => ({
       // The id is stable across removals; a slot number is not.
       id: account.id,
@@ -32,6 +48,8 @@
       daysLeft: account.daysLeft,
       expiry: expiryOf(account.daysLeft),
       checkState: account.lastCheck?.state ?? null,
+      // When usage was last tried for this account, even if that failed.
+      usageReadAt: account.usage?.at ?? null,
       usage: account.usage?.ok
         ? {
             at: account.usage.at,
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test test/snapshot.test.mjs`
Expected: `ℹ pass 10`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add lib/snapshot.mjs test/snapshot.test.mjs
git commit -m "Add last usage reading and usage settings to the panel snapshot" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Panel API — `accounts.setUsageSettings`

**Files:**
- Modify: `lib/accounts-api.mjs` (`PUBLIC_MESSAGES`, `createAccountsApi` options, handlers)
- Test: `test/accounts-api.test.mjs` (fake store and new tests)

**Interfaces:**
- Consumes: `store.setUsageSettings(patch)` (Task 3).
- Produces:
  - Handler `accounts.setUsageSettings({ autoRefresh?, intervalScope? }) → snapshot`. Only those two fields reach the store, and it runs on `serial`.
  - New `createAccountsApi` options: `onUsageSettings(settings)`, called after a successful change, and `onUsageRefreshed()`, called after `accounts.usage`.
  - The two validation messages are public, so the panel shows them verbatim.

- [ ] **Step 1: Write the failing tests**

Save this as `/tmp/test_accounts-api.test.mjs.diff` and run `git apply /tmp/test_accounts-api.test.mjs.diff` (or make the same edits by hand):

```diff
--- a/test/accounts-api.test.mjs
+++ b/test/accounts-api.test.mjs
@@ -24,7 +24,11 @@
     addAccount: record('addAccount'),
     updateToken: record('updateToken'),
     renameAccount: record('renameAccount'),
-    removeAccount: record('removeAccount')
+    removeAccount: record('removeAccount'),
+    setUsageSettings: async (patch) => {
+      calls.push(`setUsageSettings:${JSON.stringify(patch)}`)
+      return { autoRefresh: patch.autoRefresh ?? true, intervalScope: patch.intervalScope ?? 'all' }
+    }
   }
 }
 
@@ -119,7 +123,9 @@
     'unknown account "acct-missing"',
     'several accounts are labeled "Work"; use the slot number',
     'no stored token for "Work"; update its token',
-    'no accounts yet; add one first'
+    'no accounts yet; add one first',
+    'autoRefresh must be true or false',
+    'intervalScope must be "all" or "active"'
   ]
   for (const text of allowed) assert.equal(publicMessage(new Error(text)), text)
 })
@@ -173,3 +179,34 @@
   }
   await assert.rejects(api['accounts.list'](), (error) => !error.message.includes('jane'))
 })
+
+test('setUsageSettings saves through the store and reports the result', async () => {
+  const store = fakeStore()
+  const seen = []
+  const api = createAccountsApi(store, { onUsageSettings: (settings) => seen.push(settings) })
+  const snapshot = await api['accounts.setUsageSettings']({ autoRefresh: false })
+  assert.deepEqual(store.calls, ['setUsageSettings:{"autoRefresh":false}'])
+  assert.deepEqual(seen, [{ autoRefresh: false, intervalScope: 'all' }])
+  assert.ok(Array.isArray(snapshot.accounts))
+})
+
+test('setUsageSettings passes only the two known fields', async () => {
+  const store = fakeStore()
+  await createAccountsApi(store)['accounts.setUsageSettings']({ intervalScope: 'active', extra: 'x' })
+  assert.deepEqual(store.calls, ['setUsageSettings:{"intervalScope":"active"}'])
+})
+
+test('a store validation error reaches the panel verbatim', async () => {
+  const store = fakeStore()
+  store.setUsageSettings = async () => {
+    throw new Error('intervalScope must be "all" or "active"')
+  }
+  await assert.rejects(createAccountsApi(store)['accounts.setUsageSettings']({ intervalScope: 'x' }), /^Error: intervalScope must be "all" or "active"$/)
+})
+
+test('the refresh button tells the scheduler', async () => {
+  const store = fakeStore()
+  let noted = 0
+  await createAccountsApi(store, { onUsageRefreshed: () => noted++ })['accounts.usage']({})
+  assert.equal(noted, 1)
+})
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test test/accounts-api.test.mjs`
Expected: failures. `api['accounts.setUsageSettings'] is not a function`, `noted` is 0, and the two new messages map to the generic text.

- [ ] **Step 3: Implement**

Save this as `/tmp/lib_accounts-api.mjs.diff` and run `git apply /tmp/lib_accounts-api.mjs.diff` (or make the same edits by hand):

```diff
--- a/lib/accounts-api.mjs
+++ b/lib/accounts-api.mjs
@@ -24,7 +24,9 @@
   /^several accounts are labeled ".+"; use the slot number$/,
   // The bare form is kept so a caller (or test) that throws the short text still passes.
   /^no stored token( for ".+"; update its token)?$/,
-  /^no accounts yet; add one first$/
+  /^no accounts yet; add one first$/,
+  /^autoRefresh must be true or false$/,
+  /^intervalScope must be "all" or "active"$/
 ]
 const SETTINGS_NOT_JSON = /^.+[\\/]settings\.json is not valid JSON; fix it before switching accounts$/
 const TOKEN_SHAPE = /sk-ant-[A-Za-z0-9_-]{8,}/
@@ -37,7 +39,19 @@
   return PUBLIC_MESSAGES.some((pattern) => pattern.test(text)) ? text : GENERIC_MESSAGE
 }
 
-export function createAccountsApi(store, { onChange = () => {}, serial = createWriteQueue(), log = () => {} } = {}) {
+// `onUsageSettings(settings)` runs after the usage settings changed, and
+// `onUsageRefreshed()` after the panel's "Refresh usage": main.mjs uses them to
+// start, stop and reset the usage scheduler.
+export function createAccountsApi(
+  store,
+  {
+    onChange = () => {},
+    serial = createWriteQueue(),
+    log = () => {},
+    onUsageSettings = () => {},
+    onUsageRefreshed = () => {}
+  } = {}
+) {
 
   const mutate = (work) => async (input = {}) => {
     await serial(() => work(input))
@@ -61,7 +75,13 @@
     'accounts.use': mutate(({ id }) => store.useAccount(id)),
     'accounts.useNone': mutate(() => store.useNone()),
     'accounts.check': mutate(({ id }) => store.checkAccounts(id)),
-    'accounts.usage': mutate(({ id }) => store.refreshUsage(id)),
+    'accounts.usage': mutate(async ({ id }) => {
+      await store.refreshUsage(id)
+      onUsageRefreshed()
+    }),
+    'accounts.setUsageSettings': mutate(async ({ autoRefresh, intervalScope }) => {
+      onUsageSettings(await store.setUsageSettings({ autoRefresh, intervalScope }))
+    }),
     'accounts.add': mutate(({ label, token }) => store.addAccount(label, token)),
     'accounts.updateToken': mutate(({ id, token }) => store.updateToken(id, token)),
     'accounts.rename': mutate(({ id, label }) => store.renameAccount(id, label)),
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test test/accounts-api.test.mjs`
Expected: `ℹ pass 14`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add lib/accounts-api.mjs test/accounts-api.test.mjs
git commit -m "Add accounts.setUsageSettings panel handler" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Wire the worker

**Files:**
- Modify: `main.mjs`
- Test: `test/worker.test.ts` (append one test at the **end** of the file, because it writes `accounts.json` and the first test expects an empty store)

**Interfaces:**
- Consumes: `createUsageScheduler` (Task 2); `store.getUsageSettings`, `store.installUsageHook`, `store.refreshActiveUsage`, `store.refreshUsage`, `store.loadMetadata`, `store.usagePingPath` (Task 3); the `createAccountsApi` options (Task 5).
- Produces, as worker behavior:
  - At start, when `autoRefresh` is on: install the hook on `serial` (failures are logged, not fatal), then `scheduler.start(newest stored usage.at)`.
  - A change to the ping file calls `scheduler.ping()`.
  - A change to `accounts.json` refreshes the publisher **and** re-syncs the scheduler with the settings, so the worker follows `claude-accounts autorefresh off`.
  - `deactivate()` stops the scheduler.

Do not put `{`/`}` inside the `createAccountsApi(store, { … })` options object. The existing test `commands and panel writes go through one shared write queue` matches it with `[^}]*`.

- [ ] **Step 1: Write the failing test**

Save this as `/tmp/test_worker.test.ts.diff` and run `git apply /tmp/test_worker.test.ts.diff` (or make the same edits by hand):

```diff
--- a/test/worker.test.ts
+++ b/test/worker.test.ts
@@ -56,3 +56,36 @@
     assert.match(source, new RegExp(`serial\\([^\\n]*${command === 'slot' ? 'useAccount' : command === 'next' ? 'useNext' : 'useNone'}`), `${command} is queued`)
   }
 })
+
+test('the worker installs the usage hook and reads usage when the ping file is touched', async () => {
+  const { mkdir, readFile, rm, writeFile } = await import('node:fs/promises')
+  // An account in use whose token "lives" in a missing file: the reading fails
+  // with "no stored token" and needs no network.
+  await mkdir(store.configDir(), { recursive: true })
+  await writeFile(
+    store.metadataPath(),
+    JSON.stringify({ active: 'acct-t', accounts: [{ id: 'acct-t', label: 'T', addedAt: '2026-12-01T00:00:00.000Z', secretBackend: 'file' }] })
+  )
+  const worker = await mountWorker(main, { host: mockHost({ results: { 'statusBar.update': { ok: true } } }) })
+  try {
+    await new Promise((resolve) => setTimeout(resolve, 300))
+    const settings = await readFile(store.claudeSettingsPath(), 'utf8')
+    assert.ok(settings.includes(store.usagePingPath()), 'Stop hook installed')
+
+    await writeFile(store.usagePingPath(), '')
+    await new Promise((resolve) => setTimeout(resolve, 1000))
+    const saved = JSON.parse(await readFile(store.metadataPath(), 'utf8'))
+    assert.equal(saved.accounts[0].usage?.ok, false)
+    assert.match(saved.accounts[0].usage?.at ?? '', /^\d{4}-/)
+
+    const snapshot = (await worker.request('accounts.setUsageSettings', { autoRefresh: false })) as {
+      usageSettings: { autoRefresh: boolean }
+    }
+    assert.equal(snapshot.usageSettings.autoRefresh, false)
+    assert.ok(!(await readFile(store.claudeSettingsPath(), 'utf8')).includes(store.usagePingPath()), 'Stop hook removed')
+  } finally {
+    await worker.deactivate()
+    await rm(store.metadataPath(), { force: true })
+    await rm(store.claudeSettingsPath(), { force: true })
+  }
+})
```

- [ ] **Step 2: Run it to see it fail**

Run: `orca plugin test .`
Expected: `the worker installs the usage hook …` fails with `ENOENT` reading `settings.json` (no hook is installed). Everything else passes.

- [ ] **Step 3: Implement**

Save this as `/tmp/main.mjs.diff` and run `git apply /tmp/main.mjs.diff` (or make the same edits by hand):

```diff
--- a/main.mjs
+++ b/main.mjs
@@ -13,11 +13,19 @@
 import { watchFiles } from './lib/store-watch.mjs'
 import * as store from './lib/store.mjs'
 import { createTokenChangeGate } from './lib/token-change-gate.mjs'
+import { createUsageScheduler } from './lib/usage-scheduler.mjs'
 import { createWriteQueue } from './lib/write-queue.mjs'
 
 const SLOT_COUNT = 5
 
 let watchers = []
+let scheduler = null
+
+// The newest usage reading stored for any account (ISO), or null.
+function newestUsageAt(accounts) {
+  const times = accounts.map((account) => Date.parse(account.usage?.at ?? '')).filter(Number.isFinite)
+  return times.length ? new Date(Math.max(...times)).toISOString() : null
+}
 
 export default function activate(orca) {
   const notify = (title, body) =>
@@ -50,8 +58,46 @@
   // switching commands below, so a slow panel write cannot be undone by a command.
   const serial = createWriteQueue()
 
+  // Usage readings after each Claude Code turn (the Stop hook touches the ping
+  // file) and every 30 min. Readings write accounts.json, so they share the queue.
+  scheduler?.stop()
+  scheduler = createUsageScheduler({
+    refreshActive: async () => {
+      await serial(() => store.refreshActiveUsage())
+      await publisher.refresh()
+    },
+    refreshAll: async () => {
+      const { intervalScope } = await store.getUsageSettings()
+      await serial(() => (intervalScope === 'active' ? store.refreshActiveUsage() : store.refreshUsage()))
+      await publisher.refresh()
+    },
+    log: orca.log
+  })
+  const usageScheduler = scheduler
+
+  // Starts or stops the scheduler to match the settings. Runs at start, after the
+  // panel changes them and when accounts.json changes (the CLI can change them too).
+  const syncUsage = async (settings) => {
+    try {
+      const { autoRefresh } = settings ?? (await store.getUsageSettings())
+      if (autoRefresh && !usageScheduler.started) {
+        usageScheduler.start(newestUsageAt((await store.loadMetadata()).accounts))
+      } else if (!autoRefresh && usageScheduler.started) {
+        usageScheduler.stop()
+      }
+    } catch (error) {
+      orca.log(`usage auto-refresh: ${error?.message ?? error}`)
+    }
+  }
+
   // Panel requests. Each handler returns the fresh snapshot.
-  const api = createAccountsApi(store, { onChange: () => void publisher.refresh(), serial, log: orca.log })
+  const api = createAccountsApi(store, {
+    onChange: () => void publisher.refresh(),
+    serial,
+    log: orca.log,
+    onUsageSettings: (settings) => void syncUsage(settings),
+    onUsageRefreshed: () => usageScheduler.noteRefreshed()
+  })
   for (const [name, handler] of Object.entries(api)) {
     orca.panels.handle(name, (input) => handler(input))
   }
@@ -96,7 +142,14 @@
   watchers = [
     watchFiles({
       targets: [{ dir: store.configDir(), names: ['accounts.json'] }],
-      onChange: () => void publisher.refresh()
+      onChange: () => {
+        void publisher.refresh()
+        void syncUsage()
+      }
+    }),
+    watchFiles({
+      targets: [{ dir: store.configDir(), names: ['usage-ping'] }],
+      onChange: () => usageScheduler.ping()
     }),
     watchFiles({
       targets: [{ dir: dirname(store.claudeSettingsPath()), names: ['settings.json'] }],
@@ -148,6 +201,20 @@
     })
   )
 
+  // Auto-refresh is on by default: make sure the Stop hook is in settings.json,
+  // then start the scheduler. A settings.json that does not parse is left alone.
+  store
+    .getUsageSettings()
+    .then(async (settings) => {
+      if (settings.autoRefresh) {
+        await serial(() => store.installUsageHook()).catch((error) =>
+          orca.log(`usage hook not installed: ${error?.message ?? error}`)
+        )
+      }
+      await syncUsage(settings)
+    })
+    .catch((error) => orca.log(`usage auto-refresh failed to start: ${error?.message ?? error}`))
+
   // Warn once per worker start about tokens close to their one-year expiry.
   store
     .status()
@@ -164,6 +231,8 @@
 }
 
 export function deactivate() {
+  scheduler?.stop()
+  scheduler = null
   for (const watcher of watchers) watcher.close()
   watchers = []
 }
```

- [ ] **Step 4: Run it to see it pass**

Run: `orca plugin test .`
Expected: every file passes, including `✔ the worker installs the usage hook and reads usage when the ping file is touched` (about 1.3 s).

Run: `orca plugin validate .`
Expected: ok.

- [ ] **Step 5: Commit**

```bash
git add main.mjs test/worker.test.ts
git commit -m "Refresh usage after each Claude reply and every 30 minutes" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Panel — last reading, relative time, controls

**Files:**
- Modify: `panel.html`. CSS before `.stamp`; `typing()`; `usageView` is replaced by `relativeTime`, `fillRelative`, `tickRelativeTimes`, `usageView(account)` and `usageStatusView`; `rowView`; `render()` after the toolbar error; a `setInterval` before the `visibilitychange` listener.
- Test: `test/panel.test.mjs` (append)

**Interfaces:**
- Consumes: the snapshot fields from Task 4 and the handler from Task 5.
- Produces: the panel-only functions `relativeTime(iso, now)`, `fillRelative(node, now)`, `tickRelativeTimes()`, `usageStatusView()`, and `usageView(account)`. Its argument is now the **account**, not `account.usage`.

Notes for the implementer:
- `h()` sets attributes, so `checked` and `value` are set as properties after creation (`auto.checked = …`, `scope.value = …`).
- The global `input` style makes a checkbox full-width; `.usage-status input[type='checkbox']` resets it.
- `typing()` must ignore checkboxes. Otherwise a focused checkbox would hold back pushed updates until it lost focus.
- The 30 s tick only rewrites the text and title of `[data-rel-time]` nodes. It never calls `render()`, which keeps the focus and deferred-press rules from `2026-11-05-panel-fixes-design.md`.
- The status line and controls are shown only when there is at least one account. The controls are shown only when `canEdit`.

- [ ] **Step 1: Write the failing tests**

Save this as `/tmp/test_panel.test.mjs.diff` and run `git apply /tmp/test_panel.test.mjs.diff` (or make the same edits by hand):

```diff
--- a/test/panel.test.mjs
+++ b/test/panel.test.mjs
@@ -70,3 +70,51 @@
 test('the remove confirmation does not claim where the token lives', () => {
   assert.ok(!/deleted from this computer/.test(html))
 })
+
+// Runs the panel's relativeTime on its own, as the browser would.
+function panelFunction(name) {
+  const source = scripts[0].match(new RegExp(`function ${name}\\([\\s\\S]*?\\n        }\\n`))?.[0]
+  assert.ok(source, `panel defines ${name}`)
+  return vm.runInNewContext(`(${source})`)
+}
+
+test('relativeTime rounds down to the largest unit and never says "in"', () => {
+  const relativeTime = panelFunction('relativeTime')
+  const now = Date.UTC(2026, 11, 28, 12)
+  const ago = (ms) => new Date(now - ms).toISOString()
+  const S = 1000
+  const M = 60 * S
+  const H = 60 * M
+  assert.equal(relativeTime(ago(0), now), 'just now')
+  assert.equal(relativeTime(ago(59 * S), now), 'just now')
+  assert.equal(relativeTime(ago(60 * S), now), '1 min ago')
+  assert.equal(relativeTime(ago(59 * M + 59 * S), now), '59 min ago')
+  assert.equal(relativeTime(ago(60 * M), now), '1 h ago')
+  assert.equal(relativeTime(ago(23 * H + 59 * M), now), '23 h ago')
+  assert.equal(relativeTime(ago(24 * H), now), '1 d ago')
+  assert.equal(relativeTime(ago(-5 * M), now), 'just now')
+})
+
+test('the panel shows when usage was last read', () => {
+  for (const text of ['Usage updated {}', 'Usage update failed {}', 'Usage not read yet', 'Usage read {} (']) {
+    assert.ok(scripts[0].includes(text), `panel shows "${text}"`)
+  }
+  assert.match(scripts[0], /snapshot\.lastUsageRead/)
+})
+
+test('relative times tick without a redraw', () => {
+  assert.match(scripts[0], /setInterval\(tickRelativeTimes,\s*30000\)/)
+  const tick = scripts[0].match(/function tickRelativeTimes\(\)[\s\S]*?\n        }\n/)[0]
+  assert.ok(!/render\(/.test(tick), 'the tick never calls render()')
+})
+
+test('the usage settings controls call setUsageSettings with one field each', () => {
+  assert.match(scripts[0], /call\('accounts\.setUsageSettings', \{ autoRefresh: auto\.checked \}/)
+  assert.match(scripts[0], /call\('accounts\.setUsageSettings', \{ intervalScope: scope\.value \}/)
+  assert.match(scripts[0], /disabled: busy \|\| !settings\.autoRefresh/, 'the scope follows the checkbox')
+  assert.match(scripts[0], /if \(canEdit\) \{\s*var busy = !!pending\.usageSettings/, 'controls only where edits are allowed')
+})
+
+test('a focused checkbox does not hold back a redraw', () => {
+  assert.match(scripts[0], /focused\.type !== 'checkbox'/)
+})
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test test/panel.test.mjs`
Expected: 5 failures (`panel defines relativeTime`, missing copy, no tick, no controls, checkbox rule).

- [ ] **Step 3: Implement**

Save this as `/tmp/panel.html.diff` and run `git apply /tmp/panel.html.diff` (or make the same edits by hand):

```diff
--- a/panel.html
+++ b/panel.html
@@ -284,6 +284,41 @@
         border: 1px dashed var(--border);
         border-radius: var(--radius);
       }
+      .usage-status {
+        display: flex;
+        flex-direction: column;
+        gap: 6px;
+        margin-bottom: 10px;
+        font-size: 11px;
+        color: var(--muted-fg);
+      }
+      .usage-controls {
+        display: flex;
+        flex-wrap: wrap;
+        align-items: center;
+        gap: 6px 12px;
+      }
+      .usage-status input[type='checkbox'] {
+        width: auto;
+        min-height: 0;
+        margin: 0;
+        padding: 0;
+      }
+      .usage-status .failed {
+        color: var(--danger);
+      }
+      .usage-status label {
+        display: inline-flex;
+        align-items: center;
+        gap: 4px;
+      }
+      .usage-status select {
+        font: inherit;
+        color: var(--fg);
+        background: transparent;
+        border: 1px solid var(--border);
+        border-radius: calc(var(--radius) - 2px);
+      }
       .stamp {
         margin-top: 12px;
         font-size: 10.5px;
@@ -420,7 +455,8 @@
         // drawn when the field loses focus. Actions the user just took still render at once.
         function typing() {
           var focused = document.activeElement
-          return !!(focused && focused.tagName === 'INPUT' && document.getElementById('app').contains(focused))
+          // A checkbox has no text to lose, so it never holds a redraw back.
+          return !!(focused && focused.tagName === 'INPUT' && focused.type !== 'checkbox' && document.getElementById('app').contains(focused))
         }
 
         function renderUnlessTyping() {
@@ -460,9 +496,83 @@
           ])
         }
 
-        function usageView(usage) {
-          var box = h('div', { class: 'usage' }, [mini('5h', usage.fiveHour), mini('7d', usage.sevenDay)])
-          box.title = 'Usage read ' + new Date(usage.at).toLocaleString()
+        // "just now", "5 min ago", "2 h ago", "3 d ago" (each unit rounded down). A time in
+        // the future (clock skew between the worker and this client) reads "just now".
+        function relativeTime(iso, now) {
+          var seconds = Math.floor((now - Date.parse(iso)) / 1000)
+          if (!(seconds >= 60)) return 'just now'
+          var minutes = Math.floor(seconds / 60)
+          if (minutes < 60) return minutes + ' min ago'
+          var hours = Math.floor(minutes / 60)
+          if (hours < 24) return hours + ' h ago'
+          return Math.floor(hours / 24) + ' d ago'
+        }
+
+        // Elements with data-rel-time hold an ISO time; "{}" in data-rel-text and
+        // data-rel-title is replaced by the relative time. tickRelativeTimes keeps them
+        // current without a redraw, so a focused field or a press is never disturbed.
+        function fillRelative(node, now) {
+          var rel = relativeTime(node.getAttribute('data-rel-time'), now)
+          var text = node.getAttribute('data-rel-text')
+          var title = node.getAttribute('data-rel-title')
+          if (text) node.textContent = text.replace('{}', rel)
+          if (title) node.title = title.replace('{}', rel)
+          return node
+        }
+
+        function tickRelativeTimes() {
+          var now = Date.now()
+          var nodes = document.querySelectorAll('[data-rel-time]')
+          for (var i = 0; i < nodes.length; i++) fillRelative(nodes[i], now)
+        }
+
+        function usageView(account) {
+          var usage = account.usage
+          var at = account.usageReadAt || usage.at
+          return fillRelative(
+            h('div', {
+              class: 'usage',
+              'data-rel-time': at,
+              'data-rel-title': 'Usage read {} (' + new Date(at).toLocaleString() + ')'
+            }, [mini('5h', usage.fiveHour), mini('7d', usage.sevenDay)]),
+            Date.now()
+          )
+        }
+
+        function usageStatusView() {
+          var last = snapshot.lastUsageRead
+          var settings = snapshot.usageSettings || { autoRefresh: true, intervalScope: 'all' }
+          var line = last
+            ? fillRelative(
+                h('span', {
+                  class: last.ok ? '' : 'failed',
+                  'data-rel-time': last.at,
+                  'data-rel-text': last.ok ? 'Usage updated {}' : 'Usage update failed {}',
+                  title: new Date(last.at).toLocaleString()
+                }),
+                Date.now()
+              )
+            : h('span', { text: 'Usage not read yet' })
+          var kids = [line]
+          if (canEdit) {
+            var busy = !!pending.usageSettings
+            var auto = h('input', {
+              type: 'checkbox', id: 'usage-auto', disabled: busy,
+              onchange: function () { call('accounts.setUsageSettings', { autoRefresh: auto.checked }, 'usageSettings') }
+            })
+            auto.checked = settings.autoRefresh
+            var scope = h('select', {
+              id: 'usage-scope', 'aria-label': 'Accounts read every 30 minutes', disabled: busy || !settings.autoRefresh,
+              onchange: function () { call('accounts.setUsageSettings', { intervalScope: scope.value }, 'usageSettings') }
+            }, [
+              h('option', { value: 'all', text: 'Every 30 min: all accounts' }),
+              h('option', { value: 'active', text: 'Every 30 min: active account' })
+            ])
+            scope.value = settings.intervalScope
+            kids.push(h('div', { class: 'usage-controls' }, [h('label', {}, [auto, 'Auto-refresh usage']), scope]))
+          }
+          var box = h('div', { class: 'usage-status' }, kids)
+          if (errors.usageSettings) box.appendChild(h('div', { class: 'error', text: errors.usageSettings }))
           return box
         }
 
@@ -564,7 +674,7 @@
             h('div', { class: 'label', text: account.label }),
             h('div', { class: 'meta' }, meta)
           ])
-          if (account.usage) info.appendChild(usageView(account.usage))
+          if (account.usage) info.appendChild(usageView(account))
 
           var row = h('div', { class: 'row' + (account.active ? ' active' : '') }, [
             h('div', { class: 'row-main' }, [
@@ -663,6 +773,7 @@
             ])
           )
           if (errors.toolbar) app.appendChild(h('div', { class: 'error', text: errors.toolbar }))
+          if (!none) app.appendChild(usageStatusView())
 
           if (none) {
             app.appendChild(
@@ -716,6 +827,7 @@
             },
             true
           )
+          setInterval(tickRelativeTimes, 30000)
           document.addEventListener('visibilitychange', function () {
             if (!document.hidden) load()
           })
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test test/panel.test.mjs`
Expected: `ℹ pass 16`, `ℹ fail 0`. The existing test `the panel only calls handlers the worker registers` also passes, because Task 5 registered `accounts.setUsageSettings`.

- [ ] **Step 5: Look at it**

Render the panel with a fake host. Run this from the repository root; it writes to a temp folder:

```bash
T=$(mktemp -d) && node -e '
const fs = require("fs")
const iso = (s) => new Date(Date.now() - s * 1000).toISOString()
const snap = { seq: 1, generatedAt: iso(0), drift: false,
  usageSettings: { autoRefresh: true, intervalScope: "all" }, lastUsageRead: { at: iso(300), ok: true },
  accounts: [
    { id: "a", slot: 1, label: "Work", active: true, daysLeft: 200, expiry: "ok", checkState: "valid", usageReadAt: iso(300),
      usage: { at: iso(300), fiveHour: { percent: 42 }, sevenDay: { percent: 13 }, status: "allowed" } },
    { id: "b", slot: 2, label: "Home", active: false, daysLeft: 100, expiry: "ok", checkState: null, usageReadAt: iso(7200),
      usage: { at: iso(7200), fiveHour: { percent: 5 }, sevenDay: { percent: 60 }, status: "allowed" } } ] }
const fake = "<script>window.orca={plugin:{request:()=>Promise.resolve(" + JSON.stringify(snap) + "),on(){}},host:{has:()=>true}}</script>"
fs.writeFileSync(process.argv[1] + "/harness.html", fs.readFileSync("panel.html", "utf8").replace("<head>", "<head>" + fake))
' "$T" && google-chrome --headless=new --disable-gpu --window-size=340,520 --screenshot="$T/shot.png" "file://$T/harness.html" && echo "$T/shot.png"
```

Expected in the PNG:
- under the toolbar, `Usage updated 5 min ago`;
- below it, a normal-sized checked checkbox `Auto-refresh usage` and the select `Every 30 min: all accounts`;
- hovering the Home usage bars shows `Usage read 2 h ago (…)`.

Then change `ok: true` to `ok: false` and `autoRefresh: true` to `autoRefresh: false`, and render again. Expected: a red `Usage update failed 5 min ago`, an unchecked box and a disabled select.

- [ ] **Step 6: Commit**

```bash
git add panel.html test/panel.test.mjs
git commit -m "Panel: show when usage was last read and auto-refresh controls" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: CLI — `claude-accounts autorefresh`

**Files:**
- Modify: `bin/claude-accounts.mjs` (imports, `USAGE`, a new `case`)

**Interfaces:**
- Consumes: `getUsageSettings`, `setUsageSettings` (Task 3).
- Produces: `claude-accounts autorefresh [on|off|all|active]`. With no argument it prints the settings. `off` removes the hook, so the worker does not put it back at the next start.

- [ ] **Step 1: Implement**

Save this as `/tmp/bin_claude-accounts.mjs.diff` and run `git apply /tmp/bin_claude-accounts.mjs.diff` (or make the same edits by hand):

```diff
--- a/bin/claude-accounts.mjs
+++ b/bin/claude-accounts.mjs
@@ -9,9 +9,11 @@
   addAccount,
   sameOrgNote,
   checkAccounts,
+  getUsageSettings,
   refreshUsage,
   removeAccount,
   renameAccount,
+  setUsageSettings,
   status,
   updateToken,
   useAccount,
@@ -32,6 +34,10 @@
   claude-accounts label <slot|label> <new label>
   claude-accounts rm <slot|label>    delete an account and its stored token
   claude-accounts off                remove the token; Claude Code falls back to /login
+  claude-accounts autorefresh [on|off|all|active]
+                                     usage auto-refresh after each Claude reply (Stop hook in
+                                     ~/.claude/settings.json) and every 30 min for all or the
+                                     active account; no argument shows the settings
 
 Token input: hidden prompt, or pipe it: pbpaste | claude-accounts add "Work"`
 
@@ -148,6 +154,15 @@
       console.log(`Removed "${account.label}".`)
       return
     }
+    case 'autorefresh': {
+      const patch = { on: { autoRefresh: true }, off: { autoRefresh: false }, all: { intervalScope: 'all' }, active: { intervalScope: 'active' } }
+      if (arg !== undefined && !patch[arg]) throw new Error('usage: claude-accounts autorefresh [on|off|all|active]')
+      const settings = arg ? await setUsageSettings(patch[arg]) : await getUsageSettings()
+      console.log(
+        `Auto-refresh: ${settings.autoRefresh ? 'on' : 'off'} · every 30 min: ${settings.intervalScope === 'all' ? 'all accounts' : 'active account'}`
+      )
+      return
+    }
     case 'help':
     case '-h':
     case '--help':
```

- [ ] **Step 2: Try it against a temp root (never your real settings)**

```bash
T=$(mktemp -d); export CLAUDE_ACCOUNTS_ROOT=$T
node bin/claude-accounts.mjs autorefresh          # Auto-refresh: on · every 30 min: all accounts
node bin/claude-accounts.mjs autorefresh active   # Auto-refresh: on · every 30 min: active account
node bin/claude-accounts.mjs autorefresh off      # Auto-refresh: off · every 30 min: active account
node bin/claude-accounts.mjs autorefresh on       # Auto-refresh: on · …
cat $T/.claude/settings.json                      # the Stop hook from Task 1, touching $T/.config/orca-claude-accounts/usage-ping
node bin/claude-accounts.mjs autorefresh bogus    # claude-accounts: usage: claude-accounts autorefresh [on|off|all|active]  (exit 1)
unset CLAUDE_ACCOUNTS_ROOT; rm -rf $T
```

Expected: the output shown in the comments.

- [ ] **Step 3: Full suite**

Run: `orca plugin test .`
Expected: `12 test file(s) passed (node).`, `ℹ pass 100`, `ℹ fail 0`.

- [ ] **Step 4: Commit**

```bash
git add bin/claude-accounts.mjs
git commit -m "CLI: claude-accounts autorefresh" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: README

**Files:**
- Modify: `README.md`, section 7 ("The sidebar panel"), section 8 ("Command line") and "How it works"

- [ ] **Step 1: Section 7.** After the paragraph that ends "…or the Manage page.", add:

```markdown
**Usage refreshes on its own.** After each Claude Code reply the panel reads the usage of
the account in use (at most once a minute), and every 30 minutes it reads all accounts.
The line under the buttons says when usage was last read ("Usage updated 5 min ago").
Untick **Auto-refresh usage** to stop it, or set the 30-minute reading to the active
account only. Each reading spends a tiny amount of usage (see [How it works](#how-it-works)).
```

- [ ] **Step 2: Section 8.** In the command list, after the `claude-accounts check [slot]` line, add:

```sh
claude-accounts autorefresh [on|off|all|active]  # automatic usage readings (no argument: show)
```

- [ ] **Step 3: How it works.** After the **Usage** bullet, add:

```markdown
- **Automatic usage** — on by default. The plugin adds one `Stop` hook to
  `~/.claude/settings.json`: when a Claude Code reply ends it touches
  `usage-ping` in the plugin's data folder (`async`, so Claude never waits). The plugin
  watches that file and reads the active account's usage, at most once per minute,
  and reads usage every 30 minutes otherwise. Your other hooks are left alone.
  Turning auto-refresh off (panel, or `claude-accounts autorefresh off`) removes the
  hook. If you uninstall the plugin first, the hook stays but only touches that file;
  delete the entry whose command ends in `orca-claude-accounts/usage-ping` to clean up.
```

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "README: automatic usage refresh" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 10: Verify in the real Orca

**Files:** none. This is a manual check on the owner's machine, with real accounts.

- [ ] **Step 1:** Back up `cp ~/.claude/settings.json ~/.claude/settings.json.bak`. Then reload the plugin from this branch in Orca (Settings → Plugins, developer path, Option B in the README).
- [ ] **Step 2:** `~/.claude/settings.json` now has the `Stop` hook, and your existing hooks and `env` are unchanged (`diff` it against the backup).
- [ ] **Step 3:** Open the panel. Within about 5 s of the start, if the stored usage was older than 30 min, the line reads `Usage updated just now`.
- [ ] **Step 4:** Send a message in a Claude Code session in an Orca terminal. When the reply ends, the active account's bars update within a few seconds, and the line says `Usage updated just now`.
- [ ] **Step 5:** Send two quick messages. The second update arrives about 60 s after the first, not right away. You can confirm this with `orca plugin logs` or the panel line.
- [ ] **Step 6:** Check whether Orca's native chat (not a terminal) also runs the `Stop` hook. The spec does not know. Write down the answer in the PR.
- [ ] **Step 7:** Leave the panel open for 2 minutes. `just now` becomes `1 min ago` and then `2 min ago` without a redraw: text typed in the Add account form stays.
- [ ] **Step 8:** Untick **Auto-refresh usage**. The hook disappears from `settings.json`, and replies no longer update usage. Tick it again and the hook is back.
- [ ] **Step 9:** Run `claude-accounts autorefresh off` in a terminal. Within a moment the panel checkbox is unticked, and the worker's scheduler is stopped: no reading on the next reply.

## Self-review (done while writing)

- **Spec coverage.** The `Stop` hook (Tasks 1, 3, 6), the 60 s throttle with a trailing reading and the 30-min timer that moves forward (Task 2), all accounts or the active one (Tasks 3, 6, 7, 8), on by default and configurable (Tasks 3, 5, 7, 8), the last reading as "… ago" (Tasks 4, 7), no error text in snapshots (Task 4), a tick without redraws (Task 7), README notice (Task 9). The open question about Orca's native chat is in Task 10 Step 6.
- **Deviations from the spec, already folded back into it:**
  - `refreshActiveUsage()` instead of `refreshUsage('active')`, because an account labeled "active" would be ambiguous.
  - The field is `usageSettings: { autoRefresh, intervalScope }`.
  - The CLI is `autorefresh …` instead of `hook install|remove`, because a bare `hook remove` would be reinstalled at the next start.
- **Names checked across tasks:** `usagePingPath`, `getUsageSettings`, `setUsageSettings`, `installUsageHook`, `removeUsageHook`, `refreshActiveUsage`, `createUsageScheduler().{start,stop,ping,noteRefreshed,started}`, `accounts.setUsageSettings`, `onUsageSettings`, `onUsageRefreshed`, `usageSettings`, `lastUsageRead`, `usageReadAt`.
