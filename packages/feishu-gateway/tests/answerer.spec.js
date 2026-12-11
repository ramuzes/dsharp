// tests/answerer.spec.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { GatewayAnswerer, chatForAgent } from '../lib/answerer.js'

function makeAnswerer({ maxPending } = {}) {
  const sent = []
  const debug = []
  const lark = {
    sendText: async (c, t) => sent.push({ type: 'text', text: t }),
    sendJson: async (c, mt, content) => sent.push({ type: mt, content }),
  }
  let n = 0
  const answerer = new GatewayAnswerer({
    lark, config: {}, logger: { debug: m => debug.push(m), warn: () => {} },
    makeActionId: () => `act_${++n}`,
    // The load-bearing routing path: the host exposes no
    // session.lastUserSource(); our own router bindings map sessionId → chatId.
    // Agent-shaped contract: routing sees the requesting agent, not a bare id
    // (subagent ancestry lives in chatForAgent, tested below).
    resolveChat: agent => (agent?.session?.id === 's1' ? 'oc_1' : undefined),
    ...(maxPending === undefined ? {} : { maxPending }),
  })
  return { answerer, sent, debug }
}

function feishuRequest(questions) {
  return {
    questions,
    wait: { callId: 'call_1', timed: true },
    agent: { session: { id: 's1' } },
  }
}

test('routes questions without any host source field via resolveChat (binding lookup)', async () => {
  const { answerer, sent } = makeAnswerer()
  const request = feishuRequest([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }])
  const answerPromise = answerer.handleUserQuestions(request, async () => { throw new Error('must not delegate') })
  await Promise.resolve()
  assert.ok(sent.some(s => s.type === 'interactive' && /Proceed\?/.test(JSON.stringify(s.content))), 'card went to the bound chat')
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'answer', questionId: 'q1', choice: 0 } })
  assert.deepEqual((await answerPromise).answers, [{ id: 'q1', selected: ['Yes'] }])
})

test('approvals without any host source field also route via resolveChat', async () => {
  const { answerer, sent } = makeAnswerer()
  const request = { reason: 'rm -rf', agent: { session: { id: 's1' } } }
  const outcomePromise = answerer.handleApproval(request, async () => { throw new Error('must not delegate') })
  await Promise.resolve()
  assert.ok(sent.some(s => /允许一次/.test(JSON.stringify(s.content))))
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'approval', outcome: 'deny' } })
  assert.equal(await outcomePromise, 'rejected')
})

test('routes feishu-origin questions to a card and resolves on click', async () => {
  const { answerer, sent } = makeAnswerer()
  let resolvedByNext = false
  const answerPromise = answerer.handleUserQuestions(feishuRequest([{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }]), async () => { resolvedByNext = true })
  await Promise.resolve()
  assert.equal(resolvedByNext, false, 'did not delegate to next')
  assert.ok(sent.some(s => s.type === 'interactive' && /Proceed\?/.test(JSON.stringify(s.content))))
  // user clicks Yes (choice 0)
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'answer', questionId: 'q1', choice: 0 } })
  const answer = await answerPromise
  // DSH AskUserQuestionAnswerItem field names: { id, selected }
  assert.deepEqual(answer.answers, [{ id: 'q1', selected: ['Yes'] }])
})

test('non-feishu sessions delegate via next()', async () => {
  const { answerer, sent } = makeAnswerer()
  // s9 has no router binding: must delegate
  const request = { questions: [{ id: 'q1', question: 'x', options: [{ label: 'A' }] }], agent: { session: { id: 's9' } } }
  const result = await answerer.handleUserQuestions(request, async () => 'delegated')
  assert.equal(result, 'delegated')
  assert.equal(sent.length, 0)
})

test('multi-question and open questions delegate — a partial card answer would be refused whole', async () => {
  const { answerer, sent } = makeAnswerer()
  // Bound session, but TWO questions: v1 cards cannot answer the full batch.
  const multi = await answerer.handleUserQuestions(feishuRequest([
    { id: 'q1', question: 'a?', options: [{ label: 'A' }] },
    { id: 'q2', question: 'b?', options: [{ label: 'B' }] },
  ]), async () => 'delegated')
  assert.equal(multi, 'delegated', 'multi-question requests are delegated to the Web UI')
  // Open question (no options): buttons cannot express a free-text answer.
  const open = await answerer.handleUserQuestions(feishuRequest([
    { id: 'q1', question: 'name?', options: [] },
  ]), async () => 'delegated')
  assert.equal(open, 'delegated')
  assert.equal(sent.length, 0, 'no card sent for either')
})

test('late answer after window close goes through userQuestions.answer', async () => {
  const { answerer } = makeAnswerer()
  const answered = []
  answerer.setUserQuestionsService({ answer: async (agent, callId, ans) => answered.push({ callId, ans }) })
  const request = feishuRequest([{ id: 'q1', question: 'x', options: [{ label: 'A' }] }])
  // window already closed: the waterfall promise rejected with timeout earlier;
  // simulate by marking the pending entry dead
  const p = answerer.handleUserQuestions(request, async () => { throw new Error('timeout') })
  await Promise.resolve()
  answerer.killPending('act_1') // test seam: the timed window expired
  await assert.rejects(p)
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'answer', questionId: 'q1', choice: 0 } })
  assert.equal(answered.length, 1)
  assert.equal(answered[0].callId, 'call_1')
  // the late-answer batch must also use DSH field names: { id, selected }
  assert.deepEqual(answered[0].ans.answers, [{ id: 'q1', selected: ['A'] }])
})

test('approval card values map to DSH ApprovalOutcome vocabulary', async () => {
  const { answerer, sent } = makeAnswerer()
  // displayReason (zh) wins over the raw reason — the localized presentation
  // the host supplies (user-approval/src/types.ts; there is no `prompt` field).
  const request = { reason: 'rm -rf (en)', displayReason: { en: 'rm -rf (en)', zh: '删除文件' }, agent: { session: { id: 's1' } } }
  const outcomePromise = answerer.handleApproval(request, async () => 'delegated')
  await Promise.resolve()
  assert.ok(sent.some(s => /允许一次/.test(JSON.stringify(s.content))) && sent.some(s => /删除文件/.test(JSON.stringify(s.content))), 'card carries the localized zh displayReason')
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'approval', outcome: 'allow-once' } })
  // The approval waterfall answerer returns the ApprovalOutcome string itself.
  assert.equal(await outcomePromise, 'allowed-once')
})

test('approval clicks outside the card vocabulary are ignored with a debug log', async () => {
  const { answerer, debug } = makeAnswerer()
  const request = { reason: 'rm -rf', agent: { session: { id: 's1' } } }
  const outcomePromise = answerer.handleApproval(request, async () => 'delegated')
  await Promise.resolve()
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'approval', outcome: 'bogus' } })
  assert.equal(debug.length, 1, 'bogus approval outcome logged at debug')
  // still pending: the entry was not consumed by the invalid click
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'approval', outcome: 'deny' } })
  assert.equal(await outcomePromise, 'rejected')
})

test('late approval click is dropped with a debug log', async () => {
  const { answerer, debug } = makeAnswerer()
  const request = { reason: 'rm -rf', agent: { session: { id: 's1' } } }
  const p = answerer.handleApproval(request, async () => 'delegated')
  await Promise.resolve()
  answerer.killPending('act_1')
  await p // resolves timedOut -> next() -> 'delegated'
  assert.equal(answerer.pending.has('act_1'), true, 'dead entry kept for late-click logging')
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'approval', outcome: 'allow-once' } })
  assert.equal(debug.length, 1, 'late approval click logged at debug')
  assert.equal(answerer.pending.has('act_1'), false, 'late click evicts the entry')
})

test('pending map evicts oldest dead entries at the cap', async () => {
  const { answerer } = makeAnswerer({ maxPending: 2 })
  const p1 = answerer.roundTrip('oc_1', 'act_1', 'question', feishuRequest([{ id: 'q1', question: 'a', options: [{ label: 'A' }] }]), {})
  const p2 = answerer.roundTrip('oc_1', 'act_2', 'question', feishuRequest([{ id: 'q2', question: 'b', options: [{ label: 'B' }] }]), {})
  await Promise.resolve()
  answerer.killPending('act_1')
  answerer.killPending('act_2')
  await p1; await p2
  assert.equal(answerer.pending.size, 2)
  // third round-trip: at cap, the oldest dead entry (act_1) must be evicted
  const p3 = answerer.roundTrip('oc_1', 'act_3', 'question', feishuRequest([{ id: 'q3', question: 'c', options: [{ label: 'C' }] }]), {})
  await Promise.resolve()
  assert.equal(answerer.pending.has('act_1'), false, 'oldest dead entry evicted')
  assert.equal(answerer.pending.has('act_2'), true)
  assert.equal(answerer.pending.has('act_3'), true)
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_3', kind: 'answer', questionId: 'q3', choice: 0 } })
})

test('aborting request.signal marks the pending entry dead and late clicks route to userQuestions.answer', async () => {
  const { answerer, sent } = makeAnswerer()
  const answered = []
  answerer.setUserQuestionsService({ answer: async (agent, callId, ans) => answered.push({ callId, ans }) })
  const controller = new AbortController()
  const request = feishuRequest([{ id: 'q1', question: 'x', options: [{ label: 'A' }] }])
  request.signal = controller.signal
  const p = answerer.roundTrip('oc_1', 'act_1', 'question', request, {})
  await Promise.resolve()
  controller.abort() // the turn's cancellation signal fired — production killPending seam
  assert.deepEqual(await p, { timedOut: true })
  // a late click must now route to the fake service instead of the waterfall
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'answer', questionId: 'q1', choice: 0 } })
  assert.equal(answered.length, 1)
  assert.equal(answered[0].callId, 'call_1')
  assert.deepEqual(answered[0].ans.answers, [{ id: 'q1', selected: ['A'] }])
})

test('abort listener cleanup: aborting after the entry resolved does not throw', async () => {
  const { answerer } = makeAnswerer()
  const controller = new AbortController()
  const request = feishuRequest([{ id: 'q1', question: 'x', options: [{ label: 'A' }] }])
  request.signal = controller.signal
  const p = answerer.roundTrip('oc_1', 'act_1', 'question', request, {})
  await Promise.resolve()
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'answer', questionId: 'q1', choice: 0 } })
  assert.deepEqual(await p, { value: { actionId: 'act_1', kind: 'answer', questionId: 'q1', choice: 0 }, timedOut: false })
  // entry already resolved and deleted: the stale abort must be a safe no-op
  assert.doesNotThrow(() => controller.abort())
  assert.equal(answerer.pending.has('act_1'), false)
})

test('multi-question late click does not call userQuestions.answer and sends a friendly text', async () => {
  const { answerer, sent, debug } = makeAnswerer()
  const answered = []
  answerer.setUserQuestionsService({ answer: async (...args) => answered.push(args) })
  const controller = new AbortController()
  const request = feishuRequest([
    { id: 'q1', question: 'a', options: [{ label: 'A' }] },
    { id: 'q2', question: 'b', options: [{ label: 'B' }] },
  ])
  request.signal = controller.signal
  const p = answerer.roundTrip('oc_1', 'act_1', 'question', request, {})
  await Promise.resolve()
  controller.abort()
  await p
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'answer', questionId: 'q1', choice: 0 } })
  assert.equal(answered.length, 0, 'userQuestions.answer must not be called for multi-question cards')
  assert.ok(debug.some(m => /multi-question/i.test(m)), 'drop is logged')
  assert.ok(sent.some(s => s.type === 'text' && /过期|重新/.test(s.text)), 'friendly chat message sent')
  assert.equal(answerer.pending.has('act_1'), false, 'entry evicted')
})

test('unknown action ids are ignored', async () => {
  const { answerer } = makeAnswerer()
  assert.equal(await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'nope', kind: 'answer', choice: 0 } }), undefined)
})


test('chatForAgent: a subagent approval routes to the chat bound to its root (durable parentSession chain)', () => {
  const router = { chatForSession: id => (id === 'lead' ? 'oc_1' : undefined) }
  // Real shapes: SessionHeader.parentSession names the parent; `agents.get(id)` is the live registry read.
  const lead = { session: { id: 'lead', header: {} } }
  const mid = { session: { id: 'mid', header: { parentSession: 'lead' } } }
  const leaf = { session: { id: 'leaf', header: { parentSession: 'mid' } } }
  const agents = { get: id => [lead, mid, leaf].find(a => a.session.id === id) }
  assert.equal(chatForAgent(leaf, router, agents), 'oc_1', 'two hops up the ancestry chain reaches the bound lead')
  assert.equal(chatForAgent(mid, router, agents), 'oc_1')
  assert.equal(chatForAgent(lead, router, agents), 'oc_1', 'direct match short-circuits')
  assert.equal(chatForAgent({ session: { id: 'other', header: { parentSession: 'stranger' } } }, router, agents), undefined, 'unrelated agent stays unrouted')
  assert.equal(chatForAgent(undefined, router, agents), undefined)
  assert.equal(chatForAgent(leaf, router, undefined), undefined, 'no registry: no ancestry walk')
  assert.equal(chatForAgent(leaf, router, { list: () => [lead, mid, leaf], isOwnedBy: () => true }), undefined, 'isOwnedBy no longer exists in dsh 0.2.3 and is not consulted')
  // A cold (not live) ancestor ends the walk; a cyclic chain terminates.
  assert.equal(chatForAgent({ session: { id: 'x', header: { parentSession: 'cold' } } }, router, agents), undefined)
  const cyc = { get: id => ({ session: { id, header: { parentSession: id === 'a' ? 'b' : 'a' } } }) }
  assert.equal(chatForAgent({ session: { id: 'a', header: { parentSession: 'b' } } }, router, cyc), undefined)
})

test('approvals raised by a subagent reach the bound chat through the ancestry resolver', async () => {
  const router = { chatForSession: id => (id === 'lead' ? 'oc_1' : undefined) }
  const lead = { session: { id: 'lead', header: {} } }
  const sub = { session: { id: 'sub', header: { parentSession: 'lead' } } }
  const agents = { get: id => [lead, sub].find(a => a.session.id === id) }
  const sent = []
  let n = 0
  const answerer = new GatewayAnswerer({
    lark: { sendText: async () => {}, sendJson: async (c, mt, content) => sent.push(content) },
    config: {}, logger: { debug: () => {}, warn: () => {} },
    makeActionId: () => `act_${++n}`,
    resolveChat: agent => chatForAgent(agent, router, agents),
  })
  const outcomePromise = answerer.handleApproval({ reason: 'rm -rf', agent: sub }, async () => { throw new Error('must not delegate') })
  await Promise.resolve()
  assert.ok(sent.length === 1, 'approval card sent to the lead-bound chat')
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'approval', outcome: 'deny' } })
  assert.equal(await outcomePromise, 'rejected')
})

// REGRESSION (2026-12-10 outage): runs the REAL cordis the host runs
// (devDependency pinned to the host's build) + dsh-scope, mounts the
// answerer the way index.js does (inside a plugin fiber, NO `root` inject —
// nothing provides it), and dispatches the way user-approval does (scoped
// waterfall from another fiber). `ctx.root` threw on the host's cordis and
// aborted the boot effect; the fake-based suite could not see it.
test('REAL cordis: attach() registers on the symbol-keyed root and receives a scoped waterfall', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const scope = await import('/home/ramuz/deepseek-harness/packages/core/scope/lib/index.js').catch(() => undefined)
  const scopeTarget = scope?.scopeTarget ?? ((base) => base)
  const root = new Context()
  const agent = { session: { id: 's1' }, status: 'idle' }
  const sent = []
  let n = 0
  let attachError
  let answerer
  await root.plugin({
    name: 'fake-gateway-fiber',
    apply(ctx) {
      // Strictness the old fake lacked: there is no string `root` property.
      assert.equal(Object.hasOwn(ctx, 'root'), false)
      answerer = new GatewayAnswerer({
        lark: { sendText: async () => true, sendJson: async (c, mt, content) => { sent.push(content); return true } },
        config: {}, logger: { debug: () => {}, warn: () => {} },
        makeActionId: () => `act_${++n}`,
        resolveChat: cand => (cand?.session?.id === 's1' ? 'oc_1' : undefined),
      })
      try { answerer.attach(ctx) } catch (error) { attachError = error }
    },
  })
  assert.equal(attachError, undefined, `attach must not throw on the host's cordis: ${attachError}`)
  let outcome
  // The dispatching fiber is NOT awaited: its waterfall parks on the
  // answerer's round trip until the card is answered, so awaiting the plugin
  // would await the click. The test settles through the card action instead.
  void root.plugin({
    name: 'fake-user-approval-fiber',
    apply: (ctx) => {
      outcome = ctx.waterfall(scopeTarget(agent, agent), 'approval/request', { agent, reason: 'rm -rf' }, () => 'unavailable')
    },
  })
  for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise(r => setImmediate(r))
  assert.equal(sent.length, 1, `approval card sent through the REAL dispatch (sent=${sent.length})`)
  assert.notEqual(outcome, undefined, 'the scoped waterfall reached the plugin-fiber listener')
  // Answer through the card: the REAL dispatch then resolves to the outcome.
  await answerer.handleCardAction({ kind: 'card-action', chatId: 'oc_1', value: { actionId: 'act_1', kind: 'approval', outcome: 'deny' } })
  assert.equal(await outcome, 'rejected')
  await root.fiber.dispose()
})
