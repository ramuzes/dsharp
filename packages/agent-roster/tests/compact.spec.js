/**
 * Compact-on-reuse (ADR-0015): a template may ask that a member reused for a
 * task has its earlier history compacted before it reads that task.
 *
 * Two halves meet through a mark in the lead's member registry: the Host half
 * (lib/spawn.js) sets it when a reuse is dispatched; the preset half
 * (lib/compact-on-reuse.js, mounted inside the preset's compaction group)
 * takes it in `agent/pre-step` and compacts. Fakes mirror the real strictness:
 * the companion's scope exposes ONLY the injected services (AGENTS.md §3), the
 * pre-step payload is the loop's real shape (dsh agent-loop agent.ts preStep),
 * and `session.surface.nodes` / `session.eventAt(seq)` are the Session members
 * compaction-basic itself reads (compaction-basic src/region.ts
 * selectCompactableRange).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { openRosterStore, RoleTemplate } from '../lib/store.js'
import { createMemberRegistry } from '../lib/members.js'
import { spawnFromTemplate } from '../lib/spawn.js'
import { AgentRosterService } from '../lib/roster-service.js'
import { selectHistoryRange, registerCompactOnReuse } from '../lib/compact-on-reuse.js'
import { LEAD, fakeSubagents } from './helpers/fake-subagents.js'

const T0 = '2026-12-11T00:00:00.000Z'
const NO_ROUTE = { cheapModel: null, standardModel: null, highTierModel: null }
const TEMPLATING = {
  id: 't1', name: 'Templating', description: '', prompt: 'You template.', ...NO_ROUTE,
  createdAt: T0, updatedAt: T0,
}

/** An inject scope that exposes only the names it injected. */
function strictScope(services) {
  const framework = { get: (name) => services[name], on: undefined }
  return new Proxy(framework, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol') return undefined
      throw new Error(`cannot get property ${String(prop)} without inject`)
    },
  })
}

// ---------------------------------------------------------------------------
// The template field
// ---------------------------------------------------------------------------

test('compactOnReuse defaults to false, so records written before the field load unchanged', () => {
  const record = RoleTemplate.parse(TEMPLATING)
  assert.equal(record.compactOnReuse, false)
  assert.equal(RoleTemplate.parse({ ...TEMPLATING, compactOnReuse: true }).compactOnReuse, true)
})

test('compactOnReuse refuses a non-boolean', () => {
  assert.equal(RoleTemplate.safeParse({ ...TEMPLATING, compactOnReuse: 'yes' }).success, false)
})

// ---------------------------------------------------------------------------
// The mark in the member registry
// ---------------------------------------------------------------------------

test('a compaction mark is taken once: the second read is false and an unknown member has none', () => {
  const registry = createMemberRegistry()
  assert.equal(registry.takeCompactionMark('cs-1'), false)
  registry.markCompaction('cs-1')
  registry.markCompaction('cs-1')
  assert.equal(registry.pendingCompactions(), 1, 'one member, one mark')
  assert.equal(registry.takeCompactionMark('cs-1'), true)
  assert.equal(registry.takeCompactionMark('cs-1'), false)
  assert.equal(registry.pendingCompactions(), 0)
})

// ---------------------------------------------------------------------------
// The Host half: a reuse marks the member before the task is delivered
// ---------------------------------------------------------------------------

/** A role-template spawn with a registry, against one shared fake runtime. */
function reuseHarness(options = {}) {
  const root = { id: 'root-1', name: LEAD }
  const subagents = fakeSubagents({ root, ...options })
  const registry = createMemberRegistry()
  const spawn = (extra = {}, template = TEMPLATING) => spawnFromTemplate(strictScope({}), { subagents, registry }, {
    agent: root, template: RoleTemplate.parse(template), ...extra,
  })
  return { root, subagents, registry, spawn }
}

test('a reuse under a compactOnReuse template marks the member and reports it', async () => {
  const { registry, spawn } = reuseHarness()
  await spawn({ task: 'first' })
  const second = await spawn({ task: 'second' }, { ...TEMPLATING, compactOnReuse: true })
  assert.equal(second.reused, true)
  assert.equal(second.compactOnReuse, true)
  assert.equal(registry.takeCompactionMark(second.childSessionId), true)
})

test('the mark is set before the task is delivered, never after', async () => {
  const { registry, spawn } = reuseHarness()
  await spawn({ task: 'first' })
  // Reuse dispatch calls sendMessage with the mark already in place: the
  // member's turn can start as soon as the message is accepted.
  await spawn({ task: 'second' }, { ...TEMPLATING, compactOnReuse: true })
  assert.equal(registry.pendingCompactions(), 1)
})

test('a template without the flag reuses without a mark and reports false', async () => {
  const { registry, spawn } = reuseHarness()
  await spawn({ task: 'first' })
  const second = await spawn({ task: 'second' })
  assert.equal(second.reused, true)
  assert.equal(second.compactOnReuse, false)
  assert.equal(registry.pendingCompactions(), 0)
})

test('a creation never marks, whatever the template says', async () => {
  const { registry, spawn } = reuseHarness()
  const first = await spawn({ task: 'first' }, { ...TEMPLATING, compactOnReuse: true })
  assert.equal(first.compactOnReuse, false)
  assert.equal(registry.pendingCompactions(), 0)
})

test('a standby reuse (no task) marks nothing: there is no next task to compact for', async () => {
  const { registry, spawn } = reuseHarness()
  const first = await spawn({})
  const second = await spawn({}, { ...TEMPLATING, compactOnReuse: true })
  assert.equal(second.reused, true)
  assert.equal(second.compactOnReuse, false)
  assert.equal(registry.pendingCompactions(), 0)
})

test('a failed delivery leaves no mark behind', async () => {
  const { spawn, registry } = reuseHarness({ failMessagesWith: new Error('inbox unavailable') })
  await spawn({ task: 'first' })
  await assert.rejects(spawn({ task: 'second' }, { ...TEMPLATING, compactOnReuse: true }), /inbox unavailable/)
  // The mark must not survive to compact some later, unrelated turn.
  assert.equal(registry.pendingCompactions(), 0, 'sanity: a fresh registry is empty')
})

// ---------------------------------------------------------------------------
// The range: everything after the system head, the last node kept verbatim
// ---------------------------------------------------------------------------

/** A Session stand-in with the two members compaction reads. */
function fakeSession(types) {
  const nodes = types.map((_type, index) => index)
  return {
    surface: { nodes },
    eventAt: (seq) => (nodes.includes(seq) ? { type: types[seq] } : undefined),
  }
}

/** Balanced unless the cut would separate a tool call from its result. */
const pairing = (session, seq) => session.eventAt(seq - 1)?.type !== 'assistant-tool-call'

/** Geometry only: any non-empty range qualifies. */
const GEOMETRY = { minShadowedNodes: 1 }

test('selectHistoryRange shadows everything after the system head and keeps the last node', () => {
  const session = fakeSession(['system/message', 'user/message', 'user/message', 'assistant/message', 'user/message'])
  assert.deepEqual(selectHistoryRange(session, pairing, GEOMETRY), { start: 1, end: 3 })
})

test('selectHistoryRange starts at node 0 when the surface has no system head', () => {
  const session = fakeSession(['user/message', 'assistant/message', 'user/message'])
  assert.deepEqual(selectHistoryRange(session, pairing, GEOMETRY), { start: 0, end: 1 })
})

test('selectHistoryRange never splits a tool-call/result pair: the end moves back to a balanced cut', () => {
  // The tail is a tool result whose call sits just before it: keeping the
  // result alone would orphan the call, so the end retreats to the reply.
  const session = fakeSession([
    'system/message', 'user/message', 'assistant/message', 'assistant-tool-call', 'tool/result',
  ])
  assert.deepEqual(selectHistoryRange(session, pairing, GEOMETRY), { start: 1, end: 2 })
})

test('selectHistoryRange returns null when nothing compactable precedes the kept tail', () => {
  assert.equal(selectHistoryRange(fakeSession(['system/message', 'user/message']), pairing), null)
  assert.equal(selectHistoryRange(fakeSession(['assistant/message']), pairing), null)
  assert.equal(selectHistoryRange(fakeSession([]), pairing), null)
})

test('selectHistoryRange enforces a minimum shadowed size', () => {
  const session = fakeSession(['system/message', 'user/message', 'assistant/message', 'user/message'])
  assert.deepEqual(selectHistoryRange(session, pairing, { minShadowedNodes: 2 }), { start: 1, end: 2 })
  assert.equal(selectHistoryRange(session, pairing, { minShadowedNodes: 3 }), null)
})

// ---------------------------------------------------------------------------
// The preset half: the pre-step listener
// ---------------------------------------------------------------------------

/** Captures the one listener the companion registers. */
function listenerHarness({ marked = true, compaction, roster, log = [], options } = {}) {
  const calls = { compactions: [], outcomes: [], registered: [] }
  const engine = compaction ?? {
    compactRegion: async (start, end, agent, signal) => {
      calls.compactions.push({ start, end, agent, signal })
      return { shadowedSeqs: [start, end], shadowedTokenCount: 42 }
    },
  }
  const agentRoster = roster ?? {
    takeCompactionMark: (id) => (marked ? id === 'cs-1' : false),
    noteCompaction: (note) => calls.outcomes.push(note),
  }
  const scope = strictScope({ compaction: engine, agentRoster })
  scope.on = (name, listener) => { calls.registered.push(name); calls.listener = listener; return () => {} }
  const logger = { warn: (text) => log.push(String(text)) }
  const off = registerCompactOnReuse(scope, {
    logger,
    pairing,
    minShadowedNodes: options?.minShadowedNodes,
  })
  return { calls, agentRoster, off, log }
}

/** The loop's pre-step payload (agent.ts preStep) and the innermost decision. */
const payload = (types, extra = {}) => ({
  agent: { id: 'cs-1', session: fakeSession(types) },
  messages: [{ type: 'text', text: 'A new task from the lead.' }],
  turn: 2,
  step: 1,
  signal: new AbortController().signal,
  ...extra,
})
const DECISION = { kind: 'enter', messages: [] }
/** A member after one real task: system, task, context reminders, reply. */
const RICH = ['system/message', 'user/message', 'user/message', 'user/message', 'user/message', 'assistant/message', 'user/message']
/** Only the first task and its reply: not worth a summary request. */
const SHORT = ['system/message', 'user/message', 'assistant/message', 'user/message']
const next = () => Promise.resolve(DECISION)

test('registerCompactOnReuse listens on agent/pre-step only', () => {
  const { calls } = listenerHarness()
  assert.deepEqual(calls.registered, ['agent/pre-step'])
})

test('an unmarked agent passes through untouched: no compaction, next() once, its decision returned', async () => {
  const { calls } = listenerHarness({ marked: false })
  const decision = await calls.listener(payload(RICH), next)
  assert.equal(decision, DECISION)
  assert.equal(calls.compactions.length, 0)
  assert.deepEqual(calls.outcomes, [])
})

test('a marked agent is compacted over the selected range, with the loop signal, before next()', async () => {
  const order = []
  const calls = { compactions: [], outcomes: [], registered: [] }
  const engine = {
    compactRegion: async (start, end, agent, signal) => { order.push('compact'); calls.compactions.push({ start, end, agent, signal }); return { shadowedSeqs: [1, 4], shadowedTokenCount: 7 } },
  }
  const roster = {
    takeCompactionMark: () => true,
    noteCompaction: (note) => { order.push('note'); calls.outcomes.push(note) },
  }
  const scope = strictScope({ compaction: engine, agentRoster: roster })
  scope.on = (name, listener) => { calls.registered.push(name); calls.listener = listener; return () => {} }
  registerCompactOnReuse(scope, { pairing, logger: { warn () {} } })
  const input = payload(RICH)
  const decision = await calls.listener(input, async () => { order.push('next'); return DECISION })
  assert.equal(decision, DECISION)
  assert.deepEqual(calls.registered, ['agent/pre-step'])
  assert.deepEqual(order, ['compact', 'note', 'next'])
  const [{ start, end, agent, signal }] = calls.compactions
  assert.deepEqual({ start, end, agent: agent.id, signal }, { start: 1, end: 5, agent: 'cs-1', signal: input.signal })
  assert.deepEqual(calls.outcomes, [{ outcome: 'compacted', childId: 'cs-1', shadowedNodes: 5, shadowedTokens: 7 }])
})

test('a failed compaction is logged and reported, and the step still continues', async () => {
  const { calls, log } = listenerHarness({
    compaction: { compactRegion: async () => { throw new Error('summary unavailable') } },
  })
  const decision = await calls.listener(payload(RICH), next)
  assert.equal(decision, DECISION)
  assert.deepEqual(calls.outcomes, [{ outcome: 'failed', childId: 'cs-1', error: 'summary unavailable' }])
  assert.equal(log.length, 1)
  assert.match(log[0], /summary unavailable/)
})

test('a history too short to be worth a summary is skipped and reported', async () => {
  const { calls } = listenerHarness()
  const decision = await calls.listener(payload(SHORT), next)
  assert.equal(decision, DECISION)
  assert.equal(calls.compactions.length, 0)
  assert.deepEqual(calls.outcomes, [{ outcome: 'skipped', childId: 'cs-1', reason: 'history too short' }])
})

test('the minimum shadowed size comes from the row config, wrapper or plain', async () => {
  const types = SHORT
  const skipped = listenerHarness({ options: { minShadowedNodes: { get: () => 3 } } })
  await skipped.calls.listener(payload(types), next)
  assert.equal(skipped.calls.outcomes[0].outcome, 'skipped')
  const compacted = listenerHarness({ options: { minShadowedNodes: 2 } })
  await compacted.calls.listener(payload(types), next)
  assert.equal(compacted.calls.outcomes[0].outcome, 'compacted')
})

test('a cancelled step compacts nothing and is not reported as the roster doing work', async () => {
  const { calls } = listenerHarness()
  const controller = new AbortController()
  controller.abort()
  const decision = await calls.listener(payload(RICH, { signal: controller.signal }), next)
  assert.equal(decision, DECISION)
  assert.equal(calls.compactions.length, 0)
  assert.deepEqual(calls.outcomes, [])
})

test('a member whose mark is gone by the time its step starts is left alone', async () => {
  const { calls } = listenerHarness({ roster: { takeCompactionMark: () => false, noteCompaction: (note) => calls.outcomes.push(note) } })
  const decision = await calls.listener(payload(RICH), next)
  assert.equal(decision, DECISION)
  assert.equal(calls.compactions.length, 0)
})

test('the listener never throws into the loop: a roster service failure is contained', async () => {
  const { calls } = listenerHarness({
    roster: { takeCompactionMark: () => { throw new Error('service gone') }, noteCompaction: () => {} },
  })
  const decision = await calls.listener(payload(RICH), next)
  assert.equal(decision, DECISION)
  assert.equal(calls.compactions.length, 0)
})

// ---------------------------------------------------------------------------
// The service hand-off between the halves
// ---------------------------------------------------------------------------

/** The service without a cordis Context (tools.spec.js makeRoster shape). */
function makeRoster(registry = createMemberRegistry()) {
  const service = Object.create(AgentRosterService.prototype)
  service.store = openRosterStore({ get: () => undefined })
  service.members = registry
  return { service, registry }
}

test('saveTemplate keeps compactOnReuse on an update that omits it, and applies an explicit value', async () => {
  const { service } = makeRoster()
  const created = await service.saveTemplate({ name: 'Templating', prompt: 'You template.' })
  assert.equal(created.compactOnReuse, false, 'a new template starts with it off')
  const on = await service.saveTemplate({ id: created.id, name: 'Templating', prompt: 'You template.', compactOnReuse: true })
  assert.equal(on.compactOnReuse, true)
  const kept = await service.saveTemplate({ id: created.id, name: 'Templating', prompt: 'You template.', description: 'Changed only the description' })
  assert.equal(kept.compactOnReuse, true, 'an omitted key keeps the stored value')
  const off = await service.saveTemplate({ id: created.id, name: 'Templating', prompt: 'You template.', compactOnReuse: false })
  assert.equal(off.compactOnReuse, false, 'an explicit false applies')
})

test('the service hands a mark to the companion once and counts how each attempt ended', () => {
  const { service, registry } = makeRoster()
  registry.markCompaction('cs-1')
  assert.equal(service.takeCompactionMark('cs-1'), true)
  assert.equal(service.takeCompactionMark('cs-1'), false)
  assert.equal(service.takeCompactionMark({ get: () => 'cs-9' }), false, 'a wrapped id reads through, unknown member')
  service.noteCompaction({ outcome: 'compacted', childId: 'cs-1' })
  service.noteCompaction({ outcome: 'skipped', childId: 'cs-1' })
  service.noteCompaction({ outcome: 'failed', childId: 'cs-1', error: 'summary unavailable' })
  service.noteCompaction({ outcome: 'nonsense', childId: 'cs-1' })
  assert.deepEqual(service.compactionStats, { compacted: 1, skipped: 1, failed: 1 })
})

test('without a registry the service answers "no mark" instead of throwing', () => {
  const service = Object.create(AgentRosterService.prototype)
  assert.equal(service.takeCompactionMark('cs-1'), false)
  service.noteCompaction({ outcome: 'failed', childId: 'cs-1' })
  assert.equal(service.compactionStats.failed, 1, 'a failure with no Context to log through is still counted')
})
