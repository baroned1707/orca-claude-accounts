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
