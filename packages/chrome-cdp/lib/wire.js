/**
 * Host-half wiring: exclusive per-Session MCP mount + approval gate + status.
 * Since the 2026-11-20 revision (ADR-0004) the mount is self-contained
 * (lib/mount.js) - the desktop distribution does not carry the browser-use
 * subsystem - and the MCP server engine is selectable (lib/servers.js).
 * deps is injectable so tests never spawn real processes.
 *
 * Volatile wiring: the Loader parses .volatile() fields as stable reference
 * objects read via .get() - NOT plain values (docs/cordis-tutorial/
 * 05-config.md "Volatile fields"; @deepseek-ai/schemastery src/index.ts:521-526).
 * A volatile-only edit is committed INTO those same references without a
 * remount - the config object is never swapped (vendor/loader/src/config/
 * entry.ts:146-197 _commitVolatile, which calls cosmokit src/volatile.ts:84-85
 * updateVolatile on the running fiber's refs), and the emitted
 * 'loader/volatile-update' event is notification-only. So readVolatile()
 * re-reads each reference on every call and approvalPolicy/readOnlyTools
 * edits apply live with NO subscription. Structural fields (server/mode/
 * endpoint/channel/headless/browser/toolCallTimeoutMs) are bound at
 * activation and apply after plugin reload.
 */
import { buildSpawn, READ_ONLY_BY_SERVER, AUTO_APPROVE_BY_SERVER, DEFAULT_SERVER, DEFAULT_MODE, EXTENSION_TOKEN_ENV, EXECUTABLE_PATH_ENV, WSL_BRIDGE_MODE, TAB_GROUP_TITLE_ENV, KEEP_TABS_ENV, DEFAULT_TAB_GROUP_TITLE, serverVersion } from './servers.js'
import { registerApprovalGate } from './gate.js'
import { registerStatus } from './status.js'
import { mountPerSession } from './mount.js'
import { accessSync, constants } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * The bundled WSL bridge shim, spawned by the MCP server in place of a local
 * browser when mode is extension-wsl (lib/servers.js WSL_BRIDGE_MODE).
 */
const WSL_BRIDGE_SHIM = fileURLToPath(new URL('./wsl-bridge.sh', import.meta.url))

/**
 * Read a config field that is a plain value (unit tests, non-volatile fields)
 * or a Volatile reference (volatile fields on the host). Returns the current
 * snapshot - never retains it across operations (05-config.md:91).
 */
function readVolatile(value, fallback) {
  if (value === undefined || value === null) return fallback
  return typeof value.get === 'function' ? value.get() : value
}

export function wireChromeCdp(ctx, config, deps = {}) {
  // Structural settings are validated here so bad config fails the load
  // ("Bad config fails the load with a precise error", docs/cordis-tutorial/05-config.md).
  // Unwrap BEFORE buildSpawn: on the host these arrive as Volatile references.
  // server/mode fall back to the same defaults the schema declares (index.js),
  // so a config with those keys absent wires identically with or without the
  // schema in the path (plain-object callers, unit tests).
  const structural = {
    server: readVolatile(config.server, DEFAULT_SERVER),
    mode: readVolatile(config.mode, DEFAULT_MODE),
    endpoint: readVolatile(config.endpoint, undefined),
    channel: readVolatile(config.channel, undefined),
    headless: readVolatile(config.headless, false),
    browser: readVolatile(config.browser, undefined),
    env: readVolatile(config.env, undefined),
    toolCallTimeoutMs: readVolatile(config.toolCallTimeoutMs, undefined),
  }
  const spawn = buildSpawn(structural.server, {
    mode: structural.mode,
    endpoint: structural.endpoint,
    channel: structural.channel,
    headless: structural.headless,
    browser: structural.browser,
  })
  // An empty readOnlyTools list means "the server's documented defaults";
  // a non-empty list replaces them wholesale.
  const resolveList = () => {
    const list = readVolatile(config.readOnlyTools, undefined)
    return Array.isArray(list) && list.length > 0 ? list : [...READ_ONLY_BY_SERVER[structural.server]]
  }
  // Same contract for the routine-interaction list (ADR-0018).
  const resolveAutoApprove = () => {
    const list = readVolatile(config.autoApproveTools, undefined)
    return Array.isArray(list) && list.length > 0 ? list : [...AUTO_APPROVE_BY_SERVER[structural.server]]
  }
  // Volatile dict fields wrap their VALUES as references too - JSON shows
  // strings while schemastery sees objects (deep-wrapped env rejected the
  // mcp-client Config once already). Unwrap per entry.
  const configuredEnv = structural.env === undefined
    ? {}
    : Object.fromEntries(Object.entries(structural.env).map(([k, v]) => [k, typeof v?.get === 'function' ? v.get() : v]))
  // extension-wsl: upstream's executable-path hook carries the bundled
  // bridge shim, which opens the extension connect page in the Windows
  // host's Chrome. The user env still reaches the shim (CHROME_CDP_WIN_CHROME
  // and friends), but a second executable path would silently replace the
  // bridge with whatever it points at.
  const bridged = structural.mode === WSL_BRIDGE_MODE
  if (bridged && Object.hasOwn(configuredEnv, EXECUTABLE_PATH_ENV)) {
    throw new Error(`env.${EXECUTABLE_PATH_ENV} must not be set in ${WSL_BRIDGE_MODE} mode (the plugin supplies its bridge shim ${WSL_BRIDGE_SHIM})`)
  }
  if (bridged) {
    // Upstream spawn()s this path directly; a lost executable bit would
    // surface only as an opaque "extension did not connect within 30s".
    let runnable = true
    try { accessSync(WSL_BRIDGE_SHIM, constants.X_OK) } catch { runnable = false }
    if (!runnable) throw new Error(`WSL bridge shim is not executable: ${WSL_BRIDGE_SHIM} (run chmod +x on it)`)
  }
  const childEnv = bridged ? { ...configuredEnv, [EXECUTABLE_PATH_ENV]: WSL_BRIDGE_SHIM } : configuredEnv
  // Card fields for the bridge, re-read on every call (volatile references on the host).
  const bridgedTitle = () => {
    const title = readVolatile(config.tabGroupTitle, undefined)
    return typeof title === 'string' && title.trim() !== '' ? title.trim() : ''
  }
  const bridgedKeepTabs = () => readVolatile(config.keepTabs, false) === true
  // The extension token is a credential (Plugins-page secret control), never a
  // patch field. The child-env scrub drops any ambient PLAYWRIGHT_MCP_EXTENSION_TOKEN
  // (the name matches TOKEN), so an unset credential means the extension asks
  // in-browser — its own default — rather than a leaked parent env.
  const resolveEnv = async () => {
    const credentials = (() => { try { return ctx.get?.('credentials') } catch { return undefined } })()
    const hit = credentials === undefined ? undefined : await credentials.resolve?.(EXTENSION_TOKEN_ENV)
    const token = typeof hit?.value === 'string' ? hit.value : ''
    const child = token === '' ? {} : { [EXTENSION_TOKEN_ENV]: token }
    if (bridged) {
      // Resolved per mount like the token, so a title or a switch saved on
      // the Plugins card reaches the next Session without a plugin reload.
      // A set value overrides a same-named `env` entry (mount.js merges the
      // resolved env over the configured one); an unset one leaves it alone.
      const title = bridgedTitle()
      if (title !== '') child[TAB_GROUP_TITLE_ENV] = title
      if (bridgedKeepTabs()) child[KEEP_TABS_ENV] = '1'
    }
    return child
  }
  const mountOptions = {
    name: 'chrome-cdp',
    command: spawn.command,
    args: spawn.args,
    ...(Object.keys(childEnv).length === 0 ? {} : { env: childEnv }),
    resolveEnv,
    ...structural.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: structural.toolCallTimeoutMs },
  }
  const mount = deps.mountPerSession ?? mountPerSession
  mount(ctx, mountOptions, deps)
  const getSettings = () => ({
    policy: readVolatile(config.approvalPolicy, 'sensitive'),
    readOnlyTools: resolveList(),
    autoApproveTools: resolveAutoApprove(),
  })
  registerApprovalGate(ctx, getSettings)
  const getState = () => {
    const settings = getSettings()
    return {
      // Structural truth of what is actually mounted (bound at wiring time;
      // edits take effect after plugin reload).
      server: structural.server,
      mode: structural.mode,
      ...structural.endpoint === undefined ? {} : { endpoint: structural.endpoint },
      ...(structural.server === 'chrome-devtools' ? { channel: structural.channel ?? 'stable' } : {}),
      approvalPolicy: settings.policy,
      readOnlyToolCount: settings.readOnlyTools.length,
      autoApproveToolCount: settings.autoApproveTools.length,
      ...(bridged ? { tabGroupTitle: bridgedTitle() || DEFAULT_TAB_GROUP_TITLE, keepTabs: bridgedKeepTabs() } : {}),
      serverVersion: serverVersion(structural.server),
      serverEntry: spawn.args[0],
      exclusive: true,
    }
  }
  // The commands runtime owns register()'s effect on ITS OWN ctx
  // (packages/interaction/commands/src/index.ts:285-292), so an unwrapped
  // /cdc registration SURVIVES plugin unload and the re-load throws a
  // duplicate-name error that status.js would swallow - stale /cdc forever
  // (final review I1). Route the disposer through the plugin's own fiber so
  // unload unregisters it.
  ctx.effect(() => registerStatus(ctx, getState), 'chrome-cdp: status')
}
