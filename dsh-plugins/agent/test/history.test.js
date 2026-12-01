import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Bridge, REQUEST_TOOLS, REFLECT_ONLY_TOOLS, renderOpenIssues, renderCompare } from '../src/llm/bridge.js'
import { loadPrompts } from '../src/llm/prompts.js'
import { buildProfile, formatProfile, splitCalls } from '../src/history/profile.js'
import { TaskHistory, groupByNode } from '../src/history/store.js'
import { CapsuleStats } from '../src/capsules/stats.js'
import { historyTools } from '../src/tools/history.js'
import { makeRuntime, runUntil, tempDir } from './helpers.js'

const prompts = loadPrompts(fileURLToPath(new URL('../prompts', import.meta.url)))

// ── 成本画像（H1）──

const t = (ms) => new Date(Date.UTC(2026, 10, 3, 0, 0, 0) + ms).toISOString()
const ev = (ms, event, extra = {}) => ({ at: t(ms), taskId: 'task-1', event, ...extra })

test('profile: running time excludes waits for LLM turns; calls roll up to every open node and capsule; repeats are listed', () => {
  const events = [
    ev(0, 'task/start', { goal: 'g' }),
    ev(0, 'node', { phase: 'enter', id: 'n1', type: 'Sequence' }),
    ev(0, 'node', { phase: 'enter', id: 'n1.1', type: 'Expand' }),
    ev(100, 'request', { requestId: 'r1', type: 'expand' }),
    ev(100, 'task/state', { state: 'suspended' }),
    ev(5100, 'task/state', { state: 'running' }),
    ev(5100, 'node', { phase: 'exit', id: 'n1.1', type: 'Expand', status: 'SUCCESS' }),
    ...[0, 1, 2].flatMap((i) => [
      ev(5100 + i * 1000, 'node', { phase: 'enter', id: 'n1.2', type: 'SubTree' }),
      ev(5100 + i * 1000, 'node', { phase: 'enter', id: 'n1.2/c.1', type: 'Action' }),
      ev(5900 + i * 1000, 'node', { phase: 'exit', id: 'n1.2/c.1', type: 'Action', status: 'SUCCESS', calls: { actions: 3, reads: 2, observe: 4, settle: 1 } }),
      ev(6000 + i * 1000, 'node', { phase: 'exit', id: 'n1.2', type: 'SubTree', status: 'SUCCESS', ref: 'trees/craft.once@abc' })
    ]),
    ev(8100, 'node', { phase: 'exit', id: 'n1', type: 'Sequence', status: 'SUCCESS' }),
    ev(8100, 'task/state', { state: 'done' }),
    ev(8100, 'task/done', {})
  ]
  const p = buildProfile(events)
  assert.equal(p.outcome, 'done')
  assert.equal(p.durationMs, 8100)
  assert.equal(p.waitMs, 5000)
  assert.equal(p.execMs, 3100)
  assert.deepEqual(p.waits, { 展开: { count: 1, ms: 5000 } })
  assert.deepEqual([p.modCalls, p.actions, p.reads, p.observeReads, p.settleReads], [15, 9, 6, 12, 3], '执行器的观察 / 等稳定读取单列，不进 modCalls')
  assert.deepEqual(p.capsules[0], { ref: 'trees/craft.once@abc', runs: 3, modCalls: 15, ms: 2700, callShare: 1, timeShare: 2700 / 3100 })
  const root = p.nodes.find((n) => n.id === 'n1')
  assert.equal(root.ms, 3100, 'the outer node does not get the 5 s spent waiting for the expansion')
  assert.equal(root.modCalls, 15)
  assert.deepEqual(p.repeats.map((r) => r.key), ['trees/craft.once@abc'], 'nodes inside the capsule are not listed again')
  const text = formatProfile(p)
  assert.match(text, /执行 3\.1 s（不含等 LLM 回合 5\.0 s：展开 1 次 5\.0 s）/)
  assert.match(text, /trees\/craft\.once@abc 执行 3 次，占 mod 调用 100%/)
  assert.match(text, /mod 调用 15 次（树发出的：动作 9 \/ 读取 6）.*；另有执行器的观察读取 12 次、等稳定读取 3 次/)
  assert.equal(buildProfile([ev(0, 'node', { phase: 'enter', id: 'x' })]), null)
})

test('profile calls (候选评估证据补充 E3): only the task tree\'s own call sites, deduped by id + ref + args; shown in the profile and side by side in the comparison', () => {
  const sub = (ms, args) => [
    ev(ms, 'node', { phase: 'enter', id: 'n1.2', type: 'SubTree', ref: 'trees/move.run@aaa' }),
    ev(ms, 'node', { phase: 'enter', id: 'n1.2/c.1', type: 'Compute', ref: 'code/move.inner@bbb' }),
    ev(ms + 10, 'node', { phase: 'exit', id: 'n1.2/c.1', type: 'Compute', status: 'SUCCESS', ref: 'code/move.inner@bbb', args: { r: 9 } }),
    ev(ms + 20, 'node', { phase: 'exit', id: 'n1.2', type: 'SubTree', status: 'SUCCESS', ref: 'trees/move.run@aaa', args })
  ]
  const events = [
    ev(0, 'task/start', { goal: 'g' }),
    ev(0, 'node', { phase: 'enter', id: 'n1.1', type: 'Compute', ref: 'code/move.plan@ccc' }),
    ev(5, 'node', { phase: 'exit', id: 'n1.1', type: 'Compute', status: 'SUCCESS', ref: 'code/move.plan@ccc', args: { targets: '#44608f8e' } }),
    ...sub(10, { brakeRadius: 0.7, arriveRadius: 0.5, targets: '#44608f8e' }),
    ...sub(40, { brakeRadius: 0.7, arriveRadius: 0.5, targets: '#44608f8e' }),
    ...sub(70, { brakeRadius: 0.9, arriveRadius: 0.5, targets: '#44608f8e' }),
    ev(100, 'node', { phase: 'enter', id: 'n1.3', type: 'Condition', ref: 'code/move.near@ddd' }),
    ev(101, 'node', { phase: 'exit', id: 'n1.3', type: 'Condition', status: 'FAILURE', ref: 'code/move.near@ddd', args: null }),
    ev(110, 'task/done', {})
  ]
  const p = buildProfile(events)
  assert.deepEqual(p.calls, [
    { id: 'n1.1', ref: 'code/move.plan@ccc', args: { targets: '#44608f8e' }, runs: 1 },
    { id: 'n1.2', ref: 'trees/move.run@aaa', args: { brakeRadius: 0.7, arriveRadius: 0.5, targets: '#44608f8e' }, runs: 2 },
    { id: 'n1.2', ref: 'trees/move.run@aaa', args: { brakeRadius: 0.9, arriveRadius: 0.5, targets: '#44608f8e' }, runs: 1 },
    { id: 'n1.3', ref: 'code/move.near@ddd', args: null, runs: 1 }
  ], '胶囊内部的 n1.2/c.1 不收')
  const text = formatProfile(p)
  assert.match(text, /这次的树调用胶囊时传的参数（调用点 → 胶囊：实参；列表 \/ 长文本只给指纹）：\n  n1\.1 → code\/move\.plan@ccc：\{targets: #44608f8e\}\n  n1\.2 → trees\/move\.run@aaa：\{brakeRadius: 0\.7, arriveRadius: 0\.5, targets: #44608f8e\}（2 次）\n  n1\.2 → trees\/move\.run@aaa：\{brakeRadius: 0\.9, /)
  assert.match(text, /n1\.3 → code\/move\.near@ddd：（实参解析失败）/)

  // 循环里按变量调的：最多列 12 种，其余计数
  const many = buildProfile([ev(0, 'task/start', {}), ...Array.from({ length: 15 }, (_, i) => ev(i + 1, 'node', { phase: 'exit', id: 'n1.4', type: 'Condition', status: 'SUCCESS', ref: 'code/x@e', args: { i } })), ev(20, 'task/done', {})])
  assert.equal(many.calls.length, 12)
  assert.match(formatProfile(many), /…另有 3 种调用点 × 实参/)

  // 和参考过的同类任务比：版本和参数并排；旧记录（画像里没有 calls）写没记参数；都没调胶囊就不写
  const old = { taskId: 'task-old', metrics: {}, outcome: 'done', goal: '跑路线', profile: { capsules: [] } }
  const prev = { taskId: 'task-prev', metrics: {}, outcome: 'done', goal: '跑路线', profile: { calls: [{ id: 'n1.2', ref: 'trees/move.run@999', args: { brakeRadius: 0.6 }, runs: 1 }] } }
  const compare = renderCompare(p, [prev, old])
  assert.match(compare, /^这次：[^\n]*\n  调用：n1\.1 → code\/move\.plan@ccc：\{targets: #44608f8e\}；n1\.2 → trees\/move\.run@aaa：\{brakeRadius: 0\.7, /)
  assert.match(compare, /\ntask-prev：[^\n]*（done；跑路线）\n  调用：n1\.2 → trees\/move\.run@999：\{brakeRadius: 0\.6\}\n/)
  assert.match(compare, /\ntask-old：[^\n]*（done；跑路线）\n  调用：（这条记录没有记参数）$/)
  const none = { ...p, calls: [] }
  assert.doesNotMatch(renderCompare(none, [old]), /调用：/, '这次没调胶囊、旧记录也没记：不写')
})

// ── 任务记录、检索、淘汰（H4、H5、H9）──

function storeWith(events, options = {}) {
  const dir = tempDir('stevex-history-')
  const history = new TaskHistory({ dir: path.join(dir, 'history'), capsulesDir: path.join(dir, 'capsules'), ...options })
  for (const e of events) history.observe(e)
  return { history, dir }
}

const TASK_EVENTS = (taskId, ref = 'trees/craft.once@abc') => [
  { at: t(0), taskId, event: 'task/start' },
  { at: t(0), taskId, event: 'node', phase: 'enter', id: 'n1', type: 'SubTree' },
  { at: t(10), taskId, event: 'node', phase: 'enter', id: 'n1/c', type: 'Action' },
  { at: t(20), taskId, event: 'node', phase: 'exit', id: 'n1/c', type: 'Action', status: 'SUCCESS', calls: { actions: 4, reads: 1, observe: 2 } },
  { at: t(30), taskId, event: 'node', phase: 'exit', id: 'n1', type: 'SubTree', status: 'SUCCESS', ref },
  { at: t(30), taskId, event: 'task/done' }
]

test('history: assessment checks, record, search (empty is fine), get, capsule notes, review closes the predecessor', () => {
  const { history, dir } = storeWith([...TASK_EVENTS('task-a'), ...TASK_EVENTS('task-b')])
  const spec = { id: 'n1', use: 'trees/craft.once@abc' }

  assert.deepEqual(history.search({ query: 'stick' }), [], 'nothing recorded yet → empty list')

  const bad = history.checkAssessment({ issues: [{ where: 'n9', kind: 'speed', problem: '', evidence: 'x' }], none: 'also none' }, { taskId: 'task-a', spec })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((e) => /issues 和 none 只能写一个/.test(e)))
  assert.ok(bad.errors.some((e) => /"n9" 不在这次的树里/.test(e)))
  assert.ok(bad.errors.some((e) => /kind/.test(e)) && bad.errors.some((e) => /problem 必填/.test(e)))
  assert.match(history.checkAssessment({}, { taskId: 'task-a', spec }).errors[0], /没有问题时写 none/)

  const ok = history.checkAssessment({ issues: [{ where: 'trees/craft.once', kind: 'cost', problem: '每次都重开界面', evidence: '调用 5 次，占 100%', idea: '一次放满' }] }, { taskId: 'task-a', spec })
  assert.equal(ok.ok, true, JSON.stringify(ok.errors))
  const a = history.record({ task: { taskId: 'task-a', goal: '合成 8 个 minecraft:stick', state: 'done', spec }, tree: 'n1 use trees/craft.once', assessment: ok.assessment, usage: { turns: 2, tokens: { total: 900 } } })
  assert.deepEqual([a.metrics.modCalls, a.metrics.actions, a.metrics.turns], [5, 4, 2])
  assert.deepEqual(a.capsules, ['trees/craft.once@abc'])
  assert.ok(a.keywords.includes('stick') && a.keywords.includes('minecraft:stick'))
  assert.ok(fs.existsSync(path.join(dir, 'history', 'task-a.json')))

  const notes = history.notesFor('trees/craft.once@abc')
  assert.equal(notes.length, 1)
  assert.deepEqual([notes[0].id, notes[0].hash, notes[0].status], ['task-a#0', 'abc', 'open'])
  assert.ok(fs.existsSync(path.join(dir, 'capsules', 'notes.json')))

  const found = history.search({ query: 'stick' })
  assert.deepEqual(found.map((r) => [r.taskId, r.openIssues]), [['task-a', 1]])
  const got = history.get('task-a')
  assert.equal(got.retrieved.count, 1)
  assert.equal(got.spec, undefined, 'the authoring spec stays on disk; the agent reads the tree text')
  assert.match(history.get('task-a', { node: 'n9' }).tree, /没有以 n9 开头/)

  // 下一个同类任务参考了 task-a：核对它的问题
  const wrong = history.checkAssessment({ none: '没有重复', review: [{ record: 'task-a', issue: 3, status: 'resolved', evidence: 'x' }] }, { taskId: 'task-b', spec, predecessors: ['task-a'] })
  assert.equal(wrong.ok, false)
  assert.match(wrong.errors[0], /issue 写复盘请求里该问题前面方括号中的序号[\s\S]*\{ record: "task-a", issue: 0 \}/)
  // 常见的写法偏差也认：record 带 #序号、issue 是数字字符串、issue 抄了问题原文
  for (const item of [{ record: 'task-a#0' }, { record: 'task-a [0]（cost）：每次都重开界面' }, { record: 'task-a', issue: '0' }, { record: 'task-a', issue: '每次都重开界面' }]) {
    const loose = history.checkAssessment({ none: 'x', review: [{ ...item, status: 'resolved', evidence: 'y' }] }, { taskId: 'task-b', spec, predecessors: ['task-a'] })
    assert.equal(loose.ok, true, `${JSON.stringify(item)}: ${JSON.stringify(loose.errors)}`)
    assert.deepEqual([loose.assessment.review[0].record, loose.assessment.review[0].issue], ['task-a', 0])
  }
  // 没参考 task-a 也能核对：问题挂在 task-b 执行过的 trees/craft.once 上（2026-11-30 问题跟着胶囊走）
  assert.equal(history.checkAssessment({ none: 'x', review: [{ record: 'task-a', issue: 0, status: 'resolved', evidence: 'y' }] }, { taskId: 'task-b', spec, predecessors: [] }).ok, true)
  assert.match(history.checkAssessment({ none: 'x', review: [{ record: 'task-a', issue: 0, status: 'resolved', evidence: 'y' }] }, { taskId: 'task-c', spec, predecessors: [] }).errors[0], /没有可核对的以往问题/, '没执行过那个胶囊、也没参考：不能核对')
  const reviewed = history.checkAssessment({ none: '一次放满后只取一次', review: [{ record: 'task-a', issue: 0, status: 'resolved', evidence: 'modCalls 5 → 2' }] }, { taskId: 'task-b', spec, predecessors: ['task-a'] })
  assert.equal(reviewed.ok, true, JSON.stringify(reviewed.errors))
  history.record({ task: { taskId: 'task-b', goal: '合成 8 个 minecraft:stick', state: 'done', spec }, assessment: reviewed.assessment, predecessors: ['task-a'] })
  const prev = history.read('task-a')
  assert.equal(prev.assessment.issues[0].status, 'resolved')
  assert.equal(prev.assessment.issues[0].reviews[0].by, 'task-b')
  assert.ok(prev.archived, 'rule 1: all issues reviewed and a later task built on it → archived')
  assert.ok(fs.existsSync(path.join(dir, 'history', 'archive', 'task-a.json')))
  assert.deepEqual(history.notesFor('trees/craft.once'), [], 'the capsule note follows the review')
  assert.deepEqual(history.search({ query: 'stick' }).map((r) => r.taskId), ['task-b'])
  assert.equal(history.search({ query: 'stick', archived: true }).length, 2)

  // 重新打开：索引和笔记从磁盘读回
  const again = new TaskHistory({ dir: path.join(dir, 'history'), capsulesDir: path.join(dir, 'capsules') })
  assert.deepEqual(again.search({ query: 'stick' }).map((r) => r.taskId), ['task-b'])
})

test('history gc: never-retrieved old records and the active cap are archived (dry run first); open + retrieved ones are kept', () => {
  let now = Date.UTC(2026, 10, 3)
  const { history } = storeWith([], { now: () => now, config: { archiveUnseenDays: 30, maxActive: 2 } })
  const put = (id, issues = []) => {
    for (const e of TASK_EVENTS(id)) history.observe(e)
    history.record({ task: { taskId: id, goal: id, state: 'done' }, assessment: issues.length ? { issues, none: null, review: [] } : { issues: [], none: 'ok', review: [] } })
  }
  put('old')
  put('kept', [{ where: 'n1', kind: 'cost', problem: 'p', evidence: 'e' }])
  history.get('kept')
  now += 40 * 86_400_000
  put('new1')
  put('new2')
  const plan = history.gc()
  assert.deepEqual(plan.map((p) => p.taskId).sort(), ['new1', 'old'])
  assert.ok(!history.read('old').archived, 'dry run does not move anything')
  history.gc({ apply: true })
  assert.ok(history.read('old').archived && history.read('new1').archived)
  assert.ok(!history.read('kept').archived && !history.read('new2').archived)
})

// ── 和执行器、Bridge 一起（H2、H7）──

const OUTLINE = { seq: '演示任务', do: [{ steps: '切到 1 号栏', do: [['key/hotbar', { slot: 1 }], ['key/hotbar', { slot: 2 }]] }] }

function setup({ reflect } = {}) {
  const rt = makeRuntime()
  const history = new TaskHistory({ dir: null })
  rt.executor.on('event', (record) => history.observe(record))
  const delivered = []
  const bridge = new Bridge({
    executor: rt.executor, library: rt.library, sandbox: rt.sandbox, registry: rt.registry, prompts, history,
    ...(reflect ? { reflect } : {}),
    taskUsage: () => ({ turns: 1, tokens: null }),
    deliver: (sessionId, message) => { delivered.push({ sessionId, ...message }); return true },
    notify: () => {}
  })
  const claim = (turn) => {
    const message = delivered.at(-1)
    return bridge.onPreStep({ sessionId: message.sessionId, turn, step: 1, messages: [{ source: message.source }] })
  }
  const tools = Object.fromEntries(historyTools({ history, bridge, maxOutputChars: 20000 }).map((tool) => [tool.name, tool]))
  return { ...rt, bridge, history, delivered, claim, tools }
}

async function runTask(ctx, turn) {
  const plan = ctx.bridge.startPlanning({ sessionId: 's1', instruction: '切栏' })
  ctx.claim(turn)
  return plan
}

test('bridge: the review shows the cost profile; done tasks must be assessed; task_get during planning makes a predecessor that the next review checks', async () => {
  const ctx = setup({ reflect: { onDone: 'always' } })
  const { bridge, executor, tools, history } = ctx
  assert.ok(REQUEST_TOOLS.plan.includes('task_search') && REQUEST_TOOLS.reflect.includes('task_assess') && REQUEST_TOOLS.curate.includes('task_search'), '整理回合也能看任务记录（2026-11-29）')
  assert.ok(REFLECT_ONLY_TOOLS.includes('task_assess'))

  const first = await runTask(ctx, 1)
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: first.requestId, tree: OUTLINE }).ok, true)
  await runUntil(executor, () => executor.task.state === 'done')
  const review = ctx.delivered.at(-1)
  assert.match(review.text, /## 成本画像[\s\S]*mod 调用 2 次（树发出的：动作 2 \/ 读取 0）/)
  assert.match(review.text, /LLM 回合：规划（发请求到交树）[\d.]+ s，执行中等 LLM（展开 \/ 修补）[\d.]+ s/)
  assert.match(review.text, /以往任务里待验证的问题[\s\S]*（没有：/)
  assert.match(review.text, /和参考过的同类任务比\n\n（没有：/)
  ctx.claim(2)
  assert.match(bridge.reflectDone({ sessionId: 's1', requestId: 'c1', summary: '没存' }).error, /先用 task_assess/)
  const rejected = bridge.assess({ sessionId: 's1', requestId: 'c1', issues: [{ where: 'n7', kind: 'cost', problem: 'p', evidence: 'e' }] })
  assert.ok(rejected.errors.some((e) => /不在这次的树里/.test(e)))
  assert.ok(bridge.assess({ sessionId: 's1', requestId: 'c1', issues: [{ where: 'n1.1', kind: 'cost', problem: 'p', evidence: 'e', status: 'later' }] }).errors.some((e) => /status 要是 open \/ blocked/.test(e)))
  assert.equal(bridge.assess({ sessionId: 's1', requestId: 'c1', issues: [
    { where: 'n1.1', kind: 'cost', problem: '切了两次栏', evidence: '动作 2 次' },
    { where: 'n1', kind: 'cost', problem: '没有一次切两栏的命令', evidence: '动作 2 次', status: 'blocked' }
  ] }).ok, true)
  assert.equal(bridge.reflectDone({ sessionId: 's1', requestId: 'c1', summary: '记了一条' }).ok, true)
  const firstId = executor.task.taskId
  const rec = history.read(firstId)
  assert.deepEqual([rec.metrics.modCalls, rec.metrics.turns, rec.assessment.issues[0].status, rec.assessment.issues[1].status], [2, 1, 'open', 'blocked'])
  assert.ok(Number.isFinite(rec.metrics.planMs) && Number.isFinite(rec.metrics.reflectMs), JSON.stringify(rec.metrics))
  assert.deepEqual(history.openIssues([firstId])[0].issues.map((i) => i.index), [0], 'blocked 不进核对队列')

  // 第二个任务：规划时查历史并 task_get → 前驱
  const second = await runTask(ctx, 3)
  const search = await tools.task_search.execute({ query: '切栏' })
  assert.deepEqual(search.tasks.map((r) => r.taskId), [firstId])
  const viewed = await tools.task_get.execute({ taskId: firstId }, { agent: { id: 's1' } })
  assert.equal(viewed.viewedBy, second.taskId)
  assert.equal((await tools.task_get.execute({ taskId: 'nope' }, { agent: { id: 's1' } })).ok, false)
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: second.requestId, tree: OUTLINE }).ok, true)
  await runUntil(executor, () => executor.task.state === 'done' && executor.task.taskId === second.taskId)
  const review2 = ctx.delivered.at(-1)
  assert.match(review2.text, new RegExp(`${firstId}（切栏）\\n  \\[0\\] n1\\.1（cost）：切了两次栏`))
  assert.match(review2.text, new RegExp(`这次：mod 调用 2 次[^\\n]*复盘 （进行中）[^\\n]*\\n${firstId}：mod 调用 2 次，执行 [\\d.]+ s，回合 1；规划 [\\d.]+ s，执行中等 LLM [\\d.]+ s，复盘 [\\d.]+ s[^\\n]*（done；切栏）`))
  ctx.claim(4)
  assert.equal(bridge.assess({ sessionId: 's1', requestId: 'c2', none: '只切了需要的栏', review: [{ record: firstId, issue: 0, status: 'wrong', evidence: '两次切栏是题目要求的' }] }).ok, true)
  assert.equal(bridge.reflectDone({ sessionId: 's1', requestId: 'c2', summary: '核对了上一条' }).ok, true)
  assert.equal(history.read(firstId).assessment.issues[0].status, 'wrong')
  assert.deepEqual(history.read(second.taskId).predecessors, [firstId])
})

test('reflect.onDone = changed（2026-11-21）：参考过同类任务、同样的调用次数、没有新情况的 done 任务不复盘，只写历史；调用次数不同照常复盘', async () => {
  const ctx = setup()
  const { bridge, executor, tools, history } = ctx
  const first = await runTask(ctx, 1)
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: first.requestId, tree: OUTLINE }).ok, true)
  await runUntil(executor, () => executor.task.state === 'done')
  assert.match(ctx.delivered.at(-1).text, /# 复盘请求 c1/, '没参考过同类任务：复盘')
  ctx.claim(2)
  assert.equal(bridge.assess({ sessionId: 's1', requestId: 'c1', none: '没问题' }).ok, true)
  assert.equal(bridge.reflectDone({ sessionId: 's1', requestId: 'c1', summary: '没存' }).ok, true)
  const firstId = executor.task.taskId

  const second = await runTask(ctx, 3)
  await tools.task_get.execute({ taskId: firstId }, { agent: { id: 's1' } })
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: second.requestId, tree: OUTLINE }).ok, true)
  await runUntil(executor, () => executor.task.state === 'done' && executor.task.taskId === second.taskId)
  assert.doesNotMatch(ctx.delivered.at(-1).text, /# 复盘请求/, '同类、同样 2 次调用、没有新情况：不复盘')
  assert.ok(executor.task.events.some((e) => e.event === 'reflect/skipped'))
  const rec = history.read(second.taskId)
  assert.deepEqual([rec.outcome, rec.assessment, rec.predecessors], ['done', null, [firstId]], '照样写任务历史')
  assert.deepEqual(bridge.doneChanges(executor.task), [])

  const third = await runTask(ctx, 4)
  await tools.task_get.execute({ taskId: firstId }, { agent: { id: 's1' } })
  const three = { seq: '演示任务', do: [{ steps: '切三次栏', do: [['key/hotbar', { slot: 1 }], ['key/hotbar', { slot: 2 }], ['key/hotbar', { slot: 3 }]] }] }
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: third.requestId, tree: three }).ok, true)
  await runUntil(executor, () => executor.task.state === 'done' && executor.task.taskId === third.taskId)
  assert.match(ctx.delivered.at(-1).text, /# 复盘请求 c2/, '调用次数和参考任务不同：复盘')
  assert.deepEqual(bridge.doneChanges(executor.task), ['mod 调用次数和参考任务不同'])
})

test('reflect.onDone = changed（2026-11-22）：第一次执行的胶囊版本也算新情况；这次的数字已并进统计时扣掉再看', () => {
  const stats = new CapsuleStats()
  const bridge = Object.assign(Object.create(Bridge.prototype), { stats, history: null, historyViews: new Map() })
  const exit = (taskId, ref) => ({ taskId, event: 'node', phase: 'exit', id: 'n1', type: 'SubTree', ref, status: 'SUCCESS' })
  const task = { taskId: 't2', versions: [{}], events: [exit('t2', 'trees/x@aaaaaaaa'), exit('t2', 'trees/y@bbbbbbbb'), exit('t2', 'task/d@cccccccc')] }
  stats.observe(exit('t1', 'trees/x@aaaaaaaa'))
  stats.observe({ taskId: 't1', event: 'task/done', at: 'a' })
  for (const e of task.events) stats.observe(e)
  assert.deepEqual(bridge.firstRuns(task), ['trees/y@bbbbbbbb'], '任务还没并进统计')
  stats.observe({ taskId: 't2', event: 'task/done', at: 'b' })
  assert.deepEqual(bridge.firstRuns(task), ['trees/y@bbbbbbbb'], '已并进统计：扣掉这次的再看')
  assert.ok(bridge.doneChanges(task).includes('第一次执行这些胶囊版本：trees/y@bbbbbbbb'))
  stats.data.refs['trees/z@dddddddd'] = { calls: 0, origin: { calls: 1 } }
  assert.deepEqual(bridge.firstRuns({ taskId: 't3', events: [exit('t3', 'trees/z@dddddddd')] }), [], '保存前作为原节点跑过的不算第一次')
  assert.deepEqual(Object.assign(Object.create(Bridge.prototype), { stats: null }).firstRuns(task), [])
})

test('只列这次能核对的以往问题（2026-11-21）：挂在没执行到的胶囊上的、已被两次复盘核为 open 的不列，并写明没列几条', () => {
  const history = new TaskHistory({ dir: null })
  const issue = (index, where, reviews = []) => ({ index, where, kind: 'cost', problem: `p${index}`, evidence: 'e', status: 'open', reviews })
  const opened = (n) => Array.from({ length: n }, (_, i) => ({ by: `t${i}`, status: 'open', evidence: '没走到' }))
  history.writeRecord({ taskId: 'task-a', goal: 'g', assessment: { issues: [
    issue(0, 'n1.2'), issue(1, 'trees/x.ran@aaaaaaaa'), issue(2, 'trees/x.idle'), issue(3, 'n1.3', opened(1)), issue(4, 'n1.4', opened(2))
  ] } })
  history.observe({ taskId: 'task-b', event: 'node', phase: 'exit', id: 'n1', type: 'SubTree', ref: 'trees/x.ran@bbbbbbbb', status: 'SUCCESS' })
  history.observe({ taskId: 'task-b', event: 'node', phase: 'exit', id: 'n2', type: 'Compute', ref: 'task/draft@cccccccc', status: 'SUCCESS' })
  assert.deepEqual([...history.ranCapsules('task-b')], ['trees/x.ran'])
  const [rec] = history.openIssues(['task-a'], { taskId: 'task-b' })
  assert.deepEqual([rec.issues.map((i) => i.index), rec.omitted], [[0, 1, 3], 2])
  assert.equal(history.openIssues(['task-a'])[0].issues.length, 5, '不给 taskId：全列（task_get 等）')
  const checked = history.checkAssessment({ none: 'n', review: [{ record: 'task-a', issue: 4, status: 'open', evidence: 'e' }] }, { taskId: 'task-b', spec: null, predecessors: ['task-a'] })
  assert.ok(checked.errors.some((e) => /对不上待验证的问题/.test(e)), '没列的不能核对')
  const text = renderOpenIssues([rec])
  assert.match(text, /\[3\]（以往复盘已核为 open 1 次） n1\.3/, '核为 open 过的标出次数')
  assert.match(text, /\[0\] n1\.2/, '没核过的不标')
})

test('profile：旧事件没有 calls.observe 时，Steps / Action 的读取按执行器观察读取算；条件 / Compute 的读取照旧算树的（2026-11-13）', () => {
  const p = buildProfile([
    ev(0, 'task/start', { goal: 'g' }),
    ev(0, 'node', { phase: 'enter', id: 'n1', type: 'Action' }),
    ev(10, 'node', { phase: 'exit', id: 'n1', type: 'Action', status: 'SUCCESS', calls: { actions: 1, reads: 6, settle: 2 } }),
    ev(10, 'node', { phase: 'enter', id: 'n2', type: 'Compute' }),
    ev(20, 'node', { phase: 'exit', id: 'n2', type: 'Compute', status: 'SUCCESS', calls: { actions: 0, reads: 2 } }),
    ev(20, 'task/done', {})
  ])
  assert.deepEqual([p.modCalls, p.actions, p.reads, p.observeReads, p.settleReads], [3, 1, 2, 6, 2])
  assert.deepEqual(splitCalls({ type: 'Action', calls: { actions: 1, reads: 1, observe: 2 } }), { actions: 1, reads: 1, observe: 2, settle: 0 }, '新事件原样拆')
})

test('问题跟着胶囊走（2026-11-30）：子树里的节点挂到那棵子树上；复盘列出执行过的胶囊上的问题、前 10 条，其余 bt_inspect what=issues 翻页，都能核对', () => {
  let clock = Date.UTC(2026, 10, 30, 0, 0, 0)
  const dir = tempDir('stevex-history-carry-')
  const history = new TaskHistory({ dir: path.join(dir, 'history'), capsulesDir: path.join(dir, 'capsules'), now: () => clock })
  const spec = { id: 'n1', type: 'Sequence', children: [{ id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345' }, { id: 'n1.7', type: 'Compute', ref: 'code/x.y@def' }] }
  const issue = (where, problem, extra = {}) => ({ where, kind: 'time', problem, evidence: 'e', ...extra })
  const record = (taskId, issues) => {
    clock += 60_000
    return history.record({ task: { taskId, goal: `g-${taskId}`, state: 'done', spec }, assessment: { issues, none: null, review: [] } })
  }

  // 挂到哪：子树里的节点 → 那棵子树（node 是子树里的 id）；use 节点本身、任务树自己的节点 → 不挂
  record('task-a', [issue('n1.6/c.2.1.3', '落地后还要走进格', { idea: '跳着进格' }), issue('n1.6', '钉了旧版'), issue('n1.7', '任务树节点'), issue('n9/x', '不在树里')])
  const notes = history.notesFor('trees/walk.flow')
  assert.deepEqual(notes.map((n) => [n.id, n.hash, n.node]), [['task-a#0', 'abc12345', 'c.2.1.3']])
  assert.equal(history.addNote(history.read('task-a'), history.read('task-a').assessment.issues[0]), false, '同一条不重复挂')

  // 再记 11 条挂在同一棵子树上的问题（共 12 条），其中一条已被两次复盘核为 open
  for (let i = 1; i <= 11; i++) record(`task-${String(i).padStart(2, '0')}`, [issue(`n1.6/c.${i}`, `问题 ${i}`)])
  history.applyReview('t-x', [{ record: 'task-05', issue: 0, status: 'open', evidence: '没走到' }])
  history.applyReview('t-y', [{ record: 'task-05', issue: 0, status: 'open', evidence: '没走到' }])

  // 这次执行了那棵子树、没参考任何任务
  history.observe({ taskId: 'task-z', event: 'node', phase: 'exit', id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345', status: 'SUCCESS' })
  const { records, extra } = history.reviewQueue('task-z', [])
  assert.equal(records.length, 0)
  assert.equal(extra.length, 11, '12 条里核为 open 两次的那条不列')
  assert.deepEqual(extra.slice(0, 3).map((x) => x.taskId), ['task-a', 'task-11', 'task-10'], '有设想的在前，其余从新到旧（候选与问题核对改进 §3.3）')
  assert.equal(extra.at(-1).taskId, 'task-01')
  assert.deepEqual([extra[0].capsule, extra[0].node], ['trees/walk.flow@abc12345', 'c.2.1.3'])

  // 参考过的任务里已列的不重复
  const both = history.reviewQueue('task-z', ['task-a'])
  assert.equal(both.records[0].taskId, 'task-a')
  assert.ok(!both.extra.some((x) => x.taskId === 'task-a'))

  // 复盘请求：列前 10 条，写明怎么翻其余的
  const bridge = Object.assign(Object.create(Bridge.prototype), { history })
  const req = { taskId: 'task-z', predecessors: [] }
  const text = bridge.renderReviewQueue(req)
  // 2026-11-30 起按节点归组：这里每条问题各在一个节点，11 组 / 11 条
  assert.match(text, /挂在这次执行过的胶囊上的.*共 11 组 \/ 11 条.*列了 10 组，其余 1 组用 `bt_inspect\(\{ what: "issues", offset: 10 \}\)`/)
  assert.match(text, /组 trees\/walk\.flow#c\.11（1 条）：\n {2}task-11 \[0\] n1\.6\/c\.11（挂在 trees\/walk\.flow@abc12345）（time）/)
  assert.match(text, /跳着进格/, '有设想的排在第一页')
  assert.doesNotMatch(text, /组 trees\/walk\.flow#c\.1（/, '最旧的那组不在第一页')

  // 翻页
  const p0 = bridge.issuesPage(req, {})
  assert.deepEqual([p0.value.totalGroups, p0.value.total, p0.value.groups.length, p0.value.next], [11, 11, 10, 10])
  const p1 = bridge.issuesPage(req, { offset: 10 })
  assert.deepEqual(p1.value.groups.map((g) => [g.group, g.node, g.issues.map((x) => [x.record, x.issue, x.idea])]), [['trees/walk.flow#c.1', 'c.1', [['task-01', 0, undefined]]]])
  assert.equal(p1.value.next, undefined)

  // 没列在第一页的也能核对；没执行过那棵子树的任务不能
  history.observe({ taskId: 'task-z', event: 'node', phase: 'enter', id: 'n1.6/c.2.1.3', type: 'Action' })
  const ok = history.checkAssessment({ none: 'x', review: [{ record: 'task-a', issue: 0, status: 'open', evidence: '这次又落地后走进格' }] }, { taskId: 'task-z', spec, predecessors: [] })
  assert.equal(ok.ok, true, JSON.stringify(ok.errors))
  assert.match(history.checkAssessment({ none: 'x', review: [{ record: 'task-05', issue: 0, status: 'open', evidence: 'x' }] }, { taskId: 'task-z', spec, predecessors: [] }).errors[0], /对不上待验证的问题/, '核为 open 两次的不能再核')
  assert.equal(renderOpenIssues([], null).startsWith('（没有'), true)
})

test('task_assess 的 node（2026-11-30）：where 是子树引用时写子树里的节点，存进记录与 notes；不认识的字段报错，不悄悄丢', () => {
  const { history } = storeWith(TASK_EVENTS('task-n'))
  const spec = { id: 'n1', use: 'trees/craft.once@abc' }
  const base = { kind: 'time', problem: 'p', evidence: 'e' }
  const check = (issue) => history.checkAssessment({ issues: [{ ...base, ...issue }] }, { taskId: 'task-n', spec })
  assert.match(check({ where: 'trees/craft.once', node: 'zz' }).errors[0], /node "zz" 不在这次执行过的子树节点里/)
  assert.match(check({ where: 'n1/c', node: 'c' }).errors[0], /node 只和子树引用一起写/)
  assert.match(check({ where: 'trees/craft.once', note: 'x' }).errors[0], /不认识的字段 note/)
  const ok = check({ where: 'trees/craft.once@abc', node: '/c' })
  assert.equal(ok.ok, true, JSON.stringify(ok.errors))
  assert.equal(ok.assessment.issues[0].node, 'c')
  const rec = history.record({ task: { taskId: 'task-n', goal: 'g', state: 'done', spec }, assessment: ok.assessment })
  assert.equal(rec.assessment.issues[0].node, 'c')
  assert.deepEqual(history.notesFor('trees/craft.once').map((n) => [n.id, n.hash, n.node]), [['task-n#0', 'abc', 'c']])
  assert.match(renderOpenIssues(history.openIssues(['task-n'])), /\[0\] trees\/craft\.once@abc（子树里的 c）（time）/)
})

test('P3（候选与问题核对改进设计方案 §3）：deferred 等候选、不计 open 次数、候选有结论后重新列出；有设想的问题再次核 open / wrong / blocked 要出处；没设想的照旧两次退出、有设想的不退出且排在前面', () => {
  let clock = Date.UTC(2026, 10, 30, 0, 0, 0)
  const dir = tempDir('stevex-history-p3-')
  const history = new TaskHistory({ dir: path.join(dir, 'history'), capsulesDir: path.join(dir, 'capsules'), now: () => clock })
  const spec = { id: 'n1', type: 'Sequence', children: [{ id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345' }] }
  const rec = (taskId, issues) => { clock += 60_000; history.record({ task: { taskId, goal: `g-${taskId}`, state: 'done', spec }, assessment: { issues, none: null, review: [] } }) }
  rec('task-a', [
    { where: 'n1.6/c.1', kind: 'time', problem: '有设想', evidence: 'e', idea: '跳着进格' },
    { where: 'n1.6/c.2', kind: 'time', problem: '没设想', evidence: 'e' }
  ])
  const ran = (taskId) => history.observe({ taskId, event: 'node', phase: 'exit', id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345', status: 'SUCCESS' })
  const facts = (name) => name === 'movement.jump-height-per-tick-flat'
  const assess = (taskId, review, extra = {}) => history.checkAssessment({ none: 'x', review }, { taskId, spec: null, predecessors: [], factExists: facts, ...extra })
  const status = (i) => history.read('task-a').assessment.issues[i].status

  // 第一次核为 open：不要出处
  ran('task-b')
  const b = assess('task-b', [{ record: 'task-a', issue: 0, status: 'open', evidence: '还在' }, { record: 'task-a', issue: 1, status: 'open', evidence: '还在' }])
  assert.equal(b.ok, true, JSON.stringify(b.errors))
  clock += 60_000
  history.record({ task: { taskId: 'task-b', goal: 'g', state: 'done', spec }, assessment: b.assessment })

  // 第二次：有设想的没出处 → 拒绝；有出处 → 通过；没设想的不查
  ran('task-c')
  const noCite = assess('task-c', [{ record: 'task-a', issue: 0, status: 'open', evidence: '相位精度要 ±0.2 格，本轮没有实测依据' }])
  assert.match(noCite.errors[0], /有设想、以往已被复盘核为 open 过，核为 open 要在 evidence 里写出处/)
  assert.match(assess('task-c', [{ record: 'task-a', issue: 0, status: 'wrong', evidence: '不行' }]).errors[0], /核为 wrong 要在 evidence 里写出处/)
  for (const evidence of ['本任务 tick 1194–1198 落地后才进格', '按 movement.jump-height-per-tick-flat 第 3 tick 脚高超过 1', '见 LivingEntity.java 2253 行']) {
    assert.equal(assess('task-c', [{ record: 'task-a', issue: 0, status: 'open', evidence }]).ok, true, evidence)
  }
  assert.ok(!assess('task-c', [{ record: 'task-a', issue: 0, status: 'open', evidence: '按 movement.not-a-fact 算' }]).ok, '事实名要在库里')
  const c = assess('task-c', [{ record: 'task-a', issue: 0, status: 'open', evidence: '本任务 tick 1200 仍落地走进格' }, { record: 'task-a', issue: 1, status: 'open', evidence: '还在' }])
  assert.equal(c.ok, true)
  clock += 60_000
  history.record({ task: { taskId: 'task-c', goal: 'g', state: 'done', spec }, assessment: c.assessment })

  // 两次 open 之后：没设想的不列，有设想的照列
  ran('task-d')
  let q = history.reviewQueue('task-d', [])
  assert.deepEqual(q.extra.map((x) => [x.taskId, x.issue.index]), [['task-a', 0]])

  // deferred：等的名字要有候选；不计 open 次数；还在等时不列，等的候选有结论后重新列出
  assert.match(assess('task-d', [{ record: 'task-a', issue: 0, status: 'deferred', waitingFor: 'trees/walk.flow', evidence: '等合并读的候选' }], { candidateKeys: new Set() }).errors[0], /现在没有候选/)
  assert.match(assess('task-d', [{ record: 'task-a', issue: 0, status: 'open', waitingFor: 'trees/walk.flow', evidence: '本任务 tick 1 2' }]).errors.join(), /waitingFor 只和 status: "deferred" 一起写/)
  const d = assess('task-d', [{ record: 'task-a', issue: 0, status: 'deferred', waitingFor: 'trees/walk.flow@candidate', evidence: '和候选改的是同一处' }], { candidateKeys: new Set(['trees/walk.flow']) })
  assert.equal(d.ok, true, JSON.stringify(d.errors))
  assert.equal(d.assessment.review[0].waitingFor, 'trees/walk.flow')
  d.assessment.review[0].waitingFor = 'trees/walk.flow@cand0001' // 复盘结束时 Bridge 定成那一刻的候选引用
  clock += 60_000
  history.record({ task: { taskId: 'task-d', goal: 'g', state: 'done', spec }, assessment: d.assessment })
  const issue0 = history.read('task-a').assessment.issues[0]
  assert.deepEqual([issue0.status, issue0.waitingFor, Boolean(issue0.deferredAt)], ['deferred', 'trees/walk.flow@cand0001', true])
  assert.equal(history.notesFor('trees/walk.flow').find((n) => n.id === 'task-a#0').status, 'deferred', 'capsule_get 照样看得到')
  ran('task-e')
  assert.deepEqual(history.reviewQueue('task-e', [], { stillWaiting: () => true }).extra, [], '还在等：不列')
  assert.deepEqual(history.reviewQueue('task-e', []).extra, [], '不给 stillWaiting：当它还在等')
  q = history.reviewQueue('task-e', [], { stillWaiting: () => false })
  assert.deepEqual(q.extra.map((x) => [x.taskId, x.issue.index, x.issue.status]), [['task-a', 0, 'deferred']], '候选有结论：重新列出')
  const bridge = Object.assign(Object.create(Bridge.prototype), { history, stillWaiting: () => false })
  assert.match(bridge.renderReviewQueue({ taskId: 'task-e', predecessors: [] }), /\[0\]（等的候选 trees\/walk\.flow@cand0001 已有结论，重新列出）（以往复盘已核为 open 2 次）/)
  assert.equal(bridge.issuesPage({ taskId: 'task-e', predecessors: [] }, {}).value.groups[0].issues[0].waitedFor, 'trees/walk.flow@cand0001')
  // 重新列出后能照常核对；核成别的状态时清掉 waitingFor
  const e = assess('task-e', [{ record: 'task-a', issue: 0, status: 'resolved', evidence: '候选转正后不再落地走进格' }], { stillWaiting: () => false })
  assert.equal(e.ok, true, JSON.stringify(e.errors))
  clock += 60_000
  history.record({ task: { taskId: 'task-e', goal: 'g', state: 'done', spec }, assessment: e.assessment })
  assert.equal(status(0), 'resolved')
  assert.equal(history.read('task-a').assessment.issues[0].waitingFor, undefined)

  // 排序：有设想的在前
  rec('task-f', [{ where: 'n1.6/c.3', kind: 'cost', problem: '新的没设想', evidence: 'e' }, { where: 'n1.6/c.4', kind: 'time', problem: '新的有设想', evidence: 'e', idea: '合并读' }])
  ran('task-g')
  assert.deepEqual(history.reviewQueue('task-g', []).extra.map((x) => [x.taskId, x.issue.index]), [['task-f', 1], ['task-f', 0]])
})

test('有设想的问题已核为 open 两次：不能再只核 open（除非这次存了它所在胶囊的候选）；blocked 要点名命令；deferred / wrong 照旧（2026-11-30）', () => {
  let clock = Date.UTC(2026, 10, 30, 0, 0, 0)
  const dir = tempDir('stevex-history-openlimit-')
  const history = new TaskHistory({ dir: path.join(dir, 'history'), capsulesDir: path.join(dir, 'capsules'), now: () => clock })
  const spec = { id: 'n1', type: 'Sequence', children: [{ id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345' }] }
  clock += 60_000
  history.record({ task: { taskId: 'task-a', goal: 'g', state: 'done', spec }, assessment: { issues: [{ where: 'n1.6/c.1', kind: 'time', problem: '落地后走进格', evidence: 'e', idea: '合并读' }], none: null, review: [] } })
  history.applyReview('t1', [{ record: 'task-a', issue: 0, status: 'open', evidence: '本任务 tick 100–110' }])
  history.applyReview('t2', [{ record: 'task-a', issue: 0, status: 'open', evidence: '本任务 tick 200–210' }])
  history.observe({ taskId: 'task-z', event: 'node', phase: 'exit', id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345', status: 'SUCCESS' })
  const assess = (item, extra = {}) => history.checkAssessment({ none: 'x', review: [{ record: 'task-a', issue: 0, ...item }] }, { taskId: 'task-z', spec: null, predecessors: [], ...extra })
  assert.equal(history.issueCapsule('task-a', history.read('task-a').assessment.issues[0]), 'trees/walk.flow')

  // 只写"问题还在"的实测：拒绝，并列出四条路
  const plain = assess({ status: 'open', evidence: '本任务 task-z tick 300–310 仍落地后走进格' })
  assert.match(plain.errors[0], /已被复盘核为 open 2 次，不能再只核 open.*trees\/walk\.flow 的候选.*deferred.*blocked.*wrong/)
  // 这次存了 trees/walk.flow 的候选：可以核 open（写做进了哪个候选），不另要出处
  assert.equal(assess({ status: 'open', evidence: '做进了候选 trees/walk.flow@cand' }, { savedCandidates: new Set(['trees/walk.flow']) }).ok, true)
  assert.match(assess({ status: 'open', evidence: '做进了候选' }, { savedCandidates: new Set(['trees/other']) }).errors[0], /不能再只核 open/, '存的是别的胶囊的候选不算')
  // blocked 要点名现有命令 / 工具做不到什么
  assert.match(assess({ status: 'blocked', evidence: '太复杂了' }).errors[0], /核为 blocked，要写明缺的是什么能力/)
  assert.match(assess({ status: 'blocked', evidence: '要用 trees/walk.flow 改' }).errors[0], /核为 blocked/, '胶囊名不算命令')
  assert.equal(assess({ status: 'blocked', evidence: '黑板键删不掉，blackboard/has 分不出是不是这一轮写的' }).ok, true)
  // deferred、wrong（带出处）照旧
  assert.equal(assess({ status: 'deferred', waitingFor: 'trees/walk.flow', evidence: '等阈值候选' }, { candidateKeys: new Set(['trees/walk.flow']) }).ok, true)
  assert.match(assess({ status: 'wrong', evidence: '不行' }).errors[0], /核为 wrong 要在 evidence 里写出处/)
  assert.equal(assess({ status: 'wrong', evidence: '按 LivingEntity.java 2253 行，空中那几 tick 脚高超过点 +1' }).ok, true)
})

test('deferred 与"做进了候选"要对着候选改动的节点：不是同一处就拒绝（候选位被占不是理由）；问题没有节点信息时不查（2026-11-30）', () => {
  let clock = Date.UTC(2026, 10, 30, 0, 0, 0)
  const dir = tempDir('stevex-history-overlap-')
  const history = new TaskHistory({ dir: path.join(dir, 'history'), capsulesDir: path.join(dir, 'capsules'), now: () => clock })
  const spec = { id: 'n1', type: 'Sequence', children: [{ id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345' }] }
  clock += 60_000
  history.record({ task: { taskId: 'task-a', goal: 'g', state: 'done', spec }, assessment: { issues: [
    { where: 'n1.6/c.2.1.5.1', kind: 'time', problem: '两次读', evidence: 'e', idea: '合并读' },
    { where: 'n1.6/c.2.1.3.1.1.1', kind: 'time', problem: '阈值偏高', evidence: 'e', idea: '再降' },
    { where: 'trees/walk.flow', kind: 'time', problem: '没有节点信息', evidence: 'e', idea: 'x' }
  ], none: null, review: [] } })
  for (const by of ['t1', 't2']) history.applyReview(by, [0, 1, 2].map((issue) => ({ record: 'task-a', issue, status: 'open', evidence: '本任务 tick 100–110' })))
  history.observe({ taskId: 'task-z', event: 'node', phase: 'exit', id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345', status: 'SUCCESS' })
  const ctx = { taskId: 'task-z', spec: null, predecessors: [], candidateKeys: new Set(['trees/walk.flow']), candidateNodes: new Map([['trees/walk.flow', ['c.2.1.3.1.1.1']]]) }
  const assess = (issue, item, extra = {}) => history.checkAssessment({ none: 'x', review: [{ record: 'task-a', issue, ...item }] }, { ...ctx, ...extra })
  assert.equal(history.issueNode('task-a', history.read('task-a').assessment.issues[0]), 'c.2.1.5.1')

  // deferred：改的不是同一处 → 拒绝；同一处 → 通过；问题没有节点信息 → 不查
  const wait = { status: 'deferred', waitingFor: 'trees/walk.flow', evidence: '候选位被占用' }
  assert.match(assess(0, wait).errors[0], /在 trees\/walk\.flow 的 c\.2\.1\.5\.1，它等的候选改的是 c\.2\.1\.3\.1\.1\.1，不是同一处.*候选位被占用"不是 deferred 的理由/)
  assert.equal(assess(1, wait).ok, true)
  assert.equal(assess(0, wait, { candidateNodes: new Map([['trees/walk.flow', ['c.2.1']]]) }).ok, true, '候选改的是它的祖先：算同一处')
  assert.equal(assess(2, wait).ok, true, '问题没有节点信息：查不了，放行')

  // "做进了候选"：存下的候选要改到问题所在的节点
  const made = { status: 'open', evidence: '做进了候选' }
  const saved = { savedCandidates: new Set(['trees/walk.flow']) }
  assert.match(assess(0, made, saved).errors[0], /这次存下的候选改的是 c\.2\.1\.3\.1\.1\.1，没改到它，不算设想做进了候选/)
  assert.equal(assess(0, made, { ...saved, candidateNodes: new Map([['trees/walk.flow', ['c.2.1.3.1.1.1', 'c.2.1.5.1']]]) }).ok, true, '候选带了两处改动（changes），改到了它')
  assert.equal(assess(1, made, saved).ok, true)
})

test('按节点归组：同一处的问题一组列出、按组翻页，{ group } 一次核对整组；blocked 记下命令表指纹，命令表变了重新列出（2026-11-30）', () => {
  let clock = Date.UTC(2026, 10, 30, 0, 0, 0)
  const dir = tempDir('stevex-history-groups-')
  const history = new TaskHistory({ dir: path.join(dir, 'history'), capsulesDir: path.join(dir, 'capsules'), now: () => clock })
  const spec = { id: 'n1', type: 'Sequence', children: [{ id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345' }] }
  const rec = (taskId, issues) => { clock += 60_000; history.record({ task: { taskId, goal: `g-${taskId}`, state: 'done', spec }, assessment: { issues, none: null, review: [] } }) }
  // 三次复盘在同一个节点上记下同一件事（老的设想最早）；另有一条在别的节点
  rec('task-a', [{ where: 'n1.6/c.2.1.4.2.3', kind: 'time', problem: '落地后走进格', evidence: 'e', idea: '跳着进格' }])
  rec('task-b', [{ where: 'n1.6/c.2.1.4.2.3', kind: 'time', problem: '收尾慢', evidence: 'e', idea: 'lead 降到 2.5' }])
  rec('task-c', [{ where: 'n1.6/c.2.1.4.2.3', kind: 'time', problem: '地面收尾 8.7%', evidence: 'e' }, { where: 'n1.6/c.2.1.5.1', kind: 'cost', problem: '两次读', evidence: 'e', idea: '合并读' }])
  history.observe({ taskId: 'task-z', event: 'node', phase: 'exit', id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345', status: 'SUCCESS' })
  const { extra } = history.reviewQueue('task-z', [])
  const groups = groupByNode(extra)
  assert.deepEqual(groups.map((g) => [g.group, g.items.map((x) => x.taskId)]), [
    ['trees/walk.flow#c.2.1.5.1', ['task-c']],
    ['trees/walk.flow#c.2.1.4.2.3', ['task-b', 'task-a', 'task-c']]
  ], '组：有设想的组在前、组里新的在前；组内条目：有设想的在前')
  assert.equal(groups.find((g) => g.group === 'trees/walk.flow#c.2.1.4.2.3').items.length, 3, '同一处的三条在一组，老设想不被新的挤到后页')

  const bridge = Object.assign(Object.create(Bridge.prototype), { history })
  const text = bridge.renderReviewQueue({ taskId: 'task-z', predecessors: [] })
  assert.match(text, /共 2 组 \/ 4 条/)
  assert.match(text, /组 trees\/walk\.flow#c\.2\.1\.4\.2\.3（3 条）：\n {2}task-\w \[0\]/)
  assert.match(text, /跳着进格/)
  const page = bridge.issuesPage({ taskId: 'task-z', predecessors: [] }, {}).value
  assert.deepEqual([page.totalGroups, page.total, page.groups.length], [2, 4, 2])

  // { group } 一次核对整组：展开成三条，各自照常校验
  const assess = (review, extra = {}) => history.checkAssessment({ none: 'x', review }, { taskId: 'task-z', spec: null, predecessors: [], ...extra })
  const ok = assess([{ group: 'trees/walk.flow#c.2.1.4.2.3', status: 'open', evidence: '还在' }])
  assert.equal(ok.ok, true, JSON.stringify(ok.errors))
  assert.deepEqual(ok.assessment.review.map((r) => [r.record, r.issue, r.status]), [['task-b', 0, 'open'], ['task-a', 0, 'open'], ['task-c', 0, 'open']])
  assert.match(assess([{ group: 'trees/walk.flow#c.9', status: 'open', evidence: 'x' }]).errors[0], /不在这次的核对队列里/)
  assert.match(assess([{ group: 'trees/walk.flow#c.2.1.5.1', record: 'task-c', status: 'open', evidence: 'x' }]).errors[0], /写了 group 就不写 record/)
  assert.match(assess([{ group: 'trees/walk.flow#c.2.1.5.1', status: 'wrong', evidence: '不行' }]).errors[0], /组 trees\/walk\.flow#c\.2\.1\.5\.1 的 task-c#1.*核为 wrong 要在 evidence 里写出处/, '展开后照常查出处')

  // blocked：记下命令表指纹；命令表没变不列，变了重新列出（只对有设想的）
  const blocked = assess([{ group: 'trees/walk.flow#c.2.1.5.1', status: 'blocked', evidence: 'blackboard/has 分不出新旧' }], { registryHash: 'reg-1' })
  assert.equal(blocked.ok, true, JSON.stringify(blocked.errors))
  assert.equal(blocked.assessment.review[0].registryHash, 'reg-1')
  clock += 60_000
  history.record({ task: { taskId: 'task-z', goal: 'g', state: 'done', spec }, assessment: blocked.assessment })
  assert.deepEqual([history.read('task-c').assessment.issues[1].status, history.read('task-c').assessment.issues[1].blockedRegistry], ['blocked', 'reg-1'])
  history.observe({ taskId: 'task-y', event: 'node', phase: 'exit', id: 'n1.6', type: 'SubTree', ref: 'trees/walk.flow@abc12345', status: 'SUCCESS' })
  const inQueue = (hash) => history.reviewQueue('task-y', [], { registryHash: hash }).extra.some((x) => x.taskId === 'task-c' && x.issue.index === 1)
  assert.equal(inQueue('reg-1'), false, '命令表没变：不列')
  assert.equal(inQueue(null), false, '没有命令表指纹：不列')
  assert.equal(inQueue('reg-2'), true, '命令表变了：重新列出')
  const b2 = Object.assign(Object.create(Bridge.prototype), { history, _registryHash: 'reg-2', registry: { list: () => [] } })
  assert.match(b2.renderReviewQueue({ taskId: 'task-y', predecessors: [] }), /核为 blocked 之后命令表有变化/)
  // 重新列出后能照常核对
  assert.equal(history.checkAssessment({ none: 'x', review: [{ record: 'task-c', issue: 1, status: 'open', evidence: '本任务 tick 100–120：新加的命令能分出新旧' }] }, { taskId: 'task-y', spec: null, predecessors: [], registryHash: 'reg-2' }).ok, true)
})
