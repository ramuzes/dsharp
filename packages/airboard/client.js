/**
 * dsh-airboard — browser half.
 *
 * One self-contained script in the client module system's factory format: it
 * calls window.__ModuleLoader__.load() with the package name and a factory
 * that lazily requires its modules (React and the baseline ui-primitives are
 * module-table identities, so nothing is bundled) and returns a cordis plugin
 * object.
 *
 * The plugin contributes one right-Sidebar page tab — kind `airboard` — that
 * lists the AirBoard projects and their resources (ADR / PRD / SPEC / PLAN /
 * ISSUE / RESEARCH, grouped by kind, dotted by lifecycle state) and renders the selected
 * resource's markdown with the shared MarkdownText primitive. Data arrives
 * same-origin from the Host half's read-only proxy at /airboard, so no token
 * and no CORS are involved here. AirBoard has no push channel, so the tab
 * loads on open/navigation and refreshes through the tab's refresh command.
 * Under the body, the pane lists the resource's attachments (served through
 * the proxy: the bytes need the token) and its Activity feed (contract
 * 2026-12-22.1: system status lines and user comments, oldest first).
 */
window.__ModuleLoader__.load({
  id: 'dsh-airboard',
  factory(require) {
    const React = require('react')
    const {
      MarkdownText, IconRefreshOutlineRegular,
      SettingsForm, SettingsValueField, SettingsSecretField,
      SettingsFormModel, settingsTextField,
    } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement

    /** Registration identity: the package name, the key the body registers under. */
    const ID = 'dsh-airboard'
    /** The right-Sidebar tab kind openTab() names. */
    const KIND = 'airboard'
    /** This plugin's copy namespace. */
    const NS = 'airboard'
    /** The Host half's same-origin proxy prefix. */
    const PROXY = '/airboard'
    /** Resource-address prefix this tab claims (deep links from the chat side). */
    const RESOURCE_PREFIX = 'dsh-resource://airboard/'
    /** One AirBoard resource id as it appears in prose: ADR-7, ISSUE-345, RESEARCH-3, … */
    const ID_PATTERN = /\b(ADR|PRD|SPEC|PLAN|ISSUE|RESEARCH)-(\d{1,6})\b/g

    /**
     * Build the resource address of one document.
     * @param {string} projectKey - the project the document lives in.
     * @param {string} docId - the document's public id (`ADR-7`).
     * @returns {string} the address openResource routes to this tab.
     */
    function airboardAddress(projectKey, docId) {
      return `${RESOURCE_PREFIX}${encodeURIComponent(projectKey)}/${encodeURIComponent(docId)}`
    }

    /**
     * Read the document target a resource address carries.
     * @param {string | undefined} address - a navigation address.
     * @returns {{ projectKey: string | null, docId: string } | null} the target, or null for pages.
     */
    function parseAirboardAddress(address) {
      if (typeof address !== 'string' || !address.startsWith(RESOURCE_PREFIX)) return null
      const segments = address.slice(RESOURCE_PREFIX.length).split('/').filter((part) => part !== '')
      if (segments.length === 2) return { projectKey: decodeURIComponent(segments[0]), docId: decodeURIComponent(segments[1]) }
      if (segments.length === 1) return { projectKey: null, docId: decodeURIComponent(segments[0]) }
      return null
    }

    /**
     * Extract AirBoard document ids from prose, deduped and capped.
     * @param {string} text - any prose.
     * @returns {string[]} ids in first-appearance order (uppercase), at most 8.
     */
    function extractIds(text) {
      const seen = new Set()
      for (const [, kind, number] of text.matchAll(ID_PATTERN)) {
        seen.add(`${kind.toUpperCase()}-${number}`)
        if (seen.size >= 8) break
      }
      return [...seen]
    }

    /**
     * Read the AirBoard ids mentioned in the same chat turn as an element.
     * Every chat node seat carries `data-chat-turn`, so the seats of one turn
     * — the assistant markdown included — are addressable from the button.
     * @param {Element | null | undefined} anchor - the clicked control.
     * @returns {string[]} ids found around it.
     */
    function idsAround(anchor) {
      if (typeof document === 'undefined' || anchor?.closest === undefined) return []
      const turn = anchor.closest('[data-chat-turn]')?.getAttribute('data-chat-turn')
      if (turn === null || turn === undefined) return []
      let text = ''
      for (const seat of document.querySelectorAll(`[data-chat-turn="${CSS.escape(turn)}"]`)) {
        text += `${seat.textContent ?? ''}\n`
      }
      return extractIds(text)
    }
    /** AirBoard's resource kinds, in the service's display order (contract 2026-12-06.3, unchanged in 2026-12-22.1). */
    const KIND_ORDER = ['ADR', 'PRD', 'SPEC', 'PLAN', 'ISSUE', 'RESEARCH']
    /** MIME types the service serves inline (sniffed from the bytes): the only ones shown as thumbnails. */
    const INLINE_SAFE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
    /**
     * An attachment content URL as AirBoard's markdown_snippet writes it:
     * `…/api/projects/{key}/resources/{id}/attachments/{n}/content`, either
     * absolute (any host) or root-relative. The URL must start at a boundary
     * (start of text, whitespace, `(`, quote, `=`), so a foreign site's
     * `https://site/other/api/projects/...` link — where `/api/` is not the
     * path root — is left alone.
     */
    const ATTACHMENT_URL = /(?<=^|[\s("'=])(?:https?:\/\/[^/\s"'<>)]+)?\/api\/projects\/[^/\s"'<>)]+\/resources\/[^/\s"'<>)]+\/attachments\/[^/\s"'<>)]+\/content/g
    /**
     * Route embedded attachment links and images through the Host-side proxy.
     * The service answers attachment bytes only to a bearer token or a session
     * cookie, and the browser has neither on this origin; the proxy adds the
     * token. Rewritten links are absolute so the markdown renderer treats them
     * as remote images (it stays inert for root-relative destinations).
     * @param {string} markdown - resource body as served.
     * @returns {string} the body with attachment URLs pointing at this origin's proxy.
     */
    function proxyAttachmentUrls(markdown) {
      const origin = typeof location === 'undefined' ? '' : location.origin
      return markdown.replace(ATTACHMENT_URL, (url) => `${origin}${PROXY}${url.slice(url.indexOf('/api/'))}`)
    }
    /**
     * One attachment's bytes, through this origin's proxy: the service
     * answers them only to a bearer token or a session cookie, and the browser
     * has neither here (the Host half attaches the token).
     * @param {string} projectKey - the project the document lives in.
     * @param {string} docId - the document's public id.
     * @param {number} attachmentId - the attachment's numeric id.
     * @returns {string} a root-relative proxy URL.
     */
    function proxiedContentUrl(projectKey, docId, attachmentId) {
      return `${PROXY}/api/projects/${encodeURIComponent(projectKey)}/resources/${encodeURIComponent(docId)}/attachments/${attachmentId}/content`
    }
    /**
     * Human file size the way the service prints it: "512 B", "2.0 KB", "1.0 MB".
     * @param {unknown} bytes - the attachment's size_bytes.
     * @returns {string} the formatted size, or '' when unknown.
     */
    function humanSize(bytes) {
      const n = Number(bytes)
      if (!Number.isFinite(n) || n < 0) return ''
      if (n < 1024) return `${n} B`
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
      return `${(n / (1024 * 1024)).toFixed(1)} MB`
    }
    /**
     * Project key → its full resource list, as the board tab last loaded it.
     * The chat action's id scan reads and fills the same cache, so a jump to
     * an already-browsed project costs no extra request.
     */
    const projectListCache = new Map()
    // Note: AirBoard's list endpoint hides cancelled resources unless a status
    // filter asks for them, so the cancelled dot/locale below is normally
    // unreachable — it stays for the day the service (or a status filter UI)
    // lists them.

    const zh = {
      'type.title': 'AirBoard',
      'guide.title': 'AirBoard 看板',
      'guide.description': '浏览 AirBoard 项目的 ADR / PRD / SPEC / PLAN / ISSUE / RESEARCH 文档',
      'project.select': '项目',
      refresh: '刷新',
      loading: '加载中…',
      'select.hint': '在左侧选择一个资源',
      'empty.projects': '没有可见项目：请检查服务地址与访问令牌',
      'empty.resources': '该项目暂无资源',
      'error.unauthorized': '令牌缺失或无效：在 Plugins 页面的 dsh-airboard 行配置访问令牌',
      'error.unreachable': '无法连接 AirBoard 服务',
      'error.generic': '读取失败',
      'status.draft': '草稿',
      'status.active': '生效',
      'status.done': '完成',
      'status.cancelled': '已取消',
      rev: '第 {rev} 版',
      revSelect: '选择修订版本',
      revLatest: '（最新）',
      bindings: '关联提交',
      mrBindings: '关联 MR',
      bindingsEmpty: '暂无关联提交',
      attachments: '附件',
      activity: '活动记录',
      'activity.status': '状态',
      'activity.edited': '已编辑于 {at}',
      collapseGroup: '折叠 {kind}',
      expandGroup: '展开 {kind}（{count} 条）',
      showMore: '显示更多（还有 {count} 条）',
      commitAt: '提交于 {at}',
      'code.copy': '复制',
      'code.copied': '已复制',
      'code.title': '代码块',
      'code.wrap': '换行',
      'code.unwrap': '取消换行',
      'code.footnotes': '脚注',
      'config.summary': 'AirBoard 服务地址与访问令牌',
      'config.baseUrl': '服务地址',
      'config.baseUrlHint': 'AirBoard 服务的来源地址，例如 http://ab.antaresy.cc',
      'config.token': '访问令牌',
      'config.tokenHint': 'AirBoard 的 abt_… 访问令牌；保存后只保存在宿主进程，不会进入浏览器。留空表示不修改已保存的令牌',
      'config.save': '保存',
      'config.saving': '保存中…',
      'config.saveFailed': '保存未被接受，请重试',
      'config.readOnly': '当前连接不支持写入配置',
      'config.unavailable': '配置暂不可用',
      'config.overridden': '已覆盖',
      'config.reset': '重置',
      'config.invalid': '输入无效',
      'config.tokenSet': '已配置',
      'config.tokenUnset': '未配置',
      'action.open': '在 AirBoard 打开',
      'action.searching': '查找中…',
      'action.notFound': '未找到 {id}',
      'action.error': '查找失败',
    }
    const en = {
      'type.title': 'AirBoard',
      'guide.title': 'AirBoard board',
      'guide.description': 'Browse ADR / PRD / SPEC / PLAN / ISSUE / RESEARCH documents of AirBoard projects',
      'project.select': 'Project',
      refresh: 'Refresh',
      loading: 'Loading…',
      'select.hint': 'Select a resource on the left',
      'empty.projects': 'No visible projects: check the service address and access token',
      'empty.resources': 'No resources in this project',
      'error.unauthorized': 'Token missing or invalid: configure the access token on the dsh-airboard row of the Plugins page',
      'error.unreachable': 'Cannot reach the AirBoard service',
      'error.generic': 'Read failed',
      'status.draft': 'Draft',
      'status.active': 'Active',
      'status.done': 'Done',
      'status.cancelled': 'Cancelled',
      rev: 'Revision {rev}',
      revSelect: 'Select revision',
      revLatest: ' (latest)',
      bindings: 'Linked commits',
      mrBindings: 'Linked MRs',
      bindingsEmpty: 'No linked commits',
      attachments: 'Attachments',
      activity: 'Activity',
      'activity.status': 'status',
      'activity.edited': 'edited {at}',
      collapseGroup: 'Collapse {kind}',
      expandGroup: 'Expand {kind} ({count})',
      showMore: 'Show more ({count} more)',
      commitAt: 'committed {at}',
      'code.copy': 'Copy',
      'code.copied': 'Copied',
      'code.title': 'Code block',
      'code.wrap': 'Wrap',
      'code.unwrap': 'Unwrap',
      'code.footnotes': 'Footnotes',
      'config.summary': 'AirBoard service address and access token',
      'config.baseUrl': 'Service address',
      'config.baseUrlHint': 'The AirBoard service origin, e.g. http://ab.antaresy.cc',
      'config.token': 'Access token',
      'config.tokenHint': 'The AirBoard abt_… token; after saving it stays in the Host process and never reaches the browser. Leave blank to keep the saved token',
      'config.save': 'Save',
      'config.saving': 'Saving…',
      'config.saveFailed': 'The save was not accepted, try again',
      'config.readOnly': 'This connection does not support writing configuration',
      'config.unavailable': 'Configuration is unavailable',
      'config.overridden': 'Overridden',
      'config.reset': 'Reset',
      'config.invalid': 'Invalid input',
      'config.tokenSet': 'Configured',
      'config.tokenUnset': 'Not set',
      'action.open': 'Open in AirBoard',
      'action.searching': 'Searching…',
      'action.notFound': '{id} not found',
      'action.error': 'Search failed',
    }

    /**
     * GET one path under the proxy and return the parsed body.
     * @param {string} path - path under /airboard, query included.
     * @param {AbortSignal} signal - cancels with the loading effect.
     * @returns {Promise<unknown>} the JSON body on 2xx.
     * @throws {{status: number, code: string, message: string}} on transport or HTTP failure.
     */
    async function apiFetch(path, signal) {
      let response
      try {
        response = await fetch(`${PROXY}${path}`, { headers: { accept: 'application/json' }, signal })
      } catch (error) {
        throw { status: 0, code: 'NETWORK', message: error?.message ?? String(error) }
      }
      let body = null
      try {
        body = await response.json()
      } catch {
        // Non-JSON body (or none): fall through with the HTTP status alone.
      }
      if (!response.ok) {
        const code = body?.error?.code ?? `HTTP_${response.status}`
        throw { status: response.status, code, message: body?.error?.message ?? response.statusText ?? code }
      }
      return body
    }

    /**
     * Group resources by kind in AirBoard's kind order, most recently updated
     * first within each group (AirBoard's `updated_at` is UTC
     * "YYYY-MM-DD HH:MM:SS", so plain string comparison orders it).
     * @param {ReadonlyArray<Record<string, unknown>>} resources - one project's list.
     * @returns {[string, Record<string, unknown>[]][]} non-empty groups.
     */
    function groupByKind(resources) {
      const groups = new Map(KIND_ORDER.map((kind) => [kind, []]))
      for (const resource of resources) {
        const bucket = groups.get(resource?.kind)
        if (bucket === undefined) continue
        bucket.push(resource)
      }
      for (const list of groups.values()) {
        list.sort((left, right) =>
          String(right.updated_at ?? right.created_at ?? '').localeCompare(String(left.updated_at ?? left.created_at ?? ''))
          || String(left.id).localeCompare(String(right.id)))
      }
      return [...groups.entries()].filter(([, list]) => list.length > 0)
    }

    /** Say why a load failed, in terms the reader can act on. */
    function errorLine(t, error) {
      if (error?.status === 401 || error?.code === 'UNAUTHORIZED') return t('error.unauthorized')
      if (error?.status === 0 || error?.code === 'NETWORK' || error?.code === 'AIRBOARD_UNREACHABLE') return t('error.unreachable')
      return `${t('error.generic')}${error?.message === undefined ? '' : `: ${error.message}`}`
    }

    /** Labels for the shared markdown renderer's copy-dependent chrome. */
    function markdownLabels(t) {
      return {
        code: {
          copyLabel: t('code.copy'),
          copiedLabel: t('code.copied'),
          toolbarLabels: { codeLabel: t('code.title'), wrapLabel: t('code.wrap'), unwrapLabel: t('code.unwrap') },
        },
        footnotes: t('code.footnotes'),
      }
    }

    /**
     * The tab body. Everything it keeps is local state on one keepMounted body;
     * nothing here outlives the tab, so no store is declared.
     * @param {any} props - the seat's composed props: `useTabInfo` and `t`.
     */
    function AirboardBody(props) {
      const { useTabInfo, t } = props
      const tab = useTabInfo?.().tab
      const navRevision = tab?.navigation?.revision ?? 0
      const [tick, setTick] = React.useState(0)
      // The deep-linked document the list was already reloaded for (once).
      const [retriedLink, setRetriedLink] = React.useState(null)
      const [projects, setProjects] = React.useState({ phase: 'loading' })
      const [projectKey, setProjectKey] = React.useState(null)
      const [resources, setResources] = React.useState({ phase: 'idle' })
      const [selectedId, setSelectedId] = React.useState(null)
      // Kind groups fold (collapsed = the Set member) and grow on demand:
      // INITIAL_ROWS render first in an expanded group, SHOW_MORE_ROWS join
      // per press. 137 live resources rendered at once buried every kind
      // under ADR's 70 rows; the fold defaults keep one kind visible.
      const [collapsedKinds, setCollapsedKinds] = React.useState(null)
      const [shownCounts, setShownCounts] = React.useState({})
      const INITIAL_ROWS = 20
      const SHOW_MORE_ROWS = 30
      // the fetched markdown when viewing a non-latest revision (`content`
      // null means "show the list's own content_markdown" = latest).
      const [doc, setDoc] = React.useState({ phase: 'idle' })

      const refresh = React.useCallback(() => { setTick((count) => count + 1) }, [])

      React.useEffect(() => {
        const controller = new AbortController()
        let alive = true
        apiFetch('/api/projects', controller.signal)
          .then((list) => {
            if (!alive) return
            if (!Array.isArray(list) || list.length === 0) {
              setProjects({ phase: 'empty' })
              return
            }
            setProjects({ phase: 'ready', list })
            setProjectKey((current) => (list.some((project) => project.key === current) ? current : list[0].key))
          })
          .catch((error) => { if (alive) setProjects({ phase: 'failed', error }) })
        return () => { alive = false; controller.abort() }
      }, [tick, navRevision])

      React.useEffect(() => {
        if (projectKey === null) return
        const controller = new AbortController()
        let alive = true
        setResources({ phase: 'loading' })
        apiFetch(`/api/projects/${encodeURIComponent(projectKey)}/resources`, controller.signal)
          .then((list) => {
            if (!alive) return
            const items = Array.isArray(list) ? list : []
            projectListCache.set(projectKey, items)
            setResources({ phase: 'ready', list: items })
            const firstDisplayed = groupByKind(items)[0]?.[1]?.[0]?.id ?? null
            setSelectedId((current) => (items.some((item) => item.id === current) ? current : firstDisplayed))
          })
          .catch((error) => { if (alive) setResources({ phase: 'failed', error }) })
        return () => { alive = false; controller.abort() }
      }, [projectKey, tick, navRevision])

      React.useEffect(() => {
        const actions = tab?.actions
        if (actions?.bindCommands === undefined) return undefined
        return actions.bindCommands({ refresh })
      }, [tab, refresh])

      // Detail load for the selected doc: the single-resource read (its
      // attachments), the worklog feed, the revision roster and the commit
      // bindings. All cheap read-only GETs through the proxy; each failure
      // degrades (no section / no dropdown) instead of breaking the doc — a
      // pre-2026-12-22 service has no worklog and simply shows none.
      React.useEffect(() => {
        if (projectKey === null || selectedId === null) { setDoc({ phase: 'idle' }); return }
        const controller = new AbortController()
        let alive = true
        setDoc({ phase: 'loading' })
        const base = `/api/projects/${encodeURIComponent(projectKey)}/resources/${encodeURIComponent(selectedId)}`
        Promise.all([
          apiFetch(base, controller.signal).catch(() => null),
          apiFetch(`${base}/worklog`, controller.signal).catch(() => []),
          apiFetch(`${base}/revisions`, controller.signal).catch(() => []),
          apiFetch(`${base}/bindings`, controller.signal).catch(() => []),
          apiFetch(`${base}/mr-bindings`, controller.signal).catch(() => []),
        ]).then(([detail, worklog, revisions, bindings, mrBindings]) => {
          if (!alive) return
          setDoc({
            phase: 'ready',
            attachments: Array.isArray(detail?.attachments) ? detail.attachments : [],
            worklog: Array.isArray(worklog) ? worklog : [],
            revisions: Array.isArray(revisions) ? revisions : [],
            bindings: Array.isArray(bindings) ? bindings : [],
            mrBindings: Array.isArray(mrBindings) ? mrBindings : [],
            rev: null,
            content: null,
          })
        }).catch(() => { if (alive) setDoc({ phase: 'ready', attachments: [], worklog: [], revisions: [], bindings: [], mrBindings: [], rev: null, content: null }) })
        return () => { alive = false; controller.abort() }
      }, [projectKey, selectedId, tick, navRevision])


      const selected = resources.phase === 'ready' ? resources.list.find((item) => item.id === selectedId) : undefined
      const labels = markdownLabels(t)
      // Fold defaults: collapsed everywhere EXCEPT the kind holding the
      // current selection (the auto-selected first row or a deep link).
      const selectedKind = selected?.kind
      const kindOf = (resource) => resource?.kind
      const isCollapsed = (kind) => {
        if (collapsedKinds !== null) return collapsedKinds.has(kind)
        return kind !== selectedKind
      }
      const toggleKind = (kind) => {
        setCollapsedKinds((current) => {
          const base = current ?? new Set(groupByKind(resources.phase === 'ready' ? resources.list : [])
            .map(([k]) => k).filter((k) => k !== selectedKind))
          const next = new Set(base)
          if (next.has(kind)) next.delete(kind)
          else next.add(kind)
          return next
        })
      }
      const shownOf = (kind) => shownCounts[kind] ?? INITIAL_ROWS

      // Switching to an older revision fetches that revision's markdown; the
      // latest revision renders the list row's own content (no extra hop).
      const latestRev = doc.phase === 'ready' && doc.revisions.length > 0
        ? doc.revisions[doc.revisions.length - 1].rev
        : selected?.rev
      const onChangeRevision = (event) => {
        const rev = Number(event.target.value)
        if (doc.phase !== 'ready' || Number.isNaN(rev) || rev === latestRev) {
          setDoc({ ...doc, rev: null, content: null })
          return
        }
        const controller = new AbortController()
        apiFetch(`/api/projects/${encodeURIComponent(projectKey)}/resources/${encodeURIComponent(selectedId)}/revisions/${String(rev)}`, controller.signal)
          .then((detail) => { setDoc((current) => ({ ...current, rev, content: detail?.content_markdown ?? '' })) })
          .catch(() => { setDoc((current) => ({ ...current, rev, content: null })) })
        setDoc((current) => ({ ...current, rev, content: undefined }))
      }
      const currentRev = doc.phase === 'ready' && doc.rev !== null ? doc.rev : latestRev
      const viewingLatest = doc.phase !== 'ready' || doc.rev === null
      const target = React.useMemo(
        () => parseAirboardAddress(tab?.navigation?.address),
        [tab?.navigation?.address],
      )
      // The loaded list, or null while none is ready. The deep-link effect
      // keys on this list itself (a new one per load), not on the load phase:
      // every reload must get a chance to reveal the addressed document.
      const loadedList = resources.phase === 'ready' ? resources.list : null
      // A deep-linked tab follows its address: switch project when named, and
      // select and reveal the document once its list is loaded.
      React.useEffect(() => {
        if (target?.projectKey == null) return
        setProjectKey((current) => (current === target.projectKey ? current : target.projectKey))
      }, [target])
      React.useEffect(() => {
        if (target === null || loadedList === null) return
        if (loadedList.some((item) => item.id === target.docId)) {
          setSelectedId(target.docId)
          // A deep link names a doc in a kind that may be folded shut: drop
          // that kind from the fold so the reveal below can find its row.
          setCollapsedKinds((current) => {
            if (current === null) return current
            const next = new Set(current)
            const kind = loadedList.find((item) => item.id === target.docId)?.kind
            if (kind !== undefined) next.delete(kind)
            return next
          })
          if (typeof document !== 'undefined') {
            document.querySelector(`[data-airboard-row="${CSS.escape(target.docId)}"]`)
              ?.scrollIntoView({ block: 'center' })
          }
        } else if (retriedLink !== target.docId) {
          // The addressed document is not in the loaded list: it was most
          // likely created after the tab loaded (keepMounted tabs live long).
          // Reload the lists once for this address; a second miss is real.
          setRetriedLink(target.docId)
          refresh()
        }
      }, [target, loadedList, retriedLink])
      const onChangeProject = (event) => {
        setProjectKey(event.target.value)
        setSelectedId(null)
      }

      return h('div', { className: 'airboard-root', 'data-airboard': '' },
        h('div', { className: 'airboard-list' },
          h('div', { className: 'airboard-bar' },
            projects.phase === 'ready'
              ? h('select', {
                className: 'airboard-select',
                'data-airboard-project': projectKey ?? '',
                value: projectKey,
                'aria-label': t('project.select'),
                onChange: onChangeProject,
              }, projects.list.map((project) => h('option', { key: project.key, value: project.key }, `${project.key} — ${project.name}`)))
              : h('span', { className: 'airboard-bar-title' }, t('type.title')),
            h('button', {
              type: 'button',
              className: 'airboard-iconbtn',
              onClick: refresh,
              'aria-label': t('refresh'),
              title: t('refresh'),
            }, h(IconRefreshOutlineRegular, { className: 'airboard-icon' }))),
          h('div', { className: 'airboard-scroll' },
            projects.phase === 'loading' ? h('div', { className: 'airboard-note', 'data-airboard-note': 'loading' }, t('loading')) : null,
            projects.phase === 'empty' ? h('div', { className: 'airboard-note', 'data-airboard-note': 'empty' }, t('empty.projects')) : null,
            projects.phase === 'failed' ? h('div', { className: 'airboard-note airboard-error', 'data-airboard-error': projects.error?.code ?? '' }, errorLine(t, projects.error)) : null,
            projects.phase === 'ready' && resources.phase === 'loading' ? h('div', { className: 'airboard-note', 'data-airboard-note': 'loading' }, t('loading')) : null,
            projects.phase === 'ready' && resources.phase === 'failed' ? h('div', { className: 'airboard-note airboard-error', 'data-airboard-error': resources.error?.code ?? '' }, errorLine(t, resources.error)) : null,
            projects.phase === 'ready' && resources.phase === 'ready' && resources.list.length === 0
              ? h('div', { className: 'airboard-note', 'data-airboard-note': 'empty' }, t('empty.resources'))
              : null,
            resources.phase === 'ready' ? groupByKind(resources.list).map(([kind, list]) => {
              const collapsed = isCollapsed(kind)
              const shown = list.slice(0, shownOf(kind))
              const hidden = list.length - shown.length
              return h('div', { className: `airboard-group${collapsed ? ' airboard-group-collapsed' : ''}`, key: kind, 'data-airboard-kind': kind, 'data-airboard-collapsed': collapsed ? 'true' : 'false' },
                h('button', {
                  type: 'button',
                  className: 'airboard-group-head',
                  'data-airboard-head': kind,
                  'aria-expanded': collapsed ? 'false' : 'true',
                  'aria-label': collapsed ? t('expandGroup', { kind, count: list.length }) : t('collapseGroup', { kind }),
                  onClick: () => { toggleKind(kind) },
                },
                h('span', { className: 'airboard-chevron', 'aria-hidden': 'true' }, collapsed ? '▸' : '▾'),
                h('span', { className: 'airboard-kind' }, kind),
                h('span', { className: 'airboard-count' }, String(list.length))),
                collapsed ? null : shown.map((resource) => h('button', {
                  type: 'button',
                  key: resource.id,
                  className: 'airboard-row',
                  'data-airboard-row': resource.id,
                  'aria-current': resource.id === selectedId ? 'true' : undefined,
                  title: `${resource.id} — ${resource.title ?? ''}`,
                  onClick: () => { setSelectedId(resource.id) },
                },
                h('span', { className: 'airboard-dot', 'data-status': resource.status, 'aria-hidden': 'true' }),
                h('span', { className: 'airboard-id' }, resource.id),
                h('span', { className: 'airboard-title' }, resource.title ?? ''))),
                collapsed || hidden === 0 ? null : h('button', {
                  type: 'button',
                  className: 'airboard-more',
                  'data-airboard-more': kind,
                  onClick: () => { setShownCounts((current) => ({ ...current, [kind]: shownOf(kind) + SHOW_MORE_ROWS })) },
                }, t('showMore', { count: hidden })))
            }) : null)),
        h('div', { className: 'airboard-content', 'data-airboard-content': '' },
          selected === undefined
            ? h('div', { className: 'airboard-note' }, resources.phase === 'ready' ? t('select.hint') : null)
            : h('article', { className: 'airboard-doc' },
              h('header', { className: 'airboard-doc-head' },
                h('span', { className: 'airboard-doc-id', 'data-airboard-doc-id': selected.id }, selected.id),
                h('h1', { className: 'airboard-doc-title' }, selected.title ?? ''),
                h('span', { className: 'airboard-doc-meta', 'data-airboard-doc-meta': selected.status ?? '' },
                  `${t(`status.${selected.status}`)}${selected.updated_at === undefined ? '' : ` · ${selected.updated_at}`}`),
                doc.phase === 'ready' && doc.revisions.length > 1
                  ? h('select', {
                    className: 'airboard-revselect',
                    'data-airboard-rev': String(currentRev ?? ''),
                    value: String(currentRev ?? ''),
                    'aria-label': t('revSelect'),
                    onChange: onChangeRevision,
                  }, [...doc.revisions].reverse().map((entry) => h('option', {
                    key: entry.rev,
                    value: String(entry.rev),
                  }, `r${String(entry.rev)}${entry.rev === latestRev ? t('revLatest') : ''}`)))
                  : null),
              h(MarkdownText, { text: proxyAttachmentUrls(viewingLatest ? (selected.content_markdown ?? '') : (doc.content ?? '')), labels }),
              doc.phase === 'ready' ? buildAttachments(t, projectKey, selected.id, doc.attachments) : null,
               doc.phase === 'ready' ? buildActivity(t, doc.worklog, labels) : null,
              doc.phase === 'ready' ? buildMrFooter(t, doc.mrBindings) : null,
              doc.phase === 'ready' ? buildBindingsFooter(t, doc.bindings) : null)))
    }

    /**
     * The attachments section: every file on the resource, each opening its
     * bytes through the proxy. Images the service serves inline get a
     * thumbnail; everything else (PDF, zip, …) is a plain link — the service
     * forces those to a download, and the viewer never inlines them.
     * Hidden when the resource has no attachments.
     * @param {Function} t - translator.
     * @param {string} projectKey - the project the document lives in.
     * @param {string} docId - the document's public id.
     * @param {ReadonlyArray<Record<string, unknown>>} attachments - the single-resource read's `attachments`.
     */
    function buildAttachments(t, projectKey, docId, attachments) {
      const files = (Array.isArray(attachments) ? attachments : [])
        .filter((file) => file !== null && typeof file === 'object' && Number.isInteger(file.id) && file.id > 0)
      if (files.length === 0) return null
      return h('section', { className: 'airboard-bindings', 'data-airboard-attachments': String(files.length) },
               h('div', { className: 'airboard-bindings-head' }, t('attachments')),
         h('ul', { className: 'airboard-att-list' }, files.map((file) => {
          const href = proxiedContentUrl(projectKey, docId, file.id)
          const name = String(file.filename ?? `attachment-${file.id}`)
          const size = humanSize(file.size_bytes)
          const inline = INLINE_SAFE.has(String(file.mime_type))
          return h('li', { className: 'airboard-att', key: file.id, 'data-airboard-attachment': String(file.id) },
            h('a', { className: 'airboard-att-link', href, target: '_blank', rel: 'noreferrer', title: name },
              inline ? h('img', { className: 'airboard-thumb', src: href, alt: name, loading: 'lazy' }) : null,
              h('span', { className: 'airboard-att-name' }, name)),
            size === '' ? null : h('span', { className: 'airboard-att-size' }, size))
        })))
    }

    /**
     * The Activity section (contract 2026-12-22.1): the resource's worklog,
     * oldest first as served. A `status` row is a system statement shown as
     * one labelled line; a `comment` row is a user's markdown through the
     * shared renderer (its attachment URLs proxied like the body's), marked
     * when edited. Rows of an unknown kind print their body as plain text.
     * Hidden when the feed is empty or unavailable.
     * @param {Function} t - translator.
     * @param {ReadonlyArray<Record<string, unknown>>} worklog - feed rows as served.
     * @param {{code: object, footnotes: string}} labels - markdown renderer chrome.
     */
    function buildActivity(t, worklog, labels) {
      const rows = (Array.isArray(worklog) ? worklog : [])
        .filter((row) => row !== null && typeof row === 'object' && row.id !== undefined && row.id !== null)
      if (rows.length === 0) return null
      return h('section', { className: 'airboard-bindings', 'data-airboard-activity': String(rows.length) },
        h('div', { className: 'airboard-bindings-head' }, t('activity')),
        rows.map((row) => {
          const isStatus = row.kind === 'status'
          const isComment = row.kind === 'comment'
          const who = String(row.created_by_display_name || row.created_by_username || `user ${String(row.created_by ?? '?')}`)
          const at = String(row.created_at ?? '').replace('T', ' ').slice(0, 16)
          const body = String(row.body ?? '')
          return h('div', {
            className: `airboard-entry${isStatus ? ' airboard-entry-status' : ''}`,
            key: String(row.id),
            'data-airboard-entry': String(row.id),
            'data-kind': String(row.kind ?? ''),
            'data-at': String(row.created_at ?? ''),
            'data-edited': row.edited_at === undefined || row.edited_at === null || row.edited_at === '' ? null : String(row.edited_at),
          },
            h('div', { className: 'airboard-entry-head' },
              h('span', { className: 'airboard-entry-author' }, who),
              at === '' ? null : h('span', { className: 'airboard-entry-at' }, at),
              isStatus ? h('span', { className: 'airboard-entry-kind' }, t('activity.status')) : null,
              row.edited_at ? h('span', { className: 'airboard-entry-edited' },
                t('activity.edited', { at: String(row.edited_at).replace('T', ' ').slice(0, 16) })) : null),
            isComment
              ? h(MarkdownText, { text: proxyAttachmentUrls(body), labels })
              : h('div', { className: 'airboard-entry-body' }, body))
        }))
    }

    /**
     * Short hash for a bound commit: AirBoard stores both full (40-char) and
     * short shas; display at most 8 leading chars.
     */
    function shortSha(sha) {
      const text = String(sha ?? '')
      return text.length > 8 ? text.slice(0, 8) : text
    }

    /**
     * Defensive projection of one MR binding. The service contract
     * (2026-09-27.1, unchanged in 2026-12-06.3) names the mr-bindings endpoint but not its row shape —
     * pick the first http(s) value under a *url-ish key* for the link and
     * prefer an explicit iid/title for the label. Re-pin against a real
     * payload once one exists.
     * @param {Record<string, unknown>} row
     * @returns {{ ref: string, url: string | null } | null}
     */
    function mrEntryOf(row) {
      if (row === null || typeof row !== 'object') return null
      let url = null
      for (const [key, value] of Object.entries(row)) {
        if (/url$/i.test(key) && typeof value === 'string' && /^https?:\/\//.test(value)) { url = value; break }
      }
      const ref = row.mr_iid ?? row.iid ?? row.mr_title ?? row.title ?? row.id
      if (ref === undefined && url === null) return null
      return { ref: ref === undefined ? '' : `!${String(ref)}`, url }
    }

    /**
     * The linked-commits footer (a plain builder invoked at render, so the
     * vdom is concrete): one line per DISTINCT bound commit (webhook dedupe
     * leaves near-duplicates for the same sha), each a plain link to the
     * commit page when the binding carries an http(s) commit_url.
     * @param {Function} t - translator.
     * @param {ReadonlyArray<Record<string, unknown>>} bindings - raw binding rows.
     */
    function buildBindingsFooter(t, bindings) {
      const seen = new Set()
      const rows = []
      for (const binding of Array.isArray(bindings) ? bindings : []) {
        const key = String(binding?.sha ?? '')
        if (key === '' || seen.has(key)) continue
        seen.add(key)
        rows.push(binding)
      }
      return h('footer', { className: 'airboard-bindings', 'data-airboard-bindings': String(rows.length) },
        h('div', { className: 'airboard-bindings-head' }, t('bindings')),
        rows.length === 0
          ? h('div', { className: 'airboard-binding-empty' }, t('bindingsEmpty'))
          : h('ul', { className: 'airboard-binding-list' }, rows.map((binding, index) => {
            const url = typeof binding.commit_url === 'string' && /^https?:\/\//.test(binding.commit_url) ? binding.commit_url : null
            const pushed = binding.pushed_at === null || binding.pushed_at === undefined ? '' : ` · ${t('commitAt', { at: String(binding.pushed_at).replace('T', ' ').slice(0, 16) })}`
            const label = `${shortSha(binding.sha)}${pushed}`
            return h('li', { className: 'airboard-binding', key: `${binding.sha}:${String(index)}` },
              url === null
                ? h('span', { className: 'airboard-binding-sha' }, label)
                : h('a', { className: 'airboard-binding-link', href: url, target: '_blank', rel: 'noreferrer' }, label))
          })))
    }

    /**
     * The linked-MRs footer: same shape as the commits footer, defensive row
     * projection (see mrEntryOf). Distinct by ref+url.
     * @param {Function} t - translator.
     * @param {ReadonlyArray<Record<string, unknown>>} rows - raw mr-binding rows.
     */
    function buildMrFooter(t, rows) {
      const seen = new Set()
      const entries = []
      for (const row of Array.isArray(rows) ? rows : []) {
        const entry = mrEntryOf(row)
        if (entry === null) continue
        const key = `${entry.ref}|${entry.url ?? ''}`
        if (seen.has(key)) continue
        seen.add(key)
        entries.push(entry)
      }
      if (entries.length === 0 && (rows === undefined || rows.length === 0)) return null
      return h('footer', { className: 'airboard-bindings', 'data-airboard-mr-bindings': String(entries.length) },
        h('div', { className: 'airboard-bindings-head' }, t('mrBindings')),
        entries.length === 0
          ? h('div', { className: 'airboard-binding-empty' }, t('bindingsEmpty'))
          : h('ul', { className: 'airboard-binding-list' }, entries.map((entry, index) =>
            h('li', { className: 'airboard-binding', key: `${entry.ref}:${String(index)}` },
              entry.url === null
                ? h('span', { className: 'airboard-binding-sha' }, entry.ref)
                : h('a', { className: 'airboard-binding-link', href: entry.url, target: '_blank', rel: 'noreferrer' }, entry.ref)))))
    }

    /** Scoped sheet, appended once per activation and removed with the plugin. */
    const STYLES = `
[data-airboard] { display: flex; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); }
.airboard-list { width: 264px; flex: none; display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--dsw-alias-border-l2); }
.airboard-bar { display: flex; align-items: center; gap: 8px; padding: 8px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
.airboard-bar-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.airboard-select { flex: 1; min-width: 0; box-sizing: border-box; font: inherit; font-size: 12px; color: inherit; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); padding: 4px 6px; }
.airboard-iconbtn { display: inline-flex; flex: none; align-items: center; justify-content: center; padding: 4px; border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.airboard-iconbtn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.airboard-icon { width: 16px; height: 16px; }
.airboard-revselect { flex: none; font: inherit; font-size: 11px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); padding: 2px 4px; }
.airboard-bindings { margin: 16px 0 8px; padding-top: 8px; border-top: 1px dashed var(--dsw-alias-border-l2); }
.airboard-bindings-head { font-size: 11px; font-weight: 600; letter-spacing: 0.05em; color: var(--dsw-alias-label-secondary); margin-bottom: 4px; }
.airboard-binding-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; }
.airboard-binding { font-size: 12px; }
.airboard-binding-link { color: var(--dsw-alias-label-link, inherit); text-decoration: none; font-family: var(--dsw-alias-font-mono, monospace); }
.airboard-binding-link:hover { text-decoration: underline; }
.airboard-binding-sha { font-family: var(--dsw-alias-font-mono, monospace); color: var(--dsw-alias-label-secondary); }
.airboard-binding-empty { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.airboard-att-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
.airboard-att { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.airboard-att-link { display: flex; align-items: center; gap: 8px; min-width: 0; color: var(--dsw-alias-label-link, inherit); text-decoration: none; }
.airboard-att-link:hover { text-decoration: underline; }
.airboard-att-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.airboard-att-size { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.airboard-thumb { height: 4rem; width: auto; max-width: 10rem; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); object-fit: cover; }
.airboard-entry { padding: 6px 0; font-size: 12px; border-top: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2)); }
.airboard-entry:first-of-type { border-top: none; }
.airboard-entry-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; margin-bottom: 2px; }
.airboard-entry-author { font-weight: 600; }
.airboard-entry-at { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.airboard-entry-kind { font-size: 11px; font-style: italic; color: var(--dsw-alias-label-secondary); }
.airboard-entry-edited { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.airboard-entry-status .airboard-entry-body { color: var(--dsw-alias-label-secondary); }
.airboard-scroll { flex: 1; min-height: 0; overflow: auto; padding: 6px 4px 16px; }
.airboard-group { margin: 0 0 6px; }
.airboard-group-head { display: flex; align-items: baseline; justify-content: flex-start; gap: 8px; width: 100%; padding: 8px 8px 2px; border: none; background: transparent; color: inherit; font: inherit; cursor: pointer; text-align: left; }
.airboard-group-head:hover .airboard-kind { color: var(--dsw-alias-label-primary); }
.airboard-chevron { flex: none; font-size: 14px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.airboard-more { display: block; width: 100%; padding: 4px 8px; border: none; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; cursor: pointer; text-align: center; }
.airboard-more:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.airboard-kind { font-size: 11px; font-weight: 600; letter-spacing: 0.05em; color: var(--dsw-alias-label-secondary); }
.airboard-count { font-size: 11px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-tertiary); }
.airboard-row { display: flex; width: 100%; align-items: center; gap: 6px; padding: 5px 8px; border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: inherit; font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.airboard-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.airboard-row[aria-current='true'] { background: var(--dsw-alias-interactive-bg-active); }
.airboard-dot { width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--dsw-alias-label-tertiary); }
.airboard-dot[data-status='draft'] { background: var(--dsw-alias-state-warn-primary); }
.airboard-dot[data-status='active'] { background: var(--dsw-alias-brand-primary); }
.airboard-dot[data-status='done'] { background: var(--dsw-alias-state-success-primary); }
.airboard-dot[data-status='cancelled'] { background: var(--dsw-alias-label-tertiary); }
.airboard-id { flex: none; font-size: 11px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
.airboard-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.airboard-content { flex: 1; min-width: 0; overflow: auto; }
.airboard-note { padding: 16px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.airboard-error { color: var(--dsw-alias-state-warn-primary); }
.airboard-doc { max-width: 860px; margin: 0 auto; padding: 20px 24px 48px; }
.airboard-doc-head { display: flex; flex: 1; flex-wrap: wrap; align-items: baseline; gap: 10px; margin: 0 0 12px; padding: 0 0 10px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
.airboard-doc-id { flex: none; font-size: 12px; font-weight: 600; letter-spacing: 0.03em; color: var(--dsw-alias-label-secondary); }
.airboard-doc-title { flex: 1; min-width: 200px; margin: 0; font-size: 18px; font-weight: 600; }
.airboard-doc-meta { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.airboard-action { display: inline-flex; position: relative; }
.airboard-actionbtn { display: inline-flex; align-items: center; justify-content: center; padding: 4px; border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: inherit; cursor: pointer; }
.airboard-actionbtn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.airboard-actionbtn:disabled { opacity: 0.5; cursor: default; }
.airboard-menu-layer { position: static; }
.airboard-menu-backdrop { position: fixed; inset: 0; z-index: 299; border: none; padding: 0; background: transparent; cursor: default; }
.airboard-menu { position: fixed; z-index: 300; min-width: 200px; max-height: 260px; overflow: auto; display: flex; flex-direction: column; padding: 4px; background: var(--dsw-alias-bg-layer-3); border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); }
.airboard-menu-note { padding: 6px 8px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.airboard-menu-item { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 16px; padding: 6px 8px; border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: inherit; font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.airboard-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.airboard-menu-id { font-variant-numeric: tabular-nums; }
.airboard-menu-project { font-size: 11px; color: var(--dsw-alias-label-secondary); }
`

    function injectStyles() {
      if (typeof document === 'undefined') return undefined
      const style = document.createElement('style')
      style.dataset.plugin = ID
      style.textContent = STYLES
      document.head.append(style)
      return () => { style.remove() }
    }

    /**
     * The bundle's own config card on the Plugins page (the Web-Search-style
     * placement: click the bundle card and the form is right there, between
     * the description and the rows). Follows the shipped companion packages:
     * a SettingsFormModel stages edits over the shared ConfigForm, the token
     * is a write-through secret control whose literal never rides a response,
     * and the face injects the model's store as a selector hook plus its
     * staged-form actions.
     */

    /** Labels the shared SettingsForm chrome asks for. */
    function formLabels(t) {
      return {
        unavailable: t('config.unavailable'),
        readOnly: t('config.readOnly'),
        saveFailed: t('config.saveFailed'),
        save: t('config.save'),
        saving: t('config.saving'),
      }
    }

    /**
     * The config card: shared form chrome, the baseUrl value field, and the
     * credentials-backed token control. The token is staged with the rest of
     * the form (`edit('token', …)`) and written only on save, through the
     * SettingsFormModel secret spec under the reference named by `tokenEnv`
     * — the web-search-card pattern. Presence from CredentialInfo.configured;
     * the literal never rides a form response or a patch layer.
     * @param {any} props - `view`, `t`, the face's `useConfig` hook, and the staged-form actions.
     */
    function AirboardConfigCard(props) {
      const { view, t, useConfig, edit, resetField, save, discard } = props
      const state = useConfig(snapshot => snapshot)
      if (view === 'summary') return t('config.summary')
      return h(SettingsForm, { labels: formLabels(t), state, onSave: save, onDiscard: discard },
        h(SettingsValueField, {
          id: 'airboard-config-base-url',
          label: t('config.baseUrl'),
          hint: t('config.baseUrlHint'),
          overriddenLabel: t('config.overridden'),
          resetLabel: t('config.reset'),
          invalidLabel: t('config.invalid'),
          disabled: !state.writable,
          ...state.baseUrl,
          onEdit: (text) => { edit('baseUrl', text) },
          onReset: () => { resetField('baseUrl') },
        }),
        h(SettingsSecretField, {
          id: 'airboard-config-token',
          label: t('config.token'),
          hint: t('config.tokenHint'),
          disabled: !state.writable,
          text: state.token.text,
          configured: state.tokenConfigured,
          stateLabel: state.tokenConfigured ? t('config.tokenSet') : t('config.tokenUnset'),
          onEdit: (text) => { edit('token', text) },
        }))
    }

    /**
     * Build the staged model plus the credentials-backed token presence
     * store. The token reference comes from the row's `tokenEnv` config
     * (default AIRBOARD_TOKEN); the token is the model's write-only control
     * (third constructor arg): staged with the form, written on save through
     * `remote.credentials.set`, and a blank draft writes nothing. Presence
     * refreshes through `remote.credentials.describe`.
     * @param {any} ctx - client context carrying configForms + remote.credentials.
     * @returns {{face: () => object, dispose: () => void}} the registration inputs.
     */
    function buildConfigCard(ctx) {
      const configForm = ctx.configForms.get('airboard')

      /** The credential reference the Host resolves; `tokenEnv` names it. */
      const refOf = () => {
        const value = configForm.getSnapshot().value?.tokenEnv
        return typeof value === 'string' && value !== '' ? value : 'AIRBOARD_TOKEN'
      }

      // Token presence, refreshed on subscribe and after each write, fanned
      // out to the card's listeners. The config snapshot is MEMOIZED:
      // getSnapshot must return the same object between notifications or
      // React's useSyncExternalStore loops (Minified React error #185).
      // Every notification invalidates the cache; the next read recomputes.
      let tokenConfigured = false
      let snapshotCache = null
      const listeners = new Set()
      const notify = () => {
        snapshotCache = null
        for (const listener of listeners) listener()
      }
      const refresh = async () => {
        let next = false
        try {
          const response = await ctx.remote.credentials.describe([refOf()])
          next = response.ok ? (response.value?.[refOf()]?.configured ?? false) : false
        } catch {
          next = false
        }
        if (next === tokenConfigured && snapshotCache !== null) return
        tokenConfigured = next
        notify()
      }
      /** The token spec's save-time write: store, then re-read presence. */
      const writeToken = async (text) => {
        await ctx.remote.credentials.set(refOf(), text)
        await refresh()
        return tokenConfigured
      }

      const model = new SettingsFormModel(
        configForm,
        [settingsTextField('baseUrl')],
        [{ field: 'token', write: writeToken }],
      )
      const formStore = model.bind(() => ({}))
      const computeSnapshot = () => ({
        ...model.shell(),
        baseUrl: model.field('baseUrl'),
        token: model.field('token'),
        tokenConfigured,
      })

      const face = () => ({
        hooks: {
          config: {
            getSnapshot: () => {
              if (snapshotCache === null) snapshotCache = computeSnapshot()
              return snapshotCache
            },
            subscribe: (listener) => {
              listeners.add(listener)
              const wake = () => {
                snapshotCache = null
                listener()
              }
              const offForm = formStore.subscribe(wake)
              void refresh()
              return () => { listeners.delete(listener); offForm() }
            },
          },
        },
        ...model.actions(),
      })
      return { face, dispose: () => { model.dispose(); listeners.clear(); snapshotCache = null } }
    }

    /**
     * The per-assistant-message action in the chat action row: open the
     * AirBoard documents this message mentions. One id resolves through the
     * proxy's search endpoint and jumps straight in; several (or a hit in
     * several projects) open a small picker; none just opens the tab page.
     * @param {any} props - `t` plus the face's `resolve`, `openTab`, `openResource`.
     */
    function AirboardMessageAction(props) {
      const { t, resolve, openTab, openResource } = props
      const [menu, setMenu] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      React.useEffect(() => {
        if (menu === null) return undefined
        const onKey = (event) => { if (event.key === 'Escape') setMenu(null) }
        document.addEventListener('keydown', onKey)
        return () => { document.removeEventListener('keydown', onKey) }
      }, [menu === null])
      const showMenu = (anchor, items, note) => {
        const rect = anchor.getBoundingClientRect()
        const viewportHeight = typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 800
        const viewportWidth = typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : 1200
        // Prefer opening below the control; flip above it when the composer
        // (or the viewport edge) leaves no room, and keep the menu on-screen.
        const MENU_MIN_WIDTH = 200
        const MENU_EST_HEIGHT = 220
        const openUp = rect.bottom + 6 + MENU_EST_HEIGHT > viewportHeight && rect.top > MENU_EST_HEIGHT + 6
        setMenu({
          x: Math.max(8, Math.min(rect.left, viewportWidth - MENU_MIN_WIDTH - 8)),
          top: openUp ? undefined : rect.bottom + 6,
          bottom: openUp ? viewportHeight - rect.top + 6 : undefined,
          items,
          note,
        })
      }
      const candidatesFor = async (docId) => {
        const hits = await resolve(docId)
        return hits.filter((hit) => hit.id === docId)
      }
      const onClick = async (event) => {
        const anchor = event.currentTarget
        const ids = idsAround(anchor)
        if (ids.length === 0) {
          openTab()
          return
        }
        if (ids.length === 1) {
          setBusy(true)
          try {
            const hits = await candidatesFor(ids[0])
            if (hits.length === 1) {
              openResource(hits[0].project_key, hits[0].id)
              return
            }
            showMenu(anchor, hits.map((hit) => ({ id: hit.id, project: hit.project_key })),
              hits.length === 0 ? t('action.notFound', { id: ids[0] }) : null)
          } catch {
            showMenu(anchor, [], t('action.error'))
          } finally {
            setBusy(false)
          }
          return
        }
        showMenu(anchor, ids.map((id) => ({ id })), null)
      }
      const pick = async (item) => {
        if (item.project !== undefined) {
          openResource(item.project, item.id)
          setMenu(null)
          return
        }
        setBusy(true)
        try {
          const hits = await candidatesFor(item.id)
          if (hits.length === 1) {
            openResource(hits[0].project_key, hits[0].id)
            setMenu(null)
          } else {
            setMenu({
              ...menu,
              items: hits.map((hit) => ({ id: hit.id, project: hit.project_key })),
              note: hits.length === 0 ? t('action.notFound', { id: item.id }) : null,
            })
          }
        } catch {
          setMenu({ ...menu, note: t('action.error') })
        } finally {
          setBusy(false)
        }
      }
      return h('span', { className: 'airboard-action', 'data-airboard-action': '' },
        h('button', {
          type: 'button',
          className: 'airboard-actionbtn',
          disabled: busy,
          'aria-label': t('action.open'),
          title: t('action.open'),
          onClick,
        }, h('svg', {
          viewBox: '0 0 64 64', width: 14, height: 14, 'aria-hidden': true, className: 'airboard-actionicon',
        },
        h('rect', { x: 8, y: 14, width: 40, height: 36, rx: 6, fill: 'none', stroke: 'currentColor', strokeWidth: 6 }),
        h('rect', { x: 36, y: 32, width: 20, height: 24, rx: 4, fill: 'currentColor' }))),
        menu === null ? null : h('span', { className: 'airboard-menu-layer', 'data-airboard-menu': '' },
          h('button', {
            type: 'button', className: 'airboard-menu-backdrop', 'aria-hidden': 'true', tabIndex: -1,
            onClick: () => { setMenu(null) },
          }),
          h('span', {
            className: 'airboard-menu',
            role: 'menu',
            style: {
              left: `${menu.x}px`,
              ...(menu.top === undefined ? {} : { top: `${menu.top}px` }),
              ...(menu.bottom === undefined ? {} : { bottom: `${menu.bottom}px` }),
            },
          },
            busy ? h('span', { className: 'airboard-menu-note' }, t('action.searching')) : null,
            menu.note === null || menu.note === undefined ? null : h('span', { className: 'airboard-menu-note' }, menu.note),
            menu.items.map((item) => h('button', {
              type: 'button', role: 'menuitem', key: `${item.project ?? ''}/${item.id}`,
              className: 'airboard-menu-item', onClick: () => { void pick(item) },
            },
            h('span', { className: 'airboard-menu-id' }, item.id),
            item.project === undefined ? null : h('span', { className: 'airboard-menu-project' }, item.project))))))
      }

    /**
     * The message action's inject face: search resolution and the two opens.
     *
     * Resolution is two-stage. The service's full-text search indexes only
     * titles and bodies — NOT document ids — so an id query hits only when the
     * prose happens to name the document. The authoritative fallback scans the
     * per-project resource lists, where every id lives. A list the board tab
     * cached earlier is reused only for a hit: a document the agent created a
     * moment ago is absent from it, and trusting that miss is how "not found"
     * came up right after creating a resource.
     * @param {any} ctx - client context carrying sidebarRight.
     */
    function messageActionFace(ctx) {
      /** Every project carrying `docId`; a cached miss triggers a fresh read. */
      const scanProjectsFor = async (docId) => {
        const found = []
        let projects = []
        try {
          const listing = await apiFetch('/api/projects')
          projects = Array.isArray(listing) ? listing : []
        } catch {
          return found
        }
        for (const project of projects) {
          // A cached hit is final (ids are never reused); a cached miss —
          // including "nothing cached" — is not: read the service again.
          let items = projectListCache.get(project.key) ?? []
          if (!items.some((item) => item.id === docId)) {
            try {
              const list = await apiFetch(`/api/projects/${encodeURIComponent(project.key)}/resources`)
              items = Array.isArray(list) ? list : []
              projectListCache.set(project.key, items)
            } catch {
              items = projectListCache.get(project.key) ?? []
            }
          }
          for (const item of items) {
            if (item.id === docId) found.push({ id: item.id, project_key: project.key })
          }
        }
        return found
      }
      return () => ({
        resolve: async (docId) => {
          try {
            const hits = await apiFetch(`/api/search?q=${encodeURIComponent(docId)}`)
            const exact = (Array.isArray(hits) ? hits : []).filter((hit) => hit.id === docId)
            if (exact.length > 0) return exact
          } catch {
            // The search endpoint failing must not block the scan below.
          }
          return scanProjectsFor(docId)
        },
        openTab: () => { ctx.sidebarRight.openTab(KIND) },
        openResource: (projectKey, docId) => { ctx.sidebarRight.openResource(airboardAddress(projectKey, docId)) },
      })
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'configForms', 'sidebarRight', 'remote', 'remote:credentials'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        const card = buildConfigCard(ctx)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-airboard: dictionaries')
        ctx.effect(() => () => { card.dispose() }, 'dsh-airboard: config model')
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: ID,
          kind: KIND,
          priority: 'extension',
          keepMounted: true,
          patterns: [`${RESOURCE_PREFIX}**`],
          title: (address) => parseAirboardAddress(address)?.docId ?? t('type.title'),
          guide: [{
            id: 'airboard',
            order: 40,
            title: () => t('guide.title'),
            description: () => t('guide.description'),
          }],
        }), 'dsh-airboard: airboard tab type')
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: ID, locale: NS },
          AirboardBody,
        )), 'dsh-airboard: airboard tab body')
        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register(
          { name: 'plugins.bundle.config', key: ID, locale: NS, inject: card.face },
          AirboardConfigCard,
        )), 'dsh-airboard: bundle config card')
        ctx.effect(() => ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register(
          { name: 'conversation.chat.assistant-actions', id: 'airboard-open', order: 30, locale: NS, inject: messageActionFace(ctx) },
          AirboardMessageAction,
        )), 'dsh-airboard: assistant message action')
        ctx.effect(() => injectStyles(), 'dsh-airboard: styles')
      },
    }
  },
})
