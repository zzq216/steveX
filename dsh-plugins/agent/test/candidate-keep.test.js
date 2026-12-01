import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import { Bridge, changedNodes, checkChangeNodes, nodeRuns } from '../src/llm/bridge.js'
import { loadPrompts } from '../src/llm/prompts.js'
import { saveCapsule } from '../src/capsules/save.js'
import { CapsuleVersions } from '../src/capsules/versions.js'
import { TaskHistory } from '../src/history/store.js'
import { knowledgeTools } from '../src/tools/knowledge.js'
import { normalizeConfig } from '../src/config.js'
import { makeRuntime, runUntil } from './helpers.js'

// 候选与问题核对改进设计方案（docs/候选与问题核对改进设计方案.md）：P1 留着、P2 一个候选带几处改动

const prompts = loadPrompts(fileURLToPath(new URL('../prompts', import.meta.url)))
const SIG = { inputs: { n: { type: 'int', required: true } }, outputs: { double: { type: 'int' } } }
const V1 = 'function main(p: { n: number }) { return { double: p.n * 2 } }'
const V2 = 'function main(p: { n: number }) { return { double: p.n + p.n } }'
const KEY = 'code/calc.double'
const TREE = 'trees/calc.pick'
const TSIG = { inputs: { n: { type: 'int', required: true } } }
// 选择器：第一个孩子成功，第二个孩子（"备用"）永远不跑。参数 = 两个孩子写进黑板的键（改它是行为上的改动；只改 name 不算改动）
const treeBody = (first = 'calc.double', second = 'calc.double') => ({ sel: '挑一个算', do: [
  { compute: KEY, name: '主算', params: { n: '$n' }, writes: { [first]: 'double' } },
  { compute: KEY, name: '备用', params: { n: '$n' }, writes: { [second]: 'double' } }
] })
const NOTE = { change: '换个算法', claims: [{ better: 'new', when: '总是', basis: 'inferred' }] }

function setup({ candidates = {}, history = false } = {}) {
  const rt = makeRuntime()
  const delivered = []
  const bridge = new Bridge({
    executor: rt.executor, library: rt.library, sandbox: rt.sandbox, registry: rt.registry, prompts,
    deliver: (sessionId, message) => { delivered.push({ sessionId, ...message }); return true },
    notify: () => {}, candidates, ...(history ? { history: new TaskHistory({ dir: null }) } : {})
  })
  if (history) rt.executor.on('event', (e) => bridge.history.observe(e))
  let turn = 0
  const claim = () => {
    const message = delivered.at(-1)
    return bridge.onPreStep({ sessionId: message.sessionId, turn: ++turn, step: 1, messages: [{ source: message.source }] })
  }
  const lib = { library: rt.library, sandbox: rt.sandbox, registry: rt.registry }
  const v1 = saveCapsule(lib, 'code', { name: 'calc.double', description: '乘 2', signature: SIG, body: V1 })
  const t1 = saveCapsule(lib, 'trees', { name: 'calc.pick', description: '挑一个算', signature: TSIG, body: treeBody() })
  assert.equal(v1.ok && t1.ok, true)
  return { ...rt, bridge, delivered, claim, v1: v1.hash, t1: t1.hash }
}

/** 跑一个任务（树 = tree），领下复盘请求 */
async function runTask(ctx, tree, { training = true } = {}) {
  const plan = ctx.bridge.startPlanning({ sessionId: 's1', instruction: '算 42', training })
  assert.equal(plan.ok, true, plan.error)
  ctx.claim()
  const submitted = ctx.bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree })
  assert.equal(submitted.ok, true, JSON.stringify(submitted))
  await runUntil(ctx.executor, () => ctx.executor.task.state === 'done')
  const review = ctx.delivered.at(-1)
  assert.equal(review.source.reason, 'reflect')
  ctx.claim()
  return { requestId: /复盘请求 (c\d+)/.exec(review.text)[1], text: review.text }
}

const codeTask = (ref) => ({ seq: '算', do: [{ compute: ref, params: { n: 21 }, writes: { 'calc.double': 'double' } }] })
const treeTask = (ref) => ({ seq: '算', do: [{ use: ref, params: { n: 21 } }] })
const save = (ctx, requestId, folder, name, body, extra = {}) => ctx.bridge.saveCapsule({
  sessionId: 's1', requestId, folder, name, description: 'x', signature: folder === 'code' ? SIG : TSIG, body, ...extra
})

test('P1 留着：改动的节点一次没执行就能留；复盘请求列出改动节点的执行；留着的不挡结束复盘；到次数上限要下结论', async () => {
  const ctx = setup({ candidates: { maxKeeps: 1 } })
  const first = await runTask(ctx, treeTask(TREE), { training: false })
  const cand = save(ctx, first.requestId, 'trees', 'calc.pick', treeBody('calc.double', 'calc.alt'), { candidate: true, replaces: ctx.t1, versionNote: NOTE })
  assert.equal(cand.ok, true, JSON.stringify(cand))
  const v2 = cand.ref.split('@')[1]
  assert.equal(ctx.bridge.reflectDone({ sessionId: 's1', requestId: first.requestId, summary: '存了候选' }).ok, true)

  const second = await runTask(ctx, treeTask(`${TREE}@candidate`))
  assert.match(second.text, /已留过 0 次（最多 1 次）/)
  assert.match(second.text, /改动的节点这次的执行：c\.2 执行 0 次/)
  assert.match(ctx.bridge.reflectDone({ sessionId: 's1', requestId: second.requestId, summary: 'x' }).error, /转正、放弃，或（改动这次没起作用时）留着/)
  assert.match(ctx.bridge.decideCandidate({ sessionId: 's1', requestId: second.requestId, ref: TREE, action: 'keep', reason: '' }).error, /reason is required/)
  const kept = ctx.bridge.decideCandidate({ sessionId: 's1', requestId: second.requestId, ref: TREE, action: 'keep', reason: 'c.2 一次没执行：第一个孩子每次都成功' })
  assert.equal(kept.ok, true, kept.error)
  assert.deepEqual([kept.kept, kept.maxKeeps], [1, 1])
  assert.equal(ctx.library.readManifest()[TREE].candidate, v2, '留着：仍是候选')
  assert.equal(ctx.library.versions.get(TREE, v2).keeps.length, 1)
  assert.equal(ctx.bridge.reflectDone({ sessionId: 's1', requestId: second.requestId, summary: '留着' }).ok, true, '留着的算已下结论')
  // capsule_get 的候选一栏写出留过几次
  const tools = Object.fromEntries(knowledgeTools({ registry: ctx.registry, library: ctx.library, game: ctx.game, maxOutputChars: 20000 }).map((t) => [t.name, t]))
  assert.equal((await tools.capsule_get.execute({ ref: TREE })).candidate.keeps.length, 1)

  // 到上限：不能再留
  const third = await runTask(ctx, treeTask(`${TREE}@candidate`))
  assert.match(third.text, /已留过 1 次（最多 1 次）/)
  assert.match(ctx.bridge.decideCandidate({ sessionId: 's1', requestId: third.requestId, ref: TREE, action: 'keep', reason: '还是没跑到' }).error, /already been kept 1 times \(max 1\)/)
  assert.equal(ctx.bridge.decideCandidate({ sessionId: 's1', requestId: third.requestId, ref: TREE, action: 'discard', reason: '一直测不到' }).ok, true)
})

test('P1 留着：改动执行过时，要先在 task_assess 里把候选的判断全核为 open 才能留；没执行过的候选不能留', async () => {
  const ctx = setup({ history: true })
  const first = await runTask(ctx, codeTask(KEY), { training: false })
  assert.equal(ctx.bridge.assess({ sessionId: 's1', requestId: first.requestId, none: '无' }).ok, true)
  const cand = save(ctx, first.requestId, 'code', 'calc.double', V2, { candidate: true, replaces: ctx.v1, versionNote: NOTE })
  const v2 = cand.ref.split('@')[1]
  assert.match(ctx.bridge.decideCandidate({ sessionId: 's1', requestId: first.requestId, ref: KEY, action: 'keep', reason: 'x' }).error, /did not run in this task/)
  assert.equal(ctx.bridge.reflectDone({ sessionId: 's1', requestId: first.requestId, summary: '存了候选' }).ok, true)

  const second = await runTask(ctx, codeTask(`${KEY}@candidate`))
  const c = second.requestId
  assert.match(ctx.bridge.decideCandidate({ sessionId: 's1', requestId: c, ref: KEY, action: 'keep', reason: '条件没出现' }).error, /every version claim of .* is reviewed "open" in task_assess first \(not yet open: \[0\]\)/)
  assert.equal(ctx.bridge.assess({ sessionId: 's1', requestId: c, none: '无', claims: [{ ref: `${KEY}@${v2}`, claim: 0, status: 'confirmed', evidence: '42' }] }).ok, true)
  assert.match(ctx.bridge.decideCandidate({ sessionId: 's1', requestId: c, ref: KEY, action: 'keep', reason: 'x' }).error, /not yet open: \[0\]/, '核成 confirmed 不算')
  assert.equal(ctx.bridge.assess({ sessionId: 's1', requestId: c, none: '无', claims: [{ ref: `${KEY}@${v2}`, claim: 0, status: 'open', evidence: '这次说明不了' }] }).ok, true)
  const kept = ctx.bridge.decideCandidate({ sessionId: 's1', requestId: c, ref: KEY, action: 'keep', reason: '判断的条件这次没出现' })
  assert.equal(kept.ok, true, kept.error)
  assert.equal(ctx.bridge.reflectDone({ sessionId: 's1', requestId: c, summary: '留着' }).ok, true)
  assert.equal(normalizeConfig({ logger: null }).candidates.maxKeeps, 3)
  assert.throws(() => normalizeConfig({ logger: null, candidates: { maxKeeps: 0 } }), /maxKeeps/)
})

test('P2 changes：校验格式；节点要对着差异核（没改动的、漏写的都拒绝）；代码胶囊不能写；判断按条存、带 change；复盘请求按改动分条', async () => {
  // 格式
  assert.match(CapsuleVersions.check({ changes: [] }).errors[0], /非空数组/)
  assert.ok(CapsuleVersions.check({ changes: [{ nodes: ['c.1'], change: 'a', claims: [] }] }).errors.some((e) => /claims 要 1–2 条/.test(e)))
  assert.ok(CapsuleVersions.check({ changes: [{ nodes: ['c.1'], change: 'a', claims: NOTE.claims }], claims: NOTE.claims }).errors.some((e) => /顶层不写 claims/.test(e)))
  assert.ok(CapsuleVersions.check({ changes: Array.from({ length: 4 }, () => ({ nodes: ['c.1'], change: 'a', claims: NOTE.claims })) }).errors.some((e) => /最多 3 处/.test(e)))
  const ok = CapsuleVersions.check({ changes: [{ nodes: ['/c.1'], change: '改主算', claims: NOTE.claims }, { id: 'X', nodes: ['c.2'], change: '改备用', claims: NOTE.claims }] })
  assert.equal(ok.ok, true, JSON.stringify(ok.errors))
  assert.deepEqual(ok.note.changes, [{ id: 'A', nodes: ['c.1'], change: '改主算' }, { id: 'X', nodes: ['c.2'], change: '改备用' }])
  assert.equal(ok.note.change, 'A：改主算；X：改备用')
  assert.deepEqual(ok.note.claims.map((c) => c.change), ['A', 'X'])

  // 节点对着差异核（纯函数）
  const from = { id: 'c', type: 'Sequence', children: [{ id: 'c.1', type: 'Action', name: 'a', cmd: 'key/up' }, { id: 'c.2', type: 'Action', name: 'b' }] }
  const to = { id: 'c', type: 'Sequence', children: [{ id: 'c.1', type: 'Action', name: 'a2', cmd: 'key/down' }, { id: 'c.2', type: 'Action', name: 'b' }, { id: 'c.3', type: 'Action', name: 'new' }] }
  const diff = changedNodes(from, to)
  assert.deepEqual([diff.touched.sort(), diff.consequence], [['c.1', 'c.3'], ['c']], '只因孩子增删才改动的根不算改动')
  // 只改 name（说明文字）不算改动；name + 孩子增删的祖先也只算"因孩子而改动"
  const renamed = changedNodes(from, { ...from, name: '改了说明', children: [{ ...from.children[0], name: '也改了说明' }, from.children[1]] })
  assert.deepEqual([renamed.touched, renamed.all], [[], []])
  const renamedAndGrown = changedNodes(from, { ...to, name: '改了说明' })
  assert.deepEqual(renamedAndGrown.consequence, ['c'])
  assert.deepEqual(checkChangeNodes([{ id: 'A', nodes: ['c.1'] }, { id: 'B', nodes: ['c.3'] }], diff), [])
  assert.match(checkChangeNodes([{ id: 'A', nodes: ['c.1'] }], diff)[0], /没写进任何一处改动的 nodes：c\.3/)
  assert.match(checkChangeNodes([{ id: 'A', nodes: ['c.1', 'c.2'] }, { id: 'B', nodes: ['c.3'] }], diff)[0], /A 列的节点 c\.2 相对旧版没有改动/)
  assert.deepEqual(checkChangeNodes([{ id: 'A', nodes: ['c'] }], diff), [], '列父节点覆盖下面所有改动')
  const runs = nodeRuns({ events: [
    { event: 'node', phase: 'exit', id: 'n1/c.1', type: 'Condition', status: 'SUCCESS' }, { event: 'node', phase: 'exit', id: 'n1/c.1', type: 'Condition', status: 'FAILURE' },
    { event: 'node', phase: 'exit', id: 'n1/c.1.2', status: 'FAILURE' },
    { event: 'node', phase: 'exit', id: 'n1', ref: 'trees/x@h', status: 'SUCCESS' }
  ] }, 'trees/x@h', ['c.1', 'c.3'])
  assert.deepEqual(runs.map((r) => [r.node, r.type, r.runs, r.successes, r.failures]), [['c.1', 'Condition', 2, 1, 1], ['c.3', null, 0, 0, 0]], '只数节点自己，下面的失败不算')

  // 存候选时核节点；代码胶囊不能写
  const ctx = setup()
  const first = await runTask(ctx, treeTask(TREE), { training: false })
  const c = first.requestId
  const both = treeBody('calc.main', 'calc.alt')
  const changes = (list) => ({ changes: list.map(([nodes, change]) => ({ nodes, change, claims: NOTE.claims })) })
  assert.match(save(ctx, c, 'trees', 'calc.pick', both, { candidate: true, replaces: ctx.t1, versionNote: changes([[['c.1'], '改主算']]) }).errors.join(), /没写进任何一处改动的 nodes：c\.2/)
  assert.match(save(ctx, c, 'code', 'calc.double', V2, { candidate: true, replaces: ctx.v1, versionNote: changes([[['c.1'], 'x']]) }).errors[0], /只用于子树/)
  const saved = save(ctx, c, 'trees', 'calc.pick', both, { candidate: true, replaces: ctx.t1, versionNote: changes([[['c.1'], '改主算'], [['c.2'], '改备用']]) })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const v2 = saved.ref.split('@')[1]
  const rec = ctx.library.versions.get(TREE, v2)
  assert.deepEqual(rec.changes.map((x) => [x.id, x.nodes]), [['A', ['c.1']], ['B', ['c.2']]])
  assert.deepEqual(rec.claims.map((x) => [x.change, x.status]), [['A', 'open'], ['B', 'open']])
  assert.equal(ctx.bridge.reflectDone({ sessionId: 's1', requestId: c, summary: '存了' }).ok, true)

  // 复盘请求按改动分条；版本判断标出改动
  const second = await runTask(ctx, treeTask(`${TREE}@candidate`))
  assert.match(second.text, /- 改动 A（改主算）：c\.1 执行 1 次（成功 1 \/ 失败 0）；对应版本判断 \[0\]/)
  assert.doesNotMatch(second.text, /下面的节点失败/)
  assert.match(second.text, /- 改动 B（改备用）：c\.2 执行 0 次；对应版本判断 \[1\]/)
  assert.match(second.text, new RegExp(`${TREE}@${v2}（替换了 @${ctx.t1}）\\[1\\]（改动 B）`))
  // 改动 A 跑了：不满足"改动节点一次没执行"，判断也没核 → 不能留
  assert.match(ctx.bridge.decideCandidate({ sessionId: 's1', requestId: second.requestId, ref: TREE, action: 'keep', reason: 'x' }).error, /c\.1 执行 1 次/)
})

test('P3 等候选：Bridge.stillWaiting——候选还在、没被留过 → 还在等；留过 / 放弃 / 只有名字 → 不等了', async () => {
  const ctx = setup()
  const first = await runTask(ctx, codeTask(KEY), { training: false })
  const v2 = save(ctx, first.requestId, 'code', 'calc.double', V2, { candidate: true, replaces: ctx.v1, versionNote: NOTE }).ref.split('@')[1]
  ctx.bridge.reflectDone({ sessionId: 's1', requestId: first.requestId, summary: 'x' })
  const since = new Date(Date.now() - 1000).toISOString()
  assert.equal(ctx.bridge.stillWaiting(`${KEY}@${v2}`, since), true)
  assert.equal(ctx.bridge.stillWaiting(KEY, since), false, '只有名字 = 结束复盘时没有候选')
  assert.equal(ctx.bridge.stillWaiting(`${KEY}@${ctx.v1}`, since), false, '不是现在的候选')
  assert.deepEqual([...ctx.bridge.candidateKeys({})], [KEY])
  ctx.library.versions.mark(KEY, v2, { keeps: [{ at: new Date().toISOString(), by: 't', reason: 'r' }] })
  assert.equal(ctx.bridge.stillWaiting(`${KEY}@${v2}`, since), false, '等的期间被留过')
  assert.equal(ctx.bridge.stillWaiting(`${KEY}@${v2}`, new Date(Date.now() + 60_000).toISOString()), true, '留在等之前的不算')
})

test('任务在候选子树里中断（2026-12-01）：只有进入事件也算执行过这个候选，要下结论；改动节点的"进去了没走完"单独列出，不能当"没执行"来留', () => {
  const ctx = setup()
  const lib = { library: ctx.library, sandbox: ctx.sandbox, registry: ctx.registry }
  const cand = saveCapsule(lib, 'trees', { name: 'calc.pick', description: '挑一个算', signature: TSIG, body: treeBody('calc.main', 'calc.alt') }, { candidate: true })
  assert.equal(cand.ok, true, JSON.stringify(cand))
  const ref = `${TREE}@${cand.hash}`
  // 子树进去了，主算进去了、还没出来，任务就中断了：没有任何退出事件
  const task = { spec: null, events: [
    { event: 'node', phase: 'enter', id: 'n1', type: 'SubTree', ref },
    { event: 'node', phase: 'enter', id: 'n1/c', type: 'Selector' },
    { event: 'node', phase: 'enter', id: 'n1/c.1', type: 'Compute', ref: `${KEY}@${ctx.v1}` }
  ] }
  assert.equal(ctx.bridge.candidateRan(task, TREE, cand.hash), true)
  const use = ctx.bridge.candidateUse(task)
  assert.deepEqual(use.pinnedNotRan, [])
  assert.deepEqual(use.ran.map((c) => [c.key, c.hash, c.runs, c.unfinished]), [[TREE, cand.hash, 0, 1]])
  const text = ctx.bridge.renderCandidateUse(use)
  assert.match(text, /这次执行 0 次、成功 0 次，另有 1 次进去了、任务在它里面中断（没走完）/)
  assert.match(text, /c\.1 执行 0 次，另有 1 次进去了、任务在里面中断/)
  assert.doesNotMatch(text, /没执行到的候选/)

  const runs = nodeRuns(task, ref, ['c.1', 'c.2'])
  assert.deepEqual(runs.map((r) => [r.node, r.runs, r.unfinished ?? 0]), [['c.1', 0, 1], ['c.2', 0, 0]])
})
