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
