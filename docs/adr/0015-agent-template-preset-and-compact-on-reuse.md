# Roster ships the Agent Template preset, and a reused member can be compacted before its next task

Status: Accepted (2026-12-11)

## Context

A member reused by role carries its whole earlier conversation into every
later task. The user asked for compaction at the start of a reused member's
next task, with plugin-level changes only — no change to dsh.

Three facts, each read in the dsh source and the last two verified on a real
host, decide where such a feature can live:

1. **There is no hook after a task finishes.** The moment a child goes idle
   with an empty inbox, the subagent runtime claims its idle phase and unloads
   it (`packages/subagent/subagent/src/manager.ts`, `watchLocalSettlement`).
   `compactNow` uses the same phase and cannot nest inside it.
2. **There is a hook before the next task is read.** The loop runs
   `agent/pre-step` before every model request, the step's claimed input is
   committed only after `step/start`, and an open turn exists — which is what
   the public `compaction.compactRegion(start, end, agent, signal)` requires.
   It is the call compaction-basic makes from its own pre-step listener.
3. **`compaction` is not a Host service.** Each agent preset mounts its own
   engine inside a `cordis:group` with `isolate: {compaction: true}`. A
   top-level plugin's listener is dispatched, but it cannot reach the engine:
   neither `agent.ctx.get('compaction')` nor `inject(['compaction'])`
   resolves outside the group. A bundle patch cannot insert into a preset's
   group (`preset-standard:compaction` is "not found"), and overriding the
   preset row replaces its whole `config`, clobbering the user's own edits.

## Decision

- **The package declares a preset of its own: Agent Template** (`id:
  agent-template`). It is the shipped `standard` preset's plugin list
  restated, plus one row inside the compaction group: the package's preset
  entry `dsh-agent-roster/compact`. The list is generated from the installed
  dsh by `scripts/gen-preset.mjs` — never typed — and `cordis.patch.yml` is
  its output.
- **Compaction is opt-in per template.** A template carries `compactOnReuse`
  (default `false`). A reuse under such a template marks the member before the
  task is delivered; a rejected delivery takes the mark back.
- **The preset entry does the work.** At the member's first pre-step it takes
  the mark through the roster service, compacts everything after the system
  head while keeping the last reply, and calls `next()`. A history below
  `minShadowedNodes` (default 4) is skipped; a failed compaction is logged,
  counted, and the step continues — the member always gets its task.
- **A session gets the feature only under the preset.** Under any other
  preset the flag is stored and dispatched as usual and nothing is compacted.

## Considered options

- Compact right after the member finishes: no deterministic hook (fact 1).
- An explicit `roster_compact` tool for the lead: the member is cold at call
  time (fact 1), and it would again be prompt-level guidance the lead may skip.
- Reach the preset's engine from the Host row through loader internals:
  crosses an isolation the composition set on purpose, and would be the first
  thing to break on a dsh upgrade.
- Have the user add the companion row to `standard` by hand: per-profile and
  per-preset setup, lost when the preset is reset.
- Override the shipped `standard` preset from the bundle: replaces the user's
  edits to it.
- Lower the automatic pressure threshold (`modelPolicies`): kept as the
  no-setup alternative, but it compacts by token pressure, not per task.

## Consequences

- **Agent Template is a copy, not a layer.** A dsh upgrade that changes
  `standard` does not change it; re-run `npm run gen-preset` from the dsh
  checkout and release. The generated file's header records the roster
  version it was generated for.
- **The user picks the preset once per profile** (make it the default, or
  select it for a session). Existing sessions keep their preset and never
  compact on reuse.
- **Each compaction is one extra model request** that carries the shadowed
  history, and the member starts its task only after the summary returns.
- **The summary is written before the new task is known**, so it is a
  hand-off of earlier work, not a task-specific digest — the same as `/compact`.
- **A member with older input still parked** compacts before that input, once.
- The `reuse: 'task'` policy never reuses, so `compactOnReuse` has no effect
  there; the flag is still stored.
- The marks live in memory with the member registry and are gone after a
  reload — the same lifetime as reuse itself.
