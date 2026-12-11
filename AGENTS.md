# AGENTS.md — Working Rules for Agents on This Repo

Rules distilled from the feishu-gateway development cycle; they apply to
every plugin in this repository. Plugin-specific notes live in each
plugin's own README.

## 1. Integration Testing Must Observe the Real Host

Unit tests with hand-written fakes are not enough: the two worst bugs of
this repository (an unhandled `TypeError` from a missing `AbortSignal`
argument, and a bare-array vs `{items}` return-shape mismatch that killed
the whole host process) both passed a 100% green fake-based suite.

- **A background dsh host is part of the test loop.** When you change
  plugin behavior, verify against a real host process (a dedicated test
  profile), not only `node --test`. The agent itself owns this loop: start
  the host, drive the plugin, read the host log / plugin status and event
  files, and confirm the plugin did not destabilize the host.
- **Monitor host impact, not just plugin output.** Watch for the host's
  fatal path (`dsh: fatal load failure` — any dangling rejected promise
  kills the process), crashes, and silent degradation. A plugin bug must
  never take the host down; every plugin entry point stays wrapped in
  containment (e.g. `safely()` / `guarded()` wrappers).
- **Fakes must replicate real strictness.** A fake that is more forgiving
  than the real interface (missing required parameters, looser return
  shapes) makes the suite lie. Fakes mirror real signatures exactly —
  including bare dereferences — and return shapes must match the real API.
- **No fire-and-forget assertions.** Await side effects (or flush) before
  asserting; a snapshot taken while a send is still queued proves nothing.
- **The suite must run against the host's framework builds.** Test fakes are
  not the only way to lie to a suite: the pinned devDependencies are another.
  The feishu suite pinned `@deepseek-ai/cordis@4.1.0` while the host ran
  `4.2.0-alpha.3`, so `ctx.root` resolved in every test and threw in
  production. After every DSH upgrade, compare the host's
  `vendor/cordis/package.json` and peer-package versions with the plugin's
  devDependencies before trusting a green run.
- **Containment must hold on an INACTIVE context too (feishu 0.2.0
  incident).** Two coupled defects took the host down with `dsh: fatal load
  failure`. (1) A boot effect that scheduled its transport BEFORE fallible
  registrations leaked a ZOMBIE socket when a later line threw: the fiber
  rolled back, the scheduled start still connected, and nothing owned its
  disposer. Feishu shares one app's events across its live connections, so
  the zombie stole inbound messages from the healthy mount. (2) Its error
  handler then read `scope.logger` on the disposed fiber — every service read
  throws there (`cannot get required service … in inactive context`) — and
  that throw inside a `.catch` became an unhandled rejection. Rules: register
  everything fallible first and start the transport last; own it from the
  first moment (a `disposed` flag stops a start that resolves after unload);
  never touch a context service inside an error path — wrap the log call and
  fall back to `console.error`. A host crash after a remount, or "some
  messages get no reply", means: count the live connections, restart the host
  to clear zombies, and fix the leak.
- **Process management rules** (learned from two self-inflicted kills):
  stop hosts by exact pid (pid file / managed background job), never
  `pkill -f` with a pattern that can match your own shell or another
  profile's host. Long-running test hosts run as managed background jobs,
  not shell `&`.
- **Per-instance state.** Plugin state/status files are named per profile
  or per instance; never assume a single host instance owns `~/.dsh`.

## 2. Interface Conformance: External Services vs. the dsh Host

Every plugin in this repository sits between at least one *external*
service and the *internal* dsh platform. Both sides have mandatory
conformance rules.

### 2a. External services (any third-party SDK or API)

- **Follow the external protocol strictly.** Do not guess payload shapes
  from examples or analogy. Before writing parsing code, log the raw
  payload (`JSON.stringify`) to the event log and build against what
  actually arrives.
- **Verify members exist before calling them.** Any field or method taken
  from an external service must be confirmed against its shipped types or
  source first — plausibility is not existence.
- **Silent filtering is a defect.** Every filtered/dropped inbound path
  counts and logs its reason; a 100% filter rate must surface loudly, not
  swallow traffic.

### 2b. The dsh host (internal interfaces)

- **The source code is the single source of truth.** dsh ships no stable
  interface contract for in-process plugin consumers beyond TypeScript
  types a JS plugin cannot see. Where documentation is absent or unclear,
  read the dsh code in the checkout and conform to what it actually does —
  never guess, never invent a member, never work around a missing interface
  with assumptions. If an interface you need genuinely does not exist, say
  so explicitly and surface the gap instead of bypassing it.
- **Use the highest-level interface that exists.** Compose through the
  business orchestration layer (e.g. `sessionController` — the same Remote
  surface the Web GUI speaks), not the low-level primitives (`agents`
  create/resume, manual preset setup, hand-built queueing). "I can inject
  the low-level service" does not mean "I should use it". The official
  clients (Web GUI, dsh-mobile) define the correct integration shape: a
  plugin is another browser, translating protocols, not an orchestrator
  rebuilding what the host already guarantees (preset-faithful resume,
  model resolution, idempotent request ids, single-writer semantics).
- **Hand-writing framework-level code is a stop signal.** The moment you
  are hand-assembling setup callbacks, lifecycle resume, queue/steer
  semantics, or catalog assembly, stop and check whether the host already
  provides it.
- **Match the host's design philosophy; do not improvise.** Error codes are
  namespaced and typed (e.g. `session/writer-held`, `session/agent-busy`) —
  translate them, don't probe around them. Configuration uses the host's
  schema system with its exact semantics (volatile = live-editable AND
  persisted). Persistence goes through host services (`storageDomain` with
  the schema flavor it actually validates with). Optional services are
  resolved by name. When the host models failure as a legal state (silent
  filter, inject-wait, fail-open), add your own assertion at the boundary —
  do not trust the framework to report your mistakes.

## 3. Live-Mount Pitfalls (the airboard 0.2.0 incident)

Three host behaviors that unit tests cannot see, each of which kept a
correct-looking plugin completely dead in production while every suite
stayed green.

- **Config values arrive wrapped, never trust them as plain strings.** The
  Loader hands plugin config fields as schemastery reactive wrappers —
  objects with `.get()` — not `string`s. Raw use dies with
  `TypeError: x.replace is not a function` at mount. EVERY config read goes
  through the `readString` helper (`typeof value?.get === 'function' ?
  value.get() : value`); never call string methods on a config field
  directly, in any code path, including ones "only used at boot".
- **Every service touched must be in the inject list.** Accessing a service
  on a scope that did not inject it throws (`cannot get property ... without
  inject`). If a callback touches `tools`/`systemPrompt`/anything, those
  names belong in the `ctx.inject([...])` list of THAT callback. Test fakes
  must model this strictness: build inject scopes that expose only the
  injected services.
- **Scoped carriers filter listeners by scope tag, and the root context is
  `ctx[Context.root]` — there is NO `ctx.root`.** `session/event`,
  `approval/request` and `user-questions/request` are dispatched with a
  `scopeTarget` carrier whose filter admits untagged listeners and listeners
  tagged with the dispatch key or one of its ancestors
  (`packages/core/scope/src/index.ts`, `scopeTarget`); a `{ global: true }`
  listener bypasses the filter (`vendor/cordis/src/events.ts`, `_resolve`).
  The application root is the SYMBOL-keyed `ctx[Context.root]`
  (`vendor/cordis/src/context.ts`). The string property `ctx.root` existed in
  cordis 4.1.0 and is gone in the host's 4.2.0-alpha.3, where reading it
  throws `cannot get property "root" without inject` — the feishu-gateway
  0.1.3–0.1.7 outbound outage. Take the root through the exported symbol,
  name the cordis version a registration rule was verified against, and
  verify dispatch propagation against the REAL cordis + dsh-scope, not fakes.
- **A remount can reuse the process's cached module.** Reinstalling or
  hot-reloading a plugin re-runs `apply` from the module already in the ESM
  cache — code edits made after the first load never execute until the
  module cache is busted (`remove_bundle` + `install_bundle` does; a plain
  enable/disable may not) or the host restarts. When a fix "doesn't take",
  check this before re-debugging — and confirm it with a positive marker (a
  new module-level constant written to a file the host demonstrably writes),
  never with a missing file alone (see section 4).
- **A surviving old fiber masks a dead new mount.** Routes/services from a
  previously mounted fiber keep working after a failed remount, so "the
  proxy responds" proves nothing about the CURRENT code. Every mount writes
  a stage record (apply → inject → registered/failed with the error text) to
  a status file under `~/.dsh` — env-overridable so tests never overwrite
  the real one — and the record is checked after every live change.

- **A failed install batch can leave the client boot graph stale (dsh-gitlab
  0.1.1 incident).** The client-modules registry recomposes only on loader
  `internal/plugin` fiber events; an install whose `application` stage failed
  (e.g. another bundle's import error) can consume the event without
  recomposing, so a bundle's browser half stays absent from
  `window.__DSH_BOOT__` — Host half healthy, Plugins-page config card
  silently missing. Verify the SERVED graph, not the page:
  `curl -N http://<host>/plugins/events` prints the live `entries` (open
  endpoint, no auth). Fix by forcing a fiber event (`plugin_manager
  set_plugin` disable → enable the row); confirm the entry and its combo URL
  (`plugins/??<pkg>/client.js&rev=…`) appear, then reload the page.

## 4. The Agent Runs Sandboxed by Default (ghost files)

Unless the user launched the session with wider access, every shell and
file-tool call runs under the DSH file sandbox (read the `Current DSH file
policy` line of the session context; `workspace-write` is the default met
here). The agent therefore sees a different filesystem from the host process
and from the Host-side tools.

- **Two views of one filesystem.** Writes land only in the session workspace
  and the platform temp areas the policy names; anything else fails with a
  sandbox denial (`EROFS`/`EACCES`, `[sandbox: file access denied …]`) —
  report it, never route around it. Reads outside the workspace can return
  `ENOENT` or stale content for files the HOST (or any other process) wrote:
  the `~/.dsh` tree and tool spill files under `/tmp`.
- **A missing file is not evidence of absence.** `ENOENT` or stale content
  from a sandboxed read proves only "the sandbox cannot see it". Classify the
  path before concluding anything: inside the workspace or a temp area the
  agent itself created → trustworthy; anywhere else → unconfirmed. Confirm
  through a Host-side reader — the `read`/`glob`/`grep` tools (Host file
  backend; verified to open a tool-spill file that `bash` reports as
  missing), a plugin's status Remote in the GUI, or the user.
- **Never infer a mechanism from absence alone.** On 2026-12-10 "the outbound
  log file does not exist" was read as "the host runs a cached old module";
  the new code had in fact run and thrown (`ctx.root`). The misdiagnosis cost
  several install/restart rounds. Pair every absence with an independent
  positive signal: a stage record, an unconditional marker in a file the host
  demonstrably writes.
- **Keep the test loop inside the sandbox.** For a dedicated test host, point
  every env-overridable plugin path (`FEISHU_GATEWAY_STATUS_FILE`,
  `FEISHU_GATEWAY_EVENT_LOG`, `FEISHU_GATEWAY_OUTBOUND_LOG`) at files inside
  the workspace, so the agent reads what it can trust. The real profile's
  files under `~/.dsh` are for diagnosis only, and only through a Host-side
  reader.
- **No process control over the host.** The sandbox cannot see or signal the
  host process (pid isolation): `ps`/`pgrep` output says nothing about it,
  and restarting the user's host is the user's action — ask, then wait. Stop
  only hosts you started (managed background job or pid file).
- **Tool-result spill paths are Host paths.** When a large tool result is
  truncated ("full output saved to `/tmp/…`"), reopen it with `read`
  (offset/limit) or `grep`, not with `cat`/`awk` in `bash`.

## Quick checklist before finishing any change

1. The plugin's unit tests green, with strict fakes.
2. Verified on a live background host: plugin active, host stable, inbound
   and outbound paths exercised.
3. Every dsh interface consumed was located in the dsh source (cite file
   paths in code comments — this repo's convention).
4. No hand-rolled equivalent of a host capability remains.
5. External payloads logged raw before being parsed; no silent drops.
6. A file the sandbox reports missing was confirmed through a Host-side
   reader before any "it did not run" conclusion.
7. The framework builds the suite ran against match the running host's.
