import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.DSH_HOME = join(tmpdir(), 'readable-preset-preset-select-test-' + String(process.pid))

const { apply } = await import('../index.js')
const { detectPresetApi, isPresetLocked, isPresetNotFound, presetErrorCode } = await import('../lib/preset-api.js')

let counter = 0

/** A minimal Host around one Agent and a fake AgentPreset registry of the chosen API kind. */
function createHost({ api = 'select', locked = false, recorded = 'chat', known = ['chat', 'investigate', 'review'] } = {}) {
  const sessionId = 'sess-preset-' + String(++counter)
  const state = { recorded, running: recorded, locked }
  const warnings = []
  const injected = []
  const tools = new Map()
  const selectCalls = []
  const recomposeCalls = []
  const agent = {
    id: sessionId,
    ctx: { marker: sessionId },
    session: { marker: sessionId },
    inject(message) { injected.push(message) },
  }
  const agentPresets = {
    composedPreset: (agentCtx) => (agentCtx === agent.ctx ? state.running : undefined),
    resolve: async (id) => {
      if (!known.includes(id)) { const error = new Error('Unknown agent preset: ' + String(id)); error.code = 'agent-preset/not-found'; throw error }
      return { id, name: id }
    },
    list: async () => known.map((id) => ({ id, name: id, description: 'preset ' + id })),
    readDocument: async (id) => ({ agentPreset: id, name: id, content: 'plugins:\n  - name: demo' }),
    acquireScope: async (id) => ({ key: id, [Symbol.asyncDispose]: async () => {} }),
    compositionInventory: async () => known.map((id) => ({ id, rows: [{ moduleName: '@deepseek-ai/dsh-persona', enabled: true }] })),
  }
  if (api === 'select') {
    agentPresets.select = async (agentArg, id) => {
      selectCalls.push({ sameAgent: agentArg === agent, id })
      if (state.locked) { const error = new Error('This session has already started'); error.code = 'agent-preset/locked'; throw error }
      state.recorded = id
      state.running = id
      return id
    }
  }
  if (api === 'recompose') {
    agentPresets.recompose = async (agentCtx, id) => {
      recomposeCalls.push({ sameCtx: agentCtx === agent.ctx, id })
      state.running = id
      return { id }
    }
  }
  const ctx = {
    webServer: { getOrigin: () => 'http://127.0.0.1:1', register: () => () => {} },
    effect(fn) { const off = fn(); if (typeof off === 'function') this._offs.push(off) },
    _offs: [],
    on() { return () => {} },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
      getAll: () => [{ name: 'run_code' }],
    },
    agents: { get: (id) => (id === sessionId ? agent : undefined) },
    agentPresets,
    sessionProjections: { stateOf: (_session, key) => (key === 'agentPreset' ? state.recorded : undefined) },
    systemPrompt: { assemble: async () => ({ sections: [{ name: 'deployment:persona-prefix', text: 'PERSONA for ' + state.running }], variables: {} }) },
    logger: { warn: (message) => warnings.push(String(message)) },
  }
  apply(ctx)
  return {
    ctx, state, agent, tools, injected, warnings, selectCalls, recomposeCalls, sessionId,
    async load(id) {
      return tools.get('load_agent_preset').execute({ id, description: 'test load' }, { agent })
    },
    async unload() {
      return tools.get('unload_agent_preset').execute({ description: 'test unload' }, { agent })
    },
    async list() {
      return tools.get('list_agent_presets').execute({ description: 'test list' }, { agent })
    },
    dispose() { for (const off of ctx._offs.splice(0)) off() },
  }
}

test('the preset API probe and error classifiers understand both registry generations', () => {
  assert.equal(detectPresetApi({ select: () => {}, recompose: () => {} }), 'select')
  assert.equal(detectPresetApi({ recompose: () => {} }), 'recompose')
  assert.equal(detectPresetApi({}), 'none')
  assert.equal(detectPresetApi(undefined), 'none')
  assert.equal(presetErrorCode({ code: 'agent-preset/locked' }), 'agent-preset/locked')
  assert.equal(isPresetLocked({ code: 'agent-preset/locked' }), true)
  assert.equal(isPresetLocked(new Error('agent-preset/locked: already started')), true)
  assert.equal(isPresetLocked(new Error('boom')), false)
  assert.equal(isPresetNotFound({ code: 'agent-preset/not-found' }), true)
  assert.equal(isPresetNotFound(new Error('Unknown agent preset "x"')), true)
  assert.equal(isPresetNotFound(new Error('boom')), false)
})

test('select runtime: load_agent_preset selects (recorded) instead of recomposing', async () => {
  const h = createHost({ api: 'select', recorded: 'chat' })
  try {
    const out = await h.load('investigate')
    assert.equal(h.selectCalls.length, 1)
    assert.deepEqual(h.selectCalls[0], { sameAgent: true, id: 'investigate' })
    assert.equal(h.recomposeCalls.length, 0)
    assert.equal(h.state.recorded, 'investigate', 'the selection is recorded by the public API')
    assert.equal(h.state.running, 'investigate')
    assert.match(out.text, /agentPresets\.select\(\)/)
    assert.match(out.text, /agent-preset\/selected/)
    assert.match(out.text, /locked with agent-preset\/locked/)
    assert.ok(h.injected.length >= 1, 'the persona notice is still delivered')
  } finally { h.dispose() }
})

test('select runtime: agent-preset/locked becomes a final, actionable refusal with no state change', async () => {
  const h = createHost({ api: 'select', locked: true, recorded: 'chat' })
  try {
    await assert.rejects(() => h.load('investigate'), (error) => {
      assert.match(error.message, /agent-preset\/locked/)
      assert.match(error.message, /Start a new session/)
      assert.match(error.message, /runtime-overlay switch of older versions/)
      return true
    })
    assert.equal(h.state.recorded, 'chat')
    assert.equal(h.state.running, 'chat')
    assert.equal(h.selectCalls.length, 1)
  } finally { h.dispose() }
})

test('select runtime: unload_agent_preset explains that the overlay no longer exists', async () => {
  const h = createHost({ api: 'select' })
  try {
    await assert.rejects(() => h.unload(), /unload_agent_preset is not available on DSH 0\.4\.1\+/)
  } finally { h.dispose() }
})

test('recompose runtime: load stays a runtime overlay and unload restores the recorded preset', async () => {
  const h = createHost({ api: 'recompose', recorded: 'chat' })
  try {
    const loaded = await h.load('investigate')
    assert.equal(h.recomposeCalls.length, 1)
    assert.deepEqual(h.recomposeCalls[0], { sameCtx: true, id: 'investigate' })
    assert.equal(h.state.recorded, 'chat', 'the recorded preset is not rewritten by the overlay')
    assert.equal(h.state.running, 'investigate')
    assert.match(loaded.text, /this is an overlay/)
    assert.match(loaded.text, /unload_agent_preset returns to it/)
    const stored = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'plugin-data', 'dsh-readable-preset.json'), 'utf8'))
    assert.equal(stored.sessions[h.sessionId], 'investigate')

    const unloaded = await h.unload()
    assert.equal(h.state.running, 'chat')
    assert.equal(h.state.recorded, 'chat')
    assert.match(unloaded.text, /Unloaded the runtime preset/)
  } finally { h.dispose() }
})

test('list_agent_presets tells the model about the select lock on 0.4.1+ and about unload on the old runtime', async () => {
  const select = createHost({ api: 'select' })
  try {
    const out = await select.list()
    assert.match(out.text, /agentPresets\.select\(\)/)
    assert.match(out.text, /agent-preset\/locked/)
    assert.match(out.text, /unload_agent_preset is not available/)
  } finally { select.dispose() }
  const legacy = createHost({ api: 'recompose' })
  try {
    const out = await legacy.list()
    assert.match(out.text, /unload_agent_preset/)
    assert.doesNotMatch(out.text, /agent-preset\/locked/)
  } finally { legacy.dispose() }
})
