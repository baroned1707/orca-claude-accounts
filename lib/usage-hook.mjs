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
