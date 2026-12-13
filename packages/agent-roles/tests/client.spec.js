/**
 * Client-half specs (ADR-0011 shape): the "+" modal composes one instruction
 * from a role template and injects it into the current session through the
 * composer-equivalent path; the Settings section manages templates; the plugin
 * itself spawns nothing.
 *
 * Harness notes: real React + react-test-renderer (per-fiber hook state for the
 * conditional dropdowns — the hand-written fake could not model it), fakes that
 * mirror real strictness (the Remote mount enforces strict codecs; the ctx
 * double throws on non-injected access), no DOM (so portaled menus render
 * inline and `document` is absent except where a test installs a double).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
// Real React + the DOM-less test renderer: the plugin's hook-heavy nested
// tree (conditional ModelMenus, effects, portals) exceeded what a hand
// fake could model faithfully — real fiber semantics end that class of bug.
import ReactReal from 'react'
import TestRenderer, { act } from 'react-test-renderer'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

/** Everything the factory's module-loader call hands back. */
const loaded = []
globalThis.window = {
  __ModuleLoader__: {
    load: (module) => { loaded.push(module) },
  },
}

// Import LAST: the module calls window.__ModuleLoader__.load at evaluation.
await import('../client.js')

/** Stand-in for the shared Modal primitive (ui-primitives index.ts:51):
 * a host div carrying the chrome props tests assert on (title, closeLabel,
 * onClose) plus the children — the real Modal portals to body, which no DOM
 * exists here to receive. As strict as the real one: null when closed
 * (Modal.tsx:57) and closeLabel required unless headless (Modal.tsx:24-27);
 * a closed dialog therefore has NO node in the tree. */
function Modal(props) {
  if (props?.open === false) return null
  if (props?.headless !== true && (typeof props?.closeLabel !== 'string' || props.closeLabel === '')) {
    throw new TypeError('Modal requires a non-empty closeLabel unless headless')
  }
  return ReactReal.createElement('div', {
    'data-fake-modal': 'open',
    title: props?.title,
    'aria-label': props?.title,
    onClick: props?.onClose,
    onClose: props?.onClose,
    closeLabel: props?.closeLabel,
    tone: props?.tone,
  }, props?.description, props?.children, props?.footer)
}

/** Stand-ins for the shared icons (icons/index.tsx): no visual output. */
function IconPlusOutlineRegular(props) { return null }
function IconChevronDownOutlineRegular() { return null }
function IconCheckOutlineRegular() { return null }
function IconEditOutlineRegular() { return null }
function IconTrashOutlineRegular() { return null }

/**
 * Stand-in for the shared Button primitive (ui-primitives src/Button.tsx:13-31):
 * a native button typed `button` whose variant/size are data for assertions,
 * the leading icon rendered, and every other prop (aria-label, disabled,
 * data-*) forwarded to the element as `...rest` does.
 */
function Button({ variant, size, icon, className, children, ...rest } = {}) {
  return ReactReal.createElement('button', { type: 'button', 'data-fake-variant': variant, 'data-fake-size': size, className, ...rest }, icon, children)
}

/** Menu primitives (real exports: ui-primitives index.ts:38-40) as host
 * divs; the group keeps its label as data for assertions. */
function MenuSurface(props) {
  return ReactReal.createElement('div', { 'data-agent-roster-fake': 'surface', role: props?.role }, props?.children)
}
function MenuGroup(props) {
  return ReactReal.createElement('div', { 'data-agent-roster-fake-group': String(props?.label ?? '') }, props?.children)
}

/**
 * SegmentedControl stand-in mirroring the REAL contract
 * (ui-primitives src/SegmentedControl.tsx): a labelled tablist of role=tab
 * buttons, fully controlled, `onChange(next)` only for a value that differs
 * from the current one, every segment disabled under `disabled`.
 */
function SegmentedControl(props) {
  const { id, value, options, onChange, label, disabled = false } = props ?? {}
  return ReactReal.createElement('div', { role: 'tablist', 'aria-label': label },
    (options ?? []).map((option) => ReactReal.createElement('button', {
      key: option.value,
      id: `${id}-${option.value}`,
      type: 'button',
      role: 'tab',
      'aria-selected': option.value === value,
      'aria-controls': `${id}-${option.value}-panel`,
      tabIndex: option.value === value ? 0 : -1,
      disabled: disabled || option.disabled === true,
      onClick: () => { if (option.value !== value) onChange(option.value) },
    }, option.label)))
}

/** The primitives module the factory's require hands out: the real export names we consume. */
function primitives() {
  return { Modal, Button, IconPlusOutlineRegular, MenuSurface, MenuGroup, IconChevronDownOutlineRegular, IconCheckOutlineRegular, IconEditOutlineRegular, IconTrashOutlineRegular, SegmentedControl }
}

/**
 * The render harness over react-test-renderer (real React fiber semantics:
 * per-component hook state, conditional mounting, effects under act) with
 * the SAME outer API the suite was written against: render/rerender/flush/
 * settle plus the vdom shape {type, props, children} that find/findAll/
 * texts traverse. Interactions run inside act so state updates and effects
 * settle deterministically.
 */
function createHarness() {
  let root = undefined
  let last = undefined
  const render = (component, props) => {
    last = { component, props }
    const element = ReactReal.createElement(component, props)
    act(() => {
      if (root === undefined) root = TestRenderer.create(element)
      else root.update(element)
    })
    return root.toJSON()
  }
  return {
    React: ReactReal,
    render,
    rerender() { return last === undefined ? undefined : render(last.component, last.props) },
    flush() {},
    async settle(rounds = 6) {
      for (let round = 0; round < rounds; round += 1) {
        await act(async () => { await new Promise((resolve) => setImmediate(resolve)) })
        this.rerender()
      }
    },
  }
}

/** All string children under a node, including prop-borne trees (Modal footer). */
function texts(node, out = []) {
  if (node === null || node === undefined) return out
  if (typeof node === 'string') { out.push(node); return out }
  if (typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) texts(child, out); return out }
  if (typeof node !== 'object') return out
  for (const value of Object.values(node.props ?? {})) {
    if (typeof value === 'string' || Array.isArray(value) || (typeof value === 'object' && value !== null && value.type !== undefined)) {
      texts(value, out)
    }
  }
  texts(node.children, out)
  return out
}

/** String children under a node, children only (no props): the rendered text. */
function contentTexts(node, out = []) {
  if (node === null || node === undefined) return out
  if (typeof node === 'string') { out.push(node); return out }
  if (typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) contentTexts(child, out); return out }
  if (typeof node !== 'object') return out
  contentTexts(node.children, out)
  return out
}

/** Depth-first find of the first node matching predicate. */
function find(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (predicate(node)) return node
  const nested = find(node.children, predicate)
  if (nested !== undefined) return nested
  for (const value of Object.values(node.props ?? {})) {
    if (value !== null && typeof value === 'object') {
      const hit = find(value, predicate)
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

/** Depth-first collect of every node matching predicate. */
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  findAll(node.children, predicate, out)
  for (const value of Object.values(node.props ?? {})) {
    if (value !== null && typeof value === 'object') findAll(value, predicate, out)
  }
  return out
}

/**
 * Search one Modal marker node's body AND its footer prop tree: the shared
 * Modal takes the action row as a prop, so children-only walks miss it.
 */
function inModal(modal, predicate) {
  return find(modal, predicate) ?? find(modal.props.footer, predicate)
}

/**
 * A translating t that prefixes keys and, unlike airboard's, SURFACES params
 * — `t:key(k=v,…)` — so tests can prove a value reached the interpolating call.
 */
function makeT() {
  return (key, params = {}) => {
    const pairs = Object.entries(params)
    return pairs.length === 0 ? `t:${key}` : `t:${key}(${pairs.map(([k, v]) => `${k}=${v}`).join(',')})`
  }
}

/** Every leaf key of a locale object. */
function keys(value, prefix = '') {
  const out = []
  for (const [key, child] of Object.entries(value)) {
    const path = prefix === '' ? key : `${prefix}.${key}`
    if (child !== null && typeof child === 'object') out.push(...keys(child, path))
    else out.push(path)
  }
  return out
}

/**
 * The fake ctx: inject-list strictness (unknown property access throws, the
 * AGENTS.md rule), a `$mount` that mirrors the REAL gateway validation, and a
 * `sessions` fake recording the composer-equivalent injection.
 */
function makeCtx({ roster, extras, sessions: sessionsConfig } = {}) {
  const recorded = { commands: [], injects: [], registers: [], namespaces: [], mounts: [] }
  const remoteNamespaces = {}
  for (const [name, face] of Object.entries(extras ?? {})) remoteNamespaces[`remote.${name}`] = face
  // The sessions fake mirrors the real contract (api/session-controller
  // src/client/sessions/session.ts): using(target, options, operation) hands
  // back a reference whose binding.session.command(line) admits one
  // slash-command line and answers { ok, value: { matched } } — the outcome
  // itself is rendered by the host as a flow node, never echoed to the caller.
  const sessionCalls = []
  const sessions = {
    calls: sessionCalls,
    fail: sessionsConfig?.fail ?? null,
    commandResult: sessionsConfig?.commandResult ?? { ok: true, value: { matched: true } },
    using: async (target, options, operation) => {
      sessionCalls.push({ target, options })
      if (sessions.fail !== null) throw sessions.fail
      return operation({
        binding: {
          session: {
            command: async (line) => {
              sessionCalls.push({ command: line })
              return sessions.commandResult
            },
          },
        },
      })
    },
  }
  const services = {
    commandUi: { register: (contribution) => { recorded.commands.push(contribution); return () => {} } },
    locale: {
      bind: () => makeT(),
      register: (ns, dicts) => { recorded.namespaces.push({ ns, dicts }) },
    },
    sessions,
    slots: {
      inject: (name, begin) => { recorded.injects.push(name); return begin() },
      register: (declaration, Component) => { recorded.registers.push({ declaration, Component }); return () => {} },
    },
    remote: {
      $mount: (contribution) => {
        // Mirror the REAL gateway validation, not a more forgiving one
        // (AGENTS.md §1): dsh packages/api/gateway/src/client/index.ts
        // validateContribution (:283-330) — requireStrictInputs rejects any
        // parameter whose codec mode is not 'strict', and duplicate
        // (namespace, method) pairs reject.
        const seen = new Set()
        for (const descriptor of contribution.descriptors) {
          const endpoint = `${descriptor.namespace}/${descriptor.method}`
          if (seen.has(endpoint)) {
            return Promise.reject(new Error(`client api: contribution repeats direct method ${endpoint}`))
          }
          seen.add(endpoint)
          for (const parameter of descriptor.parameters ?? []) {
            if (parameter.codec?.mode !== 'strict') {
              return Promise.reject(new Error(
                `client api: generated Remote ${contribution.package}#${endpoint} field ${JSON.stringify(parameter.wire)} has no strict codec`,
              ))
            }
          }
        }
        recorded.mounts.push(contribution)
        if (roster !== null && roster !== undefined) remoteNamespaces['remote.roles'] = roster
        return Promise.resolve(() => {})
      },
    },
  }
  const ctx = new Proxy({
    effect(fn) { return fn() ?? undefined },
    get(name) { return remoteNamespaces[name] ?? services[name] },
  }, {
    get(target, prop) {
      if (typeof prop === 'symbol') return target[prop]
      if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop]
      if (Object.prototype.hasOwnProperty.call(services, prop)) return services[prop]
      throw new Error(`cannot get property ${String(prop)} without inject`)
    },
  })
  return [ctx, recorded, sessions]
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

/** Boot the browser plugin against a fresh harness. */
function bootPlugin() {
  const harness = createHarness()
  const require = (specifier) => {
    if (specifier === 'react') return harness.React
    if (specifier === 'react-dom') {
      // No document exists here, so client.js takes its inline-menu branch
      // and never calls createPortal; the binding only satisfies the
      // factory's destructure.
      return { createPortal: () => { throw new Error('createPortal without a DOM') } }
    }
    if (specifier === 'zod') {
      // Baseline module-table zod double: only `z.unknown()` is consumed
      // (lazily, by STRICT_JSON_CODEC.create) — the minimal parseable shape.
      return { z: { unknown: () => ({ safeParse: (value) => ({ success: true, data: value }) }) } }
    }
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitives()
    throw new Error(`unexpected require: ${specifier}`)
  }
  return { harness, plugin: loaded[0].factory(require) }
}

/** Apply the plugin against a strict ctx and return the harness, recordings, and style node. */
function applyPlugin({ roster, extras, sessions } = {}) {
  const { harness, plugin } = bootPlugin()
  const [ctx, recorded, sessionsFake] = makeCtx({ roster, extras, sessions })
  const style = { dataset: {}, textContent: '', remove() {} }
  withDocument(
    { createElement: () => style, head: { append() {} } },
    () => plugin.apply(ctx),
  )
  return { harness, recorded, style, sessions: sessionsFake }
}

/** Two templates the fake roster serves. */
const TEMPLATES = [
  { id: 'tpl-researcher', name: 'Researcher', description: 'Finds and reads sources', prompt: 'You research topics thoroughly.', cheapModel: null, standardModel: null, highTierModel: null, createdAt: '2026-11-20T08:00:00.000Z', updatedAt: '2026-11-20T08:00:00.000Z' },
  { id: 'tpl-reviewer', name: 'Reviewer', description: 'Reviews code diffs', prompt: 'You review diffs critically.', cheapModel: null, standardModel: null, highTierModel: null, createdAt: '2026-11-21T08:00:00.000Z', updatedAt: '2026-11-21T08:00:00.000Z' },
]

/** The healthy roster face: CRUD plus the high-tier use log — the plugin's whole remote surface. */
function healthyRoster(overrides = {}) {
  const saved = []
  const deleted = []
  const staged = []
  const face = {
    saved,
    deleted,
    staged,
    listTemplates: async () => ({ ok: true, value: TEMPLATES }),
    stageSpawn: async (input) => { staged.push(input); return { ok: true, value: { staged: true } } },
    saveTemplate: async (input) => {
      saved.push(input)
      return { ok: true, value: { ...TEMPLATES[0], ...input, id: input.id ?? 'tpl-new' } }
    },
    deleteTemplate: async (id) => { deleted.push(id); return { ok: true, value: { deleted: true } } },
    listHighTierUse: async () => ({ ok: true, value: [] }),
    ...overrides,
  }
  return face
}

/**
 * Boot, apply, mount the overlay seat, and open the modal through the
 * registered command's run(session) — the exact production path.
 * `roster: null` leaves the remote namespace absent.
 */
async function openModal({ roster, extras, sessions } = {}) {
  const rosterFake = roster === undefined ? healthyRoster() : roster
  const { harness, recorded, sessions: sessionsFake } = applyPlugin({ roster: rosterFake, extras, sessions })
  const seat = recorded.registers.find(({ declaration }) => declaration.name === 'conversation.input.overlay')
  assert.ok(seat, 'the overlay seat is registered')
  const props = { t: makeT(), ...seat.declaration.inject('sess-1') }
  const view = { vdom: undefined, harness, sessions: sessionsFake, roster: rosterFake }
  const render = () => { view.vdom = harness.render(seat.Component, props) }
  render()
  await harness.settle()
  render()
  view.interact = async (gesture) => {
    if (gesture !== undefined) gesture()
    await harness.settle()
    render()
  }
  recorded.commands[0].ui.run({ sessionId: 'sess-1' })
  await view.interact()
  return view
}

/** Render just the Settings section (its own registration seat). */
async function mountSection({ roster, extras } = {}) {
  const rosterFake = roster === undefined ? healthyRoster() : roster
  const { harness, recorded } = applyPlugin({ roster: rosterFake, extras })
  const entry = recorded.registers.find(({ declaration }) => declaration.name === 'settings.section')
  assert.ok(entry, 'the settings.section entry is registered')
  const view = { vdom: undefined, harness, roster: rosterFake }
  const props = { id: 'agent-roster', close: () => {}, t: makeT(), ...entry.declaration.inject?.('agent-roster') }
  const render = () => { view.vdom = harness.render(entry.Component, props) }
  render()
  await harness.settle()
  render()
  view.interact = async (gesture) => {
    if (gesture !== undefined) gesture()
    await harness.settle()
    render()
  }
  return view
}

/** Open one ModelMenu (click its trigger) and pick one option row. */
async function pickMenuOption(view, triggerMarker, optionKey) {
  const trigger = find(view.vdom, (node) => node.props?.[triggerMarker] !== undefined
    && node.props?.['data-agent-roster-menu-value'] !== undefined)
  assert.ok(trigger, `the ${triggerMarker} trigger renders`)
  await pickOptionOn(view, trigger, optionKey)
}

/**
 * Pick an option from ONE given trigger node — for markers the tree carries
 * more than once (every tier row has its own effort trigger).
 */
async function pickOptionOn(view, trigger, optionKey) {
  await view.interact(() => { trigger.props.onClick() })
  // Only the clicked menu is open, so its option rows are the only ones in
  // the tree (closed menus render no rows).
  const option = find(view.vdom, (node) => node.props?.['data-agent-roster-menu-option'] === optionKey)
  assert.ok(option, `menu option ${optionKey} renders while open`)
  await view.interact(() => { option.props.onClick() })
}

/** Type into one field marked with a data-agent-roster-* attribute. */
async function typeInto(view, marker, value) {
  const field = find(view.vdom, (node) => typeof node.props?.[marker] === 'string')
  assert.ok(field, `the ${marker} field renders`)
  await view.interact(() => { field.props.onChange({ target: { value } }) })
}

/** The model catalog face (remote.models.catalog shape, dsh 0.3.0+). */
const CATALOG = {
  groups: [
    { id: 'acme', name: 'Acme', models: [
      { id: 'cheap', name: 'Acme Cheap' },
      { id: 'strong', name: 'Acme Strong', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
    ] },
  ],
}
const catalogFace = () => ({ ok: true, value: CATALOG })

// ---------------------------------------------------------------------------
// Module shape, locale, mount
// ---------------------------------------------------------------------------

test('client.js registers one module named dsh-agent-roles in the factory format', () => {
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, 'dsh-agent-roles')
  assert.equal(typeof loaded[0].factory, 'function')
})

test('the factory returns a plugin injecting the documented services only', () => {
  const { plugin } = bootPlugin()
  assert.deepEqual(plugin.inject, ['commandUi', 'locale', 'sessions', 'slots', 'remote'])
  assert.equal(typeof plugin.apply, 'function')
})

test('apply registers the command, the overlay seat, dictionaries, and scoped styles', () => {
  const { recorded, style } = applyPlugin({})
  assert.equal(recorded.commands.length, 1)
  assert.equal(recorded.commands[0].name, 'add-agent-member')
  assert.equal(recorded.namespaces.length, 1)
  assert.deepEqual(Object.keys(recorded.namespaces[0].dicts).sort(), ['en', 'zh'])
  assert.equal(recorded.injects.includes('conversation.input.overlay'), true)
  assert.equal(recorded.injects.includes('settings.section'), true)
  assert.match(style.textContent, /\[data-agent-roster\]/)
  // The tier row is one flex line (trigger grows, effort control fixed at
  // 160px) that wraps under 360px; the hidden effort area really hides.
  assert.match(style.textContent, /\.agent-roster-tier-row\s*\{[^}]*display: flex;[^}]*flex-wrap: wrap/)
  assert.match(style.textContent, /\.agent-roster-tier-row > \.agent-roster-effort\s*\{[^}]*160px/)
  assert.match(style.textContent, /@media \(max-width: 360px\)\s*\{\s*\.agent-roster-tier-row > \.agent-roster-effort\s*\{[^}]*100%/)
  // The tier rows are one group: the form's section hairline is suppressed between them.
  assert.match(style.textContent, /\.agent-roster-card-form > \.agent-roster-tier-section \+ \.agent-roster-tier-section\s*\{[^}]*border-top: none/)
  assert.match(style.textContent, /\.agent-roster-effort\[hidden\]\s*\{\s*display: none;\s*\}/)
})

test('locale dictionaries have zh/en key parity and interpolate {param}', () => {
  const { recorded } = applyPlugin({})
  const { zh, en } = recorded.namespaces[0].dicts
  assert.deepEqual(keys(zh).sort(), keys(en).sort())
  const t = makeT()
  assert.equal(t('command.sent', { name: 'Reviewer' }), 't:command.sent(name=Reviewer)')
})

test('the remote namespace mounts five method descriptors', () => {
  const { recorded } = applyPlugin({})
  assert.equal(recorded.mounts.length, 1)
  const mount = recorded.mounts[0]
  assert.equal(mount.package, 'dsh-agent-roles')
  assert.deepEqual(mount.descriptors.map((d) => d.method).sort(), ['deleteTemplate', 'listHighTierUse', 'listTemplates', 'saveTemplate', 'stageSpawn'])
})

// ---------------------------------------------------------------------------
// The "+" modal — staging the member request and running /agent-role
// ---------------------------------------------------------------------------

test('run(session) opens the modal through the overlay seat and cancel closes it', async () => {
  const view = await openModal()
  const modal = find(view.vdom, (node) => node.props?.['data-fake-modal'] !== undefined && node)
  assert.ok(modal, 'the modal is open')
  assert.equal(modal.props['data-fake-modal'], 'open')
  assert.equal(modal.props.title, 't:modal.title')
  assert.equal(modal.props.closeLabel, 't:modal.close')
  const root = find(view.vdom, (node) => node.props?.['data-agent-roster'] !== undefined)
  assert.ok(root, 'the scoped root renders')
  // Templates, the per-spawn model, the first task. There is no instruction
  // preview any more: the dialog injects nothing into the conversation
  // (ADR-0012) — it stages a request and runs /agent-role.
  assert.deepEqual(root.children.map((child) => child.props['data-agent-roster-section']),
    ['templates', 'model', 'task'])
  const cancel = inModal(modal, (node) => node.props?.['data-agent-roster-cancel'] !== undefined)
  await view.interact(() => { cancel.props.onClick() })
  assert.equal(find(view.vdom, (node) => node.props?.['data-fake-modal'] !== undefined && node), undefined)
})

/** Templates carrying standard models, so an override has something to beat. */
const ROUTED_RESEARCHER = { ...TEMPLATES[0], standardModel: { provider: 'acme', model: 'strong', reasoningEffort: 'high' } }
const ROUTED_SCOUT = { ...TEMPLATES[1], name: 'Scout', standardModel: { provider: 'acme', model: 'scout-1' } }
const withCatalog = { models: { catalog: catalogFace } }
const serving = (...templates) => healthyRoster({ listTemplates: async () => ({ ok: true, value: templates }) })
const STRONG = JSON.stringify(['acme', 'strong'])
const CHEAP = JSON.stringify(['acme', 'cheap'])

/** The member-model picker trigger (asserted present so a missing picker fails as an assertion, not a TypeError). */
function modelTrigger(view) {
  const trigger = find(view.vdom, (node) => node.props?.['data-agent-roster-model'] !== undefined)
  assert.ok(trigger, 'the member-model picker renders')
  return trigger
}
function effortTrigger(view) {
  const trigger = find(view.vdom, (node) => node.props?.['data-agent-roster-effort'] !== undefined)
  assert.ok(trigger, 'the reasoning-effort picker renders')
  return trigger
}
const effortAreaOn = (view) => find(view.vdom, (node) => node.props?.['data-agent-roster-effort-area'] === 'on')

async function confirmModal(view) {
  const modal = find(view.vdom, (node) => node.props?.['data-fake-modal'] !== undefined && node)
  await view.interact(() => { inModal(modal, (node) => node.props?.['data-agent-roster-confirm'] !== undefined).props.onClick() })
}
/** Confirm and return the one request the dialog staged. */
async function stagedRequest(view) {
  await confirmModal(view)
  assert.equal(view.roster.staged.length, 1, 'exactly one request was staged')
  return view.roster.staged[0]
}
/** The command lines the dialog ran against the session. */
const commandLines = (view) => view.sessions.calls.filter((call) => call.command !== undefined).map((call) => call.command)
const errorBanner = (view) => find(view.vdom, (node) => node.props?.['data-agent-roster-banner'] === 'error')
/** The template dropdown trigger (asserted present so a missing picker fails as an assertion). */
function templateTrigger(view) {
  const trigger = find(view.vdom, (node) => node.props?.['data-agent-roster-template'] !== undefined)
  assert.ok(trigger, 'the template dropdown trigger renders')
  return trigger
}

test('the template picker is a dropdown whose trigger names the selected template', async () => {
  const view = await openModal()
  // No flat list of template buttons any more: one host-style dropdown, so a
  // large roster never overflows the dialog (user request, 2026-11-25).
  assert.equal(find(view.vdom, (node) => node.props?.role === 'listbox'), undefined)
  assert.equal(templateTrigger(view).props['data-agent-roster-menu-value'], 'tpl-researcher')
  assert.ok(texts(templateTrigger(view)).includes('Researcher'))
})

test('opening the template dropdown lists every template by name, the current one checked, with no empty option', async () => {
  const view = await openModal()
  await view.interact(() => { templateTrigger(view).props.onClick() })
  const options = findAll(view.vdom, (node) => node.props?.['data-agent-roster-menu-option'] !== undefined)
  assert.deepEqual(options.map((option) => option.props['data-agent-roster-menu-option']),
    ['tpl-researcher', 'tpl-reviewer'], 'every template and no "none" row: a template is always selected')
  assert.deepEqual(options.map((option) => option.props['aria-checked']), ['true', 'false'])
  assert.ok(texts(options[1]).includes('Reviewer'))
  assert.equal(texts(options[1]).includes('Reviews code diffs'), false, 'rows carry names only')
})

test('the selected template description shows under the trigger when it has one', async () => {
  const view = await openModal()
  const hint = find(view.vdom, (node) => node.props?.['data-agent-roster-template-desc'] !== undefined)
  assert.ok(hint, 'the description line renders for a template with a description')
  assert.ok(texts(hint).includes('Finds and reads sources'))
})

test('confirm stages the request for this session and runs /agent-role — nothing is injected into the conversation', async () => {
  const view = await openModal()
  const request = await stagedRequest(view)
  // An untouched template without a default: inherit the session model, no task.
  assert.deepEqual(request, { sessionId: 'sess-1', templateId: 'tpl-researcher', model: null, task: '' })
  assert.deepEqual(view.sessions.calls, [
    { target: 'sess-1', options: { source: 'agent-roster' } },
    // Bare on purpose: a lost staged request must surface as the usage text,
    // never fall back to adding a member with the template defaults.
    { command: '/agent-role' },
  ], 'the session receives one bare command line and never a prompt')
  const banner = find(view.vdom, (node) => node.props?.['data-agent-roster-banner'] === 'success')
  assert.ok(banner, 'the success banner renders')
  assert.ok(texts(banner).includes('t:command.sent(name=Researcher)'))
})

test('picking another template stages that template; the command line stays bare', async () => {
  const view = await openModal()
  await pickMenuOption(view, 'data-agent-roster-template', 'tpl-reviewer')
  const request = await stagedRequest(view)
  assert.equal(request.templateId, 'tpl-reviewer')
  assert.deepEqual(commandLines(view), ['/agent-role'])
})

test('the task field travels to the staging as typed; the host trims it', async () => {
  const view = await openModal()
  await typeInto(view, 'data-agent-roster-task', '  review the payments module  ')
  // The dialog forwards the field verbatim; RolesService.stageSpawn
  // trims (tests/host.spec.js "task trimmed"), so there is one trimming rule.
  assert.equal((await stagedRequest(view)).task, '  review the payments module  ')
})

test('the member model starts from the template standard model, effort included', async () => {
  const view = await openModal({ roster: serving(ROUTED_RESEARCHER), extras: withCatalog })
  assert.equal(modelTrigger(view).props['data-agent-roster-menu-value'], STRONG)
  assert.equal(effortTrigger(view).props['data-agent-roster-menu-value'], 'high')
  assert.deepEqual((await stagedRequest(view)).model, { provider: 'acme', model: 'strong', reasoningEffort: 'high' })
})

test('picking another model overrides the template standard model and drops its effort', async () => {
  const view = await openModal({ roster: serving(ROUTED_RESEARCHER), extras: withCatalog })
  await pickMenuOption(view, 'data-agent-roster-model', CHEAP)
  assert.equal(modelTrigger(view).props['data-agent-roster-menu-value'], CHEAP)
  // cheap advertises no efforts: the control is hidden and the template's `high`
  // must not leak into the new route.
  assert.equal(effortAreaOn(view), undefined)
  assert.deepEqual((await stagedRequest(view)).model, { provider: 'acme', model: 'cheap' })
})

test('choosing inherit stages model null even when the template has a standard model', async () => {
  const view = await openModal({ roster: serving(ROUTED_RESEARCHER), extras: withCatalog })
  await pickMenuOption(view, 'data-agent-roster-model', '')
  // Inherit state: the raw value is '' and the marker attribute says 'inherit'.
  assert.equal(modelTrigger(view).props['data-agent-roster-menu-value'], '')
  assert.equal(modelTrigger(view).props['data-agent-roster-model'], 'inherit')
  assert.equal((await stagedRequest(view)).model, null)
})

test('switching templates resets the member model to the new template standard model', async () => {
  // No catalog face here: the picker still names each standard model through
  // its lossless synthetic row, so a missing catalog never blocks the choice.
  const view = await openModal({ roster: serving(ROUTED_RESEARCHER, ROUTED_SCOUT) })
  await pickMenuOption(view, 'data-agent-roster-template', 'tpl-reviewer')
  assert.equal(modelTrigger(view).props['data-agent-roster-menu-value'], JSON.stringify(['acme', 'scout-1']))
  assert.deepEqual((await stagedRequest(view)).model, { provider: 'acme', model: 'scout-1' })
})

test('an explicit reasoning model offers its efforts and the chosen effort is staged', async () => {
  const view = await openModal({ extras: withCatalog })
  assert.equal(modelTrigger(view).props['data-agent-roster-model'], 'inherit')
  assert.equal(effortAreaOn(view), undefined)
  await pickMenuOption(view, 'data-agent-roster-model', STRONG)
  assert.ok(effortAreaOn(view), 'the effort picker appears for a reasoning model')
  await pickMenuOption(view, 'data-agent-roster-effort', 'high')
  assert.deepEqual((await stagedRequest(view)).model, { provider: 'acme', model: 'strong', reasoningEffort: 'high' })
})

test('re-picking the template standard model restores its stored effort', async () => {
  const view = await openModal({ roster: serving(ROUTED_RESEARCHER), extras: withCatalog })
  await pickMenuOption(view, 'data-agent-roster-model', CHEAP)
  await pickMenuOption(view, 'data-agent-roster-model', STRONG)
  assert.equal(effortTrigger(view).props['data-agent-roster-menu-value'], 'high')
  assert.deepEqual((await stagedRequest(view)).model, { provider: 'acme', model: 'strong', reasoningEffort: 'high' })
})

test('changing only the effort keeps the template model', async () => {
  // The pick must capture the model that is in effect, not turn the spawn into
  // "inherit": the user asked for another effort, not for another model.
  const view = await openModal({ roster: serving(ROUTED_RESEARCHER), extras: withCatalog })
  await pickMenuOption(view, 'data-agent-roster-effort', 'low')
  assert.equal(modelTrigger(view).props['data-agent-roster-menu-value'], STRONG)
  assert.deepEqual((await stagedRequest(view)).model, { provider: 'acme', model: 'strong', reasoningEffort: 'low' })
})

test('a stored standard model with an empty provider or model reads as inherit', async () => {
  const broken = { ...TEMPLATES[0], standardModel: { provider: 'acme', model: '' } }
  const view = await openModal({ roster: serving(broken), extras: withCatalog })
  assert.equal(modelTrigger(view).props['data-agent-roster-model'], 'inherit')
  assert.equal((await stagedRequest(view)).model, null)
})

test('a template whose standard model is null starts the dialog on inherit', async () => {
  const view = await openModal({ roster: serving({ ...TEMPLATES[0], cheapModel: { provider: 'acme', model: 'cheap-1' }, highTierModel: { provider: 'acme', model: 'strong-1' } }) })
  // Only the standard tier seeds the per-spawn picker; cheap and high are
  // dispatch-only and never leak into the member model.
  assert.equal(modelTrigger(view).props['data-agent-roster-model'], 'inherit')
  assert.equal(modelTrigger(view).props['data-agent-roster-menu-value'], '')
  assert.ok(texts(modelTrigger(view)).includes('t:spawn.model.inherit'))
  assert.equal((await stagedRequest(view)).model, null)
})

test('a stored effort the catalog no longer advertises stays selectable and is staged', async () => {
  // cheap advertises no efforts; a stored `high` must not be shown as "model
  // default" while still being sent.
  const stale = { ...TEMPLATES[0], standardModel: { provider: 'acme', model: 'cheap', reasoningEffort: 'high' } }
  const view = await openModal({ roster: serving(stale), extras: withCatalog })
  assert.ok(effortAreaOn(view), 'the stored effort is offered')
  assert.equal(effortTrigger(view).props['data-agent-roster-menu-value'], 'high')
  assert.ok(texts(effortTrigger(view)).includes('high'))
  assert.deepEqual((await stagedRequest(view)).model, { provider: 'acme', model: 'cheap', reasoningEffort: 'high' })
})

test('an override is remembered per template while the dialog stays open', async () => {
  // Deliberate (SPEC): switching templates shows the NEW template's default;
  // switching back restores the pick made for that template.
  const view = await openModal({ roster: serving(ROUTED_RESEARCHER, ROUTED_SCOUT), extras: withCatalog })
  await pickMenuOption(view, 'data-agent-roster-model', CHEAP)
  const scout = 'tpl-reviewer'
  const back = 'tpl-researcher'
  await pickMenuOption(view, 'data-agent-roster-template', scout)
  assert.equal(modelTrigger(view).props['data-agent-roster-menu-value'], JSON.stringify(['acme', 'scout-1']))
  await pickMenuOption(view, 'data-agent-roster-template', back)
  assert.equal(modelTrigger(view).props['data-agent-roster-menu-value'], CHEAP)
  assert.deepEqual((await stagedRequest(view)).model, { provider: 'acme', model: 'cheap' })
})

test('a refused staging renders its error and runs no command', async () => {
  const view = await openModal({
    roster: healthyRoster({ stageSpawn: async () => ({ ok: false, error: { code: 'roster/not-found', message: 'Template gone' } }) }),
  })
  await confirmModal(view)
  const banner = errorBanner(view)
  assert.ok(banner, 'the error banner renders')
  assert.equal(banner.props['data-agent-roster-error'], 'roster/not-found')
  assert.ok(texts(banner).some((line) => line.includes('Template gone')))
  assert.deepEqual(commandLines(view), [], 'no command runs on a refused request')
  assert.ok(find(view.vdom, (node) => node.props?.['data-fake-modal'] !== undefined && node), 'still open')
})

test('a command the host does not know is reported, not silently ignored', async () => {
  // matched:false means no /agent-role is registered on this host (the host half
  // missing or too old).
  const view = await openModal({ sessions: { commandResult: { ok: true, value: { matched: false } } } })
  await confirmModal(view)
  const banner = errorBanner(view)
  assert.ok(banner, 'the error banner renders')
  assert.ok(texts(banner).some((line) => line.includes('t:command.unmatched')))
  assert.equal(find(view.vdom, (node) => node.props?.['data-agent-roster-banner'] === 'success'), undefined)
})

test('a refused command admission renders its error with the upstream code', async () => {
  const view = await openModal({
    sessions: { commandResult: { ok: false, error: { code: 'session/agent-busy', message: 'agent busy' } } },
  })
  await confirmModal(view)
  const banner = errorBanner(view)
  assert.ok(banner, 'the error banner renders')
  assert.equal(banner.props['data-agent-roster-error'], 'session/agent-busy')
  assert.ok(texts(banner).some((line) => line.includes('agent busy')))
})

test('a missing roster namespace degrades to the unavailable line, never a crash', async () => {
  const view = await openModal({ roster: null })
  assert.ok(find(view.vdom, (node) => node.props?.['data-agent-roster-note'] === 'unavailable'))
  const modal = find(view.vdom, (node) => node.props?.['data-fake-modal'] !== undefined && node)
  const confirm = inModal(modal, (node) => node.props?.['data-agent-roster-confirm'] !== undefined)
  assert.equal(confirm.props.disabled, true, 'nothing to inject without a template')
})

test('a failed template load renders the error line with the upstream message', async () => {
  const view = await openModal({
    roster: healthyRoster({ listTemplates: async () => ({ ok: false, error: { code: 'roster/storage-degraded', message: 'storage closed' } }) }),
  })
  const note = find(view.vdom, (node) => node.props?.['data-agent-roster-note'] === 'error')
  assert.ok(note, 'the failure note renders')
  assert.equal(note.props['data-agent-roster-error'], 'roster/storage-degraded')
  assert.ok(texts(note).some((line) => line.includes('storage closed')))
})

test('an empty roster points at the Settings page instead of offering a dead confirm', async () => {
  const view = await openModal({ roster: healthyRoster({ listTemplates: async () => ({ ok: true, value: [] }) }) })
  const note = find(view.vdom, (node) => node.props?.['data-agent-roster-note'] === 'empty')
  assert.ok(note, 'the empty note renders')
  const modal = find(view.vdom, (node) => node.props?.['data-fake-modal'] !== undefined && node)
  assert.equal(inModal(modal, (node) => node.props?.['data-agent-roster-confirm'] !== undefined).props.disabled, true)
})

// ---------------------------------------------------------------------------
// Settings section — the roster manager
// ---------------------------------------------------------------------------

test('the roster manager registers one settings.section entry under the loader row id', () => {
  const { recorded } = applyPlugin({})
  const entry = recorded.registers.find(({ declaration }) => declaration.name === 'settings.section')
  assert.ok(entry, 'one settings.section entry')
  assert.equal(entry.declaration.id, 'agent-roster')
  assert.equal(entry.declaration.order, 40)
})

test('the roster manager registers a bot icon on settings.section.icon under the same section id', () => {
  const { recorded, harness } = applyPlugin({})
  const entry = recorded.registers.find(({ declaration }) => declaration.name === 'settings.section.icon')
  assert.ok(entry, 'one settings.section.icon entry')
  assert.equal(entry.declaration.id, 'agent-roster', 'addressed by the section id (the shell ignores other ids)')
  assert.equal(recorded.injects.includes('settings.section.icon'), true)
  const vdom = harness.render(entry.Component, { size: 16, active: false })
  const svg = find(vdom, (node) => node.props?.['data-agent-roster-section-icon'] !== undefined)
  assert.ok(svg, 'the icon renders an svg')
  assert.equal(svg.type, 'svg')
  assert.equal(svg.props.width, 16, 'sized by the owner prop')
  assert.equal(svg.props.stroke, 'currentColor', 'tinted by the nav row (active state)')
  assert.ok(svg.props['aria-hidden'], 'decorative: the row label names the section')
  const large = harness.render(entry.Component, { size: 20, active: true })
  assert.equal(find(large, (node) => node.props?.['data-agent-roster-section-icon'] !== undefined).props.width, 20)
})

test('the card lists roles: name, description and updated time, no model chip', async () => {
  const view = await mountSection()
  const rows = findAll(view.vdom, (node) => typeof node.props?.['data-agent-roster-row'] === 'string')
  assert.deepEqual(rows.map((node) => node.props['data-agent-roster-row']), ['tpl-researcher', 'tpl-reviewer'])
  const slot = (row, marker) => contentTexts(find(row, (node) => node.props?.[marker] !== undefined))
  assert.deepEqual(rows.map((row) => slot(row, 'data-agent-roster-row-name')), [['Researcher'], ['Reviewer']])
  assert.deepEqual(rows.map((row) => slot(row, 'data-agent-roster-row-desc')), [['Finds and reads sources'], ['Reviews code diffs']])
  assert.deepEqual(rows.map((row) => slot(row, 'data-agent-roster-row-updated')),
    [['t:card.updatedAt(time=2026-11-20T08:00:00.000Z)'], ['t:card.updatedAt(time=2026-11-21T08:00:00.000Z)']], 'each row names its own updated time')
  assert.equal(findAll(view.vdom, (node) => node.props?.['data-agent-roster-row-model'] !== undefined).length, 0, 'no model chip on a role row')
  assert.equal(contentTexts(view.vdom).some((line) => line.startsWith('t:card.model')), false, 'no model text at all in the list')
  assert.ok(find(view.vdom, (node) => node.props?.['data-agent-roster-card-add'] !== undefined), 'the add button stays')
})

test('a row without a description renders no description slot', async () => {
  const view = await mountSection({ roster: healthyRoster({ listTemplates: async () => ({ ok: true, value: [{ ...TEMPLATES[0], description: '' }] }) }) })
  assert.equal(find(view.vdom, (node) => node.props?.['data-agent-roster-row-desc'] !== undefined), undefined)
  assert.ok(find(view.vdom, (node) => node.props?.['data-agent-roster-row-name'] !== undefined), 'the name still renders')
})

test('each row has icon-only edit and delete buttons named after the role', async () => {
  const view = await mountSection()
  const edits = findAll(view.vdom, (node) => node.props?.['data-agent-roster-row-edit'] !== undefined)
  const deletes = findAll(view.vdom, (node) => node.props?.['data-agent-roster-row-delete'] !== undefined)
  assert.deepEqual(edits.map((node) => node.props['data-agent-roster-row-edit']), ['tpl-researcher', 'tpl-reviewer'])
  assert.deepEqual(deletes.map((node) => node.props['data-agent-roster-row-delete']), ['tpl-researcher', 'tpl-reviewer'])
  assert.deepEqual(edits.map((node) => node.props['aria-label']), ['t:card.row.edit(name=Researcher)', 't:card.row.edit(name=Reviewer)'])
  assert.deepEqual(deletes.map((node) => node.props['aria-label']), ['t:card.row.delete(name=Researcher)', 't:card.row.delete(name=Reviewer)'])
  for (const button of [...edits, ...deletes]) {
    assert.equal(button.type, 'button', 'a host Button renders a native button')
    assert.equal(button.props['data-fake-variant'], 'ghost', 'ghost variant')
    assert.equal(button.props['data-fake-size'], 'sm', 'small size')
    assert.equal(button.props.type, 'button', 'the primitive types it')
    assert.deepEqual(contentTexts(button), [], 'icon only: no text children')
    // The icon stand-in renders null, so a text child would be the only child.
    assert.equal(button.children === null || button.children === undefined || button.children.every((child) => child === null), true, 'no rendered child but the icon')
  }
  const actions = findAll(view.vdom, (node) => node.props?.className === 'agent-roster-card-row-actions')
  assert.equal(actions.length, 2, 'each row keeps its actions container')
  assert.deepEqual(actions[0].children.map((child) => child.props['data-agent-roster-row-edit'] ?? child.props['data-agent-roster-row-delete']),
    ['tpl-researcher', 'tpl-researcher'], 'edit then delete inside the container')
  // Every native button on the page carries an accessible name: text or aria-label.
  for (const button of findAll(view.vdom, (node) => node.type === 'button')) {
    assert.ok(button.props['aria-label'] !== undefined || contentTexts(button).length > 0, 'every button is named')
  }
})

/** The tier rows of the open card form, in document order. */
const tierRows = (view) => findAll(view.vdom, (node) => typeof node.props?.['data-agent-roster-tier'] === 'string')
/** One tier's model trigger (the marker names the tier's row). */
function tierTrigger(view, marker) {
  const trigger = find(view.vdom, (node) => node.props?.[marker] !== undefined && node.props?.['data-agent-roster-menu-value'] !== undefined)
  assert.ok(trigger, `the ${marker} trigger renders`)
  return trigger
}
/** The effort trigger inside one tier row element. */
const effortTriggerIn = (row) => find(row, (node) => node.props?.['data-agent-roster-effort'] !== undefined)

test('the add form renders three tier rows in the order cheap, standard, high', async () => {
  const view = await mountSection({ extras: { models: { catalog: catalogFace } } })
  const add = find(view.vdom, (node) => node.props?.['data-agent-roster-card-add'] !== undefined)
  await view.interact(() => { add.props.onClick() })
  const rows = tierRows(view)
  assert.deepEqual(rows.map((row) => row.props['data-agent-roster-tier']), ['cheap', 'standard', 'high'])
  // Row order is also the order of the triggers in the tree.
  const markers = ['data-agent-roster-card-cheap-model', 'data-agent-roster-card-model', 'data-agent-roster-card-high-model']
  const triggers = markers.map((marker) => tierTrigger(view, marker))
  const positions = triggers.map((trigger) => findAll(view.vdom, (node) => node.props?.['data-agent-roster-menu-value'] !== undefined).indexOf(trigger))
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b), 'cheap, standard, high')
  // Default entry labels: the standard row inherits, the other rows follow it.
  assert.ok(texts(triggers[0]).includes('t:card.model.sameAsStandard'))
  assert.ok(texts(triggers[1]).includes('t:card.model.inherit'))
  assert.ok(texts(triggers[2]).includes('t:card.model.sameAsStandard'))
  // Labels above the rows.
  const labels = rows.map((row) => {
    const section = find(view.vdom, (node) => Array.isArray(node.children) && node.children.includes(row))
    return texts(section).find((text) => text.startsWith('t:card.tier.'))
  })
  assert.deepEqual(labels, ['t:card.tier.cheap', 't:card.tier.standard', 't:card.tier.high'])
})

test('the add form gates on name+prompt, defaults every tier to null, and sends no id', async () => {
  const view = await mountSection()
  const add = find(view.vdom, (node) => node.props?.['data-agent-roster-card-add'] !== undefined)
  await view.interact(() => { add.props.onClick() })
  assert.ok(find(view.vdom, (node) => node.props?.['data-agent-roster-card-form'] !== undefined))
  const save = () => find(view.vdom, (node) => node.props?.['data-agent-roster-card-save'] !== undefined)
  assert.equal(save().props.disabled, true, 'gated while incomplete')
  await typeInto(view, 'data-agent-roster-role-name', 'Market Scout')
  assert.equal(save().props.disabled, true, 'still gated without a prompt')
  await typeInto(view, 'data-agent-roster-role-prompt', 'You scout markets.')
  assert.equal(save().props.disabled, false)
  await view.interact(() => { save().props.onClick() })
  assert.equal(view.roster.saved.length, 1)
  assert.equal(view.roster.saved[0].id, undefined, 'add sends no id')
  assert.equal(view.roster.saved[0].name, 'Market Scout')
  // An untouched form stores three null tiers — and never the legacy key.
  assert.equal(view.roster.saved[0].cheapModel, null)
  assert.equal(view.roster.saved[0].standardModel, null)
  assert.equal(view.roster.saved[0].highTierModel, null)
  assert.equal('defaultModel' in view.roster.saved[0], false, 'the legacy defaultModel key is never sent')
  assert.deepEqual(Object.keys(view.roster.saved[0]).sort(), ['cheapModel', 'compactOnReuse', 'description', 'highTierModel', 'name', 'prompt', 'reuse', 'standardModel'])
})

test('the compact-on-reuse box is off by default, saves its state, and prefills only a stored true', async () => {
  const boxOf = (view) => find(find(view.vdom, (node) => node.props?.['data-agent-roster-compact'] !== undefined),
    (node) => node.props?.['data-agent-roster-compact-input'] !== undefined)
  // New template: unchecked, and an untouched save sends false.
  const fresh = await mountSection()
  await fresh.interact(() => { find(fresh.vdom, (node) => node.props?.['data-agent-roster-card-add'] !== undefined).props.onClick() })
  assert.equal(boxOf(fresh).props.checked, false)
  assert.ok(texts(find(fresh.vdom, (node) => node.props?.['data-agent-roster-compact-hint'] !== undefined)).includes('t:card.compact.hint'))
  await typeInto(fresh, 'data-agent-roster-role-name', 'Market Scout')
  await typeInto(fresh, 'data-agent-roster-role-prompt', 'You scout markets.')
  await fresh.interact(() => { boxOf(fresh).props.onChange({ target: { checked: true } }) })
  assert.equal(boxOf(fresh).props.checked, true)
  await fresh.interact(() => { find(fresh.vdom, (node) => node.props?.['data-agent-roster-card-save'] !== undefined).props.onClick() })
  assert.equal(fresh.roster.saved[0].compactOnReuse, true)
  assert.equal(boxOf(fresh), undefined, 'a successful save closes the form')
  // A second template left untouched sends an explicit false, never an omitted key.
  await fresh.interact(() => { find(fresh.vdom, (node) => node.props?.['data-agent-roster-card-add'] !== undefined).props.onClick() })
  await typeInto(fresh, 'data-agent-roster-role-name', 'Market Writer')
  await typeInto(fresh, 'data-agent-roster-role-prompt', 'You write about markets.')
  await fresh.interact(() => { find(fresh.vdom, (node) => node.props?.['data-agent-roster-card-save'] !== undefined).props.onClick() })
  assert.equal(fresh.roster.saved[1].compactOnReuse, false)
  // Edit: a stored true prefills the box; a stored false or none does not.
  for (const [stored, expected] of [[true, true], [false, false], [undefined, false]]) {
    const edit = await mountSection({
      roster: healthyRoster({ listTemplates: async () => ({ ok: true, value: [{ ...TEMPLATES[0], ...(stored === undefined ? {} : { compactOnReuse: stored }) }] }) }),
    })
    await edit.interact(() => { find(edit.vdom, (node) => node.props?.['data-agent-roster-row-edit'] !== undefined).props.onClick() })
    assert.equal(boxOf(edit).props.checked, expected)
  }
})

test('edit prefills the shared fields and saves through saveTemplate with the id', async () => {
  const view = await mountSection()
  const edit = findAll(view.vdom, (node) => node.props?.['data-agent-roster-row-edit'] !== undefined)[1]
  await view.interact(() => { edit.props.onClick() })
  const name = find(view.vdom, (node) => typeof node.props?.['data-agent-roster-role-name'] === 'string')
  assert.equal(name.props.value, 'Reviewer')
  await typeInto(view, 'data-agent-roster-role-prompt', 'You review diffs mercilessly.')
  const save = find(view.vdom, (node) => node.props?.['data-agent-roster-card-save'] !== undefined)
  await view.interact(() => { save.props.onClick() })
  assert.equal(view.roster.saved.length, 1)
  assert.equal(view.roster.saved[0].id, 'tpl-reviewer')
  assert.equal(view.roster.saved[0].prompt, 'You review diffs mercilessly.')
})

test('the standard-model picker offers the catalog through the host dropdown and sends a ModelRef', async () => {
  const view = await mountSection({ extras: { models: { catalog: catalogFace } } })
  const add = find(view.vdom, (node) => node.props?.['data-agent-roster-card-add'] !== undefined)
  await view.interact(() => { add.props.onClick() })
  await typeInto(view, 'data-agent-roster-role-name', 'Market Scout')
  await typeInto(view, 'data-agent-roster-role-prompt', 'You scout markets.')
  await pickMenuOption(view, 'data-agent-roster-card-model', JSON.stringify(['acme', 'strong']))
  const save = find(view.vdom, (node) => node.props?.['data-agent-roster-card-save'] !== undefined)
  await view.interact(() => { save.props.onClick() })
  assert.deepEqual(view.roster.saved[0].standardModel, { provider: 'acme', model: 'strong' })
  assert.equal(view.roster.saved[0].cheapModel, null)
  assert.equal(view.roster.saved[0].highTierModel, null)
})

test('a template standardModel prefills the editor losslessly even without a catalog', async () => {
  const view = await mountSection({
    roster: healthyRoster({ listTemplates: async () => ({ ok: true, value: [{ ...TEMPLATES[0], standardModel: { provider: 'acme', model: 'custom-1' } }] }) }),
  })
  const edit = find(view.vdom, (node) => node.props?.['data-agent-roster-row-edit'] !== undefined)
  await view.interact(() => { edit.props.onClick() })
  const trigger = tierTrigger(view, 'data-agent-roster-card-model')
  assert.equal(trigger.props['data-agent-roster-menu-value'], JSON.stringify(['acme', 'custom-1']))
  assert.ok(texts(trigger).includes('acme / custom-1'))
  // The other rows start on their defaults, not on the stored standard model.
  assert.equal(tierTrigger(view, 'data-agent-roster-card-cheap-model').props['data-agent-roster-menu-value'], '')
  assert.equal(tierTrigger(view, 'data-agent-roster-card-high-model').props['data-agent-roster-menu-value'], '')
})

test('in one tier row the model trigger and the effort trigger are siblings under the marked row element', async () => {
  const view = await mountSection({ extras: { models: { catalog: catalogFace } } })
  const add = find(view.vdom, (node) => node.props?.['data-agent-roster-card-add'] !== undefined)
  await view.interact(() => { add.props.onClick() })
  const standard = tierRows(view).find((row) => row.props['data-agent-roster-tier'] === 'standard')
  assert.ok(standard, 'the standard row carries its marker')
  assert.ok(String(standard.props.className).split(/\s+/).includes('agent-roster-tier-row'), 'the marked element is the row wrapper')
  const tierSections = findAll(view.vdom, (node) => node.type === 'section'
    && String(node.props?.className ?? '').split(/\s+/).includes('agent-roster-tier-section'))
  assert.equal(tierSections.length, 3, 'each tier row sits in a section marked as a tier section, so the hairline rule skips the group')
  assert.equal(tierSections.filter((node) => node.children?.some((child) => child?.props?.['data-agent-roster-tier'] === 'standard')).length, 1)
  // Each trigger sits inside its own menu root; the two roots are the row's
  // two children — siblings, side by side, under the marked wrapper.
  const model = tierTrigger(view, 'data-agent-roster-card-model')
  const effort = find(standard, (node) => node.props?.['data-agent-roster-effort'] !== undefined)
  assert.ok(find(standard, (node) => node === model), 'the model trigger is inside the marked row')
  assert.ok(effort, 'the effort trigger is inside the marked row (always mounted)')
  assert.equal(standard.children.length, 2)
  assert.ok(find(standard.children[0], (node) => node === model))
  assert.ok(find(standard.children[1], (node) => node === effort))
  // The effort area is mounted but hidden while the inherit entry is chosen.
  assert.equal(standard.children[1].props['data-agent-roster-effort-area'], 'off')
  assert.equal(standard.children[1].props.hidden, true)
  // The dialog keeps the stacked layout: the model section's effort block is
  // a direct child of the section, not of any tier row.
  const dialog = await openModal({ extras: withCatalog })
  assert.equal(tierRows(dialog).length, 0, 'no tier row markers in the dialog')
  const section = find(dialog.vdom, (node) => node.props?.['data-agent-roster-section'] === 'model')
  assert.equal(section.children.length, 3, 'label, model menu, effort block — stacked')
  assert.equal(section.children.some((child) => child.props?.['data-agent-roster-tier'] !== undefined), false)
})

test('editing a template with a stored standard model and effort shows both, and an effort change keeps the model', async () => {
  const stored = { provider: 'acme', model: 'strong', reasoningEffort: 'low' }
  const view = await mountSection({
    roster: healthyRoster({ listTemplates: async () => ({ ok: true, value: [{ ...TEMPLATES[0], standardModel: stored }] }) }),
    extras: { models: { catalog: catalogFace } },
  })
  const edit = find(view.vdom, (node) => node.props?.['data-agent-roster-row-edit'] !== undefined)
  await view.interact(() => { edit.props.onClick() })
  // Re-resolved per call: every interact() renders a fresh vdom snapshot.
  const standard = () => tierRows(view).find((row) => row.props['data-agent-roster-tier'] === 'standard')
  const effort = () => find(standard(), (node) => node.props?.['data-agent-roster-effort'] !== undefined)
  assert.equal(tierTrigger(view, 'data-agent-roster-card-model').props['data-agent-roster-menu-value'], STRONG)
  assert.ok(effort(), 'the effort trigger renders on the standard row')
  assert.equal(effort().props['data-agent-roster-menu-value'], 'low')
  assert.equal(standard().children[1].props['data-agent-roster-effort-area'], 'on')
  await pickOptionOn(view, effort(), 'high')
  assert.equal(effort().props['data-agent-roster-menu-value'], 'high')
  assert.equal(tierTrigger(view, 'data-agent-roster-card-model').props['data-agent-roster-menu-value'], STRONG, 'the effort change leaves the model')
  const save = find(view.vdom, (node) => node.props?.['data-agent-roster-card-save'] !== undefined)
  await view.interact(() => { save.props.onClick() })
  assert.deepEqual(view.roster.saved[0].standardModel, { provider: 'acme', model: 'strong', reasoningEffort: 'high' })
})

/**
 * The delete dialog's wrapper — always mounted; the Modal's `open` flag
 * carries the state. The real Modal returns null when closed (Modal.tsx:57),
 * so "closed" reads as: the dialog node is absent from the tree.
 */
const deleteDialog = (view) => find(view.vdom, (node) => node.props?.['data-agent-roster-delete-dialog'] !== undefined)
const dialogModal = (view) => find(deleteDialog(view), (node) => node.props?.['data-fake-modal'] !== undefined)
const dialogOpen = (view) => deleteDialog(view) !== undefined && dialogModal(view) !== undefined
/** "The dialog is closed": the wrapper is still mounted, the Modal node inside it is not. */
const dialogClosed = (view) => deleteDialog(view) !== undefined && dialogModal(view) === undefined
const dialogTexts = (view) => contentTexts(deleteDialog(view))
const dialogButton = (view, marker) => find(deleteDialog(view), (node) => node.props?.[marker] !== undefined)
const rowDelete = (view, index) => findAll(view.vdom, (node) => node.props?.['data-agent-roster-row-delete'] !== undefined)[index]
const rowEdit = (view, index) => findAll(view.vdom, (node) => node.props?.['data-agent-roster-row-edit'] !== undefined)[index]
const rowIds = (view) => findAll(view.vdom, (node) => typeof node.props?.['data-agent-roster-row'] === 'string').map((node) => node.props['data-agent-roster-row'])

test('delete opens one warning dialog naming the template; cancel closes it without deleting', async () => {
  const view = await mountSection()
  assert.ok(dialogClosed(view), 'no dialog before a click: the dialog node is gone')
  await view.interact(() => { rowDelete(view, 1).props.onClick() })
  assert.ok(dialogOpen(view), 'the dialog opens')
  assert.equal(findAll(view.vdom, (node) => node.props?.['data-agent-roster-delete-dialog'] !== undefined).length, 1, 'one dialog')
  const modal = dialogModal(view)
  assert.equal(modal.props.title, 't:card.delete.title')
  assert.ok(dialogTexts(view).includes('t:card.delete.body(name=Reviewer)'), 'the body names the clicked template')
  assert.equal(modal.props.tone, 'warning', 'a warning dialog')
  assert.equal(modal.props.closeLabel, 't:card.cancel')
  const cancel = dialogButton(view, 'data-agent-roster-delete-cancel')
  const confirm = dialogButton(view, 'data-agent-roster-delete-confirm')
  assert.ok(cancel && confirm, 'both actions render')
  assert.equal(cancel.props['data-fake-variant'], 'ghost', 'cancel is a ghost button')
  assert.equal(cancel.props['data-modal-autofocus'], true, 'cancel takes the initial focus')
  assert.deepEqual(contentTexts(cancel), ['t:card.cancel'])
  assert.equal(confirm.props['data-fake-variant'], 'primary', 'delete is the primary button')
  assert.equal(confirm.props['data-modal-autofocus'], undefined, 'the destructive button does not take focus')
  assert.deepEqual(contentTexts(confirm), ['t:card.delete.confirm'])
  await view.interact(() => { cancel.props.onClick() })
  assert.ok(dialogClosed(view), 'cancel closes the dialog: the dialog node is gone')
  assert.deepEqual(view.roster.deleted, [], 'cancel deletes nothing')
  assert.deepEqual(rowIds(view), ['tpl-researcher', 'tpl-reviewer'], 'the list is untouched')
})

test('Escape and mask close (onClose) just close the dialog', async () => {
  const view = await mountSection()
  await view.interact(() => { rowDelete(view, 0).props.onClick() })
  await view.interact(() => { dialogModal(view).props.onClose() })
  assert.ok(dialogClosed(view), 'onClose closes the dialog: the dialog node is gone')
  assert.deepEqual(view.roster.deleted, [])
  assert.deepEqual(rowIds(view), ['tpl-researcher', 'tpl-reviewer'])
})

test('confirm calls deleteTemplate(id) once, closes the dialog and reloads the list without the row', async () => {
  const deleted = []
  const remaining = TEMPLATES.filter((tpl) => tpl.id !== 'tpl-reviewer')
  let lists = 0
  const view = await mountSection({ roster: healthyRoster({
    listTemplates: async () => { lists += 1; return { ok: true, value: deleted.includes('tpl-reviewer') ? remaining : TEMPLATES } },
    deleteTemplate: async (id) => { deleted.push(id); return { ok: true, value: { deleted: true } } },
  }) })
  const listsBefore = lists
  await view.interact(() => { rowDelete(view, 1).props.onClick() })
  await view.interact(() => { dialogButton(view, 'data-agent-roster-delete-confirm').props.onClick() })
  assert.deepEqual(deleted, ['tpl-reviewer'], 'one delete call for the clicked row')
  assert.ok(dialogClosed(view), 'the dialog closed: the dialog node is gone')
  assert.ok(lists > listsBefore, 'the list re-read after the delete')
  assert.deepEqual(rowIds(view), ['tpl-researcher'], 'the row is gone')
  assert.equal(find(view.vdom, (node) => node.props?.['data-agent-roster-error'] !== undefined), undefined, 'no error banner after a success')
})

test('the dialog always names the row clicked last: cancel A then delete B', async () => {
  const view = await mountSection()
  await view.interact(() => { rowDelete(view, 0).props.onClick() })
  assert.ok(dialogTexts(view).includes('t:card.delete.body(name=Researcher)'))
  await view.interact(() => { dialogButton(view, 'data-agent-roster-delete-cancel').props.onClick() })
  await view.interact(() => { rowDelete(view, 1).props.onClick() })
  assert.ok(dialogTexts(view).includes('t:card.delete.body(name=Reviewer)'), 'the dialog names B')
  assert.equal(dialogTexts(view).some((line) => line.includes('Researcher')), false, 'and not A')
  await view.interact(() => { dialogButton(view, 'data-agent-roster-delete-confirm').props.onClick() })
  assert.deepEqual(view.roster.deleted, ['tpl-reviewer'], 'the delete targets B')
})

test('after editing a template, the dialog still names the row that was clicked', async () => {
  const view = await mountSection()
  await view.interact(() => { rowEdit(view, 1).props.onClick() })
  assert.ok(find(view.vdom, (node) => node.props?.['data-agent-roster-card-form'] !== undefined), 'the editor opened for Reviewer')
  assert.equal(rowDelete(view, 0), undefined, 'the list is not on the page while the editor is open')
  await view.interact(() => { find(view.vdom, (node) => node.props?.['data-agent-roster-card-cancel'] !== undefined).props.onClick() })
  await view.interact(() => { rowDelete(view, 1).props.onClick() })
  assert.ok(dialogTexts(view).includes('t:card.delete.body(name=Reviewer)'))
  await view.interact(() => { dialogButton(view, 'data-agent-roster-delete-cancel').props.onClick() })
  // Editing from an open dialog is impossible (the modal covers the page),
  // but a dialog left open across an editor round-trip must never surface:
  // open the editor, come back, and the dialog is still closed.
  await view.interact(() => { rowEdit(view, 0).props.onClick() })
  await view.interact(() => { find(view.vdom, (node) => node.props?.['data-agent-roster-card-cancel'] !== undefined).props.onClick() })
  assert.ok(dialogClosed(view), 'no stale dialog after the editor round-trip: the dialog node is gone')
})

test('a failed delete shows the error banner and closes the dialog', async () => {
  const view = await mountSection({ roster: healthyRoster({ deleteTemplate: async () => ({ ok: false, error: { code: 'roster/not-found', message: 'gone' } }) }) })
  await view.interact(() => { rowDelete(view, 1).props.onClick() })
  await view.interact(() => { dialogButton(view, 'data-agent-roster-delete-confirm').props.onClick() })
  assert.ok(dialogClosed(view), 'the dialog closed: the dialog node is gone')
  const deleteError = find(view.vdom, (node) => node.props?.['data-agent-roster-error'] === 'roster/not-found')
  assert.ok(deleteError, 'the delete failure banner renders')
  assert.ok(deleteError.props.role === 'alert', 'the banner is the existing alert')
  assert.ok(contentTexts(deleteError).some((line) => line.includes('gone')), 'the upstream message shows')
  assert.deepEqual(rowIds(view), ['tpl-researcher', 'tpl-reviewer'], 'the row stays')
  // Opening the dialog again starts clean.
  await view.interact(() => { rowDelete(view, 0).props.onClick() })
  assert.ok(dialogTexts(view).includes('t:card.delete.body(name=Researcher)'))
})

test('delete buttons are disabled while a delete is in flight, and a second delete is refused', async () => {
  let release
  const view = await mountSection({ roster: healthyRoster({ deleteTemplate: (id) => new Promise((resolve) => {
    view.roster.deleted.push(id)
    release = () => resolve({ ok: true, value: { deleted: true } })
  }) }) })
  await view.interact(() => { rowDelete(view, 1).props.onClick() })
  let pending
  // Two clicks on Confirm inside one render: the second must be refused.
  view.harness.React.act(() => {
    pending = dialogButton(view, 'data-agent-roster-delete-confirm').props.onClick()
    dialogButton(view, 'data-agent-roster-delete-confirm').props.onClick()
  })
  await view.interact()
  assert.deepEqual(view.roster.deleted, ['tpl-reviewer'], 'the double click issued one delete')
  assert.equal(rowDelete(view, 0).props.disabled, true, 'other rows cannot start a delete')
  assert.equal(rowDelete(view, 1).props.disabled, true)
  await view.interact(() => { release() })
  await pending
  await view.interact()
  assert.deepEqual(view.roster.deleted, ['tpl-reviewer'], 'only one delete was issued')
  assert.equal(rowDelete(view, 0).props.disabled, false, 're-enabled afterwards')
})

test('card save and delete failures render bilingual error lines', async () => {
  const view = await mountSection({
    roster: healthyRoster({
      saveTemplate: async () => ({ ok: false, error: { code: 'roster/name-taken', message: 'name taken' } }),
      deleteTemplate: async () => ({ ok: false, error: { code: 'roster/not-found', message: 'gone' } }),
    }),
  })
  const edit = findAll(view.vdom, (node) => node.props?.['data-agent-roster-row-edit'] !== undefined)[0]
  await view.interact(() => { edit.props.onClick() })
  const save = find(view.vdom, (node) => node.props?.['data-agent-roster-card-save'] !== undefined)
  await view.interact(() => { save.props.onClick() })
  const saveError = find(view.vdom, (node) => node.props?.['data-agent-roster-error'] === 'roster/name-taken')
  assert.ok(saveError, 'the save failure line renders')
  assert.ok(texts(saveError).some((line) => line.includes('name taken')))
  const cancel = find(view.vdom, (node) => node.props?.['data-agent-roster-card-cancel'] !== undefined)
  await view.interact(() => { cancel.props.onClick() })
  await view.interact(() => { rowDelete(view, 0).props.onClick() })
  await view.interact(() => { find(deleteDialog(view), (node) => node.props?.['data-agent-roster-delete-confirm'] !== undefined).props.onClick() })
  const deleteError = find(view.vdom, (node) => node.props?.['data-agent-roster-error'] === 'roster/not-found')
  assert.ok(deleteError, 'the delete failure line renders')
  assert.ok(texts(deleteError).some((line) => line.includes('gone')))
})

test('card cancel returns to the list without writing anything', async () => {
  const view = await mountSection()
  const add = find(view.vdom, (node) => node.props?.['data-agent-roster-card-add'] !== undefined)
  await view.interact(() => { add.props.onClick() })
  const cancel = find(view.vdom, (node) => node.props?.['data-agent-roster-card-cancel'] !== undefined)
  await view.interact(() => { cancel.props.onClick() })
  assert.equal(find(view.vdom, (node) => node.props?.['data-agent-roster-card-form'] !== undefined), undefined)
  assert.equal(view.roster.saved.length, 0)
})

test('a not-ok listTemplates result renders the failure line, not the empty note', async () => {
  const view = await mountSection({
    roster: healthyRoster({ listTemplates: async () => ({ ok: false, error: { code: 'roster/storage-degraded', message: 'closed' } }) }),
  })
  const note = find(view.vdom, (node) => node.props?.['data-agent-roster-note'] === 'error')
  assert.ok(note, 'the failure note renders')
  assert.equal(find(view.vdom, (node) => node.props?.['data-agent-roster-note'] === 'empty'), undefined)
})

test('a host half without stageSpawn is reported as too old and runs no command', async () => {
  const view = await openModal({ roster: healthyRoster({ stageSpawn: undefined }) })
  await confirmModal(view)
  const banner = errorBanner(view)
  assert.ok(banner, 'the error banner renders')
  assert.ok(texts(banner).some((line) => line.includes('t:command.noStage')), 'a dedicated message, not the channel one')
  assert.deepEqual(commandLines(view), [])
})

test('a second confirm while the first is in flight stages nothing more', async () => {
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const view = await openModal({ sessions: { commandResult: pending } })
  const confirmButton = () => {
    const modal = find(view.vdom, (node) => node.props?.['data-fake-modal'] !== undefined && node)
    return inModal(modal, (node) => node.props?.['data-agent-roster-confirm'] !== undefined)
  }
  await view.interact(() => { confirmButton().props.onClick() })
  assert.equal(view.roster.staged.length, 1)
  assert.equal(confirmButton().props.disabled, true, 'the confirm is disabled while in flight')
  await view.interact(() => { confirmButton().props.onClick() })
  assert.equal(view.roster.staged.length, 1, 'the guarded click stages nothing')
  release({ ok: true, value: { matched: true } })
  await view.interact()
  assert.deepEqual(commandLines(view), ['/agent-role'])
  assert.ok(find(view.vdom, (node) => node.props?.['data-agent-roster-banner'] === 'success'), 'the first request completes')
})

// ---------------------------------------------------------------------------
// Tiers and reuse: the editor fields, the row chip, the high-tier use log

test('the use block shows the route that ran and marks a record that fell back to the standard route', async () => {
  const standard = { provider: 'acme', model: 'cheap', reasoningEffort: 'low' }
  const high = { provider: 'acme', model: 'strong' }
  const templates = [
    { ...TEMPLATES[1], standardModel: standard, highTierModel: null },
    { ...TEMPLATES[0], standardModel: standard, highTierModel: high },
  ]
  const log = [
    // Fell back: the template has no high tier and the standard route ran.
    { id: 'use-fallback', at: '2026-11-26T09:30:00.000Z', sessionId: 'sess-1', templateId: 'tpl-reviewer', templateName: 'Reviewer', memberName: 'reviewer-diff', reason: 'no high tier stored', appliedModel: { provider: 'acme', model: 'cheap', reasoningEffort: 'deep' } },
    // A real escalation: the applied route IS the template's high tier.
    { id: 'use-escalated', at: '2026-11-26T09:00:00.000Z', sessionId: 'sess-2', templateId: 'tpl-researcher', templateName: 'Researcher', memberName: 'researcher-sources', reason: 'deep read', appliedModel: { provider: 'acme', model: 'strong', reasoningEffort: 'high' } },
    // A template whose standard tier inherits: the route alone proves nothing.
    { id: 'use-inherit-standard', at: '2026-11-26T08:00:00.000Z', sessionId: 'sess-3', templateId: 'tpl-plain', templateName: 'Plain', memberName: 'plain-1', reason: 'asked', appliedModel: { provider: 'acme', model: 'cheap' } },
    // The template is gone: the route shows, no mark.
    { id: 'use-deleted', at: '2026-11-26T07:00:00.000Z', sessionId: 'sess-4', templateId: 'tpl-gone', templateName: 'Gone', memberName: 'gone-1', reason: 'anything', appliedModel: { provider: 'acme', model: 'cheap' } },
    // The child inherited the session route.
    { id: 'use-inherit', at: '2026-11-26T06:00:00.000Z', sessionId: 'sess-5', templateId: 'tpl-reviewer', templateName: 'Reviewer', memberName: 'reviewer-2', reason: 'no high tier stored', appliedModel: null },
    // A record written before the applied route was stored.
    { id: 'use-legacy', at: '2026-11-26T05:00:00.000Z', sessionId: 'sess-6', templateId: 'tpl-reviewer', templateName: 'Reviewer', memberName: 'reviewer-3', reason: 'old record' },
  ]
  const view = await mountSection({
    roster: healthyRoster({
      listTemplates: async () => ({ ok: true, value: [...templates, { ...TEMPLATES[0], id: 'tpl-plain', name: 'Plain', standardModel: null, highTierModel: null }] }),
      listHighTierUse: async () => ({ ok: true, value: log }),
    }),
  })
  const row = (id) => find(view.vdom, (node) => node.props?.['data-agent-roster-use-row'] === id)
  const applied = (id) => find(row(id), (node) => node.props?.['data-agent-roster-use-applied'] !== undefined)
  const fallback = (id) => find(row(id), (node) => node.props?.['data-agent-roster-use-fallback'] !== undefined)
  const appliedText = (id) => contentTexts(applied(id)).join('|')

  assert.equal(applied('use-fallback').props['data-agent-roster-use-applied'], 'acme / cheap')
  assert.equal(appliedText('use-fallback'), 't:card.use.applied(model=t:card.use.route(provider=acme,model=cheap))')
  assert.ok(fallback('use-fallback'), 'the standard route under a high-tier request is marked')
  assert.equal(contentTexts(fallback('use-fallback')).join('|'), 't:card.use.fallback')
  // The mark follows the applied route, which follows the reason.
  const order = ['data-agent-roster-use-reason', 'data-agent-roster-use-applied', 'data-agent-roster-use-fallback']
    .map((marker) => row('use-fallback').children.flat(Infinity).findIndex((child) => child?.props?.[marker] !== undefined))
  assert.deepEqual(order.map((position) => position !== -1), [true, true, true])
  assert.ok(order[1] > order[0] && order[2] > order[1], 'reason, then the applied route, then the mark')

  assert.equal(appliedText('use-escalated'), 't:card.use.applied(model=t:card.use.route(provider=acme,model=strong))')
  assert.equal(fallback('use-escalated'), undefined, 'the high tier running is not a fallback')

  assert.equal(appliedText('use-inherit-standard'), 't:card.use.applied(model=t:card.use.route(provider=acme,model=cheap))')
  assert.equal(fallback('use-inherit-standard'), undefined, 'an inherit-only standard route cannot be fallen back to')

  assert.equal(appliedText('use-deleted'), 't:card.use.applied(model=t:card.use.route(provider=acme,model=cheap))')
  assert.equal(fallback('use-deleted'), undefined, 'a deleted template proves nothing')

  for (const id of ['use-inherit', 'use-legacy']) {
    assert.equal(appliedText(id), 't:card.use.applied.inherit', `${id}: no stored route reads as the session route`)
    assert.equal(fallback(id), undefined, `${id}: inherit is never marked`)
  }
  assert.equal(findAll(view.vdom, (node) => node.props?.['data-agent-roster-use-fallback'] !== undefined).length, 1, 'exactly one mark')
})

test('the use block still renders its empty and failed states without a template list', async () => {
  // The block is a child of the page; the manager's own failures must not
  // change the use block's states.
  const view = await mountSection({
    roster: healthyRoster({
      listTemplates: async () => ({ ok: false, error: { code: 'roster/storage-degraded', message: 'closed' } }),
      listHighTierUse: async () => ({ ok: true, value: [{ ...USE_LOG[0], appliedModel: { provider: 'acme', model: 'cheap' } }] }),
    }),
  })
  const applied = find(view.vdom, (node) => node.props?.['data-agent-roster-use-applied'] !== undefined)
  assert.ok(applied, 'the route still renders when the template list failed to load')
  assert.equal(find(view.vdom, (node) => node.props?.['data-agent-roster-use-fallback'] !== undefined), undefined)
})

// ---------------------------------------------------------------------------

/** Two newest-first high-tier use records with invented ids. */
const USE_LOG = [
  { id: 'use-2', at: '2026-11-26T09:30:00.000Z', sessionId: 'sess-9', templateId: 'tpl-reviewer', templateName: 'Reviewer', memberName: 'reviewer-diff', reason: 'task needs a deep diff read' },
  { id: 'use-1', at: '2026-11-25T16:00:00.000Z', sessionId: 'sess-8', templateId: 'tpl-researcher', templateName: 'Researcher', memberName: 'researcher-sources', reason: 'role says so' },
]

test('the form saves the cheap and high-tier models and the reuse policy', async () => {
  const view = await mountSection({ extras: { models: { catalog: catalogFace } } })
  const add = find(view.vdom, (node) => node.props?.['data-agent-roster-card-add'] !== undefined)
  await view.interact(() => { add.props.onClick() })
  await typeInto(view, 'data-agent-roster-role-name', 'Market Scout')
  await typeInto(view, 'data-agent-roster-role-prompt', 'You scout markets.')
  const high = () => find(view.vdom, (node) => node.props?.['data-agent-roster-card-high-model'] !== undefined)
  const cheap = () => find(view.vdom, (node) => node.props?.['data-agent-roster-card-cheap-model'] !== undefined)
  const reuse = () => find(view.vdom, (node) => node.props?.['data-agent-roster-reuse'] !== undefined)
  const reuseTabs = () => findAll(reuse(), (node) => node.props?.role === 'tab')
  assert.equal(high().props['data-agent-roster-card-high-model'], 'none', 'high tier starts as "same as standard"')
  assert.equal(high().props['data-agent-roster-menu-value'], '')
  assert.ok(texts(high()).includes('t:card.model.sameAsStandard'))
  assert.equal(cheap().props['data-agent-roster-card-cheap-model'], 'none', 'cheap starts as "same as standard"')
  assert.ok(texts(cheap()).includes('t:card.model.sameAsStandard'))
  assert.deepEqual(reuseTabs().map((tab) => tab.props['aria-selected']), [true, false], 'reuse defaults to role')
  assert.deepEqual(
    reuseTabs().map((tab) => texts(tab).find((text) => text.startsWith('t:'))), ['t:card.reuse.role', 't:card.reuse.task'])
  assert.equal(find(reuse(), (node) => node.props?.role === 'tablist').props['aria-label'], 't:card.reuse')
  const hint = () => find(reuse(), (node) => node.props?.['data-agent-roster-reuse-hint'] !== undefined)
  const hintText = () => texts(hint()).find((text) => text.startsWith('t:card.reuse.hint.'))
  assert.equal(hintText(), 't:card.reuse.hint.role', 'the panel shows the selected mode\'s hint')
  assert.equal(hint().props.id, 'agent-roster-card-reuse-role-panel', 'the panel id matches the selected tab\'s aria-controls')
  assert.equal(hint().props.role, 'tabpanel')
  assert.equal(hint().props['aria-labelledby'], 'agent-roster-card-reuse-role')
  const roleTab = reuseTabs().find((tab) => texts(tab).includes('t:card.reuse.role'))
  assert.equal(roleTab.props['aria-controls'], 'agent-roster-card-reuse-role-panel', 'the selected tab controls the rendered panel')
  await pickMenuOption(view, 'data-agent-roster-card-model', JSON.stringify(['acme', 'cheap']))
  await pickMenuOption(view, 'data-agent-roster-card-cheap-model', JSON.stringify(['acme', 'cheap']))
  await pickMenuOption(view, 'data-agent-roster-card-high-model', JSON.stringify(['acme', 'strong']))
  // Drive the real control: click the segment labelled with the task label.
  await view.interact(() => { reuseTabs().find((tab) => texts(tab).includes('t:card.reuse.task')).props.onClick() })
  assert.deepEqual(reuseTabs().map((tab) => tab.props['aria-selected']), [false, true])
  assert.equal(hintText(), 't:card.reuse.hint.task', 'the hint follows the switch')
  assert.equal(hint().props.id, 'agent-roster-card-reuse-task-panel')
  assert.equal(hint().props['aria-labelledby'], 'agent-roster-card-reuse-task')
  const save = find(view.vdom, (node) => node.props?.['data-agent-roster-card-save'] !== undefined)
  await view.interact(() => { save.props.onClick() })
  assert.deepEqual(view.roster.saved[0].standardModel, { provider: 'acme', model: 'cheap' })
  assert.deepEqual(view.roster.saved[0].cheapModel, { provider: 'acme', model: 'cheap' })
  assert.deepEqual(view.roster.saved[0].highTierModel, { provider: 'acme', model: 'strong' })
  assert.equal(view.roster.saved[0].reuse, 'task')
})

test('edit prefills the stored cheap and high tiers and reuse, and clearing them saves null', async () => {
  const highRef = { provider: 'acme', model: 'custom-2', reasoningEffort: 'deep' }
  const cheapRef = { provider: 'acme', model: 'custom-0' }
  const view = await mountSection({
    roster: healthyRoster({ listTemplates: async () => ({ ok: true, value: [{ ...TEMPLATES[0], standardModel: { provider: 'acme', model: 'custom-1' }, cheapModel: cheapRef, highTierModel: highRef, reuse: 'task' }] }) }),
  })
  const edit = find(view.vdom, (node) => node.props?.['data-agent-roster-row-edit'] !== undefined)
  await view.interact(() => { edit.props.onClick() })
  const high = () => find(view.vdom, (node) => node.props?.['data-agent-roster-card-high-model'] !== undefined)
  assert.equal(high().props['data-agent-roster-menu-value'], JSON.stringify(['acme', 'custom-2']), 'stored high tier prefills losslessly')
  assert.equal(tierTrigger(view, 'data-agent-roster-card-cheap-model').props['data-agent-roster-menu-value'], JSON.stringify(['acme', 'custom-0']), 'stored cheap tier prefills losslessly')
  const reuse = () => find(view.vdom, (node) => node.props?.['data-agent-roster-reuse'] !== undefined)
  assert.deepEqual(findAll(reuse(), (node) => node.props?.role === 'tab').map((tab) => tab.props['aria-selected']), [false, true])
  // The menu's none row has key '' (ModelMenu noneLabel entry).
  await pickMenuOption(view, 'data-agent-roster-card-high-model', '')
  await pickMenuOption(view, 'data-agent-roster-card-cheap-model', '')
  const save = find(view.vdom, (node) => node.props?.['data-agent-roster-card-save'] !== undefined)
  await view.interact(() => { save.props.onClick() })
  assert.equal(view.roster.saved[0].highTierModel, null, 'an explicit null clears the stored high tier')
  assert.equal(view.roster.saved[0].cheapModel, null, 'an explicit null clears the stored cheap tier')
  assert.deepEqual(view.roster.saved[0].standardModel, { provider: 'acme', model: 'custom-1' }, 'the untouched standard tier round-trips')
  assert.equal(view.roster.saved[0].reuse, 'task')
})

test('a template row stays a role row whatever tiers are stored', async () => {
  const view = await mountSection({
    roster: healthyRoster({ listTemplates: async () => ({ ok: true, value: [
      { ...TEMPLATES[0], standardModel: { provider: 'acme', model: 'custom-1' }, highTierModel: { provider: 'acme', model: 'custom-2' } },
      { ...TEMPLATES[1], standardModel: null, highTierModel: null },
    ] }) }),
  })
  const lines = contentTexts(view.vdom)
  assert.equal(lines.some((line) => line.includes('custom-1') || line.includes('chip') || line.includes('inherit')), false, 'no tier model text in the list')
  assert.equal(findAll(view.vdom, (node) => node.props?.['data-agent-roster-row-model'] !== undefined).length, 0)
})

test('the high-tier use block lists records with their reason, or the empty note', async () => {
  const view = await mountSection({ roster: healthyRoster({ listHighTierUse: async () => ({ ok: true, value: USE_LOG }) }) })
  const block = find(view.vdom, (node) => node.props?.['data-agent-roster-use'] !== undefined)
  assert.ok(block, 'the use block renders')
  const settings = find(view.vdom, (node) => node.props?.['data-agent-roster-settings'] !== undefined)
  const positions = ['data-agent-roster-card', 'data-agent-roster-use'].map((marker) =>
    settings.children.flat(Infinity).findIndex((child) => child?.props?.[marker] !== undefined))
  assert.deepEqual(positions.map((position) => position !== -1), [true, true])
  assert.ok(positions[1] > positions[0], 'the use block renders after the manager')
  assert.ok(texts(block).includes('t:card.use.title'))
  assert.equal(find(view.vdom, (node) => node.props?.['data-agent-roster-use-empty'] !== undefined), undefined, 'no empty note over records')
  const rows = findAll(view.vdom, (node) => node.props?.['data-agent-roster-use-row'] !== undefined)
  assert.deepEqual(rows.map((node) => node.props['data-agent-roster-use-row']), ['use-2', 'use-1'], 'records keep the newest-first order of the host')
  assert.ok(texts(rows[0]).includes('t:card.use.row(template=Reviewer,member=reviewer-diff,time=2026-11-26T09:30:00.000Z)'))
  assert.deepEqual(
    findAll(view.vdom, (node) => node.props?.['data-agent-roster-use-reason'] !== undefined)
      .map((node) => texts(node).find((line) => line.startsWith('t:card.use.reason('))),
    ['t:card.use.reason(reason=task needs a deep diff read)', 't:card.use.reason(reason=role says so)'])
})

test('the high-tier use block shows the empty note without records and the failure line when the read fails', async () => {
  const empty = await mountSection()
  assert.ok(find(empty.vdom, (node) => node.props?.['data-agent-roster-use-empty'] !== undefined), 'the empty note renders')
  assert.equal(find(empty.vdom, (node) => node.props?.['data-agent-roster-use-row'] !== undefined), undefined)
  const failed = await mountSection({
    roster: healthyRoster({ listHighTierUse: async () => ({ ok: false, error: { code: 'roster/storage-degraded', message: 'closed' } }) }),
  })
  const line = find(failed.vdom, (node) => node.props?.['data-agent-roster-error'] === 'roster/storage-degraded')
  assert.ok(line, 'the failed read renders its error line')
  assert.ok(texts(line).some((text) => text.includes('closed')))
  assert.equal(find(failed.vdom, (node) => node.props?.['data-agent-roster-use-empty'] !== undefined), undefined, 'a failure is not "no records"')
})

test('the tier labels, the default-entry labels, and the reuse labels read as real bilingual copy in both dictionaries', () => {
  const { recorded } = applyPlugin({})
  const { zh, en } = recorded.namespaces[0].dicts
  for (const dict of [zh, en]) {
    // The retired keys are gone, not merely unused.
    for (const dead of ['card.defaultModel', 'card.model.none', 'card.highModel', 'card.highModel.none']) {
      assert.equal(dead in dict, false, `${dead} is removed`)
    }
  }
  assert.equal(zh['card.tier.cheap'], '轻量模型')
  assert.equal(zh['card.tier.standard'], '标准模型')
  assert.equal(zh['card.tier.high'], '高阶模型')
  assert.equal(zh['card.model.inherit'], '继承会话模型')
  assert.equal(zh['card.model.sameAsStandard'], '与标准模型相同')
  assert.equal(en['card.tier.cheap'], 'Cheap model')
  assert.equal(en['card.tier.standard'], 'Standard model')
  assert.equal(en['card.tier.high'], 'High-tier model')
  assert.equal(en['card.model.inherit'], 'Inherit the session model')
  assert.equal(en['card.model.sameAsStandard'], 'Same as standard')
  for (const [dict, role, task, title] of [
    [zh, '按角色复用', '按任务复用', '高阶使用记录'],
    [en, 'By role', 'By task', 'High-tier use'],
  ]) {
    assert.equal(dict['card.reuse.role'], role)
    assert.equal(dict['card.reuse.task'], task)
    assert.equal(dict['card.use.title'], title)
    assert.equal(dict['card.use.route'], '{provider} / {model}')
    assert.equal(dict['card.use.applied'], dict === zh ? '运行于 {model}' : 'Ran on {model}')
    assert.equal(dict['card.use.applied.inherit'], dict === zh ? '运行于会话模型' : 'Ran on the session model')
    assert.equal(dict['card.use.fallback'], dict === zh ? '回落到标准模型' : 'fell back to the standard model')
    assert.equal(dict['card.reuse.hint.role'], dict === zh ? '按角色复用时，该角色的空闲成员接手下一个任务，忙碌时才新建成员' : 'With by-role reuse, the role\'s idle member takes the next task; a new member is created only when it is busy')
    assert.equal(dict['card.reuse.hint.task'], dict === zh ? '按任务复用时，每个任务都会新建一个成员' : 'With by-task reuse, every task gets a new member')
    assert.equal(dict['card.row.edit'], dict === zh ? '编辑 {name}' : 'Edit {name}')
    assert.equal(dict['card.row.delete'], dict === zh ? '删除 {name}' : 'Delete {name}')
    assert.equal(dict['card.delete.title'], dict === zh ? '删除角色模板？' : 'Delete role template?')
    assert.equal(dict['card.delete.body'], dict === zh ? '“{name}”将被删除，无法恢复。' : '“{name}” will be deleted. This cannot be undone.')
    assert.equal(dict['card.delete.confirm'], dict === zh ? '删除' : 'Delete')
    assert.equal(dict['card.cancel'], dict === zh ? '取消' : 'Cancel')
    // The two-click confirm's keys and the row chip's keys are gone.
    for (const dead of ['card.delete', 'card.deleting', 'card.model.chip', 'card.model.chip.effort', 'card.model.chip.high']) {
      assert.equal(dict[dead], undefined, `${dead} is removed`)
    }
  }
})

test('model catalog reads remote.models.catalog and ignores removed remote.session.modelCatalog', async () => {
  let legacyCalled = false
  const view = await openModal({
    extras: { session: { modelCatalog: () => { legacyCalled = true; return catalogFace() } } },
  })
  const trigger = modelTrigger(view)
  await view.interact(() => { trigger.props.onClick() })
  const options = findAll(view.vdom, (node) => node.props?.['data-agent-roster-menu-option'] !== undefined)
  assert.equal(legacyCalled, false, 'never calls removed remote.session.modelCatalog')
  assert.deepEqual(options.map((node) => node.props['data-agent-roster-menu-option']), [''], 'degrades to inherit-only without remote.models')
})
