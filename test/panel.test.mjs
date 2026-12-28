import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import vm from 'node:vm'

const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8')
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])

test('the panel has exactly one inline script and it parses', () => {
  assert.equal(scripts.length, 1)
  assert.doesNotThrow(() => new vm.Script(scripts[0], { filename: 'panel.html' }))
})

test('the panel loads nothing from outside itself (browser clients cannot fetch files)', () => {
  assert.ok(!/<script[^>]*\ssrc=/i.test(html), 'no external script')
  assert.ok(!/<link[^>]*rel=["']stylesheet/i.test(html), 'no external stylesheet')
  assert.ok(!/https?:\/\//i.test(html), 'no absolute URL')
})

test('the panel never builds markup from account text', () => {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(scripts[0]))
})

test('the panel only calls handlers the worker registers', async () => {
  const { createAccountsApi } = await import('../lib/accounts-api.mjs')
  const registered = new Set(Object.keys(createAccountsApi({})))
  // `accounts.changed` is the event the worker pushes, not a handler.
  const called = new Set(
    [...scripts[0].matchAll(/['"](accounts\.[A-Za-z]+)['"]/g)].map((match) => match[1]).filter((name) => name !== 'accounts.changed')
  )
  assert.ok(called.size > 0)
  for (const name of called) assert.ok(registered.has(name), `panel calls ${name}, which the worker does not handle`)
})

test('the panel listens for the event the worker pushes', async () => {
  const worker = await readFile(new URL('../main.mjs', import.meta.url), 'utf8')
  assert.ok(worker.includes("'accounts.changed'"))
  assert.ok(scripts[0].includes("'accounts.changed'"))
})

test('the panel ignores snapshots older than the newest it has seen', () => {
  assert.match(scripts[0], /\bseq\b/)
  assert.equal(scripts[0].match(/snapshot\s*=\s*fresh/g)?.length, 1, 'only the seq check assigns a snapshot')
})

test('writes wait up to Orca\'s maximum, because they queue behind a long token check', () => {
  assert.ok(!/timeoutMs:\s*30000/.test(scripts[0]), 'no 30 s default for writes')
  assert.match(scripts[0], /timeoutMs:\s*WRITE_TIMEOUT_MS/)
  assert.match(scripts[0], /WRITE_TIMEOUT_MS\s*=\s*120000/)
  assert.match(scripts[0], /accounts\.list['"],\s*\{\},\s*\{\s*timeoutMs:\s*15000/)
})

test('the panel does not re-render under a focused text field', () => {
  assert.match(scripts[0], /focusout/)
  assert.match(scripts[0], /dirty/)
})

test('a press is not lost when a redraw is waiting for the field to lose focus', () => {
  assert.match(scripts[0], /pointerIsDown/)
  assert.match(scripts[0], /['"]pointerdown['"]/)
  assert.match(scripts[0], /['"]pointerup['"]/)
  assert.match(scripts[0], /['"]pointercancel['"]/)
})

test('the panel copy makes no claim it cannot keep', () => {
  assert.ok(!html.includes('me@'), 'no email address in examples (labels are shown on remote clients)')
  assert.ok(!html.includes('It stays on this computer'))
})

test('the remove confirmation does not claim where the token lives', () => {
  assert.ok(!/deleted from this computer/.test(html))
})

// Runs the panel's relativeTime on its own, as the browser would.
function panelFunction(name) {
  const source = scripts[0].match(new RegExp(`function ${name}\\([\\s\\S]*?\\n        }\\n`))?.[0]
  assert.ok(source, `panel defines ${name}`)
  return vm.runInNewContext(`(${source})`)
}

test('relativeTime rounds down to the largest unit and never says "in"', () => {
  const relativeTime = panelFunction('relativeTime')
  const now = Date.UTC(2026, 11, 28, 12)
  const ago = (ms) => new Date(now - ms).toISOString()
  const S = 1000
  const M = 60 * S
  const H = 60 * M
  assert.equal(relativeTime(ago(0), now), 'just now')
  assert.equal(relativeTime(ago(59 * S), now), 'just now')
  assert.equal(relativeTime(ago(60 * S), now), '1 min ago')
  assert.equal(relativeTime(ago(59 * M + 59 * S), now), '59 min ago')
  assert.equal(relativeTime(ago(60 * M), now), '1 h ago')
  assert.equal(relativeTime(ago(23 * H + 59 * M), now), '23 h ago')
  assert.equal(relativeTime(ago(24 * H), now), '1 d ago')
  assert.equal(relativeTime(ago(-5 * M), now), 'just now')
})

test('each account shows when its own usage was last read', () => {
  for (const text of ['Usage updated {}', 'Usage update failed {}']) {
    assert.ok(scripts[0].includes(text), `panel shows "${text}"`)
  }
  assert.match(scripts[0], /updatedView\(account, 'updated'\)/, 'on every account row')
  assert.match(scripts[0], /active \? updatedView\(active, 'sub'\)/, 'and on the In use card')
  assert.ok(!/lastUsageRead/.test(scripts[0]), 'no panel-wide line')
})

test('relative times tick without a redraw', () => {
  assert.match(scripts[0], /setInterval\(tickRelativeTimes,\s*30000\)/)
  const tick = scripts[0].match(/function tickRelativeTimes\(\)[\s\S]*?\n        }\n/)[0]
  assert.ok(!/render\(/.test(tick), 'the tick never calls render()')
})

test('the usage settings controls send one field each', () => {
  assert.match(scripts[0], /setUsage\(\{ autoRefresh: !auto \}\)/)
  assert.match(scripts[0], /setUsage\(\{ intervalScope: option\[0\] \}\)/)
  assert.match(scripts[0], /call\('accounts\.setUsageSettings', patch,/)
  assert.match(scripts[0], /disabled: busy \|\| !auto/, 'the 30-minute choice follows the switch')
  assert.match(scripts[0], /if \(canEdit && !none\) app\.appendChild\(prefsView\(\)\)/, 'controls only where edits are allowed')
})

test('the usage controls are accessible native-like widgets', () => {
  assert.match(scripts[0], /role: 'switch'/)
  assert.match(scripts[0], /role: 'radiogroup'/)
  assert.match(scripts[0], /role: 'radio'/)
  assert.match(html, /prefers-reduced-motion: reduce/)
})

test('a focused checkbox does not hold back a redraw', () => {
  assert.match(scripts[0], /focused\.type !== 'checkbox'/)
})

test('the Usage section collapses, starts collapsed and animates', () => {
  assert.match(scripts[0], /var prefsOpen = false/)
  assert.match(scripts[0], /'aria-expanded'/)
  assert.match(scripts[0], /setAttribute\('inert', ''\)/, 'collapsed controls cannot take focus')
  assert.match(html, /grid-template-rows: 0fr/)
  assert.match(html, /transition: grid-template-rows/)
})
