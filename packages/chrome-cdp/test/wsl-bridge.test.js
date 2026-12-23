import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The WSL bridge shim under a fake "Windows side". The shim is spawned the
 * way @playwright/mcp's CDPRelayServer._openConnectPageInBrowser spawns its
 * browser (playwright-core/lib/coreBundle.js): the connect page href as the
 * LAST argument, optionally after --user-data-dir / --profile-directory /
 * --open-in-background. fakes are strict about that argv shape.
 *
 * powershell.exe is the only Windows-side probe the shim makes (it answers
 * whether the relay port is reachable from Windows), and chrome is whatever
 * executable the shim hands the href to.
 */
const SHIM = fileURLToPath(new URL('../lib/wsl-bridge.sh', import.meta.url))
const EXTENSION_ID = 'mmlmfjhmonkocbjadbfplnigmagldckm'
// URLSearchParams encoding, exactly as upstream builds it: ':' -> %3A, '/' -> %2F.
const hrefFor = (port) =>
  `chrome-extension://${EXTENSION_ID}/connect.html?mcpRelayUrl=ws%3A%2F%2F127.0.0.1%3A${port}%2Fextension%2F11111111-2222-4333-8444-555555555555`
  + `&client=%7B%22name%22%3A%22probe%22%7D&protocolVersion=2&token=tok`

/** A fake Windows side: powershell.exe answers 'no' until call okAt; chrome records its argv. */
function fakeWindows({ okAt = 1, withPowershell = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wsl-bridge-'))
  const chromeLog = join(dir, 'chrome.log')
  const count = join(dir, 'count')
  writeFileSync(join(dir, 'chrome'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${chromeLog}'\n`, { mode: 0o755 })
  if (withPowershell) {
    writeFileSync(join(dir, 'powershell.exe'),
      `#!/bin/sh\nn=$(( $(cat '${count}' 2>/dev/null || echo 0) + 1 ))\necho $n > '${count}'\n[ "$n" -ge ${okAt} ] && echo ok || echo no\n`, { mode: 0o755 })
  }
  return {
    dir,
    chrome: join(dir, 'chrome'),
    calls: () => (existsSync(count) ? Number(readFileSync(count, 'utf8')) : 0),
    launched: () => (existsSync(chromeLog) ? readFileSync(chromeLog, 'utf8') : null),
  }
}

/** Run the shim with the fake Windows side on PATH and nothing else assumed. */
function runShim(fake, args, env = {}) {
  return spawnSync(SHIM, args, {
    encoding: 'utf8',
    env: {
      PATH: `${fake.dir}:${process.env.PATH}`,
      CHROME_CDP_WIN_CHROME: fake.chrome,
      CHROME_CDP_WIN_READY_TIMEOUT_S: '2',
      ...env,
    },
  })
}

test('the shim waits until the relay port is reachable from Windows, then hands only the href to Chrome', () => {
  // WSL's localhost forwarding takes ~1s to publish a freshly bound port on
  // the Windows side, and the extension tries its WebSocket exactly once.
  const fake = fakeWindows({ okAt: 3 })
  const result = runShim(fake, ['--user-data-dir=/home/me/pw-profile', '--profile-directory=Profile 1', hrefFor(45729)])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(fake.calls() >= 3, `probed until reachable (calls=${fake.calls()})`)
  const launched = fake.launched().split('\n')
  assert.equal(launched[0], '--profile-directory=Profile 1',
    '--profile-directory passes through and a Linux --user-data-dir does not')
  assert.ok(launched[1].startsWith(hrefFor(45729)), 'the connect page is the last argument, upstream params intact')
  assert.equal(launched.length, 3, 'exactly one profile arg and one href')
})

test('the shim refuses anything that is not the extension connect page', () => {
  const fake = fakeWindows()
  for (const href of [
    'https://example.com/',
    `chrome-extension://otherid0000000000000000000000000000/connect.html?mcpRelayUrl=ws%3A%2F%2F127.0.0.1%3A1%2Fx`,
    `chrome-extension://${EXTENSION_ID}/manage.html`,
  ]) {
    const result = runShim(fake, [href])
    assert.equal(result.status, 2, `status for ${href}: ${result.stderr}`)
    assert.match(result.stderr, /refusing to open/)
  }
  assert.equal(fake.launched(), null, 'nothing was handed to Chrome')
  assert.equal(fake.calls(), 0, 'nothing was probed either')
})

test('a relay port that never becomes reachable from Windows is reported, not silently timed out upstream', () => {
  const fake = fakeWindows({ okAt: 1e9 })
  const started = Date.now()
  const result = runShim(fake, [hrefFor(46115)])
  assert.equal(result.status, 4, result.stderr)
  assert.match(result.stderr, /127\.0\.0\.1:46115 .*not reachable from the Windows side/)
  assert.equal(fake.launched(), null)
  assert.ok(Date.now() - started < 10_000, 'gives up within the readiness budget')
})

test('without Windows interop the shim says so instead of pretending', () => {
  const fake = fakeWindows({ withPowershell: false })
  // No powershell.exe on PATH and the explicit override points nowhere.
  const result = runShim(fake, [hrefFor(1)], { CHROME_CDP_WIN_POWERSHELL: join(fake.dir, 'missing.exe') })
  assert.equal(result.status, 3, result.stderr)
  assert.match(result.stderr, /WSL with Windows interop/)
  assert.equal(fake.launched(), null)
})

test('a missing chrome.exe is a distinct error', () => {
  const fake = fakeWindows()
  const result = runShim(fake, [hrefFor(1)], { CHROME_CDP_WIN_CHROME: join(fake.dir, 'no-chrome.exe') })
  assert.equal(result.status, 5, result.stderr)
  assert.match(result.stderr, /chrome\.exe not found.*CHROME_CDP_WIN_CHROME/)
})

test('a connect page without a loopback relay port is refused', () => {
  const fake = fakeWindows()
  const result = runShim(fake, [`chrome-extension://${EXTENSION_ID}/connect.html?client=%7B%7D`])
  assert.equal(result.status, 2, result.stderr)
  assert.equal(fake.calls(), 0)
  assert.equal(fake.launched(), null)
})

/**
 * The pinned @playwright/mcp 0.0.86 sets neither closeTabsOnDisconnect nor
 * resumeSession/tabGroupTitle. Without them the extension (0.7.0) keeps the
 * Session's blank tab after the disconnect and leaves its group as a grey
 * orphan that the next connection does not recognise, so identically named
 * groups pile up. The shim supplies the three parameters.
 */
const launchedHref = (fake) => {
  const lines = (fake.launched() ?? '').split('\n')
  return lines[lines.length - 2] ?? '' // the href is the last argument, before the trailing newline
}
const paramCount = (href, name) => href.split(`&${name}=`).length - 1

test('the shim asks the extension to close the Session tabs on disconnect and to reuse a same-named group', () => {
  const fake = fakeWindows()
  const result = runShim(fake, [hrefFor(45729)])
  assert.equal(result.status, 0, result.stderr)
  const href = launchedHref(fake)
  assert.ok(href.startsWith(hrefFor(45729)), 'upstream URL comes first, untouched')
  assert.equal(paramCount(href, 'tabGroupTitle'), 1)
  assert.ok(href.includes('&tabGroupTitle=DSH'), 'a stable group title so a leftover group can be recognised')
  assert.ok(href.includes('&resumeSession=true'), 'adopt the existing grey group of that title instead of creating another')
  assert.ok(href.includes('&closeTabsOnDisconnect=true'), 'close the Session tabs (the blank page included) when the relay goes away')
  assert.equal(paramCount(href, 'resumeSession'), 1)
  assert.equal(paramCount(href, 'closeTabsOnDisconnect'), 1)
})

test('parameters upstream or the user already supplied are never duplicated or overridden', () => {
  const fake = fakeWindows()
  const result = runShim(fake, [`${hrefFor(45729)}&tabGroupTitle=Paper%20Trade&resumeSession=false`])
  assert.equal(result.status, 0, result.stderr)
  const href = launchedHref(fake)
  assert.equal(paramCount(href, 'tabGroupTitle'), 1)
  assert.ok(href.includes('&tabGroupTitle=Paper%20Trade'), 'the upstream title wins')
  assert.ok(href.includes('&resumeSession=false'), 'an explicit resumeSession is left alone')
  assert.ok(href.includes('&closeTabsOnDisconnect=true'), 'the cleanup parameter is still supplied')
})

test('CHROME_CDP_WIN_KEEP_TABS=1 leaves the Session tabs open on disconnect', () => {
  // For "open this page for me" tasks the pages must outlive the Session.
  const fake = fakeWindows()
  const result = runShim(fake, [hrefFor(45729)], { CHROME_CDP_WIN_KEEP_TABS: '1' })
  assert.equal(result.status, 0, result.stderr)
  const href = launchedHref(fake)
  assert.ok(!href.includes('closeTabsOnDisconnect='), 'no cleanup parameter at all: the extension default (keep) applies')
  assert.ok(href.includes('&resumeSession=true'))
})

test('a custom group title is percent-encoded into the URL', () => {
  const fake = fakeWindows()
  const result = runShim(fake, [hrefFor(45729)], { CHROME_CDP_WIN_TAB_GROUP_TITLE: 'DSH 账本-1' })
  assert.equal(result.status, 0, result.stderr)
  const href = launchedHref(fake)
  assert.ok(href.includes('&tabGroupTitle=DSH%20%E8%B4%A6%E6%9C%AC-1'), href.slice(-80))
  assert.ok(!/[^\x21-\x7e]/.test(href), 'the href handed to chrome.exe is pure ASCII')
})
