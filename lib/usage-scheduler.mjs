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
