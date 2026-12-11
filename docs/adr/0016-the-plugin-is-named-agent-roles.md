# The plugin is named Agent Roles: package dsh-agent-roles, service roles, tool spawn_agent_role, command /agent-role

Status: Accepted (2026-12-11)

## Context

The plugin started as a "roster" and grew: templates are role templates, the bundle now also declares the Agent Template preset, and its display name is Agent Template. The identifiers still said roster in three different vocabularies — the package id (`dsh-agent-roster`), the in-process service (`agentRoster`) and the model-facing tool (`roster_spawn`) — while the command was `/roster`. The user asked for one vocabulary: **roles**.

## Decision

| Before | After |
| --- | --- |
| package `dsh-agent-roster` | package `dsh-agent-roles` |
| Loader row `agent-roster` | Loader row `agent-roles` |
| service and Remote namespace `agentRoster` | `roles` |
| tool `roster_spawn` | `spawn_agent_role` |
| command `/roster` | `/agent-role` |

What deliberately keeps its old name:

- **The storage domain `agent_roster`** and its record shape. Renaming persisted data would orphan every stored template; the domain name is not user-facing.
- **The error codes `roster/…`**, the env override `AGENT_ROSTER_STATUS_FILE`, the status file name, the preset id `agent-template`, the companion row id, the authoring tools `roster_template_save` / `roster_template_list`, and the CSS class prefix.

## Decision addendum (same day)

The repository directory follows the package: `packages/agent-roster` becomes `packages/agent-roles`. Historical plans and the verification runbook keep the path they were written with.

## Consequences

- It is a new package: upgrading means removing `dsh-agent-roster` and installing `dsh-agent-roles`. Templates survive because the storage domain is unchanged.
- The lead's tool name changes, so a session that learned `roster_spawn` mid-conversation must be told the new name; the built-in dispatch policy names the new tool.
- A profile patch that overrides the row by its old id `agent-roster` (and asserts the old package name) no longer matches anything and is skipped with a warning; it should be deleted or re-pointed at `agent-roles`.
- **The market index entry changes path.** The index is generated from the pushed state of the repository, so it lists the new path only once this is on `master`; until then Discover shows the old entry.
- `roles` is a generic service name. No shipped dsh package provides a service or Remote namespace of that name (checked in the dsh checkout on 2026-12-11); a future collision would surface at mount as a duplicate service.
