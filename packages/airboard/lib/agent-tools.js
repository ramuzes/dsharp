/**
 * Agent-facing AirBoard tools + their prompt section.
 *
 * Eight tools over the service's published read/write contract: discovery
 * (search, list projects), full reads, durable authoring (create draft,
 * update content/status) and the worklog (read the activity feed, add or
 * delete one's own comment). The token stays Host-side (see lib/agent-api.js);
 * failures surface as plain text naming the AirboardError code.
 * Contract followed: GET /api/agents/instructions, contract_version 2026-12-22.1.
 *
 * Registration follows the standard tool-plugin shape
 * (packages/experimental/tool-session-query/src/index.ts): ctx.tools.register
 * with defineTool, plus one concise system-prompt section — the tools'
 * descriptions stay on the tools, the section only says what AirBoard IS and
 * when to reach for it.
 */
// Resolution note: in-profile this resolves to the plugin's own node_modules copy
// (installed for tests); the HOST supplies its own via the loader.
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Plain-text tool output (session-query's TEXT_OUTPUT shape). */
const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const KINDS = ['ADR', 'PRD', 'SPEC', 'PLAN', 'ISSUE', 'RESEARCH']
const STATUSES = ['draft', 'active', 'done', 'cancelled']

/** Bounded search: the model can page with offset, not dump the index. The service caps limit at 100. */
const SEARCH_LIMIT_DEFAULT = 10
const SEARCH_LIMIT_MAX = 100
/** The worklog feed: service default 100 per page, capped at 500. */
const WORKLOG_LIMIT_DEFAULT = 100
const WORKLOG_LIMIT_MAX = 500

export const AIRBOARD_PROMPT_TEXT =
  'AirBoard is the project knowledge base: durable ADR / PRD / SPEC / PLAN / ISSUE documents, '
  + 'each with a draft → active → done/cancelled lifecycle and per-project ids like ADR-42. '
  + 'Before designing or deciding, airboard_search prior decisions and specs; airboard_read_resource for full content; '
  + 'airboard_read_worklog for what happened around it (status changes with their message, comments). '
  + 'Persist durable outcomes with airboard_create_resource (new resources start as draft; pick the kind by what the '
  + 'document IS: a PLAN implements a SPEC, exploratory notes are RESEARCH, a single trackable item is an ISSUE; kind '
  + 'cannot change later). Revise content (each update appends a revision) or transition status with '
  + 'airboard_update_resource. Working state, progress, annotations and questions go in airboard_add_comment, never '
  + 'into the content — and a comment never changes the content. '
  + 'airboard_list_projects lists the project keys every other tool addresses.'

/** The contract's kind rule, condensed for the create tool (kind is immutable). */
const KIND_GUIDANCE = 'Pick the kind by what the document IS, not by the word in the request. '
  + 'A PLAN implements a SPEC: only the ordered Development and Test tasks realizing one SPEC '
  + '(a roadmap, schedule or to-do list is NOT a PLAN — ask, or use ISSUE). '
  + 'RESEARCH is for informal notes on something investigated, evaluated or tried. '
  + 'ISSUE is one trackable piece of work or problem. When unsure, ask before creating; kind cannot change later.'

/** Map one tool failure to model-facing text; never rethrow into the host. */
function failure(error) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    return `AirBoard request timed out or was cancelled (${String(error?.message ?? error)}).`
  }
  const code = error?.code ?? 'airboard/unreachable'
  return `AirBoard call failed (${code}${error?.status !== undefined ? ` HTTP ${error.status}` : ''}): ${error?.message ?? String(error)}`
}

/**
 * Register the tools and the prompt section on a context that carries
 * `tools` and `systemPrompt`.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ get: Function, post: Function, patch: Function, del: Function }} client - AirBoard JSON client.
 * @returns {() => void} disposer removing the section and all tools.
 */
export function registerAgentTools(ctx, client) {
  const offs = []
  offs.push(ctx.systemPrompt.section({
    name: 'tool:airboard',
    // Fixed slot after TOOL_SESSION_QUERY (2300), before TOOL_GOAL (2400):
    // third-party plugins cannot add names to the core order registry.
    order: 2350,
    text: AIRBOARD_PROMPT_TEXT,
  }))

  const register = (tool) => offs.push(ctx.tools.register(tool))

  register(defineTool({
    name: 'airboard_search',
    description: 'Full-text search across every AirBoard project. Returns slim hits '
      + '(id like ADR-42, kind, project_key, title, status, snippet, relevance score) ordered best-first; '
      + 'follow a hit with airboard_read_resource for the full document, or pass fields=full to get content_markdown in the hits.',
    parameters: {
      q: { type: 'string', required: true, description: 'FTS query: bare terms (implicit AND), "quoted phrases", term OR term, prefix*. Substring matching works incl. CJK.' },
      kind: { type: 'string', enum: KINDS, description: 'Restrict to one resource kind.' },
      status: { type: 'string', enum: STATUSES, description: 'Restrict to one lifecycle state.' },
      project_key: { type: 'string', description: 'Restrict to one project.' },
      fields: { type: 'string', enum: ['slim', 'full'], description: 'slim (default) returns hit metadata; full adds content_markdown, rev, created_by and timestamps to every hit.' },
      limit: { type: 'integer', description: `Hits per page (default ${SEARCH_LIMIT_DEFAULT}, capped at ${SEARCH_LIMIT_MAX}).` },
      offset: { type: 'integer', description: 'Pagination offset (default 0).' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      try {
        const hits = await client.get('/api/search', {
          q: args.q, kind: args.kind, status: args.status, project_key: args.project_key, fields: args.fields,
          limit: Math.min(Number(args.limit) || SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX),
          offset: Math.max(Number(args.offset) || 0, 0),
        }, exec?.signal)
        return JSON.stringify(hits)
      } catch (error) { return failure(error) }
    },
  }))

  register(defineTool({
    name: 'airboard_read_resource',
    description: 'Read one resource\'s full markdown content, title, and status. '
      + 'Status history and comments are not part of it: read them with airboard_read_worklog.',
    parameters: {
      project_key: { type: 'string', required: true, description: 'Project key (see airboard_list_projects).' },
      id: { type: 'string', required: true, description: 'Resource id, e.g. ADR-42.' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      try {
        const r = await client.get(`/api/projects/${encodeURIComponent(args.project_key)}/resources/${encodeURIComponent(args.id)}`, undefined, exec?.signal)
        return `${r.title ?? r.id} [${r.id} · ${r.status ?? '?'}]\n\n${r.content_markdown ?? ''}`
      } catch (error) { return failure(error) }
    },
  }))

  register(defineTool({
    name: 'airboard_list_projects',
    description: 'List AirBoard projects (key, name). Every other airboard tool addresses resources by project key.',
    parameters: {},
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (_args, exec) => {
      try {
        const projects = await client.get('/api/projects', undefined, exec?.signal)
        return JSON.stringify(projects.map(p => ({ key: p.key, name: p.name })))
      } catch (error) { return failure(error) }
    },
  }))

  register(defineTool({
    name: 'airboard_create_resource',
    description: 'Create a new resource in a project. The server allocates the id (KIND-number) and the resource starts as draft.',
    parameters: {
      project_key: { type: 'string', required: true, description: 'Project key.' },
      kind: { type: 'string', required: true, enum: KINDS, description: `Document kind. ${KIND_GUIDANCE}` },
      title: { type: 'string', required: true, description: 'Document title (minLength 1).' },
      markdown: { type: 'string', required: true, description: 'Full markdown body.' },
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      try {
        const created = await client.post(`/api/projects/${encodeURIComponent(args.project_key)}/resources`,
          { kind: args.kind, title: args.title, markdown: args.markdown }, exec?.signal)
        return `Created ${created?.id ?? '?'} (status ${created?.status ?? 'draft'}) in ${args.project_key}`
      } catch (error) { return failure(error) }
    },
  }))

  register(defineTool({
    name: 'airboard_update_resource',
    description: 'Revise one resource: update the markdown body (appends a revision), retitle, or transition status '
      + '(draft → active/cancelled; active → done/cancelled). Use it for what the resource SAYS; '
      + 'notes about the work itself belong in airboard_add_comment.',
    parameters: {
      project_key: { type: 'string', required: true, description: 'Project key.' },
      id: { type: 'string', required: true, description: 'Resource id, e.g. SPEC-7.' },
      title: { type: 'string', description: 'New title (omit to keep).' },
      markdown: { type: 'string', description: 'Replacement markdown body (omit to keep; updating appends a revision).' },
      status: { type: 'string', enum: STATUSES, description: 'Lifecycle transition to apply.' },
      close_message: { type: 'string', description: 'Reason recorded with the close action. REQUIRED when transitioning a PRD or ISSUE to done/cancelled (the server rejects without it).' },
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const body = {}
      if (args.title !== undefined) body.title = args.title
      if (args.markdown !== undefined) body.content_markdown = args.markdown
      if (args.status !== undefined) body.status = args.status
      if (args.close_message !== undefined) body.close_message = args.close_message
      if (Object.keys(body).length === 0) {
        return 'Nothing to update: provide at least one of title, markdown, status.'
      }
      try {
        const updated = await client.patch(`/api/projects/${encodeURIComponent(args.project_key)}/resources/${encodeURIComponent(args.id)}`, body, exec?.signal)
        return `Updated ${updated?.id ?? args.id} (status ${updated?.status ?? '?'})`
      } catch (error) { return failure(error) }
    },
  }))

  register(defineTool({
    name: 'airboard_read_worklog',
    description: 'Read a resource\'s activity feed, oldest first: system status lines ("created as draft", '
      + '"changed status from active to done — <close message>") and user comments (markdown, with edit time). '
      + 'Content changes are revisions, not feed entries.',
    parameters: {
      project_key: { type: 'string', required: true, description: 'Project key (see airboard_list_projects).' },
      id: { type: 'string', required: true, description: 'Resource id, e.g. ISSUE-3.' },
      limit: { type: 'integer', description: `Entries per page (default ${WORKLOG_LIMIT_DEFAULT}, capped at ${WORKLOG_LIMIT_MAX}).` },
      offset: { type: 'integer', description: 'Pagination offset (default 0) into the oldest-first feed.' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      try {
        const limit = Math.min(Number(args.limit) || WORKLOG_LIMIT_DEFAULT, WORKLOG_LIMIT_MAX)
        const offset = Math.max(Number(args.offset) || 0, 0)
        const feed = await client.get(`/api/projects/${encodeURIComponent(args.project_key)}/resources/${encodeURIComponent(args.id)}/worklog`,
          { limit, offset }, exec?.signal)
        return renderWorklog(args.id, Array.isArray(feed) ? feed : [], limit, offset)
      } catch (error) { return failure(error) }
    },
  }))

  register(defineTool({
    name: 'airboard_add_comment',
    description: 'Add a comment to a resource\'s activity feed: working state, progress, annotations, questions, findings. '
      + 'Markdown; allowed in any status, incl. done/cancelled. A comment never changes the content '
      + '(that is airboard_update_resource, a revision). Only your own token\'s comments can be edited or deleted later.',
    parameters: {
      project_key: { type: 'string', required: true, description: 'Project key.' },
      id: { type: 'string', required: true, description: 'Resource id, e.g. ISSUE-3.' },
      body: { type: 'string', required: true, description: 'Comment text (markdown, 1–20000 characters).' },
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      if (typeof args.body !== 'string' || args.body.trim() === '') {
        return 'Nothing to add: the comment body is empty.'
      }
      try {
        const comment = await client.post(`/api/projects/${encodeURIComponent(args.project_key)}/resources/${encodeURIComponent(args.id)}/comments`,
          { body: args.body }, exec?.signal)
        return `Added comment #${comment?.id ?? '?'} to ${args.id}`
      } catch (error) { return failure(error) }
    },
  }))

  register(defineTool({
    name: 'airboard_delete_comment',
    description: 'Delete one of your own comments from a resource\'s activity feed (permanent; the service refuses '
      + 'other authors\' comments with 403). The comment id is the "#n" airboard_add_comment reported, or the id of a '
      + 'kind=comment entry in airboard_read_worklog.',
    parameters: {
      project_key: { type: 'string', required: true, description: 'Project key.' },
      id: { type: 'string', required: true, description: 'Resource id, e.g. ISSUE-3.' },
      comment_id: { type: 'integer', required: true, description: 'The comment\'s numeric id in the worklog feed.' },
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      try {
        await client.del(`/api/projects/${encodeURIComponent(args.project_key)}/resources/${encodeURIComponent(args.id)}/comments/${Number(args.comment_id)}`,
          exec?.signal)
        return `Deleted comment #${args.comment_id} from ${args.id}`
      } catch (error) { return failure(error) }
    },
  }))

  return () => { for (const off of offs.reverse()) off() }
}

/**
 * Render one worklog page as plain text the model can quote: a header line,
 * then each entry as "<time> <author> [status] <statement>" or, for a
 * comment, "<time> <author> (edited <time>):" followed by its markdown.
 * Entries print in served order (oldest first); a full page ends with a paging
 * hint so a long feed is read forward, not assumed complete.
 * @param {string} docId - the resource's public id.
 * @param {ReadonlyArray<Record<string, unknown>>} feed - worklog rows as served.
 * @param {number} limit - the page size requested.
 * @param {number} offset - the page offset requested.
 * @returns {string} the rendered feed.
 */
export function renderWorklog(docId, feed, limit, offset) {
  const blocks = []
  for (const entry of feed) {
    if (entry === null || typeof entry !== 'object') continue
    const who = entry.created_by_display_name || entry.created_by_username || `user ${String(entry.created_by ?? '?')}`
    const at = String(entry.created_at ?? '')
    if (entry.kind === 'status') {
      blocks.push(`${at} ${who} [status] ${String(entry.body ?? '').trim()}`)
      continue
    }
    const edited = entry.edited_at ? ` (edited ${String(entry.edited_at)})` : ''
    blocks.push(`${at} ${who}${edited}:\n${String(entry.body ?? '')}`)
  }
  let out = `Worklog ${docId} (${blocks.length} entries, oldest first)`
  if (blocks.length > 0) out += `\n${blocks.join('\n\n')}`
  if (blocks.length >= limit) {
    out += `\n\n(${blocks.length} entries shown; call again with offset=${offset + blocks.length} to read the rest of the feed)`
  }
  return out
}
