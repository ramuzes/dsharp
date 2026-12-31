// tests/driver.spec.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { GatewayDriver, lastAssistantText } from '../lib/driver.js'
import { BindingRouter } from '../lib/router.js'
import { bindingPathOf } from '../lib/workspace-path.js'

/**
 * Minimal fake of the REAL host surface the driver consumes. Shapes follow
 * the checkout sources: Agent.followup/steer(input: UserMessage) (agent-loop
 * src/agent.ts), Agent.cancel(cause, options?), Session.deriveMessages(),
 * Session.requestHeader(), ctx.sessionTitle.get(session) (session-title
 * src/index.ts), ctx.workspaceChanges.diff(sessionId, seq, index) and
 * .summary(sessionId, seq) (workspace-changes src/types.ts).
 */
function makeCtx() {
  const agents = new Map()
  const createdWith = []
  const prompts = []
  const cancels = []
  // Mirrors the DSH 0.4 record (packages/workspace/workspace/src/types.ts): a
  // workspace names its default environment and has NO `path`. `dir` is the
  // fake environment's own data, read through `environments.mainDirectory`.
  const workspaces = [
    { id: 'w1', title: 'demo', defaultEnvironmentId: 'env-w1', dir: '/tmp/demo', sessionIds: ['session-old', 'session-mid', 'session-new'] },
    { id: 'w2', title: 'site', defaultEnvironmentId: 'env-w2', dir: '/tmp/site', sessionIds: [] },
  ]
  let seq = 0
  const diffCalls = []
  // createdAt deliberately INVERTED vs the summaries' updatedAt: the list
  // must sort by activity (updatedAt), not creation.
  const queryRecords = [
    { header: { id: 'session-old', cwd: '/tmp/demo', createdAt: Date.UTC(2026, 9, 11, 8, 0, 0) }, live: false },
    { header: { id: 'session-mid', cwd: '/tmp/demo', createdAt: Date.UTC(2026, 9, 10, 8, 0, 0) }, live: true },
    { header: { id: 'session-new', cwd: '/tmp/demo', createdAt: Date.UTC(2026, 9, 9, 8, 0, 0) }, live: true },
    { header: { id: 'session-other', cwd: '/elsewhere', createdAt: Date.UTC(2026, 9, 9, 9, 0, 0) }, live: true },
  ]
  const ctx = {
    diffCalls,
    get: name => ctx[name],
    agents: {
      get: id => agents.get(id),
    },
    workspaceRegistry: {
      list: () => workspaces,
      // Strict like the real EnvironmentStore.mainDirectory: an unknown
      // environment throws (environments.ts `EnvironmentUnknownError`).
      environments: {
        mainDirectory: id => {
          const w = workspaces.find(x => x.defaultEnvironmentId === id)
          if (w === undefined) throw new Error(`unknown environment ${String(id)}`)
          return w.dir
        },
      },
      create: async (path, title) => {
        const w = { id: `w${workspaces.length + 1}`, title: title ?? path, defaultEnvironmentId: `env-w${workspaces.length + 1}`, dir: path }
        workspaces.push(w)
        return w
      },
      resolveByPath: async path => workspaces.find(w => w.dir === path),
      attachSession: () => {},
    },
    workspaceChanges: {
      summary: sessionId => ({ turn: 1, cwd: '/tmp/demo', total: 3, added: 5, deleted: 1, files: [{ path: 'a.js', added: 4, deleted: 1 }, { path: 'b.md', added: 1, deleted: 0 }] }),
      // Real signature: diff(sessionId, seq, index, signal) — the recorder
      // does AbortSignal.any([signal, lifetime]); a missing signal throws.
      diff: async (sessionId, seq, index, signal) => {
        AbortSignal.any([signal, new AbortController().signal])
        diffCalls.push({ sessionId, seq, index })
        return {
          kind: 'text', path: 'a.js', display: 'a.js', before: true, after: true, coarse: false,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] }],
        }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'zai-coding-cn', model: 'glm-5.3' }) },
    sessionController: {
      // Fake of the Remote surface the driver speaks (gateway-as-browser):
      // create/prompt/cancel record their requests and keep the fake agent
      // registry in step so read-only status checks see live agents.
      create: async request => {
        createdWith.push(request)
        const agent = makeAgent({ sessionId: request.sessionId })
        agents.set(request.sessionId, agent)
        return { sessionId: request.sessionId, agentPreset: 'standard' }
      },
      prompt: async (request, signal) => {
        // Real Remote signature is (request, signal) and the first line is a
        // BARE signal.throwIfAborted() — an in-process caller that passes no
        // signal throws TypeError on every send. Mirror that strictly.
        signal.throwIfAborted()
        prompts.push(request)
        const agent = agents.get(request.sessionId)
        if (agent !== undefined && request.mode === 'queue') agent.status = 'running'
        return { accepted: true }
      },
      cancel: async request => {
        cancels.push(request)
        const agent = agents.get(request.sessionId)
        if (agent !== undefined) agent.status = 'idle'
        return { accepted: true }
      },
      selectModel: async () => {},
      // Real surface: SessionSummary[] ordered by activity (updatedAt =
      // max(log update, lastPromptAt) — the GUI sidebar's "recent").
      list: async () => ({ items: [
        { sessionId: 'session-other', updatedAt: 9, agentAvailable: true },
        { sessionId: 'session-new', updatedAt: 8, agentAvailable: true },
        { sessionId: 'session-mid', updatedAt: 7, agentAvailable: false },
        { sessionId: 'session-old', updatedAt: 6, agentAvailable: false },
      ] }),
    },
    sessionQuery: {
      listSessions: async () => queryRecords.map(r => ({ ...r })),
      readSurface: async id => ({
        session: { id, agentPreset: id.startsWith('session-') ? 'standard' : undefined },
        events: [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: `done: ${String(id)}` }] } } }],
      }),
      readTitleSnapshots: async ids => ids.map(id => ({
        status: 'fulfilled',
        value: { session: { id }, title: queryRecords.some(r => r.header.id === id) ? { title: `标题·${String(id)}` } : undefined },
      })),
    },
    llm: {
      listProviders: () => [{ id: 'deepseek' }, { id: 'zai-coding-cn' }],
      listModels: async provider => (provider === 'deepseek'
        ? [{ id: 'deepseek-chat' }]
        : provider === 'zai-coding-cn'
          ? [{ id: 'glm-5.3' }, { id: 'glm-5.3-flash' }]
          : []),
    },
  }
  function makeAgent(opts) {
    const id = opts.sessionId ?? `s${++seq}`
    return {
      status: 'idle',
      session: {
        id,
        header: { cwd: opts.meta?.cwd ?? '/tmp/demo' },
        // Real Session surface (core/session src/index.ts): deriveMessages()
        // returns the model-visible Message[]; last assistant text is the
        // text blocks of the trailing assistant message.
        deriveMessages: () => [
          { id: 'u1', role: 'user', content: [{ type: 'text', text: 'fix it' }] },
          { id: 'a1', role: 'assistant', content: [{ type: 'text', text: `done: ${id}` }, { type: 'tool-call', id: 't1', name: 'bash' }] },
        ],
        // Real Session method (used by agent-loop src/agent.ts prepareRequest).
        requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }),
      },
    }
  }
  ctx.forgetLiveAgent = id => agents.delete(id)
  ctx.createdWith = createdWith
  ctx.prompts = prompts
  ctx.cancels = cancels
  return ctx
}

function makeDriver(ctx) {
  const sent = []
  const lark = {
    sendText: async (c, t) => sent.push({ type: 'text', text: t }),
    sendJson: async (c, mt, content) => sent.push({ type: mt, content }),
  }
  // Wired exactly as the host does it (index.js): the router derives a
  // binding's path from the registry, never from a stored workspace field.
  const router = new BindingRouter({ pathOf: bindingPathOf(ctx.workspaceRegistry) })
  const driver = new GatewayDriver({
    ctx, lark, router,
    config: { commandPrefix: '/', messageChunkLimit: 8000 },
    logger: console,
    makeActionId: () => `act_${sent.length}`,
  })
  driver.sent = sent
  return { driver, sent, router }
}

test('plain message with no binding asks the user to bind a workspace', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })

  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: 'do something' })
  assert.match(JSON.stringify(sent), /\/ws/)
})

test('bare /ws lists; /ws <名称> is use semantics; unknown names say so', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws' })
  const post = sent.find(s => s.type === 'post')
  assert.ok(post, 'bare /ws renders the workspace list post')
  assert.match(JSON.stringify(post.content), /demo/, 'list content present')
  // DSH 0.4: the path column is the default environment's main directory.
  assert.match(JSON.stringify(post.content), /\/tmp\/demo/, 'list shows the main directory')
  assert.match(JSON.stringify(post.content), /\/tmp\/site/, 'every workspace shows its own')
  assert.equal(JSON.stringify(post.content).includes('undefined'), false, 'no ws.path hole on 0.4')
  // /ws demo (no sub keyword) switches exactly like /ws use demo.
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/ws demo' })
  assert.equal((await driver.router.get('oc_1')).workspaceTitle, 'demo', 'shorthand bound the workspace')
  // An unknown name is the use-path miss, not a list.
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/ws nosuch' })
  assert.ok(sent.some(m => /没有叫/.test(m.text ?? '')), 'unknown name reports the miss')
  assert.equal(JSON.stringify(sent).includes('用法'), false, 'no usage line anymore')
})

test('task message without an active session asks for one (no auto-create)', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: 'fix the bug' })
  assert.ok(sent.some(m => /还没有活动会话/.test(m.text ?? '')), 'guidance instead of a silent new conversation')
  assert.equal((await driver.router.get('oc_1')).activeSessionId, undefined, 'no session was created')
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/session new' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_4', senderOpenId: 'ou_a', text: 'fix the bug' })
  const binding = await driver.router.get('oc_1')
  assert.equal(binding.activeSessionId.startsWith('feishu-'), true)
  assert.equal(binding.workspacePath, '/tmp/demo')
})

test('binding stores the main directory; /ws new binds the created workspace the same way', async () => {
  const ctx = makeCtx()
  const { driver } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use site' })
  assert.equal((await driver.router.get('oc_1')).workspacePath, '/tmp/site', 'path comes from environments.mainDirectory, not a stored field')
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/ws new /tmp/brand Brand' })
  const binding = await driver.router.get('oc_1')
  assert.equal(binding.workspaceTitle, 'Brand', '/ws new created and bound the new workspace')
  assert.equal(binding.workspacePath, '/tmp/brand', 'the created workspace resolves through its own environment')
  assert.ok(Object.hasOwn(binding, 'workspacePath'), 'the key is written, never left undefined for the store to drop')
})

test('task message resumes a non-live bound session instead of creating one', async () => {
  const ctx = makeCtx()
  const { driver } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  const binding = await driver.router.get('oc_1')
  const first = binding.activeSessionId
  ctx.forgetLiveAgent(first) // simulate a host restart: bound, not live
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: 'continue here' })
  assert.equal((await driver.router.get('oc_1')).activeSessionId, first, 'resumed in place, pointer unchanged')
})

test('task delivery goes through sessionController.prompt with a fresh requestId', async () => {
  const ctx = makeCtx()
  const { driver } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })
  const binding = await driver.router.get('oc_1')

  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: 'fix the bug' })
  assert.equal(ctx.prompts.length, 1)
  const request = ctx.prompts[0]
  // Real SessionPromptRequest (api/session-controller types.ts): requestId
  // (client-minted, idempotency key), sessionId, mode, content parts.
  assert.equal(typeof request.requestId, 'string')
  assert.ok(request.requestId.length > 0)
  assert.equal(request.sessionId, binding.activeSessionId)
  assert.equal(request.mode, 'queue', 'idle session queues for the next turn')
  assert.deepEqual(request.content, [{ type: 'text', text: 'fix the bug' }])
})

test('a running session steers via prompt mode steer', async () => {
  const ctx = makeCtx()
  const { driver } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })
  const binding = await driver.router.get('oc_1')
  ctx.agents.get(binding.activeSessionId).status = 'running'

  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_b', text: 'actually use the other file' })
  assert.equal(ctx.prompts.at(-1).mode, 'steer', 'running turn receives the message as steering')
  assert.deepEqual(ctx.prompts.at(-1).content, [{ type: 'text', text: 'actually use the other file' }])
  assert.equal(ctx.prompts.length, 1, 'the running-turn message still goes through prompt()')
})

test('/stop cancels through sessionController.cancel', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })
  const binding = await driver.router.get('oc_1')
  ctx.agents.get(binding.activeSessionId).status = 'running'

  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/stop' })
  assert.deepEqual(ctx.cancels, [{ sessionId: binding.activeSessionId }])
  assert.match(JSON.stringify(sent), /当前状态/)
})

test('turn end sends the trailing assistant text from deriveMessages, then the changes card', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })

  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: 'fix it' })
  const binding = await driver.router.get('oc_1')
  const agent = ctx.agents.get(binding.activeSessionId)
  await driver.onSessionEvent(agent.session, { type: 'turn/end', seq: 7 })
  assert.ok(sent.some(s => s.type === 'text' && /done:/.test(s.text)), 'assistant text sent')
  const card = sent.find(s => s.type === 'interactive' && /改动摘要/.test(JSON.stringify(s.content)))
  assert.ok(card, 'changes card sent')
  // the diff buttons carry the turn's event seq and per-file index
  const actions = card.content.elements.find(e => e.tag === 'action').actions
  assert.deepEqual(actions.map(a => a.value.index), [0, 1])
  for (const a of actions) assert.equal(a.value.seq, 7)
})

test('lastAssistantText reads the real Session surface and falls back gracefully', () => {
  const session = {
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      { role: 'assistant', content: [{ type: 'tool-call' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hello ' }, { type: 'text', text: 'world' }] },
    ],
  }
  assert.equal(lastAssistantText(session, { type: 'turn/end', seq: 1 }), 'hello world')
  const emptySession = { deriveMessages: () => [] }
  assert.equal(lastAssistantText(emptySession, { type: 'turn/end', seq: 2 }), '')
  assert.equal(lastAssistantText({}, undefined), '', 'no deriveMessages → empty string')
})

test('switch guard blocks /session new while running', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })

  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: 'fix it' })
  const binding = await driver.router.get('oc_1')
  ctx.agents.get(binding.activeSessionId).status = 'running'
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/session new' })
  assert.match(JSON.stringify(sent), /\/stop/)
})

test('openSession goes through sessionController.create with workspaceId', async () => {
  const ctx = makeCtx()
  const { driver } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  // Real SessionCreateRequest: caller-minted sessionId (feishu- prefix for
  // sidebar recognizability) + the bound workspace. The host composes the
  // preset, default model, and workspace attachment itself.
  assert.equal(ctx.createdWith.length, 1)
  assert.match(ctx.createdWith[0].sessionId, /^feishu-[0-9a-f-]{36}$/)
  assert.equal(ctx.createdWith[0].workspaceId, 'w1')
  assert.deepEqual(Object.keys(ctx.createdWith[0]).sort(), ['sessionId', 'workspaceId'])
  const binding = await driver.router.get('oc_1')
  assert.equal(binding.activeSessionId, ctx.createdWith[0].sessionId)
})

test('status card reads title from ctx.sessionTitle and model from requestHeader', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  ctx.sessionTitle = { get: () => ({ title: 'renamed by user' }) }
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })

  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: 'fix it' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/status' })
  const card = JSON.stringify(sent.filter(s => s.type === 'interactive').at(-1))
  assert.match(card, /renamed by user/)
  assert.match(card, /deepseek\/deepseek-chat/)
})

test('status card shows a pending switch from the modelSelection projection', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  // After /model, the host records the pick as modelSelection.next — the
  // logged request header still shows the OLD model until the next turn.
  ctx.sessionController.projections = async () => ({
    values: { modelSelection: {
      lastUsed: { provider: 'zai-coding-cn', model: 'glm-5.3' },
      next: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    } },
  })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/status' })
  // runCommand fires sendStatus without awaiting it; flush before reading.
  await new Promise(r => setTimeout(r, 10))
  const card = JSON.stringify(sent.filter(s => s.type === 'interactive').at(-1))
  assert.match(card, /zai-coding-cn\/glm-5.3-flash/, 'next wins the label')
  assert.match(card, /切换待生效/, 'pending switch is marked')
  // Once next == lastUsed (the turn ran on it), the mark disappears.
  ctx.sessionController.projections = async () => ({
    values: { modelSelection: { lastUsed: { provider: 'zai-coding-cn', model: 'glm-5.3-flash' } } },
  })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_4', senderOpenId: 'ou_a', text: '/status' })
  await new Promise(r => setTimeout(r, 10))
  const settled = JSON.stringify(sent.filter(s => s.type === 'interactive').at(-1))
  assert.match(settled, /zai-coding-cn\/glm-5.3-flash/)
  assert.equal(settled.includes('切换待生效'), false)
})

test('status card falls back to the binding title and a neutral model label', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  // strip the header: requestHeader absent → neutral label
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })

  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: 'fix it' })
  const binding = await driver.router.get('oc_1')
  ctx.agents.get(binding.activeSessionId).session.requestHeader = undefined
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/status' })
  const card = JSON.stringify(sent.filter(s => s.type === 'interactive').at(-1))
  assert.match(card, /（无会话）|fix/)
  assert.match(card, /默认/)
})

test('/session list renders newest-first page of workspace sessions with resume buttons', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session list' })
  const card = sent.filter(m => m.type === 'interactive').at(-1).content
  assert.match(card.header.title.content, /共 3）/, 'registry-owned sessions only (other workspace excluded)')
  const rows = card.elements.filter(e => e.tag === 'div').map(e => e.text.content)
  assert.match(rows[0], /\*\*1\.\*\*/, 'rows are numbered newest-first')
  assert.match(rows[0], /标题·session-new/, 'non-live titles come from the batch readTitleSnapshots')
  // Activity ordering: the fixture's createdAt is deliberately inverted vs
  // the summaries' updatedAt (see makeCtx), so this order proves the sort
  // keys on updatedAt, not creation time.
  const picks = card.elements.filter(e => e.tag === 'action').flatMap(e => e.actions).filter(a => a.value?.kind === 'resume')
  assert.deepEqual(picks.map(a => a.value.sessionId), ['session-new', 'session-mid', 'session-old'], 'number buttons carry the ids, newest first')
  assert.deepEqual(picks.map(a => a.text.content), ['1', '2', '3'], 'short numeric labels, no ids visible')
  assert.equal(card.elements.some(e => e.tag === 'action' && e.actions.some(a => a.text.content === '下一页')), false, 'single page has no pager')
})

test('bare /session defaults to the list; /session 2 reads the page from the sub slot', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session' })
  const card = sent.filter(m => m.type === 'interactive').at(-1).content
  assert.match(card.header.title.content, /共 3）/, 'bare /session renders the session list')
  // Unknown subcommand also falls through to the list instead of a usage line.
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/session xyz' })
  assert.match(sent.filter(m => m.type === 'interactive').at(-1).content.header.title.content, /共 3）/, 'unknown subcommand still lists')
})

test('/session resume <序号|前缀> resumes that session and switches the pointer', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session resume 2' })
  const binding = await driver.router.get('oc_1')
  assert.equal(binding.activeSessionId, 'session-mid', '1-based index into the newest-first list')
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/session resume session-new' })
  assert.equal((await driver.router.get('oc_1')).activeSessionId, 'session-new', 'exact id also resolves')
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_4', senderOpenId: 'ou_a', text: '/session resume session-o' })
  assert.equal((await driver.router.get('oc_1')).activeSessionId, 'session-old', 'unique id prefix resolves')
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_5', senderOpenId: 'ou_a', text: '/session resume session' })
  assert.ok(sent.some(m => JSON.stringify(m).includes('没有匹配的会话')), 'ambiguous prefix is refused with guidance')
  // The resume echo: the last turn's assistant output follows the switch
  // (queued behind the per-chat send gap, so order-insensitive match).
  assert.ok(sent.some(m => JSON.stringify(m).includes('📎 上一轮输出')), 'recall of the last assistant output after switching')
})

test('a writer-held prompt reply surfaces as guidance instead of crashing', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  const binding = await driver.router.get('oc_1')
  ctx.forgetLiveAgent(binding.activeSessionId) // cold: the host would resume it
  // Cross-process collision now surfaces as the typed RemoteError from
  // prompt()/selectModel() — no local flock probe on the write path anymore.
  const held = Object.assign(new Error('session is owned by another host process'), { code: 'session/writer-held' })
  ctx.sessionController.prompt = async () => { throw held }
  ctx.sessionController.selectModel = async () => { throw held }
  const before = sent.length
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: 'continue' })
  assert.ok(sent.slice(before).some(m => /正被另一个窗口\/进程占用/.test(m.text ?? '')), 'prompt collision translated for the user')
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_4', senderOpenId: 'ou_a', text: '/model zai-coding-cn/glm-5.3' })
  assert.ok(sent.slice(before).some(m => /正被另一个窗口\/进程占用/.test(m.text ?? '') && m.text.includes('关闭它')), 'model switch collision also degrades to guidance')
})

test('a not-found prompt reply points back to /session list', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  ctx.sessionController.prompt = async () => {
    throw Object.assign(new Error('no such session'), { code: 'session/not-found' })
  }
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: 'continue' })
  assert.ok(sent.some(m => /会话不存在/.test(m.text ?? '')), 'gone session explained with a next action')
})

test('task delivery replies 工作中 and turn errors reach the chat', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: 'do it' })
  assert.ok(sent.some(m => /工作中/.test(m.text ?? '')), 'receipt after triggering the agent loop')
  // turn/end with an error reason pushes the failure into the chat.
  const binding = await driver.router.get('oc_1')
  const agent = ctx.agents.get(binding.activeSessionId)
  await driver.onSessionEvent(agent.session, { type: 'turn/end', seq: 5, data: { reason: { kind: 'error', error: { message: 'prompt variable {{model}} missing' } } } })
  assert.ok(sent.some(m => /本轮失败.*\{\{model\}\}/.test(m.text ?? '')), 'turn error surfaced')
})

test('the watchdog reminds once about a long-running turn and clears on turn/end', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  driver.config.watchdogMs = 40
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  const binding = await driver.router.get('oc_1')
  const agent = ctx.agents.get(binding.activeSessionId)
  await driver.onSessionEvent(agent.session, { type: 'turn/start', seq: 4 })
  await driver.onSessionEvent(agent.session, { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } })
  await new Promise(r => setTimeout(r, 80))
  assert.equal(sent.some(m => /已运行.*分钟/.test(m.text ?? '')), false, 'cleared watchdog stays silent')
  await driver.onSessionEvent(agent.session, { type: 'turn/start', seq: 6 })
  await new Promise(r => setTimeout(r, 90))
  assert.ok(sent.some(m => /已运行约 \d+ 分钟仍未结束/.test(m.text ?? '')), 'long-run reminder fires once')
})

test('/doctor reports gateway state in chat', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  driver.probeLock = async () => false
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/doctor' })
  const report = sent.find(m => /网关/.test(m.text ?? ''))
  assert.ok(report, 'doctor report sent')
  assert.match(report.text, /默认模型\*\*：zai-coding-cn.glm-5.3/)
  assert.match(report.text, /会话写锁\*\*：可用/)
})

test('status card shows the policy line from the session log (readSession — listEvents records carry no data)', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  // Real shapes (session-query): readSession → { session, events: SessionEvent[] };
  // listEvents → SessionEventRecord[] WITHOUT `data` (stubbed to prove it is not used).
  ctx.sessionQuery.readSession = async () => ({
    session: { id: 's1' },
    events: [
      { type: 'user/message', seq: 0, data: {} },
      { type: 'sandbox/mode', seq: 1, data: { mode: 'workspace-write' } },
      { type: 'approval/policy', seq: 2, data: { policy: 'ask' } },
    ],
  })
  ctx.sessionQuery.listEvents = async () => { throw new Error('listEvents must not be used for event payloads') }
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/status' })
  const card = sent.filter(m => m.type === 'interactive').at(-1).content
  assert.match(JSON.stringify(card), /沙箱 workspace-write · 审批 ask/)
})

test('sendStatus with a missing session never throws (host crash regression)', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  // /ws use on a fresh binding has no active session: the old code called
  // sessionTitle.get(undefined) and crashed the host ("fatal load failure").
  const card = sent.filter(m => m.type === 'interactive').at(-1).content
  assert.ok(card, 'status card rendered')
  assert.equal(typeof card.header.title.content, 'string')
})

test('bare /model renders ONE picker card from ctx.modelController.catalog() (the host model catalog)', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  let catalogCalls = 0
  // Real host surface (packages/api/settings-controller/src/models.ts): the
  // catalog lives on `ctx.modelController` (Remote namespace `models`), an
  // OPTIONAL service resolved by name. sessionController has no modelCatalog.
  delete ctx.sessionController.modelCatalog
  ctx.modelController = { catalog: async () => {
    catalogCalls++
    return {
      default: { provider: 'zai-coding-cn', model: 'glm-5.3' },
      routableProviders: ['zai-coding-cn'],
      groups: [
        { id: 'zai-coding-cn', name: 'ZAI', models: [{ id: 'glm-5.3', name: 'GLM 5.3' }, { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' }] },
        { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'Chat' }, { id: 'deepseek-reasoner', name: 'Reasoner' }, { id: 'deepseek-coder', name: 'Coder' }] },
      ],
      failures: [],
    }
  } }
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/model' })
  assert.equal(catalogCalls, 1, 'one modelCatalog call — the same source the Web GUI reads')
  const cards = sent.filter(m => m.type === 'interactive').map(m => m.content).filter(c => JSON.stringify(c).includes('选择模型'))
  assert.equal(cards.length, 1, 'picker is a single card, not one message per provider')
  const buttons = cards[0].elements.filter(e => e.tag === 'action').flatMap(e => e.actions)
  assert.deepEqual(buttons.map(a => a.value.model), ['glm-5.3', 'glm-5.3-flash', 'deepseek-chat', 'deepseek-reasoner', 'deepseek-coder'])
  // Button labels carry the display NAME only — the id rides in the value.
  assert.deepEqual(buttons.map(a => a.text.content), ['GLM 5.3', 'GLM 5.3 Flash', 'Chat', 'Reasoner', 'Coder'])
  // GROUPING: each provider label sits IMMEDIATELY before that group's own
  // button rows (the old flatten-then-chunk piled both labels at the top).
  const kinds = cards[0].elements.map(e => (e.tag === 'note' ? `note:${String(e.elements[0].content)}` : `actions:${e.actions.map(a => a.value.provider).join(',')}`))
  assert.deepEqual(kinds, [
    'note:ZAI', 'actions:zai-coding-cn,zai-coding-cn',
    'note:DeepSeek', 'actions:deepseek,deepseek,deepseek',
  ])
})

test('/model selects through sessionController with a flat ModelSelection request', async () => {
  const ctx = makeCtx()
  const { driver } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  const binding = await driver.router.get('oc_1')
  const requests = []
  ctx.sessionController.selectModel = async (request) => { requests.push(request) }
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/model zai-coding-cn/glm-5.3' })
  assert.equal(requests.length, 1)
  // Flat ModelSelection fields on the request — no nested `selection` object.
  assert.deepEqual(requests[0], { sessionId: binding.activeSessionId, provider: 'zai-coding-cn', model: 'glm-5.3' })
})

test('model card action while a turn is running still selects (next-request semantics)', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })
  const binding = await driver.router.get('oc_1')
  ctx.agents.get(binding.activeSessionId).status = 'running'
  const requests = []
  ctx.sessionController.selectModel = async request => { requests.push(request) }
  await driver.handleCardAction({
    kind: 'card-action', actionId: 'a',
    value: { actionId: 'a', kind: 'model', provider: 'zai-coding-cn', model: 'glm-5.3-flash' },
    messageId: 'om_c', chatId: 'oc_1', operatorOpenId: 'ou_a',
  })
  assert.deepEqual(requests, [{ sessionId: binding.activeSessionId, provider: 'zai-coding-cn', model: 'glm-5.3-flash' }],
    'host selectModel picks for the next request — no running guard')
  assert.equal(JSON.stringify(sent).includes('/stop'), false)
})

test('/model reports a missing catalog service instead of throwing', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: '/session new' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_3', senderOpenId: 'ou_a', text: '/model' })
  assert.match(sent.at(-1).text, /模型目录不可用/)
})

test('diff card action threads seq and file index into workspaceChanges.diff', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })

  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: 'fix it' })
  const binding = await driver.router.get('oc_1')
  await driver.handleCardAction({
    kind: 'card-action', actionId: 'a',
    value: { actionId: 'a', kind: 'diff', path: 'b.md', seq: 7, index: 1 },
    messageId: 'om_c', chatId: 'oc_1', operatorOpenId: 'ou_a',
  })
  assert.deepEqual(ctx.diffCalls, [{ sessionId: binding.activeSessionId, seq: 7, index: 1 }])
  const post = sent.find(s => s.type === 'post')
  assert.ok(post, 'diff sent as post')
  const body = JSON.stringify(post.content)
  assert.match(body, /@@ -1,1 \+1,1 @@/)
  assert.match(body, /-old/)
})

test('diff of a binary or oversized file sends a friendly text instead of a fenced post', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })

  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_2', senderOpenId: 'ou_a', text: 'fix it' })
  ctx.workspaceChanges.diff = async () => ({ kind: 'binary', path: 'a.png', display: 'a.png' })
  await driver.handleCardAction({
    kind: 'card-action', actionId: 'a',
    value: { actionId: 'a', kind: 'diff', path: 'a.png', seq: 3, index: 0 },
    messageId: 'om_c', chatId: 'oc_1', operatorOpenId: 'ou_a',
  })
  assert.ok(sent.some(s => s.type === 'text' && /二进制/.test(s.text)))
  assert.equal(sent.some(s => s.type === 'post'), false)
})

test('an aborted turn never re-sends the previous turn\'s answer (turn-scoped assistant text)', async () => {
  const ctx = makeCtx()
  const { driver, sent } = makeDriver(ctx)
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_1', senderOpenId: 'ou_a', text: '/ws use demo' })
  await driver.handleInbound({ kind: 'message', chatId: 'oc_1', messageId: 'om_ses', senderOpenId: 'ou_a', text: '/session new' })
  const binding = await driver.router.get('oc_1')
  // Real surface: ownEvents() holds the durable events; assistant/message carries {turn, step, message}.
  const session = {
    id: binding.activeSessionId,
    ownEvents: () => [
      { type: 'user/message', seq: 0, data: { content: [] } },
      { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'OLD ANSWER' }] } } },
      { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'user/message', seq: 3, data: { content: [] } },
    ],
    deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: 'OLD ANSWER' }] }],
  }
  await driver.onSessionEvent(session, { type: 'turn/end', seq: 4, data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.equal(sent.filter(m => m.type === 'text').length, 0, `nothing is echoed for an aborted turn; sent ${JSON.stringify(sent)}`)
  const base = session.ownEvents()
  session.ownEvents = () => [...base, { type: 'assistant/message', seq: 5, data: { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'NEW ANSWER' }] } } }]
  await driver.onSessionEvent(session, { type: 'turn/end', seq: 6, data: { turn: 3, reason: { kind: 'completed' } } })
  assert.deepEqual(sent.filter(m => m.type === 'text').map(m => m.text), ['NEW ANSWER'])
})

test('clearAllWatchdogs drops every pending turn timer', () => {
  const { driver } = makeDriver(makeCtx())
  driver.config = { watchdogMs: 60_000 }
  driver.armWatchdog('oc_1'); driver.armWatchdog('oc_2')
  assert.equal(driver.watchdogs.size, 2)
  driver.clearAllWatchdogs()
  assert.equal(driver.watchdogs.size, 0)
})
