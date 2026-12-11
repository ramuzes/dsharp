/**
 * Agent-facing roster tools: `spawn_agent_role` (the single creation path,
 * ADR-0011 — always registered) plus the authoring pair
 * `roster_template_save` / `roster_template_list` over the `roles`
 * remote service (lib/roster-service.js), gated by the `exposeAgentTools`
 * Config toggle.
 *
 * Registration API mirrors this repo's precedent, engram's
 * packages/engram/lib/agent-tools.js (itself mirroring
 * packages/gitlab/lib/agent-tools.js): defineTool from
 * '@deepseek-ai/dsh-tools', TEXT_OUTPUT-style plain-text output (the
 * session-query shape), a `register` helper pushing disposers, and a
 * `failure()` mapper that never rethrows a raw error into the host. The
 * read-only tool declares isConcurrencySafe; the mutating save does not.
 *
 * One operation, two callers (the dsh user-actions doctrine): the tools call
 * the SAME service methods the Web GUI client half calls — saveTemplate /
 * listTemplates — and duplicate no roster logic here. roster_template_save
 * is an UPSERT by exact name: the name is resolved through the service's
 * own read (listTemplates + exact match, the store's byName semantics) and
 * a match reuses the existing record's id, so the save updates instead of
 * tripping roster/name-taken; omitted optional fields keep their stored
 * values (service patch semantics), a `null` cheap_model / standard_model /
 * high_tier_model clears its stored tier. There is no `id` parameter: the
 * upsert is by name only. (The tools library's implicit parameter root is
 * open by design — dsh-tools README.md:93-95, "The implicit parameter root
 * is open" (parameterSchemaSpecToJsonSchema / validateArgs,
 * lib/index.js:845, :826) — so a stray legacy `default_model` argument is not an INVALID_ARGS; it maps
 * nowhere and never reaches the service.)
 *
 * spawn_agent_role takes a cost TIER, never a model (ADR-0013): the lead names
 * `cheap`, `standard` or `high` and, for `high`, states the escalation basis;
 * the route itself is resolved from the template's stored models by
 * lib/tiers.js, so the lead can no longer pick an arbitrary route or inherit
 * its own. A tier the template does not configure runs on the standard route
 * and reports `fallback: true`.
 *
 * The dispatch policy behind that tier choice is a system-prompt section
 * registered here (lib/policy.js): `ctx.systemPrompt.section(...)` (dsh
 * packages/core/system-prompt/src/index.ts:545; the PromptSection type at :65,
 * its `text` may be a provider evaluated per assembly, :79 / :782) returns the
 * exact Cordis disposer. The text provider re-reads the volatile
 * `dispatchPolicy` Config on every assembly, so a Plugins-page edit applies
 * live. Order 2365 sits after gitlab's `tool:gitlab` 2360
 * (packages/gitlab/lib/agent-tools.js:97-101) and before the host's
 * TOOL_GOAL 2400 (system-prompt src/index.ts SECTION_ORDERS).
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { requireReason } from './tiers.js'
import { freshId } from './store.js'
import { resolveTemplateRef, spawnFromTemplate } from './spawn.js'
import { failureText as failure, readString } from './wire.js'
import { policySectionName, joinPolicyText, renderCatalog } from './policy.js'

/** Plain-text tool output (session-query's TEXT_OUTPUT shape). */
const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

/** Output bound: JSON.stringify payload truncated here + a visible marker. */
const MAX_OUTPUT_CHARS = 8000
const TRUNCATION_MARKER = '…[truncated]'

/** Bounded tool output: trimmed JSON, truncated with a visible marker. */
function bounded(payload) {
  const text = JSON.stringify(payload)
  if (text.length <= MAX_OUTPUT_CHARS) return text
  return text.slice(0, MAX_OUTPUT_CHARS) + TRUNCATION_MARKER
}


/**
 * One tool-facing model parameter: an exact `{ provider, model,
 * reasoning_effort? }` object or null (the explicit clear). The three tier
 * keys differ only in their description.
 * @param {string} description
 */
const MODEL_PARAM = (description) => ({
  description,
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        provider: { type: 'string', required: true, description: 'Provider id.' },
        model: { type: 'string', required: true, description: 'Model id within the provider.' },
        reasoning_effort: { type: 'string', description: 'Optional reasoning effort id.' },
      },
    },
    { type: 'null' },
  ],
})

/**
 * Map a tool-facing model parameter (cheap_model, standard_model,
 * high_tier_model) to the service's ModelRef key spelling (reasoning_effort →
 * reasoningEffort). undefined stays undefined (omit → patch-semantics
 * preserve) and null stays null (explicit clear).
 */
function toModelRef(value) {
  if (value === undefined || value === null) return value
  return {
    provider: value.provider,
    model: value.model,
    ...(value.reasoning_effort === undefined ? {} : { reasoningEffort: value.reasoning_effort }),
  }
}

/**
 * The policy section's text: the volatile Config read at ASSEMBLY time (the
 * provider runs on every prompt assembly), unwrapped and trimmed. A blank
 * value yields '' and the host drops empty sections at render (dsh
 * system-prompt src/index.ts renderPrompt, :349-352) — though registration is
 * also skipped up front for a blank current value (see registerRosterTools).
 * @param {() => unknown} getPolicy - thunk over the raw (possibly wrapped) field.
 * @returns {() => string} the section's text provider (PromptSection.text).
 */
const policyText = (getPolicy) => () => readString(getPolicy()).trim()

/**
 * The roster catalog's in-memory snapshot for the policy section.
 *
 * The section's text provider is synchronous (PromptSection.text resolves
 * per assembly, dsh system-prompt src/index.ts:79) while `store.all()` is
 * async, so the catalog cannot be read per assembly. The mount refreshes
 * this cache in the background: once right after registration, and again
 * after every template write. A refresh that fails keeps the last good
 * snapshot and reports itself through `status.write` — never by throwing,
 * since the provider runs inside prompt assembly and a throw there would
 * fail every lead step (the AGENTS.md containment rule).
 *
 * @param {{ all(): Promise<object[]> }} store - the roster store.
 * @param {{ write(stage: string, detail?: unknown): void }} [status] - staged
 *   status writer; records `catalog-refresh-failed` with the error text.
 * @returns {{ text(): string, refresh(): Promise<void>, dispose(): void }} the
 *   snapshot as renderCatalog text, the background refresh, and the disposer
 *   that stops a late refresh from writing into a torn-down mount.
 */
export function createCatalogCache(store, status) {
  let snapshot = ''
  let disposed = false
  const refresh = async () => {
    try {
      const templates = await store.all()
      if (!disposed) snapshot = renderCatalog(templates)
    } catch (error) {
      // Observed, recorded, contained: the last good catalog stays in place.
      status?.write('catalog-refresh-failed', String(error))
    }
  }
  return {
    text: () => snapshot,
    refresh,
    dispose: () => { disposed = true },
  }
}

/**
 * Register the roster tools: `spawn_agent_role` always (the "+" flow depends on
 * it), the authoring pair when `authoring` is true, and the dispatch-policy
 * prompt section (policy text plus the roster catalog) when the policy's
 * current text is non-empty.
 *
 * @param {object} scope - inject scope with `tools` and `systemPrompt`
 *   injected (accessing either on a scope that did not inject it throws in
 *   cordis — AGENTS.md 3).
 * @param {{
 *   saveTemplate(input: { id?: string, name: string, description?: string, prompt: string, cheapModel?: import('./store.js').ModelRef | null, standardModel?: import('./store.js').ModelRef | null, highTierModel?: import('./store.js').ModelRef | null, reuse?: 'role' | 'task' }): Promise<import('./store.js').RoleTemplate>,
 *   listTemplates(): Promise<import('./store.js').RoleTemplate[]>,
 * }} service - the `roles` remote (lib/roster-service.js); only the
 *   two methods above are called.
 * @param {{ store: { all(): Promise<object[]>, byId(id: string): Promise<object | undefined>, log: { add(record: { id: string, at: string, sessionId: string, templateId: string, templateName: string, memberName: string, reason: string, appliedModel: import('./store.js').ModelRef | null }): Promise<void> } }, subagents: object, getPolicy?: () => unknown, catalog?: ReturnType<createCatalogCache>, onToolsRegistered?: () => void }} deps
 *   - the roster store (template resolution), the subagents runtime the
 *     spawn tool creates members through, the thunk reading the volatile
 *     `dispatchPolicy` Config (the section registers only when it is given),
 *     an optional `catalog` ({@link createCatalogCache}) whose snapshot the
 *     section appends under the policy, and an optional hook run once every
 *     tool is registered (right before
 *     the policy section). Passed explicitly because this callback's inject
 *     list is `['tools', 'subagents', 'systemPrompt']` — services not
 *     injected on a scope throw on access (AGENTS.md 3).
 * @param {{ authoring?: boolean }} [options] - whether the authoring pair is
 *   registered (the `exposeAgentTools` toggle).
 * @returns {() => void} disposer unregistering everything in reverse
 *   registration order (the section, then the tools); each off is the exact
 *   disposer the service returned — dsh packages/core/tools/src/index.ts:128,
 *   system-prompt src/index.ts:545.
 */
export function registerRosterTools(scope, service, deps, options = {}) {
  const offs = []
  const register = (tool) => offs.push(scope.tools.register(tool))
  const authoring = options.authoring !== false
  const store = deps?.store
  // Volatile read on every use, like gitlab's getBaseUrl (never captured).
  // Only a caller that hands a thunk gets a policy section: the mount
  // (index.js) always does; a direct caller that passes none is registering
  // the tools alone, on a scope that may not carry `systemPrompt`.
  const getPolicy = deps?.getPolicy

  // ---- spawn (the single creation path, ADR-0011) ---------------------------
  register(defineTool({
    name: 'spawn_agent_role',
    description: 'Give a task to a team member of a configured role template, creating the member when the role has no idle one. The template carries three model tiers — cheap, standard (the default) and high; a tier the template does not configure runs on its standard model (fallback). Choose the tier by the task, following the dispatch policy in your instructions. Escalation basis: (1) every new task starts on the tier the policy assigns; (2) move one tier up only after a rework on the lower tier failed to pass; (3) a task brief that names a tier may start there. The tier follows the task, never the role. `reason` is required with tier high. Once nothing is left but waiting for members, end your turn — the runtime starts your next turn when a member settles; do not poll with wait_agent.',
    parameters: {
      template: {
        type: 'string',
        required: true,
        description: 'Template id (preferred) or exact template name.',
      },
      task: {
        type: 'string',
        description: 'Optional one-off task for this member, taken from the current conversation (e.g. "review the payments module").',
      },
      tier: {
        type: 'string',
        enum: ['cheap', 'standard', 'high'],
        description: 'Cost tier for this task: cheap, standard (the default) or high. high requires reason.',
      },
      reason: {
        type: 'string',
        description: 'One line stating the escalation basis (required with tier high).',
      },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: false,
    async execute(args, exec) {
      try {
        const agent = exec?.agent
        if (agent === undefined || agent === null) {
          return 'spawn_agent_role failed: it requires a calling agent (this tool runs inside an agent only)'
        }
        if (store === undefined) throw new Error('roster store is unavailable')
        // A high dispatch is refused before anything is looked up or
        // spawned: the basis is checked first, so nothing runs unexplained.
        const reason = args?.tier === 'high' ? requireReason(args?.reason) : undefined
        const template = await resolveTemplateRef(store, args?.template)
        const result = await spawnFromTemplate(scope, deps, {
          agent,
          template,
          task: args?.task,
          // Omitted stays omitted: spawnFromTemplate defaults it to `standard`.
          ...(args?.tier === undefined ? {} : { tier: args.tier }),
          signal: exec?.signal,
        })
        // High-tier use is audited (ADR-0013): every successful dispatch the
        // lead REQUESTED as `high` (args.tier — the gate is the request, never
        // the route the spawn happened to resolve to) appends one record to
        // the store's dispatch log with the escalation basis and
        // `appliedModel`: the route the member actually runs on (the
        // high-tier model, or the standard route on a fallback; null = the
        // child inherits the session route). A log write failure must not
        // undo a member that already started, so it maps to a warning on the
        // result instead of failing the dispatch — reported, not swallowed.
        let warning
        if (args?.tier === 'high') {
          try {
            await store.log.add({
              id: freshId(),
              at: new Date().toISOString(),
              sessionId: String(exec?.agent?.session?.id ?? ''),
              templateId: template.id,
              templateName: template.name,
              memberName: result.name,
              reason,
              appliedModel: result.model,
            })
          } catch (error) { warning = `high-tier use was not recorded (${String(error)})` }
        }
        return bounded({
          name: result.name,
          template: template.name,
          tier: result.tier,
          fallback: result.fallback,
          reused: result.reused,
          ...(result.compactOnReuse ? { compactOnReuse: true } : {}),
          // null = the child inherits the session route.
          model: result.model,
          ...(reason === undefined ? {} : { reason }),
          ...(warning === undefined ? {} : { warning }),
        })
      } catch (error) {
        return failure(error)
      }
    },
  }))

  if (authoring) {
    // ---- save (upsert by exact name) ---------------------------------------
    register(defineTool({
      name: 'roster_template_save',
      description: 'Create or update one roster role template (upsert by exact name: an existing template with the same name is updated in place, reusing its id). Omitted optional fields keep their stored values on update; cheap_model / standard_model / high_tier_model null clears the stored tier model.',
      parameters: {
        name: { type: 'string', required: true, description: 'Template name, unique across the roster.' },
        description: { type: 'string', description: 'Short human-facing description. Omit to keep the stored value when updating.' },
        prompt: { type: 'string', required: true, description: 'The system prompt members spawned from this template run with.' },
        cheap_model: MODEL_PARAM('Cheap-tier model: used when the lead dispatches with tier cheap. Omit to keep the stored value when updating; null clears it (cheap then runs on the standard model).'),
        standard_model: MODEL_PARAM('Standard-tier model, the template\'s default route. Omit to keep the stored value when updating; null means inherit the session model.'),
        high_tier_model: MODEL_PARAM('High-tier model for escalated tasks. Omit to keep the stored value when updating; null clears it (high then runs on the standard model).'),
        reuse: {
          type: 'string',
          enum: ['role', 'task'],
          description: 'What an idle member of this role is reused for: role (any task of this template, the default) or task (one task, then a new member per task). Omit to keep the stored value when updating.',
        },
        compact_on_reuse: {
          type: 'boolean',
          description: 'Compact a reused member\'s earlier history into a summary before it reads its next task (one extra model request per reuse). Needs the Agent Template preset in the session; off by default. Omit to keep the stored value when updating.',
        },
      },
      output: TEXT_OUTPUT,
      execute: async (args) => {
        try {
          // Upsert-by-name: resolve through the service's own read (one
          // operation, two callers — no duplicated lookup logic) and reuse
          // the matched record's id; no match creates fresh.
          const existing = (await service.listTemplates()).find((rec) => rec.name === args.name)
          const saved = await service.saveTemplate({
            ...(existing === undefined ? {} : { id: existing.id }),
            name: args.name,
            description: args.description,
            prompt: args.prompt,
            // Omitted keys stay absent (service patch semantics); null clears.
            ...(args.cheap_model === undefined ? {} : { cheapModel: toModelRef(args.cheap_model) }),
            ...(args.standard_model === undefined ? {} : { standardModel: toModelRef(args.standard_model) }),
            ...(args.high_tier_model === undefined ? {} : { highTierModel: toModelRef(args.high_tier_model) }),
            ...(args.reuse === undefined ? {} : { reuse: args.reuse }),
            ...(args.compact_on_reuse === undefined ? {} : { compactOnReuse: args.compact_on_reuse }),
          })
          return bounded({ id: saved.id, name: saved.name, updatedAt: saved.updatedAt })
        } catch (error) { return failure(error) }
      },
    }))

    // ---- list (prompt omitted) --------------------------------------------
    register(defineTool({
      name: 'roster_template_list',
      description: "List the roster's role templates as { id, name, description, cheapModel, standardModel, highTierModel, reuse, compactOnReuse, updatedAt } — prompt is deliberately omitted to keep context light. Read-only.",
      parameters: {},
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      execute: async () => {
        try {
          const records = await service.listTemplates()
          return bounded(records.map((rec) => ({
            id: rec.id,
            name: rec.name,
            description: rec.description,
            cheapModel: rec.cheapModel,
            standardModel: rec.standardModel,
            highTierModel: rec.highTierModel,
            reuse: rec.reuse,
            compactOnReuse: rec.compactOnReuse,
            updatedAt: rec.updatedAt,
          })))
        } catch (error) { return failure(error) }
      },
    }))
  }

  // ---- the dispatch policy + roster catalog (prompt section) --------------
  // Registered AFTER the tools. Anything that throws from here — the Config
  // getter inside the gate read, or section() (the real one throws a
  // TypeError on an invalid definition — dsh system-prompt src/index.ts:546-551)
  // — must not leave the tools half-registered behind a failed mount: this
  // function owns them until it returns, so it disposes them before
  // rethrowing the host's error unchanged. `onToolsRegistered` runs before
  // the gate read so the caller can tell this stage apart from a tool failure
  // (both throw from inside this call, before any disposer exists) and name
  // policy-failed rather than tools-failed.
  //
  // The section registers only for a non-empty policy: a blank
  // `dispatchPolicy` stays the documented "no section" switch, and the
  // catalog never overrides it. With a policy, the section carries the
  // policy plus the catalog cache's snapshot — possibly empty, since the
  // first snapshot lands in the background and the roster may be empty.
  const catalog = deps?.catalog
  if (getPolicy !== undefined) {
    try {
      // Before the gate read: a throwing Config getter must also count as
      // the policy stage (the flag is only consulted on a throw).
      deps?.onToolsRegistered?.()
      const policy = policyText(getPolicy)
      if (policy() !== '') {
        const sectionDispose = scope.systemPrompt.section({
          name: policySectionName,
          order: 2365, // after gitlab tool:gitlab (2360), before TOOL_GOAL (2400)
          // The text is user-editable, so it is registered LITERAL:
          // interpolate false (PromptSection.interpolate, system-prompt
          // src/index.ts:80-81) keeps a `{{…}}` typed on the Plugins page
          // from throwing every lead assembly (interpolate(), :399-421).
          interpolate: false,
          // The policy is re-read on every assembly (a Plugins-page edit
          // applies to the lead's next step); the catalog is the cache's
          // current snapshot.
          text: () => joinPolicyText(policy(), catalog === undefined ? '' : catalog.text()),
        })
        // The cache belongs to this registration: its disposer stops a late
        // refresh from writing into a torn-down mount.
        offs.push(() => { sectionDispose(); catalog?.dispose() })
        // The first snapshot lands in the background; the gate above read
        // only the POLICY (synchronously), never the store.
        catalog?.refresh()
      }
    } catch (error) {
      catalog?.dispose()
      disposeAll(offs)
      throw error
    }
  }

  return () => { disposeAll(offs) }
}

/**
 * Run every disposer in REVERSE registration order (the section first, then
 * the tools, newest tool first), each guarded: a disposer of an
 * already-torn-down fiber must not mask the ones after it.
 * @param {Array<() => void>} offs
 */
function disposeAll(offs) {
  for (let i = offs.length - 1; i >= 0; i--) {
    try { offs[i]() } catch { /* disposer of an already-torn-down fiber */ }
  }
}
