# dsh-agent-roles Live-Host Verification Runbook

## 2026-12-11 · 0.7.0 — renamed to Agent Roles (ADR-0016), verified on a dedicated test profile

Environment: the same test profile as the 0.6.0 run, with `dsh-agent-roster` 0.6.0 removed and `dsh-agent-roles` 0.7.0 installed; host 0.2.3-alpha.2; the spy-model driver.

| Check | Observed |
||---|
| Mount | status file `tools-registered { authoring, command }`; host output is the one boot line |
| Service | the driver resolved `roles` (the old `agentRoster` name resolves nothing) |
| Command | `command: true` — `/agent-role` registered on the commands scope |
| Tool | `spawn_agent_role` resolved from the tools registry and ran twice |
| Stored templates survive | the template the 0.6.0 package wrote was found through `roles.listTemplates()` — the storage domain kept its name |
| Row and preset | rows `agent-roles` and `preset-agent-template` active; the session runs the Agent Template preset |
| Compact-on-reuse | second dispatch `reused: true, compactOnReuse: true`; counters `{ compacted: 1 }`; compaction events before the second request |

Not verified live: the Settings page and the "+" dialog after the rename (client suite covers both on real React).

## 2026-12-11 · 0.6.0 — Agent Template preset and compact-on-reuse (ADR-0015), verified on a dedicated test profile

Environment: a test profile created from the default web profile, host 0.2.3-alpha.2, packed bundle `dsh-agent-roster-0.6.0.tgz`, a throwaway driver bundle with a spy model that records every request it receives. No real model, no session ids and no paths here. The driver created a session on the **Agent Template** preset, saved a template with `compactOnReuse: true` through the roster service and called the registered `roster_spawn` tool twice.

| Check | Observed |
|---|---|
| Mount | status file `tools-registered { authoring, command }`; host output is the one boot line, no warning, no crash |
| Preset declared | the composed configuration carries `preset-agent-template` / `id: agent-template`, and the companion row inside its compaction group; the session reports it as its preset |
| First dispatch | `reused: false`, no `compactOnReuse` key in the result |
| Second dispatch | `reused: true, compactOnReuse: true`, same member name |
| The member's second turn | `turn/start` → `compaction/start`, `compaction/summary`, replacement, `compaction/end` → `step/start` → request; one request with purpose `compaction` carrying the earlier history |
| What the member read for task B | system prompt, the checkpoint summary, its last reply, the new task — the first task's messages are gone from the request |
| Roster counters | `{ compacted: 1, skipped: 0, failed: 0 }` |

Established earlier the same day with a bare probe on the same host: a top-level listener is dispatched for the member but cannot reach the preset's `compaction` engine, and a bundle patch cannot insert into a preset's group — the two facts behind the preset design.

Not verified live: the checkbox in the Settings editor (covered by the client suite on real React), and behaviour with a real model.

## 2026-12-02 · 0.4.0 — cost tiers with fallback, dispatch policy, manager redesign (ADR-0014)

Environment: profile `web`, bundle `dsh-agent-roster-0.4.0.tgz`, mounted after a `remove_bundle` + `install_bundle`; status file `tools-registered { authoring, command }`. Evidence: the controller's own session plus the two storage files. No model names or session ids here.

| Check | Observed |
|---|---|
| Mount | `tools-registered` on the first mount after install; no `policy-failed`, no `storage-degraded` |
| Stored records migrate on read | the four templates written by earlier releases still hold the single `defaultModel` key in the file; `roster_template_list` returned each with `standardModel` equal to that value and `cheapModel: null` |
| `tier: cheap` on a template without a cheap model | `{ tier: "cheap", fallback: true, model: <the standard route> }` — no refusal |
| `tier: standard` on the same template after the first member settled | `{ tier: "standard", fallback: false, reused: true }` — the cheap dispatch shares the standard member because reuse keys on the resolved route |
| `tier: high` with a reason on a template without a high-tier model | `{ tier: "high", fallback: true, model: <the standard route> }`; the log gained a record whose `appliedModel` is that route; the log file now holds exactly ten records (it had thirteen) |
| `tier: high` without a reason | refused `roster/bad-request` before anything started |
| Dispatch policy in the lead's prompt | the controller session's system prompt carries the built-in policy section verbatim after the reinstall (the section is registered by the tools scope, `interpolate: false`) |
| Older log records | the records written before this release carry no `appliedModel` and load with it absent (read as null) |

Not verified live (the controller cannot drive the GUI in this session): the Settings page itself — the three tier rows, the role list with icon edit/delete, the delete confirmation, the fallback mark on the newest high-tier record — and the Plugins-page edit of the policy field. A cancelled delete must leave the row; a confirmed one on the leftover "Roster Probe" template should remove it from the storage file.

## 2026-11-27 · 0.3.0 — model tiers, resident reuse, yield after dispatch (ADR-0013), verified on the live profile

Environment: profile `web`, bundle `dsh-agent-roster-0.3.0.tgz` (commit `97a6017`), host 0.2.3-alpha.2.
Evidence is the plugin's stage record plus the session logs on disk (parsed as JSON events, never
grep'd as text). Model names and session ids are deliberately not recorded here: this file is public.

### Mount

`~/.dsh/agent-roster-status.json` right after the reinstall: `tools-registered { authoring: true,
command: true }`. The three templates stored before this release listed with the new fields at their
defaults (`highTierModel: null`, `reuse: "role"`) — old records load unchanged.

### Probe, driven from the lead's own session

A temporary template with a small base model, a large high-tier model at high reasoning effort and
reuse policy `role` was saved through `roster_template_save` with the two new fields.

| Step | Call | Observed |
|---|---|---|
| 1 | `roster_spawn` base, task A | `{ name: probe, tier: "base", reused: false }`; one new session directory; the member's first request ran on the base model |
| 2 | `roster_spawn` base, task B | `{ name: probe, reused: true }`; **no** new session directory; the member's log shows a second turn opened by an agent message and a second request on the base model |
| 3 | `roster_spawn` high, no `reason` | refused `roster/bad-request` ("reason is required with tier high"); nothing created |
| 4 | `roster_spawn` high with a reason | `{ name: probe-2, tier: "high", reused: false }`; a sibling on the high-tier model at the high effort; one record written to the log domain (`storages/agent_roster_log.json`, a separate file — the templates storage untouched) |
| 5 | `roster_spawn` base, a task that takes ~25 s, then the lead **ended its turn** | lead log: `turn/end`, then 25 s later the settle notice spliced into `next-turn`, `turn/start`, then the `subagent-settled` message |
| 6 | `roster_spawn` base with a ~30 s task (reused: the member took it), then **at once** a second base task | `{ name: probe-3, reused: false }` — a sibling on the base model in a new session directory, because the resident member was still running; the resident's log shows four requests and its fourth turn ending after the sibling's |

`wait_agent` was not called once in the window (0 calls in the lead's log). Step 5 is the path the
tool description asks for: an idle lead is resumed by the member's completion, with no polling. Steps
1–4 arrived while the lead was still working and were delivered at its next step, as the runtime
documented (`manager.ts:1151`). Step 6 is the busy-member rule: work is never queued behind a
resident member.

Not verified live: the Settings page itself (high-tier field, the reuse control and hint, the use
list) — covered by the real-React client suite; a reused member in a long real task (context growth).

Clean-up: the temporary template was left in the roster under a name that says to delete it; the
authoring tools have no delete, so it is removed in Settings.

## 2026-11-25 · 0.2.2 — command-driven creation and standby members (ADR-0012), verified on the live profile

Environment: profile `web`, bundle `dsh-agent-roster-0.2.2.tgz` (code of commit `6926198`; the unreleased versions were renumbered to patch releases: 0.3.0 → 0.2.1, 0.4.0 → 0.2.2),
host 0.2.3-alpha.2. Bash cannot reach the host from the sandbox, so the evidence
is the plugin's own stage record plus the session logs on disk.

### Host half: both mounts

`~/.dsh/agent-roster-status.json` right after the reinstall:

```json
{ "stage": "tools-registered", "detail": { "authoring": true, "command": true }, "at": "2026-11-25T12:12:23.099Z" }
```

`command: true` is written only after `commands.register` returned a disposer,
so `/roster` is registered on the real host.

### Standby semantics, proven with a probe

`roster_spawn({ template: "33cfb332e7" })` — the very template that misbehaved
in session `c2b1fbc6` — with no task, from the lead's own session:

- child session `5bcaa24f-…`: `subagent/descriptor` label "Code Base Explorer",
  model (a small one);
- the opening message (agent-message relay) carries the identity framing and
  the stand-by order verbatim, and no result-delivery guidance (caller
  delivery);
- the inherited "Timeline delegation" context is present and ignored;
- the member's whole turn is one assistant message and **0 tool calls** —
  `Ready — standing by for assignments.` — with `turn/end completed` three
  seconds after creation. The incident run took 15 tool calls and two minutes
  and produced a full report;
- the lead's log holds no `user/message` with `source.kind: "subagent-settled"`
  for this member, while every earlier parent-delivered member has one: a
  standby member settles without waking the lead.

Not verified live (user acceptance in the GUI): the dialog's stage-and-run hop
itself (`stageSpawn` → bare `/roster`), which needs the composer's "+" menu.
The client suite covers it on real React down to the exact staged payload and
the bare command line.

## 2026-11-23 · 0.2.0 — agent-driven creation (ADR-0011), verified on the live profile

> Historical record: this round verified the 0.2.0 injection flow, which ADR-0012 replaced (the dialog now runs `/roster`). Kept for its evidence and method; see the 0.2.2 section above for the current flow.

This round's shape changed completely (the "+" flow now injects an instruction
and the lead agent calls `roster_spawn`), so the pass criterion changed too:
prove the **model-facing** path end to end on the real host — template save,
spawn, and a real member under the caller's tree — not a driver bundle
calling removed remotes.

Environment: profile `web` (the user's live profile, `~/.dsh/profiles/web`),
host `http://127.0.0.1:3080`, bundle `dsh-agent-roster-0.2.0.tgz`, DSH
checkout `<dsh source>`. Bash runs inside a bwrap sandbox with
its own PID namespace, so the host process and its HTTP surface are not
reachable from the shell (`curl` returns nothing); the boot evidence therefore
comes from the plugin's own stage record, which the host writes at mount time.

### Host half: mount and tool registration

`~/.dsh/agent-roster-status.json` immediately after the reinstall:

```json
{ "stage": "tools-registered", "detail": { "authoring": true }, "at": "2026-11-23T08:52:07.877Z" }
```

`tools-registered` is written from **inside** the `ctx.inject(['tools',
'subagents'], …)` callback, so its presence proves both services were
available and `toolScope.subagents` resolved — the inject-list bug this round
(roster_spawn touching `subagents` from a `tools`-only callback) would have
failed before this record. `detail.authoring: true` records that the
`exposeAgentTools` toggle was on, so all three tools registered.

### Model-facing path: end-to-end, on the live host

Driven by a real subagent on this host (the same agent runtime the product
uses), with the exact tool arguments a lead agent would pick:

1. `roster_template_save({ name: "Live Probe", description: "Temporary probe
   role", prompt: "You are a probe member. When asked to greet, reply with the
   single word PROBE-OK." })` →
   `{"id":"94329332eb","name":"Live Probe","updatedAt":"2026-11-23T08:52:42.679Z"}`
   — the template persisted through the storage domain.
2. `roster_spawn({ template: "Live Probe", task: "Greet me." })` →
   `{"created":"live-probe","template":"Live Probe","model":"inherited from the parent agent"}`
   — name resolved by **exact display name** (not id), the member created, and
   the spawn reported model inheritance as designed (template had no model).
3. `list_agents` shows the member in the live tree: `live-probe [inactive] —
   Live Probe`. A real subagent, not a simulated record.
4. The member's own answer came back as `PROBE-OK` — the standing prompt it
   was spawned with was the frozen template text, so the prompt truly rides as
   the child's first user message.

Not verified live (user acceptance in the GUI): the "+" modal's rendering, the
instruction preview text, and the injection hop itself
(`sessions.using → prompt`), which need a driven browser; the client suite
covers them against real React, and the composer-equivalent path is the same
one a typed message takes.

### Cleanup

Two live artifacts remain from the probe and are the user's to remove: the
template **Live Probe** (Settings > Agent roster → delete) and the inactive
member `live-probe` (the Subagents panel keeps it; DSH has no member delete).

---

## 2026-11-23 · 0.1.0 — historical (the client-side spawn era, superseded)

The notes below describe the **removed** architecture: the `spawnMember` /
`teamStatus` / `draft` remotes, the draft session, and team-mode gating. They
are kept as the record of the previous round's evidence and methodology; every
method named in them no longer exists in the plugin.

Date: 2026-11-23 · bundle `dsh-agent-roster-0.1.0.tgz` (shasum
`5781e96ef4fa413fbc1b13f90700687160642ea3`) · DSH checkout
`<dsh source>` (release 0.2.2-rc.5, commit 2e39e70) ·
profile `agent-roster-test` · host port 17891

The recorded evidence of Task 9: prove the packed bundle on a real dsh
host, per AGENTS.md §1 ("a background dsh host is part of the test loop")
and §3 (boot-graph pitfalls). Modeled on `packages/engram/scripts/
live-verify.md`; every command below was actually run, deviations called
out inline.

**Scope ruling (controller).** The test profile carries NO model
credentials, so everything that needs no LLM is verified live; the
model-backed draft happy path is deferred to user acceptance in the real
GUI.

**Environment deviation (read first).** Browser control (chrome-cdp) was
REJECTED by the environment when first invoked, so no page was driven.
Fallback, per the ruling and dsh-doc `references/verification.md`
("inspect the installed resources and report that rendered display
remains unverified"):

1. Served-over-HTTP checks (boot graph, client combo) were done with curl.
2. The Plugins-page **metadata resources** were verified as installed
   package files (locale JSON, icon SVG, DETAIL docs) — see step 6.
3. The plugin's **remote surface** (what the settings card, spawn modal,
   and draft area call through the gateway) was driven by a throwaway
   sibling bundle, `.scratch/roster-driver/dsh-roster-driver-0.0.3.tgz`:
   it injects the `agentRoster` service dsh-agent-roster registers and
   calls all six remote methods with the client's exact payload shapes.
   Two cordis lessons are recorded there: the inject callback receives a
   scoped **ctx**, so the service is `scope.agentRoster` (schedule
   index.ts:250-256 pattern), not the callback argument; and a shell-loop
   status poller is reaped when its shell exits — in-process pollers or
   managed jobs only.

## Step-by-step commands and observed evidence

### 1. Pack

```
cd packages/agent-roster
npm pack --pack-destination ../.. --cache ../../.scratch/npm-cache
```

Result: `dsh-agent-roster-0.1.0.tgz` at the repo root (gitignored),
package size 46.9 kB, **17 files**: `index.js`, `client.js`,
`cordis.patch.yml`, `lib/*` (7 modules), `locale/{en,zh}.json`,
`icon.svg`, `docs/DETAIL{,.zh}.md`, `README.md`, `package.json`. Unit
suite before packing: **107 pass / 0 fail**.

### 2. Create the test profile

```
export DSH_HOME=<repo>/.scratch/dsh-home
node <dsh source>/apps/cli/lib/bin.js --profile agent-roster-test \
  --from-default-profile web --dump-config
```

Exit 0; `profiles/agent-roster-test/` created; `storeDir:
<repo>/.scratch/pnpm-store` appended to its `pnpm-workspace.yaml` (the
engram §2 read-only-store fix).

### 3. Install the bundle

```
node <bin> plugin --profile agent-roster-test add <repo>/dsh-agent-roster-0.1.0.tgz
```

`+ dsh-agent-roster 0.1.0 … done` (pnpm 11.28.5, hard-linked from
`.scratch/pnpm-store/v11`).

### 4. Boot the test host (managed background job — NEVER pkill)

```
AGENT_ROSTER_STATUS_FILE=<repo>/.scratch/agent-roster-test-status.json \
  node <bin> --profile agent-roster-test --port 17891 --no-open
```

The host prints `dsh web: http://127.0.0.1:17891/?token=…`; the root URL
answers 401 without the token (auth fence), 303→app HTML with it.

### 5. Host-half evidence

* **Status file.** Every boot's latest record is the terminal success
  stage `{"stage":"tools-registered"}` (never `wire-failed`, never
  `storage-degraded` — the storageDomain opened on the real host). The
  live progression was captured by an in-process poller
  (`.scratch/roster-stage-poller.mjs`, 5 ms tick) with the status file
  deleted first: `done (record at 01:02:46.218Z) → tools-registered
  (01:02:46.221Z)`. Earlier stages complete inside one tick (mount is
  sub-10 ms); their ordered writes are pinned by tests/host.spec.js.
* **Served boot graph** (checked on the graph itself, not a page —
  dsh-gitlab 0.1.1 incident). Fetch `/?token=…` following the 303 with
  the cookie; `globalThis["__DSH_BOOT__"]` (release 0.2.2-rc.5, 77
  entries) contains:

  ```
  {"id":"dsh-agent-roster","url":"plugins/??dsh-agent-roster/client.js&rev=6faa0e3796cc",
   "rev":"6faa0e3796cc","inject":[…5 client services…]}
  ```

  The standalone combo `plugins/??dsh-agent-roster/client.js&rev=6faa0e3796cc`
  fetched with the same cookie: **HTTP 200, 88,446 bytes**, starting with
  the `dsh-agent-roster — browser half` banner and containing
  `add-agent-member`. Identical rev + 200 re-verified on the final boot.
  (Note: `GET /plugins/events` is gone in this release — the engram
  runbook's §6 already recorded the boot-graph replacement.)
* **Host stability.** Across all nine boots — including the runs that
  exercised CRUD, spawn, and both drafts — the host job's entire output
  was the one boot-URL line: no stderr, no `dsh: fatal load failure`, no
  crash. Hosts were stopped by exact job id (SIGTERM), never pkill.

### 6. Metadata resources (browser-rejected fallback)

The installed copy under `profiles/agent-roster-test/node_modules/
dsh-agent-roster/` was inspected (HTTP serves only the registered client
combo; the Plugins page reads these files host-side):

* `locale/en.json` / `locale/zh.json`: valid JSON, `meta.title /
  meta.description / meta.detail` present ("Agent roster" /
  "Agent 花名册"); English in sentence case; zh detail → `docs/DETAIL.zh.md`.
* `icon.svg`: 970 bytes, tag-balanced self-contained SVG, `viewBox="0 0
  64 64"` + `width="64" height="64"`, no `<text>`/`<script>`/`<style>`/
  animation/`foreignObject`/remote refs (dsh-doc artwork rules).
* `docs/DETAIL.md` (791 B) and `docs/DETAIL.zh.md` (696 B) present.

### 7. Remote-surface exercise (driver bundle, full mode)

`dsh-roster-driver` (throwaway, `.scratch/roster-driver/`) mounted in the
same host, `ROSTER_DRIVER_MODE=full`, report at
`.scratch/roster-driver/report.json` — **17/17 steps, ~0.6 s**:

* **CRUD round-trip** (settings-card payloads): `listTemplates → []`;
  `saveTemplate` create → record `id ecc52d0540` with timestamps;
  list → 1; patch (`id`+`name`+`prompt` only) → `description` preserved
  (patch semantics); missing prompt → `roster/bad-request` "prompt is
  required / prompt 不能为空"; duplicate name → `roster/name-taken`;
  `deleteTemplate` → `{deleted:true}`; second delete → `roster/not-found`.
* **Team gating**: `teamStatus({sessionId})` →
  `{"teamMode":false,"isRoot":true,"canEnable":true}` before AND after —
  exactly the data behind the modal's team-off banner + one-click enable.
* **Spawn from a template**: `spawnMember({sessionId, templateId,
  memberName:"live-verify-member", task})` →
  `{"name":"live-verify-member","childSessionId":"8b141417-…"}`. The
  child session exists with `origin:"subagent"`,
  `parentSession:"roster-live-verify-…"`, `delegationDepth:1`, subagent
  identity label "Live verify researcher" — a real member on the caller's
  tree (the data the Subagents panel renders). Its one turn ended with
  `llmMs:0` (no credentials), member committed regardless.
* **Model inheritance (ruling 3)**: parent session
  `modelSelection.lastUsed = {provider:"acme-official",
  model:"acme-flash"}`; spawned child — created with NO model choice —
  records the **identical** `modelSelection.lastUsed`. Default spawn
  inherits the session model.
* **Draft delivery + failure surfacing (ruling 2)**: `draft({sessionId,
  brief})` ×2 each returned `{name:"",description:"",prompt:"",
  parsed:false}` immediately (the modal's parse-failure line — no hang, no
  host error). The draft session `session-12a55867-…` (title pinned
  "Agent roster drafter") shows in its event cache `turnOutline.turns`:
  **two turns, each `prompt:"You are drafting a roster member definition
  from…"`** — the meta-prompt delivered verbatim, twice, into the SAME
  reused per-workspace session (`turnBoundary.lastTurn:2`). Exactly one
  draft session exists in the data files.
* **Restart persistence**: after a full host restart
  (`ROSTER_DRIVER_MODE=list`), `listTemplates` returned the stored
  template `88370f34bf` byte-identical — real storageDomain persistence,
  not the memory fallback (an in-memory store would restart empty).

### 8. Cleanup

Host stopped by exact job id; `curl` confirmed port 17891 refuses
connections; all background jobs accounted for (each host job killed by
id, the poller completed). No `pkill` anywhere. **Kept for inspection**
under `.scratch/`: the `agent-roster-test` profile (with the driver
bundle), `dsh-agent-roster-0.1.0.tgz` at the repo root (gitignored), the
status/poller/driver artifacts, and the session data files cited above.

## What remained unverified (browser-dependent)

No page was rendered or clicked (chrome-cdp rejected). Specifically NOT
live-verified, only resource- or data-verified:

1. **Plugins page rendering** of title / description / icon (zh and en)
   and the detail document — resources verified (step 6), pixels not.
2. **Settings card UI** — its remote calls fully exercised (step 7), the
   card's rendering not.
3. **"+" menu → modal flow** — team banner data, spawn, and draft failure
   surfaces exercised through the same remotes (step 7); the modal's
   rendering, the one-click enable CLICK (`agentTeams.setEnabled` is a
   dsh service, unit-tested in the client suite), and the Subagents
   panel listing not.
4. **Model-backed draft happy path** — deferred to user acceptance with
   real credentials, per the ruling.

## Reproducing

```
export DSH_HOME=<repo>/.scratch/dsh-home
export AGENT_ROSTER_STATUS_FILE=<repo>/.scratch/agent-roster-test-status.json
node <dsh source>/apps/cli/lib/bin.js --profile agent-roster-test --port 17891 --no-open
# driver (optional): install .scratch/roster-driver/dsh-roster-driver-0.0.3.tgz,
# set ROSTER_DRIVER_MODE=full|list, read .scratch/roster-driver/report.json
```
