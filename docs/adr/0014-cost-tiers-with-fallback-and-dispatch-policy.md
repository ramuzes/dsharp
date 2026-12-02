# Templates carry three cost tiers that fall back to the standard model, and the lead is given a dispatch policy

Status: Accepted (2026-12-01) · Revises the tier half of ADR-0013

## Context

ADR-0013 gave a template a base model and an optional high-tier model and told the lead, in the tool description, to start every task on the base model and escalate only after a failed rework. Two things followed:

1. **The rule named one cheap starting point and nothing in between.** A task that needs integration judgment had two choices — a small base model or the high tier — and over several working sessions the lead chose `high` for work a mid-sized model handles: thirteen high-tier records accumulated in three days on one profile, each with a plausible-sounding reason. The description said "start on the base model", which for a small model is bad advice for half the tasks, so the lead learned to skip it.
2. **The form and the list were about models, not roles.** The template editor spent four controls on a base model plus an optional high-tier one, and the manager list led with a model chip on every row, so the page read as a list of model routes.

The user's own working practice, written as a skill for a different workflow, already contains the missing rule: pick the tier by the task's complexity (mechanical → cheap, integration and judgment → standard, architecture and the final review → high; one tier up in a stuck fix loop; a mid-tier as the floor for multi-turn work because cheap models take more turns).

## Decision

- **Three cost tiers, one required.** A template carries `standardModel` (the default; "inherit the session model" is a legal value), and optional `cheapModel` and `highTierModel`. `roster_spawn` takes `tier: 'cheap' | 'standard' | 'high'`, defaulting to `standard`. The lead still names no model.
- **Fallback, never refusal.** An unconfigured `cheap` or `high` resolves to the standard model's route. The former error for `high` without a high-tier model is removed. `high` keeps its required reason and its record — also on the fallback route; the record stores the route actually applied and the Settings list marks a fallback — and the tool result reports the model actually applied.
- **The policy is data, not description.** The model-selection rule is injected into the lead's system prompt as a prompt section in the scope where the tool is registered, from a volatile plugin Config field with a built-in default. The tool description keeps only the three escalation rules.
- **The manager lists roles.** The list shows name and description; edit and delete are icon buttons on the right; delete asks for confirmation and says it cannot be undone. Each tier is one row in the editor.

## Considered options

- An ordered list of default models with `cheap` = first and `standard` = second: it implies a template may want five tiers, needs an order to be meaningful, and makes the editor a list editor. Three named fields say the same thing with less structure.
- Refuse `high` when no high-tier model is configured (the ADR-0013 behaviour): safe, but the user's ruling is that a template with one model is a complete template — `high` then simply means "the best this role has", and the record plus the reported route keep it honest.
- Put the selection rule in the tool description only: descriptions are read once and compete with every other tool's text; a prompt section is where the host expects standing guidance, and a Config field lets the user reword it without a release.
- A per-template policy: more power than the roster needs; one policy per profile is the YAGNI line.
- Bump the storage domain version and migrate the file on open: a version mismatch refuses the whole unit; a read-time normalization loads every earlier record in place.

## Consequences

- `cheap` and `standard` share a member when `cheapModel` is unconfigured, because reuse is keyed on the resolved route.
- Log records written before this change carry no applied route, and are never rewritten (the log is append-only and bounded), so the oldest entries show none.
- The policy's default text is English and mentions the tool's tier names; a user who rewrites it can break that vocabulary, and the plugin does not check.
- The lead's system prompt grows by one short section for every session where the roster tools are registered.
- Records written by earlier releases load unchanged and are rewritten in the new shape on their next save.
- The fallback mark compares a record's applied route with the template's tiers as they are now, so a template edited after the dispatch can mark a real escalation as a fallback or the reverse; accepted for a ten-record recent-history view.
