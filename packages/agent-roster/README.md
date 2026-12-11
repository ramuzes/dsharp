# dsh-agent-roles — Agent Template

A dsh plugin that keeps a **profile-wide roster of role templates** and turns
it into one-click team building. A template is exactly what you would
otherwise type to the lead agent: a name, a one-line description, the
standing instruction (responsibility boundary and main goal), three cost
tiers — an optional cheap model, a standard model (the default; "inherit the
session model" is a legal value), and an optional high-tier model — and a
reuse policy. From the composer's "+" menu you pick a template, optionally
override the model and add a first task, and confirm — the plugin runs the
`/agent-role` command, which the transcript records the way it records
`/compact` (a compact command entry: no message from you, no turn of the
lead). The member is created with the template's prompt (frozen, never
rewritten) and **stands by** until it is given work; a first task typed in
the dialog becomes its first assignment. `/agent-role <template>` can also be
typed directly. The lead agent can create members itself with the
`spawn_agent_role` tool.

The member's model and reasoning effort can be overridden for a single spawn
from the same dialog — the picker starts from the template's standard model,
and choosing "inherit the session model" clears it — without editing the
template. A member created this way is not subject to the tier rules: you
chose its model.

**Cost tiers.** The lead does not choose a model. `spawn_agent_role` takes
`{ template, task?, tier?: 'cheap' | 'standard' | 'high', reason? }` and the
plugin resolves the tier from the template's stored models:

| `tier` | Runs on | Falls back to |
| --- | --- | --- |
| `cheap` | the template's cheap model | the standard route, when no cheap model is configured |
| `standard` (the default) | the template's standard model — or the session model when it has none (no fallback is ever reported) | — |
| `high` | the template's high-tier model | the standard route, when no high-tier model is configured |

Nothing is refused for a missing model: a template whose standard model is
"inherit the session model" may still carry a cheap and a high-tier model,
and a template with one model is a complete template. `high` needs a
one-line `reason` and is refused (before anything starts) without one. The
tool's result reports the tier requested, the model actually applied
(`model`, `null` = inherit the session route) and `fallback: true` whenever
the dispatch ran on the standard route because the template configures no
model of its own for that tier — so the lead learns which route it got. The
dispatch policy below tells the lead which tier a task takes; the tool's
description keeps only the escalation basis: every new task starts on the
tier the policy assigns, a task moves one tier up only after a rework on the
lower tier failed to pass, and a task brief that names a tier may start
there. The tier follows the task, never the role. Every dispatch the lead
requests as `high` is recorded — also on the fallback route — with time,
session, template, member, reason and the route actually applied
(`appliedModel`); Settings lists the newest ten records under the template
manager and an eleventh record drops the oldest — the log is a
recent-history view, not an audit trail. Each record shows the route that
ran, and one that ran on the standard route is marked as a fallback. A failed record write is reported
as a warning on the tool result instead of a record.

**Resident reuse.** A template's reuse policy is `role` (the default) or
`task`. Under `role`, a spawn with a task — `spawn_agent_role`, the "+" dialog, or the
typed `/agent-role` command, which share one member registry — hands the task to
an idle member of the same template and model route in the caller's own team
tree and creates a member only when there is none —
including when the only member is busy, so parallel work never queues behind a
resident member. Reuse is keyed on the resolved route, so a tier that fell
back shares the standard member, while a `high` dispatch that ran on a real
high-tier model is a separate member.
The command node then says the member is already in the team. A request
without a task adds no member either: it returns that idle member's name
("is already in the team and standing by") and wakes nobody. Under `task`,
every spawn creates a member. The member registry lives for one plugin mount:
a host restart or a plugin reload clears it, after which the first request for
a role creates a member.

**Yield after dispatch.** The tool description tells the lead to end its turn
once nothing is left but waiting — a member's completion notice starts the
lead's next turn, so there is no polling.

Also included: the model-facing `roster_template_save` / `roster_template_list`
authoring tools (the save is an upsert by exact name and takes
`cheap_model`, `standard_model`, `high_tier_model` and `reuse`; the list
returns the three models), and an **Agent Template** manager page in
Settings. The manager lists **roles**: each row shows the template's name,
description and updated time — no model chips — with **Edit** and **Delete**
icon buttons on the right (labelled for assistive technology). Delete opens a
host warning dialog that names the template and says the deletion cannot be
undone; Cancel keeps the row, Delete removes the template for good. The
editor gives **each tier one row** (cheap, standard, high — a model picker,
then its reasoning effort): the standard row starts on "inherit the session
model", the other two on "same as standard". Members are ordinary subagents —
the plugin never renders member lists itself.

Design and full spec: see `docs/specs/2026-11-22-agent-roster-design.md` and
`docs/plan/2026-11-22-agent-roster.md` in the repository root; tiers, reuse
and yield are decided in `docs/adr/0013-model-tiers-and-resident-members.md`,
the three cost tiers with fallback and the dispatch policy in
`docs/adr/0014-cost-tiers-with-fallback-and-dispatch-policy.md`.
Live-host verification runbook (recorded evidence): `scripts/live-verify.md`.

## Install

Plugins → **Add plugin** → point it at this package's local directory
(`packages/agent-roster`). The bundle layer (`cordis.patch.yml`) mounts the
host half on one row (`agent-roster`) and declares the Agent Template
preset; enabling the bundle starts it.

### The Agent Template preset

The bundle also declares an agent preset, **Agent Template**: the shipped
`standard` preset plus one row of this package inside its compaction group.
It is what makes **compact-on-reuse** work — a template with
`compactOnReuse` on hands a reused member a summary of its earlier history
instead of the full record, before the member reads its next task.

- To use it, select **Agent Template** for the session (or make it the
  default preset). Members inherit it from the lead. Under any other preset
  the flag is stored and nothing is compacted.
- Each compaction is one extra model request; a history shorter than four
  items is left alone, and a failed compaction never blocks the task.
- Turn it on per template: the **Compact history before reuse** box in the
  editor, or `compact_on_reuse` in `roster_template_save`.
- The preset's plugin list is a generated copy of `standard`. After a dsh
  upgrade re-run `npm run gen-preset` from the dsh checkout and release, or
  the preset keeps the older standard composition.

## Configuration reference

| Field | Type | Default | Volatile | Meaning |
| --- | --- | --- | --- | --- |
| `exposeAgentTools` | boolean | `true` | no | Expose the `roster_template_save` / `roster_template_list` authoring tools to the model. `spawn_agent_role` is always registered (the "+" flow depends on it). Structural: edits take effect after plugin reload. |
| `dispatchPolicy` | string | the built-in policy (below) | yes | The standing instructions added to the lead's system prompt: check the roster catalog before creating a subagent, and which `spawn_agent_role` tier (cheap / standard / high) a task takes. Re-read at every prompt assembly, so an edit on the Plugins page applies to the lead's next step; an empty value injects no section (the catalog included). |

Under the policy the section also lists the **roster catalog** — one line per
template: name, id, description and the tiers it configures. Models are
left out on purpose: the lead names a tier, never a route. The catalog
follows template edits on the next prompt assembly.

The default `dispatchPolicy`:

```
Before creating a subagent, first check the roster catalog below (the role templates configured for spawn_agent_role). When the task matches a template's role, dispatch it with spawn_agent_role rather than the plain subagent tool: the member then runs on the model tiers the template configures, carries the role's standing instructions, and an idle member of the role is reused instead of created anew. Use the plain subagent tool only when no template fits the task, or when the task needs a subagent that inherits this conversation's context.

Choosing a tier for spawn_agent_role (cheap / standard / high):
- Mechanical work — an isolated change with a complete spec, one or two files, code already written in the plan text, a small single-file review — takes cheap.
- Integration and judgment — multi-file coordination, debugging, pattern matching, implementing from a prose description, reviewing an integration-heavy diff — takes standard. Standard is also the floor for anything that needs several turns: a cheaper model's extra turns cost more than the saving.
- Architecture, design and the final whole-branch review take high.
- A stuck fix loop (rounds 4-5) moves one tier above the member that got stuck.
- State the tier on every dispatch. The tier follows the task, never the role.
```

## Boot observability

Every mount writes its stage progression to
`~/.dsh/agent-roster-status.json` — the file keeps only the latest record,
so it always names the stage the mount currently sits at:
`apply → wire-ready → storage-pending → (storage-degraded when the inject
scope still has no storageDomain; storage-open-failed when the domain's
open() rejects — the mount proceeds but store operations then fail loudly,
and the record carries the error text) → service-registered → done →
tools-pending → tools-registered |
tools-failed | policy-failed`, or a `wire-failed` record carrying the error
text. At
unload, a domain `close()` that rejects (or throws) writes
`storage-close-failed` carrying the error text — the release is best effort,
so the plugin never takes the host down over it.
A catalog refresh that fails writes `catalog-refresh-failed` with the error
text; the lead keeps the last good catalog and its policy text.
The store opens inside `inject(['storageDomain'])`, not from a one-shot
`get()` at effect time. A service that is registered later in boot is waited
for; a one-shot lookup used to miss it and keep the whole mount in memory,
so Settings showed none of the records already in
`~/.dsh/storages/agent_roster.json`. `storage-pending` is that wait. A host
that never provides `storageDomain` stays there.
`tools-pending` is the state between the completed mount and the injected
tools callback: the plugin registers `spawn_agent_role` only once `tools`,
`subagents` and `systemPrompt` are available (on a host without a subagent
runtime it stays there, which is honest — member creation is the plugin's core
capability). The same callback registers the dispatch policy as a
`systemPrompt` section (`tool:agent-roster-policy`, order 2365 — after the
gitlab section, before the host's tool-goal sections); a tool registration
failure writes `tools-failed`, a policy-section failure writes
`policy-failed`, both with the error text and both rethrown, and a
`policy-failed` mount has already unregistered its tools so nothing
half-registered survives.
The
`/agent-role` command registers on its own callback (`commands`, `subagents`);
whichever callback lands last writes one terminal record naming both mounts
(`command-registered` when only the command has mounted, `command-failed` on
a failed command registration). The `tools-registered` record's detail carries `{ authoring, command }` — whether the
authoring pair was included (the stage claims the spawn tool, which is
always registered). Point `AGENT_ROSTER_STATUS_FILE` elsewhere for tests or
multi-instance setups — the target resolves at write time, and the writer
is best-effort by contract.

## Tests

```
npm test        # node --test "tests/*.spec.js"
```

Dev-note: this package's devDependencies pin the `0.0.1-rc.1` toolchain
(airboard precedent), which sits behind `dsh-tools`' transitive peer range —
install with `npm install --legacy-peer-deps` (or `npm ci` against the
committed lockfile) when adding dependencies here.
