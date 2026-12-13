import assert from 'node:assert/strict'
import test from 'node:test'

import { scopedToolNames } from '../lib/tool-names.js'

const scope = { preset: 'demo' }

test('prefers tools.schemas while the build still has it', () => {
  const tools = {
    schemas: (value) => {
      assert.equal(value, scope)
      return [{ name: 'beta' }, { name: 'alpha' }]
    },
    getAll: () => {
      throw new Error('getAll must not be used when schemas exists')
    },
  }
  assert.deepEqual(scopedToolNames(tools, scope), ['alpha', 'beta'])
})

test('falls back to tools.getAll once schemas is removed', () => {
  const tools = {
    getAll: (value) => {
      assert.equal(value, scope)
      return [{ name: 'gamma' }, { name: 'alpha' }]
    },
  }
  assert.deepEqual(scopedToolNames(tools, scope), ['alpha', 'gamma'])
})

test('drops nameless entries and duplicates, and accepts bare names', () => {
  const tools = { getAll: () => [{ name: 'b' }, { name: 'b' }, { name: '' }, {}, null, 'a'] }
  assert.deepEqual(scopedToolNames(tools, scope), ['a', 'b'])
})

test('reports a registry that exposes neither reader', () => {
  assert.throws(() => scopedToolNames({}, scope), /neither tools\.schemas\(\) nor tools\.getAll\(\)/)
  assert.throws(() => scopedToolNames(undefined, scope), /unavailable/)
})

test('an empty selection is an empty list', () => {
  assert.deepEqual(scopedToolNames({ schemas: () => [] }, scope), [])
})
