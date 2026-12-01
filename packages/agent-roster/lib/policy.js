/**
 * The dispatch policy: the standing text that tells the lead which cost tier
 * (cheap / standard / high) a roster_spawn dispatch takes. It is delivered as
 * a system-prompt section registered on the tools callback (lib/agent-tools.js
 * registerRosterTools, mounted from index.js), so the `roster_spawn` tool
 * description's "following the dispatch policy in your instructions" refers to
 * this text.
 *
 * The text is a volatile Config field (index.js Config.dispatchPolicy) whose
 * default is DEFAULT_DISPATCH_POLICY; the section's text provider re-reads the
 * field at every prompt assembly (dsh packages/core/system-prompt/src/index.ts
 * PromptSection.text: string | ((context) => string), :79, resolved at :782),
 * so a Plugins-page edit applies to the lead's next step without a remount.
 */

/**
 * The built-in dispatch policy. Exact wording: the plan's task brief.
 */
export const DEFAULT_DISPATCH_POLICY = `Choosing a tier for roster_spawn (cheap / standard / high):
- Mechanical work — an isolated change with a complete spec, one or two files, code already written in the plan text, a small single-file review — takes cheap.
- Integration and judgment — multi-file coordination, debugging, pattern matching, implementing from a prose description, reviewing an integration-heavy diff — takes standard. Standard is also the floor for anything that needs several turns: a cheaper model's extra turns cost more than the saving.
- Architecture, design and the final whole-branch review take high.
- A stuck fix loop (rounds 4-5) moves one tier above the member that got stuck.
- State the tier on every dispatch. The tier follows the task, never the role.`

/**
 * Logical name of the policy's prompt section (PromptSection.name — the
 * nearest scope and latest registration in that scope win, dsh system-prompt
 * src/index.ts:66-67). `tool:` prefixed like the gitlab precedent
 * (packages/gitlab/lib/agent-tools.js:98).
 */
export const policySectionName = 'tool:agent-roster-policy'
