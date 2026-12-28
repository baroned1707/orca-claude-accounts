# Automatic usage refresh — design

Status: draft, 2026-12-28. Owner decisions recorded (see "Decisions").

## Goal

Keep the usage shown in the panel and status bar current without pressing "Refresh usage".
Two triggers:

1. **After each Claude response** (main trigger). A Claude Code `Stop` hook tells the worker that
   a turn ended, and the worker reads the usage of the **active** account.
2. **Every 30 minutes** (fallback). A timer reads the usage of **all** accounts by default (setting:
   all or active only), so you also see accounts used somewhere else, such as another machine or
   claude.ai.

The panel shows when usage was last read, as relative time ("Usage updated 3 min ago").

## Decisions (owner, 2026-12-28)

- Auto-refresh is **on by default** and can be turned off in the panel.
- The 30-minute timer reads **all accounts by default**; the panel can switch it to the active
  account only.
- The minimum gap between hook-triggered readings is **60 s**, fixed.
- The panel shows the time of the last reading as "… ago", in English.

## Constraint that shapes the design

Each reading costs one real request: `lib/usage.mjs` sends a 1-output-token Haiku message and
reads the `anthropic-ratelimit-unified-*` headers. The design therefore:

- throttles the hook trigger to **at most one reading per 60 s**, however many sessions are
  answering at the same time;
- restarts the 30-minute timer after every reading, from any trigger, so the timer only fires
  when nothing else has read usage recently;
- reads only the active account on a hook ping, because a response can only have used that account.

## Components

### 1. `lib/usage-scheduler.mjs` (new, pure, timers injected)

`createUsageScheduler({ refreshActive, refreshAll, minGapMs = 60_000, intervalMs = 1_800_000,
now = Date.now, setTimer, clearTimer, log })` returns `{ ping(), noteRefreshed(), start(lastAt),
stop() }`.

- `ping()` is called for each hook ping.
  - Nothing running and the last reading was more than `minGapMs` ago: run `refreshActive()` now.
  - Otherwise, set `pending` and schedule one trailing run at `lastAt + minGapMs`. If a reading
    is running, schedule it for when that reading ends. Any number of pings collapse into
    **one** trailing run, so the last response of a burst is always reflected.
- Interval: a single timer set to `lastAt + intervalMs`. When it fires it runs `refreshAll()`,
  which `main.mjs` binds to `refreshUsage()` or `refreshActiveUsage()` according to
  `settings.intervalScope`, read at the moment it fires.
  Every reading, from any source, moves it forward.
- `noteRefreshed()` is called after the manual "Refresh usage" button. It updates `lastAt` and
  moves the interval forward without running a reading.
- `start(lastAt)` takes the most recent `usage.at` already stored. If that is older than
  `intervalMs`, or missing, the first `refreshAll()` runs shortly after the worker starts (5 s,
  so the worker's activation does not wait on it).
- Readings never overlap. One that is due while another is running waits for it to finish.
- Errors from `refresh*` are logged and never stop the timers.
- No accounts, or no active account: `refreshActive` skips (the store returns `[]`).
  `refreshAll` with no accounts is a no-op.

### 2. Ping file and watcher (`main.mjs`)

- Ping file: `join(store.configDir(), 'usage-ping')`, with an export `store.usagePingPath()`.
- A third `watchFiles({ targets: [{ dir: configDir(), names: ['usage-ping'] }], onChange: () =>
  scheduler.ping() })` reuses the existing debounce (200 ms) and the 60 s stat fallback.
- Readings run on the existing `serial` queue, because `refreshUsage` writes `accounts.json`,
  followed by `publisher.refresh()`. The write to `accounts.json` also fires the existing watcher.
  The publisher only publishes when something changed, so the duplicate costs nothing.
- `deactivate()` calls `scheduler.stop()` and closes the watcher.

### 3. Store changes (`lib/store.mjs`)

- New `refreshActiveUsage()`: reads `meta.active` and returns `[]` when no account is in use, so
  the scheduler does not need to know ids. (A ref `'active'` for `refreshUsage` was dropped: an
  account labeled "active" would be ambiguous.)
- Optional settings field in `accounts.json`:
  `usageSettings: { autoRefresh: boolean, intervalScope: 'all' | 'active' }`, defaulting to
  `true` and `'all'`. Unknown or invalid values fall back to the defaults. `loadMetadata` must
  keep it: today it rebuilds `{ active, accounts }` and would drop any other field on the next
  save. New exports `getUsageSettings()` and `setUsageSettings(patch)`.
- `refreshUsage` already stores an `at` on failed readings too (`{ at, ok: false, error }`), so
  the time of the last attempt is known for every account.
- `installUsageHook()` and `removeUsageHook()` edit `~/.claude/settings.json` with the same
  read → modify → `atomicWriteJson` path as `writeClaudeToken`, and never write a file that
  does not parse.

### 4. The `Stop` hook in `~/.claude/settings.json`

The format comes from the Claude Code hooks docs: `async` runs the hook in the background without
blocking Claude, and `shell: "powershell"` makes it run in PowerShell on Windows.

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "async": true,
            "timeout": 5,
            "command": "touch '/home/<user>/.config/orca-claude-accounts/usage-ping'"
          }
        ]
      }
    ]
  }
}
```

- POSIX: `touch '<path>'`, with the path quoted for the shell.
- Windows: `"shell": "powershell"` and
  `"command": "New-Item -ItemType File -Force -Path '<path>' | Out-Null"`.
- **Identity:** the plugin finds its own entry by a `command` that contains the ping file's path.
  It never edits, reorders or removes any other `Stop` entry, or hooks for other events.
- **Idempotent:** if the entry is already there with the same command, nothing is written. If it
  is there with a different command (the path changed), it is replaced in place.
- **Harmless when orphaned:** if the plugin is uninstalled without removing the hook, the hook
  still only touches a file in the plugin's folder.
- The hook also fires for sessions on the default login (no token). The scheduler then reads the
  active account if there is one. That costs one extra request but gives no wrong data, so it is
  accepted.

When the hook is installed:

- on `activate`, when `usageSettings.autoRefresh` is true (the default), and from the panel toggle (see below);
- removed when the toggle is turned off. `deactivate` does **not** remove it, because the worker
  restarts on every Orca start and plugin reload.
- If `settings.json` does not parse, skip and log. This is the same rule as switching accounts.
- The existing `settings.json` watcher goes through the token gate, which only compares the token,
  so writing the hook does not cause a Keychain read.

### 5. Panel and API

- Snapshot, new top-level fields:
  - `usageSettings: { autoRefresh: boolean, intervalScope: 'all' | 'active' }`;
  - `lastUsageRead: { at: string, ok: boolean } | null`: the most recent `usage.at` over all
    accounts, failed readings included, and whether that reading succeeded. `null` when no account
    was ever read. No error text: it may hold details that must not reach a remote panel.
  - Per account, `usage` stays as it is (successful readings only), plus `usageReadAt`: the `at` of
    the latest attempt, successful or not.
- New handler `accounts.setUsageSettings({ autoRefresh?, intervalScope? })`, run through `mutate`.
  It validates the input (a boolean, and `'all'` or `'active'`), saves it, installs or removes the
  hook when `autoRefresh` changes, and tells the scheduler (`start`/`stop`). The error for an
  unreadable `settings.json` is already mapped by `publicMessage` (`SETTINGS_NOT_JSON`).
- `panel.html`:
  - Under the toolbar, a status line from `lastUsageRead`:
    - `Usage updated just now` (< 60 s), `… 5 min ago`, `… 2 h ago`, `… 3 d ago` (floor of each
      unit);
    - when the latest reading failed: `Usage update failed 5 min ago`;
    - `null`: `Usage not read yet`;
    - `title` = the absolute local time (`toLocaleString()`).
  - Each account's usage box keeps its `title` and adds the relative time:
    `Usage read 5 min ago (28/12/2026 14:03)`.
  - The relative text must stay current while the panel is open: a 30 s `setInterval` updates only
    the text of elements marked `data-rel-time` (the ISO time in the attribute), without a full
    redraw, so it never steals focus or loses a click (see the deferred-redraw rules in
    `2026-11-05-panel-fixes-design.md`).
  - A "Usage" settings row next to the status line:
    - checkbox **Auto-refresh usage** (`autoRefresh`);
    - select **Every 30 min: All accounts / Active account** (`intervalScope`), disabled while
      auto-refresh is off;
    - both disabled when `!canEdit`, as other edit controls are.
  - One shared `relativeTime(iso, now)` function, unit-tested.
- The "Refresh usage" button handler also calls `scheduler.noteRefreshed()`. The scheduler is
  passed into `createAccountsApi` as an option.

### 6. CLI (`bin/claude-accounts.mjs`)

`claude-accounts autorefresh [on|off|all|active]`, with no argument printing the settings. It goes
through `setUsageSettings`, so `off` also removes the hook. A bare `hook remove` would be undone at
the next worker start, which reinstalls the hook while the setting is on. The worker follows a
change made here, because it re-reads the settings whenever `accounts.json` changes.

## Data flow

```
Claude Code turn ends ─▶ Stop hook (async) ─▶ touch usage-ping
                                                   │ fs.watch / 60 s stat
                                                   ▼
                             watchFiles ─▶ scheduler.ping() ─(throttle 60 s)─▶ serial(refreshActiveUsage())
                                                                                     │ writes accounts.json
30 min without a reading ─▶ scheduler interval ─▶ serial(refreshUsage()) ────────────┤
                                                                                     ▼
                                                    publisher.refresh() ─▶ panel push + status bar
```

## Tests

- `test/usage-scheduler.test.mjs` (fake clock and timers):
  - the first ping runs at once; 10 pings in 60 s → one trailing run at `lastAt + 60 s`;
  - a ping while a reading is running → exactly one run after it ends;
  - the interval fires at `lastAt + 30 min`, and is moved forward by a ping-triggered reading and
    by `noteRefreshed()`;
  - `refreshAll` follows a change of `intervalScope` made after `start()`;
  - `start(lastAt)`: recent → no early run; old or missing → one `refreshAll` after 5 s;
  - an error in `refresh*` is logged, and later pings and the interval still work;
  - `stop()` clears every timer.
- `test/usage-hook.test.mjs` (pure) and `test/store-usage.test.mjs` (temp `CLAUDE_ACCOUNTS_ROOT`), hook install and remove:
  - installs into an empty file, into a file with other `Stop` hooks (kept) and into a file with
    hooks for other events (kept);
  - a second install writes nothing (the mtime does not change);
  - remove takes out only the plugin's entry, and drops `hooks.Stop` or `hooks` only when they
    become empty;
  - an unparsable file is not written and the call throws `SETTINGS_NOT_JSON`;
  - the `env` token is never touched.
- `loadMetadata` → `saveMetadata` keeps `usageSettings`.
- `test/worker.test.ts`: touching `usage-ping` leads to a reading of the active account. The
  account's token is stored in a file that does not exist, so the reading fails with "no stored
  token" without any network request, and the test checks the stored `usage.at`.
- `test/snapshot.test.mjs`: `lastUsageRead` picks the latest `at` across accounts, including a
  failed reading (`ok: false`), carries no error text, and is `null` with no readings;
  `usageReadAt` is set for failed readings; `usageSettings` falls back to defaults.
- `test/panel.test.mjs`:
  - `relativeTime`: 0 s and 59 s → `just now`; 60 s → `1 min ago`; 59 min → `59 min ago`;
    60 min → `1 h ago`; 24 h → `1 d ago`; a future time (clock skew) → `just now`;
  - the status line shows `Usage updated …`, `Usage update failed …` and `Usage not read yet`;
  - the checkbox and the select call `accounts.setUsageSettings` with the right field; the select
    is disabled when auto-refresh is off;
  - the 30 s tick changes the text of `data-rel-time` elements without rebuilding the app (a
    focused input keeps focus).
- `accounts.setUsageSettings` rejects a non-boolean `autoRefresh` and an unknown `intervalScope`.

## Out of scope

- Reading `rate_limits` from the statusline JSON. That would give usage at no cost, but the
  statusline only exists in the interactive CLI. It is a possible later step and can reuse the
  same watcher.
- Moving the network request out of the `serial` queue. Today a reading can hold the queue for up
  to 20 s, the probe's timeout, and the manual button already behaves the same way.

## Notes

- Because auto-refresh is on by default, the plugin writes a hook into the global
  `~/.claude/settings.json` on first start without asking. The README must say so and point to the
  panel toggle and to `claude-accounts autorefresh off`.
- With `intervalScope: 'all'` the timer costs up to about 48 × N small requests a day (N =
  accounts); fewer while you work, because readings from the hook move the timer forward.
- Windows: the PowerShell command is untested, like the rest of the Windows support.

## Revisions after review (owner, 2026-12-28)

- The panel-wide status line is gone. Each account row shows its own `Usage updated {rel}` or
  `Usage update failed {rel}` from `usageReadAt`, and the "In use" card shows it for the account in
  use. The snapshot field `lastUsageRead` was removed.
- The usage controls are a grouped "Usage" section at the end of the list. It has an iOS-style
  switch (Auto-refresh) and a segmented control (Every 30 minutes: All | In use) in place of the
  checkbox and the select.
- The section can be collapsed and **starts collapsed**. Its header shows a summary ("Auto · all
  accounts" / "Manual"). Opening and closing animate (grid rows 0fr ↔ 1fr, chevron rotation).
  Collapsed controls are `inert`, and all motion respects `prefers-reduced-motion`.
