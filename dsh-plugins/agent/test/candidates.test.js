import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import { Bridge } from '../src/llm/bridge.js'
import { loadPrompts } from '../src/llm/prompts.js'
import { saveCapsule } from '../src/capsules/save.js'
import { planGc } from '../src/capsules/gc.js'
import { knowledgeTools } from '../src/tools/knowledge.js'
import { diffLines } from '../src/bt/diff.js'
import { normalizeConfig } from '../src/config.js'
import { makeRuntime, runUntil } from './helpers.js'

// 候选版本实测设计方案（docs/候选版本实测设计方案.md 第三稿）

const prompts = loadPrompts(fileURLToPath(new URL('../prompts', import.meta.url)))
const SIG = { inputs: { n: { type: 'int', required: true } }, outputs: { double: { type: 'int' } } }
const V1 = 'function main(p: { n: number }) { return { double: p.n * 2 } }'
const V2 = 'function main(p: { n: number }) { return { double: p.n + p.n } }'
const V3 = 'function main(p: { n: number }) {\n  const d = p.n + p.n\n  return { double: d }\n}'
const NOTE = { change: '换个算法', claims: [{ better: 'new', when: '总是', basis: 'inferred' }] }
const KEY = 'code/calc.double'

function setup({ candidates } = {}) {
  const rt = makeRuntime()
  const delivered = []
  const bridge = new Bridge({
    executor: rt.executor, library: rt.library, sandbox: rt.sandbox, registry: rt.registry, prompts,
    deliver: (sessionId, message) => { delivered.push({ sessionId, ...message }); return true },
    notify: () => {}, ...(candidates ? { candidates } : {})
  })
  let turn = 0
  const claim = () => {
    const message = delivered.at(-1)
    return bridge.onPreStep({ sessionId: message.sessionId, turn: ++turn, step: 1, messages: [{ source: message.source }] })
  }
  const v1 = saveCapsule({ library: rt.library, sandbox: rt.sandbox, registry: rt.registry }, 'code', { name: 'calc.double', description: '乘 2', signature: SIG, body: V1 })
  assert.equal(v1.ok, true, JSON.stringify(v1))
  return { ...rt, bridge, delivered, claim, v1: v1.hash }
}

/** 规划一个用 ref 的任务、跑完、领下复盘请求。@returns 复盘请求 id 与正文、规划请求正文 */
async function runTask(ctx, ref, { training = false } = {}) {
  const plan = ctx.bridge.startPlanning({ sessionId: 's1', instruction: '算 42', training })
  assert.equal(plan.ok, true, plan.error)
  const planText = ctx.delivered.at(-1).text
  ctx.claim()
  const tree = { seq: '算', do: [
    { compute: ref, params: { n: 21 }, writes: { 'calc.double': 'double' } },
    { cond: 'blackboard/compare', params: { key: 'calc.double', op: '==', value: 42 } }
  ] }
  const submitted = ctx.bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree })
  assert.equal(submitted.ok, true, JSON.stringify(submitted))
  await runUntil(ctx.executor, () => ctx.executor.task.state === 'done')
  const review = ctx.delivered.at(-1)
  assert.equal(review.source.reason, 'reflect')
  ctx.claim()
  const requestId = /复盘请求 (c\d+)/.exec(review.text)[1]
  return { requestId, text: review.text, planText, taskId: plan.taskId }
}

const save = (ctx, requestId, body, extra = {}) => ctx.bridge.saveCapsule({
  sessionId: 's1', requestId, folder: 'code', name: 'calc.double', description: '乘 2', signature: SIG, body, ...extra
})

test('候选：存成候选后当前版不变；名字@candidate 钉候选；已有候选时要说清做法；修订顶替旧候选；和当前版、旧版、放弃过的相同被拒（D1、D2）', async () => {
  const ctx = setup()
  const { library, bridge, v1 } = ctx
  const first = await runTask(ctx, KEY)
  const c = first.requestId

  assert.match(save(ctx, c, V2, { candidate: true }).errors[0], /already exists.*replaces/, '候选照样要写 replaces')
  assert.match(save(ctx, c, V2, { candidate: true, replaces: v1 }).errors[0], /versionNote is required/)
  const saved = save(ctx, c, V2, { candidate: true, replaces: v1, versionNote: NOTE })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(saved.candidate, true)
  const v2 = saved.ref.split('@')[1]
  assert.equal(library.readManifest()[KEY].hash, v1, '当前版不变')
  assert.equal(library.readManifest()[KEY].candidate, v2)
  assert.equal(library.pin(KEY), `${KEY}@${v1}`)
  assert.equal(library.pin(`${KEY}@candidate`), `${KEY}@${v2}`)
  assert.equal(library.get(`${KEY}@candidate`).hash, v2)
  assert.deepEqual(library.versions.get(KEY, v2).candidate !== undefined, true)
  assert.throws(() => library.pin('code/core.json.query@candidate'), /has no candidate/)

  // 已有候选：不说清做法 → 拒绝并列出做法；revises 不对 → 拒绝；revises 对 → 顶替，旧的记 revised
  const again = save(ctx, c, V3, { candidate: true, replaces: v1, versionNote: NOTE })
  assert.match(again.errors[0], /already has a candidate/)
  assert.match(again.errors[0], /revises/)
  assert.match(save(ctx, c, V3, { candidate: true, replaces: v1, versionNote: NOTE, revises: v1 }).errors[0], /is not the candidate/)
  assert.match(save(ctx, c, V3, { revises: v2, replaces: v1, versionNote: NOTE }).errors[0], /revises only goes with candidate/)
  const revised = save(ctx, c, V3, { candidate: true, replaces: v1, versionNote: { ...NOTE, change: '修订自 @' + v2 }, revises: v2 })
  assert.equal(revised.ok, true, JSON.stringify(revised))
  const v3 = revised.ref.split('@')[1]
  assert.equal(revised.revised, `${KEY}@${v2}`)
  assert.equal(library.readManifest()[KEY].candidate, v3)
  assert.equal(library.versions.get(KEY, v2).revised.by, v3)
  assert.deepEqual(library.versions.get(KEY, v3).candidate, { revises: v2 })

  // 和当前版相同、和现有候选相同
  assert.match(save(ctx, c, V1, { candidate: true, replaces: v1, versionNote: NOTE, revises: v3 }).errors[0], /same as the current version/)
  assert.match(save(ctx, c, V3, { candidate: true, replaces: v1, versionNote: NOTE, revises: v3 }).errors[0], /same as the existing candidate/)
  // 旧候选 v2 文件还在（被修订）：再存 v2 = 旧版本
  assert.match(save(ctx, c, V2, { candidate: true, replaces: v1, versionNote: NOTE, revises: v3 }).errors[0], /old version/)

  // 放弃：本任务没跑过候选，转正被拒，放弃可以；放弃过的版本不能再存成候选
  assert.match(bridge.decideCandidate({ sessionId: 's1', requestId: c, ref: KEY, action: 'promote', reason: '更快' }).error, /did not run in this task/)
  assert.match(bridge.decideCandidate({ sessionId: 's1', requestId: c, ref: KEY, action: 'discard', reason: '' }).error, /reason is required/)
  const dropped = bridge.decideCandidate({ sessionId: 's1', requestId: c, ref: KEY, action: 'discard', reason: '思路不对' })
  assert.equal(dropped.ok, true, dropped.error)
  assert.equal(library.readManifest()[KEY].candidate, undefined)
  assert.equal(library.versions.get(KEY, v3).discarded.reason, '思路不对')
  assert.match(save(ctx, c, V3, { candidate: true, replaces: v1, versionNote: NOTE }).errors[0], /was discarded before/)
  assert.match(bridge.decideCandidate({ sessionId: 's1', requestId: c, ref: KEY, action: 'discard', reason: 'x' }).error, /has no candidate/)
  // 新名字不能直接存成候选
  assert.match(ctx.bridge.saveCapsule({ sessionId: 's1', requestId: c, folder: 'code', name: 'calc.other', description: 'x', signature: SIG, body: V1, candidate: true }).errors[0], /not in the library yet/)
})

test('候选：本任务执行过的候选，复盘请求列出它；结束复盘前必须转正或放弃；不能直接修订或替换；转正后当前版换成候选（D4）', async () => {
  const ctx = setup()
  const { library, bridge, v1 } = ctx
  const first = await runTask(ctx, KEY)
  const v2 = save(ctx, first.requestId, V2, { candidate: true, replaces: v1, versionNote: NOTE }).ref.split('@')[1]
  assert.equal(bridge.reflectDone({ sessionId: 's1', requestId: first.requestId, summary: '存了候选' }).ok, true, '没执行过的候选不要求结论')

  // 训练任务：规划请求带"优先用候选"
  const second = await runTask(ctx, `${KEY}@candidate`, { training: true })
  assert.match(second.planText, /\*\*候选版本\*\*：胶囊库里有候选版本的胶囊/)
  assert.match(second.text, /## 候选/)
  assert.match(second.text, new RegExp(`本任务执行过的候选[^\\n]*\\n- ${KEY}@${v2}（当前版 @${v1}）：改动：换个算法；这次执行 1 次、成功 1 次`))
  const c = second.requestId
  assert.match(bridge.reflectDone({ sessionId: 's1', requestId: c, summary: '好了' }).error, /要用 capsule_candidate/)
  assert.match(save(ctx, c, V3, { candidate: true, replaces: v1, versionNote: NOTE }).errors[0], /it ran in this task: first decide/)
  assert.match(save(ctx, c, V3, { candidate: true, replaces: v1, versionNote: NOTE, revises: v2 }).errors[0], /ran in this task: decide on it first/)
  assert.match(save(ctx, c, V3, { replaces: v1, versionNote: NOTE }).errors[0], /ran in this task: decide on it first/, '直接替换当前版也要先下结论')

  const promoted = bridge.decideCandidate({ sessionId: 's1', requestId: c, ref: `${KEY}@candidate`, action: 'promote', reason: '这次一样对' })
  assert.equal(promoted.ok, true, promoted.error)
  assert.equal(library.readManifest()[KEY].hash, v2)
  assert.equal(library.readManifest()[KEY].candidate, undefined)
  assert.equal(library.versions.get(KEY, v2).promoted.reason, '这次一样对')
  assert.equal(library.versions.get(KEY, v2).parent, v1, '原当前版成为它的上一版')
  const kt = Object.fromEntries(knowledgeTools({ registry: ctx.registry, library, game: ctx.game, maxOutputChars: 20000 }).map((t) => [t.name, t]))
  const chain = (await kt.capsule_get.execute({ ref: KEY })).versionChain
  assert.deepEqual([chain[0].ref, chain[0].promoted.reason], [`${KEY}@${v2}`, '这次一样对'], '链上的版本写出结局（2026-11-30）')
  // 下完结论再存新候选，建立在新的当前版上
  const next = save(ctx, c, V3, { candidate: true, replaces: v2, versionNote: NOTE })
  assert.equal(next.ok, true, JSON.stringify(next))
  assert.equal(library.versions.get(KEY, next.ref.split('@')[1]).parent, v2)
  assert.equal(bridge.reflectDone({ sessionId: 's1', requestId: c, summary: '转正了' }).ok, true)

  // 非训练任务：缺省不写"优先用候选"；复盘请求列出"有候选、这次用的是当前版"
  const third = await runTask(ctx, KEY)
  assert.doesNotMatch(third.planText, /候选版本/)
  assert.match(third.text, new RegExp(`本任务用到的条目有候选，这次用的是当前版：\\n- ${KEY}@${v2}：候选 @${next.ref.split('@')[1]}`))
})

test('候选：直接替换当前版、名字下架时候选一并放弃；GC 不收候选；prefer 配置（D1、D3）', async () => {
  const ctx = setup({ candidates: { prefer: 'all' } })
  const { library, bridge, v1 } = ctx
  const first = await runTask(ctx, KEY)
  const v2 = save(ctx, first.requestId, V2, { candidate: true, replaces: v1, versionNote: NOTE }).ref.split('@')[1]
  assert.ok(planGc({ dir: library.dir, stats: null, keepDays: 0 }).collect.every((c) => c.ref !== `${KEY}@${v2}`), 'GC 不收候选')
  assert.match(bridge.preferCandidatesText('any-task'), /优先用候选/, "prefer: 'all' 对所有任务")
  const replaced = save(ctx, first.requestId, V3, { replaces: v1, versionNote: NOTE })
  assert.equal(replaced.ok, true, JSON.stringify(replaced))
  assert.equal(library.readManifest()[KEY].candidate, undefined)
  assert.equal(library.versions.get(KEY, v2).discarded.reason, '当前版已换')
  assert.equal(bridge.preferCandidatesText('any-task'), '', '库里没有候选就不写')

  const v3 = replaced.ref.split('@')[1]
  const cand = save(ctx, first.requestId, V2.replace('p.n + p.n', '2 * p.n'), { candidate: true, replaces: v3, versionNote: NOTE })
  assert.equal(cand.ok, true, JSON.stringify(cand))
  library.retire(KEY, { reason: '测试下架', at: new Date().toISOString() })
  assert.equal(library.readManifest()[KEY].candidate, undefined)
  assert.equal(library.versions.get(KEY, cand.ref.split('@')[1]).discarded.reason, '名字已下架')

  assert.equal(normalizeConfig({ logger: null }).candidates.prefer, 'training')
  assert.throws(() => normalizeConfig({ logger: null, candidates: { prefer: 'sometimes' } }), /candidates.prefer/)
  const off = setup({ candidates: { prefer: 'off' } })
  const r = await runTask(off, KEY)
  save(off, r.requestId, V2, { candidate: true, replaces: off.v1, versionNote: NOTE })
  off.bridge.trainingTasks.add('t-x')
  assert.equal(off.bridge.preferCandidatesText('t-x'), '')
})

test('候选：候选子树自动钉同一次复盘存下的候选代码；只存候选代码时提醒用到它的子树（D1）', async () => {
  const ctx = setup()
  const { library, bridge, v1 } = ctx
  const treeBody = { seq: '算两倍', do: [{ compute: KEY, params: { n: '$n' }, writes: { 'calc.double': 'double' } }] }
  const tree = saveCapsule({ library, sandbox: ctx.sandbox, registry: ctx.registry }, 'trees', { name: 'calc.double-flow', description: '算两倍', signature: { inputs: { n: { type: 'int', required: true } } }, body: treeBody })
  assert.equal(tree.ok, true, JSON.stringify(tree))
  const first = await runTask(ctx, KEY)
  const code = save(ctx, first.requestId, V2, { candidate: true, replaces: v1, versionNote: NOTE })
  assert.match(code.notice, /trees\/calc\.double-flow/)
  const v2 = code.ref.split('@')[1]
  const treeCand = bridge.saveCapsule({
    sessionId: 's1', requestId: first.requestId, folder: 'trees', name: 'calc.double-flow', description: '算两倍', candidate: true,
    replaces: tree.hash, versionNote: NOTE, signature: { inputs: { n: { type: 'int', required: true } } },
    body: { seq: '算两倍（候选）', do: [{ compute: KEY, params: { n: '$n' }, writes: { 'calc.double': 'double' } }] }
  })
  assert.equal(treeCand.ok, true, JSON.stringify(treeCand))
  assert.deepEqual(treeCand.rewritten.map((r) => r.to), [`${KEY}@${v2}`])
  assert.equal(library.get(treeCand.ref).body.children[0].ref, `${KEY}@${v2}`)
  assert.equal(library.get(tree.ref).body.children[0].ref, `${KEY}@${v1}`, '当前版的子树不动')
})

test('候选：capsule_get 显示候选、against 给子树和代码的差异；capsule_search 标 candidate（D2）', async () => {
  const ctx = setup()
  const { library, v1 } = ctx
  const first = await runTask(ctx, KEY)
  const v2 = save(ctx, first.requestId, V3, { candidate: true, replaces: v1, versionNote: NOTE }).ref.split('@')[1]
  const tools = Object.fromEntries(knowledgeTools({ registry: ctx.registry, library, game: ctx.game, maxOutputChars: 20000 }).map((t) => [t.name, t]))
  const current = await tools.capsule_get.execute({ ref: KEY })
  assert.equal(current.ref, `${KEY}@${v1}`)
  assert.deepEqual([current.candidate.ref, current.candidate.use, current.candidate.change], [`${KEY}@${v2}`, `${KEY}@candidate`, '换个算法'])
  const cand = await tools.capsule_get.execute({ ref: `${KEY}@candidate`, against: 'current' })
  assert.deepEqual([cand.ref, cand.isCandidate, cand.current], [`${KEY}@${v2}`, true, `${KEY}@${v1}`])
  assert.deepEqual([cand.diff.from, cand.diff.to, cand.diff.signatureChanged], [`${KEY}@${v1}`, `${KEY}@${v2}`, false])
  assert.ok(cand.diff.lines.rows.some((r) => r.op === '-' && r.text === V1) && cand.diff.lines.rows.some((r) => r.op === '+' && /const d = p\.n \+ p\.n/.test(r.text)))
  const same = await tools.capsule_get.execute({ ref: KEY, against: 'current' })
  assert.equal(same.diff.same, true)
  await assert.rejects(tools.capsule_get.execute({ ref: KEY, against: 'yesterday' }), /against must be/)
  const search = await tools.capsule_search.execute({ query: 'calc' })
  assert.equal(search.items.find((i) => i.ref === KEY).candidate, true)

  // 子树：按节点给差异
  const sig = { inputs: { n: { type: 'int', required: true } } }
  const t1 = saveCapsule({ library, sandbox: ctx.sandbox, registry: ctx.registry }, 'trees', { name: 'calc.flow', description: 'x', signature: sig, body: { seq: '算', do: [{ compute: `${KEY}@${v1}`, params: { n: '$n' }, writes: { a: 'double' } }] } })
  const t2 = library.writeCandidate('trees', { name: 'calc.flow', description: 'x', signature: sig, body: { ...library.get(t1.ref).body, name: '算（改）' } })
  const treeDiff = await tools.capsule_get.execute({ ref: 'trees/calc.flow@candidate', against: 'current' })
  assert.equal(treeDiff.ref, t2.ref)
  assert.deepEqual(treeDiff.diff.changed.map((c) => Object.keys(c.fields)), [['name']])
  assert.deepEqual(diffLines('a\nb\nc', 'a\nx\nc').rows, [{ op: '+', line: 2, text: 'x' }, { op: '-', line: 2, text: 'b' }])
})

test('候选：放弃过的版本只改签名 hint 也不能再存成候选；它的判断不再列进只跑了旧版的复盘；capsule_get 写出结局与理由（2026-11-30）', async () => {
  const ctx = setup()
  const { library, bridge, v1 } = ctx
  const first = await runTask(ctx, KEY)
  const v2 = save(ctx, first.requestId, V2, { candidate: true, replaces: v1, versionNote: NOTE }).ref.split('@')[1]
  assert.equal(bridge.reflectDone({ sessionId: 's1', requestId: first.requestId, summary: '存了候选' }).ok, true)

  // 跑当前版的任务：候选还在，它的判断列出来；这次复盘放弃它
  const second = await runTask(ctx, KEY)
  assert.match(second.text, new RegExp(`${KEY}@${v2}（替换了 @${v1}）\\[0\\]`))
  const dropped = bridge.decideCandidate({ sessionId: 's1', requestId: second.requestId, ref: KEY, action: 'discard', reason: '末项输出不合签名' })
  assert.equal(dropped.ok, true, dropped.error)

  // 只改 hint（或补一个空的 outputs 写法差异）= 同一个行为：拒绝；body 改了照常能存
  const hinted = { inputs: { n: { type: 'int', required: true, hint: '要乘 2 的数' } }, outputs: { double: { type: 'int', hint: '结果' } } }
  assert.match(save(ctx, second.requestId, V2, { signature: hinted, candidate: true, replaces: v1, versionNote: NOTE }).errors[0], new RegExp(`only in signature hints.*${v2}|${v2}.*only in signature hints|discarded ${KEY}@${v2} only in signature hints`))
  const fixed = save(ctx, second.requestId, V2.replace('p.n + p.n', '2 * p.n'), { signature: hinted, candidate: true, replaces: v1, versionNote: NOTE })
  assert.equal(fixed.ok, true, JSON.stringify(fixed))
  assert.equal(bridge.decideCandidate({ sessionId: 's1', requestId: second.requestId, ref: KEY, action: 'discard', reason: '测试用' }).ok, true)
  assert.equal(bridge.reflectDone({ sessionId: 's1', requestId: second.requestId, summary: '放弃了' }).ok, true)

  // 再跑当前版：放弃掉的候选不会再跑，它的判断不列
  const third = await runTask(ctx, KEY)
  assert.doesNotMatch(third.text, /（替换了 @/)

  // capsule_get：不在链上的版本写出结局与理由
  const tools = Object.fromEntries(knowledgeTools({ registry: ctx.registry, library, game: ctx.game, maxOutputChars: 20000 }).map((t) => [t.name, t]))
  const got = await tools.capsule_get.execute({ ref: KEY })
  const other = got.otherVersions.find((o) => o.ref === `${KEY}@${v2}`)
  assert.equal(other.discarded.reason, '末项输出不合签名')
  assert.ok(other.discarded.at && other.discarded.by)
  assert.equal(got.otherVersions.find((o) => o.ref === fixed.ref).discarded.reason, '测试用')
  assert.equal(got.versionChain[0].discarded, undefined, '当前版没有结局字段')
})

test('候选：任务历史记下用到的候选，task_get 的正文列出来（D6）', async () => {
  const { TaskHistory } = await import('../src/history/store.js')
  const { tempDir } = await import('./helpers.js')
  const history = new TaskHistory({ dir: tempDir('stevex-cand-history-') })
  history.record({ task: { taskId: 'task-1', goal: '算 42', state: 'done', spec: null }, candidates: [{ ref: `${KEY}@aaaa1111`, current: `${KEY}@bbbb2222`, ran: true }] })
  assert.deepEqual(history.read('task-1').candidates, [{ ref: `${KEY}@aaaa1111`, current: `${KEY}@bbbb2222`, ran: true }])
  history.record({ task: { taskId: 'task-1', goal: '算 42', state: 'done', spec: null } })
  assert.equal(history.read('task-1').candidates.length, 1, '再写一次（手动补评估）沿用')
})

test('capsule_get 的已知问题一次给 10 条、从新到旧，issuesOffset 翻页（2026-11-30）', async () => {
  const { TaskHistory } = await import('../src/history/store.js')
  const ctx = setup()
  const history = new TaskHistory({ dir: null })
  history.notes.issues[KEY] = Array.from({ length: 12 }, (_, i) => ({ id: `task-${i}#0`, hash: i % 2 ? ctx.v1 : 'aaaa1111', node: `c.${i}`, kind: 'time', problem: `p${i}`, evidence: 'e', status: i === 3 ? 'resolved' : 'open', at: new Date(Date.UTC(2026, 10, 1, i)).toISOString() }))
  const tools = Object.fromEntries(knowledgeTools({ registry: ctx.registry, library: ctx.library, history, game: ctx.game, maxOutputChars: 20000 }).map((t) => [t.name, t]))
  const first = await tools.capsule_get.execute({ ref: KEY })
  assert.deepEqual(first.knownIssues.map((n) => n.id), ['task-11#0', 'task-10#0', 'task-9#0', 'task-8#0', 'task-7#0', 'task-6#0', 'task-5#0', 'task-4#0', 'task-2#0', 'task-1#0'], '从新到旧，resolved 的不列')
  assert.deepEqual([first.knownIssuesTotal, first.knownIssuesOffset, first.knownIssuesNext], [11, 0, 10])
  assert.deepEqual([first.knownIssues[0].version, first.knownIssues[1].version, first.knownIssues[0].node], ['这个版本', '针对 @aaaa1111', 'c.11'])
  const second = await tools.capsule_get.execute({ ref: KEY, issuesOffset: 10 })
  assert.deepEqual([second.knownIssues.map((n) => n.id), second.knownIssuesNext], [['task-0#0'], undefined])
  history.notes.issues[KEY] = history.notes.issues[KEY].slice(0, 2)
  const few = await tools.capsule_get.execute({ ref: KEY })
  assert.deepEqual([few.knownIssues.length, few.knownIssuesTotal], [2, undefined], '一页放得下就不写总数')
})
