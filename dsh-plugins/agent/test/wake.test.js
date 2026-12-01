// 执行器即时推进（《执行器即时推进设计方案》E1–E5）
import test from 'node:test'
import assert from 'node:assert/strict'
import { FakeMod } from './fake_mod.js'
import { makeRuntime } from './helpers.js'
import { normalizeConfig } from '../src/config.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// 心跳设成 1 s：测试时间内只靠唤醒推进
const SLOW_BEAT = 1000

/** 一串 6 个按键动作（每个都是异步叶子） */
const keyChain = { seq: 's', do: [
  { act: 'key/up', params: { pressed: true } },
  { act: 'key/sprint', params: { pressed: true } },
  { act: 'key/sneak', params: { pressed: true } },
  { act: 'key/sneak', params: { pressed: false } },
  { act: 'key/sprint', params: { pressed: false } },
  { act: 'key/up', params: { pressed: false } }
] }

async function runFor(config, tree, ms) {
  const { executor, events } = makeRuntime({ mod: new FakeMod(), config: { tickMs: SLOW_BEAT, ...config } })
  executor.start()
  try {
    executor.startTask({ tree })
    executor.tick() // 第一次推进（任务开始）
    await sleep(ms)
    return { executor, events, state: executor.task.state }
  } finally {
    executor.stop()
  }
}

test('E1：start() 之后异步叶子完成就推进，一串动作在一次心跳内跑完', async () => {
  const { state, events } = await runFor({}, keyChain, 150)
  assert.equal(state, 'done', '心跳 1 s，150 ms 内只能靠唤醒跑完')
  const exits = events.filter((e) => e.event === 'node' && e.phase === 'exit' && e.type === 'Action')
  assert.equal(exits.length, 6)
})

test('E5：wakeOnSettle: false 时回到纯心跳推进', async () => {
  const { state } = await runFor({ wakeOnSettle: false }, keyChain, 150)
  assert.equal(state, 'running', '没有唤醒，第一个动作要等下一次心跳才算完')
})

test('E2：Repeat 每轮只让出一次事件循环；循环体里有异步叶子时照样一轮接一轮', async () => {
  const tree = { repeat: 'r', n: 10, do: { act: 'key/jump', params: { pressed: false } } }
  const { state, events } = await runFor({}, tree, 200)
  assert.equal(state, 'done')
  assert.equal(events.filter((e) => e.event === 'node' && e.phase === 'exit' && e.type === 'Action').length, 10)
})

test('ForEach 每项之间、Retry 不等间隔的重试之间都不等心跳（2026-11-30）', async () => {
  const each = { forEach: '$l', as: 'i', do: { act: 'key/jump', params: { pressed: false } } }
  const { executor: e1, events: ev1 } = makeRuntime({ mod: new FakeMod(), config: { tickMs: SLOW_BEAT } })
  e1.start()
  try {
    e1.startTask({ tree: each, blackboard: { l: [1, 2, 3, 4, 5, 6, 7, 8] } })
    e1.tick()
    await sleep(200)
    assert.equal(e1.task.state, 'done', '心跳 1 s，200 ms 内只能靠唤醒走完 8 项')
    assert.equal(ev1.filter((e) => e.event === 'node' && e.phase === 'exit' && e.type === 'Action').length, 8)
  } finally {
    e1.stop()
  }

  // 每次都失败：重试 4 次 = 共 5 次尝试，每次重试都靠唤醒接上
  const retry = { retry: 4, do: { seq: 'try', do: [{ act: 'key/jump', params: { pressed: false } }, { cond: 'blackboard/has', params: { key: 'never' } }] } }
  const { executor: e2, events: ev2 } = makeRuntime({ mod: new FakeMod(), config: { tickMs: SLOW_BEAT } })
  e2.start()
  try {
    e2.startTask({ tree: retry })
    e2.tick()
    await sleep(200)
    assert.equal(ev2.filter((e) => e.event === 'node' && e.phase === 'exit' && e.type === 'Action').length, 5, '心跳 1 s，200 ms 内只能靠唤醒重试')
    assert.equal(ev2.some((e) => e.event === 'node' && e.phase === 'exit' && e.type === 'Retry' && e.status === 'FAILURE'), true)
  } finally {
    e2.stop()
  }
})

test('E3：同步循环体受唤醒上限约束，到上限就等心跳，不忙转', async () => {
  const tree = { repeat: 'r', n: 500, do: { cond: 'blackboard/has', params: { key: 'k' } } }
  const { executor, events } = makeRuntime({ mod: new FakeMod(), config: { tickMs: SLOW_BEAT, wakeMaxPerBeat: 20 } })
  executor.start()
  try {
    executor.startTask({ tree, blackboard: { k: 1 } })
    executor.tick()
    await sleep(100)
    const rounds = events.filter((e) => e.event === 'node' && e.phase === 'exit' && e.type === 'Condition').length
    assert.equal(executor.task.state, 'running')
    assert.ok(rounds >= 20 && rounds <= 22, `一次心跳内只推进到上限附近（实际 ${rounds} 轮）`)
    assert.equal(executor.wakes, 20)
    executor.beat()
    assert.equal(executor.wakes <= 1, true, '心跳清零计数')
  } finally {
    executor.stop()
  }
})

test('没有 start()（测试里手动 tick）时不唤醒；插件配置校验 wakeOnSettle / wakeMaxPerBeat', async () => {
  const { executor } = makeRuntime({ mod: new FakeMod() })
  executor.startTask({ tree: keyChain })
  executor.tick()
  await sleep(50)
  assert.equal(executor.task.state, 'running', '手动 tick 的时序不变')
  assert.equal(executor.wakes, 0)

  const config = normalizeConfig({ logger: null })
  assert.deepEqual([config.wakeOnSettle, config.wakeMaxPerBeat], [true, 50])
  assert.throws(() => normalizeConfig({ logger: null, wakeOnSettle: 'yes' }), /wakeOnSettle/)
  assert.throws(() => normalizeConfig({ logger: null, wakeMaxPerBeat: 0 }), /wakeMaxPerBeat/)
})
