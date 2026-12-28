// Turns the store's status() into what the sidebar panel may see: labels, dates,
// expiry and usage. Never a token, an email or an organization id.
import { EXPIRY_WARNING_DAYS } from './store.mjs'

function expiryOf(daysLeft) {
  if (daysLeft < 0) return 'expired'
  return daysLeft <= EXPIRY_WARNING_DAYS ? 'soon' : 'ok'
}

// Every snapshot carries a number that only grows, so a panel can drop a reply or
// push that arrives after a newer one. It starts at the clock so that it also
// grows across worker restarts.
let lastSeq = 0

function nextSeq() {
  lastSeq = Math.max(lastSeq + 1, Date.now())
  return lastSeq
}

const DEFAULT_USAGE_SETTINGS = { autoRefresh: true, intervalScope: 'all' }

// The newest usage reading over all accounts, failed ones included. Only the time
// and whether it worked: an error text may hold details a remote panel must not see.
function lastUsageReadOf(accounts) {
  let newest = null
  for (const account of accounts) {
    const at = account.usage?.at
    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) continue
    if (!newest || Date.parse(at) > Date.parse(newest.at)) newest = { at, ok: Boolean(account.usage.ok) }
  }
  return newest
}

export function toPanelSnapshot(status, seq) {
  return {
    seq,
    generatedAt: new Date().toISOString(),
    drift: Boolean(status.drift),
    usageSettings: { ...DEFAULT_USAGE_SETTINGS, ...(status.usageSettings ?? {}) },
    lastUsageRead: lastUsageReadOf(status.accounts),
    accounts: status.accounts.map((account) => ({
      // The id is stable across removals; a slot number is not.
      id: account.id,
      slot: account.slot,
      label: account.label,
      active: Boolean(account.active),
      tokenUpdatedAt: account.tokenUpdatedAt,
      daysLeft: account.daysLeft,
      expiry: expiryOf(account.daysLeft),
      checkState: account.lastCheck?.state ?? null,
      // When usage was last tried for this account, even if that failed.
      usageReadAt: account.usage?.at ?? null,
      usage: account.usage?.ok
        ? {
            at: account.usage.at,
            fiveHour: account.usage.fiveHour ?? null,
            sevenDay: account.usage.sevenDay ?? null,
            status: account.usage.status ?? null
          }
        : null
    }))
  }
}

export async function readSnapshot(store) {
  // Numbered before the read starts: a read that starts later gets a higher number.
  const seq = nextSeq()
  return toPanelSnapshot(await store.status(), seq)
}
