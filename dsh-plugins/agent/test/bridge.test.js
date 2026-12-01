import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Bridge, SOURCE_KIND, REQUEST_TOOLS, isTransientError, isMalformedError } from '../src/llm/bridge.js'
import { loadPrompts, renderTemplate } from '../src/llm/prompts.js'
import { saveCapsule } from '../src/capsules/index.js'
import { makeRuntime, runUntil, tempDir } from './helpers.js'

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
    { compute: 'task/double', params: { n: 21 }, writes: { 'calc.double': 'double' } },
    { cond: 'blackboard/compare', params: { key: 'calc.double', op: '==', value: 42 } }
  ]
}

function setup({ deliverOk = true, runtimeDir = null } = {}) {
  const rt = makeRuntime()
  const delivered = []
  const notified = []
  const bound = []
  const bridge = new Bridge({
    executor: rt.executor, library: rt.library, sandbox: rt.sandbox, prompts, runtimeDir,
    deliver: (sessionId, message) => { delivered.push({ sessionId, ...message }); return deliverOk },
    notify: (sessionId, message) => notified.push({ sessionId, ...message }),
    onBind: (sessionId, turn, tools) => bound.push({ sessionId, turn, tools })
  })
  return { ...rt, bridge, delivered, notified, bound }
}

/** 模拟 DSH：followup 的消息在下一回合第一个 step 进来 */
function claim(bridge, delivered, turn) {
  const message = delivered.at(-1)
  return bridge.onPreStep({ sessionId: message.sessionId, turn, step: 1, messages: [{ source: message.source }] })
}

test('完整流程：/bt task → 大纲（先错后对）→ 执行到 expand → followup → 展开（带代码草稿）→ 跑完 → 复盘请求', async () => {
  const runtimeDir = tempDir()
  const { bridge, executor, library, delivered, notified, bound } = setup({ runtimeDir })

  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '演示：切栏位再算个数' })
  assert.equal(plan.ok, true)
  assert.equal(delivered.length, 1)
  assert.deepEqual(delivered[0].source, { kind: SOURCE_KIND, taskId: plan.taskId, requestId: plan.requestId, reason: 'plan' })
  assert.match(delivered[0].text, /演示：切栏位再算个数/)
  assert.match(delivered[0].text, /skill：慢树大纲/)
  assert.equal(bridge.currentTaskId(), plan.taskId, '规划期间的查询就用这个任务的数据快照')

  assert.deepEqual(claim(bridge, delivered, 1), { requestId: plan.requestId, tools: REQUEST_TOOLS.plan })
  assert.deepEqual(bound, [{ sessionId: 's1', turn: 1, tools: REQUEST_TOOLS.plan }])

  const bad = bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: { act: 'fly' } })
  assert.equal(bad.ok, false)
  assert.match(bad.errors.join('\n'), /unknown command "fly"/)
  assert.equal(bad.attemptsLeft, 2)

  const good = bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: OUTLINE })
  assert.equal(good.ok, true, JSON.stringify(good))
  assert.equal(good.taskId, plan.taskId)
  assert.equal(good.version, 1)
  assert.match(good.tree, /n1\.2 expand "算出 42 并确认"/)
  assert.equal(bridge.onTurnStopping({ sessionId: 's1', turn: 1 }), null, '交过了，回合可以结束')

  await runUntil(executor, () => executor.task.state === 'suspended')
  assert.equal(delivered.length, 2)
  const expand = delivered[1]
  assert.equal(expand.source.reason, 'expand')
  assert.match(expand.text, /需要展开：\*\*n1\.2\*\* — 算出 42 并确认/)
  assert.match(expand.text, /n1\.1 steps "切到 1 号栏".*\[SUCCESS\]/)
  assert.match(expand.text, /n1\.2 expand "算出 42 并确认" ← 待展开/)

  assert.equal(claim(bridge, delivered, 2).requestId, expand.source.requestId)
  const view = bridge.view()
  assert.equal(view.task.pending.nodeId, 'n1.2')

  const wrongType = bridge.submitTree({ sessionId: 's1', requestId: expand.source.requestId, tree: OUTLINE })
  assert.match(wrongType.error, /bt_submit_expansion/)
  const otherSession = bridge.submitExpansion({ sessionId: 's2', requestId: expand.source.requestId, subtree: EXPANSION })
  assert.match(otherSession.error, /另一个会话/)

  const noDraft = bridge.submitExpansion({ sessionId: 's1', requestId: expand.source.requestId, subtree: EXPANSION })
  assert.equal(noDraft.ok, false)
  assert.match(noDraft.errors.join('\n'), /no task draft named task\/double/)

  const done = bridge.submitExpansion({ sessionId: 's1', requestId: expand.source.requestId, subtree: EXPANSION, code: DOUBLE })
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(done.version, 2)
  assert.ok(library.list().some((row) => row.draft && row.ref.startsWith('task/double@')))
  const draftDir = path.join(runtimeDir, 'tasks', plan.taskId, 'code')
  assert.equal(fs.readdirSync(draftDir).filter((f) => f.startsWith('double@')).length, 1, '草稿落盘')

  await runUntil(executor, () => executor.task.state === 'done')
  assert.equal(executor.task.blackboard.get('calc.double'), 42)
  assert.equal(notified.length, 0, '复盘请求代替了结束通知（P4）')
  assert.equal(delivered.at(-1).source.reason, 'reflect')
  assert.match(delivered.at(-1).text, /复盘请求 c1（任务 \S+，已结束：done/)
  assert.equal(library.list().some((row) => row.draft), false, '任务结束，草稿不可再引用')
  assert.throws(() => library.pin('task/double'), /no task draft/)
})

test('I5：没提交就结束回合 → 提醒并计一次；用完 3 次 → 规划作废 / 任务失败', async () => {
  const { bridge, executor, delivered } = setup()
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '做点什么' })
  claim(bridge, delivered, 1)

  const first = bridge.onTurnStopping({ sessionId: 's1', turn: 1 })
  assert.match(first.steer.text, /bt_submit_tree/)
  assert.match(first.steer.text, /还剩 2 次/)
  assert.equal(first.steer.source.requestId, plan.requestId)
  const invalid = bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: { act: 'fly' } })
  assert.equal(invalid.attemptsLeft, 1, '提醒与不合法提交共用 3 次')
  assert.deepEqual(bridge.onTurnStopping({ sessionId: 's1', turn: 1 }), { failed: true })
  assert.equal(bridge.planning, null)
  assert.match(bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: OUTLINE }).error, /已经回答过|已关闭/)

  // expand 请求同理，用完 → 任务失败
  const plan2 = bridge.startPlanning({ sessionId: 's1', instruction: '再来' })
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: plan2.requestId, tree: OUTLINE }).ok, true)
  await runUntil(executor, () => executor.task.state === 'suspended')
  claim(bridge, delivered, 2)
  assert.ok(bridge.onTurnStopping({ sessionId: 's1', turn: 2 }).steer)
  assert.ok(bridge.onTurnStopping({ sessionId: 's1', turn: 2 }).steer)
  assert.deepEqual(bridge.onTurnStopping({ sessionId: 's1', turn: 2 }), { failed: true })
  assert.equal(executor.task.state, 'failed')
  assert.match(executor.task.result, /invalid 3 times/)
})

test('任务串行：有任务在跑时不能开新规划；bt_abort_task 放弃规划 / 任务', () => {
  const { bridge, executor } = setup()
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: 'A' })
  assert.match(bridge.startPlanning({ sessionId: 's1', instruction: 'B' }).error, /还在等 bt_submit_tree/)
  assert.deepEqual(bridge.abort({ sessionId: 's1', reason: '不做了' }), { ok: true, cancelled: 'plan', requestId: plan.requestId, taskId: plan.taskId })

  const plan2 = bridge.startPlanning({ sessionId: 's1', instruction: 'C' })
  bridge.submitTree({ sessionId: 's1', requestId: plan2.requestId, tree: OUTLINE })
  assert.match(bridge.startPlanning({ sessionId: 's1', instruction: 'D' }).error, /还在 running/)
  assert.match(bridge.abort({ sessionId: 's2', reason: 'x' }).error, /另一个会话/)
  assert.equal(bridge.abort({ sessionId: 's1', reason: '换个任务' }).cancelled, 'task')
  assert.equal(executor.task.state, 'failed')
  assert.equal(bridge.startPlanning({ sessionId: 's1', instruction: 'D' }).ok, true)
})

test('路由 task handler 的回合内规划：不 followup，直接绑定本回合', () => {
  const { bridge, delivered, bound } = setup()
  const res = bridge.startPlanning({ sessionId: 's1', instruction: '做一把木镐', turn: 7 })
  assert.equal(res.ok, true)
  assert.equal(delivered.length, 0)
  assert.match(res.text, /规划请求 p1/)
  assert.deepEqual(bound, [{ sessionId: 's1', turn: 7, tools: REQUEST_TOOLS.plan }])
  assert.equal(bridge.onPreStep({ sessionId: 's1', turn: 7, step: 2, messages: [] }).requestId, 'p1')
  assert.equal(bridge.onPreStep({ sessionId: 's1', turn: 8, step: 1, messages: [{ source: { kind: 'user' } }] }), null)
})

test('会话找不到 / 被关掉：任务立即失败（§7.2 审阅点 6）', async () => {
  const lost = setup({ deliverOk: false })
  assert.match(lost.bridge.startPlanning({ sessionId: 'gone', instruction: 'x' }).error, /找不到会话/)
  assert.equal(lost.bridge.planning, null)

  const { bridge, executor, delivered } = setup()
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: 'x' })
  bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: OUTLINE })
  await runUntil(executor, () => executor.task.state === 'suspended')
  assert.equal(delivered.length, 2)
  bridge.onSessionClosed('s1')
  assert.equal(executor.task.state, 'failed')
  assert.match(executor.task.result, /closed/)
})

test('代码草稿：不合法的草稿计入不合法次数；库里的子树胶囊不能引用草稿', () => {
  const { bridge, library, sandbox, registry } = setup()
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: 'x' })
  const res = bridge.submitTree({
    sessionId: 's1', requestId: plan.requestId, tree: OUTLINE,
    code: { broken: { signature: { inputs: {}, outputs: { a: { type: 'int' } } }, body: 'function main( {' } }
  })
  assert.equal(res.ok, false)
  assert.match(res.errors[0], /^code\.broken: /)
  assert.equal(res.attemptsLeft, 2)

  assert.equal(bridge.writeDrafts(DOUBLE).length, 0)
  const saved = saveCapsule({ library, sandbox, registry }, 'trees', {
    name: 'uses-draft', signature: { inputs: {} },
    body: { compute: 'task/double', params: { n: 1 } }
  })
  assert.equal(saved.ok, false)
  assert.match(saved.errors[0], /cannot reference a task draft/)
})

test('提示词：所有模板的变量都填得上', () => {
  assert.throws(() => renderTemplate('{{x}}', {}), /missing variable "x"/)
  for (const name of ['identity', 'authoring']) assert.ok(prompts.system[name].length > 200)
  assert.doesNotThrow(() => renderTemplate(prompts.requests.reminder, { requestId: 'r1', submitTool: 't', attemptsLeft: 1 }))
  assert.doesNotThrow(() => renderTemplate(prompts.requests.task_end, { taskId: 't', state: 'done', goal: 'g', result: 'r' }))
})

test('I13：产出树的回合不准入读状态 / 查数据的工具；展开请求里小值给值、大块只给形状（2026-11-13）；bt_view 只给形状', async () => {
  // 产出树的回合（规划 / 展开 / 修复）三个都不给；不产出树的复盘 / 整理回合给 nbt_query、json_query（只读），mod_query 不给（2026-12-01）
  for (const [type, tools] of Object.entries(REQUEST_TOOLS)) {
    const review = type === 'reflect' || type === 'curate'
    assert.equal(tools.includes('mod_query'), false, `${type} mod_query`)
    for (const name of ['nbt_query', 'json_query']) assert.equal(tools.includes(name), review, `${type} ${name}`)
  }
  const { bridge, executor, delivered } = setup()
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '搬原木' })
  const blackboard = { 'log.slot': { slot: 36, item: 'minecraft:oak_log' }, 'log.cells': Array.from({ length: 40 }, (_, i) => [i, i + 1]), 'log.found': true }
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: { seq: '搬', do: [{ expand: '把 $log.slot 的原木放进箱子' }] }, blackboard }).ok, true)
  await runUntil(executor, () => executor.task.state === 'suspended')

  const text = delivered.at(-1).text
  assert.match(text, /^log\.slot = \{"slot":36,"item":"minecraft:oak_log"\}$/m)
  assert.match(text, /^log\.found = true$/m)
  assert.match(text, /^log\.cells: list\(40\) of list\(2\) of int（\d+ 字节，只给形状）$/m)
  assert.doesNotMatch(text, /\[0,1\]/, '大块数据不出现')
  // \b：任务 id 里的时间戳（如 …123644…）会含 "36"，只查独立的值
  assert.doesNotMatch(bridge.view().task.blackboard, /\b36\b|oak_log/)
})

test('写死值检查（2026-11-13）：展开 / 补丁里抄了本请求给出的值 → 通过但带警告、记事件；任务参数与小值不算', async () => {
  const { bridge, executor, delivered } = setup()
  const events = []
  executor.on('event', (e) => events.push(e))
  const MAKE = {
    mk: {
      signature: { outputs: { item: { type: 'string' }, n: { type: 'int' }, mode: { type: 'string' } } },
      body: 'function main() { return { item: "minecraft:white_wool", n: 27, mode: "short" } }'
    }
  }
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '做床' })
  claim(bridge, delivered, 1)
  const tree = { seq: '做', do: [{ compute: 'task/mk' }, { expand: '接着做' }] }
  assert.equal(bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree, code: MAKE, blackboard: { target: 'minecraft:magenta_bed' } }).ok, true)
  await runUntil(executor, () => executor.task.state === 'suspended')
  const expand = claim(bridge, delivered, 2)
  const cmp = (key, value) => ({ cond: 'blackboard/compare', params: { key, op: '==', value } })
  const res = bridge.submitExpansion({ sessionId: 's1', requestId: expand.requestId, subtree: { seq: '比', do: [
    cmp('item', 'minecraft:white_wool'), cmp('n', 27), cmp('target', 'minecraft:magenta_bed'), cmp('mode', 'short')
  ] } })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.warnings.length, 2, JSON.stringify(res.warnings))
  assert.match(res.warnings[0], /^n1\.2\.1\.1\.params\.value = "minecraft:white_wool" is the same as 黑板 item, a value of this run/)
  assert.match(res.warnings[1], /^n1\.2\.1\.2\.params\.value = 27 is the same as 黑板 n/)
  assert.deepEqual(events.find((e) => e.event === 'literal/warning').hits.map((h) => h.value), ['minecraft:white_wool', 27])
})

test('回合出错（如模型返回坏 JSON）：计一次不合法，发重试消息开新回合；用完 → 作废 / 任务失败', async () => {
  const { bridge, executor, delivered } = setup()
  assert.equal(bridge.onTurnError({ sessionId: 's1', turn: 9, error: new Error('x') }), null, '没绑定请求的回合不管')
  assert.equal(isTransientError(new Error('DeepSeek Messages stream ended before message_stop')), true)
  assert.equal(isTransientError({ message: 'The operation was aborted due to timeout' }), true)
  assert.equal(isTransientError({ message: '503 Service Unavailable' }), true)
  assert.equal(isTransientError({ message: 'DeepSeek Messages stream: tool input is invalid JSON', code: 'MALFORMED_RESPONSE' }), false, '坏 JSON 是模型交了坏东西')
  assert.equal(isTransientError({ message: 'turn cancelled: training stopped (/bt train stop)' }), false)
  assert.equal(isTransientError('boom'), false)

  const MALFORMED = { message: 'DeepSeek Messages stream: tool input is invalid JSON', code: 'MALFORMED_RESPONSE' }
  assert.equal(isMalformedError(MALFORMED), true)
  assert.equal(isMalformedError(new Error('DeepSeek Messages stream ended before message_stop')), false)

  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '做点什么' })
  claim(bridge, delivered, 1)
  // 坏工具参数 JSON（代码草稿单独提交设计方案 D4）：前 2 次不计次，用完照常计次
  const first = bridge.onTurnError({ sessionId: 's1', turn: 1, error: MALFORMED })
  assert.equal(first.retry.source.requestId, plan.requestId)
  assert.equal(first.retry.source.reason, 'retry')
  assert.match(first.retry.text, /tool input is invalid JSON/)
  assert.match(first.retry.text, /不是合法 JSON，不算不合法尝试（这类重试还剩 1 次）/)
  assert.match(first.retry.text, /出错那一步的工具调用都没有执行.*已经写下的代码草稿还在：（没有）/s)
  assert.doesNotMatch(first.retry.text, /写短|expand/, '不教写法')
  assert.equal(bridge.onTurnStopping({ sessionId: 's1', turn: 1 }), null, '出错的回合已解绑，之后的 turn-stopping 不重复计数')
  bridge.onPreStep({ sessionId: 's1', turn: 50, step: 1, messages: [{ source: first.retry.source }] })
  assert.match(bridge.onTurnError({ sessionId: 's1', turn: 50, error: MALFORMED }).retry.text, /这类重试还剩 0 次/)
  bridge.onPreStep({ sessionId: 's1', turn: 51, step: 1, messages: [{ source: first.retry.source }] })
  assert.match(bridge.onTurnError({ sessionId: 's1', turn: 51, error: MALFORMED }).retry.text, /算作一次不合法尝试，还剩 2 次/)
  assert.deepEqual([bridge.requests.get(plan.requestId).malformedTurns, bridge.requests.get(plan.requestId).invalidAttempts], [3, 1])

  // API / 网络故障：不算不合法尝试，另有 5 次重试；用完之后照常计次
  let t = 100
  for (let i = 1; i <= 5; i++) {
    bridge.onPreStep({ sessionId: 's1', turn: t, step: 1, messages: [{ source: first.retry.source }] })
    const r = bridge.onTurnError({ sessionId: 's1', turn: t++, error: new Error('DeepSeek Messages stream ended before message_stop') })
    assert.match(r.retry.text, new RegExp(`不算不合法尝试（这类重试还剩 ${5 - i} 次）`))
  }
  bridge.onPreStep({ sessionId: 's1', turn: t, step: 1, messages: [{ source: first.retry.source }] })
  assert.match(bridge.onTurnError({ sessionId: 's1', turn: t, error: new Error('DeepSeek Messages stream ended before message_stop') }).retry.text, /算作一次不合法尝试，还剩 1 次/)
  bridge.requests.get(plan.requestId).invalidAttempts = 1

  // 重试消息开的新回合按来源重新绑定
  assert.equal(bridge.onPreStep({ sessionId: 's1', turn: 2, step: 1, messages: [{ source: first.retry.source }] }).requestId, plan.requestId)
  assert.ok(bridge.onTurnError({ sessionId: 's1', turn: 2, error: 'boom' }).retry)
  bridge.onPreStep({ sessionId: 's1', turn: 3, step: 1, messages: [{ source: first.retry.source }] })
  assert.deepEqual(bridge.onTurnError({ sessionId: 's1', turn: 3, error: 'boom' }), { failed: true })
  assert.equal(bridge.planning, null, '规划作废，不再挡住新任务')
  assert.equal(bridge.startPlanning({ sessionId: 's1', instruction: '新任务' }).ok, true)

  // expand 请求出错 → 记在执行器的在飞请求上
  const plan2 = bridge.planning
  bridge.submitTree({ sessionId: 's1', requestId: plan2, tree: OUTLINE })
  await runUntil(executor, () => executor.task.state === 'suspended')
  const turn = 10
  bridge.onPreStep({ sessionId: 's1', turn, step: 1, messages: [{ source: delivered.at(-1).source }] })
  assert.match(bridge.onTurnError({ sessionId: 's1', turn, error: 'boom' }).retry.text, /bt_submit_expansion/)
  assert.equal(executor.task.pending.invalidAttempts, 1)
})

// ── 提示词与校验器不漂移（2026-10-28）──────────────────────────────────────
// task-20261027130758-2 的 step 4：编写规则写着 writes 可用 "."（整个结果），运行时也支持，
// 校验器却只对 Compute 拒绝，白耗一次不合法额度。下面两条测试保证"提示词里说可以的写法，提交时真的能过"。

/** 提示词里所有 ```json 代码块（system/ 与 skills/）。 */
function promptJsonBlocks() {
  const dir = fileURLToPath(new URL('../prompts', import.meta.url))
  const blocks = []
  for (const sub of ['system', 'skills']) {
    for (const file of fs.readdirSync(path.join(dir, sub)).filter((f) => f.endsWith('.md'))) {
      const text = fs.readFileSync(path.join(dir, sub, file), 'utf8')
      for (const match of text.matchAll(/```json\r?\n([\s\S]*?)```/g)) blocks.push({ file: `${sub}/${file}`, source: match[1] })
    }
  }
  return blocks
}

test('提示词里的示例提交（带 tree 的 JSON 块）走真实提交路径都能通过', () => {
  const submissions = []
  for (const { file, source } of promptJsonBlocks()) {
    let value
    try {
      value = JSON.parse(source)
    } catch (error) {
      // 不是 JSON 的块只能是写法示意（如 fast_author 的 <条件> 占位），不能是提交示例
      assert.ok(!/"tree"\s*:/.test(source), `${file}: 示例提交不是合法 JSON：${error.message}`)
      continue
    }
    if (value?.tree) submissions.push({ file, value })
  }
  assert.ok(submissions.length >= 1, '至少 authoring.md 里有一个示例提交')
  for (const { file, value } of submissions) {
    const { bridge } = setup()
    const plan = bridge.startPlanning({ sessionId: 's1', instruction: 'x' })
    const res = bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: value.tree, code: value.code })
    assert.equal(res.ok, true, `${file} 的示例提交被拒：\n${(res.errors ?? []).join('\n')}`)
  }
})

test('编写规则里 writes 的每种写法都能通过校验（authoring.md「黑板」一条）', () => {
  const { bridge } = setup()
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: 'x' })
  const code = {
    stats: {
      signature: { inputs: {}, outputs: { total: { type: 'int' }, best: { type: 'object' } } },
      body: 'function main() { return { total: 3, best: { slot: 9, item: "oak_log" } } }'
    }
  }
  const tree = {
    seq: 'writes 的写法',
    do: [
      // "." = 整个结果，之后用 $键.字段 读
      { compute: 'task/stats', writes: { 'all.stats': '.' } },
      { cond: 'blackboard/compare', params: { key: 'all.stats.total', op: '>=', value: 1 } },
      // 输出名 / 输出里的路径
      { compute: 'task/stats', writes: { 'w.total': 'total', 'w.slot': 'best.slot' } },
      { cond: 'blackboard/compare', params: { key: 'w.slot', op: '>=', value: 0 } },
      // 不写 writes = 每个输出写进同名键
      { compute: 'task/stats' },
      { cond: 'blackboard/has', params: { key: 'best' } },
      { expand: '继续' }
    ]
  }
  const res = bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree, code })
  assert.equal(res.ok, true, (res.errors ?? []).join('\n'))
})

test('回归 task-20261027130758-2 step 4：Compute 的 writes 写 "." 被接受，运行时写进整个结果', async () => {
  const { bridge, executor } = setup()
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '合成一个工作台' })
  const res = bridge.submitTree({
    sessionId: 's1', requestId: plan.requestId,
    tree: {
      seq: '准备材料',
      do: [
        { compute: 'task/plan-materials', name: '算木板缺口', writes: { 'craft.plan': '.' } },
        { cond: 'blackboard/compare', params: { key: 'craft.plan.planksNeeded', op: '==', value: 4 } },
        { expand: '按 $craft.plan 凑木板' }
      ]
    },
    code: {
      'plan-materials': {
        signature: { inputs: {}, outputs: { ok: { type: 'bool' }, planksNeeded: { type: 'int' } } },
        body: 'function main() { return { ok: true, planksNeeded: 4 } }'
      }
    }
  })
  assert.equal(res.ok, true, (res.errors ?? []).join('\n'))
  await runUntil(executor, () => executor.task?.blackboard?.has?.('craft.plan') || executor.task?.state !== 'running')
  const value = executor.task.blackboard.get('craft.plan')
  assert.deepEqual(value, { ok: true, planksNeeded: 4 })
})

test('bt_write_code：给自己的规划 / 展开 / 修复请求单独写草稿；写错不计次；树、展开都能引用；回合出错后草稿还在、重试消息列出来（代码草稿单独提交设计方案 D1–D5）', async () => {
  const { bridge, executor, delivered } = setup()
  for (const type of ['plan', 'expand', 'recover', 'escalate', 'failed', 'died']) assert.ok(REQUEST_TOOLS[type].includes('bt_write_code'), type)
  for (const type of ['reflect', 'curate']) assert.ok(!REQUEST_TOOLS[type].includes('bt_write_code'), type)

  const SIG = { inputs: { n: { type: 'int' } }, outputs: { double: { type: 'int' } } }
  assert.match(bridge.writeCode({ sessionId: 's1', requestId: 'p9', name: 'double', signature: SIG, body: 'function main(p) { return { double: p.n * 2 } }' }).error, /没有请求 p9/)
  const plan = bridge.startPlanning({ sessionId: 's1', instruction: '算 42' })
  claim(bridge, delivered, 1)
  assert.match(bridge.writeCode({ sessionId: 's2', requestId: plan.requestId, name: 'double', signature: SIG, body: 'function main(p) { return { double: p.n * 2 } }' }).error, /属于另一个会话/)

  const broken = bridge.writeCode({ sessionId: 's1', requestId: plan.requestId, name: 'double', signature: SIG, body: 'function main( {' })
  assert.equal(broken.ok, false)
  assert.ok(broken.errors.length > 0)
  assert.equal(bridge.requests.get(plan.requestId).invalidAttempts, 0, '写错不计次')

  const wrote = bridge.writeCode({ sessionId: 's1', requestId: plan.requestId, name: 'double', signature: SIG, body: 'function main(p) { return { double: p.n * 2 } }', description: '乘 2' })
  assert.equal(wrote.ok, true, JSON.stringify(wrote))
  assert.match(wrote.ref, /^task\/double@[0-9a-f]+$/)

  // 回合出错：草稿还在，重试消息列出来
  const retry = bridge.onTurnError({ sessionId: 's1', turn: 1, error: { message: 'DeepSeek Messages stream: tool input is invalid JSON', code: 'MALFORMED_RESPONSE' } })
  assert.ok(retry.retry.text.includes(`已经写下的代码草稿还在：\`${wrote.ref}\``), retry.retry.text)
  bridge.onPreStep({ sessionId: 's1', turn: 2, step: 1, messages: [{ source: retry.retry.source }] })

  // 树不带 code 字段，直接引用单独写好的草稿；展开里也能引用
  const good = bridge.submitTree({ sessionId: 's1', requestId: plan.requestId, tree: OUTLINE })
  assert.equal(good.ok, true, JSON.stringify(good))
  await runUntil(executor, () => executor.task.state === 'suspended')
  const expandReq = delivered.at(-1).source.requestId
  bridge.onPreStep({ sessionId: 's1', turn: 3, step: 1, messages: [{ source: delivered.at(-1).source }] })
  assert.equal(bridge.writeCode({ sessionId: 's1', requestId: expandReq, name: 'double', signature: SIG, body: 'function main(p) { return { double: p.n + p.n } }' }).ok, true, '展开回合也能写，同名重写 = 新版本')
  const expanded = bridge.submitExpansion({ sessionId: 's1', requestId: expandReq, subtree: EXPANSION })
  assert.equal(expanded.ok, true, JSON.stringify(expanded))
  await runUntil(executor, () => executor.task.state !== 'running')
  assert.equal(executor.task.blackboard.get('calc.double'), 42)
  assert.deepEqual([bridge.requests.get(plan.requestId).draftWrites, bridge.requests.get(expandReq).draftWrites], [1, 1])
  assert.match(bridge.writeCode({ sessionId: 's1', requestId: expandReq, name: 'x', signature: SIG, body: 'function main() { return { double: 0 } }' }).error, /已经回答过/)
})


test('坏工具参数定位（坏工具参数定位设计方案 Q3）：坏 JSON 的重试消息在错误后面带上出错位置那一段；别的出错不带', () => {
  const { bridge, delivered } = setup()
  const MALFORMED = { message: 'DeepSeek Messages stream: tool input is invalid JSON', code: 'MALFORMED_RESPONSE' }
  const toolInput = { detail: '出错的是这条消息里的第 1 个工具调用 `bt_submit_tree`（共 1 个）。\n\n', summary: 'in bt_submit_tree at line 1 column 8 (13 chars)' }
  bridge.startPlanning({ sessionId: 's1', instruction: '做点什么' })
  claim(bridge, delivered, 1)
  const first = bridge.onTurnError({ sessionId: 's1', turn: 1, error: MALFORMED, toolInput })
  assert.ok(first.retry.text.includes('tool input is invalid JSON\n```\n\n出错的是这条消息里的第 1 个工具调用 `bt_submit_tree`（共 1 个）。\n\n请重新用'), first.retry.text)
  bridge.onPreStep({ sessionId: 's1', turn: 2, step: 1, messages: [{ source: first.retry.source }] })
  const other = bridge.onTurnError({ sessionId: 's1', turn: 2, error: new Error('boom'), toolInput })
  assert.ok(other.retry.text.includes('boom\n```\n\n请重新用'), other.retry.text)
  assert.doesNotMatch(other.retry.text, /出错的是这条消息里/)
})
