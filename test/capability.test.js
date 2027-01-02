import assert from 'node:assert/strict'
import test from 'node:test'

import {
  capabilityDiff,
  guidanceSectionsOf,
  interpolate,
  prepareCapability,
  readPersonaFromAssembly,
  stripGuidance,
  toolNamesOf,
} from '../lib/capability.js'

test('stripGuidance removes only guidance from a tool definition', () => {
  const definition = { name: 'read', description: 'read a file', guidance: { text: 'use read', order: 'TOOL_GUIDANCE' }, execute() {} }
  const clean = stripGuidance(definition)
  assert.equal('guidance' in clean, false)
  assert.equal(clean.name, 'read')
  assert.equal(clean.description, 'read a file')
  assert.equal(typeof clean.execute, 'function')
  assert.equal('guidance' in definition, true)
})

test('toolNamesOf and capabilityDiff report sorted added/removed tools', () => {
  assert.deepEqual(toolNamesOf([{ name: 'read' }, { name: 'bash' }]), ['read', 'bash'])
  const diff = capabilityDiff(
    { names: ['read', 'bash'] },
    { nameList: ['edit', 'read'] },
  )
  assert.deepEqual(diff.added, ['edit'])
  assert.deepEqual(diff.removed, ['bash'])
})

test('readPersonaFromAssembly interpolates prefix and suffix, ignoring absent sections', () => {
  const assembly = {
    variables: { model: 'deepseek-flash' },
    sections: [
      { name: 'deployment:persona-prefix', text: 'You are {{model}}.' },
      { name: 'deployment:persona-suffix', text: 'Be brief.' },
      { name: 'tool:read', text: 'guidance' },
    ],
  }
  assert.equal(readPersonaFromAssembly(assembly), 'You are deepseek-flash.\n\nBe brief.')
  assert.equal(interpolate('{{unknown}} stays', { other: 'x' }), '{{unknown}} stays')
  assert.equal(readPersonaFromAssembly({ variables: {}, sections: [] }), '')
})

test('guidanceSectionsOf captures tool guidance and the standalone dynamic CUA section verbatim', () => {
  const ctx = { systemPrompt: { getSectionOrder: (name) => (name === 'TOOL_COMPUTER_USE' ? 3000 : 10) } }
  const definitions = [{ name: 'read', guidance: { section: 'tool:read', order: 'TOOL_GUIDANCE' } }]
  const assembly = {
    sections: [
      { name: 'tool:read', text: 'READ GUIDANCE' },
      { name: 'computer-use:dsh-cua', order: 3000, state: 'active', text: 'Use cua_run_code … call skill(computer-use).' },
    ],
  }
  assert.deepEqual(guidanceSectionsOf(ctx, assembly, definitions), [
    { name: 'tool:read', order: 10, text: 'READ GUIDANCE' },
    { name: 'computer-use:dsh-cua', order: 3000, text: 'Use cua_run_code … call skill(computer-use).' },
  ])
  // A profile without CUA has no such section; a retired section is not kept.
  assert.deepEqual(guidanceSectionsOf(ctx, { sections: [{ name: 'tool:read', text: 'READ GUIDANCE' }] }, definitions), [
    { name: 'tool:read', order: 10, text: 'READ GUIDANCE' },
  ])
  assert.deepEqual(guidanceSectionsOf(ctx, {
    sections: [{ name: 'computer-use:dsh-cua', order: 3000, state: 'retired', text: 'The CUA instructions no longer apply.' }],
  }, []), [])
})

test('prepareCapability resolves aliases and reads target definitions and persona without rebinding', async () => {
  const calls = []
  const ctx = {
    agentPresets: {
      resolve: async (id) => ({ id: id === 'cordis' ? 'minimal' : id }),
      acquireScope: async (id) => {
        calls.push(['acquire', id])
        return { key: 'scope:' + id, [Symbol.asyncDispose]: async () => { calls.push(['release', id]) } }
      },
      readDocument: async (id) => ({ agentPreset: id, content: 'plugins: []' }),
    },
    tools: {
      getAll: (scope) => {
        calls.push(['getAll', scope])
        return [{ name: 'read' }, { name: 'edit', guidance: { order: 'TOOL_GUIDANCE', text: 'x' } }]
      },
    },
    systemPrompt: {
      assemble: async ({ scope }) => {
        calls.push(['assemble', scope])
        return { sections: [{ name: 'deployment:persona-prefix', text: 'TARGET PERSONA' }], variables: {} }
      },
    },
  }
  const base = { names: ['read', 'bash'], guidance: [] }
  const plan = await prepareCapability(ctx, { session: {} }, 'cordis', base)
  assert.equal(plan.targetId, 'minimal')
  assert.deepEqual(plan.nameList, ['read', 'edit'])
  assert.equal(plan.persona, 'TARGET PERSONA')
  assert.equal(plan.document.agentPreset, 'minimal')
  assert.equal(plan.base, base)
  assert.ok(calls.some(([kind, arg]) => kind === 'assemble' && arg === 'scope:minimal'))
  assert.ok(calls.some(([kind]) => kind === 'release') === false, 'the lease stays held by the plan until applied or disposed')
})

test('prepareCapability refuses the programmatic (PTC/PPTC) tool root in either direction', async () => {
  const base = { names: ['run_code'], guidance: [] }
  const ctx = {
    agentPresets: { resolve: async (id) => ({ id }), acquireScope: async (id) => ({ key: 'scope:' + id, [Symbol.asyncDispose]: async () => {} }) },
    tools: { getAll: () => [{ name: 'read' }, { name: 'write' }] },
    systemPrompt: { assemble: async () => ({ sections: [], variables: {} }) },
  }
  await assert.rejects(() => prepareCapability(ctx, { session: {} }, 'minimal', base), /programmatic \(PTC\/PPTC\) tool root/)

  const ptcTarget = {
    agentPresets: { resolve: async (id) => ({ id }), acquireScope: async (id) => ({ key: 'scope:' + id, [Symbol.asyncDispose]: async () => {} }) },
    tools: { getAll: () => [{ name: 'run_code' }] },
    systemPrompt: { assemble: async () => ({ sections: [], variables: {} }) },
  }
  await assert.rejects(
    () => prepareCapability(ptcTarget, { session: {} }, 'ptc', { names: ['read'], guidance: [] }),
    /programmatic \(PTC\/PPTC\) tool root/,
  )
})

test('prepareCapability rejects a broken target and reports unknown ids', async () => {
  const ctx = {
    agentPresets: {
      resolve: async (id) => (id === 'broken' ? { id, broken: 'activation failed' } : (() => { throw new Error('Unknown agent preset: ' + id) })()),
      acquireScope: async () => ({ key: 'scope', [Symbol.asyncDispose]: async () => {} }),
    },
    tools: { getAll: () => [] },
    systemPrompt: { assemble: async () => ({ sections: [], variables: {} }) },
  }
  await assert.rejects(() => prepareCapability(ctx, { session: {} }, 'broken', { names: [], guidance: [] }), /cannot run: activation failed/)
  await assert.rejects(() => prepareCapability(ctx, { session: {} }, 'missing', { names: [], guidance: [] }), /Unknown agent preset "missing"/)
})
