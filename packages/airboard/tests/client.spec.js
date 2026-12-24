/**
 * Browser-half contract tests.
 *
 * client.js is one self-contained script in the client module system's factory
 * format, so the suite boots it against a stub __ModuleLoader__, feeds the
 * factory a stub require (fake React + primitives), and exercises the returned
 * cordis plugin: its registration surface, and the tab body's data flow through
 * a tiny hook harness with a stubbed same-origin fetch.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

/** Capture the load() registration the script performs on import. */
const loaded = []
globalThis.window = { __ModuleLoader__: { load: (entry) => loaded.push(entry) } }
await import('../client.js')

/** Marker component standing in for the shared markdown renderer. */
function MarkdownText(props) { return null }

/** Marker for the refresh icon primitive. */
function IconRefreshOutlineRegular(props) { return null }

/** Marker components standing in for the shared staged-form chrome. */
function SettingsForm(props) { return { type: 'settings-form', props } }
function SettingsValueField(props) { return { type: 'settings-value-field', props } }
function SettingsSecretField(props) { return { type: 'settings-secret-field', props } }

/**
 * A fake SettingsFormModel over a stub scope: stage per field, project the
 * shell, and forward secret writes to the scope's set() — enough contract for
 * the card tests.
 */
class FakeFormModel {
  static instances = []
  constructor(scope, specs, secrets = []) {
    this.scope = scope
    this.specs = new Map(specs.map((spec) => [spec.field, spec]))
    this.secretSpecs = new Map(secrets.map((spec) => [spec.field, spec]))
    this.staged = new Map()
    this.disposed = false
  }
  bind(project) {
    this.project = project
    const listeners = new Set()
    this.emit = () => { for (const listener of listeners) listener() }
    FakeFormModel.instances.push(this)
    return { getSnapshot: () => project(), subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } }
  }
  shell() {
    const snapshot = this.scope.getSnapshot()
    return {
      available: snapshot.status === 'ready',
      writable: snapshot.writable,
      dirty: this.staged.size > 0,
      invalid: false,
      saving: false,
      failed: false,
    }
  }
  field(name) {
    if (this.secretSpecs.has(name)) {
      const staged = this.staged.get(name)
      return { text: staged === undefined ? '' : staged, overridden: false, invalid: false }
    }
    const snapshot = this.scope.getSnapshot()
    const accepted = this.specs.get(name) !== undefined
      ? (this.specs.get(name).format(snapshot.value?.[name])) : ''
    const staged = this.staged.get(name)
    return {
      text: staged === undefined ? accepted : staged,
      overridden: snapshot.user !== null && typeof snapshot.user === 'object' && snapshot.user[name] !== undefined,
      invalid: false,
    }
  }
  actions() {
    return {
      edit: (field, text) => { this.staged.set(field, text) },
      resetField: (field) => { this.staged.delete(field) },
      save: async () => {
        for (const [name, spec] of this.secretSpecs) {
          const text = this.staged.get(name)
          if (text !== undefined && text !== '') await spec.write(text)
        }
        this.staged.clear()
      },
      discard: () => { this.staged.clear() },
    }
  }
  dispose() { this.disposed = true }
}

/** The primitives module the factory's require hands out. */
function primitives() {
  return {
    MarkdownText, IconRefreshOutlineRegular,
    SettingsForm, SettingsValueField, SettingsSecretField,
    SettingsFormModel: FakeFormModel, settingsTextField: (field) => ({ field, format: (value) => (typeof value === 'string' ? value : '') }),
  }
}

/**
 * Fake React: vdom-building createElement plus the hook subset the body uses.
 * Hook state lives in the harness, so one harness == one component instance.
 */
function createHarness() {
  const hooks = []
  let cursor = 0
  const pending = []
  let last
  const React = {
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false && child !== true),
      }
    },
    useState(initial) {
      const slot = hooks[cursor] ??= { value: typeof initial === 'function' ? initial() : initial }
      cursor += 1
      const setState = (update) => { slot.value = typeof update === 'function' ? update(slot.value) : update }
      return [slot.value, setState]
    },
    useEffect(effect, deps) {
      const slot = hooks[cursor] ??= { hasRun: false, deps: undefined, cleanup: undefined }
      cursor += 1
      const same = slot.hasRun && deps !== undefined
        && deps.length === (slot.deps?.length ?? 0)
        && deps.every((dep, index) => Object.is(dep, slot.deps[index]))
      if (!same) {
        // React runs the previous effect's cleanup before the effect re-runs.
        if (typeof slot.cleanup === 'function') slot.cleanup()
        pending.push(() => { slot.cleanup = effect() ?? undefined })
      }
      slot.hasRun = true
      slot.deps = deps
    },
    useMemo(factory, deps) {
      const slot = hooks[cursor] ??= { initialized: false, value: undefined, deps: undefined }
      cursor += 1
      const same = slot.initialized && deps !== undefined
        && deps.every((dep, index) => Object.is(dep, slot.deps[index]))
      if (!same) { slot.value = factory(); slot.deps = deps; slot.initialized = true }
      return slot.value
    },
    useCallback(factory, deps) {
      return React.useMemo(() => factory, deps)
    },
  }
  return {
    React,
    /** One render pass: fresh hook cursor, fresh effect queue. */
    render(component, props) {
      last = { component, props }
      cursor = 0
      pending.length = 0
      return component(props)
    },
    /** Re-run the last render, as React would after a state change. */
    rerender() { return last === undefined ? undefined : this.render(last.component, last.props) },
    /** Run the effects recorded by the last render. */
    flush() { pending.splice(0).forEach((effect) => { effect() }) },
    /** Flush, re-render, and repeat so state changes schedule their effects. */
    async settle(rounds = 6) {
      for (let round = 0; round < rounds; round += 1) {
        this.flush()
        await new Promise((resolve) => setImmediate(resolve))
        this.rerender()
      }
      this.flush()
    },
  }
}

/** All string children of a vdom subtree, in order. */
function texts(node, out = []) {
  if (node === null || node === undefined) return out
  if (typeof node !== 'object') { out.push(String(node)); return out }
  for (const child of node.children ?? []) texts(child, out)
  return out
}

/** First node in the subtree satisfying the predicate. */
function find(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const hit = find(child, predicate)
    if (hit !== undefined) return hit
  }
  return undefined
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

/** A translating t that prefixes keys and fills {params}. */
function makeT() {
  return (key, params) => `t:${key}`.replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''))
}

/** Boot the browser plugin against a fresh harness. */
function bootPlugin() {
  const harness = createHarness()
  const require = (specifier) => {
    if (specifier === 'react') return harness.React
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitives()
    throw new Error(`unexpected require: ${specifier}`)
  }
  return { harness, plugin: loaded[0].factory(require) }
}

/** A cordis ctx double recording every registration the plugin makes. */
function makeCtx({ configForm, credentials } = {}) {
  const recorded = { tabs: [], injects: [], registers: [], namespaces: [] }
  const ctx = {
    effect(fn) { return fn() ?? undefined },
    locale: {
      bind: () => makeT(),
      register: (ns, dicts) => { recorded.namespaces.push({ ns, dicts }) },
    },
    sidebarRightTabs: { register: (definition) => { recorded.tabs.push(definition); return () => {} } },
    configForms: {
      get: (entryId) => configForm ?? {
        getSnapshot: () => ({ status: 'ready', writable: true, revision: 0, value: {}, user: {} }),
        subscribe: () => () => {},
        mutate: () => Promise.resolve(true),
        set: () => Promise.resolve(true),
      },
    },
    remote: { credentials: credentials ?? {
      describe: async (refs) => ({ ok: true, value: { [refs[0]]: { configured: false } } }),
      set: async () => ({ ok: true }),
    } },
    slots: {
      inject: (name, begin) => { recorded.injects.push(name); return begin() },
      register: (declaration, Component) => { recorded.registers.push({ declaration, Component }); return () => {} },
    },
  }
  return [ctx, recorded]
}

/** Install a document double around a callback. */
function withDocument(double, run) {
  const previous = globalThis.document
  globalThis.document = double
  try {
    return run()
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
}

/** Flat key list of a locale dictionary, for zh/en parity. */
function keys(value, prefix = '') {
  return Object.entries(value).flatMap(([key, inner]) => (
    typeof inner === 'object' && inner !== null ? keys(inner, `${prefix}${key}.`) : [`${prefix}${key}`]
  )).sort()
}

/** Render the tab body against a fetch stub this test controls. */
async function renderBody(routes, { address, fetch: customFetch, plugin: shared } = {}) {
  const calls = []
  const signals = []
  const routedFetch = async (url, init) => {
    const text = String(url)
    calls.push(text)
    signals.push({ url: text, signal: init?.signal })
    const route = routes[text]
    if (route === undefined) {
      // Doc-detail routes (revisions/bindings) default to empty lists so the
      // body degrades exactly as it does live when a route is missing.
      if (/\/(revisions|bindings|mr-bindings|worklog)$/.test(text)) {
        return { ok: true, status: 200, json: async () => [] }
      }
      return { ok: false, status: 404, json: async () => ({ error: { code: 'NOT_FOUND', message: text } }) }
    }
    if (route.throw !== undefined) throw route.throw
    return { ok: route.status === undefined || route.status < 400, status: route.status ?? 200, json: async () => route.body }
  }
  // A custom fetch still reports what the body asked for through view.calls.
  globalThis.fetch = async (url, init) => {
    if (customFetch !== undefined) { calls.push(String(url)); return customFetch(url, init) }
    return routedFetch(url, init)
  }
  // A shared plugin lets another surface (the message action) and the tab
  // see one projectListCache, as they do in a live profile.
  const { harness, plugin } = shared ?? bootPlugin()
  const [ctx, recorded] = makeCtx()
  withDocument(
    { createElement: () => ({ dataset: {}, textContent: '', remove() {} }), head: { append() {} } },
    () => plugin.apply(ctx),
  )
  const body = recorded.registers.find(({ declaration }) => declaration.name === 'sidebar.right.pane.tab').Component
  const commands = {}
  const props = {
    t: makeT(),
    useTabInfo: () => ({
      tab: {
        id: 'tab-1',
        navigation: { revision: 1, ...(address === undefined ? {} : { address }) },
        actions: { bindCommands: (given) => { Object.assign(commands, given); return () => {} } },
      },
    }),
  }
  const view = { vdom: undefined, calls, signals, commands, harness }
  const render = () => { view.vdom = harness.render(body, props) }
  render()
  await harness.settle()
  render()
  /** Apply a gesture, let its fetch settle, and re-render into view.vdom. */
  view.interact = async (gesture) => {
    if (gesture !== undefined) gesture()
    await harness.settle()
    render()
    return view.vdom
  }
  return view
}

const RESOURCES = [
  { id: 'PRD-1', kind: 'PRD', number: 1, project_key: 'CORE', title: 'Quant product requirements', status: 'active', content_markdown: '# PRD\nRequirements **here**.', rev: 2, updated_at: '2026-10-01 10:00:00' },
  { id: 'ADR-2', kind: 'ADR', number: 2, project_key: 'CORE', title: 'Adopt SQLite', status: 'active', content_markdown: '# ADR-2\nBecause one file is enough.', rev: 1, updated_at: '2026-09-30 09:00:00' },
  { id: 'ADR-1', kind: 'ADR', number: 1, project_key: 'CORE', title: 'Use Fastify', status: 'done', content_markdown: '# ADR-1\nFast and strict.', rev: 3, updated_at: '2026-09-01 08:00:00' },
  { id: 'ISSUE-9', kind: 'ISSUE', number: 9, project_key: 'CORE', title: 'Fix login flow', status: 'cancelled', content_markdown: '# ISSUE-9\nCancelled.', rev: 1, updated_at: '2026-08-12 12:00:00' },
]

test('client.js registers one module named dsh-airboard in the factory format', () => {
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, 'dsh-airboard')
  assert.equal(typeof loaded[0].factory, 'function')
})

test('the factory returns a plugin injecting the documented services only', () => {
  const { plugin } = bootPlugin()
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'sidebarRightTabs', 'configForms', 'sidebarRight', 'remote', 'remote.credentials'])
  assert.equal(typeof plugin.apply, 'function')
})

test('apply registers the tab type, the keyed body seat, dictionaries, and scoped styles', () => {
  const { plugin } = bootPlugin()
  const style = { dataset: {}, textContent: '', remove() { removed += 1 } }
  let removed = 0
  const appended = []
  const [ctx, recorded] = makeCtx()
  withDocument(
    { createElement: () => style, head: { append: (node) => appended.push(node) } },
    () => plugin.apply(ctx),
  )
  // Tab type: a page kind with a guide entry and keepMounted bodies.
  const [definition] = recorded.tabs
  assert.equal(definition.id, 'dsh-airboard')
  assert.equal(definition.kind, 'airboard')
  assert.equal(definition.keepMounted, true)
  assert.equal(definition.priority, 'extension')
  assert.equal(typeof definition.title, 'function')
  assert.equal(definition.guide.length, 1)
  assert.equal(definition.guide[0].id, 'airboard')
  assert.equal(typeof definition.guide[0].title, 'function')
  assert.equal(typeof definition.guide[0].description, 'function')
  // Seats: the body under the keyed pane tab; no title seat (static chip).
  assert.ok(recorded.injects.includes('sidebar.right.pane.tab'))
  assert.ok(!recorded.injects.includes('sidebar.right.pane.tab.title'))
  const seat = recorded.registers.find(({ declaration }) => declaration.name === 'sidebar.right.pane.tab')
  assert.equal(seat.declaration.key, 'dsh-airboard')
  assert.equal(typeof seat.Component, 'function')
  // Dictionaries: one namespace, zh/en key parity.
  assert.equal(recorded.namespaces.length, 1)
  const { ns, dicts } = recorded.namespaces[0]
  assert.equal(ns, 'airboard')
  assert.deepEqual(keys(dicts.zh), keys(dicts.en))
  assert.ok(keys(dicts.zh).length >= 20)
  // Styles: injected once, scoped by attribute, removable.
  assert.equal(appended.length, 1)
  assert.match(style.textContent, /\[data-airboard/)
  style.remove()
  assert.equal(removed, 1)
})

/** The config card's seat and face, captured from a fresh apply. */
function bootConfigCard({ configForm, credentials } = {}) {
  const { harness, plugin } = bootPlugin()
  const [ctx, recorded] = makeCtx({ configForm, credentials })
  withDocument(
    { createElement: () => ({ dataset: {}, textContent: '', remove() {} }), head: { append() {} } },
    () => plugin.apply(ctx),
  )
  const seat = recorded.registers.find(({ declaration }) => declaration.name === 'plugins.bundle.config')
  assert.ok(seat, 'the bundle config card seat is registered')
  assert.equal(seat.declaration.key, 'dsh-airboard')
  return { harness, face: seat.declaration.inject(), Component: seat.Component, ctx }
}

test('apply registers the bundle config card over the shared staged-form model', async () => {
  const credentialCalls = []
  const configForm = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 3, value: { baseUrl: 'http://ab.antaresy.cc' }, user: {} }),
    subscribe: () => () => {},
    mutate: () => Promise.resolve(true),
    set: () => Promise.resolve(true),
  }
  const credentials = {
    describe: async (refs) => { credentialCalls.push(['describe', ...refs]); return { ok: true, value: { [refs[0]]: { configured: true } } } },
    set: async (ref, value) => { credentialCalls.push(['set', ref, value]); return { ok: true } },
  }
  const { face } = bootConfigCard({ configForm, credentials })
  const bound = face
  // The face binds the store as a selector hook plus staged-form actions and the token writer.
  assert.equal(typeof bound.hooks.config.getSnapshot, 'function')
  for (const action of ['edit', 'resetField', 'save', 'discard']) {
    // (the token is the form model's write-only control; there is no storeToken)
    assert.equal(typeof bound[action], 'function', action)
  }
  // Presence refreshes through remote.credentials.describe on subscribe.
  const off = bound.hooks.config.subscribe(() => {})
  await new Promise(resolve => setImmediate(resolve))
  const state = bound.hooks.config.getSnapshot()
  assert.equal(state.tokenConfigured, true)
  assert.equal(state.available, true)
  assert.equal(state.baseUrl.text, 'http://ab.antaresy.cc')
  assert.ok(credentialCalls.some(c => c[0] === 'describe' && c[1] === 'AIRBOARD_TOKEN'))
  off()
})

test('the config snapshot identity is stable between notifications (React #185 regression)', async () => {
  const credentials = {
    describe: async (refs) => ({ ok: true, value: { [refs[0]]: { configured: false } } }),
    set: async () => ({ ok: true }),
  }
  const { face } = bootConfigCard({ credentials })
  // React subscribes before reading; so does this. getSnapshot must return
  // the SAME object between notifications or useSyncExternalStore loops
  // (Minified React error #185).
  let notified = 0
  const off = face.hooks.config.subscribe(() => { notified += 1 })
  const first = face.hooks.config.getSnapshot()
  assert.strictEqual(face.hooks.config.getSnapshot(), first, 'repeated getSnapshot keeps identity')
  assert.strictEqual(face.hooks.config.getSnapshot(), first, 'repeated getSnapshot keeps identity (again)')
  // A form-model notification invalidates the cache; the next read recomputes.
  FakeFormModel.instances.at(-1).emit()
  assert.notStrictEqual(face.hooks.config.getSnapshot(), first, 'notification recomputes the snapshot')
  // A token write refreshes presence, notifies, and re-projects presence.
  const before = notified
  const tokenWrites = []
  credentials.describe = async (refs) => ({ ok: true, value: { [refs[0]]: { configured: true } } })
  credentials.set = async (ref, value) => { tokenWrites.push([ref, value]); return { ok: true } }
  face.edit('token', 'abt_new')
  await face.save()
  assert.deepEqual(tokenWrites, [['AIRBOARD_TOKEN', 'abt_new']], 'save writes the staged token through credentials.set')
  assert.ok(notified > before, 'subscribers heard the presence refresh')
  assert.equal(face.hooks.config.getSnapshot().tokenConfigured, true)
  off()
})

test('the config card renders the shared chrome with both fields wired to the face', () => {
  const { harness, Component, face } = bootConfigCard()
  const bound = face
  const edits = []
  const props = {
    view: 'page',
    t: makeT(),
    useConfig: (select) => select(bound.hooks.config.getSnapshot()),
    ...Object.fromEntries(Object.entries(bound).filter(([key]) => key !== 'hooks').map(([key, value]) => [key, (key === 'edit')
      ? (field, text) => { edits.push({ field, text }); value(field, text) }
      : value])),
  }
  const vdom = harness.render(Component, { ...props })
  // Shared form chrome carries the localized labels and the save/discard wiring.
  const form = find(vdom, (node) => node.type === SettingsForm)
  assert.deepEqual(Object.keys(form.props.labels).sort(), ['readOnly', 'save', 'saveFailed', 'saving', 'unavailable'])
  assert.equal(form.props.onSave, bound.save)
  assert.equal(form.props.onDiscard, bound.discard)
  // The baseUrl value field and the token secret field carry their copy.
  const valueField = find(vdom, (node) => node.type === SettingsValueField)
  assert.equal(valueField.props.id, 'airboard-config-base-url')
  assert.equal(valueField.props.label, 't:config.baseUrl')
  assert.equal(valueField.props.disabled, false)
  const secretField = find(vdom, (node) => node.type === SettingsSecretField)
  assert.equal(secretField.props.id, 'airboard-config-token')
  assert.equal(secretField.props.stateLabel, bound.hooks.config.getSnapshot().tokenConfigured ? 't:config.tokenSet' : 't:config.tokenUnset')
  // baseUrl edits route through the staged-form action; the token edit goes
  // to the credentials writer (remote.credentials.set), never the form model.
  valueField.props.onEdit('http://other:3010')
  const vdom2 = harness.render(Component, { ...props })
  const secret2 = find(vdom2, (node) => node.type === SettingsSecretField)
  secret2.props.onEdit('abt_secret')
  // Both controls stage through edit; the token literal never leaves staging
  // until a save writes it through the credentials domain.
  assert.deepEqual(edits, [{ field: 'baseUrl', text: 'http://other:3010' }, { field: 'token', text: 'abt_secret' }])
})

test('the config card renders the summary one-liner when asked', () => {
  const { harness, Component, face } = bootConfigCard()
  const bound = face
  const summary = harness.render(Component, {
    view: 'summary', t: makeT(),
    useConfig: (select) => select(bound.hooks.config.getSnapshot()),
  })
  assert.deepEqual(texts(summary), ['t:config.summary'])
})

/** Boot the message action and return its face, component, and a sidebarRight double. */
function bootMessageAction() {
  const { harness, plugin } = bootPlugin()
  const opened = { tabs: 0, resources: [] }
  const ctx = {
    effect(fn) { return fn() ?? undefined },
    locale: { bind: () => makeT(), register() {} },
    sidebarRightTabs: { register: () => () => {} },
    configForms: {
      get: () => ({ getSnapshot: () => ({ status: 'ready', writable: true, value: {}, user: {} }), subscribe: () => () => {}, mutate: () => Promise.resolve(true), set: () => Promise.resolve(true) }),
      describe: () => ({ getSnapshot: () => ({ view: { namespaces: [] } }) }),
    },
    sidebarRight: {
      openTab: () => { opened.tabs += 1 },
      openResource: (address) => { opened.resources.push(address) },
    },
    slots: { inject: (name, begin) => begin(), register: (declaration, Component) => ({ declaration, Component }) },
  }
  const registrations = []
  ctx.slots.register = (declaration, Component) => { registrations.push({ declaration, Component }); return () => {} }
  withDocument(
    { createElement: () => ({ dataset: {}, textContent: '', remove() {} }), head: { append() {} } },
    () => plugin.apply(ctx),
  )
  const seat = registrations.find(({ declaration }) => declaration.name === 'conversation.chat.assistant-actions')
  assert.ok(seat, 'the assistant action seat is registered')
  return { harness, plugin, face: seat.declaration.inject(), Component: seat.Component, opened }
}

/** A document double whose one chat turn mentions the given text. */
function chatDocument(turnText) {
  return {
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return undefined },
    querySelectorAll() { return [{ textContent: turnText }] },
  }
}

/** An anchor double for the action button, sitting in turn 5. */
function anchorDouble() {
  return {
    closest: () => ({ getAttribute: () => '5' }),
    getBoundingClientRect: () => ({ left: 10, bottom: 20 }),
  }
}

/** Render the action with the given face-bound props and a search stub. */
function renderAction(harness, Component, face, { resolve } = {}) {
  const searches = []
  const props = {
    t: makeT(),
    ...face,
    resolve: async (id) => { searches.push(id); return resolve(id) },
  }
  const view = { vdom: undefined, searches }
  const render = () => { view.vdom = harness.render(Component, props) }
  render()
  view.render = render
  view.click = async () => {
    render()
    const button = find(view.vdom, (node) => node.type === 'button' && node.props['aria-label'] === 't:action.open')
    button.props.onClick({ currentTarget: anchorDouble() })
    await harness.settle(2)
    render()
    return view.vdom
  }
  return view
}

test('the tab type claims airboard resource addresses and titles them by document', () => {
  const { plugin } = bootPlugin()
  const [ctx, recorded] = makeCtx()
  withDocument(
    { createElement: () => ({ dataset: {}, textContent: '', remove() {} }), head: { append() {} } },
    () => plugin.apply(ctx),
  )
  const [definition] = recorded.tabs
  assert.deepEqual(definition.patterns, ['dsh-resource://airboard/**'])
  assert.equal(definition.title('dsh-resource://airboard/CORE/ADR-7'), 'ADR-7')
  assert.equal(definition.title('dsh-resource://airboard/CORE/PRD-2%20x'), 'PRD-2 x')
  assert.equal(definition.title(undefined), 't:type.title')
})

test('the message action opens a single mentioned document directly', async () => {
  const { harness, face, Component, opened } = bootMessageAction()
  const previous = globalThis.document
  globalThis.document = chatDocument('decided in ADR-7, see also adr-12')
  globalThis.CSS = { escape: (value) => value }
  try {
    const view = renderAction(harness, Component, face, {
      resolve: (id) => [{ id: 'ADR-7', project_key: 'CORE' }],
    })
    await view.click()
    assert.deepEqual(view.searches, ['ADR-7'])
    assert.deepEqual(opened.resources, ['dsh-resource://airboard/CORE/ADR-7'])
    // No menu: the jump was unambiguous.
    assert.equal(find(view.vdom, (node) => node.props?.['data-airboard-menu'] !== undefined), undefined)
  } finally {
    globalThis.CSS = undefined
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
})

test('the message action offers a picker for several mentions or projects', async () => {
  const { harness, face, Component, opened } = bootMessageAction()
  const previous = globalThis.document
  globalThis.document = chatDocument('ADR-7 fixes ISSUE-3, see RESEARCH-4')
  globalThis.CSS = { escape: (value) => value }
  try {
    const view = renderAction(harness, Component, face, {
      resolve: (id) => (id === 'ADR-7'
        ? [{ id: 'ADR-7', project_key: 'CORE' }, { id: 'ADR-7', project_key: 'OPS' }]
        : [{ id, project_key: 'CORE' }]),
    })
    await view.click()
    // Every id appears in the menu (RESEARCH-4 included, contract 2026-12-06.3);
    // the ADR one still has no project picked yet.
    const menu = find(view.vdom, (node) => node.props?.['data-airboard-menu'] !== undefined)
    const items = findAll(menu, (node) => node.props?.role === 'menuitem')
    assert.deepEqual(items.map((item) => texts(item)[0]).sort(), ['ADR-7', 'ISSUE-3', 'RESEARCH-4'])
    // Picking ISSUE-3 resolves to one project and jumps.
    items.find((item) => texts(item)[0] === 'ISSUE-3').props.onClick()
    await harness.settle(2)
    view.render()
    assert.deepEqual(opened.resources, ['dsh-resource://airboard/CORE/ISSUE-3'])
    assert.equal(find(view.vdom, (node) => node.props?.['data-airboard-menu'] !== undefined), undefined)
  } finally {
    globalThis.CSS = undefined
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
})

test('the message action opens the tab page when the turn mentions nothing', async () => {
  const { harness, face, Component, opened } = bootMessageAction()
  const previous = globalThis.document
  globalThis.document = chatDocument('no documents here')
  globalThis.CSS = { escape: (value) => value }
  try {
    const view = renderAction(harness, Component, face, { resolve: () => [] })
    await view.click()
    assert.equal(opened.tabs, 1)
    assert.deepEqual(view.searches, [])
    assert.deepEqual(opened.resources, [])
    assert.equal(find(view.vdom, (node) => node.props?.['data-airboard-menu'] !== undefined), undefined)
  } finally {
    globalThis.CSS = undefined
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
})

test('a deep-linked tab switches to the addressed project and selects the document', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }, { key: 'OPS', name: 'Operations' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
    '/airboard/api/projects/OPS/resources': { body: [{ id: 'SPEC-1', kind: 'SPEC', number: 1, project_key: 'OPS', title: 'Ops spec', status: 'draft', content_markdown: 'OPS spec body', rev: 1, updated_at: '2026-10-02 00:00:00' }] },
  }, { address: 'dsh-resource://airboard/OPS/SPEC-1' })
  assert.ok(view.calls.includes('/airboard/api/projects/OPS/resources'))
  const markdown = find(view.vdom, (node) => node.type === MarkdownText)
  assert.equal(markdown.props.text, 'OPS spec body')
  const row = find(view.vdom, (node) => node.props['data-airboard-row'] === 'SPEC-1')
  assert.equal(row.props['aria-current'], 'true')
})

test('the body loads projects and resources through the same-origin proxy', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }, { key: 'OPS', name: 'Operations' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
  })
  assert.deepEqual(view.calls, [
    '/airboard/api/projects',
    '/airboard/api/projects/CORE/resources',
    '/airboard/api/projects/CORE/resources/ADR-2',
    '/airboard/api/projects/CORE/resources/ADR-2/worklog',
    '/airboard/api/projects/CORE/resources/ADR-2/revisions',
    '/airboard/api/projects/CORE/resources/ADR-2/bindings',
    '/airboard/api/projects/CORE/resources/ADR-2/mr-bindings',
  ])
  // Project selector offers both projects; CORE selected by default.
  const select = find(view.vdom, (node) => node.props['data-airboard-project'] !== undefined)
  assert.equal(select.type, 'select')
  assert.deepEqual(select.children.map((option) => option.props.value), ['CORE', 'OPS'])
  assert.equal(select.props.value, 'CORE')
  // Groups follow the AirBoard kind order, most recently updated first inside.
  const kinds = findAll(view.vdom, (node) => node.props['data-airboard-kind'] !== undefined)
    .map((node) => node.props['data-airboard-kind'])
  assert.deepEqual(kinds, ['ADR', 'PRD', 'ISSUE'])
  const adrRows = findAll(view.vdom, (node) => typeof node.props['data-airboard-row'] === 'string')
    .filter((row) => texts(row).some((text) => text.startsWith('ADR-')))
  assert.deepEqual(adrRows.map((row) => texts(row)[0]), ['ADR-2', 'ADR-1'])
  // Status dots carry the lifecycle state for styling.
  assert.equal(adrRows[0].children[0].props['data-status'], 'active')
  assert.equal(adrRows[1].children[0].props['data-status'], 'done')
  // First resource preselected: its markdown and labels reach the shared renderer.
  const markdown = find(view.vdom, (node) => node.type === MarkdownText)
  assert.equal(markdown.props.text, '# ADR-2\nBecause one file is enough.')
  assert.equal(markdown.props.labels.code.copyLabel, 't:code.copy')
  assert.equal(markdown.props.labels.footnotes, 't:code.footnotes')
})

test('RESEARCH resources are listed and embedded attachment URLs route through the proxy', async () => {
  const body = '# Findings\n![shot](http://ab.antaresy.cc/api/projects/CORE/resources/RESEARCH-1/attachments/1/content) '
    + '[pdf](/api/projects/CORE/resources/RESEARCH-1/attachments/2/content) '
    + '[foreign](https://example.com/other/api/projects/X/resources/A/attachments/1/content) '
    + '[site](https://example.com/api/projects/X/resources/A/attachments/1/content)'
  const research = { id: 'RESEARCH-1', kind: 'RESEARCH', number: 1, project_key: 'CORE', title: 'Spike: cache layouts', status: 'draft', content_markdown: body, rev: 1, updated_at: '2026-12-06 10:00:00' }
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: [RESOURCES[1], research] },
  })
  // Contract 2026-12-06.3: the sixth kind groups last instead of being dropped.
  const kinds = findAll(view.vdom, (node) => node.props['data-airboard-kind'] !== undefined)
    .map((node) => node.props['data-airboard-kind'])
  assert.deepEqual(kinds, ['ADR', 'RESEARCH'])
  // The selection starts in ADR, so RESEARCH is folded: open it and pick the row.
  await view.interact(() => { find(view.vdom, (node) => node.props['data-airboard-head'] === 'RESEARCH').props.onClick() })
  await view.interact(() => { find(view.vdom, (node) => node.props['data-airboard-row'] === 'RESEARCH-1').props.onClick() })
  const markdown = find(view.vdom, (node) => node.type === MarkdownText)
  // Absolute and root-relative attachment URLs land on this origin's proxy
  // (no location in this harness, so the path stays root-relative); a URL
  // with a path before /api/ is not the service's API root and stays as is.
  assert.equal(markdown.props.text, '# Findings\n![shot](/airboard/api/projects/CORE/resources/RESEARCH-1/attachments/1/content) '
    + '[pdf](/airboard/api/projects/CORE/resources/RESEARCH-1/attachments/2/content) '
    + '[foreign](https://example.com/other/api/projects/X/resources/A/attachments/1/content) '
    + '[site](/airboard/api/projects/X/resources/A/attachments/1/content)')
})

test('selecting a row shows its markdown; the refresh command refetches', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
  })
  assert.equal(typeof view.commands.refresh, 'function')
  const before = view.calls.length
  await view.interact(() => {
    // ISSUE is folded shut by default (the selection sits in ADR): unfold
    // via the group head, then pick the row.
    const issueHead = find(view.vdom, (node) => node.props['data-airboard-head'] === 'ISSUE')
    issueHead.props.onClick()
  })
  await view.interact(() => {
    const issueRow = find(view.vdom, (node) => node.props['data-airboard-row'] === 'ISSUE-9')
    issueRow.props.onClick()
  })
  const markdown = find(view.vdom, (node) => node.type === MarkdownText)
  assert.equal(markdown.props.text, '# ISSUE-9\nCancelled.')
  const meta = find(view.vdom, (node) => node.props['data-airboard-doc-meta'] !== undefined)
  assert.ok(texts(meta).join(' ').includes('t:status.cancelled'))
  await view.interact(() => { view.commands.refresh() })
  // Selection (5 detail calls) + refresh (projects, resources, 5 detail) = 12.
  assert.equal(view.calls.length, before + 12)
})

test('a doc with several revisions shows the dropdown and switches content', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
    '/airboard/api/projects/CORE/resources/ADR-2/revisions': { body: [
      { rev: 1, title: 'Adopt SQLite', created_at: '2026-09-30 09:00:00' },
      { rev: 2, title: 'Adopt SQLite (revised)', created_at: '2026-10-02 09:00:00' },
      { rev: 3, title: 'Adopt SQLite (final)', created_at: '2026-10-04 09:00:00' },
    ] },
    '/airboard/api/projects/CORE/resources/ADR-2/bindings': { body: [
      { sha: '0a7704f4fb6a9017bc781ee6859fbaf784dc5d06', commit_url: 'https://git.example/core/-/commit/0a7704f4fb6a9017bc781ee6859fbaf784dc5d06', pushed_at: '2026-11-04T15:02:02+08:00' },
      { sha: 'a326b739', commit_url: 'git@git.example:core.git/-/commit/a326b739' },
      { sha: '0a7704f4fb6a9017bc781ee6859fbaf784dc5d06', commit_url: 'https://git.example/core/-/commit/0a7704f4fb6a9017bc781ee6859fbaf784dc5d06' },
    ] },
    '/airboard/api/projects/CORE/resources/ADR-2/revisions/2': { body: { rev: 2, title: 'Adopt SQLite (revised)', content_markdown: '# ADR-2 r2\nOlder body.' } },
  })
  // ADR-2 auto-selected (first displayed). Dropdown lists revisions newest
  // first, latest marked; default shows the list row's own content.
  const revSelect = find(view.vdom, (node) => node.props['data-airboard-rev'] !== undefined)
  assert.deepEqual(revSelect.children.map((o) => o.props.value), ['3', '2', '1'])
  assert.match(revSelect.children[0].children[0], /revLatest/)
  assert.equal(find(view.vdom, (n) => n.type === MarkdownText).props.text, '# ADR-2\nBecause one file is enough.')
  // Bindings footer: deduped by sha, http links only, short hash labels.
  const bindings = find(view.vdom, (node) => node.props['data-airboard-bindings'] !== undefined)
  assert.equal(bindings.props['data-airboard-bindings'], '2')
  const links = findAll(bindings, (n) => n.props?.href !== undefined).map((n) => n.props.href)
  assert.deepEqual(links, ['https://git.example/core/-/commit/0a7704f4fb6a9017bc781ee6859fbaf784dc5d06'])
  const shaTexts = texts(bindings).join(' ')
  assert.match(shaTexts, /0a7704f4/)
  assert.match(shaTexts, /a326b739/)
  // Switching to r2 fetches that revision's markdown.
  const after = await view.interact(() => { revSelect.props.onChange({ target: { value: '2' } }) })
  assert.equal(find(after, (n) => n.type === MarkdownText).props.text, '# ADR-2 r2\nOlder body.')
  assert.equal(find(after, (n) => n.props['data-airboard-rev'] !== undefined).props['data-airboard-rev'], '2')
  // Back to latest: no fetch, the row's own content again.
  const back = await view.interact(() => { find(after, (n) => n.props['data-airboard-rev'] !== undefined).props.onChange({ target: { value: '3' } }) })
  assert.equal(find(back, (n) => n.type === MarkdownText).props.text, '# ADR-2\nBecause one file is enough.')
})

test('switching projects fetches the other project and resets selection', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }, { key: 'OPS', name: 'Operations' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
    '/airboard/api/projects/OPS/resources': { body: [{ id: 'SPEC-1', kind: 'SPEC', number: 1, project_key: 'OPS', title: 'Ops spec', status: 'draft', content_markdown: 'OPS spec body', rev: 1, updated_at: '2026-10-02 00:00:00' }] },
  })
  await view.interact(() => {
    const select = find(view.vdom, (node) => node.props['data-airboard-project'] !== undefined)
    select.props.onChange({ target: { value: 'OPS' } })
  })
  assert.ok(view.calls.includes('/airboard/api/projects/OPS/resources'))
  const markdown = find(view.vdom, (node) => node.type === MarkdownText)
  assert.equal(markdown.props.text, 'OPS spec body')
})

test('a 401 upstream surfaces the configure hint', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'missing or invalid bearer token' } } },
  })
  const error = find(view.vdom, (node) => node.props['data-airboard-error'] !== undefined)
  assert.ok(texts(error).join(' ').includes('t:error.unauthorized'))
})

test('an unreachable service surfaces the network error', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { throw: new TypeError('fetch failed') },
  })
  const error = find(view.vdom, (node) => node.props['data-airboard-error'] !== undefined)
  assert.ok(texts(error).join(' ').includes('t:error.unreachable'))
})

test('a project with no visible resources shows the empty note', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'EMPTY', name: 'Empty' }] },
    '/airboard/api/projects/EMPTY/resources': { body: [] },
  })
  const note = find(view.vdom, (node) => node.props['data-airboard-note'] !== undefined)
  assert.ok(texts(note).join(' ').includes('t:empty.resources'))
})

test('switching projects aborts the superseded resources fetch', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }, { key: 'OPS', name: 'Operations' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
    '/airboard/api/projects/OPS/resources': { body: [] },
  })
  const core = view.signals.find((entry) => entry.url.endsWith('/CORE/resources'))
  assert.equal(core.signal.aborted, false)
  await view.interact(() => {
    const select = find(view.vdom, (node) => node.props['data-airboard-project'] !== undefined)
    select.props.onChange({ target: { value: 'OPS' } })
  })
  // The cleanup of the superseded effect aborted the CORE fetch's controller.
  assert.equal(core.signal.aborted, true)
})

test('no visible projects shows the projects hint', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [] },
  })
  const note = find(view.vdom, (node) => node.props['data-airboard-note'] !== undefined)
  assert.ok(texts(note).join(' ').includes('t:empty.projects'))
})

test('the picker flips above the control near the viewport bottom and clamps horizontally', async () => {
  const { harness, face, Component } = bootMessageAction()
  const previous = globalThis.document
  const previousInnerHeight = globalThis.window.innerHeight
  const previousInnerWidth = globalThis.window.innerWidth
  globalThis.document = chatDocument('see ADR-7 and ISSUE-3')
  globalThis.CSS = { escape: (value) => value }
  Object.assign(globalThis.window, { innerHeight: 700, innerWidth: 500 })
  // The anchor sits low (bottom 620 of a 700px viewport) and near the right edge.
  const anchor = {
    closest: () => ({ getAttribute: () => '5' }),
    getBoundingClientRect: () => ({ left: 480, bottom: 620, top: 600 }),
  }
  try {
    const searches = []
    const props = { t: makeT(), ...face, resolve: async (id) => { searches.push(id); return [] } }
    let vdom = harness.render(Component, props)
    const button = find(vdom, (node) => node.type === 'button' && node.props['aria-label'] === 't:action.open')
    button.props.onClick({ currentTarget: anchor })
    await harness.settle(2)
    vdom = harness.render(Component, props)
    const menu = find(vdom, (node) => node.props?.['data-airboard-menu'] !== undefined)
    const style = find(menu, (node) => node.props?.className === 'airboard-menu').props.style
    // Opens upward from the anchor's top edge (bottom = 240 - 180 + 6), left clamped in.
    assert.equal(style.bottom, '106px')
    assert.equal(style.top, undefined)
    assert.equal(style.left, '292px')
  } finally {
    Object.assign(globalThis.window, {
      innerHeight: previousInnerHeight,
      innerWidth: previousInnerWidth,
    })
    globalThis.CSS = undefined
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
})

test('the picker opens below and follows the anchor when there is room', async () => {
  const { harness, face, Component } = bootMessageAction()
  const previous = globalThis.document
  globalThis.document = chatDocument('see ADR-7 and ISSUE-3')
  globalThis.CSS = { escape: (value) => value }
  const anchor = {
    closest: () => ({ getAttribute: () => '5' }),
    getBoundingClientRect: () => ({ left: 40, bottom: 60, top: 40 }),
  }
  try {
    const props = { t: makeT(), ...face, resolve: async () => [] }
    let vdom = harness.render(Component, props)
    const button = find(vdom, (node) => node.type === 'button' && node.props['aria-label'] === 't:action.open')
    button.props.onClick({ currentTarget: anchor })
    await harness.settle(2)
    vdom = harness.render(Component, props)
    const menu = find(vdom, (node) => node.props?.['data-airboard-menu'] !== undefined)
    const style = find(menu, (node) => node.props?.className === 'airboard-menu').props.style
    assert.equal(style.top, '66px')
    assert.equal(style.bottom, undefined)
    assert.equal(style.left, '40px')
  } finally {
    globalThis.CSS = undefined
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
})

test('resolution falls back to the project scan when search misses the id', async () => {
  const { face } = bootMessageAction()
  const calls = []
  globalThis.fetch = async (url) => {
    const text = String(url)
    calls.push(text)
    const route = {
      '/airboard/api/search?q=ADR-54': { status: 200, body: [] },
      '/airboard/api/projects': { status: 200, body: [{ key: 'CORE' }, { key: 'OPS' }] },
      '/airboard/api/projects/CORE/resources': { status: 200, body: [{ id: 'ADR-54', kind: 'ADR' }] },
      '/airboard/api/projects/OPS/resources': { status: 200, body: [] },
    }[text]
    if (route === undefined) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: route.status, json: async () => route.body }
  }
  // The service's FTS does not index ids, so the search misses; the scan of
  // the per-project lists (where every id lives) is authoritative.
  const hits = await face.resolve('ADR-54')
  assert.deepEqual(hits, [{ id: 'ADR-54', project_key: 'CORE' }])
  assert.deepEqual(calls, [
    '/airboard/api/search?q=ADR-54',
    '/airboard/api/projects',
    '/airboard/api/projects/CORE/resources',
    '/airboard/api/projects/OPS/resources',
  ])
})

test('resolution refetches a list the open tab cached before the document existed', async () => {
  // Reproduction: the board tab is open (its list load fills the cache the
  // action shares), then the agent creates ISSUE-77. The cached list predates it.
  let coreList = RESOURCES
  const calls = []
  const liveFetch = async (url) => {
    const text = String(url)
    calls.push(text)
    const route = {
      '/airboard/api/projects': [{ key: 'CORE', name: 'Core' }],
      '/airboard/api/projects/CORE/resources': coreList,
    }[text]
    if (route === undefined) return { ok: text.includes('/search?'), status: 200, json: async () => [] }
    return { ok: true, status: 200, json: async () => route }
  }
  const action = bootMessageAction()
  await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
  }, { plugin: action })
  // From here the "service" is liveFetch, whose list now has the document.
  globalThis.fetch = liveFetch
  coreList = [...RESOURCES, { id: 'ISSUE-77', kind: 'ISSUE', number: 77, project_key: 'CORE', title: 'Fresh', status: 'draft', content_markdown: 'new', rev: 1, updated_at: '2026-12-24 10:00:00' }]
  calls.length = 0
  const hits = await action.face.resolve('ISSUE-77')
  assert.deepEqual(hits, [{ id: 'ISSUE-77', project_key: 'CORE' }], 'a cached miss is not an answer')
  assert.ok(calls.includes('/airboard/api/projects/CORE/resources'), 'the list is read again from the service')
  // A cached hit needs no second read (ids are never reused).
  calls.length = 0
  assert.deepEqual(await action.face.resolve('ADR-2'), [{ id: 'ADR-2', project_key: 'CORE' }])
  assert.ok(!calls.includes('/airboard/api/projects/CORE/resources'), 'a cached hit is final')
})

test('a deep link to a document missing from the loaded list refreshes the list and then selects it', async () => {
  const fresh = { id: 'ISSUE-78', kind: 'ISSUE', number: 78, project_key: 'CORE', title: 'Fresh', status: 'draft', content_markdown: '# Fresh', rev: 1, updated_at: '2026-12-24 10:00:00' }
  // The first list read predates the document (the tab was loaded before the
  // agent created it); every later read includes it.
  let listReads = 0
  const liveFetch = async (url) => {
    const text = String(url)
    const coreList = (listReads += text.endsWith('/CORE/resources') ? 1 : 0) === 1 ? RESOURCES : [...RESOURCES, fresh]
    const route = {
      '/airboard/api/projects': [{ key: 'CORE', name: 'Core' }],
      '/airboard/api/projects/CORE/resources': coreList,
    }[text]
    if (route === undefined) {
      if (/\/(revisions|bindings|mr-bindings|worklog)$/.test(text)) return { ok: true, status: 200, json: async () => [] }
      return { ok: false, status: 404, json: async () => ({}) }
    }
    return { ok: true, status: 200, json: async () => route }
  }
  const view = await renderBody({}, { address: 'dsh-resource://airboard/CORE/ISSUE-78', fetch: liveFetch })
  assert.equal(listReads, 2, 'the tab reloaded the list exactly once for the unknown target')
  await view.interact()
  const markdown = find(view.vdom, (node) => node.type === MarkdownText)
  assert.equal(markdown.props.text, '# Fresh', 'the deep-linked document is shown after the reload')
  assert.equal(find(view.vdom, (node) => node.props['data-airboard-doc-id'] !== undefined).props['data-airboard-doc-id'], 'ISSUE-78')
})

test('resolution keeps only exact-id search hits across projects', async () => {
  const { face } = bootMessageAction()
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    json: async () => [
      { id: 'ADR-5', project_key: 'CORE' },
      { id: 'ADR-54', project_key: 'OPS' },
      { id: 'ADR-54', project_key: 'CORE' },
    ],
  })
  const hits = await face.resolve('ADR-54')
  assert.deepEqual(hits, [
    { id: 'ADR-54', project_key: 'OPS' },
    { id: 'ADR-54', project_key: 'CORE' },
  ])
})

test('kind groups fold; only the selected kind starts expanded', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
  })
  const state = (vdom) => findAll(vdom, (node) => node.props['data-airboard-collapsed'] !== undefined)
    .map((node) => [node.props['data-airboard-kind'], node.props['data-airboard-collapsed']])
  // Auto-selection lands on the ADR group's first row: ADR open, rest shut.
  assert.deepEqual(state(view.vdom), [['ADR', 'false'], ['PRD', 'true'], ['ISSUE', 'true']])
  // Collapsed groups render no rows.
  assert.equal(find(view.vdom, (n) => n.props['data-airboard-row'] === 'PRD-1'), undefined)
  // Clicking a folded head unfolds it and its rows appear.
  const after = await view.interact(() => {
    find(view.vdom, (n) => n.props['data-airboard-head'] === 'PRD').props.onClick()
  })
  assert.deepEqual(state(after), [['ADR', 'false'], ['PRD', 'false'], ['ISSUE', 'true']])
  assert.notEqual(find(after, (n) => n.props['data-airboard-row'] === 'PRD-1'), undefined)
})

test('large groups render incrementally behind show-more', async () => {
  const many = Array.from({ length: 55 }, (_, i) => ({
    id: `ADR-${String(100 + i)}`, kind: 'ADR', number: 100 + i, project_key: 'CORE',
    title: `t${i}`, status: 'active', content_markdown: 'x', rev: 1, updated_at: '2026-10-01 10:00:00',
  }))
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: many },
  })
  const rowCount = (vdom) => findAll(vdom, (n) => n.props['data-airboard-row'] !== undefined).length
  // ADR holds the selection: expanded, but only the first 20 rows render.
  assert.equal(rowCount(view.vdom), 20)
  const after = await view.interact(() => { find(view.vdom, (n) => n.props['data-airboard-more'] === 'ADR').props.onClick() })
  assert.equal(rowCount(after), 50, '+30 rows per press')
  const after2 = await view.interact(() => { find(after, (n) => n.props['data-airboard-more'] === 'ADR').props.onClick() })
  assert.equal(rowCount(after2), 55, 'all rows once the cap passes the list')
  assert.equal(find(after2, (n) => n.props['data-airboard-more'] !== undefined), undefined, 'no button once everything shows')
})


test('linked MRs render beside commits; absent MR data hides the section', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
    '/airboard/api/projects/CORE/resources/ADR-2/bindings': { body: [
      { sha: '0a7704f4fb6a9017bc781ee6859fbaf784dc5d06', commit_url: 'https://git.example/core/-/commit/0a7704f4fb6a9017bc781ee6859fbaf784dc5d06' },
    ] },
    // Defensive shape (contract omits the row): iid-ish ref + *url key.
    '/airboard/api/projects/CORE/resources/ADR-2/mr-bindings': { body: [
      { mr_iid: 42, mr_url: 'https://git.example/core/-/merge_requests/42', mr_title: 'Implement ADR-2' },
      { mr_iid: 42, mr_url: 'https://git.example/core/-/merge_requests/42' },
      { mr_iid: 7, web_url: 'https://git.example/core/-/merge_requests/7' },
    ] },
  })
  const mrFooter = find(view.vdom, (node) => node.props['data-airboard-mr-bindings'] !== undefined)
  assert.equal(mrFooter.props['data-airboard-mr-bindings'], '2', 'deduped by ref+url')
  const links = findAll(mrFooter, (n) => n.props?.href !== undefined).map((n) => n.props.href)
  assert.deepEqual(links, ['https://git.example/core/-/merge_requests/42', 'https://git.example/core/-/merge_requests/7'],
    'first http(s) *url key wins (mr_url then web_url)')
  assert.match(texts(mrFooter).join(' '), /!42/)
  // The commits footer still renders independently.
  assert.notEqual(find(view.vdom, (n) => n.props['data-airboard-bindings'] !== undefined), undefined)
  // Without MR data the whole section stays hidden (no empty noise).
  const noMr = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
    '/airboard/api/projects/CORE/resources/ADR-2/bindings': { body: [] },
  })
  assert.equal(find(noMr.vdom, (n) => n.props['data-airboard-mr-bindings'] !== undefined), undefined)
})

const ATTACHMENTS = [
  { id: 1, resource_id: 'ADR-2', filename: 'shot.png', mime_type: 'image/png', size_bytes: 2048, sha256: 'a'.repeat(64), created_by: 1, created_at: '2026-12-06 10:00:00' },
  { id: 2, resource_id: 'ADR-2', filename: '设计说明.pdf', mime_type: 'application/pdf', size_bytes: 1048576, sha256: 'b'.repeat(64), created_by: 1, created_at: '2026-12-06 10:01:00' },
  { id: 3, resource_id: 'ADR-2', filename: 'notes.zip', mime_type: 'application/zip', size_bytes: 512, sha256: 'c'.repeat(64), created_by: 1, created_at: '2026-12-06 10:02:00' },
]
const WORKLOG = [
  { id: 1, kind: 'status', body: 'created as draft', data: { event: 'created' }, created_by: 1, created_by_username: 'ramuz', created_by_display_name: 'Ramuz', created_at: '2026-12-06 10:00:00', edited_at: null },
  { id: 2, kind: 'comment', body: 'Half done, see ![shot](/api/projects/CORE/resources/ADR-2/attachments/1/content)', data: null, created_by: 1, created_by_username: 'ramuz', created_by_display_name: 'Ramuz', created_at: '2026-12-06 11:00:00', edited_at: '2026-12-06 11:30:00' },
  { id: 3, kind: 'status', body: 'changed status from draft to active — agreed in review', data: { event: 'status', from: 'draft', to: 'active', message: null }, created_by: 2, created_by_username: 'li', created_by_display_name: null, created_at: '2026-12-06 12:00:00', edited_at: null },
]

test('the document pane lists attachments through the proxy and renders the activity feed (contract 2026-12-22.1)', async () => {
  const base = '/airboard/api/projects/CORE/resources/ADR-2'
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
    [base]: { body: { ...RESOURCES[1], attachments: ATTACHMENTS } },
    [`${base}/worklog`]: { body: WORKLOG },
  })
  // Attachments come from the single-resource read (the list rows carry none).
  const files = findAll(view.vdom, (node) => node.props['data-airboard-attachment'] !== undefined)
  assert.deepEqual(files.map((node) => node.props['data-airboard-attachment']), ['1', '2', '3'])
  assert.deepEqual(files.map((node) => find(node, (n) => n.type === 'a').props.href), [
    `${base}/attachments/1/content`, `${base}/attachments/2/content`, `${base}/attachments/3/content`,
  ], 'every file opens through the token-adding proxy')
  assert.deepEqual(files.map((node) => find(node, (n) => n.type === 'a').props.target), ['_blank', '_blank', '_blank'])
  assert.deepEqual(files.map((node) => findAll(node, (n) => n.type === 'a').length), [1, 1, 1], 'one link per file')
  const fileText = texts(find(view.vdom, (node) => node.props['data-airboard-attachments'] !== undefined)).join(' ')
  assert.match(fileText, /shot\.png.*2\.0 KB/)
  assert.match(fileText, /设计说明\.pdf.*1\.0 MB/)
  assert.match(fileText, /notes\.zip.*512 B/)
  // Inline-safe images get a thumbnail; a forced-download type gets its name only.
  const images = findAll(view.vdom, (node) => node.type === 'img')
  assert.deepEqual(images.map((node) => node.props.src), [`${base}/attachments/1/content`])
  assert.equal(images[0].props.alt, 'shot.png')
  assert.equal(find(view.vdom, (node) => typeof node.props.src === 'string' && node.props.src.endsWith('/attachments/2/content')), undefined,
    'a PDF is never inlined as an image')
  assert.ok(texts(view.vdom).includes('t:attachments'))

  // Activity: one entry per worklog row, oldest first as served.
  const activity = find(view.vdom, (node) => node.props['data-airboard-activity'] !== undefined)
  assert.equal(activity.props['data-airboard-activity'], '3')
  assert.ok(texts(activity).includes('t:activity'))
  const entries = findAll(activity, (node) => node.props['data-airboard-entry'] !== undefined)
  assert.deepEqual(entries.map((node) => node.props['data-airboard-entry']), ['1', '2', '3'])
  assert.deepEqual(entries.map((node) => node.props['data-kind']), ['status', 'comment', 'status'])
  const [created, comment, activated] = entries.map((node) => texts(node).join(' '))
  assert.deepEqual(entries.map((node) => node.props['data-at']), ['2026-12-06 10:00:00', '2026-12-06 11:00:00', '2026-12-06 12:00:00'])
  assert.deepEqual(entries.map((node) => node.props['data-edited']), [null, '2026-12-06 11:30:00', null])
  assert.match(created, /Ramuz/)
  assert.match(created, /t:activity\.status.*created as draft/)
  assert.doesNotMatch(created, /edited/)
  assert.equal(comment, 'Ramuz 2026-12-06 11:00 t:activity.edited', 'a comment is never labelled as a status line, and says it was edited')
  assert.match(activated, /^li /, 'a missing display name falls back to the username')
  assert.match(activated, /changed status from draft to active — agreed in review/, 'the close/status message is part of the line')
  // Only comments go through the markdown renderer; their attachment URLs are proxied like the body's.
  const rendered = findAll(activity, (node) => node.type === MarkdownText)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].props.text, 'Half done, see ![shot](/airboard/api/projects/CORE/resources/ADR-2/attachments/1/content)')
  assert.equal(rendered[0].props.labels.footnotes, 't:code.footnotes')
})

test('attachments and activity stay hidden without data (older service, empty feed)', async () => {
  const view = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
    // A pre-2026-12-22 service answers 404 for the worklog; the pane degrades.
    '/airboard/api/projects/CORE/resources/ADR-2/worklog': { status: 404, body: { error: { code: 'NOT_FOUND', message: 'no route' } } },
    '/airboard/api/projects/CORE/resources/ADR-2': { status: 404, body: { error: { code: 'NOT_FOUND', message: 'no' } } },
  })
  assert.equal(find(view.vdom, (node) => node.props['data-airboard-activity'] !== undefined), undefined)
  assert.equal(find(view.vdom, (node) => node.props['data-airboard-attachments'] !== undefined), undefined)
  assert.notEqual(find(view.vdom, (node) => node.type === MarkdownText), undefined, 'the document itself still renders')
  const empty = await renderBody({
    '/airboard/api/projects': { body: [{ key: 'CORE', name: 'Core' }] },
    '/airboard/api/projects/CORE/resources': { body: RESOURCES },
    '/airboard/api/projects/CORE/resources/ADR-2': { body: { ...RESOURCES[1], attachments: [] } },
    '/airboard/api/projects/CORE/resources/ADR-2/worklog': { body: [] },
  })
  assert.equal(find(empty.vdom, (node) => node.props['data-airboard-activity'] !== undefined), undefined)
  assert.equal(find(empty.vdom, (node) => node.props['data-airboard-attachments'] !== undefined), undefined)
})
