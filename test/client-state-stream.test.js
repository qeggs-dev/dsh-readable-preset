import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

const clientUrl = new URL('../client.js', import.meta.url)
const clientSource = readFileSync(clientUrl, 'utf8')

/** Capture the Client module's loader registration. */
let entry = null
globalThis.window = { __ModuleLoader__: { load(value) { entry = value } } }
await import(clientUrl.href + '?client-state-stream-test')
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

/** Walk the rendered vnode tree for the first node matching `predicate`. */
function find(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) { const hit = find(child, predicate); if (hit !== null) return hit }
    return null
  }
  if (predicate(node)) return node
  for (const child of node.children ?? []) { const hit = find(child, predicate); if (hit !== null) return hit }
  return null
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
  /** Deliver a state snapshot as the Host's SSE frame would. */
  sendState(payload) { this.readyState = 1; this.emit('state', { type: 'state', data: JSON.stringify(payload) }) }
  fail(readyState) { this.readyState = readyState; if (typeof this.onerror === 'function') this.onerror(new Error('stream failed')) }
}
FakeEventSource.instances = []

/** A window/document pair whose only job is to record what the control listens to and schedules. */
function createBrowser(withEventSource) {
  let nextTimer = 0
  const timers = new Map()
  const listeners = new Map()
  const add = (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn) }
  const remove = (type, fn) => listeners.get(type)?.delete(fn)
  const dispatch = (type) => { for (const fn of [...(listeners.get(type) ?? [])]) fn({ type }) }
  const browser = {
    timers,
    dispatch,
    window: {
      EventSource: withEventSource ? FakeEventSource : undefined,
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener: add,
      removeEventListener: remove,
      setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id },
      clearTimeout: (id) => { timers.delete(id) },
    },
    document: {
      visibilityState: 'visible',
      addEventListener: add,
      removeEventListener: remove,
    },
  }
  return browser
}

/** Mount the slot component and return the harness plus the current vnode tree. */
function mountControl() {
  const hooks = createHooks()
  const instance = entry.factory((name) => (name === 'react' ? hooks.React : {}))
  let renderSlot = null
  instance.apply({
    effect(fn) { const off = fn(); return off },
    locale: { register() { return () => {} }, bind() { return (key) => key } },
    slots: {
      inject(_name, fn) { fn() },
      register(_options, render) { renderSlot = render; return () => {} },
    },
  })
  assert.equal(typeof renderSlot, 'function')
  const Root = (props) => { const node = renderSlot(props); return node.type(node.props) }
  const props = { sessionId: 'sess-1', t: (key) => key }
  let tree = hooks.render(Root, props)
  return {
    tree: () => tree,
    flush() { tree = hooks.render(Root, props); return tree },
    unmount() { hooks.unmount() },
  }
}

function withBrowser(browser, fn) {
  const saved = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch }
  globalThis.window = browser.window
  globalThis.document = browser.document
  try { return fn() } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.fetch = saved.fetch
  }
}

test('the client has no state polling interval left', () => {
  assert.equal(clientSource.includes('setInterval'), false)
  assert.equal(clientSource.includes('STATE_INTERVAL_MS'), false)
  assert.equal(clientSource.includes('EventSource'), true)
  assert.equal(clientSource.includes("'/readable-preset/events'"), true)
})

test('mounting opens one state stream and the pushed snapshots drive the chip', () => {
  FakeEventSource.instances = []
  const browser = createBrowser(true)
  withBrowser(browser, () => {
    let intervals = 0
    const originalSetInterval = globalThis.setInterval
    globalThis.setInterval = (...args) => { intervals += 1; return originalSetInterval(...args) }
    const app = mountControl()
    try {
      assert.equal(FakeEventSource.instances.length, 1)
      assert.equal(FakeEventSource.instances[0].url, '/readable-preset/events?sessionId=sess-1')
      assert.equal(intervals, 0, 'mounting must not start a polling timer')
      assert.equal(find(app.tree(), (node) => node.props?.className === 'drp-chip'), null)

      const source = FakeEventSource.instances[0]
      source.sendState({ ok: true, baseline: 'chat', current: 'investigate', loaded: true })
      app.flush()
      assert.ok(find(app.tree(), (node) => node.props?.className === 'drp-chip'), 'a pushed loaded state shows the chip')
      assert.equal(find(app.tree(), (node) => node.props?.className === 'drp-chip-name').children[0], 'investigate')

      source.sendState({ ok: true, baseline: 'chat', current: 'chat', loaded: false })
      app.flush()
      assert.equal(find(app.tree(), (node) => node.props?.className === 'drp-chip'), null, 'an unload push removes the chip')

      source.emit('state', { data: 'not json' })
      app.flush()
      assert.equal(find(app.tree(), (node) => node.props?.className === 'drp-chip'), null, 'a malformed frame is ignored')
    } finally {
      app.unmount()
      globalThis.setInterval = originalSetInterval
    }
    assert.equal(FakeEventSource.instances[0].closed, true, 'unmount closes the stream')
  })
})

test('a stream the browser gives up on is reconnected once via a one-shot timer', () => {
  FakeEventSource.instances = []
  const browser = createBrowser(true)
  withBrowser(browser, () => {
    const app = mountControl()
    try {
      const first = FakeEventSource.instances[0]
      first.fail(0)
      assert.equal(browser.timers.size, 0, 'a CONNECTING stream is retried by the browser itself')
      first.fail(2)
      assert.equal(first.closed, true)
      assert.equal(browser.timers.size, 1, 'a CLOSED stream schedules one reconnect')
      const [[, timer]] = [...browser.timers]
      assert.equal(timer.ms, 3000)
      browser.timers.clear()
      timer.fn()
      assert.equal(FakeEventSource.instances.length, 2, 'the timer opens a new stream')
      assert.equal(FakeEventSource.instances[1].url, first.url)
      FakeEventSource.instances[1].sendState({ ok: true, baseline: 'chat', current: 'investigate', loaded: true })
      app.flush()
      assert.ok(find(app.tree(), (node) => node.props?.className === 'drp-chip'))
    } finally {
      app.unmount()
    }
    assert.equal(FakeEventSource.instances[1].closed, true)
  })
})

test('without EventSource the control reads state once on mount and on visibility, never on a timer', async () => {
  const browser = createBrowser(false)
  const calls = []
  await withBrowserAsync(browser, async () => {
    let intervals = 0
    const originalSetInterval = globalThis.setInterval
    globalThis.setInterval = (...args) => { intervals += 1; return originalSetInterval(...args) }
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      return { ok: true, json: async () => ({ ok: true, baseline: 'chat', current: 'investigate', loaded: true }) }
    }
    const app = mountControl()
    try {
      await settle()
      await settle()
      app.flush()
      assert.deepEqual(calls, ['/readable-preset/state?sessionId=sess-1'])
      assert.equal(intervals, 0)
      assert.ok(find(app.tree(), (node) => node.props?.className === 'drp-chip'))

      browser.dispatch('focus')
      await settle()
      await settle()
      assert.equal(calls.length, 2, 'coming back to the page refreshes once')
    } finally {
      app.unmount()
      globalThis.setInterval = originalSetInterval
    }
    browser.dispatch('focus')
    await settle()
    assert.equal(calls.length, 2, 'an unmounted control stops refreshing')
  })
})

const settle = () => new Promise((resolve) => setImmediate(resolve))

async function withBrowserAsync(browser, fn) {
  const saved = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch }
  globalThis.window = browser.window
  globalThis.document = browser.document
  try { return await fn() } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.fetch = saved.fetch
  }
}
