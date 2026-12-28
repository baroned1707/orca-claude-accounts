// Shared account store used by both the Orca worker (main.mjs) and the CLI
// (bin/claude-accounts.mjs). Tokens live in the platform's secret store (see
// secrets.mjs) keyed by a stable account id; labels and dates live on disk. Switching writes the active
// token into the `env` block of ~/.claude/settings.json, which Claude Code
// applies to every new session.
import { randomBytes } from 'node:crypto'
import { cp, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { knownIdentities } from './identity.mjs'
import { HOME, PLATFORM, appConfigDir } from './platform.mjs'
import { createSecrets } from './secrets.mjs'
import { fetchUsage } from './usage.mjs'
import { withUsageHook, withoutUsageHook } from './usage-hook.mjs'
import { checkToken } from './validate.mjs'

export const TOKEN_ENV_KEY = 'CLAUDE_CODE_OAUTH_TOKEN'
// `claude setup-token` issues tokens valid for one year.
export const TOKEN_LIFETIME_DAYS = 365
export const EXPIRY_WARNING_DAYS = 14
export const LABEL_MAX_LENGTH = 80

const DAY_MS = 24 * 60 * 60 * 1000

// CLAUDE_ACCOUNTS_ROOT exists for tests only: overriding HOME instead would
// also hide the login Keychain from `security`.
const testRoot = () => process.env.CLAUDE_ACCOUNTS_ROOT || null
const home = () => testRoot() || HOME

const APP_NAME = 'orca-claude-accounts'

/** The plugin's own data folder (accounts.json, server state, file-based tokens). */
export function configDir() {
  if (testRoot()) return join(testRoot(), '.config', APP_NAME)
  return appConfigDir(APP_NAME)
}

// v0.11.0 put the folder under $XDG_CONFIG_HOME (or %APPDATA%) when set, which
// the Orca worker can't see. Bring such data back to the one shared location.
async function adoptMisplacedMetadata() {
  if (testRoot()) return
  const misplaced = [process.env.XDG_CONFIG_HOME, process.env.APPDATA]
    .filter(Boolean)
    .map((dir) => join(dir, APP_NAME))
    .filter((dir) => dir !== configDir())
  for (const dir of misplaced) {
    try {
      const text = await readFile(join(dir, 'accounts.json'), 'utf8')
      await mkdir(configDir(), { recursive: true })
      await writeFile(metadataPath(), text, { mode: 0o600, flag: 'wx' })
      // File-based tokens live next to it.
      await cp(join(dir, 'tokens'), join(configDir(), 'tokens'), { recursive: true, force: false }).catch(() => {})
      return true
    } catch {
      // nothing there, or already adopted
    }
  }
  return false
}
export const metadataPath = () => join(configDir(), 'accounts.json')
// Claude Code keeps settings in ~/.claude on every platform.
export const claudeSettingsPath = () => join(home(), '.claude', 'settings.json')
/** The file the Claude Code Stop hook touches after every turn (see usage-hook.mjs). */
export const usagePingPath = () => join(configDir(), 'usage-ping')

export const DEFAULT_USAGE_SETTINGS = Object.freeze({ autoRefresh: true, intervalScope: 'all' })
const INTERVAL_SCOPES = ['all', 'active']

/** Usage settings from accounts.json; anything missing or invalid falls back to the default. */
function normalizeUsageSettings(raw) {
  return {
    autoRefresh: typeof raw?.autoRefresh === 'boolean' ? raw.autoRefresh : DEFAULT_USAGE_SETTINGS.autoRefresh,
    intervalScope: INTERVAL_SCOPES.includes(raw?.intervalScope) ? raw.intervalScope : DEFAULT_USAGE_SETTINGS.intervalScope
  }
}

const secrets = () => createSecrets(configDir())

export function normalizeLabel(label) {
  const clean = String(label ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
  if (!clean) throw new Error('label cannot be empty')
  if (clean.length > LABEL_MAX_LENGTH) throw new Error(`label is longer than ${LABEL_MAX_LENGTH} characters`)
  return clean
}

export function normalizeToken(token) {
  // Pasted tokens often carry stray whitespace or line breaks from the terminal.
  const clean = String(token ?? '').replace(/\s+/g, '')
  if (!/^sk-ant-oat\d+-[A-Za-z0-9_-]+$/.test(clean)) {
    throw new Error('that does not look like a `claude setup-token` token (expected sk-ant-oat01-…)')
  }
  return clean
}

// ---------- metadata ----------

export async function loadMetadata() {
  let parsed
  try {
    parsed = JSON.parse(await readFile(metadataPath(), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    if (!(await adoptMisplacedMetadata())) return { active: null, accounts: [] }
    parsed = JSON.parse(await readFile(metadataPath(), 'utf8'))
  }
  const accounts = (Array.isArray(parsed.accounts) ? parsed.accounts : []).map((account) => ({
    // v0.1 entries had only `name`; it doubled as the Keychain key.
    id: account.id ?? account.name,
    label: account.label ?? account.name,
    addedAt: account.addedAt,
    tokenUpdatedAt: account.tokenUpdatedAt ?? account.addedAt,
    // { state: 'valid' | 'invalid' | 'unknown', message, at } from the last check.
    lastCheck: account.lastCheck ?? null,
    // Where the token is stored (secrets.mjs). v0.x entries predate the field and
    // were always in the macOS Keychain.
    secretBackend: account.secretBackend ?? (PLATFORM === 'darwin' ? 'macos-keychain' : undefined),
    // From the last successful check: which Claude account the token belongs to.
    orgId: account.orgId ?? null,
    email: account.email ?? null,
    // Last usage reading (see lib/usage.mjs); percentages and reset times only.
    usage: account.usage ?? null
  }))
  return {
    active: typeof parsed.active === 'string' ? parsed.active : null,
    accounts,
    // Kept as written so a save never drops it; read through normalizeUsageSettings.
    ...(parsed.usageSettings ? { usageSettings: parsed.usageSettings } : {})
  }
}

async function saveMetadata(meta) {
  await atomicWriteJson(metadataPath(), meta, 0o600)
}

export function daysLeft(account, now = Date.now()) {
  const expiresAt = Date.parse(account.tokenUpdatedAt) + TOKEN_LIFETIME_DAYS * DAY_MS
  return Math.floor((expiresAt - now) / DAY_MS)
}

/** Resolve an account by id, slot number ("2") or label (case-insensitive). */
export function findAccount(meta, ref) {
  const text = String(ref ?? '').trim()
  if (/^\d+$/.test(text)) {
    const account = meta.accounts[Number(text) - 1]
    if (!account) throw new Error(`no account in slot ${text} (${meta.accounts.length} configured)`)
    return account
  }
  const byId = meta.accounts.find((account) => account.id === text)
  if (byId) return byId
  const matches = meta.accounts.filter((account) => account.label.toLowerCase() === text.toLowerCase())
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) throw new Error(`several accounts are labeled "${text}"; use the slot number`)
  throw new Error(`unknown account "${text}"`)
}

// ---------- token storage ----------

async function tokenGet(account) {
  try {
    return await secrets().get(account.id, account.secretBackend)
  } catch {
    throw new Error(`no stored token for "${account.label}"; update its token`)
  }
}

// ---------- claude settings.json ----------

async function readClaudeSettings() {
  let text
  try {
    text = await readFile(claudeSettingsPath(), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    // Never rewrite a file we could not parse: that would drop the user's settings.
    throw new Error(`${claudeSettingsPath()} is not valid JSON; fix it before switching accounts`)
  }
}

/** Adds the usage Stop hook to settings.json. Writes only when it is missing or outdated. */
export async function installUsageHook() {
  const { settings, changed } = withUsageHook(await readClaudeSettings(), usagePingPath())
  if (changed) await atomicWriteJson(claudeSettingsPath(), settings, 0o600)
  return changed
}

/** Removes the usage Stop hook from settings.json; other hooks stay. */
export async function removeUsageHook() {
  const { settings, changed } = withoutUsageHook(await readClaudeSettings(), usagePingPath())
  if (changed) await atomicWriteJson(claudeSettingsPath(), settings, 0o600)
  return changed
}

async function writeClaudeToken(token) {
  const settings = await readClaudeSettings()
  const env = { ...(settings.env ?? {}) }
  if (token) env[TOKEN_ENV_KEY] = token
  else delete env[TOKEN_ENV_KEY]
  if (Object.keys(env).length) settings.env = env
  else delete settings.env
  await atomicWriteJson(claudeSettingsPath(), settings, 0o600)
}

/** Token currently written into settings.json, or null. */
export async function readActiveToken() {
  const settings = await readClaudeSettings()
  return settings.env?.[TOKEN_ENV_KEY] ?? null
}

// ---------- operations ----------

// Tests run with fake tokens; they set this to skip the network check.
const skipCheck = () => process.env.CLAUDE_ACCOUNTS_SKIP_CHECK === '1'

/**
 * Checks a token before it is stored: a rejected token is never saved. When the
 * check can't run (offline) the token is saved and the result says 'unknown'.
 */
async function vetToken(token, meta, exceptId = null) {
  const others = meta.accounts.filter((other) => other.id !== exceptId)
  const stored = await Promise.all(others.map((other) => tokenGet(other).catch(() => null)))
  const duplicate = others[stored.indexOf(token)]
  if (duplicate) throw new Error(`this token is already saved as "${duplicate.label}"`)
  if (skipCheck()) return { state: 'unknown', message: 'check skipped', at: new Date().toISOString() }
  const result = await checkToken(token)
  if (result.state === 'invalid') throw new Error(`token rejected by Anthropic: ${result.message}`)
  // Same organization is NOT proof of the same account: every member of a
  // Team/Enterprise plan shares one. Report it, don't refuse it.
  const sameOrg = result.orgId && meta.accounts.find((other) => other.id !== exceptId && other.orgId === result.orgId)
  return sameOrg ? { ...result, sameOrgAs: sameOrg.label } : result
}

/** Records who the token belongs to, from a check result. */
async function applyIdentity(account, check, identities) {
  if (!check?.orgId) return
  account.orgId = check.orgId
  account.email = (identities ?? (await knownIdentities())).get(check.orgId) ?? account.email ?? null
}

/** Human note for a check that shares its organization with another account. */
export function sameOrgNote(account) {
  const other = account.lastCheck?.sameOrgAs
  if (!other) return null
  return `same organization as "${other}" — expected on a Team/Enterprise plan; otherwise the token may have been created while signed in to "${other}"`
}

export async function addAccount(label, token) {
  label = normalizeLabel(label)
  token = normalizeToken(token)
  const meta = await loadMetadata()
  const lastCheck = await vetToken(token, meta)
  const id = `acct-${randomBytes(4).toString('hex')}`
  const secretBackend = await secrets().set(id, label, token)
  const now = new Date().toISOString()
  const account = { id, label, addedAt: now, tokenUpdatedAt: now, lastCheck, secretBackend }
  await applyIdentity(account, lastCheck)
  meta.accounts.push(account)
  await saveMetadata(meta)
  return account
}

export async function updateToken(ref, token) {
  token = normalizeToken(token)
  const meta = await loadMetadata()
  const account = findAccount(meta, ref)
  account.lastCheck = await vetToken(token, meta, account.id)
  await applyIdentity(account, account.lastCheck)
  // Store with today's preferred backend, not the recorded one, so a token that
  // fell back to a plain file moves into a keyring once one is available.
  const previous = account.secretBackend
  account.secretBackend = await secrets().set(account.id, account.label, token)
  if (previous && previous !== account.secretBackend) {
    // Don't leave the old token behind in the store it moved out of.
    await secrets().delete(account.id, previous).catch(() => {})
  }
  account.tokenUpdatedAt = new Date().toISOString()
  await saveMetadata(meta)
  // The active account's token must also reach the file Claude Code reads.
  if (meta.active === account.id) await writeClaudeToken(token)
  return account
}

export async function renameAccount(ref, label) {
  label = normalizeLabel(label)
  const meta = await loadMetadata()
  const account = findAccount(meta, ref)
  account.label = label
  await saveMetadata(meta)
  return account
}

export async function useAccount(ref) {
  const meta = await loadMetadata()
  const account = findAccount(meta, ref)
  await writeClaudeToken(await tokenGet(account))
  meta.active = account.id
  await saveMetadata(meta)
  return account
}

/** Re-checks stored tokens (one account, or all when `ref` is omitted). */
export async function checkAccounts(ref) {
  const meta = await loadMetadata()
  const targets = ref === undefined ? meta.accounts : [findAccount(meta, ref)]
  const identities = await knownIdentities()
  for (const account of targets) {
    const token = await tokenGet(account).catch(() => null)
    account.lastCheck = token
      ? await checkToken(token)
      : { state: 'invalid', message: 'no stored token', at: new Date().toISOString() }
    await applyIdentity(account, account.lastCheck, identities)
  }
  await saveMetadata(meta)
  return targets
}

export async function getUsageSettings() {
  return normalizeUsageSettings((await loadMetadata()).usageSettings)
}

/**
 * Changes the usage settings. Turning auto-refresh on or off installs or removes
 * the Stop hook first, so a settings.json that cannot be read leaves the setting
 * as it was.
 */
export async function setUsageSettings(patch = {}) {
  if (patch.autoRefresh !== undefined && typeof patch.autoRefresh !== 'boolean') {
    throw new Error('autoRefresh must be true or false')
  }
  if (patch.intervalScope !== undefined && !INTERVAL_SCOPES.includes(patch.intervalScope)) {
    throw new Error('intervalScope must be "all" or "active"')
  }
  const meta = await loadMetadata()
  const current = normalizeUsageSettings(meta.usageSettings)
  const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) }
  if (next.autoRefresh !== current.autoRefresh) {
    if (next.autoRefresh) await installUsageHook()
    else await removeUsageHook()
  }
  meta.usageSettings = next
  await saveMetadata(meta)
  return next
}

/** Reads usage for the active account only; [] when no account is in use. */
export async function refreshActiveUsage() {
  const meta = await loadMetadata()
  if (!meta.active || !meta.accounts.some((account) => account.id === meta.active)) return []
  return refreshUsage(meta.active)
}

/** Reads usage for one account, or all when `ref` is omitted (one tiny request each). */
export async function refreshUsage(ref) {
  const meta = await loadMetadata()
  const targets = ref === undefined ? meta.accounts : [findAccount(meta, ref)]
  await Promise.all(
    targets.map(async (account) => {
      const token = await tokenGet(account).catch(() => null)
      account.usage = token
        ? await fetchUsage(token)
        : { at: new Date().toISOString(), ok: false, error: 'no stored token' }
    })
  )
  await saveMetadata(meta)
  return targets
}

export async function useNext() {
  const meta = await loadMetadata()
  if (!meta.accounts.length) throw new Error('no accounts yet; add one first')
  const index = meta.accounts.findIndex((account) => account.id === meta.active)
  return useAccount(meta.accounts[(index + 1) % meta.accounts.length].id)
}

/** Remove the token from settings.json so Claude Code falls back to /login. */
export async function useNone() {
  await writeClaudeToken(null)
  const meta = await loadMetadata()
  meta.active = null
  await saveMetadata(meta)
}

export async function removeAccount(ref) {
  const account = findAccount(await loadMetadata(), ref)
  if ((await loadMetadata()).active === account.id) await useNone()
  await secrets().delete(account.id, account.secretBackend)
  const meta = await loadMetadata()
  meta.accounts = meta.accounts.filter((entry) => entry.id !== account.id)
  await saveMetadata(meta)
  return account
}

/**
 * Snapshot for display. `drift` is true when settings.json holds a token that
 * is not the active account's (edited by hand, or another tool changed it).
 */
export async function status() {
  const meta = await loadMetadata()
  const settingsToken = await readActiveToken()
  const activeAccount = meta.accounts.find((account) => account.id === meta.active) ?? null
  const expected = activeAccount ? await tokenGet(activeAccount).catch(() => null) : null
  return {
    active: activeAccount,
    drift: expected !== settingsToken,
    usageSettings: normalizeUsageSettings(meta.usageSettings),
    accounts: meta.accounts.map((account, index) => ({
      ...account,
      slot: index + 1,
      daysLeft: daysLeft(account),
      active: account.id === meta.active
    }))
  }
}

export function expiryNote(account) {
  const left = daysLeft(account)
  if (left < 0) return `token EXPIRED ${-left}d ago`
  if (left <= EXPIRY_WARNING_DAYS) return `token expires in ${left}d`
  return `${left}d left`
}

/** One-line text row for the CLI and notifications; ● marks the account in use. */
export function accountRow(account) {
  const marker = account.active ? '●' : '○'
  const usage = account.usage?.ok
    ? `   5h ${account.usage.fiveHour?.percent ?? '?'}% · 7d ${account.usage.sevenDay?.percent ?? '?'}%`
    : ''
  return `${marker}  ${account.slot}. ${account.label}   (${expiryNote(account)})${usage}${account.active ? '   ← in use' : ''}`
}

export function describeAccount(account) {
  const left = daysLeft(account)
  return left <= EXPIRY_WARNING_DAYS ? `${account.label} (${expiryNote(account)})` : account.label
}

// ---------- fs helpers ----------

async function atomicWriteJson(path, value, mode) {
  // Follow symlinks (dotfile managers) so the rename replaces the real file,
  // not the link.
  path = await realpath(path).catch(() => path)
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode })
  await rename(temp, path)
}
