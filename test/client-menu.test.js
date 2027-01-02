import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const clientUrl = new URL('../client.js', import.meta.url)
const clientSource = readFileSync(clientUrl, 'utf8')

/** Capture the Client module's loader registration. */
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

const ROSTER = {
  ok: true,
  presets: [
    { id: 'ptc', name: 'Agent Mode', description: 'Programmatic tool calling', isDefault: true, toolCount: 1 },
    { id: 'standard', name: 'Legacy', description: 'Every tool directly', isDefault: false, toolCount: 211 },
    { id: 'minimal', name: 'Minimal', description: 'Fewer tools', isDefault: false, toolCount: 182 },
  ],
}

/** Mount the header component over a fake platform context. */
function mountControl({ summary, selectResult, composedValue = 'minimal', fetchImpl } = {}) {
  const hooks = createHooks()
  const instance = entry.factory((name) => (name === 'react' ? hooks.React : {}))
  const listeners = new Set()
  const sessionState = { ...summary }
  const summaryObject = { id: 'sess-1', blank: false, projectionValues: sessionState }
  const calls = { select: [], start: [], composed: [] }
  const sessionStore = {
    getSnapshot: () => ({ byId: { 'sess-1': summaryObject } }),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
  const ctx = {
    effect(fn) { const off = fn(); return off },
    locale: {
      register() { return () => {} },
      bind() { return (key, params) => (params === undefined ? key : key + ' ' + JSON.stringify(params)) },
    },
    slots: {
      inject(_name, fn) { fn() },
      register(_options, render) { globalThis.__renderSlot = render; return () => {} },
    },
    sessions: { list: sessionStore },
    remote: {
      agentPresets: {
        async select(sessionId, id) {
          calls.select.push([sessionId, id])
          if (typeof selectResult === 'function') return selectResult(sessionId, id)
          return selectResult ?? { ok: true, value: id }
        },
        async composed(sessionId) {
          calls.composed.push(sessionId)
          return { ok: true, value: composedValue }
        },
      },
    },
    uiWorkspace: {
      startSession(workspaceId, options) { calls.start.push([workspaceId, options]) },
    },
  }
  instance.apply(ctx)
  const renderSlot = globalThis.__renderSlot
  assert.equal(typeof renderSlot, 'function')

  const previousFetch = globalThis.fetch
  const fetchCalls = []
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url))
    if (typeof fetchImpl === 'function') return fetchImpl(url)
    return { ok: true, status: 200, json: async () => ROSTER }
  }
  const Root = (props) => {
    const node = renderSlot(props)
    return node.type(node.props)
  }
  const props = { sessionId: 'sess-1' }
  let tree = hooks.render(Root, props)
  return {
    tree: () => tree,
    flush() { tree = hooks.render(Root, props); return tree },
    fetchCalls,
    calls,
    sessionState,
    notifySession() { for (const fn of [...listeners]) fn() },
    restoreFetch() { globalThis.fetch = previousFetch },
    unmount() { hooks.unmount() },
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

async function withBrowser(fn) {
  const saved = { window: globalThis.window, document: globalThis.document }
  const listeners = new Map()
  const add = (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn) }
  const remove = (type, fn) => listeners.get(type)?.delete(fn)
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: add,
    removeEventListener: remove,
  }
  globalThis.document = {
    addEventListener: add,
    removeEventListener: remove,
    body: {},
  }
  try { return await fn() } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
  }
}

/** Open the menu and let the roster request settle. */
async function openMenu(app) {
  const add = collect(app.tree(), (node) => node.props?.className === 'drp-add')[0]
  assert.ok(add, 'the header control renders')
  add.props.onClick()
  app.flush()
  await settle()
  await settle()
  app.flush()
}

test('the client uses platform APIs and no longer owns the old overlay/SSE machinery', () => {
  const instance = entry.factory(() => ({}))
  assert.equal(clientSource.includes('EventSource'), false)
  assert.equal(clientSource.includes('setInterval'), false)
  assert.equal(clientSource.includes('drp-chip'), false)
  assert.equal(clientSource.includes('/readable-preset/events'), false)
  assert.equal(clientSource.includes('/readable-preset/apply'), false)
  assert.equal(clientSource.includes('agentPresets.select'), true)
  assert.equal(clientSource.includes('startSession'), true)
  assert.ok(instance.inject.includes('remote:agentPresets'))
  assert.ok(instance.inject.includes('uiWorkspace'))
  assert.ok(instance.inject.includes('sessions'))
})

test('a selectable session applies the picked mode through agentPresets.select', async () => {
  await withBrowser(async () => {
    const app = mountControl({ summary: { agentPreset: 'standard', agentPresetSelectable: true } })
    try {
      await openMenu(app)
      assert.match(findClass(app.tree(), 'drp-hint').children[0], /hintApply/)
      const items = collect(app.tree(), (node) => node.props?.className === 'drp-item')
      assert.equal(items.length, 3)
      assert.equal(items[0].props['data-active'], 'false')
      assert.equal(items[1].props['data-active'], 'true')
      assert.equal(items[1].props.disabled, true, 'the current mode row is disabled while selectable')
      assert.equal(items[2].props.disabled, false)

      items[2].props.onClick()
      await settle()
      await settle()
      app.flush()
      assert.deepEqual(app.calls.select, [['sess-1', 'minimal']])
      assert.equal(app.calls.start.length, 0)
      assert.equal(findClass(app.tree(), 'drp-panel'), null, 'a successful pick closes the menu')
    } finally {
      app.unmount()
      app.restoreFetch()
    }
  })
})

test('a started session starts a new task in the picked mode instead of trying to switch', async () => {
  await withBrowser(async () => {
    const app = mountControl({ summary: { agentPreset: 'standard', agentPresetSelectable: false } })
    try {
      await openMenu(app)
      assert.match(findClass(app.tree(), 'drp-hint').children[0], /hintNewTask/)
      const items = collect(app.tree(), (node) => node.props?.className === 'drp-item')
      assert.equal(items[1].props.disabled, false, 'even the current mode can open another task')
      assert.equal(items[2].props.disabled, false)
      items[2].props.onClick()
      await settle()
      await settle()
      app.flush()
      assert.equal(app.calls.select.length, 0)
      assert.deepEqual(app.calls.start, [[undefined, { agentPreset: 'minimal' }]])
      assert.equal(findClass(app.tree(), 'drp-panel'), null)
    } finally {
      app.unmount()
      app.restoreFetch()
    }
  })
})

test('a refused selection keeps the menu open and shows the reason', async () => {
  await withBrowser(async () => {
    const app = mountControl({
      summary: { agentPreset: 'standard', agentPresetSelectable: true },
      selectResult: { ok: false, error: { message: 'the session has already started' } },
    })
    try {
      await openMenu(app)
      const items = collect(app.tree(), (node) => node.props?.className === 'drp-item')
      items[2].props.onClick()
      await settle()
      await settle()
      app.flush()
      assert.ok(findClass(app.tree(), 'drp-panel'), 'the menu stays open after a refusal')
      const error = findClass(app.tree(), 'drp-error-inline')
      assert.ok(error, 'the refusal is shown in the menu')
      assert.match(JSON.stringify(error.children), /the session has already started/)
      assert.equal(app.calls.start.length, 0)
    } finally {
      app.unmount()
      app.restoreFetch()
    }
  })
})

test('an unrecorded session reads its current mode from agentPresets.composed', async () => {
  await withBrowser(async () => {
    const app = mountControl({ summary: { agentPreset: null, agentPresetSelectable: true }, composedValue: 'minimal' })
    try {
      await openMenu(app)
      await settle()
      app.flush()
      assert.deepEqual(app.calls.composed, ['sess-1'])
      const current = findClass(app.tree(), 'drp-current')
      assert.match(JSON.stringify(current.children), /Minimal/)
      const items = collect(app.tree(), (node) => node.props?.className === 'drp-item')
      assert.equal(items[2].props['data-active'], 'true', 'the composed mode marks the minimal row')
    } finally {
      app.unmount()
      app.restoreFetch()
    }
  })
})

test('an old cordis session marks the canonical standard row as current', async () => {
  await withBrowser(async () => {
    const app = mountControl({ summary: { agentPreset: 'cordis', agentPresetSelectable: false } })
    try {
      await openMenu(app)
      const items = collect(app.tree(), (node) => node.props?.className === 'drp-item')
      assert.equal(items[1].props['data-active'], 'true', 'cordis resolves to standard when no explicit cordis mode exists')
      const current = findClass(app.tree(), 'drp-current')
      assert.match(JSON.stringify(current.children), /Legacy/)
    } finally {
      app.unmount()
      app.restoreFetch()
    }
  })
})

test('a roster fetch failure shows a retry that fetches again', async () => {
  await withBrowser(async () => {
    let fail = true
    const app = mountControl({
      summary: { agentPreset: 'standard', agentPresetSelectable: false },
      fetchImpl: async () => fail
        ? { ok: true, status: 200, json: async () => ({ ok: false, error: 'roster refused' }) }
        : { ok: true, status: 200, json: async () => ROSTER },
    })
    try {
      await openMenu(app)
      assert.equal(app.fetchCalls.length, 1)
      assert.deepEqual(app.fetchCalls, ['/readable-preset/presets'])
      const error = findClass(app.tree(), 'drp-error')
      assert.ok(error)
      const retry = findClass(app.tree(), 'drp-retry')
      assert.ok(retry)
      fail = false
      retry.props.onClick()
      app.flush()
      await settle()
      await settle()
      app.flush()
      assert.equal(app.fetchCalls.length, 2)
      assert.equal(collect(app.tree(), (node) => node.props?.className === 'drp-item').length, 3)
    } finally {
      app.unmount()
      app.restoreFetch()
    }
  })
})

function findClass(tree, className) {
  return collect(tree, (node) => typeof node.props?.className === 'string'
    && node.props.className.split(/\s+/).includes(className))[0] ?? null
}
