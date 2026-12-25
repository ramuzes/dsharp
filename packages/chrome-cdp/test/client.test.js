import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * Browser-half contract tests for the Plugins-page config card, after the
 * task brief's minimal __ModuleLoader__ harness (a Function-evaluated module
 * body — no jsdom). The brief's note allows extending the fake module table
 * "as needed to satisfy real imports"; the table below mirrors the REAL
 * export set strictly: '@deepseek-ai/dsh-client-ui-primitives' offers
 * SettingsForm, SettingsValueField, SettingsSecretField, SettingsFormModel,
 * settingsTextField, settingsNumberField, Tag — and NO select primitive
 * (verified in the dsh checkout, packages/client/ui-primitives/src/index.ts:
 * SettingsValueField renders an <input>; ConfigField.tsx has a <select> but
 * is not exported, and the client module table resolves package ids only —
 * packages/client/modules/src/client/system.ts), so the fake offers no
 * select either. The enum fields' dropdown is therefore the plugin's own DOM
 * and is asserted as such below (host elements, not a primitive).
 */

/** The module body under test, read lazily so the missing-file failure lands inside test 1. */
let srcCache
const clientSource = () => {
  srcCache ??= readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  return srcCache
}

/** Marker components standing in for the shared staged-form chrome. */
function SettingsForm(props) { return { type: 'SettingsForm', props } }
function SettingsValueField(props) { return { type: 'SettingsValueField', props } }
function SettingsSecretField(props) { return { type: 'SettingsSecretField', props } }
function Tag(props) { return { type: 'Tag', props } }

/**
 * Faithful twins of the real spec factories, transcribed from the dsh
 * checkout (packages/client/ui-primitives/src/settings-form/form-model.ts:156-186)
 * so spec-level assertions exercise real conversion semantics.
 */
const settingsTextFieldFake = (field) => ({
  field,
  format: (value) => typeof value === 'string' ? value : '',
  parse: (text) => {
    const trimmed = text.trim()
    return trimmed === '' ? { kind: 'clear' } : { kind: 'set', value: trimmed }
  },
})
const settingsNumberFieldFake = (field) => ({
  field,
  format: (value) => typeof value === 'number' ? String(value) : '',
  parse: (text) => {
    const trimmed = text.trim()
    if (trimmed === '') return { kind: 'clear' }
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? { kind: 'set', value: parsed } : undefined
  },
})

/**
 * A fake SettingsFormModel over a stub scope, mirroring the real surface the
 * card consumes (form-model.ts: constructor/subscribe, bind, shell, field,
 * actions, dispose). field() runs the REAL spec parse/format the plugin
 * installed, so staging semantics (overridden/invalid) are the real ones.
 */
class FakeFormModel {
  static instances = []
  constructor(scope, specs, secrets = []) {
    this.scope = scope
    this.specList = specs
    this.specs = new Set(specs.map((spec) => spec.field))
    this.secretSpecs = new Map(secrets.map((spec) => [spec.field, spec]))
    this.staged = new Map()
    this.disposed = false
    this.listeners = new Set()
  }
  bind(project) {
    this.project = project
    FakeFormModel.instances.push(this)
    return {
      getSnapshot: () => project(),
      subscribe: (listener) => { this.listeners.add(listener); return () => this.listeners.delete(listener) },
    }
  }
  emit() { for (const listener of this.listeners) listener() }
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
  specOf(field) { return this.specList.find((spec) => spec.field === field) }
  field(name) {
    if (this.secretSpecs.has(name)) return { text: this.staged.get(name)?.text ?? '', overridden: false, invalid: false }
    if (!this.specs.has(name)) throw new Error(`unregistered field: ${name}`)
    const staged = this.staged.get(name)
    if (staged === undefined) {
      const snapshot = this.scope.getSnapshot()
      return {
        text: this.specOf(name).format(snapshot.value?.[name]),
        overridden: Object.hasOwn(snapshot.user ?? {}, name),
        invalid: false,
      }
    }
    const write = staged.clear ? { kind: 'clear' } : this.specOf(name).parse(staged.text)
    return { text: staged.text, overridden: write?.kind === 'set', invalid: write === undefined }
  }
  actions() {
    return {
      edit: (name, text) => { this.staged.set(name, { text, clear: false }); this.emit() },
      resetField: (name) => {
        this.staged.set(name, { text: this.specOf(name).format(this.scope.getSnapshot().base?.[name]), clear: true })
        this.emit()
      },
      save: async () => {
        for (const [name, spec] of this.secretSpecs) {
          const text = this.staged.get(name)?.text?.trim() ?? ''
          if (text !== '') await spec.write(text)
        }
        this.staged.clear()
        this.emit()
      },
      discard: () => { this.staged.clear(); this.emit() },
    }
  }
  dispose() { this.disposed = true; this.listeners.clear() }
}

/**
 * Fake React mirroring the real surface the card consumes: createElement
 * (plain tree nodes), Fragment, and the three hooks the status section uses.
 * useState records setter calls (state itself never re-renders — renders
 * here are synchronous one-shots) so tests can assert what the contained
 * fetch delivered; useCallback passes through; effects run immediately.
 */
const makeFakeReact = () => {
  const stateSets = []
  const react = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [initial, (value) => { stateSets.push(value) }],
    useCallback: (fn) => fn,
    useEffect: (fn) => { fn(); return () => {} },
  }
  return { react, stateSets }
}

/** The fake module table: exactly the two ids a real browser loader would hand this module. */
const primitivesTable = () => ({
  SettingsForm,
  SettingsValueField,
  SettingsSecretField,
  SettingsFormModel: FakeFormModel,
  settingsTextField: settingsTextFieldFake,
  settingsNumberField: settingsNumberFieldFake,
  Tag,
})

/** A strict fake ConfigForm for the chrome-cdp row. */
const fakeConfigForm = () => ({
  getSnapshot: () => ({
    status: 'ready',
    writable: true,
    revision: 7,
    value: {
      mode: 'url', endpoint: 'http://127.0.0.1:9223', channel: 'stable',
      approvalPolicy: 'sensitive', readOnlyTools: ['take_snapshot'], toolCallTimeoutMs: 45000,
      autoApproveTools: ['browser_click'],
    },
    base: {},
    user: {},
  }),
  subscribe: () => () => {},
  mutate: async () => true,
})

/** Boot client.js the way a browser loader would: fresh window, factory executed. */
function boot(react) {
  const loaded = {}
  const modules = { react, '@deepseek-ai/dsh-client-ui-primitives': primitivesTable() }
  const require = (id) => {
    if (!(id in modules)) throw new Error(`unexpected require: ${id}`)
    return modules[id]
  }
  const window = { __ModuleLoader__: { load(def) { loaded.id = def.id; loaded.plugin = def.factory(require) } } }
  new Function('window', 'require', clientSource())(window, require) // executes the module body
  return loaded
}

/** Apply the booted plugin against a strict fake ctx and capture every registration. */
function applyWith(plugin, options = {}) {
  const captured = { locale: [], slots: [], mounts: [], disposers: [], row: undefined }
  const ctx = {
    locale: { register: (ns, dicts) => { captured.locale.push({ ns, dicts }); return () => {} } },
    configForms: { get: (row) => { captured.row = row; return options.configForm ?? fakeConfigForm() } },
    remote: {
      $mount: (def) => { captured.mounts.push(def); return Promise.resolve(async () => {}) },
      credentials: options.credentials ?? {
        describe: async () => ({ ok: true, value: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: { configured: false } } }),
        set: async () => ({ ok: true }),
      },
    },
    slots: {
      inject: (slot, register) => { captured.slots.push({ slot, entry: register() }); return () => {} },
      register: (declaration, component) => ({ declaration, component }),
    },
    effect: (fn) => { const dispose = fn(); captured.disposers.push(dispose); return () => {} },
    get: (name) => name === 'remote:chromeCdp' ? options.remoteChromeCdp : undefined,
  }
  plugin.apply(ctx)
  return captured
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

test('client.js loads through __ModuleLoader__ and registers the config card slot', () => {
  const loaded = {}
  globalThis.window = {
    __ModuleLoader__: {
      load(def) { loaded.id = def.id; loaded.plugin = def.factory(require) },
    },
  }
  const modules = { react: makeFakeReact().react, '@deepseek-ai/dsh-client-ui-primitives': primitivesTable() }
  const require = (id) => modules[id]
  const fn = new Function('window', 'require', clientSource()) // executes the module body
  fn(globalThis.window, require)
  assert.equal(loaded.id, 'dsh-chrome-cdp')
  assert.deepEqual(loaded.plugin.inject, ['slots', 'locale', 'configForms', 'remote', 'remote:credentials'])
  assert.equal(typeof loaded.plugin.apply, 'function')
})

test('apply registers the dictionary, the bundle config card slot, and the chromeCdp remote namespace', async () => {
  const loaded = boot(makeFakeReact().react)
  const captured = applyWith(loaded.plugin)

  // The row whose shared ConfigForm backs the card.
  assert.equal(captured.row, 'chrome-cdp')

  // Slot registration — checked verbatim against the brief.
  assert.equal(captured.slots.length, 1)
  const { slot, entry } = captured.slots[0]
  assert.equal(slot, 'plugins.bundle.config')
  assert.equal(entry.declaration.name, 'plugins.bundle.config')
  assert.equal(entry.declaration.key, 'dsh-chrome-cdp')
  assert.equal(entry.declaration.locale, 'chromeCdp')
  assert.equal(typeof entry.declaration.inject, 'function')
  assert.equal(typeof entry.component, 'function')
  const face = entry.declaration.inject()
  assert.equal(typeof face.hooks.config.getSnapshot, 'function')
  assert.equal(typeof face.hooks.config.subscribe, 'function')

  // zh/en dictionaries carry every field label + hint and the status copy.
  assert.equal(captured.locale.length, 1)
  assert.equal(captured.locale[0].ns, 'chromeCdp')
  for (const key of ['zh', 'en']) {
    const dict = captured.locale[0].dicts[key]
    assert.ok(dict, key)
    assert.equal(typeof dict['config.summary'], 'string')
    for (const field of ['server', 'mode', 'endpoint', 'channel', 'approvalPolicy', 'readOnlyTools', 'autoApproveTools', 'toolCallTimeoutMs', 'extensionToken', 'tabGroupTitle', 'keepTabs']) {
      assert.equal(typeof dict[`config.${field}`], 'string', `${key} config.${field}`)
      assert.equal(typeof dict[`config.${field}Hint`], 'string', `${key} config.${field}Hint`)
    }
    assert.equal(typeof dict['status.refresh'], 'string')
    assert.equal(typeof dict['status.unavailable'], 'string')
    assert.equal(typeof dict['status.pendingReload'], 'string')
    // The override marker means "your user-layer value", not "a higher layer beat you".
    assert.equal(dict['config.overridden'], key === 'zh' ? '已覆盖' : 'Overridden')
  }

  // The chromeCdp remote namespace mount (host half: lib/status.js ChromeCdpStatus).
  assert.equal(captured.mounts.length, 1)
  assert.equal(captured.mounts[0].package, 'dsh-chrome-cdp')
  assert.deepEqual(captured.mounts[0].descriptors, [{
    id: 'dsh-chrome-cdp#chromeCdp/status', service: 'chromeCdp', namespace: 'chromeCdp',
    method: 'status', invocation: { kind: 'direct' }, parameters: [], result: { mode: 'src-json' },
  }])

  // Every effect disposer runs clean, and disposing tears the model down.
  for (const dispose of captured.disposers) assert.doesNotThrow(() => dispose?.())
  await flush()
  assert.equal(FakeFormModel.instances.at(-1).disposed, true)
})

/**
 * Expand the card's tree: every function component except the primitive
 * markers is invoked (none of them takes children), host elements are kept
 * and their children walked, so the dropdowns can be asserted as DOM.
 */
const PRIMITIVE_MARKERS = new Set([SettingsForm, SettingsValueField, SettingsSecretField, Tag])
function expand(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (Array.isArray(node)) return node.flatMap(expand)
  if (typeof node !== 'object') return [node]
  if (typeof node.type === 'function' && !PRIMITIVE_MARKERS.has(node.type)) return expand(node.type(node.props))
  return [node, ...expand(node.children ?? [])]
}
/** Option nodes of a select. expand() also flattens the nested array the plugin passes for the choices (real React flattens children itself). */
const optionsOf = (select) => expand(select).filter((node) => node.type === 'option')
const optionValues = (select) => optionsOf(select).map((option) => option.props.value)
const messages = (tree, id) => tree.filter((node) => node.type === 'p' && node.props.id === `${id}-message`).map((node) => node.children[0])

test('the config card renders three dropdowns, five staged text fields, its stylesheet, and the extension-token secret', () => {
  const loaded = boot(makeFakeReact().react)
  const captured = applyWith(loaded.plugin)
  const card = captured.slots[0].entry
  const face = card.declaration.inject()
  const useConfig = (selector) => selector(face.hooks.config.getSnapshot())
  const actions = { edit: face.edit, resetField: face.resetField, save: face.save, discard: face.discard }
  const t = (key) => key

  assert.equal(typeof card.component({ view: 'summary', t, useConfig }), 'string')
  const element = card.component({ view: 'page', t, useConfig, ...actions })
  assert.equal(element.type, 'Fragment', 'page view renders status section + stylesheet + form in a fragment')
  assert.equal(typeof element.children[0].type, 'function', 'status section rendered first')
  const style = element.children[1]
  assert.equal(style.type, 'style')
  assert.match(style.children[0], /\.cdc-select\s*\{[^}]*var\(--dsw-alias-bg-layer-3\)/, 'the select is themed through the stock input token')
  const form = element.children[2]
  assert.equal(form.type, SettingsForm)

  const tree = expand(element)
  const selects = tree.filter((node) => node.type === 'select')
  assert.deepEqual(selects.map((select) => select.props.id), [
    'chrome-cdp-config-server',
    'chrome-cdp-config-mode',
    'chrome-cdp-config-approval-policy',
  ])
  assert.deepEqual(tree.filter((node) => node.type === SettingsValueField).map((field) => field.props.id), [
    'chrome-cdp-config-endpoint',
    'chrome-cdp-config-channel',
    'chrome-cdp-config-read-only-tools',
    'chrome-cdp-config-auto-approve-tools',
    'chrome-cdp-config-tool-call-timeout-ms',
  ])
  const secret = tree.find((node) => node.type === SettingsSecretField)
  assert.equal(secret?.props.id, 'chrome-cdp-config-extension-token', 'the extension token is a write-only secret, never a patch field')
  assert.equal(secret.props.configured, false)
  assert.equal(secret.props.text, '', 'a stored token is never echoed into the control')
  // Options: the schema default first (value '' stages a clear), then the
  // legal values with descriptive labels; mode lists the staged engine's only.
  assert.deepEqual(optionValues(selects[0]), ['', 'playwright', 'chrome-devtools'])
  assert.deepEqual(optionsOf(selects[0]).map((option) => option.children[0]), ['config.defaultOption', 'config.server.playwright', 'config.server.chrome-devtools'])
  assert.deepEqual(optionValues(selects[1]), ['', 'launch', 'url', 'ws', 'extension', 'extension-wsl'], 'playwright modes only')
  assert.deepEqual(optionValues(selects[2]), ['', 'sensitive', 'all', 'none'])
  assert.equal(selects[0].props.value, '', 'an unset engine renders as its default option')
  assert.equal(selects[1].props.value, 'url', 'the stored mode is the selected option')

  // Staging routes through the face's actions and invalid drafts mark the
  // field. React's useSyncExternalStore subscribes before reading, so the
  // test subscribes first too — cache invalidation rides the subscription.
  const off = face.hooks.config.subscribe(() => {})
  selects[0].props.onChange({ target: { value: 'bogus' } })
  assert.equal(face.hooks.config.getSnapshot().server.invalid, true, 'illegal server blocks the save')
  selects[0].props.onChange({ target: { value: 'playwright' } })
  assert.equal(face.hooks.config.getSnapshot().server.invalid, false)
  selects[1].props.onChange({ target: { value: 'ws' } })
  const next = face.hooks.config.getSnapshot()
  assert.equal(next.mode.text, 'ws')
  assert.equal(next.mode.invalid, false)
  // A staged value previews as overridden: the real Tag badge plus the reset.
  const staged = expand(card.component({ view: 'page', t, useConfig, ...actions }))
  const modeSelect = staged.find((node) => node.type === 'select' && node.props.id === 'chrome-cdp-config-mode')
  assert.equal(modeSelect.props.value, 'ws')
  const badges = staged.filter((node) => node.type === Tag)
  assert.deepEqual(badges.map((badge) => badge.children[0]), ['config.overridden', 'config.overridden'], 'server and mode both preview as overridden')
  const modeFieldRoot = staged.find((node) => node.type === 'div' && node.props.className === 'cdc-field'
    && expand(node).some((inner) => inner.type === 'select' && inner.props.id === 'chrome-cdp-config-mode'))
  const reset = expand(modeFieldRoot).find((node) => node.type === 'button' && node.children[0] === 'config.reset')
  assert.equal(typeof reset.props.onClick, 'function')
  reset.props.onClick()
  assert.equal(face.hooks.config.getSnapshot().mode.text, '', 'the mode field\'s own reset stages a clear back to the default')
  // Choosing the default option is the same clear.
  selects[1].props.onChange({ target: { value: '' } })
  assert.equal(face.hooks.config.getSnapshot().mode.text, '')
  assert.equal(face.hooks.config.getSnapshot().mode.invalid, false)
  off()
})

test('a server/mode pair the host would reject is spelled out and blocks Save until resolved', () => {
  const captured = applyWith(boot(makeFakeReact().react).plugin)
  const card = captured.slots[0].entry
  const face = card.declaration.inject()
  const off = face.hooks.config.subscribe(() => {})
  const tCalls = []
  const render = () => {
    const element = card.component({
      view: 'page',
      t: (key, params) => { tCalls.push({ key, params }); return key },
      useConfig: (selector) => selector(face.hooks.config.getSnapshot()),
      edit: face.edit, resetField: face.resetField, save: face.save, discard: face.discard,
    })
    const tree = expand(element)
    return { form: element.children[2], tree, mode: tree.find((node) => node.type === 'select' && node.props.id === 'chrome-cdp-config-mode') }
  }

  // extension under playwright (the fake form's initial engine) is legal.
  face.edit('mode', 'extension')
  let view = render()
  assert.equal(view.form.props.state.invalid, false)
  assert.deepEqual(messages(view.tree, 'chrome-cdp-config-mode'), ['config.modeHint'])

  // Switching the engine to chrome-devtools keeps the staged mode selectable
  // at the head of a now-shorter list, flags it, explains, and blocks Save.
  face.edit('server', 'chrome-devtools')
  view = render()
  assert.equal(view.mode.props.value, 'extension', 'the control shows exactly what is staged')
  assert.deepEqual(optionValues(view.mode), ['', 'extension', 'auto', 'url', 'ws'])
  assert.equal(view.mode.props['aria-invalid'], 'true')
  assert.deepEqual(messages(view.tree, 'chrome-cdp-config-mode'), ['config.modeConflict'])
  assert.deepEqual(tCalls.find((call) => call.key === 'config.modeConflict').params, {
    mode: 'extension', server: 'chrome-devtools', legal: 'auto / url / ws',
  })
  assert.equal(view.form.props.state.invalid, true, 'Save blocked while the pair conflicts')

  // Picking a chrome-devtools mode clears the conflict.
  face.edit('mode', 'auto')
  view = render()
  assert.deepEqual(optionValues(view.mode), ['', 'auto', 'url', 'ws'])
  assert.equal(view.mode.props['aria-invalid'], undefined)
  assert.deepEqual(messages(view.tree, 'chrome-cdp-config-mode'), ['config.modeHint'])
  assert.equal(view.form.props.state.invalid, false)
  off()
})

test('an inherited mode the staged engine forbids is flagged by the default it resolves to', () => {
  const configForm = fakeConfigForm()
  const base = configForm.getSnapshot()
  configForm.getSnapshot = () => ({ ...base, value: { ...base.value, mode: undefined } })
  const captured = applyWith(boot(makeFakeReact().react).plugin, { configForm })
  const card = captured.slots[0].entry
  const face = card.declaration.inject()
  const off = face.hooks.config.subscribe(() => {})
  const tCalls = []
  face.edit('server', 'chrome-devtools')
  const element = card.component({
    view: 'page',
    t: (key, params) => { tCalls.push({ key, params }); return key },
    useConfig: (selector) => selector(face.hooks.config.getSnapshot()),
    edit: face.edit, resetField: face.resetField, save: face.save, discard: face.discard,
  })
  const tree = expand(element)
  const mode = tree.find((node) => node.type === 'select' && node.props.id === 'chrome-cdp-config-mode')
  assert.equal(mode.props.value, '', 'nothing staged: the default option is shown')
  assert.deepEqual(optionValues(mode), ['', 'auto', 'url', 'ws'], 'no stray option for a mode the engine forbids')
  assert.deepEqual(tCalls.find((call) => call.key === 'config.defaultOption' && call.params.value === 'config.mode.extension').params,
    { value: 'config.mode.extension' }, 'the default option is named after the schema default')
  assert.deepEqual(tCalls.find((call) => call.key === 'config.modeConflict').params, {
    mode: 'extension', server: 'chrome-devtools', legal: 'auto / url / ws',
  })
  assert.equal(element.children[2].props.state.invalid, true, 'the inherited conflict blocks Save as well')
  off()
})

test('the status section fetches remote.chromeCdp.status() on mount and degrades contained', async () => {
  const status = {
    mode: 'url', endpoint: 'http://127.0.0.1:9223', channel: 'stable', approvalPolicy: 'sensitive',
    readOnlyToolCount: 27, serverEntry: '/node/chrome-devtools-mcp.js', exclusive: true,
  }

  // Present namespace: the mount-time fetch delivers the host status.
  {
    const { react, stateSets } = makeFakeReact()
    const captured = applyWith(boot(react).plugin, { remoteChromeCdp: { status: async () => status } })
    const card = captured.slots[0].entry
    const face = card.declaration.inject()
    const element = card.component({ view: 'page', t: (key) => key, useConfig: (selector) => selector(face.hooks.config.getSnapshot()) })
    const section = element.children[0].type(element.children[0].props)
    const header = section.children[0]
    const refresh = header.children.filter(Boolean).find((child) => child.type === 'button')
    assert.ok(refresh, 'refresh button rendered')
    assert.equal(typeof refresh.props.onClick, 'function')
    assert.equal(refresh.children[0], 'status.refresh')
    await flush()
    assert.deepEqual(stateSets.at(-1), status, 'mount fetch resolves into the section state')
  }

  // Missing namespace: contained — setState(null), never a throw.
  {
    const { react, stateSets } = makeFakeReact()
    const captured = applyWith(boot(react).plugin)
    const card = captured.slots[0].entry
    const face = card.declaration.inject()
    const element = card.component({ view: 'page', t: (key) => key, useConfig: (selector) => selector(face.hooks.config.getSnapshot()) })
    assert.doesNotThrow(() => element.children[0].type(element.children[0].props))
    assert.ok(stateSets.includes(null), 'missing namespace renders unavailable')
  }

  // Throwing status(): the rejection is caught, still unavailable.
  {
    const { react, stateSets } = makeFakeReact()
    const captured = applyWith(boot(react).plugin, { remoteChromeCdp: { status: () => { throw new Error('boom') } } })
    const card = captured.slots[0].entry
    const face = card.declaration.inject()
    const element = card.component({ view: 'page', t: (key) => key, useConfig: (selector) => selector(face.hooks.config.getSnapshot()) })
    element.children[0].type(element.children[0].props)
    await flush()
    assert.ok(stateSets.includes(null), 'a throwing status() degrades to unavailable, not an unhandled rejection')
  }

  // Pending-reload badge: staged structural form text differing from the
  // mounted snapshot renders the badge; identical values do not.
  {
    const { react } = makeFakeReact()
    const captured = applyWith(boot(react).plugin, { remoteChromeCdp: { status: async () => status } })
    const card = captured.slots[0].entry
    const face = card.declaration.inject()
    const element = card.component({ view: 'page', t: (key) => key, useConfig: (selector) => selector(face.hooks.config.getSnapshot()) })
    const renderSection = (form) => element.children[0].type({ t: (key) => key, status, refresh: () => {}, form })
    const badge = (section) => section.children[0].children
      .filter(Boolean)
      .some((child) => child.type === 'span' && child.children?.[0] === 'status.pendingReload')
    assert.ok(badge(renderSection({ mode: { text: 'auto' }, endpoint: { text: 'http://127.0.0.1:9223' }, channel: { text: 'stable' } })), 'badge shown when mode differs')
    assert.ok(!badge(renderSection({ mode: { text: 'url' }, endpoint: { text: 'http://127.0.0.1:9223' }, channel: { text: 'stable' } })), 'no badge when values match')
    const extension = { mode: 'extension', server: 'playwright', approvalPolicy: 'sensitive', exclusive: true }
    const renderExtension = (form) => element.children[0].type({ t: (key) => key, status: extension, refresh: () => {}, form })
    assert.ok(!badge(renderExtension({
      server: { text: 'playwright' }, mode: { text: 'extension' }, endpoint: { text: '' }, channel: { text: 'stable' },
    })), 'schema-default channel is not a pending reload on playwright')
  }
})

test('field specs mirror the host Config schema', () => {
  const loaded = boot(makeFakeReact().react)
  applyWith(loaded.plugin)
  const model = FakeFormModel.instances.at(-1)
  const specOf = (field) => {
    const spec = model.specList.find((s) => s.field === field)
    assert.ok(spec, field)
    return spec
  }

  // mode: Schema.union(auto/url/ws).required() — illegal or empty blocks the save.
  const mode = specOf('mode')
  assert.equal(mode.format('ws'), 'ws')
  assert.deepEqual(mode.parse(' auto '), { kind: 'set', value: 'auto' })
  assert.equal(mode.parse('bogus'), undefined, 'illegal mode blocks the save')
  assert.deepEqual(mode.parse(''), { kind: 'clear' }, 'blank mode re-inherits (server legality enforced host-side)')

  // endpoint: plain string, clearable (auto mode carries none).
  const endpoint = specOf('endpoint')
  assert.deepEqual(endpoint.parse(' http://127.0.0.1:9223 '), { kind: 'set', value: 'http://127.0.0.1:9223' })
  assert.deepEqual(endpoint.parse(''), { kind: 'clear' })

  // channel: pattern ^[a-z][a-z0-9-]*$ with default 'stable'.
  const channel = specOf('channel')
  assert.deepEqual(channel.parse('beta'), { kind: 'set', value: 'beta' })
  assert.equal(channel.parse('Beta'), undefined, 'pattern violation blocks the save')
  assert.deepEqual(channel.parse(''), { kind: 'clear' }, 'blank channel re-inherits stable')

  // approvalPolicy: union sensitive/all/none with default 'sensitive'.
  const policy = specOf('approvalPolicy')
  assert.deepEqual(policy.parse('all'), { kind: 'set', value: 'all' })
  assert.equal(policy.parse('everything'), undefined)
  assert.deepEqual(policy.parse(''), { kind: 'clear' }, 'blank policy re-inherits sensitive')

  // readOnlyTools: string[] <-> newline-joined lines; blank re-inherits the default list.
  const tools = specOf('readOnlyTools')
  assert.equal(tools.format(['take_snapshot', 'take_screenshot']), 'take_snapshot\ntake_screenshot')
  assert.equal(tools.format(undefined), '')
  assert.deepEqual(tools.parse('take_snapshot, take_screenshot\nwait_for'), {
    kind: 'set', value: ['take_snapshot', 'take_screenshot', 'wait_for'],
  })
  assert.deepEqual(tools.parse('  '), { kind: 'clear' }, 'blank list re-inherits the default set')

  // autoApproveTools: same list editing as readOnlyTools; blank re-inherits the default.
  const auto = specOf('autoApproveTools')
  assert.equal(auto.format(['browser_click', 'browser_hover']), 'browser_click\nbrowser_hover')
  assert.equal(auto.format(undefined), '')
  assert.deepEqual(auto.parse('browser_click, browser_hover\ntype'), { kind: 'set', value: ['browser_click', 'browser_hover', 'type'] })
  assert.deepEqual(auto.parse('  '), { kind: 'clear' }, 'blank list re-inherits the default set')

  // toolCallTimeoutMs: number with the schema's min(1).
  // tabGroupTitle: free text, clearable (empty re-inherits the shim default).
  const title = specOf('tabGroupTitle')
  assert.deepEqual(title.parse(' 我的工作组 '), { kind: 'set', value: '我的工作组' })
  assert.deepEqual(title.parse(''), { kind: 'clear' })
  // keepTabs: a two-option select stored as a boolean.
  const keep = specOf('keepTabs')
  assert.equal(keep.format(true), 'keep')
  assert.equal(keep.format(false), '')
  assert.equal(keep.format(undefined), '')
  assert.deepEqual(keep.parse('keep'), { kind: 'set', value: true })
  assert.deepEqual(keep.parse(''), { kind: 'clear' }, 'the default option clears back to "close on disconnect"')
  assert.equal(keep.parse('yes'), undefined, 'only the two offered values are legal')
  const timeout = specOf('toolCallTimeoutMs')
  assert.equal(timeout.format(45000), '45000')
  assert.deepEqual(timeout.parse('45000'), { kind: 'set', value: 45000 })
  assert.deepEqual(timeout.parse(''), { kind: 'clear' })
  assert.equal(timeout.parse('0'), undefined, 'schema min(1) mirrored: 0 blocks the save')
  assert.equal(timeout.parse('soon'), undefined)
})

test('saving the extension token writes it through credentials and never into the config form', async () => {
  const writes = []
  const loaded = boot(makeFakeReact().react)
  const captured = applyWith(loaded.plugin, {
    credentials: {
      describe: async () => ({ ok: true, value: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: { configured: writes.length > 0 } } }),
      set: async (ref, value) => { writes.push([ref, value]); return { ok: true } },
    },
  })
  const face = captured.slots[0].entry.declaration.inject()
  face.hooks.config.subscribe(() => {})
  face.edit('extensionToken', '  ext-token  ')
  assert.deepEqual(writes, [], 'typing only stages')
  await face.save()
  assert.deepEqual(writes, [['PLAYWRIGHT_MCP_EXTENSION_TOKEN', 'ext-token']])
  assert.equal(face.hooks.config.getSnapshot().secretConfigured, true)
})

test('the config snapshot identity is stable between notifications (React #185 regression)', () => {
  const loaded = boot(makeFakeReact().react)
  const captured = applyWith(loaded.plugin)
  const face = captured.slots[0].entry.declaration.inject()

  // Between notifications, getSnapshot must return the SAME object: React's
  // useSyncExternalStore loops (Minified React error #185) when every call
  // yields a fresh identity. React subscribes before reading; so does this.
  let notified = 0
  const off = face.hooks.config.subscribe(() => { notified += 1 })
  const first = face.hooks.config.getSnapshot()
  assert.strictEqual(face.hooks.config.getSnapshot(), first, 'repeated getSnapshot keeps identity')
  assert.strictEqual(face.hooks.config.getSnapshot(), first, 'repeated getSnapshot keeps identity (again)')

  // A form-model notification invalidates the cache: next read recomputes.
  FakeFormModel.instances.at(-1).emit()
  assert.notStrictEqual(face.hooks.config.getSnapshot(), first, 'notification recomputes the snapshot')
  assert.ok(notified >= 1)
  assert.doesNotThrow(() => off())
})

test('extension-wsl is offered for playwright, staged as legal, and labelled in both dictionaries', () => {
  // The host accepts extension-wsl for playwright only (lib/servers.js
  // MODES_BY_SERVER); the card must offer exactly that, with a label that
  // names the host it bridges to, or the mode is undiscoverable.
  const captured = applyWith(boot(makeFakeReact().react).plugin)
  const { zh, en } = captured.locale[0].dicts
  for (const mode of ['launch', 'url', 'ws', 'extension', 'extension-wsl']) {
    for (const dict of [zh, en]) assert.equal(typeof dict[`config.mode.${mode}`], 'string', `${mode} label`)
  }
  assert.match(zh['config.mode.extension-wsl'], /Windows/, 'the label names the host it bridges to')
  assert.match(en['config.mode.extension-wsl'], /Windows/)
  assert.match(zh['config.modeHint'], /extension-wsl/)
  assert.match(en['config.modeHint'], /extension-wsl/)

  const face = captured.slots[0].entry.declaration.inject()
  const off = face.hooks.config.subscribe(() => {})
  face.edit('mode', 'extension-wsl') // the fake form's unset engine resolves to playwright
  assert.equal(face.hooks.config.getSnapshot().mode.invalid, false, 'legal for the default engine')
  off()
})

test('extension-wsl reveals the tab-group title field and the keep-tabs switch; other modes hide them', () => {
  const captured = applyWith(boot(makeFakeReact().react).plugin)
  const card = captured.slots[0].entry
  const face = card.declaration.inject()
  const off = face.hooks.config.subscribe(() => {})
  const t = (key) => key
  const render = () => {
    const state = face.hooks.config.getSnapshot()
    return expand(card.component({ view: 'page', t, useConfig: (selector) => selector(state), edit: face.edit, resetField: face.resetField, save: face.save, discard: face.discard }))
  }
  const has = (tree, predicate) => tree.some(predicate)
  // The fake form's stored mode is url: the settings have no effect there, so the card does not show them.
  let tree = render()
  assert.ok(!has(tree, (node) => node.props?.id === 'chrome-cdp-config-tab-group-title'), 'title field hidden outside extension-wsl')
  assert.ok(!has(tree, (node) => node.props?.id === 'chrome-cdp-config-keep-tabs'), 'keep-tabs switch hidden outside extension-wsl')

  face.edit('mode', 'extension-wsl')
  tree = render()
  const title = tree.find((node) => node.type === SettingsValueField && node.props.id === 'chrome-cdp-config-tab-group-title')
  assert.ok(title, 'title field rendered in extension-wsl')
  const keep = tree.find((node) => node.type === 'select' && node.props.id === 'chrome-cdp-config-keep-tabs')
  assert.ok(keep, 'keep-tabs switch rendered in extension-wsl')
  assert.deepEqual(optionValues(keep), ['', 'keep'], 'the default option plus one explicit choice')

  title.props.onEdit(' 我的工作组 ')
  assert.equal(face.hooks.config.getSnapshot().tabGroupTitle.text, ' 我的工作组 ')
  keep.props.onChange({ target: { value: 'keep' } })
  const staged = face.hooks.config.getSnapshot().keepTabs
  assert.equal(staged.text, 'keep')
  assert.equal(staged.invalid, false)
  assert.equal(staged.overridden, true, 'a staged "keep" previews as an override of the default')

  // Status: the per-mount values are reported next to the mounted connection facts.
  const element = card.component({ view: 'page', t, useConfig: (selector) => selector(face.hooks.config.getSnapshot()) })
  const section = JSON.stringify(element.children[0].type({
    t, refresh: () => {}, form: {},
    status: { mode: 'extension-wsl', server: 'playwright', approvalPolicy: 'sensitive', exclusive: true, tabGroupTitle: 'DSH', keepTabs: false },
  }))
  assert.ok(section.includes('status.tabGroupTitle') && section.includes('"DSH"'), 'status names the effective group title')
  assert.ok(section.includes('status.keepTabsNo'), 'status says tabs close on disconnect')
  off()
})
