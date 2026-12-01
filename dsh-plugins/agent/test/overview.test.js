import test from 'node:test'
import assert from 'node:assert/strict'
import { renderTree } from '../src/bt/overview.js'

test('tree overview: steps list wait with its duration (number or $ref), other commands by name only', () => {
  const spec = { type: 'Steps', id: 'n1', name: '挪一步', do: [['key/up', { pressed: true }], ['wait', 50], ['key/up', { pressed: false }], ['wait', '$leg.ms']] }
  const text = renderTree(spec)
  assert.match(text, /\(4 步: key\/up, wait 50, key\/up, wait \$leg\.ms\)/)
  assert.doesNotMatch(text, /pressed/)
})
