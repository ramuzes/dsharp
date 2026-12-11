/**
 * Compact-on-reuse, preset half (ADR-0015): the `agent/pre-step` listener
 * that compacts a reused member's earlier history before it reads its next
 * task. It is mounted by the package's preset entry (compact.js) INSIDE the
 * preset's `compaction` group, never by the Host row: `compaction` is an
 * isolated service each agent preset provides for itself (dsh
 * packages/bundle/web-app/presets/standard.patch.yml — `isolate: {compaction:
 * true}`), so a top-level plugin's listener is dispatched but can never reach
 * the engine (verified on a real host, 2026-12-11).
 *
 * Why this hook and this moment (dsh packages/core/agent-loop/src/agent.ts
 * preStep): the loop runs `agent/pre-step` before every model request as a
 * waterfall — listeners in registration order, each given `next`, calling it
 * exactly once — and the step's claimed input is committed to history only
 * after `step/start`. So at the first step of the member's new turn its
 * surface holds exactly the earlier conversation, the task is not yet in it,
 * and an open turn exists, which is what the public
 * `compaction.compactRegion(start, end, agent, signal)` requires (the same
 * call compaction-basic makes from its own pre-step listener,
 * packages/compaction/compaction-basic/src/index.ts:412). After compaction
 * the loop rebuilds the system prompt at the head before the request.
 *
 * The listener is a pass-through: it never rejects a step, and a failed
 * compaction is logged and reported, then the step continues with the
 * uncompacted history — the member still gets its task.
 */

/**
 * Fewest shadowed surface nodes worth a summary request. Below it the reuse
 * costs more than it saves (one extra model request carrying the history).
 */
export const DEFAULT_MIN_SHADOWED_NODES = 4

/** Unwrap a config field and coerce to a non-negative integer (else fallback). */
function readCount(value, fallback) {
  const raw = typeof value?.get === 'function' ? value.get() : value
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : fallback
}

/** Optional service lookup: explicit deps win, else the scope's name lookup. */
const service = (scope, deps, name) => (deps?.[name] !== undefined ? deps[name] : scope?.get?.(name))

/**
 * The surface range to compact before a reused member's next task: everything
 * after the initial system message, keeping the last node verbatim, with the
 * end moved back to a cut that does not separate a tool call from its result.
 * The same selection compaction-basic's `compactNow` makes with no retained
 * tail budget (compaction-basic src/region.ts selectCompactableRange with
 * retainTokens 0); that helper is not exported from the package entry, so the
 * few lines are restated here over the public pairing check.
 * @param {{ surface: { nodes: readonly number[] }, eventAt(seq: number): { type?: string } | undefined }} session
 *   - the member's Session (only `surface.nodes` and `eventAt` are read).
 * @param {(session: object, seq: number) => boolean} pairing
 *   - `toolPairingBalancedBefore` from @deepseek-ai/dsh-compaction.
 * @param {{ minShadowedNodes?: number }} [options] - fewest nodes worth a summary.
 * @returns {{ start: number, end: number } | null} inclusive surface seqs, or null.
 */
export function selectHistoryRange(session, pairing, { minShadowedNodes = DEFAULT_MIN_SHADOWED_NODES } = {}) {
  const nodes = session?.surface?.nodes ?? []
  if (nodes.length === 0) return null
  const firstIdx = session.eventAt(nodes[0])?.type === 'system/message' ? 1 : 0
  // The last node is kept: it is the member's most recent reply.
  let keep = nodes.length - 1
  while (keep > firstIdx && !pairing(session, nodes[keep])) keep -= 1
  if (keep - firstIdx < Math.max(minShadowedNodes, 1)) return null
  return { start: nodes[firstIdx], end: nodes[keep - 1] }
}

/**
 * Register the pre-step listener on the companion's scope.
 * @param {object} scope - the companion plugin's context: it injected
 *   `agentRoster` and `compaction` (accessing a service a scope did not
 *   inject throws — AGENTS.md 3), and owns the listener with its fiber.
 * @param {{
 *   agentRoster?: object, compaction?: object, logger?: { warn(text: string): void },
 *   pairing: (session: object, seq: number) => boolean, minShadowedNodes?: unknown,
 * }} deps - explicit services (test seam / DI); `pairing` is always given by
 *   the entry (compact.js).
 * @returns {() => void} the listener's disposer.
 */
export function registerCompactOnReuse(scope, deps) {
  const logger = service(scope, deps, 'logger')
  const minShadowedNodes = readCount(deps?.minShadowedNodes, DEFAULT_MIN_SHADOWED_NODES)
  return scope.on('agent/pre-step', async (payload, next) => {
    const agent = payload?.agent
    if (agent === undefined || agent === null) return next()
    const childId = String(agent.id)
    const signal = payload.signal
    try {
      // The mark is taken first, so one reuse compacts once however many
      // steps its turn takes.
      const roster = service(scope, deps, 'agentRoster')
      if (roster?.takeCompactionMark?.(childId) !== true || signal?.aborted === true) return next()
      const session = agent.session
      const range = selectHistoryRange(session, deps.pairing, { minShadowedNodes })
      if (range === null) {
        roster?.noteCompaction?.({ outcome: 'skipped', childId, reason: 'history too short' })
        return next()
      }
      const engine = service(scope, deps, 'compaction')
      const result = await engine.compactRegion(range.start, range.end, agent, signal)
      const shadowedNodes = session.surface.nodes.filter((seq) => seq >= range.start && seq <= range.end).length
      roster?.noteCompaction?.({ outcome: 'compacted', childId, shadowedNodes, shadowedTokens: result?.shadowedTokenCount })
    } catch (error) {
      // Containment (AGENTS.md): the member must still get its task.
      try {
        logger?.warn?.(`agent-roster: compact-on-reuse failed for member "${childId}": ${error?.message ?? String(error)}`)
        service(scope, deps, 'agentRoster')?.noteCompaction?.({ outcome: 'failed', childId, error: error?.message ?? String(error) })
      } catch { /* reporting is best effort — never throw into the loop */ }
    }
    return next()
  })
}
