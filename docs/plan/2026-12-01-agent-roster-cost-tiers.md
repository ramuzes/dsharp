# Agent roster cost tiers, dispatch policy and manager redesign — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Templates carry three cost tiers (`cheap`, `standard`, `high`) that fall back to the standard model, the lead reads a configurable dispatch policy in its system prompt, and the Settings manager lists roles with icon actions and a confirmed delete.

**Architecture:** The host half keeps its shape: the store's record gains the three tier fields (older records normalize on read), `resolveMemberModel` resolves a tier to a route with fallback, `roster_spawn` and the authoring tools take the new vocabulary, and the tools scope registers one prompt section through the host's `systemPrompt` service from a volatile Config field. The client half re-lays the tier editor (one row per tier), drops the model chips from the list, and moves edit/delete to icon buttons with a host `Modal` confirmation.

**Tech Stack:** DSH plugin bundle (ESM JS, zod records over `@deepseek-ai/dsh-storage-domain`, cordis inject scopes, `@deepseek-ai/dsh-tools`), React via `window.__ModuleLoader__.load` with `@deepseek-ai/dsh-client-ui-primitives` (`Button`, `Modal`, icons), `node --test` + `react-test-renderer`.

**Spec:** `docs/specs/2026-11-22-agent-roster-design.md` — the section "Change 2026-12-01 — cost tiers, a stated dispatch policy, a calmer manager" and the implementation decisions it revises. Decision record: `docs/adr/0014-cost-tiers-with-fallback-and-dispatch-policy.md`.

## Global Constraints

- Branch `agent-roster-cost-tiers`; every commit stays on it. Package version becomes `0.4.0` (Task 6).
- Code comments and docs are English; UI strings are bilingual (zh and en dictionaries in `client.js`; the parity test keeps both equal).
- Privacy: the repository is public. No session ids, no `/home/...` paths, no real provider or model names in any committed file; fixtures use `acme` / `cheap` / `strong`.
- The dsh source is the only authority for host interfaces; every consumed interface is cited by `file:line` in a comment (AGENTS.md 2b).
- Every service a scope touches is in that scope's inject list (AGENTS.md 3).
- Config values arrive wrapped: read them only through `readString` / `readBoolean` in `lib/wire.js`.
- No unhandled rejected promise, no uncontained entry point; disposal never throws.
- Tier names are exactly `cheap`, `standard`, `high`. The default tier is `standard`. The error code `roster/no-high-tier-model` no longer exists.
- The template record's tier fields are `cheapModel`, `standardModel`, `highTierModel` (camelCase in storage and on the Remote), each `ModelRef | null`. The authoring tools spell them `cheap_model`, `standard_model`, `high_tier_model`.
- The high-tier log keeps the ten newest records (`HIGH_TIER_USE_KEEP`) and its record gains `appliedModel: ModelRef | null`.
- Suite command: `cd packages/agent-roster && node --test "tests/*.spec.js"`. Before this plan: 175 passing, 0 failing. Every task ends green.

## Review Focus

The spec's silence on these inputs is not permission to break on them; each line is pinned by a test in the owning task.

1. A stored record written by release 0.2.x or 0.3.x (`defaultModel` present, no tier keys) must load, list and re-save without error — Task 1.
2. A template whose standard model is "inherit the session model" and whose `high` tier is configured: `high` must run on the high-tier route, not inherit — Task 1.
3. A `high` dispatch on a template with no high-tier model must be recorded with `appliedModel` equal to the standard route, and the tool result must say so — Task 2.
4. A blank `dispatchPolicy` (empty or whitespace-only, wrapped or plain) must register no prompt section and must not fail the tools mount — Task 3.
5. Deleting the template that is currently open in the editor, or cancelling the dialog for one row and then clicking delete on another: the confirmation must always name the row that was clicked — Task 5.

---

### Task 1: Store fields with read-time migration, and tier resolution with fallback

**Files:**
- Modify: `packages/agent-roster/lib/store.js` (`RoleTemplate`, `HighTierUse`)
- Modify: `packages/agent-roster/lib/tiers.js` (`TIERS`, `resolveMemberModel`)
- Test: `packages/agent-roster/tests/host.spec.js`, `packages/agent-roster/tests/spawn.spec.js`

**Interfaces:**
- Produces: `RoleTemplate` parses to `{ id, name, description, prompt, cheapModel, standardModel, highTierModel, reuse, createdAt, updatedAt }` where each tier field is `ModelRef | null`. `HighTierUse` gains `appliedModel: ModelRef | null` (default `null`).
- Produces: `TIERS = Object.freeze(['cheap', 'standard', 'high'])`.
- Produces: `resolveMemberModel(template, { tier })` → `{ model: object | null, tier: 'cheap' | 'standard' | 'high' | 'custom', fallback: boolean }`; throws `roster/bad-request` for a tier outside `TIERS`.
- Consumes: nothing new.

- [ ] **Step 1: Write the failing store tests** in `tests/host.spec.js`:
  - `RoleTemplate.parse` of `{ id, name, prompt, createdAt, updatedAt, defaultModel: { provider: 'acme', model: 'strong' } }` yields `standardModel` equal to that ref, `cheapModel` and `highTierModel` `null`, and **no** `defaultModel` key.
  - The same with `defaultModel: null`, and with the key absent, yield `standardModel: null`.
  - A record already in the new shape (`cheapModel`, `standardModel`, `highTierModel`) parses unchanged.
  - `HighTierUse.parse` of a record without `appliedModel` yields `appliedModel: null`.
- [ ] **Step 2: Run** `node --test tests/host.spec.js` — the new assertions fail (`standardModel` undefined).
- [ ] **Step 3: Implement the read schema** in `lib/store.js`: `RoleTemplate` becomes a `z.preprocess` (or `.transform`) that, when `defaultModel` is present and `standardModel` is not, moves `defaultModel` to `standardModel` and deletes `defaultModel`, then parses the object with the three nullable tier fields defaulted to `null`. `HighTierUse` gains `appliedModel: ModelRef.nullable().default(null)`.
- [ ] **Step 4: Write the failing tier tests** in `tests/spawn.spec.js` (the existing resolver matrix test): for a template with all three models, `cheap` / `standard` / `high` resolve to their own route with `fallback: false`; with `cheapModel` null, `cheap` resolves to the standard route with `fallback: true`; with `highTierModel` null, `high` resolves to the standard route with `fallback: true`; with `standardModel: null` and `highTierModel` set, `high` resolves to the high-tier route and `standard` to `null` (inherit); with everything null, every tier resolves to `null` with `fallback: true` for `cheap` and `high`; the default tier is `standard`; `'base'` and `'premium'` throw `roster/bad-request`; `TIERS` deep-equals the three names.
- [ ] **Step 5: Run** `node --test tests/spawn.spec.js` — the new assertions fail.
- [ ] **Step 6: Implement** `TIERS` and `resolveMemberModel` in `lib/tiers.js`: drop the `model` parameter branch (the dialog's override is applied by the caller, not here), default `tier` to `'standard'`, resolve `cheap` → `usableModel(cheapModel) ?? standardRoute`, `high` → `usableModel(highTierModel) ?? standardRoute`, `standard` → `usableModel(standardModel)`, where `standardRoute` is `usableModel(standardModel)`; `fallback` is true when the tier's own model was unusable. Update the JSDoc.
- [ ] **Step 7: Run the whole suite.** `roster_spawn` tests still name `'base'` and `roster/no-high-tier-model`; they fail — leave them red for Task 2 and record that in the ledger note. `host.spec.js` and `spawn.spec.js` resolver tests pass.
- [ ] **Step 8: Commit** `git commit -am "feat(agent-roster): three tier fields on the record and tier resolution with fallback"`.

### Task 2: Service write rules, `roster_spawn` vocabulary, applied route in the log, authoring tools

**Files:**
- Modify: `packages/agent-roster/lib/roster-service.js` (`RoleTemplateInput`, `saveTemplate`)
- Modify: `packages/agent-roster/lib/agent-tools.js` (`roster_spawn`, `roster_template_save`, `roster_template_list`)
- Modify: `packages/agent-roster/lib/roster-command.js` (its comment and success text if they say "base")
- Test: `packages/agent-roster/tests/host.spec.js`, `packages/agent-roster/tests/tools.spec.js`

**Interfaces:**
- Consumes: Task 1's `resolveMemberModel` (`fallback`), `RoleTemplate`, `HighTierUse`.
- Produces: `saveTemplate(input)` accepts `cheapModel`, `standardModel`, `highTierModel` (patch semantics each: omitted keeps, explicit `null` clears) and no longer accepts `defaultModel` (an input carrying only `defaultModel` is ignored, since the read schema normalizes it; document this in the JSDoc as "accepted for old callers, applied as `standardModel` when `standardModel` is omitted").
- Produces: `roster_spawn` parameters `{ template, task?, tier?: 'cheap' | 'standard' | 'high', reason? }`; result `{ name, template, tier, fallback, reused, model, reason?, warning? }`.
- Produces: `roster_template_save` parameters `cheap_model`, `standard_model`, `high_tier_model` (no `default_model`); `roster_template_list` rows `{ id, name, description, cheapModel, standardModel, highTierModel, reuse, updatedAt }`.

- [ ] **Step 1: Write the failing tests** in `tests/host.spec.js`: the existing `saveTemplate refuses a high-tier model without a base model` test is replaced by `a template with an inherit-standard may carry cheap and high models` (saves; `standardModel` null, the other two stored); `saveTemplate rejects a tier model with empty parts` covers all three fields with the issue path naming the field; `saveTemplate stores the three tier models, patch-semantics on update` (omit keeps, `null` clears, per field).
- [ ] **Step 2: Run** `node --test tests/host.spec.js` — fails.
- [ ] **Step 3: Implement** in `lib/roster-service.js`: `RoleTemplateInput` requires the three tier fields as `ModelRef.refine(nonEmptyModel, MODEL_PARTS_MESSAGE).nullable()`; delete the pair rule and its error; `saveTemplate` computes each tier field with the patch rule.
- [ ] **Step 4: Write the failing tool tests** in `tests/tools.spec.js`: `roster_spawn` parameter key set is `['template', 'task', 'tier', 'reason']` with `tier.enum === ['cheap', 'standard', 'high']`; the description contains `cheap`, `standard`, `high`, "one tier up" and `end your turn`; the save tool's parameter key set is `['id', 'name', 'description', 'prompt', 'cheap_model', 'standard_model', 'high_tier_model', 'reuse']` (verify the current list first; the three model keys replace `default_model` and `high_tier_model`); `tier: 'base'` is rejected by the real tools library with `INVALID_ARGS`; the tier matrix through the real service and tool: `cheap` with a cheap model runs on it and reports `fallback: false`; `cheap` without one reports `fallback: true` and the standard route in `model`; `high` with a reason on a template without a high-tier model reports `fallback: true` and writes a log record whose `appliedModel` deep-equals the standard route; `high` on a template with a high-tier model writes `appliedModel` equal to it; `standard` on an inherit-standard template reports `model: null` and the log is untouched; the list tool's rows carry the three camelCase keys; a `default_model` argument on the save tool is rejected with `INVALID_ARGS`.
- [ ] **Step 5: Run** `node --test tests/tools.spec.js` — fails.
- [ ] **Step 6: Implement** in `lib/agent-tools.js`: the new parameter sets and descriptions; pass `fallback: result.fallback` through; write `appliedModel: result.model` into the log record; map `cheap_model` / `standard_model` / `high_tier_model` through `toModelRef` with the omit-keeps rule. Rewrite the tool description's escalation basis to the spec's three rules. Update `lib/roster-command.js` wording where it says "base".
- [ ] **Step 7: Run the whole suite** — green (the Task 1 leftovers now pass).
- [ ] **Step 8: Commit** `git commit -am "feat(agent-roster): cost tiers on the tools and service, applied route in the high-tier log"`.

### Task 3: The dispatch policy — Config field and prompt section

**Files:**
- Create: `packages/agent-roster/lib/policy.js`
- Modify: `packages/agent-roster/index.js` (`Config`, the tools inject)
- Test: `packages/agent-roster/tests/host.spec.js`, `packages/agent-roster/tests/tools.spec.js`

**Interfaces:**
- Produces: `lib/policy.js` exports `DEFAULT_DISPATCH_POLICY` (string) and `policySectionName = 'tool:agent-roster-policy'`.
- Produces: `Config` gains `dispatchPolicy: Schema.string().default(DEFAULT_DISPATCH_POLICY)` — volatile (no structural marking), read only through `readString`.
- Produces: the tools inject list is `['tools', 'subagents', 'systemPrompt']`; inside it `ctx.systemPrompt.section({ name: policySectionName, order: 2365, text: () => readString(config.dispatchPolicy).trim() })` is registered when the trimmed text is non-empty, its disposer added beside the tools'. Order 2365 sits after gitlab's 2360 (`packages/gitlab/lib/agent-tools.js:97-101`) and before the host's tool-goal sections.
- Produces: status record `policy-failed` (error text) when the section registration throws; then rethrow.

`DEFAULT_DISPATCH_POLICY` is exactly:

```
Choosing a tier for roster_spawn (cheap / standard / high):
- Mechanical work — an isolated change with a complete spec, one or two files, code already written in the plan text, a small single-file review — takes cheap.
- Integration and judgment — multi-file coordination, debugging, pattern matching, implementing from a prose description, reviewing an integration-heavy diff — takes standard. Standard is also the floor for anything that needs several turns: a cheaper model's extra turns cost more than the saving.
- Architecture, design and the final whole-branch review take high.
- A stuck fix loop (rounds 4-5) moves one tier above the member that got stuck.
- State the tier on every dispatch. The tier follows the task, never the role.
```

- [ ] **Step 1: Write the failing tests** in `tests/host.spec.js`: `Config({})` parses `dispatchPolicy` to `DEFAULT_DISPATCH_POLICY` as a plain string and `exposeAgentTools` unchanged; `Config({ dispatchPolicy: '' })` parses to `''`. In `tests/tools.spec.js`: the tools callback's names are `['tools', 'subagents', 'systemPrompt']`; with a strict scope whose `systemPrompt.section` records calls and returns a disposer, driving the callback registers exactly one section with `name === policySectionName`, `order === 2365` and `text()` returning the policy (a plain string config and a wrapped `{ get }` config both); the callback's disposer calls the section's disposer; with `dispatchPolicy` set to `'   '` (wrapped) no section call is made and the tools still register; a scope whose `section` throws writes `policy-failed` with the error text and rethrows the same error; `DEFAULT_DISPATCH_POLICY` contains each of `cheap`, `standard`, `high`.
- [ ] **Step 2: Run** both files — fail.
- [ ] **Step 3: Implement** `lib/policy.js` with the constant above and the name; add the Config field; in `index.js` extend the inject list, register the section inside the existing tools callback's `try` (a second inner try for the section so its failure names `policy-failed` while a tool failure keeps `tools-failed`), return a disposer that disposes both. Update the file-header stage sequence comment and the README's stage enumeration (`policy-failed`).
- [ ] **Step 4: Run the whole suite** — green.
- [ ] **Step 5: Commit** `git commit -am "feat(agent-roster): dispatch policy — a configurable prompt section for tier choice"`.

### Task 4: The tier editor — one row per tier — and the dialog's new starting point

**Files:**
- Modify: `packages/agent-roster/client.js` (`RosterCardForm`, `ModelRefEditor` layout and its CSS, `RosterModal` prefill, the zh/en `card.*` keys)
- Test: `packages/agent-roster/tests/client.spec.js`

**Interfaces:**
- Consumes: Task 2's Remote shape (`cheapModel`, `standardModel`, `highTierModel` on `saveTemplate` input and `listTemplates` rows).
- Produces: dictionary keys `card.tier.cheap` ("Cheap model" / "轻量模型"), `card.tier.standard` ("Standard model" / "标准模型"), `card.tier.high` ("High-tier model" / "高阶模型"), `card.model.inherit` ("Inherit the session model" / "继承会话模型"), `card.model.sameAsStandard` ("Same as standard" / "与标准模型相同"); `card.model.none` and `card.highModel.none` are removed.
- Produces: DOM markers `data-agent-roster-tier="cheap|standard|high"` on each tier row, whose trigger keeps the existing `data-agent-roster-card-model` / `-high-model` markers (add `data-agent-roster-card-cheap-model`).

- [ ] **Step 1: Write the failing tests** in `tests/client.spec.js`: the add form renders three tier rows in the order cheap, standard, high; the standard trigger's label reads `card.model.inherit`, the cheap and high triggers' `card.model.sameAsStandard`; saving an untouched add form sends `cheapModel: null, standardModel: null, highTierModel: null`; editing a template with a stored standard model and effort shows them on the standard row and an effort change there leaves the model; in one rendered row the model trigger and the effort trigger are siblings under one `agent-roster-tier-row` element (assert the parent of both carries the marker); the dialog's prefill for a template comes from `standardModel` (a template with `standardModel: null` starts on "inherit"; the existing per-spawn override tests keep passing with the field renamed).
- [ ] **Step 2: Run** `node --test tests/client.spec.js` — fails.
- [ ] **Step 3: Implement**: a `TierRow` wrapper (label, then one flex row holding the `ModelMenu` trigger and the effort menu) used three times with the markers above; `RosterCardForm` state per tier (`cheapChoice/cheapEffort`, `standardChoice/standardEffort`, `highChoice/highEffort`) and the three fields on save; `RosterModal` reads `selected?.standardModel`; `rowChipText` and every `defaultModel` read go away with the chips (Task 5 removes the chip itself; here only stop reading the old field). Update the CSS so the row is one line at the form's width and wraps below 360 px.
- [ ] **Step 4: Run the whole suite** — green (list-chip tests may be updated in Task 5; if any fails here because it reads `defaultModel`, update its fixture to `standardModel`).
- [ ] **Step 5: Commit** `git commit -am "feat(agent-roster): one row per tier in the template editor; the dialog starts from the standard model"`.

### Task 5: The manager list — roles only, icon actions, confirmed delete

**Files:**
- Modify: `packages/agent-roster/client.js` (`RosterCardPage`, `rowOf`, the delete flow, the zh/en keys, the primitives import)
- Test: `packages/agent-roster/tests/client.spec.js` (primitives stand-in gains `Button`, `Modal` is already there, two icon stand-ins)

**Interfaces:**
- Consumes: host primitives `Button` (`variant`, `size`, `icon`, rest props — `Button.tsx:13-31`), `IconEditOutlineRegular`, `IconTrashOutlineRegular`, `Modal` (`open, onClose, title, description, tone: 'warning', footer, closeLabel` — `Modal.tsx:9-27`).
- Produces: dictionary keys `card.row.edit` ("Edit {name}" / "编辑 {name}"), `card.row.delete` ("Delete {name}" / "删除 {name}"), `card.delete.title` ("Delete role template?" / "删除角色模板？"), `card.delete.body` ("“{name}” will be deleted. This cannot be undone." / "“{name}”将被删除，无法恢复。"), `card.delete.confirm` ("Delete" / "删除"), `card.cancel` (exists). `card.delete`, `card.delete.confirm`'s old meaning and `card.deleting` are removed.
- Produces: DOM markers `data-agent-roster-row-edit`, `data-agent-roster-row-delete` (buttons now, `aria-label` set), `data-agent-roster-delete-dialog`, `data-agent-roster-delete-confirm`, `data-agent-roster-delete-cancel`; no `data-agent-roster-row-model` anywhere.

- [ ] **Step 1: Write the failing tests**: a row renders name, description and updated time and **no** `data-agent-roster-row-model`; each row has an edit button and a delete button with the `aria-label` naming that row; clicking delete opens one dialog whose title and body name that template and whose body says "cannot be undone"; cancel closes it and `deleteTemplate` is not called; confirm calls `deleteTemplate(id)` once, closes the dialog, the list reloads without the row; clicking delete on row A then cancel then delete on row B shows B's name; a failing delete shows the existing error banner and closes the dialog; the `Modal` stand-in receives `tone: 'warning'`.
- [ ] **Step 2: Run** `node --test tests/client.spec.js` — fails.
- [ ] **Step 3: Implement**: `rowOf` drops the chip; the two `Button`s (`size: 'sm'`, `variant: 'ghost'`, `icon: h(Icon…)`, `aria-label`, markers) sit in `agent-roster-card-row-actions` floated right; `armed` becomes `confirming: { id, name } | null`; the `Modal` (tone warning, footer with a ghost Cancel and a primary Delete, `data-modal-autofocus` on Cancel) replaces the two-click confirm. Remove `rowChipText`, `modelChipText`'s row use, and the dead keys; add the new ones in both dictionaries.
- [ ] **Step 4: Run the whole suite** — green.
- [ ] **Step 5: Commit** `git commit -am "feat(agent-roster): the manager lists roles; icon edit/delete with a confirmed, irreversible delete"`.

### Task 6: Documentation, version, live verification

**Files:**
- Modify: `packages/agent-roster/package.json`, `package-lock.json` (0.4.0), `README.md`, `docs/DETAIL.md`, `docs/DETAIL.zh.md`, `CONTEXT.md`, `packages/agent-roster/scripts/live-verify.md`
- Modify only if they still say base/high/default model: `docs/adr/0013-*.md` gets a one-line "tiers revised by ADR-0014" status note; `GLOSSARY.md` if it defines base model.

- [ ] **Step 1: Version** — `package.json` and `package-lock.json` to `0.4.0`; `npm pack --cache ../../.scratch/npm-cache --pack-destination ../..` produces `dsh-agent-roster-0.4.0.tgz` with the new files listed.
- [ ] **Step 2: Docs** — README: the tier table (cheap / standard / high and their fallbacks), the `dispatchPolicy` Config row (type string, default = the built-in policy, volatile yes), the stage enumeration with `policy-failed`, the manager description (roles, icon actions, confirmed delete). DETAIL en/zh: the same in prose; the high-tier log paragraph notes `appliedModel` and the fallback mark. CONTEXT.md: the "which model a task runs on" sentence. Remove every current-tense mention of `base`, `defaultModel`, "high requires a base model" and `roster/no-high-tier-model`. The `files`/bytes line in `live-verify.md` is history; append, do not rewrite.
- [ ] **Step 3: Run the whole suite and the privacy scan** — green; `grep -rnE "glm|zai|/home/ramuz" packages/agent-roster --include=*.{js,md,json}` finds nothing new.
- [ ] **Step 4: Commit** `git commit -am "docs(agent-roster): cost tiers, dispatch policy, manager redesign (0.4.0)"`.
- [ ] **Step 5: Live verification (controller)** — `plugin_manager remove_bundle dsh-agent-roster`, then `install_bundle file:<repo>/dsh-agent-roster-0.4.0.tgz`; confirm the status file reaches `tools-registered`; then from the controller's session: the four stored templates list with `standardModel` set from their old `defaultModel` (one of them keeps a `highTierModel`, one keeps `cheapModel: null`); `roster_spawn` with `tier: 'cheap'` on a template without a cheap model returns `fallback: true` and the standard route; `tier: 'high'` with a reason on a template without a high-tier model returns `fallback: true` and the Settings log shows the entry marked as fallen back; `tier: 'base'` is rejected by the tool schema; the lead's request header (session log `request/header` → system) contains the policy text, and after the Plugins-page field is cleared the next step's header does not; in Settings: the list shows roles with icon buttons, a cancelled delete keeps the row, a confirmed delete on the "Roster Probe" template removes it from the storage file. Append the evidence table to `live-verify.md` (no private details) and commit.
