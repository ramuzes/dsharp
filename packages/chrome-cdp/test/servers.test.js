import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { buildServerArgs, resolveEntry, buildSpawn, serverVersion, SERVERS, DEFAULT_SERVER, READ_ONLY_BY_SERVER, AUTO_APPROVE_BY_SERVER, MODES_BY_SERVER, WSL_BRIDGE_MODE } from '../lib/servers.js'

/** The tools @playwright/mcp 0.0.86 exposes with no --caps (its default capability set). */
const PLAYWRIGHT_DEFAULT_TOOLS = [
  'browser_click', 'browser_close', 'browser_console_messages', 'browser_drag', 'browser_drop',
  'browser_emulate_media', 'browser_evaluate', 'browser_file_upload', 'browser_fill_form', 'browser_find',
  'browser_handle_dialog', 'browser_hover', 'browser_navigate', 'browser_navigate_back', 'browser_network_request',
  'browser_network_requests', 'browser_press_key', 'browser_resize', 'browser_run_code_unsafe', 'browser_select_option',
  'browser_snapshot', 'browser_tabs', 'browser_take_screenshot', 'browser_type', 'browser_wait_for',
]

/** Tool names of an installed engine, read from its shipped sources (never from this plugin's own lists). */
function realToolNames(server) {
  if (server === 'playwright') {
    // cli.js sits in <store>/node_modules/@playwright/mcp/, beside
    // <store>/node_modules/playwright-core (pnpm's virtual-store layout).
    const bundle = join(dirname(realpathSync(resolveEntry(server))), '..', '..', 'playwright-core', 'lib', 'coreBundle.js')
    const source = readFileSync(bundle, 'utf8')
    return new Set([...source.matchAll(/schema: \{\s*name: "([a-z_]+)",\s*title:/g)].map((m) => m[1]))
  }
  const toolsDir = join(dirname(realpathSync(resolveEntry(server))), '..', 'tools')
  return new Set(readdirSync(toolsDir).filter((f) => f.endsWith('.js'))
    .flatMap((f) => [...readFileSync(join(toolsDir, f), 'utf8').matchAll(/^\s*name: '([a-z_]+)'/gm)].map((m) => m[1])))
}

test('playwright url/ws map onto --cdp-endpoint', () => {
  assert.deepEqual(buildServerArgs('playwright', { mode: 'url', endpoint: 'http://127.0.0.1:9223' }),
    ['--cdp-endpoint', 'http://127.0.0.1:9223'])
  assert.deepEqual(buildServerArgs('playwright', { mode: 'ws', endpoint: 'ws://127.0.0.1:9223/devtools/browser/x' }),
    ['--cdp-endpoint', 'ws://127.0.0.1:9223/devtools/browser/x'])
})

test('playwright launch: headed chrome default, headless flag opt-in', () => {
  assert.deepEqual(buildServerArgs('playwright', { mode: 'launch' }), ['--browser', 'chrome'])
  assert.deepEqual(buildServerArgs('playwright', { mode: 'launch', headless: true, browser: 'chromium' }),
    ['--headless', '--browser', 'chromium'])
  assert.throws(() => buildServerArgs('playwright', { mode: 'launch', browser: 'Bad Browser' }), /browser/i)
})

test('playwright extension mode', () => {
  assert.deepEqual(buildServerArgs('playwright', { mode: 'extension' }), ['--extension'])
  assert.throws(() => buildServerArgs('playwright', { mode: 'extension', endpoint: 'http://x' }), /endpoint must not be set/i)
})

test('playwright extension-wsl keeps the upstream --extension flag; only playwright knows the mode', () => {
  // The bridge changes WHO opens the connect page (the executable-path
  // hook, lib/wire.js), never the upstream flag: the MCP server still runs
  // its own relay and speaks the stock extension protocol.
  assert.deepEqual(buildServerArgs('playwright', { mode: 'extension-wsl' }), ['--extension'])
  assert.equal(WSL_BRIDGE_MODE, 'extension-wsl')
  assert.throws(() => buildServerArgs('playwright', { mode: 'extension-wsl', endpoint: 'http://x' }), /endpoint must not be set in extension-wsl mode/)
  assert.throws(() => buildServerArgs('chrome-devtools', { mode: 'extension-wsl' }), /mode must be one of auto \/ url \/ ws for server chrome-devtools/)
  assert.ok(!MODES_BY_SERVER['chrome-devtools'].includes('extension-wsl'))
})

test('chrome-devtools modes keep their dialect', () => {
  assert.deepEqual(buildServerArgs('chrome-devtools', { mode: 'auto', channel: 'stable' }),
    ['--no-usage-statistics', '--channel', 'stable', '--auto-connect'])
  assert.deepEqual(buildServerArgs('chrome-devtools', { mode: 'url', endpoint: 'http://127.0.0.1:9223' }),
    ['--no-usage-statistics', '--browser-url', 'http://127.0.0.1:9223'])
  assert.deepEqual(buildServerArgs('chrome-devtools', { mode: 'ws', endpoint: 'ws://x/devtools/browser/y' }),
    ['--no-usage-statistics', '--ws-endpoint', 'ws://x/devtools/browser/y'])
})

test('mode/server legality is enforced with field-naming errors', () => {
  assert.throws(() => buildServerArgs('playwright', { mode: 'auto' }), /mode must be one of/i)
  assert.throws(() => buildServerArgs('chrome-devtools', { mode: 'extension' }), /mode must be one of/i)
  assert.throws(() => buildServerArgs('nope', { mode: 'url' }), /server must be one of/i)
  assert.throws(() => buildServerArgs('playwright', { mode: 'url' }), /endpoint is required/i)
  assert.throws(() => buildServerArgs('playwright', { mode: 'url', endpoint: 'http://a b' }), /whitespace/)
  assert.throws(() => buildServerArgs('chrome-devtools', { mode: 'url', endpoint: 'ws://x' }), /endpoint must be an http/i)
})

test('entries: playwright cli.js, chrome-devtools MCP server bin (never the CLI twin)', () => {
  assert.ok(resolveEntry('playwright').endsWith('/@playwright/mcp/cli.js'))
  const cdm = resolveEntry('chrome-devtools')
  assert.ok(cdm.endsWith('/build/src/bin/chrome-devtools-mcp.js'), cdm)
  assert.ok(!cdm.endsWith('/bin/chrome-devtools.js'))
})

test('server versions resolve beside entries', () => {
  assert.match(serverVersion('playwright'), /^0[.]0[.]\d+$/)
  assert.match(serverVersion('chrome-devtools'), /^\d+[.]\d+[.]\d+$/)
})

test('buildSpawn prepends node + entry', () => {
  const s = buildSpawn('playwright', { mode: 'launch' })
  assert.equal(s.command, process.execPath)
  assert.equal(s.args[0], resolveEntry('playwright'))
  assert.deepEqual(s.args.slice(1), buildServerArgs('playwright', { mode: 'launch' }))
  assert.deepEqual([...SERVERS], ['playwright', 'chrome-devtools'])
  assert.equal(DEFAULT_SERVER, 'playwright')
  assert.deepEqual([...MODES_BY_SERVER.playwright], ['launch', 'url', 'ws', 'extension', 'extension-wsl'])
  assert.ok(READ_ONLY_BY_SERVER.playwright.includes('browser_snapshot'))
  assert.ok(READ_ONLY_BY_SERVER['chrome-devtools'].includes('list_pages'))
})

test('default read-only lists name observation tools only, by their real names', () => {
  // browser_console was never a tool: the real name is browser_console_messages,
  // so console reads used to ask for approval. list_console_messages does not
  // exist in chrome-devtools-mcp 1.9.0 either (it has get_console_message).
  assert.deepEqual([...READ_ONLY_BY_SERVER.playwright], [
    'browser_snapshot', 'browser_console_messages', 'browser_network_requests', 'browser_find',
    'browser_take_screenshot', 'browser_wait_for',
  ])
  assert.ok(!READ_ONLY_BY_SERVER['chrome-devtools'].includes('list_console_messages'))
  assert.ok(READ_ONLY_BY_SERVER['chrome-devtools'].includes('get_console_message'))
})

test('default auto-approve lists: routine interaction passes, navigation and code stay gated', () => {
  assert.deepEqual([...AUTO_APPROVE_BY_SERVER.playwright], [
    'browser_click', 'browser_hover', 'browser_type', 'browser_press_key',
    'browser_fill_form', 'browser_select_option', 'browser_drag', 'browser_tabs',
  ])
  assert.deepEqual([...AUTO_APPROVE_BY_SERVER['chrome-devtools']], [
    'click', 'click_at', 'hover', 'type_text', 'press_key', 'fill', 'fill_form', 'drag',
    'new_page', 'select_page', 'close_page',
  ])
  // The consent point: an approved navigation is what tells the plugin the
  // user wants this browser driven. Arbitrary code, local-file upload and
  // dialog confirmation are not "basic operations" and keep asking.
  for (const gated of [
    'browser_navigate', 'browser_navigate_back', 'browser_evaluate', 'browser_run_code_unsafe',
    'browser_file_upload', 'browser_drop', 'browser_handle_dialog',
  ]) {
    assert.ok(!AUTO_APPROVE_BY_SERVER.playwright.includes(gated), gated)
  }
  assert.ok(!AUTO_APPROVE_BY_SERVER['chrome-devtools'].includes('navigate_page'))
  assert.ok(!AUTO_APPROVE_BY_SERVER['chrome-devtools'].includes('evaluate_script'))
  assert.ok(!AUTO_APPROVE_BY_SERVER['chrome-devtools'].includes('upload_file'))
  // Read-only and auto-approve answer different questions; no name belongs to both.
  for (const server of SERVERS) {
    for (const name of AUTO_APPROVE_BY_SERVER[server]) assert.ok(!READ_ONLY_BY_SERVER[server].includes(name), `${server}: ${name}`)
  }
  for (const name of [...READ_ONLY_BY_SERVER.playwright, ...AUTO_APPROVE_BY_SERVER.playwright]) {
    assert.ok(PLAYWRIGHT_DEFAULT_TOOLS.includes(name), `playwright default set lacks ${name}`)
  }
})

test('every default list name is a real tool of the pinned engine', (t) => {
  for (const server of SERVERS) {
    let real
    try {
      real = realToolNames(server)
    } catch (error) {
      t.skip(`${server} sources not resolvable here: ${error.message}`)
      continue
    }
    for (const list of [READ_ONLY_BY_SERVER[server], AUTO_APPROVE_BY_SERVER[server]]) {
      for (const name of list) assert.ok(real.has(name), `${server}: "${name}" is not a tool of the installed engine`)
    }
  }
})
