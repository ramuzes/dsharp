import { test } from 'node:test'
import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { wireChromeCdp } from '../lib/wire.js'
import { TOOL_PREFIX } from '../lib/gate.js'
import { READ_ONLY_BY_SERVER } from '../lib/servers.js'

function makeCtx() {
  const calls = { events: {}, effects: [], commands: null }
  const ctx = {
    on(name, fn, opts) { (calls.events[name] ??= []).push({ fn, opts }); return () => {} },
    effect(fn, label) { calls.effects.push({ fn, label }); return () => {} },
    get(name) { return name === 'commands' ? { register: (def) => { calls.commands = def; return () => {} } } : undefined },
  }
  return { ctx, calls }
}

const baseConfig = {
  server: 'playwright', mode: 'url', endpoint: 'http://127.0.0.1:9223',
  channel: 'stable', headless: false, browser: 'chrome',
  approvalPolicy: 'sensitive', readOnlyTools: [], toolCallTimeoutMs: 45000,
}

test('wire mounts per-Session exclusively with the assembled args', () => {
  const { ctx, calls } = makeCtx()
  const mounts = []
  wireChromeCdp(ctx, baseConfig, { mountPerSession: (c, o) => { mounts.push(o) } })
  assert.equal(mounts.length, 1)
  assert.equal(mounts[0].name, 'chrome-cdp')
  assert.equal(mounts[0].command, process.execPath)
  assert.ok(mounts[0].args[0].endsWith('/@playwright/mcp/cli.js'), mounts[0].args[0])
  assert.deepEqual(mounts[0].args.slice(1), ['--cdp-endpoint', 'http://127.0.0.1:9223'])
  assert.equal(mounts[0].toolCallTimeoutMs, 45000)
})

test('wire registers the approval gate listener', () => {
  const { ctx, calls } = makeCtx()
  wireChromeCdp(ctx, baseConfig, { mountPerSession: () => {} })
  assert.equal(calls.events['tools/pre-execute']?.length, 1)
})

test('chrome-devtools server keeps its dialect and channel flag only in auto', () => {
  const { ctx, calls } = makeCtx()
  const mounts = []
  wireChromeCdp(ctx, { ...baseConfig, server: 'chrome-devtools', mode: 'auto', endpoint: undefined }, { mountPerSession: (c, o) => mounts.push(o) })
  assert.ok(mounts[0].args[0].endsWith('/build/src/bin/chrome-devtools-mcp.js'))
  assert.deepEqual(mounts[0].args.slice(1), ['--no-usage-statistics', '--channel', 'stable', '--auto-connect'])
})

test('invalid mode/server combos throw at wiring time', () => {
  const { ctx } = makeCtx()
  assert.throws(() => wireChromeCdp(ctx, { ...baseConfig, mode: 'auto' }, { mountPerSession: () => {} }), /mode must be one of/i)
  assert.throws(() => wireChromeCdp(ctx, { ...baseConfig, server: 'chrome-devtools', mode: 'extension' }, { mountPerSession: () => {} }), /mode must be one of/i)
  assert.throws(() => wireChromeCdp(ctx, { ...baseConfig, endpoint: undefined }, { mountPerSession: () => {} }), /endpoint is required/i)
})

test('an unconfigured mode mounts with the default (extension) instead of failing the load', () => {
  const { ctx } = makeCtx()
  const mounts = []
  // A freshly installed profile has no config row for this plugin: mode and
  // endpoint arrive absent (the schema fills mode with DEFAULT_MODE, index.js).
  // Regression for the desktop first-run failure "mode must be one of launch /
  // url / ws / extension for server playwright (got: undefined)".
  wireChromeCdp(ctx, { ...baseConfig, mode: undefined, endpoint: undefined }, { mountPerSession: (c, o) => { mounts.push(o) } })
  assert.equal(mounts.length, 1)
  assert.deepEqual(mounts[0].args.slice(1), ['--extension'])
  // A defaulted mode still may not carry an endpoint.
  assert.throws(() => wireChromeCdp(ctx, { ...baseConfig, mode: undefined }, { mountPerSession: () => {} }), /endpoint must not be set in extension mode/i)
})

test('gate reads policy and per-server list live from the config', async () => {
  const { ctx, calls } = makeCtx()
  const cfg = { ...baseConfig }
  wireChromeCdp(ctx, cfg, { mountPerSession: () => {} })
  const gate = calls.events['tools/pre-execute'][0].fn
  const next = async () => ({ kind: 'allow' })
  // playwright defaults: browser_snapshot is read-only and browser_click is
  // routine interaction (ADR-0018), so both pass; navigation is the consent
  // point and asks.
  assert.deepEqual(await gate({ name: TOOL_PREFIX + 'browser_snapshot' }, next), { kind: 'allow' })
  assert.deepEqual(await gate({ name: TOOL_PREFIX + 'browser_click' }, next), { kind: 'allow' })
  assert.equal((await gate({ name: TOOL_PREFIX + 'browser_navigate' }, next)).kind, 'ask')
  cfg.readOnlyTools = ['browser_navigate'] // wholesale replace, live
  assert.deepEqual(await gate({ name: TOOL_PREFIX + 'browser_navigate' }, next), { kind: 'allow' })
  cfg.approvalPolicy = 'none'
  assert.deepEqual(await gate({ name: TOOL_PREFIX + 'navigate_page' }, next), { kind: 'allow' })
})

test('resolveEnv reads the extension token from credentials and omits it when unset', async () => {
  const { ctx } = makeCtx()
  const seen = []
  ctx.get = (name) => {
    if (name === 'credentials') return { resolve: async (ref) => { seen.push(ref); return { value: 'ext-token' } } }
    return undefined
  }
  const mounts = []
  wireChromeCdp(ctx, { ...baseConfig, mode: 'extension', endpoint: undefined }, { mountPerSession: (c, o) => mounts.push(o) })
  assert.equal(mounts[0].env, undefined, 'the token is not copied into the wiring-time env snapshot')
  assert.deepEqual(await mounts[0].resolveEnv(), { PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'ext-token' })
  assert.deepEqual(seen, ['PLAYWRIGHT_MCP_EXTENSION_TOKEN'])

  ctx.get = () => undefined
  const bare = []
  wireChromeCdp(ctx, { ...baseConfig, mode: 'extension', endpoint: undefined }, { mountPerSession: (c, o) => bare.push(o) })
  assert.deepEqual(await bare[0].resolveEnv(), {}, 'no credentials service means the extension asks in-browser')
})

test('env dict values arrive deep-unwrapped at the mount', () => {
  const { ctx, calls } = makeCtx()
  const mounts = []
  const wrapped = { get: () => '/w/pw-cache' }
  wireChromeCdp(ctx, { ...baseConfig, env: { PLAYWRIGHT_BROWSERS_PATH: wrapped } }, { mountPerSession: (c, o) => mounts.push(o) })
  assert.deepEqual(mounts[0].env, { PLAYWRIGHT_BROWSERS_PATH: '/w/pw-cache' })
})

test('extension-wsl injects the bundled bridge shim as the upstream executable-path hook', () => {
  const { ctx } = makeCtx()
  const mounts = []
  wireChromeCdp(ctx, { ...baseConfig, mode: 'extension-wsl', endpoint: undefined }, { mountPerSession: (c, o) => mounts.push(o) })
  assert.deepEqual(mounts[0].args.slice(1), ['--extension'], 'upstream still runs its own relay in extension mode')
  const shim = mounts[0].env?.PLAYWRIGHT_MCP_EXECUTABLE_PATH
  assert.ok(typeof shim === 'string' && shim.endsWith('/lib/wsl-bridge.sh'), String(shim))
  // Upstream spawn()s that path directly with the connect page as its only
  // argument, so a lost executable bit is a dead bridge: fail the load here,
  // not 30s later inside an opaque "extension did not connect".
  assert.notEqual(statSync(shim).mode & 0o111, 0, 'the shim ships executable')
})

test('extension-wsl layers the hook on top of the configured env and refuses a user override of it', () => {
  const { ctx } = makeCtx()
  const mounts = []
  const bridged = { ...baseConfig, mode: 'extension-wsl', endpoint: undefined }
  wireChromeCdp(ctx, { ...bridged, env: { CHROME_CDP_WIN_CHROME: '/mnt/c/Tools/chrome.exe' } }, { mountPerSession: (c, o) => mounts.push(o) })
  assert.deepEqual(Object.keys(mounts[0].env).sort(), ['CHROME_CDP_WIN_CHROME', 'PLAYWRIGHT_MCP_EXECUTABLE_PATH'])
  // A second executable path would silently replace the bridge with
  // whatever it points at, so the combination is a precise load error.
  assert.throws(
    () => wireChromeCdp(ctx, { ...bridged, env: { PLAYWRIGHT_MCP_EXECUTABLE_PATH: '/bin/false' } }, { mountPerSession: () => {} }),
    /env\.PLAYWRIGHT_MCP_EXECUTABLE_PATH must not be set in extension-wsl mode/,
  )
})

test('modes other than extension-wsl inject no executable path', () => {
  const { ctx } = makeCtx()
  for (const config of [
    { ...baseConfig, mode: 'extension', endpoint: undefined },
    { ...baseConfig, mode: 'extension', endpoint: undefined, env: { PLAYWRIGHT_BROWSERS_PATH: '/w/pw' } },
  ]) {
    const mounts = []
    wireChromeCdp(ctx, config, { mountPerSession: (c, o) => mounts.push(o) })
    assert.equal(mounts[0].env?.PLAYWRIGHT_MCP_EXECUTABLE_PATH, undefined, JSON.stringify(config))
  }
})

test('status effect is registered through the plugin fiber (I1 regression)', () => {
  const { ctx, calls } = makeCtx()
  wireChromeCdp(ctx, baseConfig, { mountPerSession: () => {} })
  assert.ok(calls.effects.some((e) => String(e.label || '').includes('status')), 'status registered via ctx.effect')
})

test('empty readOnlyTools uses the server defaults; explicit replaces wholesale', () => {
  const { ctx, calls } = makeCtx()
  const cfg = { ...baseConfig, readOnlyTools: ['browser_click'] }
  let captured = null
  // capture via the gate: snapshot the resolved list through a probe call
  wireChromeCdp(ctx, cfg, { mountPerSession: () => {} })
  const gate = calls.events['tools/pre-execute'][0].fn
  const next = async () => ({ kind: 'allow' })
  return gate({ name: TOOL_PREFIX + 'browser_snapshot' }, next).then((r) => {
    assert.equal(r.kind, 'ask', 'snapshot not in the replaced list -> asks')
  })
})

test('sensitive gate: routine interaction passes by default, navigation still asks (playwright)', async () => {
  const { ctx, calls } = makeCtx()
  wireChromeCdp(ctx, { ...baseConfig, mode: 'extension', endpoint: undefined }, { mountPerSession: () => {} })
  const gate = calls.events['tools/pre-execute'][0].fn
  let delegated = 0
  const counting = async () => { delegated++; return { kind: 'allow' } }
  // Read-only and auto-approved tools reach the tool itself.
  for (const tool of ['browser_snapshot', 'browser_console_messages', 'browser_find', 'browser_click', 'browser_hover', 'browser_type', 'browser_press_key', 'browser_tabs']) {
    assert.deepEqual(await gate({ name: TOOL_PREFIX + tool }, counting), { kind: 'allow' }, tool)
  }
  assert.equal(delegated, 8)
  // The consent point and the powerful tools keep asking.
  for (const tool of ['browser_navigate', 'browser_navigate_back', 'browser_evaluate', 'browser_run_code_unsafe', 'browser_file_upload', 'browser_handle_dialog']) {
    assert.equal((await gate({ name: TOOL_PREFIX + tool }, counting)).kind, 'ask', tool)
  }
})

test('autoApproveTools: empty uses the engine default, a non-empty list replaces it wholesale', async () => {
  const next = async () => ({ kind: 'allow' })
  const empty = makeCtx()
  wireChromeCdp(empty.ctx, { ...baseConfig, mode: 'extension', endpoint: undefined, autoApproveTools: [] }, { mountPerSession: () => {} })
  assert.equal((await empty.calls.events['tools/pre-execute'][0].fn({ name: TOOL_PREFIX + 'browser_click' }, next)).kind, 'allow')

  const custom = makeCtx()
  wireChromeCdp(custom.ctx, { ...baseConfig, mode: 'extension', endpoint: undefined, autoApproveTools: ['browser_navigate'] }, { mountPerSession: () => {} })
  const gate = custom.calls.events['tools/pre-execute'][0].fn
  assert.equal((await gate({ name: TOOL_PREFIX + 'browser_navigate' }, next)).kind, 'allow', 'the explicit list applies')
  assert.equal((await gate({ name: TOOL_PREFIX + 'browser_click' }, next)).kind, 'ask', 'and replaces the default instead of adding to it')
})

test('each engine gets its own auto-approve list, and the policy all overrides it', async () => {
  const next = async () => ({ kind: 'allow' })
  const devtools = makeCtx()
  wireChromeCdp(devtools.ctx, { ...baseConfig, server: 'chrome-devtools', mode: 'auto', endpoint: undefined }, { mountPerSession: () => {} })
  const gate = devtools.calls.events['tools/pre-execute'][0].fn
  assert.equal((await gate({ name: TOOL_PREFIX + 'click' }, next)).kind, 'allow')
  assert.equal((await gate({ name: TOOL_PREFIX + 'navigate_page' }, next)).kind, 'ask')
  const strict = makeCtx()
  wireChromeCdp(strict.ctx, { ...baseConfig, mode: 'extension', endpoint: undefined, approvalPolicy: 'all' }, { mountPerSession: () => {} })
  assert.equal((await strict.calls.events['tools/pre-execute'][0].fn({ name: TOOL_PREFIX + 'browser_click' }, next)).kind, 'ask')
})

const bridged = () => ({ ...baseConfig, mode: 'extension-wsl', endpoint: undefined })

test('extension-wsl: the tab-group title and the keep-tabs switch reach the bridge per mount, read live', async () => {
  const { ctx } = makeCtx()
  const mounts = []
  const cfg = bridged()
  wireChromeCdp(ctx, cfg, { mountPerSession: (c, o) => mounts.push(o) })
  assert.deepEqual(await mounts[0].resolveEnv(), {}, 'defaults inject nothing: the shim defaults apply (title DSH, close on disconnect)')
  assert.equal(mounts[0].env?.CHROME_CDP_WIN_TAB_GROUP_TITLE, undefined, 'nothing is baked into the wiring-time env either')
  cfg.tabGroupTitle = '  我的工作组  '
  cfg.keepTabs = true
  assert.deepEqual(await mounts[0].resolveEnv(), {
    CHROME_CDP_WIN_TAB_GROUP_TITLE: '我的工作组', CHROME_CDP_WIN_KEEP_TABS: '1',
  }, 'read per mount, so a card edit reaches the next Session without a plugin reload')
  cfg.keepTabs = false
  assert.deepEqual(await mounts[0].resolveEnv(), { CHROME_CDP_WIN_TAB_GROUP_TITLE: '我的工作组' }, 'switch off adds nothing')
  // Volatile fields arrive as references on the host (wire.js readVolatile).
  cfg.tabGroupTitle = { get: () => 'wrapped' }
  cfg.keepTabs = { get: () => true }
  assert.deepEqual(await mounts[0].resolveEnv(), { CHROME_CDP_WIN_TAB_GROUP_TITLE: 'wrapped', CHROME_CDP_WIN_KEEP_TABS: '1' })
  cfg.tabGroupTitle = '   '
  cfg.keepTabs = { get: () => false }
  assert.deepEqual(await mounts[0].resolveEnv(), {}, 'a blank title falls back to the shim default')
})

test('tab-group settings never reach a mode without the bridge', async () => {
  const { ctx } = makeCtx()
  const mounts = []
  wireChromeCdp(ctx, { ...baseConfig, mode: 'extension', endpoint: undefined, tabGroupTitle: 'X', keepTabs: true }, { mountPerSession: (c, o) => mounts.push(o) })
  assert.deepEqual(await mounts[0].resolveEnv(), {})
})
