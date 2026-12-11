/**
 * dsh-agent-roles — Host half: Config schema and staged boot observability,
 * the storageDomain-backed template store, the `roles` template-CRUD
 * remote mounted on top of it, the agent tools — `spawn_agent_role` (the
 * always-on creation path, ADR-0011) plus roster_template_save /
 * roster_template_list behind the (non-volatile) exposeAgentTools toggle —
 * and the dispatch policy, a system-prompt section whose text is the volatile
 * `dispatchPolicy` Config field. Config arrives as reactive wrappers and is
 * read exclusively through readBoolean/readString (AGENTS.md, "Config values
 * arrive wrapped"), and every mount stage lands in the status file so a dead
 * mount names its stage.
 *
 * Structure follows the repo's apply() precedents (engram/airboard index.js):
 * stage 1 lands synchronously before any service is available; the wiring
 * body runs inside ctx.effect — cordis runs the body synchronously and runs
 * the returned disposer at fiber disposal (cordis fiber.d.ts
 * `effect(execute, label?)`; repo usage precedent packages/chrome-cdp/lib/wire.js:102)
 * — so anything registered below is disposed with this fiber (cleanup-safe).
 */
import Schema from '@deepseek-ai/schemastery'
import { readBoolean } from './lib/wire.js'
import { openStatus } from './lib/status.js'
import { openRosterStore } from './lib/store.js'
import { createStaging } from './lib/staging.js'
import { createMemberRegistry } from './lib/members.js'
import { registerRosterCommand } from './lib/roster-command.js'
import { RolesService } from './lib/roster-service.js'
import { registerRosterTools, createCatalogCache } from './lib/agent-tools.js'
import { DEFAULT_DISPATCH_POLICY } from './lib/policy.js'

/** @type {any} */
let serviceFactory = undefined

/**
 * Test seam: substitute the Remote service factory. The real one needs a
 * genuine cordis Context for Service registration, which unit fakes are not
 * — the feishu-gateway setDiagnosticsFactoryForTests precedent
 * (packages/feishu-gateway/index.js:29-36, consumed at index.js:178-183).
 * @param {((ctx: unknown, store: unknown) => unknown) | undefined} factory
 */
export function setServiceFactoryForTests(factory) { serviceFactory = factory }

/**
 * Row configuration. `exposeAgentTools` is deliberately NON-volatile: it
 * changes mount-time structure (which agent tools register), so edits take
 * effect after a plugin reload rather than live — the same ruling as engram's
 * daemonMode. `dispatchPolicy` IS volatile: it is only prompt text, re-read
 * at every prompt assembly (lib/policy.js). No secrets and no deployment
 * values live here.
 */
export const Config = Schema.object({
  exposeAgentTools: Schema.boolean().default(true)
    .description('Expose the roster_template_save / roster_template_list authoring tools to the model (spawn_agent_role is always on)'),
  dispatchPolicy: Schema.string().default(DEFAULT_DISPATCH_POLICY)
    .description('Standing instructions telling the lead which spawn_agent_role tier (cheap / standard / high) a task takes; an empty value registers no policy section'),
})

/**
 * Mount the plugin. Stage sequence (status file, engram pattern): apply →
 * wire-ready → storage-pending → (storage-degraded when the inject scope
 * still has no storageDomain; storage-open-failed when open() rejects) →
 * service-registered → done → tools-pending → tools-registered (from the
 * tools inject callback; its detail records whether the authoring pair was
 * included), or tools-failed / policy-failed with the error text (a contained
 * tool / dispatch-policy-section registration failure, rethrown). The store
 * opens inside inject(['storageDomain']) so a late service is waited for, not
 * missed by a one-shot get(). A host that never provides an injected service
 * stops at storage-pending or tools-pending. wire-failed carries the error
 * text and is rethrown so a dead mount stays loud rather than silently
 * degrading (packages/gitlab/index.js noteStage pattern; AGENTS.md
 * containment rule). The tools stage lands AFTER `done` on purpose: the file
 * keeps only the latest record, so a finished mount must still name its tools
 * state.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ exposeAgentTools?: unknown, dispatchPolicy?: unknown }} config -
 *   validated row config (fields may arrive as schemastery reactive wrappers).
 */
export function apply(ctx, config) {
  const status = openStatus(ctx)
  // Stage 1 lands synchronously, before any service is available.
  status.write('apply')

  ctx.effect(() => {
    let store = undefined
    let disposeStore = undefined
    try {
      // The ONLY config read in this file — through the unwrap helper,
      // never raw (a wrapper-typed field must not crash the boot path).
      // The authoring pair is gated on this value; spawn_agent_role is not.
      const exposeAgentTools = readBoolean(config.exposeAgentTools)
      status.write('wire-ready', { exposeAgentTools })
      // Do not open the store here. ctx.get('storageDomain') at effect time
      // misses a service provided later in boot and then never retries; the
      // 2026-11-30 mount stayed in memory and the Settings list hid the file.
      // inject(['storageDomain']) runs once the service is active and re-runs
      // if it changes (cordis registry.ts inject).
      status.write('storage-pending')
      // The dialog stages its member request here; the /agent-role command (its
      // own inject callback below) takes it (ADR-0012). The store, the
      // service and both callbacks live in the storage inject so none of
      // them can bind a memory store created before the domain exists.
      ctx.inject(['storageDomain'], (storageScope) => {
        try {
        const domain = storageScope?.storageDomain ?? storageScope?.get?.('storageDomain')
        store = openRosterStore({ get: (name) => (name === 'storageDomain' ? domain : undefined) }, status)
        disposeStore = () => store?.dispose?.()
        const staging = createStaging()
        // The lead's created members, for resident reuse (ADR-0013): one
        // registry per mount, shared by the tool and the command so a member
        // either of them created can take the other's next task.
        const registry = createMemberRegistry()
        // The policy section's catalog snapshot (0.5.0). Its text provider
        // is synchronous and the store is not, so the section reads this
        // cache; template writes refresh it. Created here, before either
        // writer exists, so the tools callback can request the first
        // snapshot and every later write can find it.
        const catalog = createCatalogCache(store, status)
        // Refresh after a template WRITE, whichever caller made it — the
        // Settings editor through the Remote, or roster_template_save. Both
        // end in store.put / store.delete, so the store handle is wrapped
        // once here instead of at each caller: a new write path cannot
        // silently leave the catalog stale. The wrapped methods keep the
        // original contract (return value and rejection pass through).
        for (const method of ['put', 'delete']) {
          const original = store[method].bind(store)
          store[method] = async (...args) => {
            const result = await original(...args)
            catalog.refresh()
            return result
          }
        }
        const mounted = { tools: false, command: false }
      // The registry is passed in, never assigned afterwards: the test seam's
      // factory may return anything (lib/roster-service.js `members`).
      const factory = serviceFactory
        ?? ((ctx2, store2, staging2, members2) => new RolesService(ctx2, store2, staging2, members2))
      // The lead's member registry is also the compact-on-reuse hand-off
      // (ADR-0015): a reuse sets a mark here (lib/spawn.js) and the preset
      // companion takes it through the service (lib/roster-service.js).
      const roster = factory(ctx, store, staging, registry)
      status.write('service-registered')
      status.write('done')
      // The tools inject below may not run for a long time (or ever, on a host
      // without the subagents service). Claiming `done` as terminal would hide
      // that, so the next record names the pending state; the inject callback
      // overwrites it with tools-registered / tools-failed.
      status.write('tools-pending')

      // ---- model-facing tools + the dispatch policy -------------------------
      // `spawn_agent_role` is registered regardless of the toggle: the lead
      // creates members with it from the conversation (ADR-0011; the dialog
      // itself creates members through the `/agent-role` command, ADR-0012), so
      // gating it would take that path away. Only the authoring pair follows the
      // `exposeAgentTools` toggle, which is structural (non-volatile Config):
      // edits apply after a plugin reload, not live. The dispatch policy — the
      // text behind spawn_agent_role's "the dispatch policy in your instructions"
      // — is a system-prompt section (lib/policy.js) registered on this same
      // callback, so `systemPrompt` is injected as a hard dependency: on a
      // host that does not provide it the callback never runs and the mount
      // sits at tools-pending. All three names are
      // injected on purpose — accessing one on a scope that did not inject it
      // throws in cordis ("cannot get property ... without inject") — the
      // airboard/engram registration pattern (packages/airboard/index.js:245,
      // packages/engram/index.js:122). Cordis runs the callback once the
      // services are available and runs the returned disposer at that inject
      // fiber's disposal, so the tools and the section unregister with the
      // plugin even though they outlive this effect body.
      {
        ctx.inject(['tools', 'subagents', 'systemPrompt'], (toolScope) => {
          // The policy is read through a THUNK, never captured: the section's
          // text provider calls it at every prompt assembly, so a volatile
          // edit on the Plugins page reaches the lead's next step with no
          // remount (gitlab getBaseUrl precedent, packages/gitlab/lib/agent-tools.js:89-91).
          // Host mechanism: a volatile-only change is committed into the
          // RUNNING fiber's config refs, no remount — `_commitVolatile` calls
          // `updateVolatile(ref, source)` on the live refs and emits
          // `loader/volatile-update` (vendor/loader/src/config/entry.ts:173-205).
          const getPolicy = () => config.dispatchPolicy
          // Containment on this entry point (AGENTS.md): a registration
          // failure names its stage with the error text, then rethrows — the
          // status file is the live-mount diagnosability contract, so the
          // last record must never sit at `done` over a dead registration
          // (engram index.js:257-259 / airboard index.js:262-265 pattern).
          // Two stages: the tools register first, so a throw from that half is
          // tools-failed; the policy section registers after them
          // (lib/agent-tools.js), so a throw once the tools are up is
          // policy-failed. registerRosterTools tells the two apart through the
          // hook (it throws before returning a disposer in either case) and
          // has already disposed the tools it registered by the time a
          // section error reaches here — no half-registered mount survives.
          let toolsUp = false
          try {
            const offTools = registerRosterTools(toolScope, roster, {
              store, subagents: toolScope.subagents, registry, getPolicy, catalog,
              onToolsRegistered: () => { toolsUp = true },
            }, { authoring: exposeAgentTools })
            mounted.tools = true
            status.write('tools-registered', { authoring: exposeAgentTools, command: mounted.command })
            return () => { offTools() }
          } catch (error) {
            status.write(toolsUp ? 'policy-failed' : 'tools-failed', String(error))
            throw error
          }
        })
      }

      // ---- the /agent-role command (ADR-0012) -----------------------------------
      // How the "+" dialog creates a member: it stages the request through the
      // remote and runs `/agent-role`, which leaves two log-only lifecycle events
      // and no model message (the `/compact` path). Registered independently
      // of the tools so a host without the commands service keeps spawn_agent_role.
      // Both services are injected on purpose (AGENTS.md 3): the handler
      // spawns through `subagents`.
      ctx.inject(['commands', 'subagents'], (commandScope) => {
        try {
          const offCommand = registerRosterCommand(commandScope, { store, staging, registry })
          mounted.command = true
          // One terminal record names both mounts, whichever lands last.
          status.write(mounted.tools ? 'tools-registered' : 'command-registered',
            { authoring: exposeAgentTools, command: true })
          return offCommand
        } catch (error) {
          status.write('command-failed', String(error))
          throw error
        }
      })

        // Release the opened domain with this inject fiber (caller-owns-handle,
        // lib/store.js dispose) so a remount never hits 'already-open'.
        return () => { store?.dispose?.() }
        } catch (error) {
          // The callback runs after the effect's try has returned. Contain the
          // failure here: release the domain, name the stage, rethrow.
          disposeStore?.()
          status.write('wire-failed', String(error))
          throw error
        }
      })

      // The effect disposer covers an unload that happens before the inject
      // callback's own disposer runs (the test host calls it directly).
      return () => { disposeStore?.() }
    } catch (error) {
      // Same containment as the mount path: name the stage, release what already
      // opened, then rethrow — a dead mount stays loud.
      disposeStore?.()
      status.write('wire-failed', String(error))
      throw error
    }
  }, 'dsh-agent-roles: store and service wiring')
}
