/**
 * dsh-agent-roster — browser half.
 *
 * One self-contained script in the client module system's factory format: it
 * calls window.__ModuleLoader__.load() with the package name and a factory
 * that lazily requires its modules (React and the baseline ui-primitives are
 * module-table identities, so nothing is bundled) and returns a cordis
 * plugin object (packages/airboard/client.js:18-27 shape).
 *
* ADR-0012 shape: the "+"-menu modal collects a template, an optional
 * per-spawn model and an optional first task, stages that request through the
 * `agentRoster` remote and runs `/roster` on the session. The command is the
 * host's act-without-a-model-message path (two log-only lifecycle events, the
 * `/compact` precedent): no user bubble, no lead turn. The member itself is
 * created host-side by the command handler through the subagent runtime; the
 * lead can still create members itself with the `roster_spawn` tool.
 * The Settings section is the roster manager (list/add/edit/delete and the
 * per-template default model); the templates are the whole configuration —
 * there is no drafting surface and no teamwork gating.
 *
 * dsh interfaces consumed (verified in the checkout, AGENTS.md 2b):
 * - `commandUi` service 'commandUi' (packages/client/ui-commands/src/client/
 *   service.ts:95): `register({ name, label?(), description?(), icon?,
 *   available(session), ui })` with `ui: { kind: 'action', run(session) }`
 *   (contract.ts:96-109 CommandContribution, contract.ts:77-82 ActionSpec);
 *   `session` is the ClientSessionContext `{ sessionId }`
 *   (packages/client/ui-input-trigger/src/types.ts:29-31).
 * - `Button` from '@deepseek-ai/dsh-client-ui-primitives'
 *   (packages/client/ui-primitives/src/index.ts:17): `variant`/`size`/`icon`
 *   plus every other prop forwarded to the native button (Button.tsx:13-31) —
 *   so `aria-label`, `disabled` and `data-*` reach the element.
 * - `IconEditOutlineRegular` / `IconTrashOutlineRegular`
 *   (packages/client/ui-primitives/src/icons/index.tsx:208, :256).
 * - `Modal` from '@deepseek-ai/dsh-client-ui-primitives'
 *   (packages/client/ui-primitives/src/index.ts:51): open/onClose/title/
 *   closeLabel/description/footer/tone props, mask + Escape + aria-modal handled
 *   by the primitive (Modal.tsx ModalBaseProps) — kept intact; this task
 *   only gates the `onClose` it hands over (while the member request is in flight).
 * - `conversation.input.overlay` list slot, scope session
 *   (packages/client/ui-conversation/src/client/contract/slots.ts:310) —
 *   the placement ui-message-feedback uses for its dialog
 *   (packages/client/ui-message-feedback/src/client/index.ts:115-131): the
 *   seat renders per session, `run(session)` flips that session's open state.
 * - `ctx.remote.$mount` with version-1 invocation descriptors
 *   (packages/typert/protocol/src/types.ts InvocationDescriptor) — the
 *   chrome-cdp client.js:385-399 pattern. The mounted namespace is read
 *   through the sanctioned optional lookup `ctx.get('remote.agentRoster')`;
 *   property access on a non-injected remote THROWS in cordis (the engram
 *   0.1.2 incident), so every read goes through the try/lookup helper.
 * - `remote.session.modelCatalog()` — host `@Remote('modelCatalog')`
 *   (packages/api/session-controller/src/index.ts:317-318), no arguments,
 *   RemoteResult over ModelCatalog `{ default, routableProviders, groups:
 *   [{ id, name, models: [{ id, name, reasoning?: { efforts: [{ id, name }],
 *   defaultEffort } }] }], failures }` (types.ts:103-135). Consumed through
 *   the optional `remote.session` face exactly as the Web GUI's own selector
 *   does (packages/client/ui-model-selection/src/client/catalog.ts:56).
 * - `remote.agentTeams.setEnabled(sessionId, enabled)` — the generated face's
 *   ONLY client method (usage precedent packages/client/ui-agent-team/src/
 *   client/mount.ts:41-45; the face answers RemoteResult, value undefined).
 * - `remote.pluginInventory.list()` — RemoteResult over
 *   `{ entries: [{ entryId, moduleName, enabled, ... }], ... }`
 *   (packages/host/plugin-inventory/src/index.ts:68-80).
 * - `remote.pluginManager.setPluginEnabled(entryId, enabled)` — RemoteResult
 *   over ChangeResult (packages/boot/plugin-manager/src/index.ts:935-961;
 *   client usage precedent packages/client/ui-plugin-manager/src/client/
 *   manager-store.ts:870).
 *   These four faces are NOT in the inject list (an injected dependency
 *   would crash the plugin on hosts without them); each is resolved per use
 *   through the same try-guarded ctx.get() optional lookup as the roster
 *   namespace, and absence degrades the UI instead of throwing.
 * - `settings.section` list slot, scope root — one Settings page entry
 *   (`{ id, order, label }` options; ui-settings contract/slots.ts:17-27,
 *   registration precedent ui-settings-models client/index.ts:143-152).
 *   With no `plugins.bundle.config` card of our own, the Plugins page
 *   shows this section's entry on the bundle row (settings shell
 *   contract). The section body is the roster manager: templates are the
 *   only configuration the plugin has.
 * - `sessions` client service (inject list) — the object layer the `/roster`
 *   command line is admitted through: `ctx.sessions.using(sessionId, {
 *   source }, ref => ref.binding.session.command('/roster <name>'))`
 *   (api/session-controller/src/client/sessions/session.ts `command()`:
 *   "the full command line, leading slash included… the host executor durably
 *   logs the lifecycle; outcomes render as flow nodes, never as a response
 *   echo"). Precedent for reaching a session object: ui-commands/src/client/
 *   service.ts `sessions.using(…)` (ADR-0012).
 */
window.__ModuleLoader__.load({
  id: 'dsh-agent-roster',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { z } = require('zod')
    const {
      Modal, Button, IconPlusOutlineRegular, MenuSurface, MenuGroup,
      IconChevronDownOutlineRegular, IconCheckOutlineRegular,
      IconEditOutlineRegular, IconTrashOutlineRegular, SegmentedControl,
    } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement

    /** Registration identity: the package name. */
    const ID = 'dsh-agent-roster'
    /** This plugin's copy namespace. */
    const NS = 'agent-roster'
    /** The overlay seat's id within conversation.input.overlay. */
    const SEAT_ID = 'roster-modal'

    const zh = {
      'command.label': '添加成员',
      'command.description': '从 Agent Template 挑选模板，让 agent 创建团队成员',
      'modal.title': '添加团队成员',
      'modal.close': '关闭',
      'templates.title': '角色模板',
      'templates.loading': '正在加载模板…',
      'templates.unavailable': '花名册服务不可用：宿主插件未加载或版本过旧',
      'templates.error': '模板加载失败',
      'templates.empty': '还没有角色模板',
      'templates.none': '还没有模板。请先到 设置 > Agent Template 新建一个角色模板。',
      'spawn.model.label': '成员模型',
      'spawn.model.inherit': '继承当前会话模型',
      'task.label': '本次任务（可选）',
      'task.placeholder': '交给这位成员的本次任务，例如：审查 payments 模块',
      'command.action': '创建成员',
      'command.sending': '创建中…',
      'command.sent': '已提交创建成员「{name}」的请求，结果见会话中的命令记录',
      'command.failed': '创建失败',
      'command.unmatched': '宿主没有 /roster 命令：请确认 Agent Template 插件已启用且为最新版本',
      'command.noStage': '宿主侧插件过旧，不支持从弹窗创建成员；请更新并重新加载 Agent Template',
      'command.unavailable': '会话命令通道不可用，无法创建成员',
      'model.effort.label': '推理力度（可选）',
      'model.effort.default': '模型默认',
      'custom.name.label': '角色名称',
      'custom.name.placeholder': '例如：Market Scout',
      'custom.description.label': '角色描述（可选）',
      'custom.description.placeholder': '一句话说明这个角色负责什么',
      'custom.prompt.label': '角色提示词',
      'custom.prompt.placeholder': '写给这位成员的完整常驻指令（职责边界与主要目标）',
      'card.title': 'Agent Template',
      'card.add': '新建角色模板',
      'card.edit': '编辑',
      'card.row.edit': '编辑 {name}',
      'card.row.delete': '删除 {name}',
      'card.delete.title': '删除角色模板？',
      'card.delete.body': '“{name}”将被删除，无法恢复。',
      'card.delete.confirm': '删除',
      'card.save': '保存',
      'card.saving': '保存中…',
      'card.cancel': '取消',
      'card.incomplete': '填写角色名称与提示词后才能保存',
      'card.saveFailed': '保存失败',
      'card.deleteFailed': '删除失败',
      'card.tier.cheap': '轻量模型',
      'card.tier.standard': '标准模型',
      'card.tier.high': '高阶模型',
      'card.model.inherit': '继承会话模型',
      'card.model.sameAsStandard': '与标准模型相同',
      'card.updatedAt': '更新于 {time}',
      'card.reuse': '成员复用方式',
      'card.reuse.role': '按角色复用',
      'card.reuse.task': '按任务复用',
      'card.reuse.hint.role': '按角色复用时，该角色的空闲成员接手下一个任务，忙碌时才新建成员',
      'card.reuse.hint.task': '按任务复用时，每个任务都会新建一个成员',
      'card.compact': '复用前压缩历史',
      'card.compact.hint': '成员接手新任务前，把之前的对话压成一条摘要（每次复用多一次模型请求）。需要会话使用 Agent Template 预设',
      'card.use.title': '高阶使用记录',
      'card.use.empty': '还没有高阶调用记录',
      'card.use.row': '{template} → {member} · {time}',
      'card.use.reason': '原因：{reason}',
      'card.use.route': '{provider} / {model}',
      'card.use.applied': '运行于 {model}',
      'card.use.applied.inherit': '运行于会话模型',
      'card.use.fallback': '回落到标准模型',
      'card.use.failed': '读取使用记录失败',
      'settings.nav': 'Agent Template',
    }
    const en = {
      'command.label': 'Add member',
      'command.description': 'Pick a roster template and let the agent create the member',
      'modal.title': 'Add team member',
      'modal.close': 'Close',
      'templates.title': 'Role templates',
      'templates.loading': 'Loading templates…',
      'templates.unavailable': 'Roster service unavailable: host plugin not loaded or too old',
      'templates.error': 'Template load failed',
      'templates.empty': 'No role templates yet',
      'templates.none': 'No templates yet. Create one in Settings > Agent Template first.',
      'spawn.model.label': 'Member model',
      'spawn.model.inherit': 'Inherit the session model',
      'task.label': 'Task for this member (optional)',
      'task.placeholder': 'This session\'s task for the member, e.g. review the payments module',
      'command.action': 'Create member',
      'command.sending': 'Creating…',
      'command.sent': 'Requested member «{name}»; the outcome appears in the command record of this conversation',
      'command.failed': 'Creation failed',
      'command.unmatched': 'The host has no /roster command: make sure the Agent Template plugin is enabled and up to date',
      'command.noStage': 'The host half is too old to create members from the dialog; update and reload Agent Template',
      'command.unavailable': 'The session command channel is unavailable; cannot create the member',
      'model.effort.label': 'Reasoning effort (optional)',
      'model.effort.default': 'Model default',
      'custom.name.label': 'Role name',
      'custom.name.placeholder': 'e.g. Market Scout',
      'custom.description.label': 'Role description (optional)',
      'custom.description.placeholder': 'One line on what this role is for',
      'custom.prompt.label': 'Role prompt',
      'custom.prompt.placeholder': 'The standing instruction for this member: responsibility boundary and main goal',
      'card.title': 'Role roster',
      'card.add': 'New role template',
      'card.edit': 'Edit',
      'card.row.edit': 'Edit {name}',
      'card.row.delete': 'Delete {name}',
      'card.delete.title': 'Delete role template?',
      'card.delete.body': '“{name}” will be deleted. This cannot be undone.',
      'card.delete.confirm': 'Delete',
      'card.save': 'Save',
      'card.saving': 'Saving…',
      'card.cancel': 'Cancel',
      'card.incomplete': 'Fill in the role name and prompt to save',
      'card.saveFailed': 'Save failed',
      'card.deleteFailed': 'Delete failed',
      'card.tier.cheap': 'Cheap model',
      'card.tier.standard': 'Standard model',
      'card.tier.high': 'High-tier model',
      'card.model.inherit': 'Inherit the session model',
      'card.model.sameAsStandard': 'Same as standard',
      'card.updatedAt': 'Updated {time}',
      'card.reuse': 'Reuse members',
      'card.reuse.role': 'By role',
      'card.reuse.task': 'By task',
      'card.reuse.hint.role': 'With by-role reuse, the role\'s idle member takes the next task; a new member is created only when it is busy',
      'card.reuse.hint.task': 'With by-task reuse, every task gets a new member',
      'card.compact': 'Compact history before reuse',
      'card.compact.hint': 'The member\'s earlier conversation is summarized before it reads its next task (one extra model request per reuse). Needs the Agent Template preset in the session',
      'card.use.title': 'High-tier use',
      'card.use.empty': 'No high-tier dispatches yet',
      'card.use.row': '{template} → {member} · {time}',
      'card.use.reason': 'Reason: {reason}',
      'card.use.route': '{provider} / {model}',
      'card.use.applied': 'Ran on {model}',
      'card.use.applied.inherit': 'Ran on the session model',
      'card.use.fallback': 'fell back to the standard model',
      'card.use.failed': 'Could not read the use log',
      'settings.nav': 'Agent Template',
    }

    /**
     * The plugin ctx of the most recent apply (chrome-cdp client.js:227
     * precedent). Remote namespaces are cordis services named
     * `remote.<namespace>`: property access on a non-injected service
     * THROWS in cordis ("cannot get property ... without inject" — the
     * engram 0.1.2 incident), so every read goes through the sanctioned
     * optional lookup `ctx.get(name)` (undefined until the face mounts).
     */
    let pluginCtx = null

    /**
     * Optional lookup of one client service by name — `remote.agentRoster`
     * (our mounted namespace), `remote.session` (the model catalog), and
     * `sessions` (the session object layer the `/roster` command line is
     * admitted through). Try-guarded ctx.get: undefined when the service is absent on
     * this host, so every consumer degrades instead of throwing.
     */
    const optService = (name) => {
      try { return pluginCtx?.get?.(name) } catch { return undefined }
    }

    /** Optional roster namespace lookup; undefined until $mount lands. */
    const rosterNs = () => optService('remote.agentRoster')

    /**
     * Await one RemoteResult-shaped call and yield its value: `{ok: true}`
     * unwraps, `{ok: false}` rejects with the carried error, and anything
     * else (a raw value, or a rejection thrown by the transport) passes
     * through. The generated client faces answer `{ok, value|error}`
     * (ui-agent-team tests/browser-plugin.client.spec.ts:100-106) while a
     * thrown RemoteError is the mounted-namespace failure mode — both
     * normalize here so callers have one catch path.
     * @param {Promise<unknown>} promise - the remote call.
     * @returns {Promise<unknown>} the call's value.
     */
    function settle(promise) {
      return Promise.resolve(promise).then((result) => {
        if (result !== null && typeof result === 'object' && 'ok' in result) {
          if (result.ok) return result.value
          throw result.error ?? new Error('remote call failed')
        }
        return result
      })
    }

    /**
     * The Host half's five remote methods (lib/roster-service.js) as
     * version-1 invocation descriptors. Wire parameter names mirror the Host
     * method signatures: object-input methods (saveTemplate, stageSpawn) take
     * one `input`, delete one `id` string, the two lists none; every result
     * is src-json. The
     * id/service/namespace/invocation shape follows the chrome-cdp
     * client.js:389-396 pattern over typert InvocationDescriptor.
     */
    const SRC_JSON = Object.freeze({ mode: 'src-json' })
    // Parameter codecs must be STRICT, not src-json: the gateway's mount
    // validation rejects any parameter whose codec mode is not 'strict'
    // (dsh packages/api/gateway/src/client/index.ts validateContribution
    // :283-330 → requireStrictInputs :299-303 → requireStrictCodec :341-346;
    // 'src-json' is legal for RESULTS only). After validation the invoke path
    // reads only `parameter.wire` (prepareInvocation :505-546), so the
    // minimal legal TypertCodec is mode 'strict' + typeSymbol + create.
    // `create` comes from baseline zod (browser module table, hmr precedent:
    // generated remote artifacts `import { z } from 'zod'`).
    const STRICT_JSON_CODEC = Object.freeze({
      mode: 'strict',
      typeSymbol: '@local/dsh-agent-roster/json-value',
      create: () => z.unknown(),
    })
    const jsonParameter = (name) => Object.freeze({ name, wire: name, source: 'json', codec: STRICT_JSON_CODEC })
    const ROSTER_METHODS = [
      { method: 'listTemplates', parameters: [] },
      { method: 'saveTemplate', parameters: [jsonParameter('input')] },
      { method: 'deleteTemplate', parameters: [jsonParameter('id')] },
      { method: 'stageSpawn', parameters: [jsonParameter('input')] },
      { method: 'listHighTierUse', parameters: [] },
    ]

    /**
     * Mount this plugin's `agentRoster` Remote namespace. Contained like the
     * chrome-cdp precedent: a failed mount must never surface as an
     * unhandled rejection in the page — the modal simply renders its
     * unavailable line while `remote.agentRoster` is missing.
     * @param {any} ctx - client context carrying remote.
     * @returns {() => void} disposer for ctx.effect.
     */
    function mountAgentRosterRemote(ctx) {
      const owned = ctx.remote.$mount({
        package: ID,
        descriptors: ROSTER_METHODS.map(({ method, parameters }) => ({
          id: `${ID}#agentRoster/${method}`,
          service: 'agentRoster',
          namespace: 'agentRoster',
          method,
          invocation: { kind: 'direct' },
          parameters,
          result: SRC_JSON,
        })),
      }).then((dispose) => dispose, () => {})
      return () => { void owned.then((dispose) => { dispose().catch(() => {}) }, () => {}) }
    }

    /**
     * Per-session modal openers: the overlay seat of one session registers
     * an opener from its mount effect, and the command's run(session) flips
     * exactly that session's modal (the ui-message-feedback surfaceFor
     * pattern, one dialog entry per session, without its heavier store —
     * the only shared state is the open bit).
     */
    const modalOpeners = new Map()

    /** Open the roster modal of one session; a no-op when its seat is not mounted. */
    const openRosterModal = (sessionId) => { modalOpeners.get(sessionId)?.() }

    /**
     * Render one error detail line from whatever error shape arrived: the
     * Host sends RemoteError with `roster/*` codes, but spawn also surfaces
     * the runtime's own typed errors (e.g. SubagentError INVALID /
     * DUPLICATE_AGENT_NAME) and the session's typed errors — so the line
     * shows code + message of ANY error, never assuming a roster prefix.
     * @param {unknown} error - the rejection value.
     * @returns {object | null} the detail span, or null for a shapeless error.
     */
    function errorDetail(error) {
      if (error === null || error === undefined) return null
      const code = typeof error.code === 'string' && error.code !== '' ? error.code : undefined
      const message = typeof error.message === 'string' && error.message !== '' ? error.message : undefined
      if (code === undefined && message === undefined) return null
      return h('span', { className: 'agent-roster-error-detail' }, [code, message].filter(Boolean).join(' — '))
    }

    // -------------------------------------------------------------------------
    // Shared building blocks: the Settings roster manager's add/edit forms
    // render the role fields, and both they and the modal's member-model
    // picker render the same ModelRef selector.
    // -------------------------------------------------------------------------

    /**
     * The Host model catalog as flat selector rows, loaded once per consumer
     * (modal open / card form mount). The session face may be absent or fail
     * (older host, provider outage): rows degrade to [] — callers offer the
     * default entry only and never block on the catalog.
     * @returns {{ rows: Array<object> }} the flat rows (`key` is the JSON
     *   [provider, model] pair).
     */
    function useModelRows() {
      const [catalog, setCatalog] = React.useState({ phase: 'loading' })
      React.useEffect(() => {
        const face = optService('remote.session')
        if (face?.modelCatalog === undefined) {
          setCatalog({ phase: 'degraded' })
          return undefined
        }
        let alive = true
        settle(face.modelCatalog()).then(
          (value) => { if (alive) setCatalog(Array.isArray(value?.groups) ? { phase: 'ready', value } : { phase: 'degraded' }) },
          () => { if (alive) setCatalog({ phase: 'degraded' }) },
        )
        return () => { alive = false }
      }, [])
      const rows = React.useMemo(() => {
        if (catalog.phase !== 'ready') return []
        const flat = []
        for (const group of catalog.value.groups ?? []) {
          if (group === null || typeof group !== 'object' || typeof group.id !== 'string') continue
          for (const model of group.models ?? []) {
            if (typeof model?.id !== 'string') continue
            flat.push({
              key: JSON.stringify([group.id, model.id]),
              provider: group.id,
              model: model.id,
              name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
              groupName: typeof group.name === 'string' && group.name !== '' ? group.name : group.id,
              efforts: Array.isArray(model.reasoning?.efforts) ? model.reasoning.efforts : [],
            })
          }
        }
        return flat
      }, [catalog])
      return { rows }
    }

    /** Map one flat-row list by row key (JSON [provider, model]). */
    const rowsByKey = (rows) => new Map(rows.map((row) => [row.key, row]))

    /**
     * Provider-grouped DATA groups over a flat-row list — the ModelMenu
     * `groups` shape ({name, rows}), replacing the old <optgroup> elements
     * when the selects became host-picker menus.
     */
    function catalogGroups(rows) {
      const groups = []
      for (const row of rows) {
        let group = groups.find((entry) => entry.name === row.groupName)
        if (group === undefined) { group = { name: row.groupName, rows: [] }; groups.push(group) }
        group.rows.push(row)
      }
      return groups
    }

    /**
     * The model reference of one catalog row: an explicit choice sends
     * {provider, model[, reasoningEffort]}; the caller's default (no row)
     * sends null — the modal's spawn then omits agentOptions so the child
     * inherits the parent's route (lib/spawn.js model precedence), and the
     * card stores null for that tier.
     * @param {object | undefined} row - the chosen flat row, if any.
     * @param {string} effort - the chosen reasoning effort ('' = none).
     */
    const modelRefOf = (row, effort) => row === undefined ? null : {
      provider: row.provider,
      model: row.model,
      ...(effort !== '' ? { reasoningEffort: effort } : {}),
    }

    /** Per-instance CSS anchor-name sequence for ModelMenu (host ModelSelect
     * uses useId for the same purpose; the fake React has none). */
    let rosterMenuSeq = 0

    /**
     * ModelMenu: the host model-picker dropdown pattern, copied and renamed
     * under this plugin's prefix (practices.md copy rule). Sources:
     * - trigger/menu geometry, anchoring, and rows — dsh
     *   packages/client/ui-model-selection/src/client/ModelSelect.tsx and
     *   ModelSelect.module.css (CSS anchor positioning: trigger declares
     *   anchor-name via an inline custom property, the fixed body portal
     *   declares position-anchor; right: anchor(right); bottom:
     *   calc(anchor(top) + 8px)).
     * - surface material and sticky group headings — ui-primitives
     *   MenuSurface.tsx / MenuGroup.tsx (used as real components from the
     *   browser module table, exactly as the host imports them).
     * Behavior kept from the host: outside pointerdown closes, Escape
     * closes, ArrowUp/Down move focus between rows, the selected row keeps
     * a trailing check (never a fill), and rows are real buttons with
     * menuitemradio semantics. Search and drill-in panes stay out — our
     * catalogs are small.
     * @param {any} props - `marker` (trigger data attribute), `markerValue`
     *   (its value for the current choice), `value` (current key; '' = the
     *   `noneLabel` entry; omit `noneLabel` for a menu with no such entry),
     *   `noneLabel` entry), `noneLabel`, `groups` (catalogOptgroups shape;
     *   null = plain ungrouped rows), `rows` (ungrouped flat options),
     *   `onPick(key)`, `disabled`, `ariaLabel`, `triggerClass`.
     */
    function ModelMenu(props) {
      const {
        marker, markerValue, value, noneLabel, groups, rows, onPick, disabled, ariaLabel, triggerClass,
      } = props
      const [open, setOpen] = React.useState(false)
      const [anchorVar] = React.useState(() => `--dsh-roster-menu-${(rosterMenuSeq += 1)}`)
      const rootRef = React.useRef(null)
      // The menu SURFACE lives in a body portal, OUTSIDE rootRef — the host
      // ModelSelect checks both refs in closeOutside (ModelSelect.tsx:173-188)
      // and so must we: checking only the root closed the menu on the row's
      // own pointerdown, killing the click before it could select (the
      // 2026-11-23 "click does nothing" incident).
      const menuRef = React.useRef(null)
      const openRef = React.useRef(false)
      openRef.current = open

      // Outside pointerdown closes (host closeOutside pattern: pointerdown
      // covers WebKit taps; the portal subtree counts as inside).
      React.useEffect(() => {
        // Environments without a DOM (the test harness renders without one)
        // simply skip the outside-close wiring; the host page always has it.
        if (!open || typeof document === 'undefined') return undefined
        const closeOutside = (event) => {
          const target = event?.target
          if (typeof target !== 'object' || target === null) return
          // The portaled card is outside the trigger subtree; check both.
          if (rootRef.current?.contains?.(target) === true) return
          if (menuRef.current?.contains?.(target) === true) return
          setOpen(false)
        }
        document.addEventListener('pointerdown', closeOutside)
        document.addEventListener('mousedown', closeOutside)
        return () => {
          document.removeEventListener('pointerdown', closeOutside)
          document.removeEventListener('mousedown', closeOutside)
        }
      }, [open])

      const flatRows = groups !== null && groups !== undefined
        ? groups.flatMap((group) => group.rows)
        : (rows ?? [])
      // Rows carry either `label` (mapped callers) or `name` (flat catalog
      // rows from catalogGroups) — normalize once; the 2026-11-23 empty-row
      // incident came from reading only `label`.
      const labelOf = (row) => row?.label ?? row?.name ?? ''
      const currentLabel = value === ''
        ? noneLabel
        : (labelOf(flatRows.find((row) => row.key === value)) || noneLabel)

      /** Escape closes; arrows move focus between rows (host moveFocus). */
      const onKeyDown = (event) => {
        if (event.key === 'Escape' && openRef.current) {
          event.preventDefault()
          setOpen(false)
          return
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        const items = rootRef.current === null ? [] : Array.from(
          rootRef.current.querySelectorAll('button[role="menuitemradio"]:not([disabled])'),
        )
        if (items.length === 0) return
        event.preventDefault()
        const active = items.findIndex((item) => item === document.activeElement)
        const next = active === -1
          ? (event.key === 'ArrowDown' ? 0 : items.length - 1)
          : (active + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
        items[next]?.focus?.()
      }

      const rowButton = (row, selected) => h('button', {
        key: row.key,
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': selected ? 'true' : 'false',
        'data-agent-roster-menu-option': row.key,
        className: 'agent-roster-menu-option',
        disabled,
        onClick: () => { setOpen(false); onPick(row.key) },
      },
        h('span', { className: 'agent-roster-menu-option-copy' },
          h('span', { className: 'agent-roster-menu-option-name' }, labelOf(row))),
        h('span', { className: 'agent-roster-menu-check' },
          selected ? h(IconCheckOutlineRegular, null) : null))

      return h('div', {
        ref: rootRef,
        className: 'agent-roster-menu-root',
        'data-agent-roster-menu': open ? 'open' : 'closed',
        onKeyDown,
      },
        h('button', {
          type: 'button',
          className: `agent-roster-menu-trigger ${triggerClass ?? ''}`,
          style: { '--dsh-roster-anchor': anchorVar },
          'aria-haspopup': 'menu',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': ariaLabel,
          [marker]: markerValue,
          'data-agent-roster-menu-value': value,
          disabled,
          onClick: () => { setOpen(!open) },
        },
          h('span', { className: 'agent-roster-menu-trigger-label' }, currentLabel),
          h(IconChevronDownOutlineRegular, {
            className: `agent-roster-menu-chevron ${open ? 'agent-roster-menu-chevron-open' : ''}`,
          })),
        // The body portal escapes overflow ancestors (clipping Modal and
        // docked composer) exactly like the host ModelSelect; environments
        // without a DOM (the node test renderer) render the menu inline
        // instead — same tree, no portal container.
        open
          ? (typeof document === 'undefined'
              ? h('div', { className: 'agent-roster-menu-inline' },
                  h('div', { className: 'agent-roster-menu-groups' },
                    ...(noneLabel === undefined || noneLabel === null ? [] : [
                      h('div', { key: 'none', role: 'group' },
                        rowButton({ key: '', label: noneLabel }, value === '')),
                    ]),
                    groups !== null && groups !== undefined
                      ? groups.map((group) => h(MenuGroup, { key: group.name, label: group.name },
                          group.rows.map((row) => rowButton(row, row.key === value))))
                      : (rows ?? []).map((row) => rowButton(row, row.key === value))))
              : createPortal(
                h(MenuSurface, {
                  ref: menuRef,
                  className: 'agent-roster-menu-surface',
                  role: 'menu',
                  style: { '--dsh-roster-anchor': anchorVar },
                },
                  h('div', { className: 'agent-roster-menu-groups' },
                    ...(noneLabel === undefined || noneLabel === null ? [] : [
                      h('div', { key: 'none', role: 'group' },
                        rowButton({ key: '', label: noneLabel }, value === '')),
                    ]),
                    groups !== null && groups !== undefined
                      ? groups.map((group) => h(MenuGroup, { key: group.name, label: group.name },
                          group.rows.map((row) => rowButton(row, row.key === value))))
                      : (rows ?? []).map((row) => rowButton(row, row.key === value)))),
                document.body,
              ))
          : null)
    }

    /**
     * The shared ModelRef editor: a labeled provider-grouped select over the
     * flat catalog rows with a labeled default entry whose copy is the
     * caller's (spawn "inherit", card "inherit" / "same as standard"), plus
     * the optional reasoning-effort select beside an explicit choice that
     * advertises efforts. Controlled and hook-free: choice/effort state and
     * the resulting ModelRef stay with the caller.
     *
     * Two layouts, same controls and same hook order:
     * - 'stacked' (default; the spawn dialog): label, model trigger, then the
     *   effort block on its own line under its own label.
     * - 'row' (the Settings tier rows): the label above, then ONE flex line
     *   (`agent-roster-tier-row`, marked `data-agent-roster-tier`) holding
     *   the model trigger and the effort menu as siblings; the effort menu
     *   keeps its accessible name and drops the visible caption, which the
     *   row label already supplies.
     * @param {any} props - `section` (optional data-agent-roster-section
     *   value), `id`, `marker` (the select's data attribute), `noneMarker`
     *   (marker value for the default entry), `label`, `defaultLabel`,
     *   `effortLabel`, `effortDefaultLabel`, `rows`, `byKey`, `choice`,
     *   `onChoice`, `effort`, `onEffort` (omit for no effort input),
     *   `disabled`, `layout` ('stacked' | 'row'), `tier` (the row marker
     *   value; row layout only).
     */
    function ModelRefEditor(props) {
      const {
        section, id, marker, noneMarker, label, defaultLabel, effortLabel, effortDefaultLabel,
        rows, byKey, choice, onChoice, effort, onEffort, disabled,
        layout = 'stacked', tier,
      } = props
      const chosen = choice === '' ? undefined : byKey.get(choice)
      const modelMenu = h(ModelMenu, {
        marker,
        markerValue: choice === '' ? noneMarker : choice,
        value: choice,
        noneLabel: defaultLabel,
        groups: catalogGroups(rows),
        onPick: onChoice,
        disabled,
        ariaLabel: label,
        triggerClass: 'agent-roster-menu-trigger-form',
      })
      // Always mounted, hidden when no explicit model advertises
      // efforts: the client test harness keys hooks by a global render
      // cursor, so a conditionally mounted hook-bearing component would
      // shift every later slot (real React keys them per fiber, but the
      // DOM stays stable under this pattern too). True of BOTH layouts.
      const effortBlock = onEffort === undefined ? null : (() => {
        const advertised = (chosen?.efforts ?? []).map((item) => ({ key: String(item?.id ?? ''), label: String(item?.name ?? item?.id ?? '') }))
        // A stored effort the catalog no longer advertises stays
        // selectable, so the trigger never reads "model default" while
        // that effort is still the value being sent.
        const effortRows = effort !== '' && !advertised.some((row) => row.key === effort)
          ? [...advertised, { key: effort, label: effort }]
          : advertised
        const visible = effortRows.length > 0
        return h('div', {
          className: 'agent-roster-effort',
          hidden: !visible,
          'data-agent-roster-effort-area': visible ? 'on' : 'off',
        },
          layout === 'row'
            ? null
            : h('label', { className: 'agent-roster-label', htmlFor: `${id}-effort` }, effortLabel),
          h(ModelMenu, {
            marker: 'data-agent-roster-effort',
            markerValue: effort,
            value: effort,
            noneLabel: effortDefaultLabel,
            groups: null,
            rows: effortRows,
            onPick: onEffort,
            disabled: disabled || !visible,
            ariaLabel: effortLabel,
            triggerClass: 'agent-roster-menu-trigger-form',
          }))
      })()
      // Row layout sections sit side by side as a group: the form's
      // section-hairline rule must not draw a line between two tier rows.
      const sectionProps = {
        className: layout === 'row' ? 'agent-roster-section agent-roster-tier-section' : 'agent-roster-section',
        ...(section === undefined ? {} : { 'data-agent-roster-section': section }),
      }
      if (layout === 'row') {
        return h('section', sectionProps,
          h('label', { className: 'agent-roster-label', htmlFor: id }, label),
          h('div', { className: 'agent-roster-tier-row', 'data-agent-roster-tier': tier },
            modelMenu,
            effortBlock))
      }
      return h('section', sectionProps,
        h('label', { className: 'agent-roster-label', htmlFor: id }, label),
        modelMenu,
        effortBlock)
    }

    /**
     * The shared role fields — name, description, prompt — of the Settings
     * roster manager's template add/edit forms. Controlled and hook-free;
     * `idPrefix` namespaces the
     * label/field ids so the two surfaces never collide in one document.
     * @param {any} props - `t`, `idPrefix`, `name`, `description`, `prompt`,
     *   `onName`, `onDescription`, `onPrompt`.
     */
    function RoleFields(props) {
      const { t, idPrefix, name, description, prompt, onName, onDescription, onPrompt } = props
      return h('div', { className: 'agent-roster-role-fields' },
        h('label', { className: 'agent-roster-label', htmlFor: `${idPrefix}-role-name` }, t('custom.name.label')),
        h('input', {
          id: `${idPrefix}-role-name`,
          type: 'text',
          className: 'agent-roster-input',
          'data-agent-roster-role-name': '',
          value: name,
          placeholder: t('custom.name.placeholder'),
          autoComplete: 'off',
          onChange: (event) => { onName(event.target.value) },
        }),
        h('label', { className: 'agent-roster-label', htmlFor: `${idPrefix}-role-description` }, t('custom.description.label')),
        h('input', {
          id: `${idPrefix}-role-description`,
          type: 'text',
          className: 'agent-roster-input',
          'data-agent-roster-role-description': '',
          value: description,
          placeholder: t('custom.description.placeholder'),
          autoComplete: 'off',
          onChange: (event) => { onDescription(event.target.value) },
        }),
        h('label', { className: 'agent-roster-label', htmlFor: `${idPrefix}-role-prompt` }, t('custom.prompt.label')),
        h('textarea', {
          id: `${idPrefix}-role-prompt`,
          className: 'agent-roster-input agent-roster-textarea',
          'data-agent-roster-role-prompt': '',
          rows: 5,
          value: prompt,
          placeholder: t('custom.prompt.placeholder'),
          onChange: (event) => { onPrompt(event.target.value) },
        }))
    }

    /**
     * One stored ModelRef as a stable key: JSON [provider, model], or null.
     * A ref whose provider or model is empty is no usable route and reads as
     * "no model" (null) everywhere — the picker, the chip, and the synthetic
     * editor row — instead of becoming an explicit choice the host refuses.
     */
    const refKey = (ref) => ref !== null && typeof ref === 'object'
      && typeof ref.provider === 'string' && ref.provider !== ''
      && typeof ref.model === 'string' && ref.model !== ''
      ? JSON.stringify([ref.provider, ref.model])
      : null

    /**
     * The editor rows for one stored tier model: the catalog rows plus,
     * when the ref is valid but no catalog row carries it (catalog degraded
     * or model retired), a synthetic row whose only effort option is the
     * stored effort — so an open→save round-trip that never touches the
     * control keeps provider/model/effort intact (the card always sends an
     * explicit ref for every tier, so a missing option would silently null
     * that tier).
     */
    function rowsWithRef(rows, ref) {
      const key = refKey(ref)
      if (key === null || rows.some((row) => row.key === key)) return rows
      const efforts = typeof ref.reasoningEffort === 'string' && ref.reasoningEffort !== ''
        ? [{ id: ref.reasoningEffort, name: ref.reasoningEffort }]
        : []
      return [...rows, { key, provider: ref.provider, model: ref.model, name: `${ref.provider} / ${ref.model}`, groupName: ref.provider, efforts }]
    }

    /**
     * The "+"-menu modal (ADR-0012): pick a template, optionally override the
     * member model and give a first task, then confirm. Confirming stages the
     * request and runs `/roster` — nothing is injected into the conversation.
     * The member MODEL is the one surface the user may override per spawn: the
     * picker starts from the template's STANDARD model (cheap and high are
     * dispatch-only tiers the host applies per task) and the choice is
     * staged, so it reaches the spawn without editing the template.
     * @param {any} props - `sessionId`, `close()`, the locale seat's `t`.
     */
    function RosterModal(props) {
      const { sessionId, close, t } = props
      const [templates, setTemplates] = React.useState({ phase: 'loading' })
      const [selectedId, setSelectedId] = React.useState(null)
      const [task, setTask] = React.useState('')
      const [outcome, setOutcome] = React.useState(null)
      const [sending, setSending] = React.useState(false)
      // Per-spawn model choice. A pick belongs to the template it was made for
      // (`choiceFor`): switching templates falls back to the new template's
      // standard model instead of carrying a stale route. '' = inherit.
      const [choice, setChoice] = React.useState('')
      const [effort, setEffort] = React.useState('')
      const [choiceFor, setChoiceFor] = React.useState(null)
      const { rows } = useModelRows()

      // Load the template list once per open; a missing namespace (host plugin
      // not loaded) degrades to the unavailable line, never a crash.
      React.useEffect(() => {
        const ns = rosterNs()
        if (ns?.listTemplates === undefined) {
          setTemplates({ phase: 'unavailable' })
          return undefined
        }
        let alive = true
        settle(ns.listTemplates()).then(
          (value) => { if (alive) setTemplates({ phase: 'ready', list: Array.isArray(value) ? value : [] }) },
          (error) => { if (alive) setTemplates({ phase: 'failed', error }) },
        )
        return () => { alive = false }
      }, [])

      const list = templates.phase === 'ready' ? templates.list : []
      const effectiveId = (selectedId !== null && list.some((tpl) => tpl.id === selectedId)
        ? selectedId
        : list[0]?.id) ?? null
      const selected = list.find((tpl) => tpl.id === effectiveId) ?? null
      // Effective choice: the user's own pick for THIS template, else the
      // template's standard model. rowsWithRef keeps a standard model the
      // catalog does not list (degraded catalog, retired model) selectable
      // and lossless.
      const standardRef = selected?.standardModel ?? null
      const standardKey = refKey(standardRef) ?? ''
      const standardEffort = typeof standardRef?.reasoningEffort === 'string' ? standardRef.reasoningEffort : ''
      const ownPick = selected !== null && choiceFor === selected.id
      const modelChoice = ownPick ? choice : standardKey
      const effortChoice = ownPick ? effort : standardEffort
      const modelRows = React.useMemo(() => rowsWithRef(rows, standardRef), [rows, standardRef])
      const byKey = React.useMemo(() => rowsByKey(modelRows), [modelRows])
      const memberModel = modelRefOf(modelChoice === '' ? undefined : byKey.get(modelChoice), effortChoice)
      const canConfirm = selected !== null && !sending
      /** Pick the member model: another model starts on its own default effort;
       * re-picking the template's standard model restores its stored effort. */
      const pickModel = (key) => {
        setChoice(key)
        setChoiceFor(effectiveId)
        setEffort(key === standardKey ? standardEffort : '')
        setOutcome(null)
      }
      const pickEffort = (id) => {
        // An effort pick is a choice about the model in effect: capture that
        // model too, or the pick would read as "inherit the session model"
        // while the user only asked for another effort (review 2026-11-25).
        setChoice(modelChoice)
        setEffort(id)
        setChoiceFor(effectiveId)
        setOutcome(null)
      }

      /**
       * Create the member the way `/compact` compacts: stage what the user
       * chose through the remote, then run `/roster` on this session. The
       * command leaves two log-only lifecycle events in the transcript and no
       * model message (dsh packages/interaction/commands README); its outcome
       * renders as a flow node, so the admission `{ matched }` is all this
       * dialog ever sees.
       */
      const confirm = async () => {
        if (!canConfirm) return
        setSending(true)
        setOutcome(null)
        try {
          const ns = rosterNs()
          if (ns?.stageSpawn === undefined) throw new Error(t('command.noStage'))
          // Staging resolves the template NOW, so an unknown one fails here,
          // in front of the user, instead of inside the command node.
          await settle(ns.stageSpawn({ sessionId, templateId: selected.id, model: memberModel, task }))
          const sessions = optService('sessions')
          if (sessions?.using === undefined) throw new Error(t('command.unavailable'))
          await sessions.using(sessionId, { source: 'agent-roster' }, async (reference) => {
            // Bare on purpose: a lost staged request then surfaces as the
            // command's usage text instead of a member created with the
            // template defaults and none of the user's choices.
            const result = await reference.binding.session.command('/roster')
            if (result?.ok === false) throw result.error ?? new Error(t('command.failed'))
            if (result.value?.matched !== true) throw new Error(t('command.unmatched'))
            return result
          })
          setOutcome({ ok: true })
        } catch (error) {
          setOutcome({ ok: false, error })
        } finally {
          setSending(false)
        }
      }

      return h(Modal, {
        open: true,
        onClose: sending ? undefined : close,
        title: t('modal.title'),
        closeLabel: t('modal.close'),
        contentClassName: 'agent-roster-content',
        footer: h('div', { className: 'agent-roster-footer' },
          h('button', {
            type: 'button',
            className: 'agent-roster-button',
            'data-agent-roster-cancel': '',
            disabled: sending,
            onClick: close,
          }, t('modal.close')),
          h('button', {
            type: 'button',
            className: 'agent-roster-button agent-roster-button-confirm',
            'data-agent-roster-confirm': '',
            disabled: !canConfirm,
            onClick: () => { void confirm() },
          }, sending ? t('command.sending') : t('command.action'))),
      },
      h('div', { className: 'agent-roster', 'data-agent-roster': '' },
        outcome === null
          ? null
          : outcome.ok === true
            ? h('div', {
              className: 'agent-roster-banner agent-roster-banner-success',
              'data-agent-roster-banner': 'success',
              role: 'status',
              'aria-live': 'polite',
            }, t('command.sent', { name: selected?.name ?? '' }))
            : h('div', {
              className: 'agent-roster-banner agent-roster-banner-error',
              'data-agent-roster-banner': 'error',
              'data-agent-roster-error': typeof outcome.error?.code === 'string' ? outcome.error.code : '',
              role: 'alert',
            },
            h('span', { className: 'agent-roster-error-label' }, t('command.failed')),
            errorDetail(outcome.error)),
        h('section', { className: 'agent-roster-section', 'data-agent-roster-section': 'templates' },
          h('div', { className: 'agent-roster-label' }, t('templates.title')),
          templates.phase === 'loading'
            ? h('div', { className: 'agent-roster-note', 'data-agent-roster-note': 'loading' }, t('templates.loading')) : null,
          templates.phase === 'unavailable'
            ? h('div', { className: 'agent-roster-note agent-roster-error', 'data-agent-roster-note': 'unavailable' }, t('templates.unavailable')) : null,
          templates.phase === 'failed'
            ? h('div', {
              className: 'agent-roster-note agent-roster-error',
              'data-agent-roster-note': 'error',
              'data-agent-roster-error': typeof templates.error?.code === 'string' ? templates.error.code : '',
            },
            h('span', { className: 'agent-roster-error-label' }, t('templates.error')),
            errorDetail(templates.error)) : null,
          templates.phase === 'ready' && list.length === 0
            ? h('div', { className: 'agent-roster-note', 'data-agent-roster-note': 'empty' }, t('templates.none')) : null,
          templates.phase === 'ready' && list.length > 0
            ? h('div', { className: 'agent-roster-templates' },
              // The same host-style dropdown as the model pickers (name-only
              // rows, the current template checked): a large roster scrolls
              // inside the portaled menu instead of overflowing the dialog.
              h(ModelMenu, {
                marker: 'data-agent-roster-template',
                markerValue: effectiveId,
                value: effectiveId,
                groups: null,
                rows: list.map((tpl) => ({ key: tpl.id, label: String(tpl.name ?? '') })),
                onPick: (id) => { setSelectedId(id); setOutcome(null) },
                disabled: sending,
                ariaLabel: t('templates.title'),
                triggerClass: 'agent-roster-menu-trigger-form',
              }),
              selected?.description
                ? h('p', { className: 'agent-roster-hint', 'data-agent-roster-template-desc': '' }, String(selected.description))
                : null)
            : null),
        selected === null
          ? null
          : h(ModelRefEditor, {
            section: 'model',
            id: 'agent-roster-model',
            marker: 'data-agent-roster-model',
            noneMarker: 'inherit',
            label: t('spawn.model.label'),
            defaultLabel: t('spawn.model.inherit'),
            effortLabel: t('model.effort.label'),
            effortDefaultLabel: t('model.effort.default'),
            rows: modelRows,
            byKey,
            choice: modelChoice,
            onChoice: pickModel,
            effort: effortChoice,
            onEffort: pickEffort,
            disabled: sending,
          }),
        selected === null
          ? null
          : h('section', { className: 'agent-roster-section', 'data-agent-roster-section': 'task' },
            h('label', { className: 'agent-roster-label', htmlFor: 'agent-roster-task' }, t('task.label')),
            h('textarea', {
              id: 'agent-roster-task',
              className: 'agent-roster-input agent-roster-textarea',
              'data-agent-roster-task': '',
              rows: 2,
              value: task,
              placeholder: t('task.placeholder'),
              disabled: sending,
              onChange: (event) => { setTask(event.target.value) },
            }))))
    }

    /**
     * The overlay seat: one entry per session in conversation.input.overlay.
     * It owns the open bit; the command's run(session) flips it through the
     * opener its mount effect registers (the ui-message-feedback dialog
     * placement pattern — the Modal portals from here, the overlay supplies
     * the per-session scope).
     * @param {any} props - the seat's composed props: the inject face's
     *   `sessionId` and the locale seat's `t` (the slot's other standard
     *   props are accepted and unused).
     */
    function RosterModalSeat(props) {
      const { sessionId, t } = props
      const [open, setOpen] = React.useState(false)
      React.useEffect(() => {
        const opener = () => { setOpen(true) }
        modalOpeners.set(sessionId, opener)
        return () => { if (modalOpeners.get(sessionId) === opener) modalOpeners.delete(sessionId) }
      }, [sessionId])
      return open ? h(RosterModal, { sessionId, close: () => { setOpen(false) }, t }) : null
    }

    // -------------------------------------------------------------------------
    // The Settings roster manager (templates: list / add / edit / delete).
    // -------------------------------------------------------------------------

    /**
     * The roster manager body: the template list with per-row edit/delete
     * and the add button, or one open editor form. Every write goes through
     * the module-level rosterNs() lookup; failures render bilingual
     * reasons and the list re-reads after each successful write.
     */
    /**
     * The Settings navigation icon for the roster section: the Lucide "bot"
     * outline, drawn in the owner's `size` and the shell's current colour
     * (the nav row tints its icon by active state). Registered on
     * `settings.section.icon` under the section's own id
     * (ui-settings contract/slots.ts:82-89: the shell keeps its default
     * glyph when no icon is registered for that id).
     * @param {any} props - `{ size: number, active: boolean }` owner props.
     */
    function RosterSectionIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h('svg', {
        xmlns: 'http://www.w3.org/2000/svg',
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        'data-agent-roster-section-icon': '',
      },
        h('path', { d: 'M12 8V4H8' }),
        h('rect', { x: 4, y: 8, width: 16, height: 12, rx: 2 }),
        h('path', { d: 'M2 14h2' }),
        h('path', { d: 'M20 14h2' }),
        h('path', { d: 'M15 13v2' }),
        h('path', { d: 'M9 13v2' }))
    }

    /**
     * The settings.section entry: renders through the Settings page's
     * `settings.section.view` factory with `{ id, close }` owner props
     * (ui-settings contract/slots.ts:17-27) — no `view` gate and no session
     * identity. The body is the roster manager.
     * @param {any} props - the section view props; the bound locale `t`
     *   comes from the registration's `locale` option.
     */
    function RosterSettingsSection(props) {
      const { t } = props
      return h('div', { className: 'agent-roster-settings', 'data-agent-roster-settings': '' },
        h(RosterCardPage, { t }))
    }

    /** The template's reuse policies (lib/store.js RoleTemplate `reuse`). */
    const REUSE_POLICIES = Object.freeze(['role', 'task'])

    /**
     * The route a use record ran on, as plain text ("{provider} / {model}");
     * empty when the child inherited the session route or the record
     * predates the applied route.
     * @param {any} record - the use record (`appliedModel`).
     * @returns {string}
     */
    function appliedRoute(record) {
      const applied = record?.appliedModel ?? null
      if (applied === null || typeof applied !== 'object') return ''
      return `${String(applied.provider ?? '')} / ${String(applied.model ?? '')}`
    }

    /**
     * The applied-route line of a use record through the locale: the
     * formatted route for a stored one, the inherit copy otherwise.
     * @param {Function} t - the locale seat's `t`.
     * @param {any} record - the use record (`appliedModel`).
     * @returns {string}
     */
    function appliedRouteText(t, record) {
      const applied = record?.appliedModel ?? null
      if (applied === null || typeof applied !== 'object') return t('card.use.applied.inherit')
      return t('card.use.applied', { model: t('card.use.route', { provider: String(applied.provider ?? ''), model: String(applied.model ?? '') }) })
    }

    /**
     * Whether a high-tier use record ran on its template's standard route
     * instead of a high tier. Compared on route identity only (provider and
     * model; the reasoning effort is not part of the route). An inherited
     * standard route (null) or a template missing from the list proves
     * nothing, and the template's own high tier running is a real
     * escalation, not a fallback.
     * @param {any} record - the use record (`templateId`, `appliedModel`).
     * @param {any[]} templates - the loaded template list.
     * @returns {boolean}
     */
    function useRecordFellBack(record, templates) {
      const applied = record?.appliedModel ?? null
      if (applied === null || typeof applied !== 'object') return false
      const template = templates.find((tpl) => tpl?.id === record?.templateId)
      const standard = template?.standardModel ?? null
      const high = template?.highTierModel ?? null
      if (standard === null) return false
      const sameRoute = (ref) => ref !== null && typeof ref === 'object'
        && ref.provider === applied.provider && ref.model === applied.model
      return sameRoute(standard) && !sameRoute(high)
    }

    /**
     * The high-tier use log under the manager: the newest-first dispatch
     * records the Host half's listHighTierUse serves, each with the reason
     * the high tier was granted. A Host half without the method (older
     * version) renders nothing here; a failed read renders its contained
     * error line and never the empty note. Each record names the route that
     * ran (`appliedModel`; null = the child inherited the session route)
     * and, by `useRecordFellBack`, a record that ran on the template's
     * standard route is marked as a fallback.
     * @param {any} props - the locale seat's `t` and the loaded template
     *   `templates` (empty while the manager's list is not ready).
     */
    function RosterUseBlock(props) {
      const { t, templates } = props
      const templateList = Array.isArray(templates) ? templates : []
      const [log, setLog] = React.useState({ phase: 'loading' })
      React.useEffect(() => {
        const ns = rosterNs()
        if (ns?.listHighTierUse === undefined) {
          setLog({ phase: 'unsupported' })
          return undefined
        }
        let alive = true
        settle(ns.listHighTierUse()).then(
          (value) => { if (alive) setLog({ phase: 'ready', list: Array.isArray(value) ? value : [] }) },
          (error) => { if (alive) setLog({ phase: 'failed', error }) },
        )
        return () => { alive = false }
      }, [])
      if (log.phase === 'unsupported') return null
      return h('section', { className: 'agent-roster-section', 'data-agent-roster-use': '' },
        h('span', { className: 'agent-roster-label' }, t('card.use.title')),
        log.phase === 'failed'
          ? h('div', {
            className: 'agent-roster-note agent-roster-error',
            'data-agent-roster-note': 'error',
            'data-agent-roster-error': typeof log.error?.code === 'string' ? log.error.code : '',
            role: 'alert',
          },
          h('span', { className: 'agent-roster-error-label' }, t('card.use.failed')),
          errorDetail(log.error))
          : null,
        log.phase === 'ready' && log.list.length === 0
          ? h('div', { className: 'agent-roster-note', 'data-agent-roster-use-empty': '' }, t('card.use.empty'))
          : null,
        log.phase === 'ready'
          ? h('div', { className: 'agent-roster-use-rows' }, log.list.map((record) => h('div', {
            key: String(record?.id ?? ''),
            className: 'agent-roster-use-row',
            'data-agent-roster-use-row': String(record?.id ?? ''),
          },
          h('span', { className: 'agent-roster-use-line' },
            t('card.use.row', { template: String(record?.templateName ?? ''), member: String(record?.memberName ?? ''), time: String(record?.at ?? '') })),
          h('span', { className: 'agent-roster-use-reason', 'data-agent-roster-use-reason': '' },
            t('card.use.reason', { reason: String(record?.reason ?? '') })),
          h('span', { className: 'agent-roster-use-applied', 'data-agent-roster-use-applied': appliedRoute(record) },
            appliedRouteText(t, record)),
          useRecordFellBack(record, templateList)
            ? h('span', { className: 'agent-roster-use-fallback', 'data-agent-roster-use-fallback': '' }, t('card.use.fallback'))
            : null)))
          : null)
    }

    /**
     * The card body (hook-bearing, mounted only for the page view so the
     * wrapper stays hook-order-stable): the template list with per-row
     * edit/delete and the add button, or one open editor form. Every write
     * goes through the service; failures render bilingual reasons and the
     * list re-reads after each successful write. Renders the manager card
     * followed by the high-tier use log, which needs the loaded list.
     * @param {any} props - the locale seat's `t` and the (usually absent)
     *   `sessionId` seat prop.
     */
    function RosterCardPage(props) {
      const { t } = props
      const [templates, setTemplates] = React.useState({ phase: 'loading' })
      // null = list view; { mode: 'add' } | { mode: 'edit', template } = the open form.
      const [editor, setEditor] = React.useState(null)
      // The template whose deletion the warning dialog is asking about
      // ({ id, name } | null). The name is captured on click so the dialog
      // always names the row that was clicked, never whatever the list
      // holds when the dialog renders.
      const [confirming, setConfirming] = React.useState(null)
      const [deleting, setDeleting] = React.useState(false)
      // The in-flight guard a handler reads (the `deleting` state above is
      // render-scoped: a second Confirm click before React re-renders would
      // still see the stale `false`).
      const deletingRef = React.useRef(false)
      const [deleteError, setDeleteError] = React.useState(null)

      const loadTemplates = React.useCallback(() => {
        const ns = rosterNs()
        if (ns?.listTemplates === undefined) {
          setTemplates({ phase: 'unavailable' })
          return undefined
        }
        return settle(ns.listTemplates()).then(
          (value) => {
            setTemplates({ phase: 'ready', list: Array.isArray(value) ? value : [] })
            // A successful refresh retires any stale delete-failure banner
            // (whole-branch review: the banner must not outlive the state
            // it describes).
            setDeleteError(null)
          },
          (error) => { setTemplates({ phase: 'failed', error }) },
        )
      }, [])
      React.useEffect(() => { loadTemplates() }, [loadTemplates])

      const closeConfirm = React.useCallback(() => { setConfirming(null) }, [])

      /**
       * Delete one template after the warning dialog's confirm. The dialog
       * closes first so the user is never left looking at a stale question;
       * a failure then shows the error banner, a success re-reads the list.
       */
      const removeTemplate = async (id) => {
        if (deletingRef.current) return
        const ns = rosterNs()
        if (ns?.deleteTemplate === undefined) {
          setConfirming(null)
          setDeleteError({ code: 'roster/unavailable', message: t('templates.unavailable') })
          return
        }
        deletingRef.current = true
        setDeleting(true)
        setDeleteError(null)
        setConfirming(null)
        try {
          await settle(ns.deleteTemplate(id))
          await loadTemplates()
        } catch (error) {
          setDeleteError(error)
        } finally {
          deletingRef.current = false
          setDeleting(false)
        }
      }

      const list = templates.phase === 'ready' ? templates.list : []

      const rowOf = (tpl) => h('div', {
        key: String(tpl?.id ?? ''),
        className: 'agent-roster-card-row',
        'data-agent-roster-row': String(tpl?.id ?? ''),
      },
        h('div', { className: 'agent-roster-card-row-head' },
          h('div', { className: 'agent-roster-card-row-text' },
            h('span', { className: 'agent-roster-card-row-name', 'data-agent-roster-row-name': '' }, String(tpl?.name ?? '')),
            h('span', { className: 'agent-roster-card-row-updated', 'data-agent-roster-row-updated': '' },
              t('card.updatedAt', { time: String(tpl?.updatedAt ?? '') })),
            tpl?.description ? h('span', { className: 'agent-roster-card-row-desc', 'data-agent-roster-row-desc': '' }, String(tpl.description)) : null),
          // Icon-only actions on the right: the aria-label names the row,
          // since the button itself has no text.
          h('div', { className: 'agent-roster-card-row-actions' },
            h(Button, {
              variant: 'ghost',
              size: 'sm',
              icon: h(IconEditOutlineRegular),
              className: 'agent-roster-row-action',
              'aria-label': t('card.row.edit', { name: String(tpl?.name ?? '') }),
              'data-agent-roster-row-edit': tpl?.id,
              onClick: () => { setDeleteError(null); setEditor({ mode: 'edit', template: tpl }) },
            }),
            h(Button, {
              variant: 'ghost',
              size: 'sm',
              icon: h(IconTrashOutlineRegular),
              className: 'agent-roster-row-action agent-roster-row-action-danger',
              'aria-label': t('card.row.delete', { name: String(tpl?.name ?? '') }),
              'data-agent-roster-row-delete': tpl?.id,
              disabled: deleting,
              onClick: () => { setConfirming({ id: tpl?.id, name: String(tpl?.name ?? '') }) },
            }))))

      return [h('div', { className: 'agent-roster-card', 'data-agent-roster-card': '' },
        deleteError === null ? null : h('div', {
          className: 'agent-roster-banner agent-roster-banner-error',
          'data-agent-roster-card-error': '',
          'data-agent-roster-error': typeof deleteError.code === 'string' ? deleteError.code : '',
          role: 'alert',
        },
        h('span', { className: 'agent-roster-error-label' }, t('card.deleteFailed')),
        errorDetail(deleteError)),
        editor === null
          ? h('div', { className: 'agent-roster-card-list' },
            h('div', { className: 'agent-roster-card-head' },
              h('span', { className: 'agent-roster-label' }, t('card.title')),
              h('button', {
                type: 'button',
                className: 'agent-roster-button agent-roster-button-confirm',
                'data-agent-roster-card-add': '',
                onClick: () => { setDeleteError(null); setEditor({ mode: 'add' }) },
              }, t('card.add'))),
            templates.phase === 'loading'
              ? h('div', { className: 'agent-roster-note', 'data-agent-roster-note': 'loading' }, t('templates.loading')) : null,
            templates.phase === 'unavailable'
              ? h('div', { className: 'agent-roster-note agent-roster-error', 'data-agent-roster-note': 'unavailable' }, t('templates.unavailable')) : null,
            templates.phase === 'failed'
              ? h('div', {
                className: 'agent-roster-note agent-roster-error',
                'data-agent-roster-note': 'error',
                'data-agent-roster-error': typeof templates.error?.code === 'string' ? templates.error.code : '',
              },
              h('span', { className: 'agent-roster-error-label' }, t('templates.error')),
              errorDetail(templates.error)) : null,
            templates.phase === 'ready' && list.length === 0
              ? h('div', { className: 'agent-roster-note', 'data-agent-roster-note': 'empty' }, t('templates.empty')) : null,
            templates.phase === 'ready'
              ? h('div', { className: 'agent-roster-card-rows' }, list.map(rowOf))
              : null)
          : h(RosterCardForm, {
            key: editor.mode === 'edit' ? `edit:${editor.template?.id ?? ''}` : 'add',
            mode: editor.mode,
            template: editor.mode === 'edit' ? editor.template : null,
            t,
            close: () => { setEditor(null) },
            saved: () => { setEditor(null); void loadTemplates() },
          }),
        // The delete confirmation (Modal.tsx:9-27 open/onClose/title/
        // description/tone/footer/closeLabel; Escape and the mask go through
        // onClose). A control marked data-modal-autofocus takes the initial
        // focus (useModalLayer.ts:70; Modal.tsx:38-39 documents it) — Cancel,
        // never the destructive button.
        h('div', { 'data-agent-roster-delete-dialog': '' },
          h(Modal, {
            open: confirming !== null,
            onClose: closeConfirm,
            title: t('card.delete.title'),
            description: confirming === null ? undefined : t('card.delete.body', { name: confirming.name }),
            tone: 'warning',
            closeLabel: t('card.cancel'),
            footer: [
              h(Button, {
                key: 'cancel',
                variant: 'ghost',
                'data-modal-autofocus': true,
                'data-agent-roster-delete-cancel': '',
                onClick: closeConfirm,
              }, t('card.cancel')),
              h(Button, {
                key: 'delete',
                variant: 'primary',
                'data-agent-roster-delete-confirm': '',
                onClick: () => { if (confirming !== null) void removeTemplate(confirming.id) },
              }, t('card.delete.confirm')),
            ],
          }))),
        // The high-tier use log sits under the manager and reads the same
        // loaded template list to tell a fallback from a real escalation.
        h(RosterUseBlock, { t, templates: list })]
    }

    /**
     * One Settings tier row: the tier's label above one line holding the
     * ModelMenu trigger and the effort menu side by side (ModelRefEditor's
     * 'row' layout). The row wrapper carries `data-agent-roster-tier` so
     * tests can address a tier as a unit; the trigger keeps the tier's own
     * `marker`. Controlled and hook-free like ModelRefEditor.
     * @param {any} props - `tier` ('cheap' | 'standard' | 'high'), `id`,
     *   `marker`, `label`, `defaultLabel`, the ModelRefEditor data props
     *   (`rows`, `byKey`, `choice`, `onChoice`, `effort`, `onEffort`), `t`.
     */
    function TierRow(props) {
      const { tier, id, marker, label, defaultLabel, rows, byKey, choice, onChoice, effort, onEffort, t } = props
      return h(ModelRefEditor, {
        layout: 'row',
        tier,
        id,
        marker,
        noneMarker: tier === 'standard' ? 'inherit' : 'none',
        label,
        defaultLabel,
        effortLabel: t('model.effort.label'),
        effortDefaultLabel: t('model.effort.default'),
        rows,
        byKey,
        choice,
        onChoice,
        effort,
        onEffort,
      })
    }

    /**
     * The card's add/edit form: the shared RoleFields, then one tier row per
     * cost tier in the order cheap, standard, high (each through the shared
     * ModelRefEditor in 'row' layout), and the reuse policy
     * SegmentedControl. Saves go through saveTemplate — `id` on edit, none
     * on add — with the full explicit field set (patch semantics not relied
     * upon, so clearing a field actually clears it): `cheapModel`,
     * `standardModel`, `highTierModel` as ModelRef | null, never the legacy
     * `defaultModel` the host no longer reads; a failure stays in-form with
     * its bilingual reason, a success closes the form and refreshes the list.
     * @param {any} props - `mode` ('add' | 'edit'), `template` (edit only),
     *   `t`, `close()`, `saved()`.
     */
    function RosterCardForm(props) {
      const { mode, template, t, close, saved } = props
      // The stored tiers of the record being edited; null on add.
      const storedCheap = mode === 'edit' ? (template?.cheapModel ?? null) : null
      const storedStandard = mode === 'edit' ? (template?.standardModel ?? null) : null
      const storedHigh = mode === 'edit' ? (template?.highTierModel ?? null) : null
      const { rows } = useModelRows()
      const effortOf = (ref) => ref !== null && typeof ref.reasoningEffort === 'string' ? ref.reasoningEffort : ''
      const startCheapKey = refKey(storedCheap)
      const startCheapEffort = effortOf(storedCheap)
      const startKey = refKey(storedStandard)
      const startEffort = effortOf(storedStandard)
      const startHighKey = refKey(storedHigh)
      const startHighEffort = effortOf(storedHigh)
      const [name, setName] = React.useState(typeof template?.name === 'string' ? template.name : '')
      const [description, setDescription] = React.useState(typeof template?.description === 'string' ? template.description : '')
      const [prompt, setPrompt] = React.useState(typeof template?.prompt === 'string' ? template.prompt : '')
      const [cheapChoice, setCheapChoice] = React.useState(startCheapKey ?? '')
      const [cheapEffortChoice, setCheapEffortChoice] = React.useState(startCheapEffort)
      const [modelChoice, setModelChoice] = React.useState(startKey ?? '')
      const [effortChoice, setEffortChoice] = React.useState(startEffort)
      const [highChoice, setHighChoice] = React.useState(startHighKey ?? '')
      const [highEffortChoice, setHighEffortChoice] = React.useState(startHighEffort)
      // A legacy record without a stored policy saves as the Host's default.
      const [reuseChoice, setReuseChoice] = React.useState(
        mode === 'edit' && REUSE_POLICIES.includes(template?.reuse) ? template.reuse : 'role',
      )
      // Compact-on-reuse (ADR-0015): off unless a legacy-or-new record says
      // otherwise; only an explicit stored `true` prefills the box.
      const [compactChoice, setCompactChoice] = React.useState(mode === 'edit' && template?.compactOnReuse === true)
      const [saving, setSaving] = React.useState(false)
      const [outcome, setOutcome] = React.useState(null)

      // Lossless model editing: each tier's stored ref rides as a synthetic
      // row when the catalog does not carry it, so an untouched open→save
      // round-trip keeps provider/model/effort intact. When the catalog
      // DOES carry the model but does not advertise the stored effort, the
      // effort input stays hidden while the stored effort still rides the
      // saved ref (modelRefOf forwards the effort choice unchanged).
      const tierRowsOf = (ref) => {
        const withRef = rowsWithRef(rows, ref)
        return { rows: withRef, byKey: rowsByKey(withRef) }
      }
      const cheap = React.useMemo(() => tierRowsOf(storedCheap), [rows, storedCheap])
      const standard = React.useMemo(() => tierRowsOf(storedStandard), [rows, storedStandard])
      const high = React.useMemo(() => tierRowsOf(storedHigh), [rows, storedHigh])

      const nameText = name.trim()
      const descriptionText = description.trim()
      const promptText = prompt.trim()
      const complete = nameText !== '' && promptText !== ''
      const cheapRef = modelRefOf(cheapChoice === '' ? undefined : cheap.byKey.get(cheapChoice), cheapEffortChoice)
      const modelRef = modelRefOf(modelChoice === '' ? undefined : standard.byKey.get(modelChoice), effortChoice)
      const highRef = modelRefOf(highChoice === '' ? undefined : high.byKey.get(highChoice), highEffortChoice)

      /** Save through saveTemplate; failures stay in-form for a fix. */
      const confirmSave = async () => {
        if (!complete || saving) return
        const ns = rosterNs()
        setSaving(true)
        setOutcome(null)
        if (ns?.saveTemplate === undefined) {
          setOutcome({ ok: false, error: { code: 'roster/unavailable', message: t('templates.unavailable') } })
          setSaving(false)
          return
        }
        try {
          await settle(ns.saveTemplate({
            ...(mode === 'edit' ? { id: template?.id } : {}),
            name: nameText,
            description: descriptionText,
            prompt: promptText,
            cheapModel: cheapRef,
            standardModel: modelRef,
            highTierModel: highRef,
            reuse: reuseChoice,
            compactOnReuse: compactChoice,
          }))
          saved()
        } catch (error) {
          setOutcome({ ok: false, error })
        } finally {
          setSaving(false)
        }
      }

      return h('div', { className: 'agent-roster-card-form', 'data-agent-roster-card-form': '' },
        h('div', { className: 'agent-roster-card-head' },
          h('span', { className: 'agent-roster-label' }, mode === 'edit' ? t('card.edit') : t('card.add'))),
        h(RoleFields, {
          t,
          idPrefix: 'agent-roster-card',
          name,
          description,
          prompt,
          onName: setName,
          onDescription: setDescription,
          onPrompt: setPrompt,
        }),
        h(TierRow, {
          t,
          tier: 'cheap',
          id: 'agent-roster-card-cheap-model',
          marker: 'data-agent-roster-card-cheap-model',
          label: t('card.tier.cheap'),
          defaultLabel: t('card.model.sameAsStandard'),
          rows: cheap.rows,
          byKey: cheap.byKey,
          choice: cheapChoice,
          onChoice: (value) => { setCheapChoice(value); setCheapEffortChoice('') },
          effort: cheapEffortChoice,
          onEffort: setCheapEffortChoice,
        }),
        h(TierRow, {
          t,
          tier: 'standard',
          id: 'agent-roster-card-model',
          marker: 'data-agent-roster-card-model',
          label: t('card.tier.standard'),
          defaultLabel: t('card.model.inherit'),
          rows: standard.rows,
          byKey: standard.byKey,
          choice: modelChoice,
          onChoice: (value) => { setModelChoice(value); setEffortChoice('') },
          effort: effortChoice,
          onEffort: setEffortChoice,
        }),
        h(TierRow, {
          t,
          tier: 'high',
          id: 'agent-roster-card-high-model',
          marker: 'data-agent-roster-card-high-model',
          label: t('card.tier.high'),
          defaultLabel: t('card.model.sameAsStandard'),
          rows: high.rows,
          byKey: high.byKey,
          choice: highChoice,
          onChoice: (value) => { setHighChoice(value); setHighEffortChoice('') },
          effort: highEffortChoice,
          onEffort: setHighEffortChoice,
        }),
        // The reuse policy is a two-way choice, so it renders through the
        // host's SegmentedControl (ui-primitives src/SegmentedControl.tsx:
        // fully controlled, labelled tablist, onChange only for a different
        // value). Its accessible name is the control's own `label`; the
        // visible caption here is not a <label htmlFor> — the control is a
        // group, not one field.
        h('section', { className: 'agent-roster-section', 'data-agent-roster-reuse': '' },
          h('span', { className: 'agent-roster-label' }, t('card.reuse')),
          h(SegmentedControl, {
            id: 'agent-roster-card-reuse',
            value: reuseChoice,
            options: REUSE_POLICIES.map((policy) => ({ value: policy, label: t(`card.reuse.${policy}`) })),
            onChange: setReuseChoice,
            label: t('card.reuse'),
            disabled: saving,
          }),
          // The control's documented panel contract (SegmentedControl.tsx
          // doc block): the owner renders `<id>-<value>-panel` for the
          // selected mode, labelled by its tab — here the per-mode hint.
          h('p', {
            id: `agent-roster-card-reuse-${reuseChoice}-panel`,
            role: 'tabpanel',
            'aria-labelledby': `agent-roster-card-reuse-${reuseChoice}`,
            className: 'agent-roster-hint',
            'data-agent-roster-reuse-hint': '',
          }, t(`card.reuse.hint.${reuseChoice}`))),
        // A plain labelled checkbox: one boolean, so no host control is
        // needed (SegmentedControl above is for the two-way choice).
        h('section', { className: 'agent-roster-section', 'data-agent-roster-compact': '' },
          h('label', { className: 'agent-roster-label', htmlFor: 'agent-roster-card-compact' },
            h('input', {
              id: 'agent-roster-card-compact',
              type: 'checkbox',
              checked: compactChoice,
              disabled: saving,
              onChange: (event) => setCompactChoice(event.target.checked),
              'data-agent-roster-compact-input': '',
            }),
            ' ',
            t('card.compact')),
          h('p', { className: 'agent-roster-hint', 'data-agent-roster-compact-hint': '' }, t('card.compact.hint'))),
        outcome === null ? null : h('div', {
          className: 'agent-roster-banner agent-roster-banner-error',
          'data-agent-roster-card-form-error': '',
          'data-agent-roster-error': typeof outcome.error?.code === 'string' ? outcome.error.code : '',
          role: 'alert',
        },
        h('span', { className: 'agent-roster-error-label' }, t('card.saveFailed')),
        errorDetail(outcome.error)),
        complete || saving ? null : h('p', { className: 'agent-roster-hint', 'data-agent-roster-card-save-hint': '' }, t('card.incomplete')),
        h('div', { className: 'agent-roster-footer' },
          h('button', {
            type: 'button',
            className: 'agent-roster-button agent-roster-button-confirm',
            'data-agent-roster-card-save': '',
            disabled: !complete || saving,
            onClick: () => { void confirmSave() },
          }, saving ? t('card.saving') : t('card.save')),
          h('button', {
            type: 'button',
            className: 'agent-roster-button',
            'data-agent-roster-card-cancel': '',
            disabled: saving,
            onClick: close,
          }, t('card.cancel'))))
    }

    /**
     * Scoped sheet, appended once per activation and removed with the plugin.
     * Styles follow the HOST's native settings controls, copied and renamed
     * under this plugin's prefix (practices.md: copy markup, CSS, and behavior
     * from the host control; keep only --dsw-alias-* tokens):
     * - field rhythm, label, input, hint — ui-primitives settings-form/
     *   fields.module.css (.field 12px 0 + 6px gap + 0.5px hairline
     *   separators; .label 13px/500/1.5; .input height 34px, padding 0 12px,
     *   0.5px border-l4, radius md, bg layer-3, 13px/1.5, focus border
     *   business-primary, disabled label-tertiary) and ConfigField.module.css
     *   (textarea padding 6px 12px, resize vertical).
     * - buttons — ui-primitives Button.module.css (sm 28px, radius sm, ghost
     *   hover interactive-bg-hover, disabled 0.4) and settings-form/
     *   SettingsForm.module.css (.save primary fill 5px 14px, focus ring).
     * - the model dropdown — ui-model-selection ModelSelect.module.css (CSS
     *   anchor positioning, portaled MenuSurface, provider-grouped rows).
     * - the tier rows — the same form controls laid out on one line: the
     *   model trigger takes the width the fixed 160px effort control leaves,
     *   and the line wraps below 360px so neither control is squeezed on a
     *   narrow settings pane.
     */
    const STYLES = `
[data-agent-roster] { display: flex; flex-direction: column; gap: 14px; color: var(--dsw-alias-label-primary); }
.agent-roster-content { max-height: min(520px, 70vh); overflow: auto; }
.agent-roster-section { display: flex; flex-direction: column; gap: 6px; }
.agent-roster-label { font-size: 13px; font-weight: 500; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.agent-roster-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.agent-roster-note { padding: 8px 12px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-3); border-radius: var(--dsw-radius-md); }
.agent-roster-error { color: var(--dsw-alias-label-error); }
.agent-roster-error-detail { font-family: var(--dsw-alias-font-mono, monospace); font-size: 12px; }
.agent-roster-banner { padding: 8px 12px; font-size: 12px; line-height: 1.5; border-radius: var(--dsw-radius-md); }
.agent-roster-banner-success { color: var(--dsw-alias-state-success-primary); background: var(--dsw-alias-interactive-bg-hover); }
.agent-roster-banner-error { display: flex; flex-direction: column; gap: 2px; color: var(--dsw-alias-label-error); background: var(--dsw-alias-interactive-bg-hover); }
.agent-roster-error-label { font-weight: 500; }
.agent-roster-templates { display: flex; flex-direction: column; gap: 6px; }
.agent-roster-input { box-sizing: border-box; width: 100%; height: 34px; padding: 0 12px; font: inherit; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-3); border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); }
.agent-roster-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.agent-roster-input:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.agent-roster-textarea { height: auto; min-height: 56px; padding: 6px 12px; resize: vertical; }
.agent-roster-effort { display: flex; flex-direction: column; gap: 6px; }
/* The class sets display, so it would outrank the UA [hidden] rule. */
.agent-roster-effort[hidden] { display: none; }
/* One tier per line: model trigger beside the fixed-width effort control. */
.agent-roster-tier-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.agent-roster-tier-row > .agent-roster-menu-root { flex: 1 1 0; min-width: 0; }
.agent-roster-tier-row > .agent-roster-effort { flex: 0 0 160px; width: 160px; min-width: 0; }
@media (max-width: 360px) {
  .agent-roster-tier-row > .agent-roster-effort { flex: 1 1 100%; width: auto; }
}
.agent-roster-footer { display: flex; align-items: center; gap: 8px; padding-top: 16px; }
.agent-roster-button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 28px; padding: 0 10px; border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; }
.agent-roster-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.agent-roster-button:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
.agent-roster-button:disabled { opacity: 0.4; cursor: not-allowed; }
.agent-roster-button:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.agent-roster-button-confirm { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.agent-roster-button-confirm:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
/* The Settings > Agent Template page (settings.section body). */
[data-agent-roster-settings] { display: flex; flex-direction: column; gap: 12px; color: var(--dsw-alias-label-primary); }
/* The roster manager (Settings section part two). */
[data-agent-roster-card] { display: flex; flex-direction: column; gap: 12px; color: var(--dsw-alias-label-primary); }
.agent-roster-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.agent-roster-card-rows { display: flex; flex-direction: column; }
.agent-roster-card-row { display: flex; flex-direction: column; gap: 4px; padding: 12px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.agent-roster-card-row:first-child { border-top: none; }
.agent-roster-card-row-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.agent-roster-card-row-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.agent-roster-card-row-name { font-size: 13px; font-weight: 500; line-height: 1.5; }
.agent-roster-card-row-updated { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.agent-roster-card-row-desc { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
/* The icon actions float to the right of the row head; margin-left: auto
   pins them there even when the text column is short. */
.agent-roster-card-row-actions { display: flex; flex: 0 0 auto; gap: 2px; margin-left: auto; }
/* Colour rules are scoped under the row (two classes) so they outrank the
   host Button module's single-class colour rules regardless of stylesheet
   order; the host .button.sm rule owns the padding. */
.agent-roster-row-action { width: 28px; }
.agent-roster-card-row-actions .agent-roster-row-action { color: var(--dsw-alias-label-secondary); }
.agent-roster-card-row-actions .agent-roster-row-action:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
.agent-roster-card-row-actions .agent-roster-row-action-danger:hover:not(:disabled) { color: var(--dsw-alias-label-error); }
.agent-roster-card-form { display: flex; flex-direction: column; }
.agent-roster-role-fields { display: flex; flex-direction: column; }
.agent-roster-role-fields > * + * { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.agent-roster-card-form > .agent-roster-section + .agent-roster-section { padding-top: 12px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
/* The tier rows form one group: no hairline between them, only before the first. */
.agent-roster-card-form > .agent-roster-tier-section + .agent-roster-tier-section { padding-top: 0; border-top: none; }
.agent-roster-use-rows { display: flex; flex-direction: column; }
.agent-roster-use-row { display: flex; flex-direction: column; gap: 2px; padding: 8px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.agent-roster-use-row:first-child { border-top: none; }
.agent-roster-use-line { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.agent-roster-use-reason { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.agent-roster-use-applied { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
/* The fallback mark: a small muted chip on the applied-route line. */
.agent-roster-use-fallback { display: inline-block; margin-left: 6px; padding: 0 6px; font-size: 11px; line-height: 18px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-3); border-radius: var(--dsw-radius-sm); }
/* ModelMenu — copied from ui-model-selection ModelSelect.module.css and
 * ui-primitives MenuGroup.module.css, renamed under this prefix. CSS anchor
 * positioning: the trigger names an anchor through an inline custom
 * property; the fixed body portal positions against it. */
.agent-roster-menu-root { position: relative; min-width: 0; }
.agent-roster-menu-trigger {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  min-width: 0;
  height: 34px;
  padding: 0 8px 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  outline: none;
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
  anchor-name: var(--dsh-roster-anchor);
}
.agent-roster-menu-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.agent-roster-menu-trigger:focus-visible { box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.agent-roster-menu-trigger:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.agent-roster-menu-trigger-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
.agent-roster-menu-chevron { flex: 0 0 auto; color: var(--dsw-alias-label-caption); transition: transform 120ms ease; }
.agent-roster-menu-chevron-open { transform: rotate(180deg); }
.agent-roster-menu-surface {
  box-sizing: border-box;
  position: fixed;
  position-anchor: var(--dsh-roster-anchor);
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  left: 12px;
  right: anchor(right);
  bottom: calc(anchor(top) + 8px);
  align-self: safe end;
  justify-self: safe end;
  margin: 0;
  z-index: 1100;
  display: flex;
  flex-direction: column;
  width: fit-content;
  height: fit-content;
  min-width: min(240px, calc(100vw - 24px));
  max-width: min(420px, calc(100vw - 24px));
  max-height: min(360px, calc(100dvh - 96px));
  overflow: hidden;
  padding: 4px;
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  box-shadow: var(--dsw-elevation-prominent);
  color: var(--dsw-alias-label-primary);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.agent-roster-menu-groups { min-height: 0; max-height: min(60vh, 580px); overflow-x: hidden; overflow-y: auto; }
.agent-roster-menu-option {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  width: auto;
  min-width: 100%;
  min-height: 34px;
  padding: 5px 7px;
  border: none;
  border-radius: var(--dsw-radius-md);
  outline: none;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.agent-roster-menu-option:focus-visible { background: var(--dsw-alias-interactive-bg-hover); }
@media (hover: hover) { .agent-roster-menu-option:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
.agent-roster-menu-option:disabled { color: var(--dsw-alias-label-dimmed); cursor: default; }
.agent-roster-menu-option-copy { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.agent-roster-menu-option-name { overflow: hidden; color: inherit; font-size: 13px; line-height: 18px; font-weight: 400; text-overflow: ellipsis; white-space: nowrap; }
.agent-roster-menu-check { display: grid; place-items: center; flex: 0 0 14px; color: var(--dsw-alias-label-primary); }
.agent-roster-menu-check svg { width: 14px; height: 14px; }
`

    function injectStyles() {
      if (typeof document === 'undefined') return undefined
      const style = document.createElement('style')
      style.dataset.plugin = ID
      style.textContent = STYLES
      document.head.append(style)
      return () => { style.remove() }
    }

    return {
      inject: ['commandUi', 'locale', 'sessions', 'slots', 'remote'],
      apply(ctx) {
        pluginCtx = ctx
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-agent-roster: dictionaries')
        ctx.effect(() => mountAgentRosterRemote(ctx), 'dsh-agent-roster: roster remote namespace')
        ctx.effect(() => ctx.commandUi.register({
          name: 'add-agent-member',
          label: () => t('command.label'),
          description: () => t('command.description'),
          icon: IconPlusOutlineRegular,
          available: () => true,
          ui: { kind: 'action', run: (session) => { openRosterModal(session.sessionId) } },
        }), 'dsh-agent-roster: + command')
        ctx.effect(() => ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register(
          {
            name: 'conversation.input.overlay',
            id: SEAT_ID,
            order: 40,
            locale: NS,
            inject: (sessionId) => ({ sessionId }),
          },
          RosterModalSeat,
        )), 'dsh-agent-roster: spawn modal seat')
        // The Settings page section (2026-11-23 UX ruling: role
        // configuration lives in Settings next to models/presets, not on
        // the Plugins-page card). One `settings.section` list entry — the
        // ui-settings-models precedent (client/index.ts:143-152): `name`
        // is the SlotMap key, `id` the section key, `order` the nav
        // position, `label` a locale thunk. With no
        // `plugins.bundle.config` card of our own, the Plugins row shows
        // this section's entry (settings shell contract: an entry appears
        // on the bundle row that registers no configuration).
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: 'agent-roster', order: 40, locale: NS, label: () => t('settings.nav') },
          RosterSettingsSection,
        )), 'dsh-agent-roster: settings section')
        // The nav glyph for that entry: same id as the section, so the shell
        // addresses it; without this the row shows the default gear.
        ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register(
          { name: 'settings.section.icon', id: 'agent-roster', locale: NS, label: () => t('settings.nav') },
          RosterSectionIcon,
        )), 'dsh-agent-roster: settings section icon')
        ctx.effect(() => injectStyles(), 'dsh-agent-roster: styles')
      },
    }
  },
})
