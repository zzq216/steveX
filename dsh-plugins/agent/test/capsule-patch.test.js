import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import { Bridge, changedNodes } from '../src/llm/bridge.js'
import { loadPrompts } from '../src/llm/prompts.js'
import { saveCapsule } from '../src/capsules/save.js'
import { makeRuntime, runUntil } from './helpers.js'

// 胶囊补丁保存设计方案（docs/胶囊补丁保存设计方案.md）

const prompts = loadPrompts(fileURLToPath(new URL('../prompts', import.meta.url)))
const SIG = { inputs: { n: { type: 'int', required: true } }, outputs: { double: { type: 'int' } } }
const V1 = 'function main(p: { n: number }) { return { double: p.n * 2 } }'
const KEY = 'code/calc.double'
const TREE = 'trees/calc.pick'
const TSIG = { inputs: { n: { type: 'int', required: true } } }
const treeBody = { sel: '挑一个算', do: [
  { compute: KEY, name: '主算', params: { n: '$n' }, writes: { 'calc.double': 'double' } },
  { compute: KEY, name: '备用', params: { n: '$n' }, writes: { 'calc.double': 'double' } }
] }
const NOTE = { change: '改了', claims: [{ better: 'new', when: '总是', basis: 'inferred' }] }

async function setup() {
  const rt = makeRuntime()
  const delivered = []
  const bridge = new Bridge({
    executor: rt.executor, library: rt.library, sandbox: rt.sandbox, registry: rt.registry, prompts,
    deliver: (sessionId, message) => { delivered.push({ sessionId, ...message }); return true }, notify: () => {}
  })
  let turn = 0
  const claim = () => bridge.onPreStep({ sessionId: delivered.at(-1).sessionId, turn: ++turn, step: 1, messages: [{ source: delivered.at(-1).source }] })
  const lib = { library: rt.library, sandbox: rt.sandbox, registry: rt.registry }
  assert.equal(saveCapsule(lib, 'code', { name: 'calc.double', description: '乘 2', signature: SIG, body: V1 }).ok, true)
  const t1 = saveCapsule(lib, 'trees', { name: 'calc.pick', description: '挑一个算', signature: TSIG, body: treeBody })
  assert.equal(t1.ok, true)
  // 跑一个任务、领下复盘请求（存胶囊只在复盘回合）
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '算 42' })
  claim()
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: { seq: '算', do: [{ use: TREE, params: { n: 21 } }] } }).ok, true)
  await runUntil(rt.executor, () => rt.executor.task.state === 'done')
  claim()
  const c = /复盘请求 (c\d+)/.exec(delivered.at(-1).text)[1]
  const save = (extra) => bridge.saveCapsule({ sessionId: 's1', requestId: c, folder: 'trees', name: 'calc.pick', replaces: t1.hash, versionNote: NOTE, ...extra })
  return { ...rt, bridge, c, t1: t1.hash, save }
}

test('补丁保存：set 只改字段、已有节点 id 不变；dryRun 只给差异不存；description / signature 沿用 base', async () => {
  const ctx = await setup()
  const before = ctx.library.versionHashes(TREE).length
  const dry = ctx.save({ patch: { ops: [{ op: 'set', id: 'c.2', writes: { 'calc.alt': 'double' } }] }, dryRun: true, candidate: true })
  assert.equal(dry.ok, true, JSON.stringify(dry))
  assert.deepEqual([dry.dryRun, dry.saved, dry.against], [true, false, `${TREE}@${ctx.t1}`])
  assert.deepEqual(dry.diff.changed.map((c) => [c.id, Object.keys(c.fields)]), [['c.2', ['writes']]])
  assert.deepEqual([dry.diff.added, dry.diff.removed], [[], []])
  assert.equal(ctx.library.versionHashes(TREE).length, before, 'dryRun 不写文件')
  assert.equal(ctx.library.readManifest()[TREE].candidate, undefined, 'dryRun 不动 manifest')

  const saved = ctx.save({ patch: { ops: [{ op: 'set', id: 'c.2', writes: { 'calc.alt': 'double' } }] }, candidate: true })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(saved.patchedFrom, `${TREE}@${ctx.t1}`)
  const entry = ctx.library.get(saved.ref)
  assert.equal(entry.description, '挑一个算', '没写 description：沿用 base')
  assert.deepEqual(entry.signature, TSIG, '没写 signature：沿用 base')
  assert.deepEqual(entry.body.children.map((n) => n.id), ['c.1', 'c.2'])
  assert.deepEqual(changedNodes(ctx.library.get(`${TREE}@${ctx.t1}`).body, entry.body).touched, ['c.2'], '只有改了的那个节点在差异里')
  assert.match(entry.body.children[1].ref, /^code\/calc\.double@/, '引用仍钉着哈希')
})

test('补丁保存：插入的新节点 id = <锚点>.x<n>、兄弟节点不重排；base 可以是放弃过的候选；新节点接着编号不重', async () => {
  const ctx = await setup()
  const ins = { cond: 'blackboard/has', params: { key: 'n' } }
  const saved = ctx.save({ candidate: true, patch: { ops: [{ op: 'insert-after', id: 'c.1', node: ins }, { op: 'insert-after', id: 'c.1', node: { ...ins, name: '第二个' } }] } })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.deepEqual(saved.newIds, ['c.1.x1', 'c.1.x2'])
  const body = ctx.library.get(saved.ref).body
  assert.deepEqual(body.children.map((n) => n.id), ['c.1', 'c.1.x1', 'c.1.x2', 'c.2'], '按操作顺序排在锚点后面，c.2 没有变成 c.4')
  const diff = changedNodes(ctx.library.get(`${TREE}@${ctx.t1}`).body, body)
  assert.deepEqual([diff.touched.sort(), diff.consequence], [['c.1.x1', 'c.1.x2'], ['c']])

  // 放弃它，再以它为 base 改：新节点从 x3 接着编
  const v2 = saved.ref.split('@')[1]
  assert.equal(ctx.bridge.decideCandidate({ sessionId: 's1', requestId: ctx.c, ref: TREE, action: 'discard', reason: '测试' }).ok, true)
  const again = ctx.save({ candidate: true, patch: { base: `@${v2}`, ops: [{ op: 'remove', id: 'c.1.x2' }, { op: 'insert-before', id: 'c.2', node: ins }] } })
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.deepEqual(again.newIds, ['c.2.x1'])
  assert.deepEqual(ctx.library.get(again.ref).body.children.map((n) => n.id), ['c.1', 'c.1.x1', 'c.2.x1', 'c.2'])
})

test('补丁保存：逐条报错（不存在的 id、动根、set 不认识的字段、set 带 node、patch 与 body 同给、代码胶囊、base 不存在、新名字）', async () => {
  const ctx = await setup()
  const err = (extra) => {
    const r = ctx.save(extra)
    assert.equal(r.ok, false, JSON.stringify(r))
    return (r.errors ?? [r.error]).join('\n')
  }
  assert.match(err({ patch: { ops: [{ op: 'remove', id: 'c.9' }] } }), /patch\.ops\[0\]: no node c\.9/)
  assert.match(err({ patch: { ops: [{ op: 'remove', id: 'c' }] } }), /c is the root; remove the root is not possible/)
  assert.match(err({ patch: { ops: [{ op: 'set', id: 'c.1', expect: {} }] } }), /set cannot change expect/)
  assert.match(err({ patch: { ops: [{ op: 'set', id: 'c.1', node: {} }] } }), /set takes no node/)
  assert.match(err({ patch: { ops: [{ op: 'set', id: 'c.1' }] } }), /set needs at least one field/)
  assert.match(err({ patch: { ops: [{ op: 'set', id: 'c', cmd: 'x' }] } }), /without cmd; it cannot be set/)
  assert.match(err({ patch: { ops: [] } }), /at least one op/)
  assert.match(err({ patch: { ops: [{ op: 'remove', id: 'c.2' }] }, body: treeBody }), /either patch or body/)
  assert.match(err({ patch: { base: '@deadbeef', ops: [{ op: 'remove', id: 'c.2' }] } }), /deadbeef is not a version/)
  assert.match(ctx.bridge.saveCapsule({ sessionId: 's1', requestId: ctx.c, folder: 'code', name: 'calc.double', replaces: 'x', versionNote: NOTE, patch: { ops: [{ op: 'remove', id: 'c.2' }] } }).errors.join(), /replaces "x" is not the latest|only works for trees/)
  assert.match(ctx.bridge.saveCapsule({ sessionId: 's1', requestId: ctx.c, folder: 'trees', name: 'calc.brand-new', description: 'x', patch: { ops: [{ op: 'remove', id: 'c.2' }] } }).errors.join(), /not in the library yet: there is no version to patch/)
  // 照常过树校验：插进去的节点引用了不存在的胶囊
  assert.match(err({ patch: { ops: [{ op: 'replace', id: 'c.2', node: { compute: 'code/calc.nope', params: {} } }] } }), /calc\.nope/)
})
