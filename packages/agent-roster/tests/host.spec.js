/**
 * Host-half tests. Task 1: config unwrap discipline, the staged status
 * writer, and the apply() boot sequence. Task 2: the storageDomain-backed
 * roster store and the AgentRosterService CRUD remote. Task 3 extends the
 * remote with spawnMember/teamStatus (their behavior lives in
 * tests/spawn.spec.js; only the Remote marker set is asserted here). Task 5
 * adds the tools inject to apply() — the tools themselves live in
 * tests/tools.spec.js; only the inject's presence is pinned here.
 *
 * Fakes mirror real strictness (AGENTS.md): the fake ctx exposes ONLY the
 * framework members a plugin may touch (inject / effect / get — the optional-
 * service name lookup real cordis always provides) — any other property
 * access throws exactly like cordis does for a non-injected service
 * ("cannot get property ... without inject"; engram tests/host.spec.js
 * makeFakeHost/makeScope pattern) — config fields are schemastery-style
 * reactive wrappers `{ get: () => value }`, the exact shape the Loader hands
 * the plugin (AGENTS.md, "Config values arrive wrapped"), and the fake
 * storageDomain validates records with the real zod schemas, exactly like
 * the real facility parses every loaded record (dsh-storage-domain
 * lib/index.js, DomainFacility.open → parseRecord).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { remoteErrorOf, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { apply, Config, setServiceFactoryForTests } from '../index.js'
import { readString, readBoolean } from '../lib/wire.js'
import { createStaging } from '../lib/staging.js'
import { openRosterStore, RoleTemplate, HighTierUse, ModelRef } from '../lib/store.js'
import { AgentRosterService } from '../lib/roster-service.js'
import { DEFAULT_DISPATCH_POLICY } from '../lib/policy.js'

/** Unwrap rule the host code itself uses (defensive: wrapper or plain). */
const unwrap = (v) => typeof v?.get === 'function' ? v.get() : v

/** Fixed timestamp for hand-built records. */
const T0 = '2026-11-22T12:00:00.000Z'

/**
 * Fake host: a ctx that carries only the framework surface (inject, effect,
 * get); everything else throws like a non-injected service access in cordis.
 * `services` is the optional-service bag ctx.get(name) resolves from.
 */
function makeFakeHost(services = {}) {
  const injects = []
  const effects = []
  const framework = {
    inject: (names, fn) => { injects.push({ names, fn }) },
    // Real ctx.effect runs the body synchronously and keeps the returned
    // disposer for fiber disposal (cordis fiber.d.ts effect(execute, label)).
    effect: (fn, label) => {
      const dispose = fn()
      effects.push({ label, dispose })
      return dispose
    },
    // Real cordis exposes ctx.get(name) as framework surface — the sanctioned
    // optional-service lookup returning undefined when not provided (property
    // ACCESS without inject is what throws) — feishu-gateway wiring.spec
    // allowed-set precedent.
    get: (name) => services[name],
  }
  const ctx = new Proxy(framework, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol') return undefined
      throw new Error(`cannot get property ${String(prop)} without inject`)
    },
  })
  return { ctx, injects, effects }
}

/** Recording status writer (same shape openStatus returns). */
const recordingStatus = () => {
  const records = []
  return { records, write(stage, detail) { records.push({ stage, detail }) } }
}

/**
 * Fake KV table mirroring the real KvTableImpl members the store consumes
 * (dsh-storage-domain lib/index.js: get/keys/put/delete; put and delete
 * queue on the domain's write chain and return promises there). put and get
 * parse through the table's real zod valueSchema — the same validation the
 * real facility runs on every loaded record (DomainFacility.open →
 * parseRecord, storage-domain src/index.ts:117-141) — so a record the domain
 * would reject or migrate on load is rejected or migrated in the fake too.
 * `seed` stores a value UNPARSED, the way an earlier release left it on disk.
 */
function makeFakeTable(valueSchema) {
  const records = new Map()
  return {
    get: (key) => {
      const raw = records.get(key)
      return raw === undefined ? undefined : valueSchema.parse(raw)
    },
    keys: () => [...records.keys()][Symbol.iterator](),
    async put(key, value) { records.set(key, valueSchema.parse(value)) },
    async delete(key) { return records.delete(key) },
    seed(key, value) { records.set(key, value) },
  }
}

/**
 * Fake storageDomain facility mirroring the surface openRosterStore touches:
 * open(spec) → domain with table(name)/close(); already-open names rejected
 * and freed on close, like DomainFacility.open/runClose.
 */
function makeFakeStorageDomain() {
  const opens = { specs: [], closedCounts: [], names: [], domains: new Map() }
  return {
    opens,
    async open(spec) {
      const index = opens.specs.push(spec) - 1
      opens.names.push(spec.name)
      opens.closedCounts.push(0)
      const tables = new Map(Object.entries(spec.tables).map(([name, ts]) => [name, makeFakeTable(ts.valueSchema)]))
      const domain = {
        table(name) {
          const table = tables.get(name)
          if (table === undefined) throw new Error(`domain '${spec.name}' declares no table '${name}'`)
          return table
        },
        async close() { opens.closedCounts[index] += 1 },
      }
      opens.domains.set(spec.name, domain)
      return domain
    },
  }
}

/** A scope whose ONLY member is the sanctioned get() lookup. */
const scopeWithStorage = (domain) => ({ get: (name) => (name === 'storageDomain' ? domain : undefined) })

/**
 * A roster service instance without constructing one: TypertRemoteService's
 * constructor needs a genuine cordis Context (Service registration), so unit
 * tests use Object.create(prototype) + the consumed field — the feishu
 * diagnostics.spec precedent.
 */
async function makeRoster() {
  const storage = makeFakeStorageDomain()
  const status = recordingStatus()
  const store = openRosterStore(scopeWithStorage(storage), status)
  const service = Object.create(AgentRosterService.prototype)
  service.store = store
  return { service, store, storage, status }
}

test('apply reads config through wrappers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-roster-t1-'))
  const file = join(dir, 'status.json')
  const prev = process.env.AGENT_ROSTER_STATUS_FILE
  process.env.AGENT_ROSTER_STATUS_FILE = file
  try {
    let wrapperReads = 0
    const config = {
      exposeAgentTools: { get: () => { wrapperReads += 1; return true } },
    }
    const host = makeFakeHost()
    // The remote service needs a genuine cordis Context (Service
    // registration) — substitute a recording factory (feishu seam pattern).
    const constructed = []
    setServiceFactoryForTests((ctx, store) => { constructed.push({ ctx, store }) })
    await apply(host.ctx, config)
    assert.equal(constructed.length, 0, 'the service is not built before storageDomain is injected')
    // The store waits for storageDomain. Driving that callback registers the
    // tools and command callbacks (tests/tools.spec.js drives those).
    assert.equal(host.injects.length, 1, 'store wiring waits for storageDomain')
    assert.deepEqual(host.injects[0].names, ['storageDomain'])
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).stage, 'storage-pending')
    host.injects[0].fn({ get: () => undefined })
    assert.equal(constructed.length, 1, 'service factory ran once, inside the storage inject')
    assert.equal(host.injects.length, 3, 'the tools callback and the /roster command callback register once storage is in')
    assert.deepEqual(host.injects[1].names, ['tools', 'subagents', 'systemPrompt'])
    assert.equal(host.effects.length, 1, 'wiring wrapped in exactly one ctx.effect')
    assert.ok(wrapperReads >= 1, 'exposeAgentTools must be read through the wrapper getter')
    const record = JSON.parse(readFileSync(file, 'utf8'))
    // The mount stops at tools-pending until the tools services appear;
    // a terminal `done` here would hide a tools callback that never ran.
    assert.equal(record.stage, 'tools-pending', 'the mount names the pending tools state')
    assert.equal(typeof record.at, 'string')
    assert.ok(!Number.isNaN(Date.parse(record.at)))
  } finally {
    setServiceFactoryForTests(undefined)
    // Assigning undefined to process.env stores the STRING "undefined";
    // delete instead (engram test precedent).
    if (prev === undefined) delete process.env.AGENT_ROSTER_STATUS_FILE
    else process.env.AGENT_ROSTER_STATUS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readString/readBoolean unwrap reactive wrappers and pass plain values through', () => {
  assert.equal(readString('plain'), 'plain')
  assert.equal(readString({ get: () => 'wrapped' }), 'wrapped')
  assert.equal(readString(42), '')                     // wrong type → ''
  assert.equal(readString(undefined), '')
  assert.equal(readBoolean(true), true)
  assert.equal(readBoolean(false), false)
  assert.equal(readBoolean({ get: () => true }), true)
  assert.equal(readBoolean({ get: () => false }), false)
  assert.equal(readBoolean('true'), false)             // strict boolean: wrong type → false
  assert.equal(readBoolean(undefined), false)
})

test('Config parses {} to exposeAgentTools: true', () => {
  const parsed = Config({})
  assert.equal(unwrap(parsed.exposeAgentTools), true)
  // Structural (non-volatile) per the plan: edits reload the plugin rather
  // than applying live, so the schema parses to a plain string; the Loader
  // wraps it later.
  assert.equal(typeof parsed.exposeAgentTools?.get, 'undefined')
})

test('Config exposes exactly two fields: the authoring toggle and the dispatch policy', () => {
  // ADR-0011 removed every draft field: drafting is gone and member creation
  // is the always-on roster_spawn tool. The cost-tiers change adds the
  // dispatch policy text (the prompt section behind roster_spawn's tier
  // choice); nothing else belongs in Config.
  const parsed = Config({})
  assert.deepEqual(Object.keys(parsed), ['exposeAgentTools', 'dispatchPolicy'])
  assert.equal(unwrap(parsed.exposeAgentTools), true)
})

test('Config parses {} to dispatchPolicy: the built-in default, as a plain string; exposeAgentTools unchanged', () => {
  const parsed = Config({})
  assert.equal(parsed.dispatchPolicy, DEFAULT_DISPATCH_POLICY, 'the field defaults to the built-in policy')
  assert.equal(typeof parsed.dispatchPolicy, 'string', 'volatile fields parse to a plain string, not a wrapper')
  assert.equal(parsed.dispatchPolicy?.get, undefined)
  assert.equal(unwrap(parsed.exposeAgentTools), true, 'the toggle is untouched')
})

test('Config keeps an explicitly empty dispatchPolicy as empty string', () => {
  // An empty policy is the documented "no section" setting: registration is
  // skipped, so the lead's instructions carry no roster policy at all.
  assert.equal(Config({ dispatchPolicy: '' }).dispatchPolicy, '')
})

// ---------------------------------------------------------------------------
// Task 2: roster store + CRUD remote
// ---------------------------------------------------------------------------

test('store persists through the storageDomain fake which validates records with the real zod schemas', async () => {
  const { store, storage } = await makeRoster()
  // The store opened exactly the declared domain specs through the facility:
  // the templates domain and (Task 1, tiers) the separate high-tier log domain.
  assert.equal(storage.opens.specs.length, 2)
  assert.equal(storage.opens.specs[0].name, 'agent_roster')
  assert.equal(storage.opens.specs[0].version, 1)
  assert.deepEqual(Object.keys(storage.opens.specs[0].tables).sort(), ['templates'])
  assert.equal(storage.opens.specs[1].name, 'agent_roster_log', 'the log keeps its own domain')
  assert.equal(storage.opens.specs[1].version, 1)

  const rec = RoleTemplate.parse({ id: 'a1', name: 'Reviewer', prompt: 'Review diffs.', createdAt: T0, updatedAt: T0 })
  await store.put(rec)
  assert.deepEqual(await store.byId('a1'), rec)
  assert.equal(await store.byId('nope'), undefined)
  assert.equal((await store.all()).length, 1)
  assert.equal(await store.delete('a1'), true)
  assert.equal(await store.delete('a1'), false, 'second delete reports nothing removed')

  // The fake rejects a record the real facility would reject on load: same
  // zod valueSchema, same .parse surface (empty prompt violates min(1)).
  await assert.rejects(
    () => store.put({ id: 'x', name: 'X', prompt: '', createdAt: T0, updatedAt: T0 }),
    (error) => Array.isArray(error.issues),
  )
})

test('save assigns id and timestamps', async () => {
  const { service } = await makeRoster()
  const saved = await service.saveTemplate({ name: 'Reviewer', prompt: 'Review diffs.' })
  assert.match(saved.id, /^[0-9a-f]{10}$/, 'fresh short-random hex id')
  assert.equal(saved.name, 'Reviewer')
  assert.equal(saved.description, '', 'zod default fills description')
  assert.deepEqual([saved.cheapModel, saved.standardModel, saved.highTierModel], [null, null, null], 'an unsupplied tier field is stored null (service patch default)')
  assert.ok(!Number.isNaN(Date.parse(saved.createdAt)))
  assert.equal(saved.updatedAt, saved.createdAt, 'freshly created record has equal timestamps')
  const listed = await service.listTemplates()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, saved.id)
})

test('duplicate name rejected with roster/name-taken', async () => {
  const { service } = await makeRoster()
  await service.saveTemplate({ name: 'Reviewer', prompt: 'first' })
  // A different record taking the same name.
  await assert.rejects(
    () => service.saveTemplate({ name: 'Reviewer', prompt: 'second' }),
    (error) => remoteErrorOf(error)?.code === 'roster/name-taken',
  )
  // Renaming an existing record onto another record's name.
  const writer = await service.saveTemplate({ name: 'Writer', prompt: 'third' })
  await assert.rejects(
    () => service.saveTemplate({ id: writer.id, name: 'Reviewer', prompt: 'third' }),
    (error) => remoteErrorOf(error)?.code === 'roster/name-taken',
  )
  // Re-saving a record under its OWN name is not a conflict.
  const mine = await service.saveTemplate({ name: 'Auditor', prompt: 'v1' })
  const again = await service.saveTemplate({ id: mine.id, name: 'Auditor', prompt: 'v2' })
  assert.equal(again.id, mine.id)
})

test('update keeps id bumps updatedAt', async () => {
  const { service } = await makeRoster()
  const first = await service.saveTemplate({ name: 'Reviewer', prompt: 'v1' })
  await new Promise((resolve) => setTimeout(resolve, 5)) // ISO millisecond resolution
  const updated = await service.saveTemplate({
    id: first.id,
    name: 'Reviewer',
    prompt: 'v2',
    description: 'touched',
    standardModel: { provider: 'p', model: 'm' },
  })
  assert.equal(updated.id, first.id, 'id is stable across updates')
  assert.equal(updated.createdAt, first.createdAt, 'createdAt is the create time')
  assert.notEqual(updated.updatedAt, first.updatedAt, 'updatedAt bumps on every write')
  assert.equal(updated.prompt, 'v2')
  assert.equal(updated.description, 'touched')
  assert.deepEqual(updated.standardModel, { provider: 'p', model: 'm' })
  // Patch semantics: an update that omits optional keys keeps their stored
  // values (Task 5's upsert-by-name tool relies on this), while an explicit
  // null clears them.
  const trimmed = await service.saveTemplate({ id: first.id, name: 'Reviewer', prompt: 'v3' })
  assert.equal(trimmed.description, 'touched', 'omitted description preserved')
  assert.deepEqual(trimmed.standardModel, { provider: 'p', model: 'm' }, 'omitted standardModel preserved')
  const cleared = await service.saveTemplate({ id: first.id, name: 'Reviewer', prompt: 'v4', standardModel: null })
  assert.equal(cleared.standardModel, null, 'explicit null applies')
  // Updating an unknown id is not-found, never a silent create.
  await assert.rejects(
    () => service.saveTemplate({ id: 'nope', name: 'X', prompt: 'y' }),
    (error) => remoteErrorOf(error)?.code === 'roster/not-found',
  )
})

test('delete missing throws roster/not-found', async () => {
  const { service } = await makeRoster()
  const saved = await service.saveTemplate({ name: 'Reviewer', prompt: 'a' })
  assert.deepEqual(await service.deleteTemplate(saved.id), { deleted: true })
  assert.equal((await service.listTemplates()).length, 0)
  await assert.rejects(
    () => service.deleteTemplate(saved.id),
    (error) => remoteErrorOf(error)?.code === 'roster/not-found',
  )
})

test('saveTemplate rejects invalid input with roster/bad-request', async () => {
  const { service } = await makeRoster()
  await assert.rejects(
    () => service.saveTemplate({ name: '', prompt: 'x' }),
    (error) => remoteErrorOf(error)?.code === 'roster/bad-request',
  )
  await assert.rejects(
    () => service.saveTemplate({ name: 'X', prompt: '' }),
    (error) => remoteErrorOf(error)?.code === 'roster/bad-request',
  )
  // Shape failures (standardModel missing its model) surface through the same
  // code, with the zod issues attached.
  await assert.rejects(
    () => service.saveTemplate({ name: 'X', prompt: 'y', standardModel: { provider: 'p' } }),
    (error) => remoteErrorOf(error)?.code === 'roster/bad-request' && Array.isArray(remoteErrorOf(error).details.issues),
  )
})

test('saveTemplate stores the three tier models, patch-semantics on update', async () => {
  const { service } = await makeRoster()
  const CHEAP = { provider: 'acme', model: 'cheap' }
  const STANDARD = { provider: 'acme', model: 'swift' }
  const HIGH = { provider: 'acme', model: 'strong', reasoningEffort: 'max' }
  // Create without the tier fields: the service's patch rule stores each as null.
  const bare = await service.saveTemplate({ name: 'Writer', prompt: 'p' })
  assert.deepEqual([bare.cheapModel, bare.standardModel, bare.highTierModel], [null, null, null], 'unsupplied tier fields are stored null')
  assert.equal(bare.reuse, 'role', "zod default fills reuse")
  // Create with all three: stored verbatim and visible through the read side.
  const created = await service.saveTemplate({
    name: 'Reviewer', prompt: 'v1', cheapModel: CHEAP, standardModel: STANDARD, highTierModel: HIGH, reuse: 'task',
  })
  assert.deepEqual([created.cheapModel, created.standardModel, created.highTierModel], [CHEAP, STANDARD, HIGH])
  assert.equal(created.reuse, 'task')
  const [stored] = (await service.listTemplates()).filter((rec) => rec.id === created.id)
  assert.deepEqual([stored.cheapModel, stored.standardModel, stored.highTierModel], [CHEAP, STANDARD, HIGH], 'the tier models are persisted, not just echoed')
  assert.equal(stored.reuse, 'task')

  // Patch semantics per field, same as description: omitted keys keep stored values.
  const touched = await service.saveTemplate({ id: created.id, name: 'Reviewer', prompt: 'v2' })
  assert.deepEqual([touched.cheapModel, touched.standardModel, touched.highTierModel], [CHEAP, STANDARD, HIGH], 'omitted tier models preserved')
  assert.equal(touched.reuse, 'task', 'omitted reuse preserved')
  // An explicit value on one field always applies and leaves the others.
  const other = { provider: 'acme', model: 'swift' }
  const changed = await service.saveTemplate({
    id: created.id, name: 'Reviewer', prompt: 'v3', highTierModel: other, reuse: 'role',
  })
  assert.deepEqual(changed.highTierModel, other)
  assert.equal(changed.reuse, 'role')
  assert.deepEqual([changed.cheapModel, changed.standardModel], [CHEAP, STANDARD], 'untouched tiers preserved')
  // An explicit null clears exactly the field it names.
  const cleared = await service.saveTemplate({ id: created.id, name: 'Reviewer', prompt: 'v4', highTierModel: null })
  assert.equal(cleared.highTierModel, null, 'explicit null clears the high-tier model')
  assert.equal(cleared.reuse, 'role', 'clearing one field leaves the other')
  assert.deepEqual([cleared.cheapModel, cleared.standardModel], [CHEAP, STANDARD], 'the other tiers untouched')
  const clearedStandard = await service.saveTemplate({ id: created.id, name: 'Reviewer', prompt: 'v5', standardModel: null })
  assert.equal(clearedStandard.standardModel, null)
  assert.deepEqual(clearedStandard.cheapModel, CHEAP, 'clearing the standard model leaves the cheap one')
  const clearedCheap = await service.saveTemplate({ id: created.id, name: 'Reviewer', prompt: 'v6', cheapModel: null })
  assert.equal(clearedCheap.cheapModel, null)
  // A reuse outside the enum is a shape failure with the field named.
  await assert.rejects(
    () => service.saveTemplate({ name: 'X', prompt: 'p', reuse: 'sometimes' }),
    (error) => remoteErrorOf(error)?.code === 'roster/bad-request'
      && remoteErrorOf(error).details.issues.some((issue) => issue.path === 'reuse'),
  )
  assert.equal((await service.listTemplates()).length, 2, 'the refused create stored nothing')
})

test('a template with an inherit-standard may carry cheap and high models', async () => {
  // No pair rule: the standard route may be null (the member inherits the
  // session model) while the other tiers are configured.
  const { service } = await makeRoster()
  const CHEAP = { provider: 'acme', model: 'cheap' }
  const HIGH = { provider: 'acme', model: 'strong' }
  const saved = await service.saveTemplate({ name: 'Reviewer', prompt: 'p', highTierModel: HIGH })
  assert.equal(saved.standardModel, null)
  assert.deepEqual(saved.highTierModel, HIGH, 'a high-tier model saves without a standard model')
  const [stored] = await service.listTemplates()
  assert.deepEqual([stored.cheapModel, stored.standardModel, stored.highTierModel], [null, null, HIGH], 'persisted as written')
  // Same on update, and clearing the standard model under a stored high-tier
  // model is allowed.
  const withCheap = await service.saveTemplate({ id: saved.id, name: 'Reviewer', prompt: 'p', cheapModel: CHEAP, standardModel: HIGH })
  await service.saveTemplate({ id: saved.id, name: 'Reviewer', prompt: 'p', standardModel: null })
  const [after] = await service.listTemplates()
  assert.deepEqual([after.cheapModel, after.standardModel, after.highTierModel], [CHEAP, null, HIGH])
  assert.deepEqual(withCheap.standardModel, HIGH)
})

test('saveTemplate ignores a legacy defaultModel input key', async () => {
  // Controller ruling: the write boundary ignores `defaultModel` entirely
  // (the only Remote caller is this plugin's client, which moves to
  // standardModel); the READ schema migrates records written before.
  const { service } = await makeRoster()
  const saved = await service.saveTemplate({ name: 'Reviewer', prompt: 'p', defaultModel: { provider: 'acme', model: 'cheap' } })
  assert.deepEqual([saved.cheapModel, saved.standardModel, saved.highTierModel], [null, null, null], 'the legacy key is not applied')
  assert.equal('defaultModel' in saved, false, 'never echoed back')
  const updated = await service.saveTemplate({ id: saved.id, name: 'Reviewer', prompt: 'v2', defaultModel: { provider: 'acme', model: 'cheap' } })
  assert.equal(updated.standardModel, null, 'ignored on update too')
})

test('saveTemplate rejects a tier model with empty parts', async () => {
  const { service } = await makeRoster()
  const bad = (field) => (error) => {
    const remote = remoteErrorOf(error)
    return remote?.code === 'roster/bad-request'
      && remote.details?.issues?.some((issue) => issue.path === field && /non-empty/.test(issue.message))
  }
  // Each tier field carries its own refine, so the issue names the field.
  for (const field of ['cheapModel', 'standardModel', 'highTierModel']) {
    for (const value of [{ provider: '', model: 'cheap' }, { provider: 'acme', model: '' }]) {
      await assert.rejects(
        () => service.saveTemplate({ name: 'Broken', prompt: 'p', [field]: value }),
        bad(field),
        `expected roster/bad-request naming ${field} for ${JSON.stringify(value)}`,
      )
    }
  }
  assert.equal((await service.listTemplates()).length, 0, 'no refused create stored a record')
})

test('listHighTierUse returns the newest records from the store log', async () => {
  const { service, store } = await makeRoster()
  const entry = (i) => ({
    id: `u${i}`,
    at: `2026-11-22T12:0${i}:00.000Z`,
    sessionId: 's1',
    templateId: 't1',
    templateName: 'Reviewer',
    memberName: 'reviewer',
    reason: 'template pins a high-tier model',
  })
  for (let i = 1; i <= 3; i++) await store.log.add(entry(i))
  // The remote is a fixed-size window: record the limit it asks the store for.
  const limits = []
  const list = store.log.list
  store.log.list = async (limit) => { limits.push(limit); return list(limit) }
  const rows = await service.listHighTierUse()
  assert.deepEqual(rows.map((row) => row.id), ['u3', 'u2', 'u1'], 'newest first, straight from the store log')
  assert.deepEqual(limits, [10], 'the window is the ten newest records')
  assert.deepEqual(await service.listHighTierUse(), rows, 'a read with no side effects')
})

test('the high-tier log keeps only the ten newest records: an eleventh write drops the oldest', async () => {
  // Storage mode: the dropped record leaves the table, not just the window.
  const { store } = await makeRoster()
  const entry = (i) => ({
    id: `u${String(i).padStart(2, '0')}`,
    at: `2026-11-22T12:${String(i).padStart(2, '0')}:00.000Z`,
    sessionId: 's1',
    templateId: 't1',
    templateName: 'Reviewer',
    memberName: 'reviewer',
    reason: 'template pins a high-tier model',
  })
  for (let i = 1; i <= 11; i++) await store.log.add(entry(i))
  assert.deepEqual((await store.log.list()).map((row) => row.id),
    ['u11', 'u10', 'u09', 'u08', 'u07', 'u06', 'u05', 'u04', 'u03', 'u02'],
    'ten newest, the first write gone')
  assert.equal((await store.log.list(500)).length, 10, 'the cap is on storage, not on the read window')

  // Memory mode: the same retention.
  const memory = openRosterStore({ get: () => undefined }, recordingStatus())
  for (let i = 1; i <= 11; i++) await memory.log.add(entry(i))
  assert.equal((await memory.log.list(500)).length, 10, 'memory mode keeps ten too')
  assert.equal((await memory.log.list())[0].id, 'u11')
})

test('degrades to memory store with storage-degraded status', async () => {
  // A real ctx always provides get(); an absent service resolves undefined.
  const status = recordingStatus()
  const store = openRosterStore({ get: () => undefined }, status)
  assert.equal(status.records.at(-1)?.stage, 'storage-degraded')
  // A scope with no get member at all degrades identically.
  const status2 = recordingStatus()
  openRosterStore({}, status2)
  assert.equal(status2.records.at(-1)?.stage, 'storage-degraded')

  const rec = RoleTemplate.parse({ id: 'm1', name: 'Reviewer', prompt: 'p', createdAt: T0, updatedAt: T0 })
  await store.put(rec)
  assert.deepEqual(await store.byId('m1'), rec)
  assert.equal(await store.byId('nope'), undefined)
  assert.equal((await store.all()).length, 1)
  assert.equal((await store.byName('Reviewer'))?.id, 'm1')
  assert.equal(await store.delete('nope'), false)

})

test('openRosterStore loads records written before the tiers change with role reuse and no high-tier model', async () => {
  const { store } = await makeRoster()
  // A record stored by the pre-tiers build carries neither new field; zod
  // defaults must fill them on load (nullable highTierModel, 'role' reuse).
  await store.put({ id: 'old', name: 'Reviewer', prompt: 'p', createdAt: T0, updatedAt: T0 })
  const rec = await store.byId('old')
  assert.equal(rec.highTierModel, null)
  assert.equal(rec.reuse, 'role')
})

// ---------------------------------------------------------------------------
// Cost-tier record shape: cheapModel / standardModel / highTierModel. A record
// written by the two-field build (defaultModel) is migrated on READ, at the
// schema the storage domain validates with (lib/store.js RoleTemplate).
// ---------------------------------------------------------------------------

/** A record as the two-field build stored it. */
const OLD_RECORD = { id: 'a1', name: 'Reviewer', prompt: 'Review diffs.', createdAt: T0, updatedAt: T0 }

test('RoleTemplate.parse migrates defaultModel to standardModel and never keeps both keys', () => {
  const parsed = RoleTemplate.parse({ ...OLD_RECORD, defaultModel: { provider: 'acme', model: 'strong' } })
  assert.deepEqual(parsed.standardModel, { provider: 'acme', model: 'strong' })
  assert.equal(parsed.cheapModel, null)
  assert.equal(parsed.highTierModel, null)
  assert.equal('defaultModel' in parsed, false, 'the legacy key is stripped from the parsed record')
})

test('RoleTemplate.parseAsync migrates a legacy record the same way as parse', async () => {
  // Every parse entry point must migrate: an unwrapped parseAsync would hand
  // back standardModel null for a record that has a legacy default route.
  const legacy = { ...OLD_RECORD, defaultModel: { provider: 'acme', model: 'strong' } }
  const parsed = await RoleTemplate.parseAsync(legacy)
  assert.deepEqual(parsed, RoleTemplate.parse(legacy))
  assert.deepEqual(parsed.standardModel, { provider: 'acme', model: 'strong' })
  assert.equal('defaultModel' in parsed, false)
})

test('RoleTemplate.parse yields standardModel null for a null or absent defaultModel', () => {
  for (const legacy of [{ ...OLD_RECORD, defaultModel: null }, { ...OLD_RECORD }]) {
    const parsed = RoleTemplate.parse(legacy)
    assert.equal(parsed.standardModel, null)
    assert.equal(parsed.cheapModel, null)
    assert.equal(parsed.highTierModel, null)
    assert.equal('defaultModel' in parsed, false)
  }
})

test('RoleTemplate.parse keeps a record already in the tier shape unchanged', () => {
  const modern = { ...OLD_RECORD, description: '', cheapModel: { provider: 'acme', model: 'cheap' }, standardModel: { provider: 'acme', model: 'strong' }, highTierModel: null, reuse: 'role', compactOnReuse: false }
  assert.deepEqual(RoleTemplate.parse(modern), modern)
  // A record carrying both keys keeps its own standardModel; the legacy key is dropped.
  const both = { ...modern, defaultModel: { provider: 'acme', model: 'other' } }
  assert.deepEqual(RoleTemplate.parse(both), modern)
  // A both-keys record with a NULL standardModel still takes the legacy
  // route: null is the schema's "no route" value, not a kept choice, so the
  // non-null defaultModel must not be dropped.
  const bothNull = { ...modern, standardModel: null, defaultModel: { provider: 'acme', model: 'other' } }
  assert.deepEqual(RoleTemplate.parse(bothNull), { ...modern, standardModel: { provider: 'acme', model: 'other' } }, 'both-keys record with a null standardModel takes the defaultModel route')
})

test('RoleTemplate stays a plain object schema: its fields carry no zod effects and it can be extended', () => {
  const parsed = RoleTemplate.parse(OLD_RECORD)
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype)
  // roster-service.js builds its WRITE schema with .extend, refines included —
  // the form a preprocess/transform/overwrite wrapper cannot offer.
  const Input = RoleTemplate.extend({ standardModel: ModelRef.refine(() => true).nullable().default(null) })
  assert.deepEqual(Input.safeParse({ ...OLD_RECORD, standardModel: { provider: 'acme', model: 'strong' } }).success, true)
  // The extension is an ordinary object schema: it validates the three-field
  // shape and does not migrate (the WRITE side builds the fields explicitly).
  assert.equal(Input.safeParse({ ...OLD_RECORD, defaultModel: null }).success, true)
})

test('HighTierUse.parse fills appliedModel null on records written without it', () => {
  const parsed = HighTierUse.parse({ id: 'u1', at: T0, sessionId: 's', templateId: 't', templateName: 'Reviewer', memberName: 'reviewer', reason: 'why' })
  assert.equal(parsed.appliedModel, null)
  const applied = { provider: 'acme', model: 'strong' }
  assert.deepEqual(HighTierUse.parse({ id: 'u2', at: T0, sessionId: 's', templateId: 't', templateName: 'Reviewer', memberName: 'reviewer', reason: 'why', appliedModel: applied }).appliedModel, applied)
})

test('the store round-trips a record in the tier shape with all three fields intact', async () => {
  const { store } = await makeRoster()
  const rec = RoleTemplate.parse({ ...OLD_RECORD, id: 'm2', cheapModel: { provider: 'acme', model: 'cheap' }, standardModel: { provider: 'acme', model: 'strong' }, highTierModel: null })
  await store.put(rec)
  assert.deepEqual(await store.byId('m2'), rec)
  assert.deepEqual((await store.all()).map((r) => r.id), ['m2'])
})

test('the store migrates a legacy record on load through the domain value schema', async () => {
  const { store, storage } = await makeRoster()
  // Seed the fake backend the way an earlier release wrote it, bypassing put().
  const table = storage.opens.domains.get('agent_roster').table('templates')
  table.seed('legacy', { ...OLD_RECORD, id: 'legacy', defaultModel: { provider: 'acme', model: 'strong' } })
  const rec = await store.byId('legacy')
  assert.deepEqual(rec.standardModel, { provider: 'acme', model: 'strong' })
  assert.equal('defaultModel' in rec, false)
})

test('the store keeps high-tier use in its own domain, newest first', async () => {
  const { store, storage } = await makeRoster()
  // The fake opens each domain by its real open(spec) name: the templates
  // domain is untouched, the log lives in agent_roster_log.
  assert.deepEqual(
    storage.opens.names.filter((n) => n === 'agent_roster' || n === 'agent_roster_log').sort(),
    ['agent_roster', 'agent_roster_log'],
  )
  const mk = (i) => ({
    id: `u${i}`,
    at: `2026-11-22T12:0${i}:00.000Z`,
    sessionId: 's',
    templateId: 't',
    templateName: 'Reviewer',
    memberName: 'reviewer',
    reason: 'template pins a high-tier model',
  })
  for (let i = 1; i <= 3; i++) await store.log.add(mk(i))
  const all = await store.log.list()
  assert.deepEqual(all.map((r) => r.id), ['u3', 'u2', 'u1'], 'newest (largest at) first')
  assert.equal((await store.log.list(2)).length, 2)
})

test('AgentRosterService carries Remote markers for template CRUD, stageSpawn and listHighTierUse', () => {
  // remoteMethods reads markers off getPrototypeOf(service): pass an instance.
  const markers = remoteMethods(Object.create(AgentRosterService.prototype))
  // ADR-0011 kept the remote surface to template CRUD (spawn is an agent
  // tool); ADR-0012 adds stageSpawn — the dialog stages its request here and
  // the /roster command consumes it — and the tiers change adds the read-only
  // high-tier dispatch log. Nothing spawns through the remote.
  assert.deepEqual(markers.map((m) => m.method).sort(),
    ['deleteTemplate', 'listHighTierUse', 'listTemplates', 'saveTemplate', 'stageSpawn'])
  for (const marker of markers) {
    assert.deepEqual(marker.invocation, { kind: 'direct' }, `${marker.method} is a direct invocation`)
    assert.equal(marker.mode, undefined, 'unary method')
  }
})

test('apply registers the service over the domain store and closes the domain on unload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-roster-t2-'))
  const file = join(dir, 'status.json')
  const prev = process.env.AGENT_ROSTER_STATUS_FILE
  process.env.AGENT_ROSTER_STATUS_FILE = file
  try {
    const storage = makeFakeStorageDomain()
    const host = makeFakeHost({ storageDomain: storage })
    const constructed = []
    setServiceFactoryForTests((ctx, store) => { constructed.push({ ctx, store }) })
    await apply(host.ctx, { exposeAgentTools: { get: () => true } })
    assert.equal(constructed.length, 0, 'service waits for the storage inject')
    host.injects[0].fn({ get: () => storage })
    assert.equal(constructed.length, 1, 'service constructed exactly once')
    assert.equal(constructed[0].ctx, host.ctx, 'service receives the plugin ctx')
    assert.equal(typeof constructed[0].store.all, 'function', 'service receives the opened store')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).stage, 'tools-pending')
    assert.equal(storage.opens.closedCounts[0], 0, 'domain open while mounted')
    host.effects[0].dispose()
    // dispose() rides the domain-open promise's microtask: flush before
    // asserting (no fire-and-forget assertions).
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(storage.opens.closedCounts[0], 1, 'domain closed at fiber disposal (caller-owns-handle)')
  } finally {
    setServiceFactoryForTests(undefined)
    if (prev === undefined) delete process.env.AGENT_ROSTER_STATUS_FILE
    else process.env.AGENT_ROSTER_STATUS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a rejected domain open never dangles: recorded, mount completes, ops fail loudly', async () => {
  // Node's default unhandled-rejection policy throws and kills the process;
  // capture the hook to assert the open() rejection is acknowledged instead.
  const unhandled = []
  const onUnhandled = (error) => { unhandled.push(error) }
  process.on('unhandledRejection', onUnhandled)
  const dir = mkdtempSync(join(tmpdir(), 'agent-roster-t2-'))
  const file = join(dir, 'status.json')
  const prev = process.env.AGENT_ROSTER_STATUS_FILE
  process.env.AGENT_ROSTER_STATUS_FILE = file
  try {
    const failure = new Error('backend version-mismatch')

    // Store level: the failing facility is resolved, open() rejects.
    const status = recordingStatus()
    const store = openRosterStore({ get: () => ({ open: async () => { throw failure } }) }, status)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(
      status.records.filter((r) => r.stage === 'storage-open-failed').map((r) => r.detail),
      [String(failure), String(failure)],
      'each opened domain (templates, log) records its degradation once',
    )
    // Operations still fail loudly with the typed backend error — the
    // creation-time handler observes, it does not swallow.
    await assert.rejects(() => store.all(), (error) => error === failure)
    await assert.rejects(() => store.put({ id: 'z', name: 'Z', prompt: 'p', createdAt: T0, updatedAt: T0 }), (error) => error === failure)

    // Mount level: apply still completes (done) — the failure settles after
    // the mount, so it must not crash or block it — and the real status
    // writer records the degradation once the rejection lands. apply() runs
    // its effect body synchronously, so read the file WITHOUT awaiting (an
    // await would flush the rejection microtask and overwrite first).
    const host = makeFakeHost({ storageDomain: { open: async () => { throw failure } } })
    let factoryRan = 0
    setServiceFactoryForTests(() => { factoryRan += 1 })
    apply(host.ctx, { exposeAgentTools: { get: () => true } })
    assert.equal(factoryRan, 0, 'service registration waits for the storage inject')
    host.injects[0].fn({ get: () => host.ctx.get('storageDomain') })
    assert.equal(factoryRan, 1, 'service registration ran — the mount completed')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).stage, 'tools-pending', 'mount proceeds past the open failure up to the tools stage')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).stage, 'storage-open-failed')
    // Disposal over a failed open is also safe (nothing to close).
    host.effects[0].dispose()
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [], 'no unhandled rejection anywhere on the failed-open path')
  } finally {
    process.off('unhandledRejection', onUnhandled)
    setServiceFactoryForTests(undefined)
    if (prev === undefined) delete process.env.AGENT_ROSTER_STATUS_FILE
    else process.env.AGENT_ROSTER_STATUS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a rejected domain close is observed at unload: recorded as storage-close-failed, never an unhandled rejection', async () => {
  // DomainFacility.close() is async (storage-domain src/domain.ts:251-260)
  // and rejects when the unit fails to close, so a synchronous try around
  // the call cannot see that — the rejected promise would dangle. Capture
  // Node's hook (default policy: throw) as the rejected-open test above does.
  const unhandled = []
  const onUnhandled = (error) => { unhandled.push(error) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const failure = new Error('unit close failed')
    const closed = []
    const domain = { table: () => { throw new Error('not touched') }, close: () => { closed.push(true); return Promise.reject(failure) } }
    const status = recordingStatus()
    const store = openRosterStore({ get: () => ({ open: async () => domain }) }, status)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(closed.length, 0, 'nothing is closed while mounted')
    store.dispose()
    // The rejection lands on a later tick: flush before asserting.
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(closed.length, 2, 'both domains (templates, log) are told to close')
    assert.deepEqual(
      status.records.filter((r) => r.stage === 'storage-close-failed').map((r) => r.detail),
      [String(failure), String(failure)],
      'each failed close is recorded once',
    )
    assert.deepEqual(unhandled, [], 'no unhandled rejection on the close path')

    // A thenable-only close() (then, no catch): the settlement must still be
    // observed and recorded — never a TypeError swallowed by release().
    const thenableStatus = recordingStatus()
    const thenableFailure = new Error('thenable close failed')
    const thenableStore = openRosterStore({ get: () => ({ open: async () => ({
      close: () => ({ then(resolve, reject) { queueMicrotask(() => reject(thenableFailure)) } }),
    }) }) }, thenableStatus)
    await new Promise((resolve) => setImmediate(resolve))
    thenableStore.dispose()
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(
      thenableStatus.records.filter((r) => r.stage === 'storage-close-failed').map((r) => r.detail),
      [String(thenableFailure), String(thenableFailure)],
      'a thenable-only close rejection is recorded for each domain',
    )
    assert.deepEqual(unhandled, [], 'no unhandled rejection for a thenable-only close')

    // A synchronous throw from close() is still contained by the same path.
    const syncStatus = recordingStatus()
    const syncFailure = new Error('sync close failed')
    const syncStore = openRosterStore({ get: () => ({ open: async () => ({ close() { throw syncFailure } }) }) }, syncStatus)
    await new Promise((resolve) => setImmediate(resolve))
    assert.doesNotThrow(() => syncStore.dispose())
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(
      syncStatus.records.filter((r) => r.stage === 'storage-close-failed').map((r) => r.detail),
      [String(syncFailure), String(syncFailure)],
    )
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('apply containment: a service failure writes wire-failed, rethrows, and still disposes the store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-roster-t2-'))
  const file = join(dir, 'status.json')
  const prev = process.env.AGENT_ROSTER_STATUS_FILE
  process.env.AGENT_ROSTER_STATUS_FILE = file
  try {
    const storage = makeFakeStorageDomain()
    const host = makeFakeHost({ storageDomain: storage })
    setServiceFactoryForTests(() => { throw new Error('boom') })
    // Real cordis runs the effect body synchronously, so the contained
    // rethrow escapes apply() as a synchronous throw (loud failed load).
    apply(host.ctx, { exposeAgentTools: true })
    assert.throws(() => host.injects[0].fn({ get: () => storage }), /boom/)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).stage, 'wire-failed')
    // The failure path's dispose() rides a microtask: flush before asserting.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(storage.opens.closedCounts[0], 1, 'the already-opened domain is released on the failure path')
  } finally {
    setServiceFactoryForTests(undefined)
    if (prev === undefined) delete process.env.AGENT_ROSTER_STATUS_FILE
    else process.env.AGENT_ROSTER_STATUS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// stageSpawn (ADR-0012): the dialog's one-shot request for the /roster command
// ---------------------------------------------------------------------------

/** The REAL service over the REAL store and a REAL staging (no cordis Context needed). */
async function makeStagedService(...templates) {
  const { service, store } = await makeRoster()
  service.staging = createStaging({ ttlMs: 60_000, now: () => 0 })
  for (const t of templates) await store.put(RoleTemplate.parse(t))
  return { service, store, staging: service.staging }
}

test('stageSpawn stores a one-shot request bound to the session, task trimmed', async () => {
  const { service, staging } = await makeStagedService({ id: 't1', name: 'Reviewer', prompt: 'Review diffs.', createdAt: T0, updatedAt: T0 })
  const out = await service.stageSpawn({
    sessionId: 'sess-1', templateId: 't1',
    model: { provider: 'acme', model: 'cheap', reasoningEffort: 'low' }, task: '  review payments  ',
  })
  assert.deepEqual(out, { staged: true })
  assert.deepEqual(staging.take('sess-1'), {
    templateRef: 't1', model: { provider: 'acme', model: 'cheap', reasoningEffort: 'low' }, task: 'review payments',
  })
  assert.equal(staging.take('sess-1'), undefined, 'single use')
})

test('stageSpawn accepts model null (inherit) and stages by exact template name too', async () => {
  const { service, staging } = await makeStagedService({ id: 't1', name: 'Reviewer', prompt: 'Review diffs.', createdAt: T0, updatedAt: T0 })
  await service.stageSpawn({ sessionId: 'sess-1', templateId: 'Reviewer', model: null })
  assert.deepEqual(staging.take('sess-1'), { templateRef: 'Reviewer', model: null, task: '' })
})

test('stageSpawn refuses an unknown template immediately so the dialog can show it', async () => {
  const { service, staging } = await makeStagedService()
  await assert.rejects(
    () => service.stageSpawn({ sessionId: 'sess-1', templateId: 'nobody', model: null, task: '' }),
    (error) => error?.code === 'roster/not-found',
  )
  assert.equal(staging.size, 0, 'nothing is left staged for a refused request')
})

test('stageSpawn rejects a missing sessionId or templateId and an invalid model', async () => {
  const { service, staging } = await makeStagedService({ id: 't1', name: 'Reviewer', prompt: 'Review diffs.', createdAt: T0, updatedAt: T0 })
  for (const input of [
    { templateId: 't1', model: null },
    { sessionId: 'sess-1', model: null },
    { sessionId: 'sess-1', templateId: 't1', model: { provider: '', model: 'x' } },
    { sessionId: 'sess-1', templateId: 't1', model: { provider: 'acme', model: 'cheap', reasoningEffort: '' } },
    { sessionId: 'sess-1', templateId: 't1', model: 'acme/cheap' },
  ]) {
    await assert.rejects(() => service.stageSpawn(input), (error) => error?.code === 'roster/bad-request', JSON.stringify(input))
  }
  assert.equal(staging.size, 0)
})
