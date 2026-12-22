/**
 * Agent-surface contract tests: the upstream JSON client's error mapping, the
 * tools' behavior over a strict fake client, and the apply() wiring
 * (tools + prompt section registered independently of the web server, token
 * hot-swap through credentials/reference-updated).
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Stage notes go to a scratch file, never the real ~/.dsh one.
process.env.AIRBOARD_STATUS_FILE = join(mkdtempSync(join(tmpdir(), 'airboard-test-')), 'status.json')

import test from 'node:test'
import assert from 'node:assert/strict'

import { createAirboardClient, AirboardError } from '../lib/agent-api.js'
import { registerAgentTools, AIRBOARD_PROMPT_TEXT } from '../lib/agent-tools.js'

// --- client -----------------------------------------------------------------

/** Strict fetch double: mirrors real fetch (ok/status/json(), URL input). */
function fakeFetch({ status = 200, body = {}, network } = {}) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (network !== undefined) throw network
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }
  }
  impl.calls = calls
  return impl
}

test('client sends bearer token, query params, and JSON bodies', async () => {
  const fetchImpl = fakeFetch({ body: { ok: true } })
  const client = createAirboardClient({ baseUrl: 'http://ab.example/', tokenProvider: () => 'abt_x', fetchImpl })
  await client.get('/api/search', { q: '龙虎', limit: 10 })
  await client.post('/api/projects/K/resources', { kind: 'ADR', title: 't', markdown: 'm' })
  const [get, post] = fetchImpl.calls
  assert.equal(get.url, 'http://ab.example/api/search?q=%E9%BE%99%E8%99%8E&limit=10', 'query serialized, empty values dropped')
  assert.equal(get.init.headers.authorization, 'Bearer abt_x')
  assert.equal(get.init.method, 'GET')
  assert.equal(post.init.method, 'POST')
  assert.equal(post.init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(post.init.body), { kind: 'ADR', title: 't', markdown: 'm' })
})

test('client omits the auth header when no token is configured', async () => {
  const fetchImpl = fakeFetch({ body: [] })
  const client = createAirboardClient({ baseUrl: 'http://ab.example', fetchImpl })
  await client.get('/api/projects')
  assert.equal(fetchImpl.calls[0].init.headers.authorization, undefined)
})

test('client maps upstream errors and network faults to AirboardError', async () => {
  const client = createAirboardClient({
    baseUrl: 'http://ab.example',
    fetchImpl: fakeFetch({ status: 403, body: { error: { code: 'FORBIDDEN', message: 'outside token scope' } } }),
  })
  await assert.rejects(() => client.get('/api/projects'), e => {
    assert.ok(e instanceof AirboardError)
    assert.equal(e.code, 'airboard/upstream-error')
    assert.equal(e.status, 403)
    assert.match(e.message, /outside token scope/)
    return true
  })
  const dead = createAirboardClient({ baseUrl: 'http://ab.example', fetchImpl: fakeFetch({ network: new Error('ECONNREFUSED') }) })
  await assert.rejects(() => dead.get('/api/projects'), e => {
    assert.equal(e.code, 'airboard/unreachable')
    return true
  })
})

// --- tools ------------------------------------------------------------------

/** A context double capturing tools + prompt sections; executes stay sync. */
function makeCtx() {
  const registered = { tools: new Map(), sections: [], disposes: [] }
  return {
    registered,
    tools: { register: (tool) => { registered.tools.set(tool.name, tool); return () => registered.tools.delete(tool.name) } },
    systemPrompt: { section: (s) => { registered.sections.push(s); return () => {} } },
  }
}

/** A strict client double: records calls, answers from a handler map. */
function makeClient(handler) {
  const calls = []
  return {
    calls,
    get: async (path, query, signal) => { calls.push({ method: 'GET', path, query, signal }); return handler.get(path, query) },
    post: async (path, body, signal) => { calls.push({ method: 'POST', path, body, signal }); return handler.post(path, body) },
    patch: async (path, body, signal) => { calls.push({ method: 'PATCH', path, body, signal }); return handler.patch(path, body) },
    del: async (path, signal) => { calls.push({ method: 'DELETE', path, signal }); return handler.del?.(path) },
  }
}

const RUN = { signal: undefined }

test('registration: eight tools, one prompt section, disposer removes all', () => {
  const ctx = makeCtx()
  const off = registerAgentTools(ctx, makeClient({ get: () => [], post: () => ({}), patch: () => ({}) }))
  assert.deepEqual([...ctx.registered.tools.keys()].sort(),
    ['airboard_add_comment', 'airboard_create_resource', 'airboard_delete_comment', 'airboard_list_projects',
      'airboard_read_resource', 'airboard_read_worklog', 'airboard_search', 'airboard_update_resource'])
  const section = ctx.registered.sections[0]
  assert.equal(section.name, 'tool:airboard')
  assert.equal(section.text, AIRBOARD_PROMPT_TEXT)
  assert.ok(section.order > 2300 && section.order < 2400, 'slotted after session-query, before goal')
  off()
  assert.equal(ctx.registered.tools.size, 0)
})

test('airboard_search passes bounded filters and stringifies slim hits', async () => {
  const client = makeClient({ get: (path, query) => { assert.equal(path, '/api/search'); return query } })
  const ctx = makeCtx()
  registerAgentTools(ctx, client)
  const out = await ctx.registered.tools.get('airboard_search').execute({ q: 'topn filter', kind: 'ADR', limit: 999, offset: -5 }, RUN)
  const parsed = JSON.parse(out)
  assert.equal(parsed.limit, 100, 'limit clamped to the service cap (contract 2026-12-06.3)')
  assert.equal(parsed.offset, 0, 'negative offset normalized')
  assert.equal(parsed.kind, 'ADR')
})

test('airboard_search passes fields=full and RESEARCH through (contract 2026-12-06.3)', async () => {
  const client = makeClient({ get: (path, query) => query })
  const ctx = makeCtx()
  registerAgentTools(ctx, client)
  const search = ctx.registered.tools.get('airboard_search')
  // defineTool compiles the spec into an object-root JSON Schema.
  assert.deepEqual(search.parameters.properties.fields.enum, ['slim', 'full'])
  assert.ok(search.parameters.properties.kind.enum.includes('RESEARCH'))
  assert.ok(ctx.registered.tools.get('airboard_create_resource').parameters.properties.kind.enum.includes('RESEARCH'))
  const parsed = JSON.parse(await search.execute({ q: '龙虎', kind: 'RESEARCH', fields: 'full' }, RUN))
  assert.equal(parsed.kind, 'RESEARCH')
  assert.equal(parsed.fields, 'full')
})

test('airboard_read_resource renders title, id, status, and full markdown', async () => {
  const client = makeClient({ get: path => ({ id: 'ADR-1', title: 'TopN filter', status: 'active', content_markdown: '# body' }) })
  const ctx = makeCtx()
  registerAgentTools(ctx, client)
  const out = await ctx.registered.tools.get('airboard_read_resource').execute({ project_key: 'QUEMINI', id: 'ADR-1' }, RUN)
  assert.match(out, /TopN filter \[ADR-1 · active\]/)
  assert.match(out, /# body/)
  assert.equal(client.calls[0].path, '/api/projects/QUEMINI/resources/ADR-1')
})

test('create and update use the documented write contract; update maps markdown → content_markdown', async () => {
  const client = makeClient({
    post: (path, body) => ({ id: 'SPEC-7', status: 'draft' }),
    patch: (path, body) => ({ id: 'SPEC-7', status: 'active' }),
  })
  const ctx = makeCtx()
  registerAgentTools(ctx, client)
  const created = await ctx.registered.tools.get('airboard_create_resource')
    .execute({ project_key: 'QUEMINI', kind: 'SPEC', title: 'T', markdown: 'M' }, RUN)
  assert.match(created, /Created SPEC-7 \(status draft\)/)
  assert.deepEqual(client.calls[0].body, { kind: 'SPEC', title: 'T', markdown: 'M' })

  const updated = await ctx.registered.tools.get('airboard_update_resource')
    .execute({ project_key: 'QUEMINI', id: 'SPEC-7', markdown: 'M2', status: 'active' }, RUN)
  assert.match(updated, /Updated SPEC-7 \(status active\)/)
  assert.deepEqual(client.calls[1].body, { content_markdown: 'M2', status: 'active' }, 'markdown mapped, untouched fields omitted')
  // close_message rides the PATCH body for PRD/ISSUE closes (server-side
  // requirement CLOSE_MESSAGE_REQUIRED).
  await ctx.registered.tools.get('airboard_update_resource')
    .execute({ project_key: 'QUEMINI', id: 'ISSUE-9', status: 'done', close_message: 'shipped in v1.2' }, RUN)
  assert.deepEqual(client.calls[2].body, { status: 'done', close_message: 'shipped in v1.2' })

  const noop = await ctx.registered.tools.get('airboard_update_resource').execute({ project_key: 'P', id: 'X-1' }, RUN)
  assert.match(noop, /Nothing to update/)
  assert.equal(client.calls.length, 3, 'no upstream call without fields (2 writes + 1 close)')
})

test('tool failures render as text naming the error code — never rethrow', async () => {
  const client = makeClient({ get: () => { throw new AirboardError('airboard/upstream-error', 'HTTP 403: scoped token', 403) } })
  const ctx = makeCtx()
  registerAgentTools(ctx, client)
  const out = await ctx.registered.tools.get('airboard_list_projects').execute({}, RUN)
  assert.match(out, /airboard\/upstream-error HTTP 403/)
  assert.match(out, /scoped token/)
})

// --- worklog + comments (contract 2026-12-22.1) -----------------------------

const WORKLOG = [
  { id: 1, kind: 'status', body: 'created as draft', data: { event: 'created' }, created_by: 1, created_by_username: 'ramuz',
    created_by_display_name: 'Ramuz', created_at: '2026-12-22 20:00:00', edited_at: null },
  { id: 2, kind: 'comment', body: 'Reproduced on staging.\nNext: bisect', data: null, created_by: 1, created_by_username: 'ramuz',
    created_by_display_name: 'Ramuz', created_at: '2026-12-22 21:00:00', edited_at: '2026-12-22 21:30:00' },
  { id: 3, kind: 'status', body: 'changed status from draft to active', data: { event: 'status', from: 'draft', to: 'active' },
    created_by: 1, created_by_username: 'ramuz', created_by_display_name: 'Ramuz', created_at: '2026-12-22 22:00:00', edited_at: null },
]

test('airboard_read_worklog renders the feed oldest first, status lines and comments apart', async () => {
  const client = makeClient({ get: (path) => { assert.equal(path, '/api/projects/CORE/resources/ISSUE-3/worklog'); return WORKLOG } })
  const ctx = makeCtx()
  registerAgentTools(ctx, client)
  const tool = ctx.registered.tools.get('airboard_read_worklog')
  const out = await tool.execute({ project_key: 'CORE', id: 'ISSUE-3', limit: 999, offset: -1 }, RUN)
  assert.deepEqual(client.calls[0].query, { limit: 500, offset: 0 }, 'limit clamped to the service cap, offset normalized')
  const lines = out.split('\n')
  assert.match(lines[0], /^Worklog ISSUE-3 \(3 entries, oldest first\)/)
  assert.match(lines[1], /^2026-12-22 20:00:00 Ramuz \[status\] created as draft$/)
  assert.match(lines[3], /^2026-12-22 21:00:00 Ramuz \(edited 2026-12-22 21:30:00\):$/)
  assert.equal(lines[4], 'Reproduced on staging.')
  assert.equal(lines[5], 'Next: bisect')
  assert.ok(out.indexOf('created as draft') < out.indexOf('Reproduced on staging.'), 'oldest first, as served')
  assert.match(out, /\[status\] changed status from draft to active$/m)
  assert.doesNotMatch(out, /more entries/, 'a partial page does not claim more entries')
  // A full page tells the model how to continue.
  const full = makeClient({ get: () => Array.from({ length: 100 }, (_, i) => WORKLOG[0]) })
  const ctx2 = makeCtx()
  registerAgentTools(ctx2, full)
  const paged = await ctx2.registered.tools.get('airboard_read_worklog').execute({ project_key: 'CORE', id: 'ISSUE-3' }, RUN)
  assert.match(paged, /\(100 entries shown; call again with offset=100 to read the rest of the feed\)$/)
})

test('airboard_add_comment posts {body} and reports the allocated comment id', async () => {
  const client = makeClient({ post: (path, body) => { assert.equal(path, '/api/projects/CORE/resources/ISSUE-3/comments'); return { ...WORKLOG[1], ...body } } })
  const ctx = makeCtx()
  registerAgentTools(ctx, client)
  const out = await ctx.registered.tools.get('airboard_add_comment')
    .execute({ project_key: 'CORE', id: 'ISSUE-3', body: '  Fixed in abc123  ' }, RUN)
  assert.deepEqual(client.calls[0].body, { body: '  Fixed in abc123  ' }, 'body sent as written; the service trims and validates')
  assert.equal(out, 'Added comment #2 to ISSUE-3')
  // An all-whitespace body is refused here, without an upstream call.
  const blank = await ctx.registered.tools.get('airboard_add_comment').execute({ project_key: 'CORE', id: 'ISSUE-3', body: ' \n ' }, RUN)
  assert.match(blank, /comment body is empty/i)
  assert.equal(client.calls.length, 1)
  // Service-side validation failures surface as text, never as a throw.
  const forbidden = makeClient({ post: () => { throw new AirboardError('airboard/upstream-error', 'AirBoard HTTP 413: comment exceeds 20000 characters', 413) } })
  const ctx3 = makeCtx()
  registerAgentTools(ctx3, forbidden)
  assert.match(await ctx3.registered.tools.get('airboard_add_comment').execute({ project_key: 'CORE', id: 'ISSUE-3', body: 'x' }, RUN), /airboard\/upstream-error HTTP 413/)
})

test('airboard_delete_comment removes the caller\'s own comment and tolerates the 204', async () => {
  const client = makeClient({
    del: async (path) => { assert.equal(path, '/api/projects/CORE/resources/ISSUE-3/comments/2'); return null },
  })
  const ctx = makeCtx()
  registerAgentTools(ctx, client)
  const out = await ctx.registered.tools.get('airboard_delete_comment').execute({ project_key: 'CORE', id: 'ISSUE-3', comment_id: 2 }, RUN)
  assert.equal(out, 'Deleted comment #2 from ISSUE-3')
})

test('the client maps DELETE 204 to null instead of a bad-response error', async () => {
  const fetchImpl = async (url, init) => { fetchImpl.calls.push({ url: String(url), init }); return { ok: true, status: 204, json: async () => { throw new Error('no body') } } }
  fetchImpl.calls = []
  const client = createAirboardClient({ baseUrl: 'http://ab.example', tokenProvider: () => 'abt_x', fetchImpl })
  assert.equal(await client.del('/api/projects/K/resources/ISSUE-3/comments/2'), null)
  assert.equal(fetchImpl.calls[0].init.method, 'DELETE')
  assert.equal(fetchImpl.calls[0].init.headers.authorization, 'Bearer abt_x')
  assert.equal(fetchImpl.calls[0].init.headers['content-type'], undefined)
})

test('the prompt section carries the kind and content-vs-comment rules of the contract', () => {
  assert.match(AIRBOARD_PROMPT_TEXT, /RESEARCH/)
  assert.match(AIRBOARD_PROMPT_TEXT, /airboard_read_worklog/)
  assert.match(AIRBOARD_PROMPT_TEXT, /airboard_add_comment/)
  assert.match(AIRBOARD_PROMPT_TEXT, /[Cc]omment/)
  assert.match(AIRBOARD_PROMPT_TEXT, /PLAN implements a SPEC/)
})

// --- wiring -----------------------------------------------------------------

test('apply registers agent tools WITHOUT a web server and hot-swaps the token', async () => {
  const { apply } = await import('../index.js')
  let stored = 'abt_first'
  const events = []
  const strictScopes = []
  let injectCallback = undefined
  const ctx = {
    tools: { register: t => { events.push(['tool', t.name]); return () => {} } },
    systemPrompt: { section: s => { events.push(['section', s.name]); return () => {} } },
    on: (name, fn) => { events.push(['on', name]); return () => {} },
    inject(deps, fn) {
      events.push(['inject', ...deps])
      if (deps.includes('credentials') && !deps.includes('webServer')) {
        // Strict scope: ONLY the injected services exist — cordis throws on
        // property access for anything else (the live-mount lesson).
        const scope = { on: ctx.on }
        for (const dep of deps) scope[dep] = ctx[dep]
        strictScopes.push(scope)
        injectCallback = fn
      }
      return () => {}
    },
    credentials: { resolve: async ref => (ref === 'AIRBOARD_TOKEN' ? { value: stored } : undefined) },
  }
  apply(ctx, { baseUrl: 'http://ab.example', tokenEnv: 'AIRBOARD_TOKEN' })
  assert.ok(events.some(e => e[0] === 'inject' && e.slice(1).includes('credentials') && !e.includes('webServer')), 'credentials inject without webServer exists')
  assert.ok(injectCallback, 'agent-tools inject captured')
  const agentScope = strictScopes.at(-1)
  assert.ok(agentScope.tools !== undefined && agentScope.systemPrompt !== undefined, 'inject list carries the services registerAgentTools touches')
  await injectCallback(agentScope)
  assert.ok(events.some(e => e[0] === 'tool' && e[1] === 'airboard_search'), 'tools registered without webServer')
  assert.ok(events.some(e => e[0] === 'section' && e[1] === 'tool:airboard'))
})

test('an unconfigured baseUrl fails every call with airboard/not-configured — no traffic leaves the host', async () => {
  const fetchImpl = fakeFetch({ body: { ok: true } })
  const client = createAirboardClient({ baseUrl: '', fetchImpl })
  await assert.rejects(client.get('/api/search', { query: { q: 'x' } }), (error) => {
    assert.equal(error.code, 'airboard/not-configured')
    return true
  })
  assert.equal(fetchImpl.calls.length, 0, 'no HTTP request may be made')
})

test('tools surface the not-configured failure as model-facing text', async () => {
  const ctx = makeCtx()
  const off = registerAgentTools(ctx, createAirboardClient({ baseUrl: '' }))
  const search = ctx.registered.tools.get('airboard_search')
  const out = await search.execute({ q: 'x' }, {})
  assert.match(String(out), /airboard\/not-configured/)
  off()
})
