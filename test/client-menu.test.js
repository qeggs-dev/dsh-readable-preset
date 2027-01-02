import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const clientUrl = new URL('../client.js', import.meta.url)
const clientSource = readFileSync(clientUrl, 'utf8')

let entry = null
globalThis.window = { __ModuleLoader__: { load(value) { entry = value } } }
await import(clientUrl.href + '?client-menu-test')
assert.ok(entry, 'the Client module registered itself')

/** A tiny hooks runtime: enough useState/useRef/useCallback/useEffect to run PresetModes. */
function createHooks() {
  const states = []
  const pending = []
  let cursor = 0
  let dirty = false
  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))

  const React = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (next) => {
        const value = typeof next === 'function' ? next(states[index]) : next
        if (!Object.is(value, states[index])) { states[index] = value; dirty = true }
      }]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = { current: initial }
      return states[index]
    },
    useCallback(fn, deps) {
      const index = cursor++
      const previous = states[index]
      if (previous !== undefined && depsEqual(previous.deps, deps)) return previous.fn
      states[index] = { fn, deps }
      return fn
    },
    useEffect(fn, deps) {
      const index = cursor++
      const previous = states[index]
      if (previous !== undefined && depsEqual(previous.deps, deps)) return
      states[index] = { deps, fn, cleanup: previous === undefined ? null : previous.cleanup }
      pending.push(index)
    },
  }

  function render(component, props) {
    let tree
    let guard = 0
    do {
      if (guard++ > 100) throw new Error('the component did not settle')
      cursor = 0
      dirty = false
      tree = component(props)
      for (const index of pending.splice(0)) {
        const slot = states[index]
        if (typeof slot.cleanup === 'function') slot.cleanup()
        const cleanup = slot.fn()
        slot.cleanup = typeof cleanup === 'function' ? cleanup : null
      }
    } while (dirty)
    return tree
  }

  function unmount() {
    for (const slot of states) {
      if (slot !== null && typeof slot === 'object' && typeof slot.cleanup === 'function') {
        slot.cleanup()
        slot.cleanup = null
      }
    }
  }

  return { React, render, unmount }
}

/** Collect every vnode matching `predicate`. */
function collect(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) collect(child, predicate, out)
  return out
}

function byClass(tree, className) {
  return collect(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(className))
}

class FakeEventSource {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.listeners = new Map()
    this.closed = false
    FakeEventSource.instances.push(this)
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(listener)
  }
  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener) }
  close() { this.closed = true; this.readyState = 2 }
  emit(type, event) { for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event) }
  sendState(payload) { this.readyState = 1; this.emit('state', { type: 'state', data: JSON.stringify(payload) }) }
}
FakeEventSource.instances = []

function createBrowser() {
  const listeners = new Map()
  const add = (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn) }
  const remove = (type, fn) => listeners.get(type)?.delete(fn)
  return {
    window: {
      EventSource: FakeEventSource,
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener: add,
      removeEventListener: remove,
      setTimeout: (fn) => { fn(); return 0 },
      clearTimeout: () => {},
    },
    document: {
      visibilityState: 'visible',
      addEventListener: add,
      removeEventListener: remove,
    },
  }
}

const T = {
  namePtc: '智能体模式',
  nameChat: '聊天模式',
  nameStandard: '传统模式',
  nameMinimal: '极简模式',
  menuHint: 'HINT',
  menuHintLoaded: 'HINT_LOADED',
  menuHintPending: 'HINT_PENDING',
  loadedTag: '已加载',
  recordedTag: '会话模式',
  pendingTag: '待生效',
  defaultTag: '默认',
}

const ROSTER = {
  ok: true,
  presets: [
    { id: 'ptc', name: 'ptc', description: '', isDefault: true, toolCount: 1 },
    { id: 'standard', name: 'standard', description: '', isDefault: false, toolCount: 213 },
    { id: 'minimal', name: 'minimal', description: '', isDefault: false, toolCount: 184 },
    { id: 'review', name: '代码评审', description: '', isDefault: false, toolCount: 3 },
  ],
}

/** Mount the header component with the fake SSE stream and roster endpoint. */
function mountControl() {
  const hooks = createHooks()
  const instance = entry.factory((name) => (name === 'react' ? hooks.React : {}))
  let renderSlot = null
  instance.apply({
    effect(fn) { const off = fn(); return off },
    locale: { register() { return () => {} }, bind() { return (key) => T[key] ?? key } },
    slots: {
      inject(_name, fn) { fn() },
      register(_options, render) { renderSlot = render; return () => {} },
    },
  })
  assert.equal(typeof renderSlot, 'function')
  const Root = (props) => { const node = renderSlot(props); return node.type(node.props) }
  const props = { sessionId: 'sess-1' }
  return {
    render: () => hooks.render(Root, props),
    renderAgain(tree) { return tree },
    flush(tree) { return tree },
    unmount() { hooks.unmount() },
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

async function withBrowser(fn) {
  const saved = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch }
  const browser = createBrowser()
  globalThis.window = browser.window
  globalThis.document = browser.document
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/readable-preset/presets')) {
      return { ok: true, json: async () => ROSTER }
    }
    return { ok: false, json: async () => ({ ok: false, error: 'not mocked: ' + String(url) }) }
  }
  try { return await fn() } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.fetch = saved.fetch
  }
}

test('the client still streams state and has no old select-only hint', () => {
  assert.equal(clientSource.includes('EventSource'), true)
  assert.equal(clientSource.includes('menuHintSelect'), false)
  assert.equal(clientSource.includes('agent-preset/locked'), false)
  assert.equal(clientSource.includes('nameMinimal'), true)
})

test('menu rows show the id plus a readable name in parentheses', async () => {
  await withBrowser(async () => {
    FakeEventSource.instances = []
    const hooks = createHooks()
    let renderSlot = null
    const instance = entry.factory((name) => (name === 'react' ? hooks.React : {}))
    instance.apply({
      effect(fn) { const off = fn(); return off },
      locale: { register() { return () => {} }, bind() { return (key) => T[key] ?? key } },
      slots: {
        inject(_name, fn) { fn() },
        register(_options, render) { renderSlot = render; return () => {} },
      },
    })
    const Root = (props) => { const node = renderSlot(props); return node.type(node.props) }
    const props = { sessionId: 'sess-1' }
    const render = () => hooks.render(Root, props)
    let tree = render()
    const source = FakeEventSource.instances[0]
    assert.equal(source.url, '/readable-preset/events?sessionId=sess-1')
    source.sendState({ ok: true, baseline: 'standard', current: 'standard', loaded: false, pending: null, api: 'overlay' })
    tree = render()
    const add = byClass(tree, 'drp-add')[0]
    assert.ok(add)
    add.props.onClick()
    tree = render()
    await settle()
    await settle()
    tree = render()

    const names = byClass(tree, 'drp-name').map((node) => node.children[0])
    assert.deepEqual(names, ['ptc（智能体模式）', 'standard（传统模式）', 'minimal（极简模式）', 'review（代码评审）'])
    assert.equal(byClass(tree, 'drp-hint')[0].children[0], 'HINT')

    source.sendState({ ok: true, baseline: 'standard', current: 'minimal', loaded: true, pending: null, api: 'overlay' })
    tree = render()
    assert.equal(byClass(tree, 'drp-chip').length, 1)
    assert.equal(byClass(tree, 'drp-chip-name')[0].children[0], 'minimal（极简模式）')
    assert.equal(byClass(tree, 'drp-hint')[0].children[0], 'HINT_LOADED')
    const pills = byClass(tree, 'drp-pill').map((node) => node.children[0])
    assert.ok(pills.includes('已加载'))
    assert.ok(pills.includes('会话模式'))

    source.sendState({ ok: true, baseline: 'standard', current: 'standard', loaded: false, pending: 'minimal', api: 'overlay' })
    tree = render()
    assert.equal(byClass(tree, 'drp-hint')[0].children[0], 'HINT_PENDING')
    assert.ok(byClass(tree, 'drp-pill').map((node) => node.children[0]).includes('待生效'))
    hooks.unmount()
  })
})
