import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import { Bridge, REQUEST_TOOLS, REVIEW_OR_CURATE_TOOLS } from '../src/llm/bridge.js'
import { loadPrompts } from '../src/llm/prompts.js'
import { findLiterals, checkLiterals, collectEvidence } from '../src/capsules/literals.js'
import { diffSpecs } from '../src/bt/diff.js'
import fs from 'node:fs'
import path from 'node:path'
import { makeRuntime, runUntil, tempDir } from './helpers.js'
import { queryMotion, keysText, MOTION_MAX_TICKS } from '../src/bt/motion.js'

const prompts = loadPrompts(fileURLToPath(new URL('../prompts', import.meta.url)))

const OUTLINE = {
  seq: '演示任务',
  do: [
    { steps: '切到 1 号栏', do: [['key/hotbar', { slot: 1 }]] },
    { expand: '算出 42 并确认' }
  ]
}

const DOUBLE = {
  double: {
    description: '乘 2',
    signature: { inputs: { n: { type: 'int', required: true } }, outputs: { double: { type: 'int' } } },
    body: 'function main(p: { n: number }) { return { double: p.n * 2 } }'
  }
}

const EXPANSION = {
  seq: '算 42',
  do: [
    { compute: 'task/double', read: ['inventory'], params: { n: 21 }, writes: { 'calc.double': 'double' } },
    { cond: 'blackboard/compare', params: { key: 'calc.double', op: '==', value: 42 } }
  ]
}

/** 存成胶囊的版本：21 改成了参数，42 还是字面量（和初始黑板里 goal.value 的值相同；calc.double 是自己的代码算的，不算证据） */
const CAPSULE_BODY = {
  seq: '算两倍并确认',
  do: [
    { compute: 'task/double', read: ['inventory'], params: { n: '$n' }, writes: { 'calc.double': 'double' } },
    { cond: 'blackboard/compare', params: { key: 'calc.double', op: '==', value: 42 } }
  ]
}
const CAPSULE_SIGNATURE = { inputs: { n: { type: 'int', required: true } } }

function setup({ reflect = {}, openReviewSession = null, notifyIdle = null, runtimeDir = null } = {}) {
  const rt = makeRuntime()
  const delivered = []
  const notified = []
  const bridge = new Bridge({
    executor: rt.executor, library: rt.library, sandbox: rt.sandbox, registry: rt.registry, prompts, reflect, openReviewSession, notifyIdle, runtimeDir,
    deliver: (sessionId, message) => { delivered.push({ sessionId, ...message }); return true },
    notify: (sessionId, message) => notified.push({ sessionId, ...message })
  })
  const claim = (turn) => {
    const message = delivered.at(-1)
    return bridge.onPreStep({ sessionId: message.sessionId, turn, step: 1, messages: [{ source: message.source }] })
  }
  return { ...rt, bridge, delivered, notified, claim }
}

/** 规划 → 跑到 expand → 展开（带草稿）。返回时任务挂在 expand 之后、还没跑完 */
async function planAndExpand(ctx) {
  const { bridge, executor, claim } = ctx
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '算 42' })
  claim(1)
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: OUTLINE, blackboard: { 'goal.value': 42 } }).ok, true)
  await runUntil(executor, () => executor.task.state === 'suspended')
  const expand = claim(2)
  assert.equal(bridge.submitExpansion({ sessionId: 's1', requestId: expand.requestId, subtree: EXPANSION, code: DOUBLE }).ok, true)
  return plan
}

async function finished(options) {
  const ctx = setup(options)
  const plan = await planAndExpand(ctx)
  await runUntil(ctx.executor, () => ctx.executor.task.state === 'done')
  return { ...ctx, plan, review: ctx.delivered.at(-1) }
}

test('任务 done → 复盘请求：目录（版本链、草稿用量）、准入的工具；bt_inspect tree 看版本链；复盘回合没有 live', async () => {
  const { bridge, review, claim, notified } = await finished()
  assert.equal(notified.length, 0)
  assert.equal(review.source.reason, 'reflect')
  assert.match(review.text, /复盘请求 c1（任务 \S+，已结束：done，根 SUCCESS/)
  assert.match(review.text, /v1 大纲 · v2 展开 n1\.2/)
  assert.match(review.text, /task\/double@[0-9a-f]+（被 n1\.2\.1\.1 引用，执行 1 次、成功 1 次）/)
  assert.match(review.text, /skill：任务复盘/)
  assert.deepEqual(claim(3), { requestId: 'c1', tools: REQUEST_TOOLS.reflect })
  assert.ok(REQUEST_TOOLS.reflect.includes('capsule_save') && !REQUEST_TOOLS.reflect.includes('bt_submit_patch'))

  const table = await bridge.inspect({ what: 'tree' }, { sessionId: 's1' })
  assert.deepEqual(table.value.versions.map((v) => [v.version, v.origin]), [[1, 'outline'], [2, 'expand n1.2']])
  const diff = await bridge.inspect({ what: 'tree', version: 2, against: '1' }, { sessionId: 's1' })
  assert.ok(diff.value.added.some((n) => n.id === 'n1.2.1.1'), JSON.stringify(diff.value))
  assert.ok(diff.value.removed.some((n) => n.id === 'n1.2') && diff.value.added.some((n) => n.id === 'n1.2.1'), '展开把 expand 换成了 seq')
  const v1 = await bridge.inspect({ what: 'tree', version: 1 }, { sessionId: 's1' })
  assert.match(v1.value.tree, /n1\.2 expand/)

  assert.match((await bridge.inspect({ what: 'live' }, { sessionId: 's1' })).error, /live is not available/)
  assert.equal(bridge.view({ sessionId: 's1' }).reviewing, 'c1')
  assert.match(bridge.reflectDraft('s1', 'task/double').body, /p\.n \* 2/, '复盘回合里草稿还取得到')
})

test('capsule_save：草稿转正；子树里的 task/ 引用自动改写；写死的值被拒、可带理由保留；同名要 replaces；bt_reflect_done', async () => {
  const { bridge, library, events } = await finished()
  const save = (args) => bridge.saveCapsule({ sessionId: 's1', requestId: 'c1', ...args })

  assert.match(save({ folder: 'code', name: 'x', from: 'task/double' }).errors.join('\n'), /description is required/)
  assert.match(bridge.saveCapsule({ sessionId: 's2', requestId: 'c1', folder: 'code', name: 'x', description: 'x', from: 'task/double' }).error, /另一个会话/)

  const early = save({ folder: 'trees', name: 'calc.answer', description: '算两倍并确认', from: 'n1.2.1', signature: CAPSULE_SIGNATURE, body: CAPSULE_BODY })
  assert.match(early.errors.join('\n'), /save the draft as code\/ first \(capsule_save folder "code"/)

  const code = save({ folder: 'code', name: 'math.double', description: '乘 2', from: 'task/double' })
  assert.equal(code.ok, true, JSON.stringify(code))
  assert.match(code.ref, /^code\/math\.double@/)
  assert.match(code.from.draft, /^task\/double@/)

  const noRead = { ...CAPSULE_BODY, do: [{ ...CAPSULE_BODY.do[0], read: undefined }, CAPSULE_BODY.do[1]] }
  const dropped = save({ folder: 'trees', name: 'calc.answer', description: '算两倍并确认', from: 'n1.2.1', signature: CAPSULE_SIGNATURE, body: noRead, keepLiterals: { 'c.2.params.value': '目标值' } })
  assert.equal(dropped.ok, false)
  assert.match(dropped.errors.join('\n'), /\[c\.1\] code\/math\.double: in this task n1\.2\.1\.1 called it with read: \["inventory"\], here read is \[\] — without it state\.inventory is undefined/)

  const literal = save({ folder: 'trees', name: 'calc.answer', description: '算两倍并确认', from: 'n1.2.1', signature: CAPSULE_SIGNATURE, body: CAPSULE_BODY })
  assert.equal(literal.ok, false)
  assert.match(literal.errors.join('\n'), /c\.2\.params\.value = 42: same as 黑板 goal\.value/)
  assert.match(literal.errors.join('\n'), /keepLiterals with every hit .*\{"c\.2\.params\.value":"<why this is a constant>"\}/)

  // 子树写成 JSON 文本：解析不了 / 解析出来不是对象 → 明说收到的是字符串；能解析成对象 → 照常存（下面的 kept）
  const broken = save({ folder: 'trees', name: 'calc.answer', description: '算两倍并确认', from: 'n1.2.1', signature: CAPSULE_SIGNATURE, body: '{"seq": "x", "do": [' })
  assert.match(broken.errors.join('\n'), /body is a string that is not valid JSON .*pass the subtree object itself/)
  const scalar = save({ folder: 'trees', name: 'calc.answer', description: '算两倍并确认', from: 'n1.2.1', signature: CAPSULE_SIGNATURE, body: '"seq"' })
  assert.match(scalar.errors.join('\n'), /body is a string; for trees, pass the subtree object itself/)
  const kept = save({ folder: 'trees', name: 'calc.answer', description: '算两倍并确认', from: 'n1.2.1', signature: CAPSULE_SIGNATURE, body: JSON.stringify(CAPSULE_BODY), keepLiterals: { 'c.2.params.value': '演示：目标值本来就是 42' } })
  assert.equal(kept.ok, true, JSON.stringify(kept))
  assert.deepEqual(kept.rewritten.map((r) => [r.id, r.to]), [['c.1', code.ref]])
  assert.deepEqual(kept.from, { node: 'n1.2.1', runs: 1, successes: 1 })
  assert.deepEqual(Object.keys(kept.keptLiterals), ['c.2.params.value'])
  assert.equal(library.get(kept.ref).body.children[0].ref, code.ref, '胶囊里引用的是转正后的条目')

  const again = save({ folder: 'trees', name: 'calc.answer', description: '另一个', signature: CAPSULE_SIGNATURE, body: CAPSULE_BODY, keepLiterals: { 'c.2.params.value': 'x' } })
  assert.match(again.errors.join('\n'), /already exists .*replaces: "[0-9a-f]+"/)
  const stale = save({ folder: 'trees', name: 'calc.answer', description: '另一个', replaces: 'deadbeef', signature: CAPSULE_SIGNATURE, body: CAPSULE_BODY })
  assert.match(stale.errors.join('\n'), /not the latest version/)
  const hash = kept.ref.split('@')[1]
  const improved = { folder: 'trees', name: 'calc.answer', description: '算两倍并确认（改进）', replaces: hash, signature: CAPSULE_SIGNATURE, body: { ...CAPSULE_BODY, seq: '算两倍' }, keepLiterals: { 'c.2.params.value': '目标值' } }
  assert.match(save(improved).errors.join('\n'), /versionNote is required when replacing/)
  const badNote = save({ ...improved, versionNote: { change: '改名', claims: [{ better: 'new', when: '任何时候', basis: 'measured' }], none: 'x' } }).errors.join('\n')
  assert.match(badNote, /claims 和 none 只能写一个/)
  assert.match(badNote, /evidence 必填（basis 是 measured）/)
  const replaced = save({ ...improved, versionNote: { change: '序列改名', claims: [{ better: 'new', when: '看日志时', basis: 'inferred' }, { better: 'old', when: '按旧名检索时', basis: 'measured', evidence: '这次任务' }] } })
  assert.equal(replaced.ok, true, JSON.stringify(replaced))
  const note = library.versions.get('trees/calc.answer', replaced.ref.split('@')[1])
  assert.deepEqual([note.parent, note.change, note.claims.map((c) => [c.better, c.status])], [hash, '序列改名', [['new', 'open'], ['old', 'open']]])
  assert.deepEqual([...library.versions.protectedVersions().keys()], [kept.ref], '旧版更好那一侧的版本受 GC 保护')
  assert.notEqual(replaced.ref, kept.ref)
  assert.equal(library.tryGet(kept.ref)?.name, 'calc.answer', '老版本原样留着')

  assert.ok(events.some((e) => e.event === 'capsule/saved' && e.ref === kept.ref && e.keptLiterals))
  assert.match(bridge.reflectDone({ sessionId: 's1', requestId: 'c1' }).error, /summary is required/)
  const done = bridge.reflectDone({ sessionId: 's1', requestId: 'c1', summary: '存了乘 2 和算两倍' })
  assert.deepEqual(done.saved, [code.ref, kept.ref, replaced.ref])
  assert.ok(events.some((e) => e.event === 'reflect/done' && e.saved.length === 3))
  assert.match(save({ folder: 'code', name: 'y', description: 'y', from: 'task/double' }).error, /已经回答过|已关闭/)
  assert.equal(bridge.reflectDraft('s1', 'task/double'), null, '复盘结束，证据释放')
})

test('capsule_describe 在复盘回合：只能改这次用到的 / 本次存下的条目，不换哈希，记进事件；复盘结束就不能再改', async () => {
  const { bridge, library, events, claim } = await finished()
  assert.ok(REQUEST_TOOLS.reflect.includes('capsule_describe'))
  claim(3)
  const describe = (args) => bridge.describeCapsule({ sessionId: 's1', requestId: 'c1', ...args })
  const code = bridge.saveCapsule({ sessionId: 's1', requestId: 'c1', folder: 'code', name: 'math.double', description: '乘 2', from: 'task/double' })
  assert.equal(code.ok, true, JSON.stringify(code))

  const other = describe({ ref: 'code/core.nbt.query', description: 'x' })
  assert.equal(other.ok, false)
  assert.match(other.error, /复盘时只能改这次任务用到的或本次复盘存下的条目的说明；code\/core\.nbt\.query 不在其中（这次能改：[^）]*code\/math\.double/)

  const hash = library.readManifest()['code/math.double'].hash
  const changed = describe({ ref: 'code/math.double', description: '乘 2（实测：一次调用 0 次 mod 调用）' })
  assert.equal(changed.ok, true, JSON.stringify(changed))
  assert.deepEqual([changed.before, changed.after], ['乘 2', '乘 2（实测：一次调用 0 次 mod 调用）'])
  assert.equal(library.readManifest()['code/math.double'].hash, hash, '说明不在哈希里')
  assert.ok(events.some((e) => e.event === 'reflect/describe' && e.key === 'code/math.double'))

  assert.equal(bridge.reflectDone({ sessionId: 's1', requestId: 'c1', summary: '存了乘 2 并改了说明' }).ok, true)
  assert.ok(events.some((e) => e.event === 'reflect/done' && e.described?.[0] === 'code/math.double'))
  assert.match(describe({ ref: 'code/math.double', description: 'y' }).error, /已经回答过|已关闭/)
})

test('哪些结局复盘：人 /bt abort 只通知（可以手动 /bt reflect）；bt_abort_task 复盘；reflect.enabled = false 只通知', async () => {
  const user = setup()
  await planAndExpand(user)
  user.executor.abortTask('人不想做了')
  assert.equal(user.notified.length, 1)
  assert.notEqual(user.delivered.at(-1).source.reason, 'reflect')
  const manual = user.bridge.reflectLast({ sessionId: 's1' })
  assert.equal(manual.ok, true)
  assert.match(user.delivered.at(-1).text, /人手动发起的复盘/)
  assert.match(user.delivered.at(-1).text, /人放弃/)
  assert.match(user.bridge.reflectLast({ sessionId: 's1' }).error, /还没结束/)

  const agent = setup()
  const plan = agent.bridge.startPlanning({ sessionId: 's1', instruction: '算 42' })
  agent.claim(1)
  agent.bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: OUTLINE })
  await runUntil(agent.executor, () => agent.executor.task.state === 'suspended')
  assert.equal(agent.bridge.abort({ sessionId: 's1', reason: '做不到' }).ok, true)
  assert.equal(agent.executor.task.finishedBy, 'agent')
  assert.equal(agent.delivered.at(-1).source.reason, 'reflect')
  assert.match(agent.delivered.at(-1).text, /已结束：failed，你用 bt_abort_task 放弃/)

  const off = await finished({ reflect: { enabled: false } })
  assert.equal(off.notified.length, 1)
  assert.match(off.notified[0].text, /已结束：\*\*done\*\*/)
})

test('复盘回合没交：提醒一次，再没交按 abandoned 关闭，已存的胶囊保留；复盘不挡新任务', async () => {
  const { bridge, claim, events, library, executor } = await finished()
  claim(3)
  assert.equal(bridge.saveCapsule({ sessionId: 's1', requestId: 'c1', folder: 'code', name: 'math.double', description: '乘 2', from: 'task/double' }).ok, true)

  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '再算一次' })
  assert.equal(plan.ok, true, '复盘期间可以开始新任务')
  claim(4)
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: OUTLINE }).ok, true)
  assert.notEqual(executor.task.taskId, events.find((e) => e.event === 'reflect/start').taskId)
  const old = await bridge.inspect({ what: 'tree' }, { sessionId: 's1' })
  assert.equal(old.value.versions.length, 2, '复盘看的还是结束的那个任务')

  const steer = bridge.onTurnStopping({ sessionId: 's1', turn: 3 })
  assert.match(steer.steer.text, /复盘请求 c1 还没有结束。本次复盘已经存下：code\/math\.double@/)
  assert.equal(bridge.onTurnStopping({ sessionId: 's1', turn: 3 }), null)
  assert.ok(events.some((e) => e.event === 'reflect/abandoned'))
  assert.ok(library.list().some((row) => row.ref.startsWith('code/math.double@')), '已存的胶囊保留')
  assert.equal(bridge.reflecting().length, 0)
})

test('字面量：树里的参数（跳过 $ 引用、wait、小整数、短串）；代码里的整数与字符串（跳过注释）；keepLiterals 写错的项报错', () => {
  const spec = {
    id: 'c', type: 'Sequence', children: [
      { id: 'c.1', type: 'Steps', do: [['camera/turn', { dy: -90 }], ['wait', 40], ['key/hotbar', { slot: 1 }]] },
      { id: 'c.2', type: 'Action', cmd: 'container/slot', params: { slot: 36, item: '$want', to: [12, 64, -30] } }
    ]
  }
  assert.deepEqual(findLiterals('trees', spec).map((l) => [l.path, l.value]), [
    ['c.1.do[0].params.dy', -90],
    ['c.2.params.slot', 36],
    ['c.2.params.to[0]', 12], ['c.2.params.to[1]', 64], ['c.2.params.to[2]', -30]
  ])
  const source = [
    'function main(p, state) {',
    '  // 36 号格是注释里的，不算',
    "  const want = 'minecraft:oak_log'",
    '  return { slot: state.inventory.slots.find((s) => s.id === want)?.slot ?? 36, n: 1, label: `${p.x}` }',
    '}'
  ].join('\n')
  assert.deepEqual(findLiterals('code', source).map((l) => l.path), ['body:L3:"minecraft:oak_log"'], '代码只比字符串')

  const evidence = new Map([['n:36', '快照 before@n1.3 的 inventory.slots[3].slot']])
  const bad = checkLiterals({ folder: 'trees', body: spec, evidence, keep: { 'c.9.params.x': '?' } })
  assert.match(bad.errors.join('\n'), /keepLiterals\["c\.9\.params\.x"\]: no such hit/)
  assert.match(bad.errors.join('\n'), /c\.2\.params\.slot = 36: same as 快照 before@n1\.3/)
  assert.deepEqual(checkLiterals({ folder: 'trees', body: spec, evidence, keep: { 'c.2.params.slot': '' } }).errors.slice(0, 1), ['keepLiterals["c.2.params.slot"]: give a reason why this value is a constant'])
  assert.deepEqual(checkLiterals({ folder: 'trees', body: spec, evidence, keep: { 'c.2.params.slot': '这个胶囊就是点 36 号格' } }).errors, [])
})

test('证据只取观察来的：自己的 Compute 算出的黑板键、ForEach 循环变量不算；初始黑板、core.* 查询、快照照算', () => {
  const spec = {
    id: 'n1', type: 'Sequence', children: [
      { id: 'n1.1', type: 'Compute', ref: 'code/core.json.query@1234abcd', params: {}, writes: { 'recipe.rows': 'records' } },
      { id: 'n1.2', type: 'Compute', ref: 'task/plan@1234abcd', params: {}, writes: { 'plan.slot': 'slot' } },
      { id: 'n1.3', type: 'ForEach', list: '$plan.clicks', as: 'click', indexAs: 'clickIdx', child: { id: 'n1.3.1', type: 'Action', cmd: 'wait', params: {} } }
    ]
  }
  const blackboard = { 'recipe.rows': [{ item: 'minecraft:stick' }], 'plan.slot': 9, click: { slot: 7 }, clickIdx: 9, 'goal.item': 'minecraft:wooden_axe' }
  const snapshots = new Map([['before@n1.2', { state: { container: { slots: [{ slot: 36, id: 'minecraft:oak_log' }] } } }]])
  const task = {
    spec, versions: [{ spec }],
    blackboard: { snapshot: () => blackboard },
    snapshots: { names: () => [...snapshots.keys()], get: (name) => snapshots.get(name) }
  }
  const evidence = collectEvidence(task)
  assert.equal(evidence.get('s:minecraft:stick'), '黑板 recipe.rows[0].item')
  assert.equal(evidence.get('s:minecraft:wooden_axe'), '黑板 goal.item')
  assert.equal(evidence.get('n:36'), '快照 before@n1.2 的 container.slots[0].slot')
  assert.equal(evidence.has('n:9'), false, 'plan.slot / clickIdx 是自己算的')
  assert.equal(evidence.has('n:7'), false, '循环变量 click 不算')
})

test('diffSpecs：按 id 对齐，字段级差异；孩子顺序变了也算改动', () => {
  const a = { id: 'n1', type: 'Sequence', children: [{ id: 'n1.1', type: 'Action', cmd: 'x', params: { a: 1 } }, { id: 'n1.2', type: 'Action', cmd: 'y' }] }
  const b = { id: 'n1', type: 'Sequence', children: [{ id: 'n1.2', type: 'Action', cmd: 'y' }, { id: 'n1.3', type: 'Action', cmd: 'z' }] }
  const diff = diffSpecs(a, b)
  assert.deepEqual(diff.added.map((n) => n.id), ['n1.3'])
  assert.deepEqual(diff.removed.map((n) => n.id), ['n1.1'])
  assert.deepEqual(diff.changed.map((n) => [n.id, Object.keys(n.fields)]), [['n1', ['children']]])
})

test('abandonReviews（/bt train stop）：关掉在飞的复盘、返回它所在的会话；关了之后回合出错也不会重发', async () => {
  const { bridge } = await finished()
  assert.equal(bridge.reflecting().length, 1)
  assert.deepEqual(bridge.abandonReviews('training stopped'), ['s1'])
  assert.equal(bridge.reflecting().length, 0)
  assert.equal(bridge.busyReason(), null)
  assert.equal(bridge.onTurnError({ sessionId: 's1', turn: 3, error: new Error('cancelled') }), null)
  assert.deepEqual(bridge.abandonReviews('again'), [], 'nothing left to abandon')
})

test('自动复盘另开会话：请求发到新会话、任务会话留一条通知；工具按新会话认请求；开不出来退回任务会话；手动复盘留在当前会话', async () => {
  const opened = []
  const ctx = setup({ openReviewSession: async (from) => { opened.push(from); return 'r1' } })
  await planAndExpand(ctx)
  await runUntil(ctx.executor, () => ctx.executor.task.state === 'done')
  const req = [...ctx.bridge.requests.values()].find((r) => r.type === 'reflect')
  assert.equal(ctx.bridge.busyReason(), `复盘请求 ${req.requestId} 还没结束`, '开会话期间请求已经算在飞')
  await req.opening
  assert.deepEqual(opened, ['s1'])
  const review = ctx.delivered.at(-1)
  assert.equal(review.sessionId, 'r1')
  assert.match(review.text, /# 复盘请求 c1/)
  assert.match(ctx.notified.at(-1).text, /复盘 c1 在新会话 r1 里进行/)
  assert.match(ctx.notified.at(-1).text, /^（仅通知，不需要处理）/)
  assert.equal(ctx.notified.at(-1).sessionId, 's1')
  assert.deepEqual(ctx.bridge.reviewSessions(req.taskId), ['r1'])
  ctx.bridge.onPreStep({ sessionId: 'r1', turn: 1, step: 1, messages: [{ source: review.source }] })
  assert.equal(ctx.bridge.reflectRequestFor('r1')?.requestId, 'c1')
  assert.equal(ctx.bridge.reflectRequestFor('s1'), null)
  assert.equal(ctx.bridge.reflectDone({ sessionId: 'r1', requestId: 'c1', summary: '没有值得存的' }).ok, true)
  assert.equal(ctx.bridge.busyReason(), null)
  // 手动复盘不另开
  assert.equal(ctx.bridge.reflectLast({ sessionId: 's1' }).ok, true)
  assert.equal(ctx.delivered.at(-1).sessionId, 's1')
  assert.deepEqual(opened, ['s1'])

  const failing = setup({ openReviewSession: async () => { throw new Error('no model') } })
  await planAndExpand(failing)
  await runUntil(failing.executor, () => failing.executor.task.state === 'done')
  await [...failing.bridge.requests.values()].find((r) => r.type === 'reflect').opening
  assert.equal(failing.delivered.at(-1).sessionId, 's1', '开不出来退回任务会话')
  assert.match(failing.delivered.at(-1).text, /# 复盘请求/)

  // 开会话期间被放弃（停止训练）：不再发
  let release
  const slow = setup({ openReviewSession: () => new Promise((resolve) => { release = resolve }) })
  await planAndExpand(slow)
  await runUntil(slow.executor, () => slow.executor.task.state === 'done')
  const pending = [...slow.bridge.requests.values()].find((r) => r.type === 'reflect')
  const before = slow.delivered.length
  slow.bridge.abandonReviews('training stopped')
  release('r9')
  await pending.opening
  assert.equal(slow.delivered.length, before)
  assert.equal(slow.bridge.busyReason(), null)

  // reflect.session = 'same'：照旧留在任务会话
  const same = setup({ reflect: { session: 'same' }, openReviewSession: async () => 'rX' })
  await planAndExpand(same)
  await runUntil(same.executor, () => same.executor.task.state === 'done')
  assert.equal(same.delivered.at(-1).sessionId, 's1')
  assert.match(same.delivered.at(-1).text, /# 复盘请求/)
})

test('复盘另开会话的通知走 notifyIdle（等任务会话空闲再插），不走 notify', async () => {
  const idle = []
  const ctx = setup({ openReviewSession: async () => 'r1', notifyIdle: (sessionId, message) => idle.push({ sessionId, ...message }) })
  await planAndExpand(ctx)
  await runUntil(ctx.executor, () => ctx.executor.task.state === 'done')
  await [...ctx.bridge.requests.values()].find((r) => r.type === 'reflect').opening
  assert.equal(idle.length, 1)
  assert.equal(idle[0].sessionId, 's1')
  assert.match(idle[0].text, /复盘 c1 在新会话 r1/)
  assert.ok(!ctx.notified.some((m) => /在新会话/.test(m.text)), '不直接插进可能还在跑的回合')
})

test('capsule_repin：存新版代码后列出还钉着旧版的子树；换引用存成子树新版本、版本说明自动生成、不自动往上换；各种拒绝', async () => {
  const { bridge, library, events } = await finished()
  const save = (args) => bridge.saveCapsule({ sessionId: 's1', requestId: 'c1', ...args })
  const repin = (tree, refs) => bridge.repinCapsule({ sessionId: 's1', requestId: 'c1', tree, refs })
  const hashOf = (ref) => ref.split('@')[1]
  const keep = { 'c.2.params.value': '演示：目标值本来就是 42' }

  const code1 = save({ folder: 'code', name: 'math.double', description: '乘 2', from: 'task/double' })
  const inner1 = save({ folder: 'trees', name: 'calc.answer', description: '算两倍并确认', signature: CAPSULE_SIGNATURE, body: CAPSULE_BODY, keepLiterals: keep })
  assert.equal(inner1.ok, true, JSON.stringify(inner1))
  const outer1 = save({ folder: 'trees', name: 'calc.outer', description: '外层', signature: CAPSULE_SIGNATURE, body: { seq: '外层', do: [{ use: 'trees/calc.answer', params: { n: '$n' } }] } })
  assert.equal(outer1.ok, true, JSON.stringify(outer1))
  assert.equal(code1.pinnedOld, undefined, '第一次存，不列')

  // 存代码新版：列出最新版还钉着旧版的子树（calc.outer 钉的是 calc.answer 的最新版，不列）
  const code2 = save({ folder: 'code', name: 'math.double', description: '乘 2', replaces: hashOf(code1.ref), signature: DOUBLE.double.signature, body: 'function main(p: { n: number }) { return { double: p.n + p.n } }', versionNote: { change: '改成加法', none: '纯改写' } })
  assert.equal(code2.ok, true, JSON.stringify(code2))
  assert.deepEqual(code2.pinnedOld, [{ ref: inner1.ref, pins: [code1.ref] }])

  // 拒绝
  assert.match(repin('trees/calc.answer', []).errors.join('\n'), /refs is required/)
  assert.match(repin('trees/calc.answer', ['code/math.double@abcd']).errors.join('\n'), /without @hash/)
  assert.match(repin('trees/calc.answer', ['code/nope']).errors.join('\n'), /no capsule named code\/nope/)
  assert.match(repin('trees/nope', ['code/math.double']).errors.join('\n'), /no capsule named trees\/nope/)
  assert.match(repin('code/math.double', ['code/math.double']).errors.join('\n'), /must be a tree capsule/)
  assert.match(repin('trees/calc.outer', ['code/math.double']).errors.join('\n'), /does not reference code\/math\.double/, '只换直接引用')
  assert.match(repin('trees/calc.answer@0000', ['code/math.double']).errors.join('\n'), /not the latest version/)
  assert.match(bridge.repinCapsule({ sessionId: 's2', requestId: 'c1', tree: 'trees/calc.answer', refs: ['code/math.double'] }).error, /另一个会话/)

  // 换一层
  const inner2 = repin('trees/calc.answer', ['code/math.double'])
  assert.equal(inner2.ok, true, JSON.stringify(inner2))
  assert.deepEqual(inner2.changes, [{ ref: 'code/math.double', from: [hashOf(code1.ref)], to: hashOf(code2.ref) }])
  assert.equal(inner2.parent, hashOf(inner1.ref))
  assert.deepEqual(inner2.dependents, [{ ref: outer1.ref, pins: [inner1.ref] }], '不自动往上换，只列出来')
  const before = library.get(inner1.ref)
  const after = library.get(inner2.ref)
  assert.equal(after.description, before.description)
  assert.deepEqual(after.signature, before.signature)
  assert.equal(after.body.children[0].ref, code2.ref)
  assert.deepEqual({ ...after.body, children: [{ ...after.body.children[0], ref: null }, after.body.children[1]] }, { ...before.body, children: [{ ...before.body.children[0], ref: null }, before.body.children[1]] }, '除了这个引用，正文完全相同')
  const note = library.versions.get('trees/calc.answer', hashOf(inner2.ref))
  assert.equal(note.parent, hashOf(inner1.ref))
  assert.match(note.change, /^只换了引用：code\/math\.double @[0-9a-f]+ → @[0-9a-f]+$/)
  assert.match(note.none, /只换了引用，两版的差别见被换胶囊的版本说明（code\/math\.double@/)
  assert.deepEqual(note.claims, [])
  assert.deepEqual(note.repin, inner2.changes)
  assert.match(repin('trees/calc.answer', ['code/math.double']).errors.join('\n'), /already uses its latest version/)

  // 再往上一层：按 agent 指定的来
  const outer2 = repin('trees/calc.outer', ['trees/calc.answer'])
  assert.equal(outer2.ok, true, JSON.stringify(outer2))
  assert.deepEqual(outer2.dependents, [])
  assert.equal(library.get(outer2.ref).body.children[0].ref, inner2.ref)

  // 新版输入名变了：校验不过、什么都不存
  const code3 = save({ folder: 'code', name: 'math.double', description: '乘 2', replaces: hashOf(code2.ref), signature: { inputs: { m: { type: 'int', required: true } }, outputs: { double: { type: 'int' } } }, body: 'function main(p: { m: number }) { return { double: p.m * 2 } }', versionNote: { change: '输入改名 m', none: '改名' } })
  assert.equal(code3.ok, true, JSON.stringify(code3))
  const broken = repin('trees/calc.answer', ['code/math.double'])
  assert.equal(broken.ok, false)
  assert.match(broken.errors[0], /no longer validates .*nothing was saved — save the tree by hand with capsule_save/)
  assert.equal(library.readManifest()['trees/calc.answer'].hash, hashOf(inner2.ref))

  // 锁定的条目不能换
  library.write('trees', { name: 'calc.locked', locked: true, description: '手工条目', signature: CAPSULE_SIGNATURE, body: library.get(inner1.ref).body })
  assert.match(repin('trees/calc.locked', ['code/math.double']).errors.join('\n'), /is locked/)

  // 工具渲染、事件、结束复盘时的已存清单
  const { reflectTools } = await import('../src/tools/reflect.js')
  const tool = reflectTools({ bridge }).find((t) => t.name === 'capsule_repin')
  const text = JSON.stringify(tool.output.render({}, inner2))
  assert.match(text, /已存：trees\/calc\.answer@[0-9a-f]+（换了：code\/math\.double @[0-9a-f]+ → @[0-9a-f]+）/)
  assert.match(text, /最新版还钉着它旧版的子树：trees\/calc\.outer@[0-9a-f]+（钉着 trees\/calc\.answer@/)
  const saveTool = reflectTools({ bridge }).find((t) => t.name === 'capsule_save')
  assert.match(JSON.stringify(saveTool.output.render({}, code2)), /最新版还钉着它旧版的子树：trees\/calc\.answer@/)
  assert.ok(events.some((e) => e.event === 'capsule/repinned' && e.ref === inner2.ref && e.parent === hashOf(inner1.ref)))
  assert.ok(REQUEST_TOOLS.reflect.includes('capsule_repin') && !REQUEST_TOOLS.curate.includes('capsule_repin') && !REQUEST_TOOLS.plan.includes('capsule_repin'))
  const done = bridge.reflectDone({ sessionId: 's1', requestId: 'c1', summary: '换了引用' })
  assert.ok(done.saved.includes(inner2.ref) && done.saved.includes(outer2.ref))
  assert.match(prompts.skills.review, /要让库里某棵树改用新版，用 `capsule_repin`/)
})

test('胶囊说明的边界（候选评估证据补充 E2）：capsule_save / capsule_describe 的 description 参数都写明说明会被规划照用、没实测的设想和建议参数不写进来', async () => {
  const { reflectTools } = await import('../src/tools/reflect.js')
  const { curateTools } = await import('../src/tools/curate.js')
  const save = reflectTools({ bridge: null }).find((t) => t.name === 'capsule_save')
  const describe = curateTools({ bridge: null }).find((t) => t.name === 'capsule_describe')
  for (const tool of [save, describe]) {
    const text = tool.parameters.description.description
    assert.match(text, /做什么、在什么前提下用/, tool.name)
    assert.match(text, /规划会把说明当成现成结论直接照用：写进来的数字要是实测过的（写明出自哪次任务），没实测过的设想、建议的参数不写在这里/, tool.name)
    assert.match(text, /改进设想写进 task_assess 的问题设想，要改胶囊就存候选/, tool.name)
  }
})

test('capsule_save 的命名规则（2026-11-21）：新名字要写成"领域.做什么"，不能用临时领域；已有名字替换时不查', async () => {
  const { capsuleNameProblem } = await import('../src/capsules/save.js')
  for (const ok of ['craft.plan-batch-fill', 'anvil.slot0-has-item', 'trees.x-y', 'inv.lost-exact-others-unchanged']) assert.equal(capsuleNameProblem(ok), null, ok)
  assert.match(capsuleNameProblem('anvil-prep'), /must read "<domain>\.<what-it-does>"/)
  assert.match(capsuleNameProblem('double'), /must read/)
  assert.match(capsuleNameProblem('tmp.test-tree4'), /uses "tmp" as its domain/)
  assert.match(capsuleNameProblem('test.parse-probe'), /uses "test" as its domain/)

  const { bridge } = await finished()
  const save = (args) => bridge.saveCapsule({ sessionId: 's1', requestId: 'c1', ...args })
  assert.match(save({ folder: 'code', name: 'double', description: '乘 2', from: 'task/double' }).errors[0], /must read "<domain>\.<what-it-does>"/)
  assert.equal(save({ folder: 'code', name: 'math.double', description: '乘 2', from: 'task/double' }).ok, true)
})

test('hasQueuedRequest（2026-11-21）：发给会话、还没绑到回合的开着的请求算排队；绑上回合、或者结束了就不算', async () => {
  const { bridge, claim } = await finished()
  assert.equal(bridge.hasQueuedRequest('s1'), true, '复盘请求 c1 发出来了、还没开回合')
  assert.equal(bridge.hasQueuedRequest('s2'), false, '别的会话没有')
  claim(3)
  assert.equal(bridge.hasQueuedRequest('s1'), false, '绑到回合上了')
})

test('事实挪到复盘（事实库写入挪到复盘设计方案 E1–E6）：任务回合没有 fact_write；查源码记到任务名下；复盘目录列"源码"、bt_inspect sources；例行重复也复盘；复盘关掉照旧', async () => {
  for (const type of ['plan', 'expand', 'recover', 'escalate', 'failed', 'died']) assert.ok(!REQUEST_TOOLS[type].includes('fact_write') && REQUEST_TOOLS[type].includes('mc_source_read'), type)
  assert.ok(REQUEST_TOOLS.reflect.includes('fact_write'))

  const ctx = setup()
  const { bridge, executor, claim } = ctx
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '算 42' })
  assert.ok(!claim(1).tools.includes('fact_write'))
  assert.equal(bridge.factsAtReview, true)
  bridge.noteSource(plan.taskId, plan.requestId, { tool: 'mc_source_read', file: 'net/minecraft/world/inventory/MerchantMenu.java', start: 1, end: 120 })
  bridge.noteSource(plan.taskId, plan.requestId, { tool: 'mc_source_search', pattern: 'quickMoveStack', matches: 3, files: 1 })
  assert.match((await bridge.inspect({ what: 'sources' }, { sessionId: 's1' })).error, /只在复盘回合/)
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: OUTLINE }).ok, true)
  await runUntil(executor, () => executor.task.state === 'suspended')
  assert.ok(bridge.doneChanges(executor.task).includes('本任务的回合查过 MC 源码'), '例行重复也要复盘（E5a）')
  const expand = claim(2)
  assert.equal(bridge.submitExpansion({ sessionId: 's1', requestId: expand.requestId, subtree: EXPANSION, code: DOUBLE }).ok, true)
  await runUntil(executor, () => executor.task.state === 'done')

  const review = ctx.delivered.at(-1)
  assert.equal(review.source.reason, 'reflect')
  assert.match(review.text, /源码（bt_inspect what=sources）：本任务的规划 \/ 展开 \/ 修复回合查过 2 处/)
  claim(3)
  const sources = await bridge.inspect({ what: 'sources' }, { sessionId: 's1' })
  assert.equal(sources.value.total, 2)
  assert.deepEqual(sources.value.reads.map((r) => [r.tool, r.file ?? r.pattern, r.requestId]), [['mc_source_read', 'net/minecraft/world/inventory/MerchantMenu.java', 'p1'], ['mc_source_search', 'quickMoveStack', 'p1']])
  bridge.noteFactWrite('c1')
  bridge.noteFactWrite(plan.requestId)
  assert.deepEqual(bridge.factCounts(plan.taskId), { sourceReads: 2, factWrites: 1 }, '只算复盘写的')
  assert.equal(bridge.reflectDone({ sessionId: 's1', requestId: 'c1', summary: '看过了' }).ok, true)
  assert.deepEqual(bridge.sourcesOf(plan.taskId), [], '复盘结束释放记账')

  // 没查过源码：目录里没有"源码"这一行
  const plain = await finished()
  assert.doesNotMatch(plain.review.text, /源码（bt_inspect what=sources）/)

  // 复盘关掉（E5c）：任务回合照旧给 fact_write，也不按查源码复盘
  const off = setup({ reflect: { enabled: false } })
  off.bridge.startPlanning({ sessionId: 's1', instruction: '算 42' })
  assert.equal(off.bridge.factsAtReview, false)
  assert.ok(off.claim(1).tools.includes('fact_write'))
})

test('复盘等训练场判定（弓箭训练场设计方案 Q13）：登记后任务结束先挂起、交来判定说明再发；先交后结束也带上；没变化的任务也复盘；等不到按时发；不登记的不变', async () => {
  // 判定在任务结束之后才交来：先挂起（busyReason 说在等判定），交来后发出，带"训练场判定"一段
  const ctx = setup()
  const plan = await planAndExpand(ctx)
  ctx.bridge.holdReflect(plan.taskId)
  await runUntil(ctx.executor, () => ctx.executor.task.state === 'done')
  assert.equal([...ctx.bridge.requests.values()].some((r) => r.type === 'reflect'), false)
  assert.match(ctx.bridge.busyReason(), /等训练场判定/)
  ctx.bridge.releaseReflect(plan.taskId, '本轮结果：success，射中 1/1 个标靶。')
  const review = ctx.delivered.at(-1)
  assert.equal(review.source.reason, 'reflect')
  assert.match(review.text, /## 训练场判定\n\n这一轮由训练场判定，下面是它看到的结果（只是事实）：\n\n本轮结果：success，射中 1\/1 个标靶。\n\n## 目录/)
  assert.equal(ctx.bridge.reflectHolds.size, 0)

  // 判定先到（任务还没结束）：存着，任务结束时直接带上
  const early = setup()
  const earlyPlan = await planAndExpand(early)
  early.bridge.holdReflect(earlyPlan.taskId)
  early.bridge.releaseReflect(earlyPlan.taskId, '先到的判定')
  await runUntil(early.executor, () => early.executor.task.state === 'done')
  assert.match(early.delivered.at(-1).text, /## 训练场判定[\s\S]*先到的判定/)

  // 例行重复（没有新情况）：不登记就跳过复盘，登记了照样复盘
  const routine = setup()
  routine.bridge.doneChanges = () => []
  await planAndExpand(routine)
  await runUntil(routine.executor, () => routine.executor.task.state === 'done')
  assert.equal([...routine.bridge.requests.values()].some((r) => r.type === 'reflect'), false)
  assert.equal(routine.notified.length, 1)
  const forced = setup()
  forced.bridge.doneChanges = () => []
  const forcedPlan = await planAndExpand(forced)
  forced.bridge.holdReflect(forcedPlan.taskId)
  await runUntil(forced.executor, () => forced.executor.task.state === 'done')
  forced.bridge.releaseReflect(forcedPlan.taskId, '判定')
  assert.equal(forced.delivered.at(-1).source.reason, 'reflect')

  // 等不到判定：按时发出，写明没有按时给出
  const late = setup()
  late.bridge.reflectHoldMs = 5
  const latePlan = await planAndExpand(late)
  late.bridge.holdReflect(latePlan.taskId)
  await runUntil(late.executor, () => late.executor.task.state === 'done')
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.match(late.delivered.at(-1).text, /## 训练场判定[\s\S]*（训练场判定没有按时给出）/)
  late.bridge.releaseReflect(latePlan.taskId, '迟到的判定')
  assert.equal([...late.bridge.requests.values()].filter((r) => r.type === 'reflect').length, 1)

  // 复盘关掉：登记的也不复盘，交来的判定直接丢掉；不登记的复盘没有这一段
  const off = setup({ reflect: { enabled: false } })
  const offPlan = await planAndExpand(off)
  off.bridge.holdReflect(offPlan.taskId)
  await runUntil(off.executor, () => off.executor.task.state === 'done')
  off.bridge.releaseReflect(offPlan.taskId, '判定')
  assert.equal(off.bridge.reflectHolds.size, 0)
  assert.equal(off.notified.length, 1)
  const plain = await finished()
  assert.doesNotMatch(plain.review.text, /训练场判定/)
})

// ── 逐 tick 移动记录（陆地寻路方案第五稿 Q22）──────────────────────────────────

/** [tick, ms（本轮开始后）, x, y, z, yaw, flags, keys]：tick 10–259，第 20 tick 起按前进 + 疾跑，第 200 tick 松开 */
function motionRows() {
  const rows = []
  let x = 100
  for (let t = 10; t < 260; t++) {
    const keys = t >= 20 && t < 200 ? 65 : 0
    if (t > 20 && t <= 205) x += 0.286
    rows.push([t, t * 50, Math.round(x * 1000) / 1000, 101, 200, -90, 1 | (keys & 64 ? 2 : 0), keys])
  }
  return rows
}

test('motion 查询：概览给范围、对齐 task/start 的 ms、按键变化表和事件 tick；按范围给逐 tick 的行，一次最多 100 tick，速度用相邻两行的位置差算', () => {
  const data = { taskId: 't', startMs: 1_000_500, rows: motionRows(), moments: [{ tick: 21, what: '开始移动' }, { tick: 240, what: '到达终点' }] }
  assert.equal(keysText(65), 'up+sprint')
  assert.equal(keysText(0), '-')
  assert.equal(keysText(127), 'up+down+left+right+jump+sneak+sprint')

  const overview = queryMotion(data, {}, { taskStartMs: 1_000_000 })
  assert.equal(overview.ok, true)
  assert.deepEqual(overview.value.ticks, { from: 10, to: 259 })
  assert.equal(overview.value.rows, 250)
  assert.equal(overview.value.taskStart, new Date(1_000_000).toISOString())
  assert.deepEqual(overview.value.keyChanges.rows, ['10 1000 -', '20 1500 up+sprint', '200 10500 -'], 'ms 换成从 task/start 起算（+500）')
  assert.deepEqual(overview.value.moments, ['21 开始移动', '240 到达终点'])

  const page = queryMotion(data, { from: 198, to: 203 }, { taskStartMs: 1_000_000 })
  assert.equal(page.value.columns, 'tick ms x y z v yaw ground sprinting extra keys')
  assert.equal(page.value.rows.length, 6)
  assert.match(page.value.rows[0], /^198 10400 \S+ 101 200 5\.72 -90 1 1 0 up\+sprint$/)
  assert.match(page.value.rows[2], /^200 10500 \S+ 101 200 5\.72 -90 1 0 0 -$/)
  assert.equal(page.value.next, undefined)
  assert.ok(page.value.notes.some((n) => /客户端和服务器的 tick 不严格同步/.test(n) && /extra 写 1/.test(n)))

  const long = queryMotion(data, { from: 10, to: 259 })
  assert.equal(long.value.rows.length, MOTION_MAX_TICKS)
  assert.match(long.value.next, /from=110/)
  assert.match(long.value.rows[0], /^10 500 100 101 200 - /, '第一行没有上一行，v 写 -；对不上 task/start 时 ms 按本轮算')
  assert.match(long.value.notes[0], /本轮训练开始/)
  assert.equal(queryMotion(data, { to: 30 }).value.rows.length, 21, '只给 to：往前最多 100 tick，从记录开头截起')

  assert.match(queryMotion(data, { from: 300, to: 400 }).error, /记录覆盖 tick 10–259/)
  assert.match(queryMotion(data, { from: 50, to: 40 }).error, /小于/)
  assert.match(queryMotion(data, { from: 1.5 }).error, /整数/)
})

test('motion 查询：有 course 时每行多 leg / dist / off / aim，概览给每段连线、每段离连线最远和"最近却没到达"的时刻；到达终点之后写 -（2026-11-30；第七稿 off 量到线段、路线题的说明）', () => {
  // 第 1 段从 (0.5, 0.5) 往 +z 走到第 1 点 (0.5, 10.5)，途中往 +x 漂到 1.5；第 2 段往 +x 走向终点 (10.5, 10.5)，
  // 但在 z = 11.4 那条线上走过了头（最近 0.9 格），又折回来进格
  const rows = [[0, 0, 0.5, 101, 0.5, 0, 1, 0]]
  for (let t = 1; t <= 10; t++) rows.push([t, t * 50, 0.5 + 0.1 * t, 101, 0.5 + t, 0, 1, 65])
  for (let t = 11; t <= 21; t++) rows.push([t, t * 50, 1.5 + (t - 10), 101, 11.4, -90, 1, 65])
  rows.push([22, 1100, 11.5, 101, 11.4, 90, 1, 65], [23, 1150, 10.5, 101, 10.5, 90, 1, 65], [24, 1200, 10.5, 101, 10.5, 90, 1, 0])
  const course = { start: [0.5, 101, 0.5], points: [[0.5, 101, 10.5]], goal: [10.5, 101, 10.5], passed: [10], started: 1, reached: 23 }
  const data = { taskId: 't', startMs: 0, rows, moments: [{ tick: 1, what: '开始移动' }, { tick: 10, what: '按顺序经过第 1 点' }, { tick: 23, what: '到达终点' }], course }

  const overview = queryMotion(data, {})
  assert.deepEqual(overview.value.legs, ['1：(0.5, 0.5) → 第 1 点 (0.5, 10.5)', '2：(0.5, 10.5) → 终点 (10.5, 10.5)'])
  assert.deepEqual(overview.value.moments, [
    '1 开始移动',
    '10 按顺序经过第 1 点',
    '10 第 1 段（往第 1 点）离连线最远：横偏 +1.00 格，离第 1 点 1.00 格',
    '19 离终点最近 0.90 格但没到达（横偏 -0.90 格），之后又远离了 0.5 格以上',
    '21 第 2 段（往终点）离连线最远：横偏 -2.19 格，离终点 2.19 格',
    '23 到达终点'
  ], '第七稿：off 量到线段，冲过终点的那几行按到端点的距离')
  assert.match(overview.value.usage, /leg dist off aim$/)
  assert.ok(overview.value.notes.some((n) => /只是量偏差的尺子，不是要求走的路线/.test(n)))

  const page = queryMotion(data, { from: 5, to: 24 })
  assert.equal(page.value.columns, 'tick ms x y z v yaw ground sprinting extra keys leg dist off aim')
  assert.match(page.value.rows[0], / 1 5\.02 \+0\.50 -5\.7$/, '往 +z 走、人在连线左边（+x）：off 为正；目标偏在右边：aim 为负')
  assert.match(page.value.rows.find((r) => r.startsWith('11 ')), / 2 8\.05 -0\.90 \+6\.4$/, '第 1 点经过之后就算第 2 段')
  assert.match(page.value.rows.find((r) => r.startsWith('24 ')), / - - - -$/, '到达终点之后没有段')
  assert.ok(page.value.notes.some((n) => /^off：/.test(n)) && page.value.notes.some((n) => /^aim：/.test(n)))
  assert.ok(JSON.stringify(queryMotion({ ...data, course: undefined }, { from: 5, to: 6 }).value.rows).indexOf(' 1 5.02') < 0, '没有 course 的旧记录照旧')
  assert.match(page.value.rows.find((r) => r.startsWith('21 ')), / 2 2\.19 -2\.19 /, '越过线段末端：按到端点的距离，正负号照旧按左右')
  // 第七稿：路线题（course 带走廊半宽）的说明写成判定用的路线
  const routed = queryMotion({ ...data, course: { ...course, width: 0.5 } }, {})
  assert.ok(routed.value.notes.some((n) => /这就是判定用的路线：离当前段超过走廊半宽 0\.5 格就是偏离/.test(n)))
  assert.ok(!routed.value.notes.some((n) => /只是量偏差的尺子/.test(n)))
  assert.ok(queryMotion({ ...data, course: { ...course, width: 0.5 } }, { from: 5, to: 6 }).value.notes.some((n) => /^路线题：这些段就是判定用的路线/.test(n)))
})

test('motion 查询：同一个服务器 tick 里先收到的位置（标志 4）另占一行，extra 写 1；两行之间按一步算速度（《陆地判定按移动包设计方案》J2）', () => {
  const rows = [
    [10, 500, 100, 101, 200, -90, 3, 65],
    [11, 550, 100.28, 101, 200, -90, 3 | 4, 65], // 同一 tick 里先收到
    [11, 551, 100.56, 101, 200, -90, 3, 65],
    [12, 600, 100.56, 101, 200, -90, 3, 65] // 这个 tick 没有新位置
  ]
  const page = queryMotion({ taskId: 't', startMs: 0, rows }, { from: 10, to: 12 })
  assert.deepEqual(page.value.rows.map((r) => r.split(' ').slice(0, 1).concat(r.split(' ').slice(5, 6), r.split(' ').slice(9, 10))), [
    ['10', '-', '0'],
    ['11', '5.60', '1'],
    ['11', '5.60', '0'],
    ['12', '0.00', '0']
  ])
})

test('task_motion：查以往任务的逐 tick 记录，ms 对齐那个任务的 task/start；没有记录 / id 不对时说明；只在复盘、整理回合（《以往任务逐tick记录查询设计方案》）', () => {
  const runtimeDir = tempDir('stevex-task-motion-')
  const { bridge } = setup({ runtimeDir })
  const taskId = 'task-20991231000000-1'
  const motionFile = path.join(runtimeDir, 'training', 'motion', `${taskId}.json`)
  fs.mkdirSync(path.dirname(motionFile), { recursive: true })
  fs.writeFileSync(motionFile, JSON.stringify({ taskId, arena: 'route', startMs: 1_000_500, rows: motionRows(), moments: [{ tick: 21, what: '开始移动' }] }))
  const eventsFile = path.join(runtimeDir, 'tasks', taskId, 'events.jsonl')
  fs.mkdirSync(path.dirname(eventsFile), { recursive: true })
  fs.writeFileSync(eventsFile, JSON.stringify({ seq: 1, at: new Date(1_000_000).toISOString(), taskId, event: 'task/start' }) + '\n')

  const overview = bridge.taskMotion({ taskId })
  assert.equal(overview.ok, true, overview.error)
  assert.deepEqual(overview.value.keyChanges.rows.slice(0, 2), ['10 1000 -', '20 1500 up+sprint'], 'ms 从那个任务的 task/start 起算（+500）')
  assert.equal(bridge.taskMotion({ taskId, from: 20, to: 22 }).value.rows.length, 3)
  assert.deepEqual(bridge.motionSummaryOf(taskId), { from: 10, to: 259, rows: 250 })

  fs.rmSync(eventsFile)
  assert.match(bridge.taskMotion({ taskId }).value.notes[0], /本轮训练开始/, '读不到 task/start：按本轮训练开始算')
  assert.match(bridge.taskMotion({ taskId: 'task-20991231000000-2' }).error, /没有逐 tick 移动记录/)
  assert.match(bridge.taskMotion({ taskId: '../x' }).error, /taskId 要写任务 id/)
  assert.equal(bridge.motionSummaryOf('task-20991231000000-2'), null)

  for (const type of ['reflect', 'curate']) assert.ok(REQUEST_TOOLS[type].includes('task_motion'), type)
  for (const type of ['plan', 'expand', 'failed']) assert.ok(!REQUEST_TOOLS[type].includes('task_motion'), type)
  assert.ok(REQUEST_TOOLS.curate.includes('task_get') && REQUEST_TOOLS.curate.includes('task_search'), '整理回合也能看任务记录')
  assert.ok(REVIEW_OR_CURATE_TOOLS.includes('task_motion'), 'guard：别的回合调用被拒')
})

test('motion 在复盘回合里查本任务的记录文件；不在复盘回合、或这个任务没有记录时说明原因；复盘目录列上', async () => {
  const runtimeDir = tempDir('stevex-motion-')
  const ctx = setup({ runtimeDir })
  const { bridge, executor, claim } = ctx
  const plan = await planAndExpand(ctx)
  assert.match((await bridge.inspect({ what: 'motion' }, { sessionId: 's1' })).error, /只在陆地寻路训练场那一轮的复盘里/)
  const file = path.join(runtimeDir, 'training', 'motion', `${plan.taskId}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const start = executor.task.events.find((e) => e.event === 'task/start')
  fs.writeFileSync(file, JSON.stringify({ taskId: plan.taskId, arena: 'route', startMs: Date.parse(start.at) + 200, rows: motionRows(), moments: [] }))
  await runUntil(executor, () => executor.task.state === 'done')
  const review = ctx.delivered.at(-1)
  assert.match(review.text, /逐 tick 移动记录（bt_inspect what=motion）：tick 10–259，共 250 行/)
  claim(3)
  const overview = await bridge.inspect({ what: 'motion' }, { sessionId: 's1' })
  assert.equal(overview.ok, true, overview.error)
  assert.deepEqual(overview.value.keyChanges.rows.slice(0, 2), ['10 700 -', '20 1200 up+sprint'], 'ms 对齐本任务的 task/start')
  const rows = await bridge.inspect({ what: 'motion', from: 20, to: 22 }, { sessionId: 's1' })
  assert.equal(rows.value.rows.length, 3)

  // 没有记录文件的任务（不是陆地训练场）：目录里没有这一行，查询说明原因
  const plain = await finished()
  assert.doesNotMatch(plain.review.text, /逐 tick 移动记录（bt_inspect what=motion）/)
  plain.claim(3)
  assert.match((await plain.bridge.inspect({ what: 'motion' }, { sessionId: 's1' })).error, /这个任务没有逐 tick 移动记录/)
})
