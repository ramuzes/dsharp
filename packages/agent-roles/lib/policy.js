/**
 * The dispatch policy: the standing text that tells the lead which cost tier
 * (cheap / standard / high) a spawn_agent_role dispatch takes. It is delivered as
 * a system-prompt section registered on the tools callback (lib/agent-tools.js
 * registerRosterTools, mounted from index.js), so the `spawn_agent_role` tool
 * description's "following the dispatch policy in your instructions" refers to
 * this text.
 *
 * The text is a volatile Config field (index.js Config.dispatchPolicy) whose
 * default is DEFAULT_DISPATCH_POLICY; the section's text provider re-reads the
 * field at every prompt assembly (dsh packages/core/system-prompt/src/index.ts
 * PromptSection.text: string | ((context) => string), :79, resolved at :782),
 * so a Plugins-page edit applies to the lead's next step without a remount.
 *
 * Since 0.5.0 the section also carries the ROSTER CATALOG — one line per
 * template — so the lead reads which roles exist before it reaches for the
 * plain `subagent` tool. The catalog is read from a small cache maintained
 * by the mount (lib/agent-tools.js createCatalogCache): the section's text
 * provider is SYNCHRONOUS while the store is async, so it cannot read the
 * store per assembly.
 */
import { TIERS, usableModel } from './tiers.js'

/**
 * The built-in dispatch policy. Two parts: the DELEGATION rule — before the
 * lead creates a subagent with the plain `subagent` tool it checks the
 * roster catalog below for a matching role and hands the task to
 * `spawn_agent_role` instead — and the TIER rule, which tells it which cost tier
 * that dispatch takes.
 */
export const DEFAULT_DISPATCH_POLICY = `Before creating a subagent, first check the roster catalog below (the role templates configured for spawn_agent_role). When the task matches a template's role, dispatch it with spawn_agent_role rather than the plain subagent tool: the member then runs on the model tiers the template configures, carries the role's standing instructions, and an idle member of the role is reused instead of created anew. Use the plain subagent tool only when no template fits the task, or when the task needs a subagent that inherits this conversation's context.

Choosing a tier for spawn_agent_role (cheap / standard / high):
- Mechanical work — an isolated change with a complete spec, one or two files, code already written in the plan text, a small single-file review — takes cheap.
- Integration and judgment — multi-file coordination, debugging, pattern matching, implementing from a prose description, reviewing an integration-heavy diff — takes standard. Standard is also the floor for anything that needs several turns: a cheaper model's extra turns cost more than the saving.
- Architecture, design and the final whole-branch review take high.
- A stuck fix loop (rounds 4-5) moves one tier above the member that got stuck.
- State the tier on every dispatch. The tier follows the task, never the role.`

/**
 * Logical name of the policy's prompt section (PromptSection.name — the
 * nearest scope and latest registration in that scope win, dsh system-prompt
 * src/index.ts:66-67). `tool:` prefixed like the gitlab precedent
 * (packages/gitlab/lib/agent-tools.js:98).
 */
export const policySectionName = 'tool:agent-roster-policy'

/**
 * The heading above the rendered catalog. It names the tool the catalog
 * serves, so the connection to the delegation rule above it is explicit.
 */
export const CATALOG_HEADING = 'Roster catalog (spawn_agent_role templates):'

/**
 * Describe a template's description for one catalog line: a sentence
 * fragment, first letter lower-cased, with a trailing period. An empty
 * description yields ''.
 * @param {string} description
 * @returns {string}
 */
function descriptionClause(description) {
  const text = typeof description === 'string' ? description.trim() : ''
  if (text === '') return ''
  const sentence = text.endsWith('.') ? text : `${text}.`
  return `${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}`
}

/**
 * The tiers a template configures a model of its own for, cheapest first.
 * Routes are deliberately NOT rendered: the lead names a tier and never a
 * model (ADR-0013), so a route in the prompt would only invite it to pick one.
 * @param {{ cheapModel?: unknown, standardModel?: unknown, highTierModel?: unknown }} template
 * @returns {string[]}
 */
function configuredTiers(template) {
  return TIERS.filter((tier) => usableModel(template[`${tier === 'high' ? 'highTier' : tier}Model`]) !== null)
}

/**
 * Render the roster catalog: one line per template, in the store's order.
 * @param {ReadonlyArray<{ id: string, name: string, description?: string, cheapModel?: unknown, standardModel?: unknown, highTierModel?: unknown }>} templates
 * @returns {string} the heading plus one line per template, or '' when the
 *   roster is empty.
 */
export function renderCatalog(templates) {
  if (!Array.isArray(templates) || templates.length === 0) return ''
  const lines = templates.map((template) => {
    const clause = descriptionClause(template.description)
    const tiers = configuredTiers(template)
    const tierText = tiers.length === 0 ? 'none configured (runs on the session model)' : tiers.join(', ')
    return `- ${template.name} (${template.id})${clause === '' ? '' : ` — ${clause}`} Tiers: ${tierText}.`
  })
  return [CATALOG_HEADING, ...lines].join('\n')
}

/**
 * The policy section's text: the (possibly empty) policy followed by the
 * (possibly empty) catalog, separated by one blank line. Either may be
 * empty; both empty yields '' (the host drops an empty section).
 * @param {string} policy - trimmed policy text.
 * @param {string} catalog - renderCatalog output.
 * @returns {string}
 */
export function joinPolicyText(policy, catalog) {
  return [policy, catalog].filter((part) => part !== '').join('\n\n')
}
