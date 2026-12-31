// tests/wiring.spec.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Route the boot-path status writes to a scratch file, never ~/.dsh.
const scratch = mkdtempSync(join(tmpdir(), 'fg-status-'))
process.env.FEISHU_GATEWAY_STATUS_FILE = join(scratch, 'status.json')
process.env.FEISHU_GATEWAY_EVENT_LOG = join(scratch, 'events.json')

import { apply } from '../index.js'
import { Context } from '@deepseek-ai/cordis'
import { statusFile } from '../lib/status.js'

const here = fileURLToPath(new URL('.', import.meta.url))

/** A ctx double capturing effect/inject/on usage. */
function makeCtx({ secret = '' } = {}) {
  const registered = { effects: [], events: [], injects: [], logs: [] }
  const logger = { info: m => registered.logs.push(m), warn: m => registered.logs.push(m) }
  const ctx = {
    logger,
    get: name => ctx[name],
    on(name) { registered.events.push(name); return () => {} },
    effect(fn) { registered.effects.push(fn); fn(); return () => {} },
    inject(deps, fn) { registered.injects.push(deps); fn(ctx); return () => {} },
    credentials: { resolve: async ref => (ref === 'FEISHU_APP_SECRET' && secret !== '' ? { value: secret } : undefined) },
    registered,
  }
  return ctx
}

test('apply without credentials stays inert (one log line, no transport effects)', async () => {
  const ctx = makeCtx()
  apply(ctx, { appId: '', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctx.registered.injects.length, 1, 'one inject (credential resolution), then inert')
  assert.equal(ctx.registered.effects.length, 0, 'no transport/effects mounted')
  assert.ok(ctx.registered.logs.some(m => /inactive/.test(m)), 'inert log line emitted')
})

test('apply reports its boot stage through the status file', async () => {
  const ctx = makeCtx({ secret: '' })
  apply(ctx, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  const status = JSON.parse(readFileSync(statusFile(), 'utf8'))
  assert.equal(status.stage, 'inactive')
  assert.deepEqual(status.detail, { appId: false, credentialResolved: true, ref: 'FEISHU_APP_SECRET' })
})

test('apply with appId but unresolved credential stays inert with guidance', async () => {
  const ctx = makeCtx({ secret: '' })
  apply(ctx, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctx.registered.effects.length, 0)
  assert.ok(ctx.registered.logs.some(m => /FEISHU_APP_SECRET/.test(m)), 'names the unresolved credential ref')
})

test('apply with credentials wires transport, driver, answerer, session events', async () => {
  const ctx = makeCtx({ secret: 'sec' })
  // Fake the SDK so no network is touched: index.js must expose a seam for it.
  const { setSdkForTests } = await import('../index.js')
  setSdkForTests({
    Client: class { constructor() { this.im = { v1: { message: { async create() {}, async reply() {} } } } } },
    WSClient: class { async start() {} },
    EventDispatcher: class { constructor() {} register(map) { return map } },
    LoggerLevel: { info: 'info' },
  })
  apply(ctx, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  // The inject callback boots asynchronously (credential resolve, dynamic SDK
  // import seam, router load); settle the microtask queue before asserting.
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(ctx.registered.injects.some(d => Array.isArray(d) && d.includes('agents')))
  assert.ok(ctx.registered.injects.some(d => Array.isArray(d) && d.includes('credentials')))
  assert.ok(ctx.registered.events.includes('session/event'))
  assert.ok(ctx.registered.effects.length > 0)
})

test('apply wires ctx.userQuestions into the answerer (late-answer channel)', async () => {
  const ctx = makeCtx({ secret: 'sec' })
  const userQuestions = { answer: async () => {} }
  ctx.userQuestions = userQuestions
  const { setSdkForTests, getLastAnswererForTests } = await import('../index.js')
  setSdkForTests({
    Client: class { constructor() { this.im = { v1: { message: { async create() {}, async reply() {} } } } } },
    WSClient: class { async start() {} },
    EventDispatcher: class { constructor() {} register(map) { return map } },
    LoggerLevel: { info: 'info' },
  })
  apply(ctx, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  const answerer = getLastAnswererForTests()
  assert.ok(answerer, 'answerer was constructed')
  assert.equal(answerer.userQuestions, userQuestions, 'setUserQuestionsService received scope.userQuestions')
  assert.equal(typeof answerer.resolveChat, 'function', 'answerer routes through the router binding lookup')
  assert.equal(answerer.resolveChat('no-such-session'), undefined, 'unbound session id does not resolve')
})

test('boot survives a strict cordis context (optional services uninjected)', async () => {
  // A real cordis Context throws on property access for services that are
  // not injected ("cannot get property ... without inject"). The boot path
  // treats storageDomain/userQuestions/sessionTitle as optional and must
  // look them up by name instead.
  const base = makeCtx({ secret: 'sec' })
  const allowed = new Set(['logger', 'on', 'effect', 'inject', 'credentials', 'get', 'registered'])
  const strictCtx = new Proxy(base, {
    get(target, name) {
      if (typeof name === 'string' && !allowed.has(name)) {
        throw new Error(`cannot get property ${JSON.stringify(name)} without inject`)
      }
      return target[name]
    },
  })
  const { setSdkForTests } = await import('../index.js')
  setSdkForTests({
    Client: class { constructor() { this.im = { v1: { message: { async create() {}, async reply() {} } } } } },
    WSClient: class { async start() {} },
    EventDispatcher: class { constructor() {} register(map) { return map } },
    LoggerLevel: { info: 'info' },
  })
  apply(strictCtx, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  const status = JSON.parse(readFileSync(statusFile(), 'utf8'))
  // STAGE SEMANTICS: boot writes transport-started; only the SDK's onReady
  // (not fired by this inert fake) may write connected.
  assert.equal(status.stage, 'transport-started', `boot reaches transport-started even without optional services; got ${JSON.stringify(status)}`)
  assert.equal(status.appId, 'cli_x', 'slow facts ride every status record')
  assert.ok(base.registered.effects.length > 0, 'transport effects mounted')
})

test('stored binding records with absent optional fields validate (DomainError regression)', async () => {
  const { BindingRecord } = await import('../index.js')
  // Exact shape of the record that broke the 19:10 boot: /ws use persisted a
  // fresh binding, JSON dropped the undefined active-session keys.
  const stored = {
    chatId: 'oc_44942de1ab4761f9787d9a7ac5654038',
    workspaceId: 'd62c1832-f4b1-4738-970d-6925dd60727e',
    workspaceTitle: 'core',
    workspacePath: '/home/ramuz/quant/core',
    sessionHistory: [],
    updatedAt: 1791629993376,
  }
  // The domain validates through .parse — assert THAT surface, not the callable.
  const resolved = BindingRecord.parse(stored)
  assert.equal(resolved.chatId, stored.chatId)
  assert.equal(resolved.activeSessionId, undefined, 'absent optional stays absent')
  assert.deepEqual(resolved.sessionHistory, [])
  // A record WITH the active session set still validates.
  const full = BindingRecord.parse({ ...stored, activeSessionId: 's1', activeSessionTitle: 't' })
  assert.equal(full.activeSessionId, 's1')
  // The 2026-12-31 boot failure: a record bound on DSH 0.4.x by 0.2.4 holds
  // NO workspacePath (Workspace.path was gone; the store dropped undefined).
  // The domain parses this at open, so the schema must admit it.
  const { workspacePath: _dropped, ...legacy } = stored
  const healed = BindingRecord.parse(legacy)
  assert.equal(healed.workspaceId, stored.workspaceId)
  assert.equal(Object.hasOwn(healed, 'workspacePath'), false, 'the absent key stays absent')
  // Still a string when present: a wrong type is refused, not coerced.
  assert.throws(() => BindingRecord.parse({ ...stored, workspacePath: 7 }))
})

test('boot opens a domain holding a path-less record, heals it, and reaches transport-started', async () => {
  // End-to-end for the 2026-12-31 boot failure: the stored table returns the
  // path-less record; boot must neither fail nor leave it unhealed.
  const puts = []
  const base = makeCtx({ secret: 'sec' })
  const records = {
    oc_44942de1: { chatId: 'oc_44942de1', workspaceId: 'w-core', workspaceTitle: 'core', sessionHistory: [], updatedAt: 1 },
  }
  base.storageDomain = {
    // Strict like the real domain (storage-domain/src/index.ts:126): `open`
    // parses EVERY stored record against the table's value schema and throws
    // before the plugin can touch anything. Writes are not validated there,
    // which is how the path-less record reached disk in the first place.
    open: async (spec) => {
      for (const record of Object.values(records)) spec.tables.bindings.valueSchema.parse(record)
      return {
        table: () => ({
          keys: () => Object.keys(records),
          get: key => records[key],
          put: async (key, record) => { records[key] = record; puts.push({ key, record }) },
          delete: async (key) => { delete records[key] },
        }),
        close: async () => {},
      }
    },
  }
  // DSH 0.4 registry shape: no Workspace.path (lib/workspace-path.js).
  base.workspaceRegistry = {
    list: () => [{ id: 'w-core', title: 'core', defaultEnvironmentId: 'env-core', sessionIds: [] }],
    environments: {
      mainDirectory: id => {
        if (id !== 'env-core') throw new Error(`unknown environment ${String(id)}`)
        return '/home/ramuz/quant/core'
      },
    },
    resolveByPath: async () => undefined,
    attachSession: () => {},
  }
  const { setSdkForTests } = await import('../index.js')
  setSdkForTests({
    Client: class { constructor() { this.im = { v1: { message: { async create() {}, async reply() {} } } } } },
    WSClient: class { async start() {} },
    EventDispatcher: class { constructor() {} register(map) { return map } },
    LoggerLevel: { info: 'info' },
  })
  apply(base, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  const status = JSON.parse(readFileSync(statusFile(), 'utf8'))
  assert.notEqual(status.stage, 'boot-failed', `boot must survive the legacy record; got ${JSON.stringify(status)}`)
  assert.equal(status.stage, 'transport-started')
  assert.equal(puts.length, 1, 'the healed set is written back once')
  assert.equal(puts[0].record.workspacePath, '/home/ramuz/quant/core', 'healed from the default environment')
})

test('package.json declares the runtime SDK dependency and bundle patch', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(pkg.dependencies['@larksuiteoapi/node-sdk'])
})

test('README covers install, config, and the Feishu console checklist', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  for (const needle of ['im.message.receive_v1', 'card.action.trigger', '长连接', 'FEISHU_APP_SECRET', '/ws use']) {
    assert.ok(readme.includes(needle), `README missing: ${needle}`)
  }
})

test('fiber dispose closes the binding domain (already-open remount regression)', async () => {
  // storage-domain contract: the CALLER owns the Domain handle and closes it
  // via its effect disposer (packages/storage/storage-domain/src/index.ts:96).
  // The 0.1.4 remount hit DomainError 'already-open' because nothing closed it.
  const opened = []
  const closed = []
  const base = makeCtx({ secret: 'sec' })
  const domain = {
    table: () => ({ keys: () => [], get: () => undefined, put: async () => {}, delete: async () => {} }),
    close: async () => { closed.push('feishu_gateway_bindings') },
  }
  base.get = name => (name === 'storageDomain'
    ? { open: async spec => { opened.push(spec.name); return domain } }
    : base[name])
  // Capture the disposer each effect registers (cordis effect(fn) → fn() may
  // return the dispose function).
  const disposers = []
  const originalEffect = base.effect
  base.effect = (fn, label) => { const d = fn(); if (typeof d === 'function') disposers.push({ d, label }); return d }
  base.registered.effects = []
  const { setSdkForTests } = await import('../index.js')
  setSdkForTests({
    Client: class { constructor() { this.im = { v1: { message: { async create() {}, async reply() {} } } } } },
    WSClient: class { async start() {} },
    EventDispatcher: class { constructor() {} register(map) { return map } },
    LoggerLevel: { info: 'info' },
  })
  apply(base, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(opened, ['feishu_gateway_bindings'], 'boot opens the binding domain exactly once')
  assert.equal(closed.length, 0, 'domain stays open while the fiber lives')
  // Dispose every effect the boot registered — the domain close MUST run.
  for (const { d } of disposers) await d()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(closed, ['feishu_gateway_bindings'], 'fiber dispose closes the domain so a remount can reopen it')
})

test('session/event listener registers on the ROOT bus, not the plugin scope (outbound incident regression)', async () => {
  // The session store dispatches `session/event` through its own context's
  // registry with a dsh-scope carrier; a listener left on the plugin fiber
  // scope was never reached in production (agent results never reached the
  // chat). Same rule as GatewayAnswerer.attach: register on ctx.root.
  const rootBus = { on(name) { rootBus.names.push(name); return () => {} }, names: [] }
  const scopeBus = { on(name) { scopeBus.names.push(name); return () => {} }, names: [] }
  const base = makeCtx({ secret: 'sec' })
  // Strictness: the root is reachable ONLY through the symbol key
  // `ctx[Context.root]` (vendor/cordis/src/context.ts). There is no string
  // `root` property — the fake must not offer one, or it hides the throw.
  // makeCtx's inject hands out `ctx` itself, so model the scope/root split
  // through a dedicated scope object.
  base.inject = (deps, fn) => { base.registered.injects.push(deps); scopeBus[Context.root] = rootBus; Object.assign(scopeBus, { effect: base.effect, logger: base.logger, get: base.get, credentials: base.credentials, on: scopeBus.on }); fn(scopeBus); return () => {} }
  const { setSdkForTests } = await import('../index.js')
  setSdkForTests({
    Client: class { constructor() { this.im = { v1: { message: { async create() {}, async reply() {} } } } } },
    WSClient: class { async start() {} },
    EventDispatcher: class { constructor() {} register(map) { return map } },
    LoggerLevel: { info: 'info' },
  })
  apply(base, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(rootBus.names.includes('session/event'), `session/event must be registered on the root bus; root got ${JSON.stringify(rootBus.names)}`)
  assert.ok(!scopeBus.names.includes('session/event'), `session/event must NOT be left on the plugin scope; scope got ${JSON.stringify(scopeBus.names)}`)
})

/** Minimal fake SDK; `ws` receives the WSClient behaviour under test. */
function fakeSdk(ws) {
  return {
    Client: class { constructor() { this.im = { v1: { message: { async create() {}, async reply() {} } } } } },
    WSClient: ws,
    EventDispatcher: class { constructor() {} register(map) { return map } },
    LoggerLevel: { info: 'info' },
  }
}

function bootCtx() {
  // Effect double that KEEPS the disposers, so a test can dispose the boot
  // effect the way a fiber unload does.
  const base = makeCtx({ secret: 'sec' })
  base.registered.disposers = []
  base.effect = (fn) => { const d = fn(); base.registered.disposers.push(d); return d ?? (() => {}) }
  return base
}

test('the transport starts LAST: every listener is already registered when the SDK connects', async () => {
  const ctx = bootCtx()
  const order = []
  const baseOn = ctx.on
  ctx.on = (name, ...rest) => { order.push(`on:${name}`); return baseOn(name, ...rest) }
  const { setSdkForTests } = await import('../index.js')
  setSdkForTests(fakeSdk(class { async start() { order.push('ws:start') } }))
  apply(ctx, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(order.at(-1), 'ws:start', `transport start must come after the registrations; got ${order.join(', ')}`)
  assert.ok(order.indexOf('on:session/event') < order.indexOf('ws:start'))
})

test('disposing the boot effect while the SDK is still connecting stops the transport once it resolves (no zombie socket)', async () => {
  const ctx = bootCtx()
  const closed = []
  let finishStart
  const { setSdkForTests } = await import('../index.js')
  setSdkForTests(fakeSdk(class {
    async start() { await new Promise(resolve => { finishStart = resolve }) }
    close(options) { closed.push(options) }
  }))
  apply(ctx, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof finishStart, 'function', 'the SDK is mid-connect')
  // Fiber unload / remount BEFORE the connection came up.
  for (const d of ctx.registered.disposers) await d?.()
  assert.deepEqual(closed, [], 'nothing to close yet — the start has not resolved')
  finishStart()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(closed, [{ force: true }], 'the late-resolving transport is stopped immediately (2026-12-11 zombie-socket regression)')
})

test('disposing after the connection is up closes the socket exactly once', async () => {
  const ctx = bootCtx()
  const closed = []
  const { setSdkForTests } = await import('../index.js')
  setSdkForTests(fakeSdk(class { async start() {} close(options) { closed.push(options) } }))
  apply(ctx, { appId: 'cli_x', appSecretEnv: 'FEISHU_APP_SECRET', domain: 'https://open.feishu.cn', commandPrefix: '/', messageChunkLimit: 8000 })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  for (const d of ctx.registered.disposers) await d?.()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(closed, [{ force: true }])
})

test('safely() contains failures even on an INACTIVE context whose logger itself throws (fatal load failure regression)', async () => {
  const { safely } = await import('../index.js')
  // A disposed fiber: EVERY service read throws (cordis reflect.ts:
  // "cannot get required service … in inactive context") — including the
  // logger the old error handler reached for.
  const inactive = Object.defineProperty({}, 'logger', { get() { throw new Error('cannot get required service "logger" in inactive context') } })
  const printed = []
  const original = console.error
  console.error = line => printed.push(line)
  try {
    const boom = new Error('cannot get required service "agents" in inactive context')
    const syncGuard = safely(inactive, 'message', () => { throw boom })
    assert.equal(syncGuard({}), undefined, 'sync throw contained')
    const asyncGuard = safely(inactive, 'message', async () => { throw boom })
    await asyncGuard({}) // must resolve, never reject
    const okGuard = safely(inactive, 'message', async n => n + 1)
    assert.equal(await okGuard(41), 42, 'results pass through untouched')
  } finally {
    console.error = original
  }
  assert.equal(printed.length, 2, `each contained failure is still reported on the console; got ${JSON.stringify(printed)}`)
  assert.match(printed[0], /message failed: .*inactive context/)
  // And with a healthy logger the host log is used, not the console.
  const lines = []
  const healthy = { logger: { error: line => lines.push(line) } }
  await safely(healthy, 'message', async () => { throw new Error('x') })({})
  assert.equal(lines.length, 1)
})
