# ADR 0018 — In dsh-chrome-cdp, navigation is the approval point and routine page interaction is pre-approved

- Date: 2026-12-19
- Status: accepted

## Context

The `sensitive` approval policy let exactly the read-only tools through and
asked for every other call. On a real task (2026-12-19, visiting a site,
opening a page and inspecting a config view) that meant 26 approval prompts
for 34 tool calls. Ten of those were pure observation and were only asking
because the default read-only list carried defects:

- `browser_console` is not a tool; the real name is `browser_console_messages`.
- `browser_find` (a text search over the current snapshot) was not listed.
- `list_console_messages` is not a tool of chrome-devtools-mcp 1.9.0.

The rest were clicks, key presses and tab switches after the user had already
approved the navigation. That granularity does not add consent - one
navigation approval already says "drive this browser" - and it breaks
unattended automation.

Upstream's own per-tool `type` cannot stand in for this classification: in
@playwright/mcp 0.0.86 it marks `browser_navigate`, `browser_evaluate`,
`browser_run_code_unsafe` and `browser_file_upload` as `readOnly`.

## Decision

- **Observation never asks.** The default read-only lists are corrected and
  contain only tools that do not mutate browser state.
- **A second list, `autoApproveTools`, names routine page interaction that
  passes under `sensitive`**: click, hover, type, key press, form fill,
  select, drag, and the Session's own tabs (plus each engine's equivalents).
  It has the same contract as `readOnlyTools` (empty = engine default,
  non-empty replaces wholesale) and is live-editable on the Plugins card.
- **Navigation stays gated.** `browser_navigate` / `browser_navigate_back`
  (`navigate_page`) are the consent point.
- **Three classes keep asking every time**: arbitrary code execution, local
  files leaving the machine, and dialog decisions.
- `autoApproveTools` has no effect under `all` (everything asks) or `none`.
- A test resolves each installed engine's real tool names from its shipped
  sources and rejects any default-list entry that is not one of them.

## Alternatives rejected

- **Switch the policy to `none` for automation** - removes the navigation
  consent point as well; the task only asked for finer interaction.
- **Adopt upstream's `readOnly` type** - would let navigation and script
  execution through without asking.
- **Treat any single approval as a session-wide grant** - a prompt answered
  once would silently authorise later code execution and file uploads.
- **Make the auto-approve list additive** - inconsistent with `readOnlyTools`
  and unable to express "none of the defaults".

## Consequences

- On the reference task the prompts drop from 26 to the navigation approvals
  (6) plus whatever script execution the task needs; observation and
  interaction no longer interrupt.
- A click can itself navigate (links, submit buttons); that is accepted as
  part of routine interaction once the browser is handed over.
- Disabling auto-approval entirely requires a non-empty stand-in list (the
  empty/defaults ambiguity is shared with `readOnlyTools`).
- Both lists must be refreshed when an engine is upgraded; the real-name test
  makes a stale entry fail the suite instead of silently re-prompting.
