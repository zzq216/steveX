/**
 * 成本画像（任务历史与复盘评估设计方案 H1）：从一个任务的事件流算出这次的树花了多少、花在哪。
 *
 * 只陈述事实，不下结论：哪里该改由复盘里的 agent 判断（H2、H3）。
 *
 * - 纯执行时间 execMs：任务处于 running 的累计时长（task/state 事件），扣掉等展开 / 修补回合（suspended）与暂停
 * - mod 调用：叶子节点退出事件里的 calls { actions, reads }（一次读 N 个来源记 N 次）——agent 写的树自己发出的动作与读取。
 *   执行器的观察读取（calls.observe，Steps / Action 前后的快照）与等稳定读取（calls.settle）单列，不算进 modCalls：
 *   成本画像用来衡量 agent 的树，执行器的证据设施不是它的成本（2026-11-13）。
 *   之前的事件没有 calls.observe，Steps / Action 的 reads 当时就是观察读取（expect 额外要的来源极少），按观察读取算
 * - 节点 / 胶囊的耗时按"运行时钟"算：只计 running 期间，所以等 LLM 回合的时间不会算到外层节点头上
 * - 节点 / 胶囊的调用次数含子树：叶子退出时，计入当时所有已进入、尚未退出的节点
 * - calls（候选评估证据补充设计方案 E3）：任务树自己的调用点（节点 id 不带 "/"）调胶囊时传的实参（退出事件的 args，
 *   执行器在进入时按调用方黑板解析）。胶囊内部的调用不收：那些参数是胶囊版本的一部分，哈希已经定了
 */

const TERMINAL = ['done', 'failed']
/** 执行器请求类型 → 中文 */
const WAIT_TEXT = { expand: '展开', recover: '修补', escalate: '修补', failed: '修补', died: '修补' }

const at = (record) => Date.parse(record.at)

/**
 * @param {object[]} events  一个任务的事件（executor 'event' 的记录，按发生顺序）
 * @param {{ top?: number, repeatMin?: number }} [options]
 * @returns {object|null}  没有 task/start → null
 */
export function buildProfile(events, { top = 10, repeatMin = 3 } = {}) {
  const start = events.find((e) => e.event === 'task/start')
  if (!start) return null
  const startedAt = at(start)
  const end = events.find((e) => e.event === 'task/done' || e.event === 'task/failed')
  const lastAt = end ? at(end) : Math.max(...events.map(at).filter(Number.isFinite))

  // 状态区间 → 运行时钟
  const intervals = [] // { from, to, state }
  let state = 'running'
  let since = startedAt
  for (const e of events) {
    if (e.event !== 'task/state' || e.state === state) continue
    const t = at(e)
    intervals.push({ from: since, to: t, state })
    state = e.state
    since = t
    if (TERMINAL.includes(state)) break
  }
  if (!TERMINAL.includes(state)) intervals.push({ from: since, to: lastAt, state })
  const runningUntil = (t) => {
    let sum = 0
    for (const iv of intervals) {
      if (iv.state !== 'running' || iv.from >= t) continue
      sum += Math.min(iv.to, t) - iv.from
    }
    return sum
  }
  const sumState = (s) => intervals.filter((iv) => iv.state === s).reduce((n, iv) => n + (iv.to - iv.from), 0)
  const hasStates = events.some((e) => e.event === 'task/state')
  let execMs = sumState('running')
  let waitMs = sumState('suspended')
  const pausedMs = sumState('paused')

  // 每个执行器请求等了多久：从 request 到下一次回到 running（或结束）
  const waits = {}
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (e.event !== 'request') continue
    const kind = WAIT_TEXT[e.type] ?? e.type
    const back = events.slice(i + 1).find((x) => (x.event === 'task/state' && (x.state === 'running' || TERMINAL.includes(x.state))) || x.event === 'task/done' || x.event === 'task/failed')
    const ms = (back ? at(back) : lastAt) - at(e)
    waits[kind] ??= { count: 0, ms: 0 }
    waits[kind].count++
    waits[kind].ms += ms
  }

  // 早期的事件流没有 task/state：等待时间按请求算，执行时间 = 总时长 − 等待（运行时钟退化成墙钟）
  if (!hasStates) {
    waitMs = Object.values(waits).reduce((n, w) => n + w.ms, 0)
    execMs = Math.max(0, lastAt - startedAt - waitMs)
  }

  // 节点：进入 / 退出配对；叶子的调用计入所有在场的节点
  const open = [] // { id, enterRun }
  const nodes = new Map() // id → { id, name, type, ref, runs, modCalls, ms }
  const capsules = new Map() // ref → { ref, runs, modCalls, ms }
  const callSites = new Map() // id|ref|args → { id, ref, args, runs }
  let actions = 0
  let reads = 0
  let observeReads = 0
  let settleReads = 0
  let nodeRuns = 0
  for (const e of events) {
    if (e.event !== 'node') continue
    if (e.phase === 'enter') {
      open.push({ id: e.id, enterRun: runningUntil(at(e)), calls: 0 })
      continue
    }
    if (e.phase !== 'exit') continue
    nodeRuns++
    const calls = splitCalls(e)
    const own = calls.actions + calls.reads
    actions += calls.actions
    reads += calls.reads
    observeReads += calls.observe
    settleReads += calls.settle
    if (own) for (const o of open) o.calls += own
    const index = open.findLastIndex((o) => o.id === e.id)
    const frame = index >= 0 ? open.splice(index, 1)[0] : { enterRun: runningUntil(at(e)), calls: own }
    const ms = Math.max(0, runningUntil(at(e)) - frame.enterRun)
    const node = nodes.get(e.id) ?? { id: e.id, name: e.name ?? null, type: e.type, ref: e.ref ?? null, runs: 0, modCalls: 0, ms: 0 }
    node.runs++
    node.modCalls += frame.calls
    node.ms += ms
    nodes.set(e.id, node)
    if (e.ref) {
      const cap = capsules.get(e.ref) ?? { ref: e.ref, runs: 0, modCalls: 0, ms: 0 }
      cap.runs++
      cap.modCalls += frame.calls
      cap.ms += ms
      capsules.set(e.ref, cap)
      if (!e.id.includes('/') && e.args !== undefined) {
        const key = `${e.id}|${e.ref}|${JSON.stringify(e.args)}`
        const call = callSites.get(key) ?? { id: e.id, ref: e.ref, args: e.args, runs: 0 }
        call.runs++
        callSites.set(key, call)
      }
    }
  }
  const modCalls = actions + reads
  const share = (row) => ({ ...row, callShare: modCalls ? row.modCalls / modCalls : 0, timeShare: execMs ? Math.min(1, row.ms / execMs) : 0 })
  const byCost = (a, b) => b.modCalls - a.modCalls || b.ms - a.ms
  const capsuleRows = [...capsules.values()].sort(byCost).map(share)
  const nodeRows = [...nodes.values()].sort(byCost).map(share)
  // 重复：同一个胶囊被调用 ≥ repeatMin 次；没有胶囊的循环体（同一个节点 id 跑了多次）也算
  const repeats = [
    ...capsuleRows.filter((c) => c.runs >= repeatMin).map((c) => ({ kind: 'capsule', key: c.ref, ...c })),
    // 胶囊内部的节点（id 带 "/"）算在胶囊头上，不重复列
    ...nodeRows.filter((n) => !n.ref && !n.id.includes('/') && n.runs >= repeatMin && n.type !== 'Condition').map((n) => ({ kind: 'node', key: n.id, ...n }))
  ].sort(byCost).slice(0, 5)

  return {
    taskId: start.taskId ?? null,
    outcome: end ? end.event.slice('task/'.length) : null,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: lastAt - startedAt,
    execMs, waitMs, pausedMs, waits,
    modCalls, actions, reads, observeReads, settleReads, nodeRuns,
    capsules: capsuleRows.slice(0, top),
    nodes: nodeRows.slice(0, top),
    repeats,
    calls: [...callSites.values()].slice(0, MAX_CALLS),
    ...(callSites.size > MAX_CALLS ? { callsMore: callSites.size - MAX_CALLS } : {})
  }
}

/** 调用点 × 实参最多列几种（循环里按黑板变量调的，每轮实参都不同） */
const MAX_CALLS = 12

/** 实参指纹 → 一行文字：{brakeRadius: 0.7, targets: #44608f8e}；解析失败的是 null */
function argsText(args) {
  if (args === null) return '（实参解析失败）'
  const entries = Object.entries(args ?? {})
  return `{${entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ')}}`
}

/**
 * 调用点的实参（E3），一行一个："n1.2 → trees/x@h：{…}"；给成本画像和"和参考过的同类任务比"用。
 * 旧记录的画像没有 calls → null（调用方写"这条记录没有记参数"）；记了但没调胶囊 → []。
 */
export function callLines(profile) {
  if (!profile || !Array.isArray(profile.calls)) return null
  const lines = profile.calls.map((c) => `${c.id} → ${c.ref}：${argsText(c.args)}${c.runs > 1 ? `（${c.runs} 次）` : ''}`)
  if (profile.callsMore) lines.push(`…另有 ${profile.callsMore} 种调用点 × 实参`)
  return lines
}

const OBSERVED_LEAVES = ['Steps', 'Action']

/** 一条退出事件的调用拆分：树自己的动作 / 读取，执行器的观察 / 等稳定读取。旧事件没有 calls.observe 时按文件头的规则换算。 */
export function splitCalls(e) {
  const c = e.calls ?? {}
  const legacy = c.observe === undefined && OBSERVED_LEAVES.includes(e.type)
  return {
    actions: c.actions ?? 0,
    reads: legacy ? 0 : c.reads ?? 0,
    observe: legacy ? c.reads ?? 0 : c.observe ?? 0,
    settle: c.settle ?? 0
  }
}

const sec = (ms) => `${(ms / 1000).toFixed(1)} s`
const pct = (x) => `${Math.round(x * 100)}%`

/** 给复盘请求 / task_get 看的文本。 */
export function formatProfile(profile) {
  if (!profile) return '（没有这个任务的执行事件，算不出成本画像）'
  const waits = Object.entries(profile.waits).map(([kind, w]) => `${kind} ${w.count} 次 ${sec(w.ms)}`).join('、')
  const lines = [
    `总计：执行 ${sec(profile.execMs)}（不含等 LLM 回合 ${sec(profile.waitMs)}${waits ? `：${waits}` : ''}${profile.pausedMs ? `；暂停 ${sec(profile.pausedMs)}` : ''}），` +
      `mod 调用 ${profile.modCalls} 次（树发出的：动作 ${profile.actions} / 读取 ${profile.reads}），节点执行 ${profile.nodeRuns} 次` +
      (profile.observeReads || profile.settleReads
        ? `；另有执行器的观察读取 ${profile.observeReads ?? 0} 次、等稳定读取 ${profile.settleReads ?? 0} 次（动作前后留证据，不算进上面的调用数，也不由树决定）`
        : '')
  ]
  if (profile.capsules.length) {
    lines.push(`按胶囊（前 ${profile.capsules.length}，按 mod 调用排；调用与耗时含子树）：`)
    for (const c of profile.capsules) lines.push(`  ${c.ref}  ${c.runs} 次  调用 ${c.modCalls}（${pct(c.callShare)}）  ${sec(c.ms)}（${pct(c.timeShare)}）`)
  }
  const calls = callLines(profile)
  if (calls?.length) {
    lines.push('这次的树调用胶囊时传的参数（调用点 → 胶囊：实参；列表 / 长文本只给指纹）：')
    for (const line of calls) lines.push(`  ${line}`)
  }
  if (profile.nodes.length) {
    lines.push(`按节点（前 ${profile.nodes.length}）：`)
    for (const n of profile.nodes) lines.push(`  ${n.id}  ${n.type}${n.name ? ` "${n.name}"` : ''}${n.ref ? ` ${n.ref}` : ''}  ${n.runs} 次  调用 ${n.modCalls}（${pct(n.callShare)}）  ${sec(n.ms)}（${pct(n.timeShare)}）`)
  }
  if (profile.repeats.length) {
    lines.push('重复执行：')
    for (const r of profile.repeats) lines.push(`  ${r.key} 执行 ${r.runs} 次，占 mod 调用 ${pct(r.callShare)}、执行时间 ${pct(r.timeShare)}`)
  }
  return lines.join('\n')
}
