/**
 * Cost tiers (ADR-0013): the lead names a tier — `cheap`, `standard` or
 * `high` — and the plugin resolves it from the template's stored models, so
 * the agent can no longer pick an arbitrary route or inherit its own. A tier
 * without a model of its own falls back to the standard route. The user's
 * per-spawn choice in the "+" dialog (an explicit model object, or `null` for
 * inherit) is unchanged; that choice is validated by `parseModelChoice` here
 * and applied by the caller (lib/spawn.js), which reports its tier through
 * `tierOfModel` so reuse (ADR-0013) can key a member by route regardless of
 * who chose it.
 */
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { ModelRef } from './store.js'
import { readString } from './wire.js'

/**
 * Validate an explicit per-spawn model choice and return it as a ModelRef.
 * Unlike stored data an explicit choice is REFUSED when invalid: the caller
 * asked for one particular route, so silently running another would create
 * the wrong member. Shared by the spawn, the tools and the dialog's staging.
 * @param {unknown} value - `{ provider, model, reasoningEffort? }`.
 * @returns {{ provider: string, model: string, reasoningEffort?: string }}
 * @throws {RemoteError} `roster/bad-request` with the issues.
 */
export function parseModelChoice(value) {
  const parsed = ModelRef.safeParse(value)
  if (!parsed.success || parsed.data.provider === '' || parsed.data.model === '' || parsed.data.reasoningEffort === '') {
    // An empty effort is refused for the same reason the host's own
    // delegation tool refuses it (tool-subagent/src/index.ts:92).
    const issues = parsed.success
      ? [{ path: 'provider, model, reasoningEffort', message: 'must be non-empty' }]
      : parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
    throw new RemoteError('roster/bad-request',
      `model rejected / 模型不合法: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`, { issues })
  }
  return parsed.data
}

/** The tiers a lead may request, cheapest first. */
export const TIERS = Object.freeze(['cheap', 'standard', 'high'])

/**
 * The non-empty-model rule, stated once and shared with the WRITE schema's
 * refines (lib/roster-service.js): a ref names a route only with both a
 * provider and a model.
 */
export const nonEmptyModel = (ref) => ref.provider !== '' && ref.model !== ''

/** An absent reasoning effort and an empty one name the same route. */
const effortOf = (model) => (typeof model?.reasoningEffort === 'string' ? model.reasoningEffort : '')

/**
 * A stored model as a usable route, or null. Stored data is defensive (it can
 * predate a schema change): an absent ref, or one with an empty provider or
 * model, is schema-legal but not a route a child could run on, so it degrades
 * to "inherit" instead of failing the spawn.
 * @param {unknown} value - stored `{ provider, model, reasoningEffort? }` or null.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | null}
 */
export function usableModel(value) {
  if (value === null || value === undefined) return null
  const parsed = ModelRef.safeParse(value)
  if (!parsed.success || !nonEmptyModel(parsed.data)) return null
  return parsed.data
}

/**
 * Whether two routes are the same model: exact on provider, model and effort.
 * @param {object | null} a
 * @param {object | null} b
 * @returns {boolean}
 */
export function sameModel(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return (a === null || a === undefined) && (b === null || b === undefined)
  return a.provider === b.provider && a.model === b.model && effortOf(a) === effortOf(b)
}

/**
 * Classify an explicit per-spawn model against a template's stored tier
 * models: the tier whose model it equals, else `custom`. Exact on provider,
 * model and effort (`sameModel`). Precedence high → standard → cheap when a
 * stored model is configured for more than one tier; it only affects the
 * reported tier NAME, never the route.
 * @param {{ cheapModel?: unknown, standardModel?: unknown, highTierModel?: unknown }} template
 * @param {object} model - a validated ModelRef.
 * @returns {'cheap' | 'standard' | 'high' | 'custom'}
 */
export function tierOfModel(template, model) {
  if (sameModel(model, usableModel(template.highTierModel))) return 'high'
  if (sameModel(model, usableModel(template.standardModel))) return 'standard'
  if (sameModel(model, usableModel(template.cheapModel))) return 'cheap'
  return 'custom'
}

/**
 * Resolve the route one member runs on for a requested cost tier.
 *
 * `standard` (the default) is the template's own standard route — null when
 * it has none (the member inherits the session route); it never reports a
 * fallback. `cheap` and `high` run on their own model when it is usable; an
 * absent or unusable one falls back to the standard route and reports
 * `fallback: true` — the lead asked for a tier the template does not
 * configure, and must learn which route it got. The result's `tier` is the
 * tier REQUESTED (the route it resolved to is `model`), so a caller can tell
 * a fallback from a direct hit without comparing models.
 *
 * The dialog's per-spawn override is NOT applied here: the caller validates it
 * (`parseModelChoice`), classifies it (`tierOfModel`) and treats `null` as
 * inherit on the standard tier.
 *
 * @param {{ id: string, name: string, cheapModel?: unknown, standardModel?: unknown, highTierModel?: unknown }} template
 * @param {{ tier?: unknown }} [choice]
 * @returns {{ model: object | null, tier: 'cheap' | 'standard' | 'high', fallback: boolean }}
 * @throws {RemoteError} `roster/bad-request` for a tier outside `TIERS`.
 */
export function resolveMemberModel(template, { tier } = {}) {
  const requested = tier === undefined ? 'standard' : tier
  if (!TIERS.includes(requested)) {
    throw new RemoteError('roster/bad-request', `tier must be one of ${TIERS.join(', ')} / tier 只能是 ${TIERS.join(', ')}`, { field: 'tier', tier })
  }
  const own = requested === 'cheap' ? usableModel(template.cheapModel)
    : requested === 'high' ? usableModel(template.highTierModel)
      : usableModel(template.standardModel)
  const standard = requested === 'standard' ? own : usableModel(template.standardModel)
  if (requested === 'standard' || own !== null) return { model: own, tier: requested, fallback: false }
  return { model: standard, tier: requested, fallback: true }
}

/**
 * The lead's basis for a `high` dispatch, trimmed. Required: every escalation
 * must be explainable against the plan.
 * @param {unknown} reason
 * @returns {string} the non-empty reason.
 * @throws {RemoteError} `roster/bad-request` when blank.
 */
export function requireReason(reason) {
  const trimmed = readString(reason).trim()
  if (trimmed === '') {
    throw new RemoteError('roster/bad-request',
      'reason is required with tier "high" — state the escalation basis / 使用 high 档位必须填写理由', { field: 'reason' })
  }
  return trimmed
}
