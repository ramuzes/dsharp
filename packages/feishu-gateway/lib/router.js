// lib/router.js
/**
 * The chat → workspace + active-session binding store (the SPEC's Binding).
 * Switching is pointer movement: the demoted session goes to the head of a
 * capped history so /session resume can offer it back.
 */

const HISTORY_LIMIT = 10

export class BindingRouter {
  /**
   * @param {{ persist?: { load(): Promise<any>, save(state: any): Promise<void> }, pathOf?: (workspaceId: string) => string | undefined }} [options]
   *   pathOf derives a workspace's main directory for a binding that carries none.
   */
  constructor({ persist, pathOf } = {}) {
    this.persist = persist ?? {
      load: async () => undefined,
      save: async () => {},
    }
    this.pathOf = pathOf
    /** @type {Map<string, any>} */
    this.bindings = new Map()
  }

  async load() {
    const state = await this.persist.load()
    if (Array.isArray(state)) {
      for (const b of state) if (b?.chatId) this.bindings.set(b.chatId, { ...b })
    }
    // Heal records stored without a path (bound on DSH 0.4.x by 0.2.4 or
    // earlier, lib/workspace-path.js): the schema admitted them at open; give
    // each its workspace's main directory and write the healed set once.
    let healed = false
    for (const b of this.bindings.values()) {
      if (b.workspacePath === undefined && this.fillPath(b)) healed = true
    }
    if (healed) await this.save()
  }

  async save() {
    await this.persist.save([...this.bindings.values()])
  }

  /** The binding for one chat, or undefined. */
  async get(chatId) { return this.bindings.get(chatId) }

  /**
   * Give one binding its workspace's main directory when it has none.
   * @returns {boolean} whether the binding changed.
   */
  fillPath(binding) {
    const path = this.pathOf?.(binding.workspaceId)
    if (path === undefined) return false
    binding.workspacePath = path
    return true
  }

  /** Create or replace the workspace binding of one chat. */
  async bind(chatId, { workspaceId, workspaceTitle, workspacePath }) {
    const existing = this.bindings.get(chatId)
    // Omit absent optional keys instead of writing undefined: the JSON store
    // drops undefined anyway, and an explicit undefined would resurface as a
    // missing required key if the schema ever regressed.
    const binding = {
      chatId,
      workspaceId,
      workspaceTitle,
      sessionHistory: existing?.sessionHistory ?? [],
      updatedAt: Date.now(),
    }
    // The caller's path wins; otherwise the workspace's main directory
    // (lib/workspace-path.js) — never `undefined`, which the store drops.
    if (workspacePath !== undefined) binding.workspacePath = workspacePath
    else this.fillPath(binding)
    this.bindings.set(chatId, binding)
    await this.save()
  }

  /** Point the chat's Active Session at sessionId; demote the old one into history. */
  async setActive(chatId, sessionId, sessionTitle) {
    const binding = this.bindings.get(chatId)
    if (binding === undefined) throw new Error(`no binding for chat ${chatId}`)
    const history = binding.sessionHistory.filter(e => e.sessionId !== sessionId)
    if (binding.activeSessionId !== undefined && binding.activeSessionId !== sessionId) {
      history.unshift({ sessionId: binding.activeSessionId, title: binding.activeSessionTitle ?? binding.activeSessionId })
    }
    binding.activeSessionId = sessionId
    binding.activeSessionTitle = sessionTitle
    binding.sessionHistory = history.slice(0, HISTORY_LIMIT)
    binding.updatedAt = Date.now()
    await this.save()
  }

  /** Session history for /session resume, most recent first. */
  async history(chatId) { return this.bindings.get(chatId)?.sessionHistory ?? [] }

  /**
   * Release the chat's Active Session pointer without touching the workspace
   * binding or history: IM messages stop driving the session (the user works
   * in the web/desktop client instead), and /session resume can re-attach.
   * The released session keeps its place in history for exactly that.
   */
  async clearActive(chatId) {
    const binding = this.bindings.get(chatId)
    if (binding === undefined) throw new Error(`no binding for chat ${chatId}`)
    if (binding.activeSessionId !== undefined) {
      const history = binding.sessionHistory.filter(e => e.sessionId !== binding.activeSessionId)
      history.unshift({ sessionId: binding.activeSessionId, title: binding.activeSessionTitle ?? binding.activeSessionId })
      binding.sessionHistory = history.slice(0, HISTORY_LIMIT)
    }
    binding.activeSessionId = undefined
    binding.activeSessionTitle = undefined
    binding.updatedAt = Date.now()
    await this.save()
  }

  /**
   * The chat whose Active Session is sessionId, or undefined. The answerer's
   * load-bearing feishu routing path: the host exposes no per-session source
   * field, so our own durable bindings decide which questions round-trip.
   */
  chatForSession(sessionId) {
    for (const binding of this.bindings.values()) {
      if (binding.activeSessionId === sessionId) return binding.chatId
    }
    return undefined
  }
}
