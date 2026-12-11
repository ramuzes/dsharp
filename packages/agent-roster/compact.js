/**
 * dsh-agent-roster, preset half: compact-on-reuse for roster members
 * (ADR-0015). This entry is NOT mounted by the bundle's Host row; it is
 * mounted inside a preset's `compaction` group — by the Agent Template
 * preset this package declares (cordis.patch.yml) — because `compaction` is
 * an isolated service each preset provides for itself (lib/compact-on-reuse.js
 * header). In a preset without it, a `compactOnReuse` template is stored and
 * dispatched as usual and no compaction happens.
 *
 * Both injected services are hard dependencies on purpose (AGENTS.md 3): the
 * entry stays unmounted until the roster's `agentRoster` service and the
 * preset's `compaction` engine exist, and accesses them only through this
 * scope.
 */
import Schema from '@deepseek-ai/schemastery'
import { toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { DEFAULT_MIN_SHADOWED_NODES, registerCompactOnReuse } from './lib/compact-on-reuse.js'

export const name = 'agent-roster-compact'
export const inject = ['agentRoster', 'compaction']

/** Row configuration of the preset entry. */
export const Config = Schema.object({
  minShadowedNodes: Schema.number().min(1).default(DEFAULT_MIN_SHADOWED_NODES)
    .description('Fewest earlier history items worth a summary request before a reused member reads its next task'),
})

/**
 * Mount the pre-step listener; the listener is owned by this fiber (cordis
 * disposes listeners with their registering fiber).
 * @param {import('@deepseek-ai/cordis').Context} ctx - preset-scoped context.
 * @param {{ minShadowedNodes?: unknown }} config - validated row config
 *   (the field may arrive as a schemastery reactive wrapper).
 */
export function apply(ctx, config) {
  registerCompactOnReuse(ctx, {
    pairing: toolPairingBalancedBefore,
    minShadowedNodes: config?.minShadowedNodes,
  })
}
