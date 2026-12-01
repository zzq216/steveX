import test from 'node:test'
import assert from 'node:assert/strict'

import { FakeMod, allRecipes } from './fake_mod.js'
import { buildReflectDirectory, renderReflectDirectory } from '../src/bt/evidence.js'
import { makeRuntime, runUntil } from './helpers.js'
import { blackboardView, renderExpansionContext } from '../src/llm/bridge.js'
import { normalizeConfig } from '../src/config.js'
import { GameState } from '../src/game/state.js'

// ── ForEach ─────────────────────────────────────────────────────────────────

test('ForEach：逐项写进 as / indexAs；Steps 用 "$item" 作整个 params、用 "$item.slot" 取字段', async () => {
  const mod = new FakeMod()
  const { executor } = makeRuntime({ mod })
  executor.startTask({
    blackboard: { plan: [{ slot: 2 }, { slot: 5 }, { slot: 7 }] },
    tree: { forEach: '$plan', as: 'item', indexAs: 'i', do: { steps: '选格', do: [['key/hotbar', '$item'], ['key/hotbar', { slot: '$item.slot' }]] } }
  })
  await runUntil(executor, () => executor.task.state === 'done')
  assert.deepEqual(mod.calls.filter(([m]) => m === 'key/hotbar').map(([, p]) => p.slot), [2, 2, 5, 5, 7, 7])
  assert.equal(executor.task.blackboard.get('i'), 2)
})

test('ForEach：被打断后从同一项重来（下标不动），空列表直接 SUCCESS，非列表 FAILURE', async () => {
  const mod = new FakeMod()
  const { executor, game } = makeRuntime({ mod })
  executor.loadFastTree({ match: 'm', arms: [
    { when: { cond: 'code/test.air-below', read: ['player'], params: { value: 100 } }, then: { steps: '跳', do: [['key/jump', { pressed: true }], ['key/jump', { pressed: false }]] } }
  ] })
  const answer = () => {
    const pending = executor.task?.pending
    if (pending?.type === 'recover') executor.submitPatch(pending.requestId, [])
    return game.pollOnce()
  }
  executor.startTask({
    blackboard: { plan: [1, 2, 3] },
    tree: { forEach: '$plan', as: 'n', do: { steps: '走', do: [['key/hotbar', { slot: '$n' }], ['key/up', { pressed: true }], ['wait', 30], ['key/up', { pressed: false }]] } }
  })
  await runUntil(executor, () => mod.calls.filter(([m]) => m === 'key/hotbar').length === 2, { beforeTick: answer })
  mod.air = 10
  await runUntil(executor, () => executor.episode !== null, { beforeTick: answer })
  mod.air = 300
  await runUntil(executor, () => executor.task.state === 'done', { beforeTick: answer })
  assert.deepEqual(mod.calls.filter(([m]) => m === 'key/hotbar').map(([, p]) => p.slot), [1, 2, 2, 3], '第 2 项重跑，第 1 项没有')

  const empty = makeRuntime()
  empty.executor.startTask({ blackboard: { plan: [] }, tree: { forEach: '$plan', as: 'x', do: { act: 'key/hotbar', params: { slot: 0 } } } })
  await runUntil(empty.executor, () => empty.executor.task.state === 'done')

  const notList = makeRuntime()
  notList.executor.startTask({ blackboard: { plan: 3 }, tree: { forEach: '$plan', as: 'x', do: { act: 'key/hotbar', params: { slot: 0 } } } })
  await runUntil(notList.executor, () => notList.executor.task.state === 'suspended')
  assert.match(notList.executor.task.root.lastError, /is not a list/)
})

// ── Compute ─────────────────────────────────────────────────────────────────

const doubler = {
  folder: 'code',
  name: 'test.double',
  signature: { inputs: { xs: { type: 'list', item: 'number', required: true } }, outputs: { doubled: { type: 'list' }, total: { type: 'number' } } },
  body: 'function main(p) { const doubled = p.xs.map((x) => x * 2); return { doubled, total: doubled.reduce((a, b) => a + b, 0) } }'
}

test('Compute：缺省把每个输出写进同名键；writes 可以改名、取路径；输入输出都按 signature 校验', async () => {
  const { executor } = makeRuntime({ capsules: [doubler] })
  executor.startTask({ blackboard: { nums: [1, 2] }, tree: { seq: 's', do: [
    { compute: 'code/test.double', params: { xs: '$nums' } },
    { compute: 'code/test.double', params: { xs: '$doubled' }, writes: { quad: 'doubled', first: 'doubled.0' } }
  ] } })
  await runUntil(executor, () => executor.task.state === 'done')
  const bb = executor.task.blackboard
  assert.deepEqual([bb.get('doubled'), bb.get('total'), bb.get('quad'), bb.get('first')], [[2, 4], 6, [4, 8], 4])

  const wrong = makeRuntime({ capsules: [doubler] })
  wrong.executor.startTask({ blackboard: { nums: 'oops' }, tree: { compute: 'code/test.double', params: { xs: '$nums' } } })
  await runUntil(wrong.executor, () => wrong.executor.task.state === 'suspended')
  assert.match(wrong.executor.task.root.lastError, /param "xs" must be list/)

  assert.throws(
    () => makeRuntime({ capsules: [doubler] }).executor.startTask({ tree: { compute: 'code/test.double', params: { xs: [1] }, writes: { x: 'nope' } } }),
    /writes\["x"\] must be one of the outputs/
  )
  assert.throws(
    () => makeRuntime().executor.startTask({ tree: { compute: 'code/test.has-item', params: { item: 'x' } } }),
    /is a condition/
  )
})

test('Compute 的 read：状态作为第二个参数进沙箱，不进黑板', async () => {
  const counter = {
    folder: 'code', name: 'test.count-stacks',
    signature: { outputs: { stacks: { type: 'int' } } },
    body: 'function main(p, state) { return { stacks: state.inventory.slots.length } }'
  }
  const { executor } = makeRuntime({ mod: new FakeMod({ inventory: { 0: ['dirt', 1], 9: ['stone', 3] } }), capsules: [counter] })
  executor.startTask({ tree: { compute: 'code/test.count-stacks', read: ['inventory'] } })
  await runUntil(executor, () => executor.task.state === 'done')
  assert.deepEqual(executor.task.blackboard.snapshot(), { stacks: 2 })
})

test('没声明 read 的状态源：代码一读就报错，不静默当成 undefined（task-20261027130758-2）', async () => {
  const menuOpen = {
    folder: 'code', name: 'test.menu-open',
    signature: { inputs: { expected: { type: 'string', required: true } }, returns: 'bool' },
    body: "function main(p, state) { var c = state.container || {}; return (c.type || 'none') === p.expected }"
  }
  const onlyParams = {
    folder: 'code', name: 'test.flag',
    signature: { inputs: { flag: { type: 'bool', required: true } }, returns: 'bool' },
    body: 'function main(p) { return p.flag === true }'
  }

  // read: [] 的界面判断：原来恒判"已关"（expected none → 真）；现在节点失败，错误点名缺的 read
  const { executor } = makeRuntime({ capsules: [menuOpen, onlyParams] })
  const failures = []
  executor.on('request', (r) => { if (r.type === 'failed') failures.push(r.evidence.error) })
  executor.startTask({ tree: { cond: 'code/test.menu-open', read: [], params: { expected: 'none' } } })
  await runUntil(executor, () => failures.length > 0 || executor.task.state === 'done')
  assert.equal(executor.task.state === 'done', false, '不能再误判成立')
  assert.match(failures[0], /state\.container is not read by this node: add "container"/)

  // 声明了 read → 照常判断；只用 params 的条件不读状态，read: [] 不受影响
  const ok = makeRuntime({ capsules: [menuOpen, onlyParams] }).executor
  ok.startTask({ tree: { seq: 't', do: [
    { cond: 'code/test.menu-open', read: ['container'], params: { expected: 'none' } },
    { cond: 'code/test.flag', read: [], params: { flag: true } }
  ] } })
  await runUntil(ok, () => ok.task.state === 'done')

  // Compute 同理：没 read 时读 state.inventory 报错
  const counter = {
    folder: 'code', name: 'test.count-unread',
    signature: { outputs: { stacks: { type: 'int' } } },
    body: 'function main(p, state) { return { stacks: state.inventory.slots.length } }'
  }
  const c = makeRuntime({ capsules: [counter] }).executor
  const cFailures = []
  c.on('request', (r) => { if (r.type === 'failed') cFailures.push(r.evidence.error) })
  c.startTask({ tree: { compute: 'code/test.count-unread' } })
  await runUntil(c, () => cFailures.length > 0 || c.task.state === 'done')
  assert.match(cFailures[0], /state\.inventory is not read by this node/)
})

// ── JSON 查询 ───────────────────────────────────────────────────────────────

test('core.json.query：树里查配方；参数只许字面量；白名单在装载期就拦下', { skip: allRecipes().length === 0 && 'data/recipes.json 未生成' }, async () => {
  const { executor } = makeRuntime()
  executor.startTask({ tree: { compute: 'code/core.json.query', params: {
    path: 'recipes', records: 'recipes', filters: { result: 'minecraft:stick' }, fields: ['type', 'pattern', 'count'], limit: 2
  }, writes: { recipe: 'result.0', matched: 'matchedCount' } } })
  await runUntil(executor, () => executor.task.state === 'done')
  assert.deepEqual(executor.task.blackboard.get('recipe'), { type: 'shaped', pattern: ['#', '#'], count: 4 })

  const bad = (params) => () => makeRuntime().executor.startTask({ blackboard: { p: 'recipes' }, tree: { compute: 'code/core.json.query', params } })
  assert.throws(bad({ path: '../secret.json', fields: ['a'] }), /unknown json source "\.\."/)
  assert.throws(bad({ path: 'recipes/../x.json', fields: ['a'] }), /segment "\.\." is not allowed/)
  assert.throws(bad({ path: 'nope', fields: ['a'] }), /unknown json source "nope"/)
  assert.throws(bad({ path: '$p', fields: ['a'] }), /must be a literal/)
  assert.throws(bad({ path: 'recipes' }), /missing required param "fields"/)
})

// ── SubTree ─────────────────────────────────────────────────────────────────

const pressTwice = {
  folder: 'trees',
  name: 'test.press-twice',
  signature: { inputs: { slot: { type: 'int', required: true } }, outputs: { pressed: { type: 'int' } } },
  body: { seq: '按两下', do: [
    { act: 'key/hotbar', params: { slot: '$slot' }, writes: { pressed: '+1' } },
    { act: 'key/hotbar', params: { slot: '$slot' }, writes: { pressed: '+1', scratch: '.' } }
  ] }
}

test('SubTree：实例帧装形参与内部变量，退出时只把 outputs 拷回；内部节点 id = 调用点/胶囊内 id', async () => {
  const mod = new FakeMod()
  const { executor } = makeRuntime({ mod, capsules: [pressTwice] })
  executor.startTask({ blackboard: { target: 6 }, tree: { seq: 's', do: [
    { use: 'trees/test.press-twice', params: { slot: '$target' } },
    { cond: 'blackboard/compare', params: { key: 'pressed', op: '==', value: 2 } }
  ] } })
  await runUntil(executor, () => executor.task.state === 'done')
  assert.deepEqual(mod.calls.filter(([m]) => m === 'key/hotbar').map(([, p]) => p.slot), [6, 6])
  assert.deepEqual(executor.task.blackboard.snapshot(), { target: 6, pressed: 2 }, 'scratch / slot 留在实例帧里，没有漏出来')
  assert.ok(executor.task.byId.has('n1.1/c.1'))
  assert.match(executor.task.spec.children[0].ref, /^trees\/test\.press-twice@/)
})

test('SubTree：退出时实例帧留一份在任务上，bt_inspect blackboard 给 id 能看到子树里的中间值；复盘目录列出子树黑板', async () => {
  const { executor } = makeRuntime({ capsules: [pressTwice] })
  executor.startTask({ blackboard: { target: 6 }, tree: { seq: 's', do: [{ use: 'trees/test.press-twice', params: { slot: '$target' } }] } })
  await runUntil(executor, () => executor.task.state === 'done')
  const task = executor.task
  const top = await executor.inspect({ what: 'blackboard', keys: ['scratch'] }, { reflect: true })
  assert.deepEqual(top.value.missing, ['scratch'])
  assert.match(top.value.subtreeFrames, /n1\.1 \(trees\/test\.press-twice@\w+: slot, pressed, scratch\)/, '任务帧里没有时指向子树黑板')
  const inner = await executor.inspect({ what: 'blackboard', id: 'n1.1', keys: ['scratch', 'slot', 'pressed'] }, { reflect: true })
  assert.equal(inner.ok, true, JSON.stringify(inner))
  assert.deepEqual(inner.value.values, { scratch: { status: 'ok' }, slot: 6, pressed: 2 }, 'scratch = 第二次按键的返回值')
  assert.equal(inner.value.frame.status, 'SUCCESS')
  assert.match((await executor.inspect({ what: 'blackboard', id: 'n9' }, { reflect: true })).error, /no subtree frame for "n9".*kept: n1\.1/)
  const dir = renderReflectDirectory(buildReflectDirectory(task))
  assert.match(dir, /子树黑板（退出时的值，bt_inspect what=blackboard 加 id=<节点>）：n1\.1（trees\/test\.press-twice@\w+）：slot · pressed · scratch/)
  assert.deepEqual(task.blackboard.snapshot(), { target: 6, pressed: 2 }, '任务帧照旧只拿到 outputs')
})

test('SubTree：胶囊里的叶子失败、原地重试时接回同一个实例帧（前面节点写的键还在，前面的动作不重跑）', async () => {
  const markThenSlot = {
    folder: 'trees',
    name: 'test.mark-then-slot',
    signature: { inputs: {}, outputs: {} },
    body: { seq: '先记一个键再用它', do: [
      { act: 'key/hotbar', params: { slot: 1 }, writes: { n: '+1' } },
      { act: 'container/slot', params: { slot: '$n' } } // 没开界面：假 mod 报错
    ] }
  }
  const mod = new FakeMod()
  const { executor, events, requests } = makeRuntime({ mod, capsules: [markThenSlot] })
  executor.startTask({ tree: { seq: 's', do: [{ use: 'trees/test.mark-then-slot' }] } })
  await runUntil(executor, () => executor.task.state === 'suspended')
  assert.equal(events.find((e) => e.event === 'task/retry')?.nodeId, 'n1.1/c.2')
  const exits = events.filter((e) => e.event === 'node' && e.id === 'n1.1/c.2' && e.phase === 'exit')
  assert.equal(exits.length, 2, '失败一次 + 重试一次')
  for (const e of exits) assert.match(e.error, /no menu for screen none/, '重试时还读得到 $n，不是 blackboard has no key "n"')
  assert.match(requests.at(-1).evidence.error, /no menu for screen none/)
  assert.equal(mod.calls.filter(([m]) => m === 'key/hotbar').length, 1, '前面的动作没重跑')
})

test('SubTree：调用点参数按 signature 校验', () => {
  const { executor } = makeRuntime({ capsules: [pressTwice] })
  assert.throws(() => executor.startTask({ tree: { use: 'trees/test.press-twice', params: { slot: 'six' } } }), /param "slot" must be int/)
  assert.throws(() => executor.startTask({ tree: { use: 'trees/test.press-twice' } }), /missing required param "slot"/)
  assert.throws(() => executor.startTask({ tree: { use: 'code/test.double' } }), /SubTree needs a trees\/ ref|no capsule named/)
})

// ── 展开请求的现场（2026-11-13）──────────────────────────────────────────────

const fakePlanner = {
  folder: 'code',
  name: 'test.plan',
  signature: { outputs: { mode: { type: 'string' }, missing: { type: 'list' }, big: { type: 'list' } } },
  body: 'function main() { return { mode: "short", missing: [{ id: "minecraft:white_wool", need: 3 }], big: Array.from({ length: 80 }, (_, i) => i) } }'
}
const modeIsOk = { cond: 'blackboard/compare', name: '守卫：计划可行', params: { key: 'mode', op: '==', value: 'ok' } }
const pickaxeQuery = { compute: 'code/core.json.query', params: { path: 'recipes', records: 'recipes', filters: { result: 'minecraft:wooden_pickaxe' }, fields: ['type', 'pattern'] }, writes: { recipes: 'result' } }

test('展开请求附现场：前面失败的分支停在哪、小值给值、大块数据与记忆世界查询结果只给形状', async () => {
  const { executor, requests } = makeRuntime({ capsules: [fakePlanner] })
  executor.startTask({ tree: { seq: '做', do: [pickaxeQuery, { sel: '路线', do: [
    { seq: '主路线', do: [{ compute: 'code/test.plan' }, modeIsOk] },
    { expand: '兜底' }
  ] }] } })
  await runUntil(executor, () => executor.task.state === 'suspended')
  const req = requests.at(-1)
  assert.equal(req.type, 'expand')
  assert.deepEqual(req.context.failures, [{ arm: { id: 'n1.2.1', name: '主路线' }, at: { id: 'n1.2.1.2', name: '守卫：计划可行', type: 'Condition' }, error: null, frames: [] }])
  assert.deepEqual(req.context.frames, [])
  assert.deepEqual(req.context.hidden, ['recipes'])

  const view = blackboardView(req.blackboard, { hidden: req.context.hidden })
  assert.match(view, /^mode = "short"$/m)
  assert.match(view, /^missing = \[\{"id":"minecraft:white_wool","need":3\}\]$/m)
  assert.match(view, /^big: list\(80\) of int（\d+ 字节，只给形状）$/m)
  assert.match(view, /^recipes: .*（记忆世界查询结果，只给形状）$/m)
  const text = renderExpansionContext(req.context)
  assert.match(text, /## 前面没做成的分支（近的在前）\n\n- n1\.2\.1「主路线」：失败在 n1\.2\.1\.2「守卫：计划可行」（Condition）；错误：（无：条件不成立）/)
  assert.equal(renderExpansionContext({ frames: [], failures: [], hidden: [] }), '', '没有现场就不加段落')
})

test('展开点在库里子树内部：消息给出子树的黑板；展开出来的节点读子树里写的键不被误判成"没有节点写过"', async () => {
  const inner = {
    folder: 'trees',
    name: 'test.plan-then-expand',
    signature: { outputs: {} },
    body: { seq: '子树', do: [{ compute: 'code/test.plan' }, { sel: '路线', do: [modeIsOk, { expand: '兜底' }] }] }
  }
  const { executor, requests } = makeRuntime({ capsules: [fakePlanner, doubler, inner] })
  executor.startTask({ blackboard: { goal: 3 }, tree: { seq: '做', do: [{ use: 'trees/test.plan-then-expand' }] } })
  await runUntil(executor, () => executor.task.state === 'suspended')
  const req = requests.at(-1)
  assert.equal(req.evidence.nodeId, 'n1.1/c.2.2')
  assert.deepEqual(req.context.frames.map((f) => [f.id, Object.keys(f.values).sort()]), [['n1.1', ['big', 'missing', 'mode']]])
  assert.deepEqual(req.blackboard, { goal: 3 }, '任务帧里没有子树的中间值')
  const text = renderExpansionContext(req.context)
  assert.match(text, /## 展开点所在子树的黑板.*\n\nn1\.1（trees\/test\.plan-then-expand@\w+）：\n {2}mode = "short"/)
  assert.match(text, /\n- n1\.1\/c\.2\.1「守卫：计划可行」（Condition）；错误：（无：条件不成立）\n/, '同一个 sel 里排在前面的分支（分支本身就是失败的节点）')

  const res = executor.submitExpansion(req.requestId, { compute: 'code/test.double', params: { xs: '$big' } })
  assert.equal(res.ok, true, JSON.stringify(res))
  await runUntil(executor, () => executor.task.state === 'done')
})

test('前面失败的分支是 use 子树：附上它退出时的黑板（失败原因在里面）；子树里的查询结果仍只给形状', async () => {
  const mainRoute = {
    folder: 'trees',
    name: 'test.main-route',
    signature: { outputs: {} },
    body: { seq: '主路线', do: [pickaxeQuery, { compute: 'code/test.plan' }, modeIsOk] }
  }
  const { executor, requests } = makeRuntime({ capsules: [fakePlanner, mainRoute] })
  executor.startTask({ tree: { sel: '做', do: [{ use: 'trees/test.main-route', name: '主路线' }, { expand: '兜底' }] } })
  await runUntil(executor, () => executor.task.state === 'suspended')
  const req = requests.at(-1)
  const [failure] = req.context.failures
  assert.equal(failure.at.id, 'n1.1/c.3')
  assert.deepEqual(failure.frames.map((f) => f.id), ['n1.1'])
  assert.equal(failure.frames[0].values.mode, 'short')
  assert.ok(req.context.hidden.includes('recipes'), '子树里的查询节点也算')
  const text = renderExpansionContext(req.context)
  assert.match(text, /- n1\.1「主路线」：失败在 n1\.1\/c\.3「守卫：计划可行」（Condition）；错误：（无：条件不成立）\n {2}子树 n1\.1（trees\/test\.main-route@\w+）退出时的黑板：\n/)
  assert.match(text, /^ {4}mode = "short"$/m)
  assert.match(text, /^ {4}recipes: .*（记忆世界查询结果，只给形状）$/m)
})

// ── 可观测性 ────────────────────────────────────────────────────────────────

test('可观测性：每个 Steps / Action 前后的差异进事件日志；expect 不成立 → 失败并附上实际发生的差异', async () => {
  const mod = new FakeMod({ inventory: { 0: ['oak_log', 2] } })
  const { executor, events, requests } = makeRuntime({ mod, config: { observe: { enabled: true } } })
  executor.startTask({ tree: { seq: 's', do: [
    { act: 'key/inventory' },
    { steps: '拿起原木放到第 9 格', do: [['container/slot', { slot: 36 }], ['container/slot', { slot: 9 }]] },
    { act: 'container/close', expect: { cond: 'code/test.has-item', read: ['inventory'], params: { item: 'oak_log', count: 3 } } }
  ] } })
  await runUntil(executor, () => executor.task.state === 'suspended')

  const moved = events.find((e) => e.event === 'observe' && e.id === 'n1.2')
  assert.deepEqual(moved.diff.container.slots, [{ slot: 9, before: '空', after: 'oak_log×2' }, { slot: 36, before: 'oak_log×2', after: '空' }])
  assert.equal(events.find((e) => e.event === 'observe' && e.id === 'n1.1').diff.container.screen, 'none → inventory')

  // 按命令缩小观察来源（2026-11-13）：只有 container/slot 的叶子只读 container；观察读取记 calls.observe，不算树的 reads
  const exitOf = (id) => events.find((e) => e.event === 'node' && e.phase === 'exit' && e.id === id)
  const { actions, reads, observe } = exitOf('n1.2').calls
  assert.deepEqual({ actions, reads, observe }, { actions: 2, reads: 0, observe: 2 }, '点格子：前后各读 container 一次')
  assert.deepEqual(Object.keys(executor.task.snapshots.get('before@n1.2').state), ['container'])
  assert.equal(exitOf('n1.1').calls.observe, 6, '其余命令照旧读 inventory / container / f3')
  assert.deepEqual(Object.keys(executor.task.snapshots.get('before@n1.1').state).sort(), ['container', 'f3', 'inventory'])

  // 第一次：界面被关掉了，但原木还是 2 个；自动重试（§7.5 ①）时界面已经关着，所以什么都没变
  const attempts = events.filter((e) => e.event === 'node' && e.id === 'n1.3' && e.status === 'FAILURE').map((e) => e.error)
  assert.match(attempts[0], /expect 不成立：code\/test\.has-item@[0-9a-f]+ \{"item":"oak_log","count":3\}；实际发生：界面 inventory → none/)
  assert.match(attempts[1], /实际发生：世界状态没有变化/)
  const failed = requests.at(-1)
  assert.equal(failed.type, 'failed')
  assert.equal(failed.evidence.observed.nodeId, 'n1.3')
})

test('可观测性：只有移动按键、视角命令（和 wait）的节点不观察；混进别的命令、没按移动键时只有 wait 的照旧；expect 照样在执行后读（陆地寻路方案 Q21）', async () => {
  const mod = new FakeMod({ inventory: { 0: ['oak_log', 2] } })
  const { executor, events } = makeRuntime({ mod, config: { observe: { enabled: true } } })
  executor.startTask({ tree: { seq: 's', do: [
    { steps: '起跑再松开', do: [['key/up', { pressed: true }], ['key/sprint', { pressed: true }], ['wait', 0], ['key/up', { pressed: false }], ['key/sprint', { pressed: false }]] },
    { act: 'camera/look-at', params: { x: 3, y: 64, z: 5 } },
    { steps: '混进使用键', do: [['key/up', { pressed: true }], ['key/use', { pressed: true }], ['key/use', { pressed: false }], ['key/up', { pressed: false }]] },
    { act: 'key/sneak', params: { pressed: false }, expect: { cond: 'code/test.has-item', read: ['inventory'], params: { item: 'oak_log', count: 2 } } },
    { steps: '只等', do: [['wait', 0]] }
  ] } })
  await runUntil(executor, () => executor.task.state === 'done')

  const exitOf = (id) => events.find((e) => e.event === 'node' && e.phase === 'exit' && e.id === id)
  const observed = (id) => events.some((e) => e.event === 'observe' && e.id === id)
  for (const id of ['n1.1', 'n1.2']) {
    assert.equal(observed(id), false, `${id}：移动按键 / 视角不观察`)
    assert.equal(executor.task.snapshots.get(`before@${id}`), null)
    assert.equal(exitOf(id).calls.observe ?? 0, 0)
    assert.equal(exitOf(id).calls.settle ?? 0, 0)
  }
  assert.equal(exitOf('n1.1').calls.actions, 4)
  assert.equal(observed('n1.3'), true, '混进 key/use 照旧观察')
  assert.equal(exitOf('n1.3').calls.observe, 6)
  assert.equal(observed('n1.4'), false)
  assert.equal(exitOf('n1.4').status, 'SUCCESS', 'expect 要的 inventory 照样读，条件成立')
  assert.equal(exitOf('n1.4').calls.reads, 1)
  assert.equal(observed('n1.5'), true, '没按移动键时，只有 wait 的节点照旧观察（等熔炉之类要看差异）')
})

test('可观测性：按着移动键时只有 wait 的节点不观察（边走边等）；松开后照旧；配置设 null 恢复', async () => {
  const tree = { seq: 's', do: [
    { steps: '起跑', do: [['key/up', { pressed: true }], ['key/sprint', { pressed: true }]] },
    { steps: '跑一段', do: [['wait', 0]] },
    { steps: '停下', do: [['key/up', { pressed: false }], ['key/sprint', { pressed: false }]] },
    { steps: '站着等', do: [['wait', 0]] }
  ] }
  const run = async (config) => {
    const { executor, events, game } = makeRuntime({ mod: new FakeMod(), config })
    executor.startTask({ tree })
    await runUntil(executor, () => executor.task.state === 'done')
    return { observed: (id) => events.some((e) => e.event === 'observe' && e.id === id), events, game }
  }
  const { observed, events, game } = await run({ observe: { enabled: true } })
  assert.equal(observed('n1.2'), false, '按着前进 + 疾跑时的 wait 不观察')
  const exit = events.find((e) => e.event === 'node' && e.phase === 'exit' && e.id === 'n1.2')
  assert.equal(exit.calls?.observe ?? 0, 0)
  assert.equal(exit.calls?.settle ?? 0, 0)
  assert.equal(observed('n1.4'), true, '松开以后的 wait 照旧观察')
  assert.equal(game.movementKeysHeld(), false)

  const { observe } = normalizeConfig({ logger: null, observe: { byCommand: { wait: null } } })
  const restored = await run({ observe: { ...observe, enabled: true } })
  assert.equal(restored.observed('n1.2'), true, 'wait 设成 null：边走边等也观察')
})

test('按住的移动键：经 env 的按下 / 松开记账，key/use 不算，releaseKeys 清掉', async () => {
  const game = new GameState({ mod: new FakeMod() })
  const env = game.env()
  await env.must('key/use', { pressed: true })
  assert.equal(game.movementKeysHeld(), false, 'key/use 不是移动键')
  await env.call('key/up', { pressed: true })
  await env.must('key/sneak', { pressed: true })
  assert.equal(game.movementKeysHeld(), true)
  await env.must('key/up', { pressed: false })
  assert.equal(game.movementKeysHeld(), true, 'key/sneak 还按着')
  await game.releaseKeys()
  assert.equal(game.movementKeysHeld(), false)
})

test('可观测性：插件配置里把某个移动命令设成 null，只恢复它的缺省观察（Q21）', async () => {
  const { observe } = normalizeConfig({ logger: null, observe: { byCommand: { 'key/up': null } } })
  assert.equal(observe.byCommand['key/up'], null)
  assert.deepEqual(observe.byCommand['key/sprint'], [])
  assert.deepEqual(observe.byCommand['container/slot'], ['container'])
  const { executor, events } = makeRuntime({ config: { observe: { ...observe, enabled: true } } })
  executor.startTask({ tree: { seq: 's', do: [{ act: 'key/up', params: { pressed: true } }, { act: 'key/sprint', params: { pressed: true } }] } })
  await runUntil(executor, () => executor.task.state === 'done')
  assert.equal(events.some((e) => e.event === 'observe' && e.id === 'n1.1'), true, 'key/up 恢复观察')
  assert.equal(events.some((e) => e.event === 'observe' && e.id === 'n1.2'), false, 'key/sprint 仍不观察')
})

test('wait 引用黑板值：轮到这一步才取值；按下、等待、松开连着发、不观察；退出事件记下实际等了多少（陆地寻路方案 Q23）', async () => {
  const mod = new FakeMod()
  const { executor, events } = makeRuntime({ mod, config: { observe: { enabled: true } } })
  const order = []
  const call = mod.call.bind(mod)
  mod.call = async (method, params) => { if (method === 'key/up') order.push([method, params?.pressed, Date.now()]); return call(method, params) }
  executor.startTask({ tree: { seq: 's', do: [
    { act: 'key/sneak', params: { pressed: false } },
    { steps: '跑一段', do: [['key/up', { pressed: true }], ['wait', '$leg.ms'], ['key/up', { pressed: false }], ['wait', 5]] }
  ] }, blackboard: { leg: { ms: 60 } } })
  await runUntil(executor, () => executor.task.state === 'done')
  const exit = events.find((e) => e.event === 'node' && e.phase === 'exit' && e.id === 'n1.2')
  assert.equal(exit.status, 'SUCCESS')
  assert.deepEqual(exit.waits, [{ step: 1, ref: '$leg.ms', ms: 60 }], '只记引用的 wait')
  assert.equal(events.some((e) => e.event === 'observe' && e.id === 'n1.2'), false, '移动按键 + wait 不观察（Q21）')
  assert.deepEqual(order.map(([m, p]) => [m, p]), [['key/up', true], ['key/up', false]])
  assert.ok(order[1][2] - order[0][2] >= 55, `按下到松开至少等了约 60 ms（实际 ${order[1][2] - order[0][2]} ms）`)
})

test('wait 引用黑板值：取到负数、超上限、字符串，或键不存在，这一步失败并写明引用和取到的值（Q23）', async () => {
  for (const [value, pattern] of [[-40, /step 0 \(wait\): \$leg\.ms = -40，不是 0–2147483647 的毫秒数/], [2147483648, /= 2147483648，不是/], ['60', /= "60"，不是/]]) {
    const { executor, events } = makeRuntime()
    executor.startTask({ tree: { seq: 's', do: [{ steps: '等', do: [['wait', '$leg.ms']] }] }, blackboard: { 'leg.ms': value } })
    await runUntil(executor, () => executor.task.state !== 'running')
    const failed = events.find((e) => e.event === 'node' && e.phase === 'exit' && e.id === 'n1.1' && e.status === 'FAILURE')
    assert.match(failed.error, pattern, String(value))
  }
  const { executor, events } = makeRuntime()
  executor.startTask({ tree: { seq: 's', do: [{ steps: '等', do: [['wait', '$leg.ms']] }] }, blackboard: { leg: { other: 1 } } })
  await runUntil(executor, () => executor.task.state !== 'running')
  assert.match(events.find((e) => e.event === 'node' && e.phase === 'exit' && e.id === 'n1.1').error, /step 0 \(wait\): blackboard key "leg" has no field "ms"/)
})

test('wait 引用黑板值：上限 2147483647 ms 的等待也能立即中止（Q23，F26）', async () => {
  const { executor, events } = makeRuntime()
  executor.startTask({ tree: { seq: 's', do: [{ steps: '长等', do: [['wait', '$long']] }] }, blackboard: { long: 2147483647 } })
  await runUntil(executor, () => events.some((e) => e.event === 'node' && e.phase === 'enter' && e.id === 'n1.1'))
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(executor.task.state, 'running', '还在等')
  const started = Date.now()
  executor.abortTask('测试中止')
  await runUntil(executor, () => executor.task.state !== 'running', { maxTicks: 200 })
  assert.deepEqual([executor.task.state, executor.task.result], ['failed', '测试中止'], '中止 = 以失败结束，原因写在 result')
  assert.ok(Date.now() - started < 2000)
})

// ── 端到端：agent 自己写的配方解析 + 点击计划 ───────────────────────────────

const planCraft = {
  folder: 'code',
  name: 'test.plan-2x2',
  description: '把一条无序配方摆进背包界面的 2×2 合成格：返回点击列表（测试夹具，代表 agent 训练出来的代码）',
  signature: { inputs: { recipe: { type: 'object', required: true } }, outputs: { clicks: { type: 'list' } } },
  body: `function main(p: { recipe: any }, state: any) {
  const grid = [1, 2, 3, 4]
  const clicks: any[] = []
  p.recipe.ingredients.forEach((options: string[], i: number) => {
    const source = state.container.slots.find((s: any) => s.slot >= 5 && options.includes(s.id))
    if (!source) throw new Error('missing ' + options[0])
    clicks.push({ slot: source.slot, button: 0, clickType: 0 })
    clicks.push({ slot: grid[i], button: 1, clickType: 0 })
    clicks.push({ slot: source.slot, button: 0, clickType: 0 })
  })
  return { clicks }
}`
}

test('端到端：查配方（json 查询）→ 算点击计划（Compute 读界面）→ 逐项点击（ForEach）→ 取产物（expect 校验）',
  { skip: allRecipes().length === 0 && 'data/recipes.json 未生成' }, async () => {
    const mod = new FakeMod({ inventory: { 3: ['oak_log', 2] } })
    const { executor } = makeRuntime({ mod, capsules: [planCraft], config: { observe: { enabled: true } } })
    executor.startTask({ tree: { seq: '原木 → 木板', do: [
      { act: 'key/inventory' },
      { compute: 'code/core.json.query', params: {
        path: 'recipes', records: 'recipes', filters: { result: 'minecraft:oak_planks' }, fields: ['ingredients', 'count'], limit: 1
      }, writes: { recipe: 'result.0' } },
      { compute: 'code/test.plan-2x2', read: ['container'], params: { recipe: '$recipe' } },
      { forEach: '$clicks', as: 'click', do: { steps: '点一下', do: [['container/slot', '$click']] } },
      { act: 'container/slot', params: { slot: 0, clickType: 1 }, expect: { cond: 'code/test.has-item', read: ['inventory'], params: { item: 'oak_planks', count: 4 } } },
      { act: 'container/close' }
    ] } })
    await runUntil(executor, () => executor.task.state === 'done' || executor.task.pending?.type === 'failed')
    assert.equal(executor.task.state, 'done', executor.task.pending ? JSON.stringify(executor.task.pending.evidence) : '')
    assert.equal(mod.count('oak_planks'), 4, '合成格里放了 1 个原木 → 4 块木板')
    assert.equal(mod.count('oak_log'), 1, '另一个原木放回了原处')
  })

test('快照等状态稳定（observe.settle）：动作后服务端结果晚到，"执行后"快照、差异与 expect 都看到稳定后的状态；等待的读取记在 calls.settle', async () => {
  /** 产物格 Shift 点击那种：动作发出后，背包里的变化要再读两次才出现 */
  class LaggyMod extends FakeMod {
    handle(method, p) {
      if (method === 'key/hotbar') {
        this.lag = { readsLeft: 2, apply: () => { this.inv[5] = { id: 'minecraft:stick', count: 32 } } }
        return {}
      }
      if (method === 'inventory' && this.lag && --this.lag.readsLeft <= 0) {
        this.lag.apply()
        this.lag = null
      }
      return super.handle(method, p)
    }
  }
  const tree = { seq: 's', do: [{ act: 'key/hotbar', params: { slot: 1 }, expect: { cond: 'code/test.has-item', read: ['inventory'], params: { item: 'stick', count: 32 } } }] }

  const settled = makeRuntime({ mod: new LaggyMod(), config: { observe: { enabled: true, sources: ['inventory', 'container', 'f3'], settle: { intervalMs: 1, maxReads: 4 } } } })
  settled.executor.startTask({ tree })
  await runUntil(settled.executor, () => settled.executor.task.state === 'done')
  const diff = settled.events.find((e) => e.event === 'observe' && e.id === 'n1.1').diff
  assert.deepEqual(diff.inventory, [{ slot: 5, before: '空', after: 'stick×32' }])
  const exit = settled.events.find((e) => e.event === 'node' && e.id === 'n1.1' && e.phase === 'exit')
  assert.equal(exit.calls.observe, 6, '前后各读 3 个来源，记在执行器的观察读取（2026-11-13）')
  assert.equal(exit.calls.reads, 0, 'expect 要的 inventory 已在观察来源里，不再另读，树自己的读取为 0')
  assert.ok(exit.calls.settle >= 4, '等稳定的读取单独记')

  // 不等（maxReads 0，以前的行为）：expect 读到的是中间状态
  const raw = makeRuntime({ mod: new LaggyMod(), config: { observe: { enabled: true, sources: ['inventory', 'container', 'f3'], settle: { maxReads: 0 } } } })
  raw.executor.startTask({ tree })
  await runUntil(raw.executor, () => raw.executor.task.state !== 'running')
  const first = raw.events.find((e) => e.event === 'node' && e.id === 'n1.1' && e.status === 'FAILURE')
  assert.match(first.error, /expect 不成立/)
})

test('blackboard/compare 的 value 写 "$另一个键"：比较两个黑板值；引用的键不存在 = 不成立（2026-11-30 写进命令说明）', async () => {
  const run = async (value) => {
    const { executor } = makeRuntime()
    executor.startTask({ blackboard: { a: 3, b: 3, c: 4 }, tree: { seq: 's', do: [{ cond: 'blackboard/compare', params: { key: 'a', op: '==', value } }] } })
    await runUntil(executor, () => executor.task.state === 'done' || executor.task.pending?.type === 'failed')
    return executor.task.state === 'done' ? 'done' : 'failed'
  }
  assert.equal(await run('$b'), 'done')
  assert.equal(await run('$c'), 'failed')
  assert.equal(await run(3), 'done')
  const { registry } = makeRuntime()
  assert.match(registry.get('blackboard/compare').description, /value 可以写 "\$另一个键"/)
})
