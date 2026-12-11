/**
 * Tests for the model-facing roster tools (Task 5). The registration API
 * mirrors engram's lib/agent-tools.js (this repo's precedent): defineTool
 * from '@deepseek-ai/dsh-tools', TEXT_OUTPUT-style plain-text output, a
 * `register` helper pushing disposers, and a failure() mapper that never
 * rethrows a raw error into the host.
 *
 * Fakes mirror real strictness (AGENTS.md): the fake tools scope exposes
 * ONLY the `tools` service — the one name the registering callback injects
 * (property access beyond the inject list throws in cordis) — and the
 * apply-level fake host is the host.spec.js makeFakeHost shape (framework
 * surface inject/effect/get only; everything else throws like a
 * non-injected service access). The upsert and list tests drive the REAL
 * RolesService over the REAL store in memory mode, so name-taken and
 * patch-semantics enforcement is the production one, not a fake's.
 *
 * spawn_agent_role takes a model TIER and the escalation basis, never a model
 * (ADR-0013): the lead cannot pick an arbitrary route or inherit its own.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { apply, Config, setServiceFactoryForTests } from '../index.js'
import { openRosterStore } from '../lib/store.js'
import { RolesService } from '../lib/roster-service.js'
import { registerRosterTools } from '../lib/agent-tools.js'
import { assembleMemberOpening } from '../lib/spawn.js'
import { CATALOG_HEADING, DEFAULT_DISPATCH_POLICY, policySectionName, renderCatalog } from '../lib/policy.js'

/** Fixed timestamp for fake-service returns. */
const T0 = '2026-11-22T12:00:00.000Z'

/** Minimal exec: the roster tools consume no exec members. */
const EXEC = { callId: 'call-1' }

const toolOf = (scope, name) => scope.registered.find((t) => t.name === name)

/** An inject scope exposing ONLY the named services: anything else throws, as cordis does (AGENTS.md 3). */
function strictScope(services) {
  return new Proxy({ ...services }, {
    get(target, prop) {
      if (typeof prop === 'symbol') return undefined
      if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop]
      throw new Error(`cannot get property ${String(prop)} without inject`)
    },
  })
}

/**
 * Fake `systemPrompt` service mirroring the real member the tools callback
 * consumes (dsh packages/core/system-prompt/src/index.ts:545
 * `section(section: PromptSection): () => void`, type at
 * lib/types/index.d.ts:297): records every section call and returns the
 * exact disposer. `throwing` models a registration failure (the real method
 * throws a TypeError on an invalid order/retirement, index.ts:546-551).
 */
function makePromptService({ throwing } = {}) {
  const sections = []
  const disposed = []
  return {
    sections,
    disposed,
    systemPrompt: {
      section: (definition) => {
        if (throwing) throw throwing
        sections.push(definition)
        return () => { disposed.push(definition.name) }
      },
    },
  }
}

/** Fake inject scope exposing ONLY the injected `tools` service. */
function makeToolsScope() {
  const registered = []
  const disposed = []
  return {
    registered,
    disposed,
    tools: {
      // Real register returns the exact disposer that unregisters the tool
      // (dsh packages/core/tools/src/index.ts:128).
      register: (tool) => {
        registered.push(tool)
        return () => { disposed.push(tool.name) }
      },
    },
  }
}

/** Recording service: exactly the two remote methods the tools consume. */
function makeRecordingService(overrides = {}) {
  const calls = { saveTemplate: [], listTemplates: 0 }
  return {
    calls,
    async saveTemplate(input) {
      calls.saveTemplate.push(input)
      return overrides.saveTemplate ? overrides.saveTemplate(input) : {
        id: 't1', name: input.name, description: '', prompt: input.prompt,
        cheapModel: null, standardModel: null, highTierModel: null, reuse: 'role',
        createdAt: T0, updatedAt: T0,
      }
    },
    async listTemplates() {
      calls.listTemplates += 1
      return overrides.listTemplates ? overrides.listTemplates() : []
    },
  }
}

/**
 * The REAL service over the REAL store in memory mode (no storageDomain
 * service — the store's documented fallback): upsert and list behavior is
 * enforced by production code. Object.create(prototype) because the
 * TypertRemoteService constructor needs a genuine cordis Context — the
 * host.spec.js makeRoster precedent.
 */
function makeRoster() {
  const store = openRosterStore({ get: () => undefined })
  const service = Object.create(RolesService.prototype)
  service.store = store
  return { service, store }
}

/**
 * Fake host (host.spec.js makeFakeHost shape): ctx carries only the
 * framework surface (inject / effect / get); everything else throws like a
 * non-injected service access in cordis.
 */
function makeFakeHost(services = {}) {
  const injects = []
  const effects = []
  const framework = {
    inject: (names, fn) => { injects.push({ names, fn }) },
    effect: (fn, label) => {
      const dispose = fn()
      effects.push({ label, dispose })
      return dispose
    },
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

/** Drive the storageDomain inject the way cordis does once the service exists. */
function openStorage(host, domain) {
  const callback = host.injects.find((entry) => entry.names.includes('storageDomain'))
  assert.deepEqual(callback?.names, ['storageDomain'])
  return callback.fn({ storageDomain: domain, get: (name) => (name === 'storageDomain' ? domain : undefined) })
}

/**
 * The config shape the Loader hands apply(): the VALIDATED Config (defaults
 * filled — `dispatchPolicy` carries the built-in policy), with the test's
 * overrides on top. A hand-built `{ exposeAgentTools }` alone would read an
 * undefined policy, which the real host never does.
 */
const validConfig = (overrides = {}) => ({ ...Config({}), ...overrides })

/**
 * A strict scope for the tools callback: exactly `tools`, `subagents` and
 * `systemPrompt`, nothing else reachable (cordis throws on a non-injected
 * service access — AGENTS.md 3). Returns the scope plus the prompt fake's
 * recordings.
 */
function makeToolsInjectScope(prompt = makePromptService()) {
  const tools = makeToolsScope()
  const scope = strictScope({ tools: tools.tools, subagents: makeSubagents(), systemPrompt: prompt.systemPrompt })
  return { scope, tools, prompt }
}

/** Run body with AGENT_ROSTER_STATUS_FILE pointed at a fresh temp file. */
async function withStatusFile(run) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-roster-t5-'))
  const file = join(dir, 'status.json')
  const prev = process.env.AGENT_ROSTER_STATUS_FILE
  process.env.AGENT_ROSTER_STATUS_FILE = file
  try {
    await run(file)
  } finally {
    setServiceFactoryForTests(undefined)
    if (prev === undefined) delete process.env.AGENT_ROSTER_STATUS_FILE
    else process.env.AGENT_ROSTER_STATUS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The subagents fake: real activation signature, records every spawn. */
function makeSubagents(overrides = {}) {
  const calls = { listDescendants: [], startActivation: [] }
  const rootAgent = { id: 'root-session', name: 'lead' }
  const fake = {
    calls,
    rootAgent,
    rootOf: (caller) => { calls.rootOf = caller; return rootAgent },
    listDescendants: async (sessionId) => {
      calls.listDescendants.push(sessionId)
      return overrides.descendants ?? [{ kind: 'child', depth: 1, path: 'existing-member' }]
    },
    startActivation: async (spec) => {
      calls.startActivation.push(spec)
      return { kind: 'activation', name: spec.name, childId: 'child-session-1', result: { promise: Promise.resolve(undefined) } }
    },
  }
  return fake
}

test('registerRosterTools registers three tools; the disposer unregisters all', () => {
  const scope = makeToolsScope()
  const subagents = makeSubagents()
  const dispose = registerRosterTools(scope, makeRecordingService(), { store: makeRoster().store, subagents })
  assert.deepEqual(
    scope.registered.map((t) => t.name).sort(),
    ['roster_template_list', 'roster_template_save', 'spawn_agent_role'],
  )
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.deepEqual(scope.disposed.sort(), ['roster_template_list', 'roster_template_save', 'spawn_agent_role'])
})

test('the authoring toggle drops save/list but keeps the spawn tool', () => {
  const scope = makeToolsScope()
  const dispose = registerRosterTools(scope, makeRecordingService(), { store: makeRoster().store, subagents: makeSubagents() }, { authoring: false })
  assert.deepEqual(scope.registered.map((t) => t.name), ['spawn_agent_role'])
  dispose()
  assert.deepEqual(scope.disposed, ['spawn_agent_role'])
})

test('roster_template_list is concurrency-safe; roster_template_save is not', () => {
  const scope = makeToolsScope()
  registerRosterTools(scope, makeRecordingService(), { store: makeRoster().store, subagents: makeSubagents() })
  // Read-only declares isConcurrencySafe (the call may join a parallel
  // group — dsh packages/core/tools/src/contracts.ts:84); the mutating
  // save does not (engram_save precedent).
  assert.equal(toolOf(scope, 'roster_template_list').isConcurrencySafe({}), true)
  assert.ok(!('isConcurrencySafe' in toolOf(scope, 'roster_template_save')))
})

test('save upserts by name: the second save with the same name reuses the id', async () => {
  const { service } = makeRoster()
  const scope = makeToolsScope()
  registerRosterTools(scope, service)
  const save = toolOf(scope, 'roster_template_save')

  const first = JSON.parse(await save.execute(
    { name: 'Reviewer', prompt: 'v1', description: 'd1' }, EXEC))
  assert.match(first.id, /^[0-9a-f]{10}$/, 'fresh short-random hex id')
  assert.deepEqual(Object.keys(first).sort(), ['id', 'name', 'updatedAt'],
    'short bilingual-safe summary only')

  const second = JSON.parse(await save.execute({
    name: 'Reviewer',
    prompt: 'v2',
    standard_model: { provider: 'acme', model: 'strong', reasoning_effort: 'high' },
  }, EXEC))
  assert.equal(second.id, first.id,
    'exact name match reuses the existing record id instead of tripping roster/name-taken')

  // The store now holds ONE updated record — never a duplicate.
  const stored = await service.listTemplates()
  assert.equal(stored.length, 1)
  assert.equal(stored[0].prompt, 'v2')
  assert.equal(stored[0].description, 'd1', 'omitted description preserved (service patch semantics)')
  assert.deepEqual(stored[0].standardModel, { provider: 'acme', model: 'strong', reasoningEffort: 'high' },
    'standard_model maps to standardModel with reasoning_effort → reasoningEffort')
})

test('save calls the service method with the mapped input and summarizes its return', async () => {
  const service = makeRecordingService()
  const scope = makeToolsScope()
  registerRosterTools(scope, service)
  const result = await toolOf(scope, 'roster_template_save').execute(
    { name: 'Writer', description: 'prose', prompt: 'Write.', standard_model: { provider: 'acme', model: 'strong' } },
    EXEC)
  // By-name resolution goes through the SAME service read (one operation,
  // two callers): one listTemplates, then one saveTemplate.
  assert.equal(service.calls.listTemplates, 1)
  assert.equal(service.calls.saveTemplate.length, 1)
  assert.deepEqual(service.calls.saveTemplate[0], {
    name: 'Writer',
    description: 'prose',
    prompt: 'Write.',
    standardModel: { provider: 'acme', model: 'strong' },
  }, 'no id key on create; snake_case standard_model mapped to standardModel; the other tiers omitted')
  assert.deepEqual(JSON.parse(result), { id: 't1', name: 'Writer', updatedAt: T0 })
})

test('list omits prompt: records carry exactly id, name, description, cheapModel, standardModel, highTierModel, reuse, compactOnReuse, updatedAt', async () => {
  const { service } = makeRoster()
  await service.saveTemplate({
    name: 'Reviewer', prompt: 'Review diffs.', description: 'desc',
    cheapModel: { provider: 'acme', model: 'cheap' }, standardModel: { provider: 'acme', model: 'strong' },
  })
  await service.saveTemplate({ name: 'Writer', prompt: 'Write prose.' })
  const scope = makeToolsScope()
  registerRosterTools(scope, service)
  const records = JSON.parse(await toolOf(scope, 'roster_template_list').execute({}, EXEC))
  assert.equal(records.length, 2)
  assert.deepEqual(records.map((r) => r.name), ['Reviewer', 'Writer'], 'insertion order')
  assert.deepEqual(Object.keys(records[0]).sort(),
    ['cheapModel', 'compactOnReuse', 'description', 'highTierModel', 'id', 'name', 'reuse', 'standardModel', 'updatedAt'])
  for (const rec of records) {
    assert.equal('prompt' in rec, false, 'prompt deliberately omitted to keep context light')
  }
  assert.deepEqual([records[0].cheapModel, records[0].standardModel, records[0].highTierModel],
    [{ provider: 'acme', model: 'cheap' }, { provider: 'acme', model: 'strong' }, null],
    'the three tier models in camelCase')
  assert.deepEqual([records[1].cheapModel, records[1].standardModel, records[1].highTierModel], [null, null, null])
  // The list carries reuse too (a lead reads a role's tiers and reuse policy
  // before it decides how to dispatch).
  assert.equal(records[0].reuse, 'role')
})

test('roster_template_save passes the three tier models and reuse; list rows carry them', async () => {
  // Pass-through half: the tool maps the snake_case arguments onto the
  // service's input (storing them is the service's job).
  const recording = makeRecordingService()
  const scope = makeToolsScope()
  registerRosterTools(scope, recording)
  const save = toolOf(scope, 'roster_template_save')
  await save.execute(
    {
      name: 'Reviewer', prompt: 'v1',
      cheap_model: { provider: 'acme', model: 'cheap' },
      standard_model: { provider: 'acme', model: 'strong' },
      high_tier_model: { provider: 'acme', model: 'strong', reasoning_effort: 'max' },
      reuse: 'task',
    },
    EXEC)
  assert.deepEqual(recording.calls.saveTemplate[0], {
    name: 'Reviewer',
    description: undefined,
    prompt: 'v1',
    cheapModel: { provider: 'acme', model: 'cheap' },
    standardModel: { provider: 'acme', model: 'strong' },
    highTierModel: { provider: 'acme', model: 'strong', reasoningEffort: 'max' },
    reuse: 'task',
  }, 'each *_model key maps like the others; reuse passes as the enum value')
  // `null` is the explicit clear, for each tier key.
  await save.execute({ name: 'Reviewer', prompt: 'v2', cheap_model: null, high_tier_model: null }, EXEC)
  assert.deepEqual(recording.calls.saveTemplate[1], {
    name: 'Reviewer', description: undefined, prompt: 'v2', cheapModel: null, highTierModel: null,
  }, 'omitted keys stay absent (patch semantics); null maps to null')

  // Row half: the list tool renders the three tiers of a stored template,
  // including a high-tier route and a non-default reuse policy.
  const CHEAP = { provider: 'acme', model: 'cheap' }
  const STANDARD = { provider: 'acme', model: 'strong' }
  const HIGH = { provider: 'acme', model: 'strong', reasoningEffort: 'max' }
  const rows = makeRecordingService({
    listTemplates: () => [{
      id: 't1', name: 'Reviewer', description: '', prompt: 'p',
      cheapModel: CHEAP, standardModel: STANDARD, highTierModel: HIGH,
      reuse: 'task', createdAt: T0, updatedAt: T0,
    }],
  })
  const scope2 = makeToolsScope()
  registerRosterTools(scope2, rows)
  const listed = JSON.parse(await toolOf(scope2, 'roster_template_list').execute({}, EXEC))
  assert.deepEqual([listed[0].cheapModel, listed[0].standardModel, listed[0].highTierModel], [CHEAP, STANDARD, HIGH])
  assert.equal(listed[0].reuse, 'task')
})

test('roster_template_save with a misspelled reuse is rejected by the tools library', async () => {
  // The REAL @deepseek-ai/dsh-tools validates arguments against the
  // parameter schema before execute (lib/index.js:864): a value outside the
  // enum throws ToolArgsError (INVALID_ARGS) and never reaches the plugin,
  // so a typo cannot be stored as a policy.
  const { service } = makeRoster()
  const scope = makeToolsScope()
  registerRosterTools(scope, service)
  const save = toolOf(scope, 'roster_template_save')
  await assert.rejects(
    () => save.execute({ name: 'Reviewer', prompt: 'p', reuse: 'tasks' }, EXEC),
    (error) => error?.code === 'INVALID_ARGS' && /"reuse"/.test(String(error?.message)),
    'expected INVALID_ARGS for a reuse value outside the enum',
  )
  assert.equal((await service.listTemplates()).length, 0, 'nothing stored')
})

test('save with standard_model: null clears the stored model through the tool schema', async () => {
  const { service } = makeRoster()
  const scope = makeToolsScope()
  registerRosterTools(scope, service)
  const save = toolOf(scope, 'roster_template_save')
  const first = JSON.parse(await save.execute(
    { name: 'Reviewer', prompt: 'v1', standard_model: { provider: 'acme', model: 'strong' }, cheap_model: { provider: 'acme', model: 'cheap' } }, EXEC))
  // `standard_model: null` rides the oneOf null branch of the real tool
  // schema (defineTool validates before execute) and must CLEAR the stored
  // model, not preserve it — the documented explicit-null contract — while
  // the omitted cheap tier is kept.
  const second = JSON.parse(await save.execute(
    { name: 'Reviewer', prompt: 'v2', standard_model: null }, EXEC))
  assert.equal(second.id, first.id, 'still an upsert by name')
  const [stored] = await service.listTemplates()
  assert.deepEqual([stored.cheapModel, stored.standardModel, stored.highTierModel],
    [{ provider: 'acme', model: 'cheap' }, null, null])
  assert.equal(stored.prompt, 'v2')
})

test('roster_template_save declares exactly eight parameters and no default_model; the key maps nowhere', async () => {
  // Controller ruling: the save tool is by-name-only (no `id` parameter) and
  // the legacy `default_model` key is gone — the three tier keys replace it.
  const recording = makeRecordingService()
  const scope = makeToolsScope()
  registerRosterTools(scope, recording)
  const save = toolOf(scope, 'roster_template_save')
  assert.deepEqual(Object.keys(save.parameters.properties).sort(),
    ['cheap_model', 'compact_on_reuse', 'description', 'high_tier_model', 'name', 'prompt', 'reuse', 'standard_model'])
  assert.deepEqual(save.parameters.required, ['name', 'prompt'])
  for (const key of ['cheap_model', 'standard_model', 'high_tier_model']) {
    // The exact object-or-null shape of a tool-facing model parameter.
    assert.deepEqual(save.parameters.properties[key].oneOf.map((branch) => branch.type ?? 'null'), ['object', 'null'], key)
    assert.deepEqual(Object.keys(save.parameters.properties[key].oneOf[0].properties),
      ['provider', 'model', 'reasoning_effort'], key)
    assert.equal(save.parameters.properties[key].oneOf[0].additionalProperties, false, `${key} refuses unknown parts`)
  }
  // The tools library's implicit parameter root is open by design (dsh-tools
  // README: "The implicit parameter root is open"), so a stray key is NOT an
  // INVALID_ARGS; the contract that holds instead: a call that carries the
  // legacy key reaches the service with no `defaultModel` input at all.
  await save.execute({ name: 'Reviewer', prompt: 'p', default_model: { provider: 'acme', model: 'cheap' } }, EXEC)
  assert.equal('defaultModel' in recording.calls.saveTemplate[0], false, 'the legacy key maps nowhere')
  assert.deepEqual(Object.keys(recording.calls.saveTemplate[0]).sort(), ['description', 'name', 'prompt'])
})

test('service failures map to model-facing text and never rethrow', async () => {
  const service = makeRecordingService({
    saveTemplate: () => {
      throw new RemoteError('roster/name-taken',
        'Template name "X" is already taken / 模板名称 "X" 已被占用', { name: 'X' })
    },
  })
  const scope = makeToolsScope()
  registerRosterTools(scope, service)
  const result = await toolOf(scope, 'roster_template_save').execute(
    { name: 'X', prompt: 'p' }, EXEC)
  assert.equal(typeof result, 'string')
  assert.ok(result.includes('roster/name-taken'), result)
  assert.ok(result.includes('already taken'), result)
})

test('apply registers the tools inject and all three tools when exposeAgentTools reads true', async () => {
  await withStatusFile(async (file) => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    apply(host.ctx, validConfig({ exposeAgentTools: { get: () => true } }))
    openStorage(host)
    // Two independent callbacks: the tools, and the /agent-role command (ADR-0012).
    assert.equal(host.injects.length, 3, 'storage, then the tools callback and the command callback')
    // spawn_agent_role resolves the tree root through `subagents`, and the
    // dispatch policy registers a prompt section on `systemPrompt`, so all
    // three names must be injected on the same callback (AGENTS.md 3).
    assert.deepEqual(host.injects[1].names, ['tools', 'subagents', 'systemPrompt'],
      'the callback injects every service it touches')
    // Drive the callback like real cordis once the services are available.
    const { scope, tools, prompt } = makeToolsInjectScope()
    const offInject = host.injects[1].fn(scope)
    assert.deepEqual(tools.registered.map((t) => t.name).sort(),
      ['roster_template_list', 'roster_template_save', 'spawn_agent_role'])
    assert.equal(prompt.sections.length, 1, 'the dispatch policy is one prompt section')
    const record = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(record.stage, 'tools-registered')
    assert.equal(record.detail.authoring, true, 'the stage detail records the toggle state')
    // The callback returns its disposal; invoking it unregisters the tools
    // AND the section (reverse of registration — order pinned below).
    assert.equal(typeof offInject, 'function')
    offInject()
    assert.deepEqual(tools.disposed.sort(), ['roster_template_list', 'roster_template_save', 'spawn_agent_role'])
    assert.deepEqual(prompt.disposed, [policySectionName])
  })
})

test('a registration failure writes tools-failed with the error text and rethrows', async () => {
  await withStatusFile(async (file) => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    apply(host.ctx, validConfig({ exposeAgentTools: { get: () => true } }))
    openStorage(host)
    // A scope whose register throws (a duplicate tool name on a live host,
    // an invalid definition): the callback must contain the failure —
    // stage tools-failed with the error text — then rethrow loudly, the
    // engram index.js:257-259 / airboard index.js:262-265 pattern.
    const boom = new Error('tool name "roster_template_save" already registered')
    const prompt = makePromptService()
    const scope = strictScope({ tools: { register: () => { throw boom } }, subagents: makeSubagents(), systemPrompt: prompt.systemPrompt })
    assert.throws(() => host.injects[1].fn(scope), (error) => error === boom,
      'the contained callback rethrows so the failure stays loud')
    const record = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(record.stage, 'tools-failed', 'the failure names its stage')
    assert.equal(record.detail, String(boom), 'with the error text')
    assert.equal(prompt.sections.length, 0, 'a failed tool registration never reaches the policy section')
  })
})

test('exposeAgentTools false still injects and registers spawn_agent_role alone', async () => {
  await withStatusFile(async (file) => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    apply(host.ctx, validConfig({ exposeAgentTools: { get: () => false } }))
    openStorage(host)
    // The "+" flow depends on spawn_agent_role, so the callback always runs; the
    // toggle only removes the authoring pair.
    assert.equal(host.injects.length, 3)
    const { scope, tools } = makeToolsInjectScope()
    host.injects[1].fn(scope)
    assert.deepEqual(tools.registered.map((t) => t.name), ['spawn_agent_role'])
    const record = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(record.stage, 'tools-registered')
    assert.equal(record.detail.authoring, false)
  })
})

// ---------------------------------------------------------------------------
// The dispatch policy: a prompt section registered on the tools callback
// (volatile Config, re-read at every prompt assembly).
// ---------------------------------------------------------------------------

test('the policy section is registered under its name at order 2365 and its text() reads the plain-string config', async () => {
  await withStatusFile(async () => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    apply(host.ctx, validConfig({ exposeAgentTools: true, dispatchPolicy: 'Always cheap.' }))
    openStorage(host)
    const { scope, prompt } = makeToolsInjectScope()
    host.injects[1].fn(scope)
    assert.equal(prompt.sections.length, 1)
    const [section] = prompt.sections
    assert.equal(section.name, policySectionName)
    assert.equal(section.order, 2365, 'after gitlab (2360), before the host TOOL_GOAL (2400)')
    assert.equal(typeof section.text, 'function', 'text is a provider so a Plugins-page edit applies without a remount')
    assert.equal(section.text({}), 'Always cheap.', 'the plain config value, trimmed')
  })
})

test('the policy section text() reads a wrapped { get } config and is re-read on every call', async () => {
  await withStatusFile(async () => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    let value = DEFAULT_DISPATCH_POLICY
    apply(host.ctx, validConfig({ exposeAgentTools: true, dispatchPolicy: { get: () => value } }))
    openStorage(host)
    const { scope, prompt } = makeToolsInjectScope()
    host.injects[1].fn(scope)
    const text = prompt.sections[0].text
    assert.equal(text({}), DEFAULT_DISPATCH_POLICY, 'a schemastery reactive wrapper is unwrapped at assembly')
    // Volatile: the next assembly sees an edit made after registration.
    value = '  Edited live.  '
    assert.equal(text({}), 'Edited live.')
  })
})

test('a blank (wrapped) dispatchPolicy registers no section; the tools still register', async () => {
  await withStatusFile(async (file) => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    apply(host.ctx, validConfig({ exposeAgentTools: { get: () => true }, dispatchPolicy: { get: () => '   ' } }))
    openStorage(host)
    const { scope, tools, prompt } = makeToolsInjectScope()
    host.injects[1].fn(scope)
    assert.equal(prompt.sections.length, 0, 'a blank policy is the documented "no section" setting')
    assert.deepEqual(tools.registered.map((t) => t.name).sort(),
      ['roster_template_list', 'roster_template_save', 'spawn_agent_role'])
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).stage, 'tools-registered')
  })
})

test('a failed section registration writes policy-failed with the error text, disposes the tools, and rethrows the same error', async () => {
  await withStatusFile(async (file) => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    apply(host.ctx, validConfig({ exposeAgentTools: true }))
    openStorage(host)
    // The real section() throws a TypeError on an invalid definition (dsh
    // system-prompt src/index.ts:546-551): the failure must name its own
    // stage, must not leave the already-registered tools behind, and must
    // stay loud.
    const boom = new TypeError('prompt section "tool:agent-roster-policy" order must be a finite number')
    const tools = makeToolsScope()
    const prompt = makePromptService({ throwing: boom })
    const scope = strictScope({ tools: tools.tools, subagents: makeSubagents(), systemPrompt: prompt.systemPrompt })
    assert.throws(() => host.injects[1].fn(scope), (error) => error === boom,
      'the same error object is rethrown')
    const record = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(record.stage, 'policy-failed', 'the failure names its stage')
    assert.equal(record.detail, String(boom), 'with the error text')
    assert.deepEqual(tools.disposed.sort(), ['roster_template_list', 'roster_template_save', 'spawn_agent_role'],
      'the tools registered before the failure are disposed — no half-registered mount')
  })
})

test('the default dispatch policy names all three tiers', () => {
  for (const tier of ['cheap', 'standard', 'high']) {
    assert.ok(DEFAULT_DISPATCH_POLICY.includes(tier), tier)
  }
  assert.equal(policySectionName, 'tool:agent-roster-policy')
})

test('the policy section is registered literal: interpolate === false', async () => {
  await withStatusFile(async () => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    // A user-typed variable-looking token: the section must carry it as
    // prose, never let the host's interpolate() throw on it.
    apply(host.ctx, validConfig({ dispatchPolicy: 'Use {{cheap}} for triage.' }))
    openStorage(host)
    const { scope, prompt } = makeToolsInjectScope()
    host.injects[1].fn(scope)
    assert.equal(prompt.sections[0].interpolate, false, 'PromptSection.interpolate false preserves literal text')
    assert.equal(prompt.sections[0].text({}), 'Use {{cheap}} for triage.')
  })
})

test('a throwing Config getter at the policy gate writes policy-failed, disposes the tools, and rethrows the same error', async () => {
  await withStatusFile(async (file) => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    const boom = new Error('config getter exploded')
    apply(host.ctx, validConfig({ dispatchPolicy: { get: () => { throw boom } } }))
    openStorage(host)
    const { scope, tools, prompt } = makeToolsInjectScope()
    assert.throws(() => host.injects[1].fn(scope), (error) => error === boom, 'the same error object is rethrown')
    const record = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(record.stage, 'policy-failed', 'the gate read is part of the policy stage, not tools-failed')
    assert.equal(record.detail, String(boom))
    assert.deepEqual(tools.disposed.sort(), ['roster_template_list', 'roster_template_save', 'spawn_agent_role'],
      'the tools registered before the gate read are disposed')
    assert.equal(prompt.sections.length, 0)
  })
})

// ---------------------------------------------------------------------------
// The roster catalog: the policy section also names the available templates
// so the lead can hand a role to spawn_agent_role before it reaches for a plain
// `subagent` call. The section text is a SYNCHRONOUS provider (dsh
// system-prompt src/index.ts:79) while store.all() is async, so the catalog
// comes from a small cache the mount refreshes in the background.
// ---------------------------------------------------------------------------

/** One template row as the store returns it. */
const templateRow = (overrides = {}) => ({
  id: 'a1b2c3d4e5', name: 'Senior Developer', description: 'Implements features.',
  prompt: 'You implement.', cheapModel: null, standardModel: { provider: 'acme', model: 'fast' },
  highTierModel: { provider: 'acme', model: 'strong', reasoningEffort: 'high' }, reuse: 'task',
  createdAt: T0, updatedAt: T0, ...overrides,
})

test('renderCatalog lists every template with its id and the tiers it configures', () => {
  const text = renderCatalog([
    templateRow(),
    templateRow({ id: 'f6e5d4c3b2', name: 'Explorer', description: '', standardModel: null, highTierModel: null,
      cheapModel: { provider: 'acme', model: 'tiny' } }),
    templateRow({ id: '0a0a0a0a0a', name: 'Reviewer', description: 'Reviews diffs.', cheapModel: null,
      standardModel: null, highTierModel: null }),
  ])
  const lines = text.split('\n')
  assert.equal(lines[0], CATALOG_HEADING)
  assert.equal(lines.length, 4, 'one heading plus one line per template')
  assert.match(lines[1], /^- Senior Developer \(a1b2c3d4e5\) — implements features\. Tiers: standard, high\./)
  assert.match(lines[2], /^- Explorer \(f6e5d4c3b2\) Tiers: cheap\./, 'an empty description leaves no dangling dash')
  assert.match(lines[3], /^- Reviewer \(0a0a0a0a0a\) — reviews diffs\. Tiers: none configured \(runs on the session model\)\./)
  for (const line of lines.slice(1)) {
    assert.doesNotMatch(line, /acme|fast|strong|tiny|high:/, 'routes stay out of the prompt: the lead names a tier, never a model (ADR-0013)')
  }
})

test('renderCatalog returns an empty string for an empty roster', () => {
  assert.equal(renderCatalog([]), '')
})

test('the policy section text appends the catalog under the policy, re-read from the cache on every call', async () => {
  await withStatusFile(async () => {
    const host = makeFakeHost()
    // The mount opens its OWN store; the service must sit on that one, as
    // the real factory does, or the writes below would not reach the cache.
    const { service } = makeRoster()
    setServiceFactoryForTests((_ctx, mountStore) => { service.store = mountStore; return service })
    let reviewer
    apply(host.ctx, validConfig({ dispatchPolicy: 'Always cheap.' }))
    openStorage(host)
    const { scope, prompt } = makeToolsInjectScope()
    // Registration is synchronous and the store read is not: read the text
    // right after the callback returns, before yielding.
    let text
    host.injects[1].fn(scope)
    text = prompt.sections[0].text
    assert.equal(text({}), 'Always cheap.', 'the first snapshot has not landed yet')
    reviewer = await service.saveTemplate({ name: 'Reviewer', description: 'Reviews diffs.', prompt: 'You review.' })
    await new Promise((resolve) => setImmediate(resolve))
    const reviewerLine = `- Reviewer (${reviewer.id}) — reviews diffs. Tiers: none configured (runs on the session model).`
    assert.equal(text({}), 'Always cheap.\n\n' + CATALOG_HEADING + '\n' + reviewerLine,
      'the first snapshot lands in the background before the lead\'s next assembly')
    // A template saved after the mount reaches the next assembly.
    const explorer = await service.saveTemplate({ name: 'Explorer', prompt: 'You explore.', cheapModel: { provider: 'acme', model: 'tiny' } })
    await new Promise((resolve) => setImmediate(resolve))
    const body = text({}).split('\n')
    assert.equal(body[0], 'Always cheap.')
    assert.equal(body[1], '', 'policy and catalog are separated by one blank line')
    assert.equal(body[2], CATALOG_HEADING)
    assert.deepEqual(body.slice(3), [reviewerLine, `- Explorer (${explorer.id}) Tiers: cheap.`])
    // And one deleted after the mount leaves it again.
    await service.deleteTemplate(explorer.id)
    await new Promise((resolve) => setImmediate(resolve))
    assert.doesNotMatch(text({}), /Explorer/)
    assert.match(text({}), /Reviewer/)
  })
})

test('a blank dispatchPolicy registers no section even when the roster has templates: the empty policy stays the "no section" switch', async () => {
  await withStatusFile(async () => {
    const host = makeFakeHost()
    const { service } = makeRoster()
    await service.saveTemplate({ name: 'Reviewer', prompt: 'You review.' })
    setServiceFactoryForTests(() => service)
    apply(host.ctx, validConfig({ dispatchPolicy: '' }))
    openStorage(host)
    const { scope, tools, prompt } = makeToolsInjectScope()
    host.injects[1].fn(scope)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(prompt.sections.length, 0, 'the catalog never overrides an explicitly empty policy')
    assert.deepEqual(tools.registered.map((t) => t.name).sort(),
      ['roster_template_list', 'roster_template_save', 'spawn_agent_role'])
  })
})

test('a failing catalog refresh keeps the policy text and never throws into prompt assembly', async () => {
  await withStatusFile(async (file) => {
    const host = makeFakeHost()
    const { service } = makeRoster()
    let store
    setServiceFactoryForTests((_ctx, mountStore) => { store = mountStore; service.store = mountStore; return service })
    apply(host.ctx, validConfig({ dispatchPolicy: 'Always cheap.' }))
    openStorage(host)
    const { scope, prompt } = makeToolsInjectScope()
    host.injects[1].fn(scope)
    await service.saveTemplate({ name: 'Reviewer', prompt: 'You review.' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.match(prompt.sections[0].text({}), /Reviewer/)
    // The next refresh fails: the last good catalog stays, the policy text is
    // untouched, and the failure is recorded rather than raised into the
    // assembler (a throwing provider would fail every lead step).
    const boom = new Error('storage backend went away')
    store.all = () => Promise.reject(boom)
    await service.saveTemplate({ name: 'Explorer', prompt: 'You explore.' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.match(prompt.sections[0].text({}), /Always cheap\./)
    assert.match(prompt.sections[0].text({}), /Reviewer/, 'the last good catalog is kept')
    assert.match(readFileSync(file, 'utf8'), /catalog-refresh-failed/, 'the failure is named in the status file')
  })
})

test('the disposer releases in reverse registration order: section, then list, save, spawn', async () => {
  await withStatusFile(async () => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    apply(host.ctx, validConfig({ exposeAgentTools: true }))
    openStorage(host)
    // One shared log records the exact release order across both services.
    const order = []
    const toolsOf = (name) => () => { order.push(name) }
    const subagents = makeSubagents()
    const scope = strictScope({
      subagents,
      tools: { register: (tool) => toolsOf(`tool:${tool.name}`) },
      systemPrompt: { section: () => toolsOf('section:policy') },
    })
    const off = host.injects[1].fn(scope)
    assert.deepEqual(order, [], 'nothing released while mounted')
    off()
    assert.deepEqual(order, [
      'section:policy',
      'tool:roster_template_list',
      'tool:roster_template_save',
      'tool:spawn_agent_role',
    ], 'newest registration first — the reverse of the order they were registered in')
  })
})

// ---------------------------------------------------------------------------
// spawn_agent_role — the single creation path (ADR-0011)
// ---------------------------------------------------------------------------

/**
 * Seed a store with one template and wire the spawn tool over it. The seed
 * goes through the REAL service's saveTemplate, so the tier fields are stored
 * by the service's own write rules.
 */
async function spawnToolHarness({ template = { name: 'Researcher', description: 'Finds sources', prompt: 'You research thoroughly.' }, subagents } = {}) {
  const { store } = makeRoster()
  const service = Object.create(RolesService.prototype)
  service.store = store
  const saved = await service.saveTemplate(template)
  const scope = makeToolsScope()
  scope.subagents = subagents ?? makeSubagents()
  registerRosterTools(scope, makeRecordingService(), { store, subagents: scope.subagents })
  return { tool: toolOf(scope, 'spawn_agent_role'), store, saved, subagents: scope.subagents }
}

test('spawn_agent_role resolves a template by exact name and creates the member', async () => {
  const ctx = await spawnToolHarness()
  const caller = { id: 'root-1', name: 'lead' }
  ctx.subagents.rootOf = () => caller
  const out = await ctx.tool.execute({ template: 'Researcher', task: 'review payments' }, { agent: caller, callId: 'c1' })
  const spec = ctx.subagents.calls.startActivation[0]
  assert.equal(spec.label, 'Researcher')
  assert.equal(spec.name, 'researcher')
  assert.equal(spec.delivery, 'parent', 'a member given a task reports its result to the lead')
  assert.equal(spec.prompt[0].text, assembleMemberOpening('researcher', 'You research thoroughly.', 'review payments'))
  assert.equal(spec.delivery, 'parent')
  const parsed = JSON.parse(out)
  assert.deepEqual(parsed, {
    name: 'researcher',
    template: 'Researcher',
    tier: 'standard',
    fallback: false,
    reused: false,
    model: null,
  }, 'standard by default, inherit reported as null, no `reason` key')
})

test('spawn_agent_role resolves a template by id and runs the member on the standard model', async () => {
  const ctx = await spawnToolHarness({
    template: { name: 'Researcher', prompt: 'You research.', standardModel: { provider: 'acme', model: 'strong' } },
  })
  const caller = { id: 'root-1', name: 'lead' }
  ctx.subagents.rootOf = () => caller
  const out = await ctx.tool.execute({ template: ctx.saved.id }, { agent: caller, callId: 'c1' })
  assert.deepEqual(ctx.subagents.calls.startActivation[0].agentOptions, { provider: 'acme', model: 'strong' })
  assert.deepEqual(JSON.parse(out), {
    name: 'researcher', template: 'Researcher', tier: 'standard', fallback: false, reused: false,
    model: { provider: 'acme', model: 'strong' },
  })
})

test('spawn_agent_role maps an unknown template to model-facing text instead of throwing', async () => {
  const ctx = await spawnToolHarness()
  const out = await ctx.tool.execute({ template: 'Nope' }, { agent: { id: 'root-1', name: 'lead' }, callId: 'c1' })
  assert.match(out, /roster call failed \(roster\/not-found\)/)
  assert.equal(ctx.subagents.calls.startActivation.length, 0, 'nothing spawned')
})

test('spawn_agent_role without a calling agent reports misuse, never throws', async () => {
  const ctx = await spawnToolHarness()
  const out = await ctx.tool.execute({ template: 'Researcher' }, { callId: 'c1' })
  assert.match(out, /requires a calling agent/)
  assert.equal(ctx.subagents.calls.startActivation.length, 0)
})

test('spawn_agent_role is not concurrency-safe; the authoring list tool is', async () => {
  const scope = makeToolsScope()
  registerRosterTools(scope, makeRecordingService(), { store: makeRoster().store, subagents: makeSubagents() })
  // A spawn mutates the tree, so it must NOT join a parallel batch (the
  // flag's real shape is a predicate — tools/index.ts).
  const spawn = toolOf(scope, 'spawn_agent_role')
  assert.equal(spawn.isConcurrencySafe === undefined || spawn.isConcurrencySafe({}) === false, true)
  assert.equal(toolOf(scope, 'roster_template_list').isConcurrencySafe({}), true)
})

// ---------------------------------------------------------------------------
// spawn_agent_role: the tier argument (ADR-0013)
// ---------------------------------------------------------------------------

/** The tier routes the fixtures use (invented provider/model ids). */
const CHEAP = { provider: 'acme', model: 'cheap' }
const STANDARD = { provider: 'acme', model: 'strong' }
const HIGH = { provider: 'acme', model: 'strong', reasoningEffort: 'max' }
/** A template with all three tiers configured. */
const tiered = () => spawnToolHarness({ template: { name: 'Researcher', prompt: 'You research.', cheapModel: CHEAP, standardModel: STANDARD, highTierModel: HIGH } })
const CALLER = { id: 'root-1', name: 'lead' }

test('spawn_agent_role has no model parameter; tier and reason are the only model inputs', () => {
  const scope = makeToolsScope()
  registerRosterTools(scope, makeRecordingService(), { store: makeRoster().store, subagents: makeSubagents() })
  const spawn = toolOf(scope, 'spawn_agent_role')
  // defineTool compiles the parameter definitions into one JSON schema
  // ({ type, properties, required }) that the tools library validates with.
  const params = spawn.parameters.properties
  assert.deepEqual(Object.keys(params), ['template', 'task', 'tier', 'reason'])
  assert.deepEqual(spawn.parameters.required, ['template'])
  assert.deepEqual(params.tier.enum, ['cheap', 'standard', 'high'])
  assert.equal(spawn.description,
    "Give a task to a team member of a configured role template, creating the member when the role has no idle one. The template carries three model tiers — cheap, standard (the default) and high; a tier the template does not configure runs on its standard model (fallback). Choose the tier by the task, following the dispatch policy in your instructions. Escalation basis: (1) every new task starts on the tier the policy assigns; (2) move one tier up only after a rework on the lower tier failed to pass; (3) a task brief that names a tier may start there. The tier follows the task, never the role. `reason` is required with tier high. Once nothing is left but waiting for members, end your turn — the runtime starts your next turn when a member settles; do not poll with wait_agent.")
})

test('spawn_agent_role tier high passes the reason-checked tier and reports it', async () => {
  const ctx = await tiered()
  ctx.subagents.rootOf = () => CALLER
  const out = await ctx.tool.execute(
    { template: ctx.saved.id, task: 'the hard part', tier: 'high', reason: '  the standard model failed rework once  ' },
    { agent: CALLER, callId: 'c1' },
  )
  assert.deepEqual(ctx.subagents.calls.startActivation[0].agentOptions,
    { provider: 'acme', model: 'strong', reasoningEffort: 'max' }, 'the member runs on the high-tier model')
  assert.deepEqual(JSON.parse(out), {
    name: 'researcher',
    template: 'Researcher',
    tier: 'high',
    fallback: false,
    reused: false,
    model: { provider: 'acme', model: 'strong', reasoningEffort: 'max' },
    reason: 'the standard model failed rework once',
  }, 'the reason is reported trimmed')
})

test('spawn_agent_role tier high without a reason is refused and spawns nothing', async () => {
  const ctx = await tiered()
  ctx.subagents.rootOf = () => CALLER
  for (const reason of [undefined, '', '   ']) {
    const args = { template: ctx.saved.id, tier: 'high', ...(reason === undefined ? {} : { reason }) }
    const out = await ctx.tool.execute(args, { agent: CALLER, callId: 'c1' })
    assert.match(out, /roster\/bad-request/, JSON.stringify(args))
  }
  assert.equal(ctx.subagents.calls.startActivation.length, 0)
})

// ---------------------------------------------------------------------------
// The tier matrix, through the REAL service, store, tools and spawn.
// ---------------------------------------------------------------------------

test('tier cheap with a cheap model runs on it: fallback false', async () => {
  const ctx = await tiered()
  ctx.subagents.rootOf = () => CALLER
  const out = await ctx.tool.execute({ template: ctx.saved.id, task: 'triage', tier: 'cheap' }, { agent: CALLER, callId: 'c1' })
  assert.deepEqual(ctx.subagents.calls.startActivation[0].agentOptions, { provider: 'acme', model: 'cheap' })
  const parsed = JSON.parse(out)
  assert.equal(parsed.tier, 'cheap')
  assert.equal(parsed.fallback, false)
  assert.deepEqual(parsed.model, CHEAP)
})

test('tier cheap without a cheap model falls back: fallback true, the standard route in model', async () => {
  const ctx = await spawnToolHarness({ template: { name: 'Researcher', prompt: 'You research.', standardModel: STANDARD } })
  ctx.subagents.rootOf = () => CALLER
  const out = await ctx.tool.execute({ template: ctx.saved.id, task: 'triage', tier: 'cheap' }, { agent: CALLER, callId: 'c1' })
  assert.deepEqual(ctx.subagents.calls.startActivation[0].agentOptions, { provider: 'acme', model: 'strong' })
  assert.deepEqual(JSON.parse(out), {
    name: 'researcher', template: 'Researcher', tier: 'cheap', fallback: true, reused: false, model: STANDARD,
  })
})

test('tier high on a template without a high-tier model falls back and logs the applied standard route', async () => {
  const ctx = await spawnToolHarness({ template: { name: 'Researcher', prompt: 'You research.', standardModel: STANDARD, cheapModel: CHEAP } })
  ctx.subagents.rootOf = () => CALLER
  const exec = { agent: { ...CALLER, session: { id: 'caller-session-1' } }, callId: 'c1' }
  const log = recordingLog(ctx.store)
  const out = await ctx.tool.execute(
    { template: ctx.saved.id, task: 'the hard part', tier: 'high', reason: 'the brief names the high tier' }, exec)
  assert.deepEqual(ctx.subagents.calls.startActivation[0].agentOptions, { provider: 'acme', model: 'strong' })
  assert.deepEqual(JSON.parse(out), {
    name: 'researcher', template: 'Researcher', tier: 'high', fallback: true, reused: false,
    model: STANDARD, reason: 'the brief names the high tier',
  })
  assert.equal(log.calls.add.length, 1, 'a requested high dispatch is recorded even on a fallback')
  assert.deepEqual(log.calls.add[0].appliedModel, STANDARD, 'appliedModel is the route the member actually runs on')
})

test('a tier outside the enum — including the former base — is rejected by the real tools library before the tool runs', async () => {
  // The REAL @deepseek-ai/dsh-tools validates arguments against the
  // parameter schema in its execute wrapper (lib/index.js:864): a value
  // outside the enum throws ToolArgsError (INVALID_ARGS) and never reaches
  // the plugin — the lead cannot name a tier of its own invention, nor the
  // retired two-tier vocabulary.
  const ctx = await tiered()
  ctx.subagents.rootOf = () => CALLER
  for (const tier of ['ultra', 'base']) {
    await assert.rejects(
      () => ctx.tool.execute({ template: ctx.saved.id, tier, reason: 'why not' }, { agent: CALLER, callId: 'c1' }),
      (error) => error?.code === 'INVALID_ARGS' && /"tier"/.test(String(error?.message)),
      `expected INVALID_ARGS for tier ${tier}`,
    )
  }
  assert.equal(ctx.subagents.calls.startActivation.length, 0)
})

test('a non-string reason is rejected by the real tools library before the tool runs', async () => {
  // Same gate as the tier case: the parameter schema types `reason` as a
  // string, so a wrong-typed one never reaches requireReason or the spawn.
  const ctx = await tiered()
  ctx.subagents.rootOf = () => CALLER
  await assert.rejects(
    () => ctx.tool.execute({ template: ctx.saved.id, tier: 'high', reason: 123 }, { agent: CALLER, callId: 'c1' }),
    (error) => error?.code === 'INVALID_ARGS' && /"reason"/.test(String(error?.message)),
    'expected INVALID_ARGS for a non-string reason',
  )
  assert.equal(ctx.subagents.calls.startActivation.length, 0)
})

// ---------------------------------------------------------------------------
// spawn_agent_role: the high-tier dispatch log (Task 1 store.log + ADR-0013)
// ---------------------------------------------------------------------------

/**
 * Wrap a harness store's `log` with a strict recording stand-in: the exact
 * same call shape as the real store handle (add/list), recording every add,
 * delegating to the real one unless told to reject.
 */
function recordingLog(store, { reject = false } = {}) {
  const calls = { add: [] }
  const real = store.log
  store.log = {
    add: async (record) => {
      calls.add.push(record)
      if (reject) throw new Error('log storage unavailable')
      return real.add(record)
    },
    list: real.list.bind(store),
  }
  return { calls }
}

test('a high-tier dispatch writes a record with the reason and session', async () => {
  const ctx = await tiered()
  ctx.subagents.rootOf = () => CALLER
  // The calling agent carries a session id, like a real exec does
  // (exec.agent.session.id) — invented id, no private detail.
  const exec = { agent: { id: 'root-1', name: 'lead', session: { id: 'caller-session-1' } }, callId: 'c1' }
  const log = recordingLog(ctx.store)
  const out = await ctx.tool.execute(
    { template: ctx.saved.id, task: 'the hard part', tier: 'high', reason: 'standard rework failed once' },
    exec,
  )
  assert.equal(log.calls.add.length, 1, 'exactly one record per successful high dispatch')
  const record = log.calls.add[0]
  assert.deepEqual(Object.keys(record).sort(),
    ['appliedModel', 'at', 'id', 'memberName', 'reason', 'sessionId', 'templateId', 'templateName'])
  assert.deepEqual(record.appliedModel, HIGH, 'appliedModel is the high-tier route the member runs on')
  assert.equal(record.sessionId, 'caller-session-1')
  assert.equal(record.templateId, ctx.saved.id)
  assert.equal(record.templateName, 'Researcher')
  assert.equal(record.memberName, 'researcher')
  assert.equal(record.reason, 'standard rework failed once')
  assert.match(record.id, /^[0-9a-f]{10}$/, 'fresh short-random hex id')
  assert.doesNotThrow(() => new Date(record.at), 'at is a parseable timestamp')
  assert.equal(JSON.parse(out).warning, undefined, 'a successful write adds no warning')
})

test('a standard dispatch writes no record', async () => {
  const ctx = await tiered()
  ctx.subagents.rootOf = () => CALLER
  const log = recordingLog(ctx.store)
  await ctx.tool.execute(
    { template: ctx.saved.id, task: 'the easy part', tier: 'standard' },
    { agent: CALLER, callId: 'c1' },
  )
  assert.equal(log.calls.add.length, 0, 'only requested high-tier dispatches are recorded')
})

test('a cheap dispatch writes no record either', async () => {
  const ctx = await tiered()
  ctx.subagents.rootOf = () => CALLER
  const log = recordingLog(ctx.store)
  await ctx.tool.execute({ template: ctx.saved.id, task: 'the small part', tier: 'cheap' }, { agent: CALLER, callId: 'c1' })
  assert.equal(log.calls.add.length, 0)
})

test('a failed record write reports a warning and keeps the result', async () => {
  const ctx = await tiered()
  ctx.subagents.rootOf = () => CALLER
  const exec = { agent: { id: 'root-1', name: 'lead', session: { id: 'caller-session-1' } }, callId: 'c1' }
  recordingLog(ctx.store, { reject: true })
  const out = await ctx.tool.execute(
    { template: ctx.saved.id, task: 'the hard part', tier: 'high', reason: 'standard rework failed once' },
    exec,
  )
  const parsed = JSON.parse(out)
  // The dispatch itself succeeded: the full result stays, the log loss is
  // reported — never swallowed, never thrown into the caller.
  assert.equal(parsed.name, 'researcher')
  assert.equal(parsed.tier, 'high')
  assert.equal(parsed.reason, 'standard rework failed once')
  assert.match(parsed.warning, /^high-tier use was not recorded \(/)
  assert.ok(parsed.warning.includes('log storage unavailable'), 'the warning carries the error detail')
})

test('roster_template_save refuses a tier model with an empty provider or model through the real service', async () => {
  // The real service over the real store: a stored ref with empty parts is
  // unusable as a route, so the write boundary rejects it instead of leaving
  // a tier that only fails at spawn time — for each of the three keys.
  const { service } = makeRoster()
  const scope = makeToolsScope()
  registerRosterTools(scope, service)
  const save = toolOf(scope, 'roster_template_save')
  for (const key of ['cheap_model', 'standard_model', 'high_tier_model']) {
    for (const value of [{ provider: '', model: 'cheap' }, { provider: 'acme', model: '' }]) {
      const out = await save.execute({ name: 'Broken', prompt: 'p', [key]: value }, EXEC)
      assert.match(out, /roster\/bad-request/, `${key} ${JSON.stringify(value)}`)
      assert.ok(out.includes('non-empty'), `${key} ${JSON.stringify(value)}: the non-empty rule is named`)
    }
  }
  assert.equal((await service.listTemplates()).length, 0)
})

test('tier standard on an inherit-standard template reports model null and leaves the log untouched', async () => {
  // cheap and high configured, standard null: the member inherits the
  // session route, no fallback is reported, and nothing is logged.
  const ctx = await spawnToolHarness({ template: { name: 'Researcher', prompt: 'You research.', cheapModel: CHEAP, highTierModel: HIGH } })
  ctx.subagents.rootOf = () => CALLER
  const log = recordingLog(ctx.store)
  const out = await ctx.tool.execute({ template: ctx.saved.id, task: 'the easy part', tier: 'standard' }, { agent: CALLER, callId: 'c1' })
  assert.equal(ctx.subagents.calls.startActivation[0].agentOptions, undefined, 'no route: the child inherits the session model')
  assert.deepEqual(JSON.parse(out), {
    name: 'researcher', template: 'Researcher', tier: 'standard', fallback: false, reused: false, model: null,
  })
  assert.equal(log.calls.add.length, 0)
  // Omitting the tier is the same standard dispatch.
  const out2 = await ctx.tool.execute({ template: ctx.saved.id }, { agent: CALLER, callId: 'c2' })
  assert.deepEqual(JSON.parse(out2), {
    name: 'researcher', template: 'Researcher', tier: 'standard', fallback: false, reused: false, model: null,
  }, 'an omitted tier is a standard dispatch')
  assert.equal(ctx.subagents.calls.startActivation.length, 2, 'a second member: the tasked one is not idle')
  assert.equal(log.calls.add.length, 0)
})

test('spawn_agent_role without a task creates a standby member that settles silently', async () => {
  const ctx = await spawnToolHarness()
  const caller = { id: 'root-1', name: 'lead' }
  ctx.subagents.rootOf = () => caller
  await ctx.tool.execute({ template: ctx.saved.id }, { agent: caller, callId: 'c1' })
  const spec = ctx.subagents.calls.startActivation[0]
  assert.equal(spec.delivery, 'caller', 'no settle notice, so an idle lead is not woken')
  assert.ok(spec.prompt[0].text.includes('No task has been assigned yet.'))
  assert.equal(spec.prompt[0].text.includes('Your first task'), false)
})

test('apply registers the /agent-role command on its own inject callback (commands + subagents)', async () => {
  await withStatusFile(async (file) => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    apply(host.ctx, validConfig({ exposeAgentTools: { get: () => true } }))
    openStorage(host)
    const callback = host.injects.find((entry) => entry.names.includes('commands'))
    assert.ok(callback, 'one callback injects the commands service')
    // The handler spawns through the runtime: `subagents` must be injected on
    // the same callback (AGENTS.md 3).
    assert.deepEqual(callback.names, ['commands', 'subagents'])
    const registered = []
    const scope = {
      subagents: makeSubagents(),
      commands: {
        register: (definition) => {
          registered.push(definition)
          return () => { registered.splice(registered.indexOf(definition), 1) }
        },
      },
    }
    const off = callback.fn(strictScope(scope))
    assert.deepEqual(registered.map((definition) => definition.name), ['agent-role'])
    assert.equal(typeof off, 'function')
    let record = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(record.stage, 'command-registered', 'the stage names what mounted')
    assert.equal(record.detail.authoring, true)
    assert.equal(record.detail.command, true)
    await off()
    assert.equal(registered.length, 0, 'the inject disposer unregisters the command')
  })
})

test('after both callbacks ran the status record names the tools and the command', async () => {
  await withStatusFile(async (file) => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    apply(host.ctx, validConfig({ exposeAgentTools: { get: () => true } }))
    openStorage(host)
    const tools = makeToolsScope()
    const prompt = makePromptService()
    const scope = strictScope({ tools: tools.tools, subagents: makeSubagents(), systemPrompt: prompt.systemPrompt, commands: { register: () => () => {} } })
    for (const callback of host.injects.filter((entry) => !entry.names.includes('storageDomain'))) callback.fn(scope)
    const record = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(record.stage, 'tools-registered')
    assert.deepEqual(record.detail, { authoring: true, command: true })
    assert.equal(prompt.sections.length, 1, 'the policy section registered once, on the tools callback')
  })
})

test('a failed command registration writes command-failed with the error text and rethrows', async () => {
  await withStatusFile(async (file) => {
    const host = makeFakeHost()
    setServiceFactoryForTests(() => makeRecordingService())
    apply(host.ctx, validConfig({ exposeAgentTools: { get: () => true } }))
    openStorage(host)
    const boom = new Error('command "roster" is already registered')
    const scope = { subagents: makeSubagents(), commands: { register: () => { throw boom } } }
    const callback = host.injects.find((entry) => entry.names.includes('commands'))
    assert.throws(() => callback.fn(strictScope(scope)), (error) => error === boom, 'contained, then rethrown loudly')
    const record = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(record.stage, 'command-failed')
    assert.equal(record.detail, String(boom))
  })
})
