/**
 * 逐 tick 移动记录（docs/陆地寻路训练场设计方案.md 第五稿 Q22）：bt_inspect 的 what=motion。
 *
 * 数据来自 mod 的 arena/finish（land.motion），训练器写成 <runtime>/training/motion/<taskId>.json：
 *   { taskId, arena, startMs（本轮开始的 epoch 毫秒）, rows: [[tick, ms（本轮开始后）, x, y, z, yaw, flags, keys]], moments: [{ tick, what }],
 *     course?: { start, points, goal, passed, started, reached } }（题目的点和判定 tick，2026-11-30 起写；之前的文件补写过）
 * flags：1 在地上、2 疾跑、4 同一个服务器 tick 里先收到的移动包位置（《陆地判定按移动包设计方案》J2：这种行 tick 相同、排在这个 tick 那一行前面）
 * 这里只做查询：不给范围 = 概览（范围、时刻的尺子、按键变化表、事件 tick）；给 from / to = 逐 tick 的行。不做分析。
 * 有 course 时（2026-11-30）每行多 leg / dist / off / aim 四列：拿题目自带的"上一个点 → 这一段的目标点"连线当尺子量（只量不管，
 * 不是要求的路线）；概览的事件 tick 多两类按这把尺子量出来的事：每段离连线最远的时刻、离目标点最近却没到达之后又远离的时刻。
 * 第七稿（陆地寻路方案 Q22 末尾）：off 量到线段（越过两端按到端点的距离），和 mod 判偏离是同一个量；路线题（course 带 width）
 * 这把尺子就是判定用的路线，说明照此写。
 * 每行写成一个空格分隔的字符串：bt_inspect 按缩进 JSON 输出，数组会一个元素占一行。
 */
import fs from 'node:fs'

/** 一次最多给多少 tick（5 秒） */
export const MOTION_MAX_TICKS = 100
/** 概览里的按键变化表最多几条 */
export const MOTION_MAX_KEY_CHANGES = 200
/** motion 的输出上限（bt_inspect 其余是 8000）：100 行约 6–7 KB，带 leg / dist / off / aim 四列约 11 KB */
export const MOTION_MAX_BYTES = 14000

/** 按键位 → 命令名（mod 的 keyBits：1 前进 2 后退 4 左 8 右 16 跳 32 潜行 64 疾跑） */
const KEY_NAMES = [[1, 'up'], [2, 'down'], [4, 'left'], [8, 'right'], [16, 'jump'], [32, 'sneak'], [64, 'sprint']]

/** 没按键 → '-' */
export function keysText(bits) {
  return KEY_NAMES.filter(([bit]) => bits & bit).map(([, name]) => name).join('+') || '-'
}

export const MOTION_COLUMNS = 'tick ms x y z v yaw ground sprinting extra keys'
export const MOTION_COURSE_COLUMNS = `${MOTION_COLUMNS} leg dist off aim`
/** 离目标点最近之后又远离多少格才算"远离"（之前"在靠近"也要先近这么多）：格子的半宽 */
export const MOTION_RECEDE = 0.5

const MS_TASK = 'ms：从本任务的 task/start 事件起算的毫秒数，和 bt_inspect events 里的 at 减去 task/start 的 at 是同一把尺子'
const MS_ROUND = 'ms：从本轮训练开始起算的毫秒数（这次对不上 task/start 的时刻）'
const NOTES = [
  'v：水平速度（格/秒），用这一行和上一行的位置差算（每一行是一次移动；同一 tick 的两行之间按一步算）；第一行没有上一行，写 -',
  'ground：1 在地上、0 不在；sprinting：1 游戏里处于疾跑状态；keys：按着的键，用命令名写（up / down / left / right / jump / sneak / sprint），多个用 + 连，没按写 -',
  '每行是服务器看到的位置：每个服务器 tick 结束时一行；客户端和服务器的 tick 不严格同步，偶尔一个服务器 tick 里会收到两个客户端 tick 的移动，先收到的那个位置另占一行，extra 写 1（tick 相同，排在前面），下一个 tick 可能没有新位置（v 为 0）。训练场判经过、到达看的是这里的每一行'
]

const COURSE_NOTES = [
  'leg：这一行属于第几段（第 k 段 = 从上一个点（第 1 段从起点）走向第 k 个要经过的点，最后一段走向终点；按"按顺序经过"的 tick 分段，到达终点之后写 -）',
  'dist：离这一段目标点（格心）的水平距离（格）',
  'off：离这一段线段（上一个点的格心 → 这一段目标点的格心，第 1 段从起点算）的水平距离（格），越过线段两端时按到端点的距离；正 = 在前进方向的左边、负 = 右边',
  'aim：yaw 减去"从这一行的位置指向这一段目标点"的方位（度，-180–180），正 = 朝向偏在目标的右边（yaw 越大越往右转）、负 = 偏在左边；离目标点很近时这个方位变化很快'
]

/** 路线题（第七稿）：course 带走廊半宽，这把尺子就是判定用的路线 */
const isRoute = (course) => typeof course?.width === 'number'
const routeNote = (course) => (isRoute(course) ? [`路线题：这些段就是判定用的路线，|off| 超过走廊半宽 ${course.width} 格就是偏离（训练场的判定按同一个距离，换段按"到达这一段的末端"）`] : [])

/** 题目自带的分段尺子：[{ leg, label, from: [x, z], to: [x, z] }]；没有 course → null */
export function legsOf(course) {
  if (!course || !Array.isArray(course.start) || !Array.isArray(course.goal)) return null
  const points = Array.isArray(course.points) ? course.points : []
  const targets = [...points, course.goal]
  return targets.map((p, i) => {
    const prev = i === 0 ? course.start : points[i - 1]
    return { leg: i + 1, label: i < points.length ? `第 ${i + 1} 点` : '终点', from: [prev[0], prev[2]], to: [p[0], p[2]] }
  })
}

/** 这一 tick 在第几段（下标）：前面的点都按顺序经过了、而且是在这一 tick 之前；到达终点之后 → -1 */
function legIndexAt(course, legs, tick) {
  const passed = Array.isArray(course.passed) ? course.passed : []
  let i = 0
  while (i < legs.length - 1 && typeof passed[i] === 'number' && passed[i] < tick) i++
  if (i === legs.length - 1 && typeof course.reached === 'number' && course.reached < tick) return -1
  return i
}

const angleDiff = (a, b) => ((((a - b + 180) % 360) + 360) % 360) - 180

/** 一行相对这一段尺子的量：{ dist, off, aim }（连线长度为 0 时 off 为 null，正在目标点上时 aim 为 null） */
export function legMeasure(leg, x, z, yaw) {
  const [tx, tz] = leg.to
  const dist = Math.hypot(tx - x, tz - z)
  const lx = tx - leg.from[0]
  const lz = tz - leg.from[1]
  const len = Math.hypot(lx, lz)
  // 到线段的距离（第七稿）：投影落在线段上取垂直距离，越过两端取到端点的距离；正负号按在前进方向的左右
  let off = null
  if (len > 0) {
    const cross = (x - tx) * (lz / len) - (z - tz) * (lx / len)
    const u = ((x - leg.from[0]) * lx + (z - leg.from[1]) * lz) / (len * len)
    if (u >= 0 && u <= 1) off = cross
    else {
      const [ex, ez] = u < 0 ? leg.from : leg.to
      const d = Math.hypot(x - ex, z - ez)
      off = cross >= 0 ? d : -d
    }
  }
  // 游戏里 yaw 0 = +z、90 = -x：方位 = atan2(-dx, dz)
  const bearing = (Math.atan2(-(tx - x), tz - z) * 180) / Math.PI
  return { dist, off, aim: dist > 0 ? angleDiff(yaw, bearing) : null }
}

const signed = (v, digits) => (v === null ? '-' : `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`)

/** 按尺子量出来的事件 tick：每段离连线最远、离目标点最近却没到达之后又远离（开始移动之前的行不算） */
export function courseMoments(data) {
  const legs = legsOf(data.course)
  if (!legs) return []
  const started = typeof data.course.started === 'number' ? data.course.started : -Infinity
  const byLeg = legs.map(() => [])
  for (const row of data.rows) {
    if (row[0] < started) continue
    const i = legIndexAt(data.course, legs, row[0])
    if (i >= 0) byLeg[i].push({ tick: row[0], ...legMeasure(legs[i], row[2], row[4], row[5]) })
  }
  const out = []
  legs.forEach((leg, i) => {
    const rows = byLeg[i]
    if (!rows.length) return
    let far = null
    for (const r of rows) if (r.off !== null && (!far || Math.abs(r.off) > Math.abs(far.off))) far = r
    if (far) out.push({ tick: far.tick, what: `第 ${leg.leg} 段（往${leg.label}）离连线最远：横偏 ${signed(far.off, 2)} 格，离${leg.label} ${far.dist.toFixed(2)} 格` })
    // 先近了至少 MOTION_RECEDE 格（在靠近），到最近之后又远了至少 MOTION_RECEDE 格 = 一次"最近却没到达"
    let approaching = false
    let high = rows[0].dist
    let low = null
    for (const r of rows) {
      if (!approaching) {
        high = Math.max(high, r.dist)
        if (r.dist <= high - MOTION_RECEDE) {
          approaching = true
          low = r
        }
      } else if (r.dist < low.dist) low = r
      else if (r.dist >= low.dist + MOTION_RECEDE) {
        out.push({ tick: low.tick, what: `离${leg.label}最近 ${low.dist.toFixed(2)} 格但没到达（横偏 ${signed(low.off, 2)} 格），之后又远离了 ${MOTION_RECEDE} 格以上` })
        approaching = false
        high = r.dist
        low = null
      }
    }
  })
  return out
}

/** @returns {object|null} 文件不在 / 读不了 → null */
export function loadMotion(file) {
  if (!file || !fs.existsSync(file)) return null
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(data?.rows) && data.rows.length ? data : null
  } catch {
    return null
  }
}

/** 目录用：{ from, to, rows } */
export function motionSummary(data) {
  if (!data?.rows?.length) return null
  return { from: data.rows[0][0], to: data.rows[data.rows.length - 1][0], rows: data.rows.length }
}

/**
 * @param {object} data       loadMotion 的结果
 * @param {object} args       { from?, to? }（tick）
 * @param {object} options    { taskStartMs }：本任务 task/start 的时刻（epoch 毫秒）；没有 = ms 按本轮开始算
 * @returns {{ ok: true, what: 'motion', value } | { ok: false, error }}
 */
export function queryMotion(data, args = {}, { taskStartMs = null } = {}) {
  const rows = data.rows
  const aligned = typeof taskStartMs === 'number' && typeof data.startMs === 'number'
  const offset = aligned ? data.startMs - taskStartMs : 0
  const legs = legsOf(data.course)
  const notes = [aligned ? MS_TASK : MS_ROUND, ...NOTES, ...(legs ? [...COURSE_NOTES, ...routeNote(data.course)] : [])]
  const first = rows[0][0]
  const last = rows[rows.length - 1][0]
  const hasFrom = args.from !== undefined && args.from !== null
  const hasTo = args.to !== undefined && args.to !== null
  if (!hasFrom && !hasTo) {
    const changes = []
    let prev = null
    for (const row of rows) {
      const keys = row[7] ?? 0
      if (keys !== prev) changes.push(`${row[0]} ${row[1] + offset} ${keysText(keys)}`)
      prev = keys
    }
    return {
      ok: true,
      what: 'motion',
      value: {
        ticks: { from: first, to: last },
        rows: rows.length,
        ...(aligned ? { taskStart: new Date(taskStartMs).toISOString() } : {}),
        keyChanges: {
          columns: 'tick ms keys',
          total: changes.length,
          rows: changes.slice(0, MOTION_MAX_KEY_CHANGES),
          ...(changes.length > MOTION_MAX_KEY_CHANGES ? { note: `只列前 ${MOTION_MAX_KEY_CHANGES} 条，后面的按 tick 范围查` } : {})
        },
        ...(legs ? { legs: legs.map((l) => `${l.leg}：(${l.from[0]}, ${l.from[1]}) → ${l.label} (${l.to[0]}, ${l.to[1]})`) } : {}),
        moments: [...(data.moments ?? []), ...courseMoments(data)].sort((a, b) => a.tick - b.tick).map((m) => `${m.tick} ${m.what}`),
        usage: `给 from / to（tick）查逐 tick 的行，一次最多 ${MOTION_MAX_TICKS} tick；行的列是 ${legs ? MOTION_COURSE_COLUMNS : MOTION_COLUMNS}`,
        notes: [
          notes[0],
          'keys：按着的键，用命令名写（up / down / left / right / jump / sneak / sprint），多个用 + 连，没按写 -',
          ...(legs
            ? [
                `legs：每一段的线段（x, z），第 k 段从上一个点（第 1 段从起点）的格心到这一段目标点的格心。${isRoute(data.course) ? `这就是判定用的路线：离当前段超过走廊半宽 ${data.course.width} 格就是偏离` : '连线只是量偏差的尺子，不是要求走的路线'}；逐 tick 的行里 off = 离这条线段的距离、aim = 朝向和"指向目标点"方位的差`,
                `事件里的"离连线最远""最近却没到达"是拿这把尺子量的：离连线最远 = 这一段（开始移动以后）|off| 最大的那一行；最近却没到达 = 先靠近了 ${MOTION_RECEDE} 格以上、到最近之后又远离了 ${MOTION_RECEDE} 格以上，那个最近的 tick${isRoute(data.course) ? '；"偏离路线""回到路线"是训练场按走廊判出来的' : ''}`
              ]
            : [])
        ]
      }
    }
  }
  const from = hasFrom ? Number(args.from) : null
  const to = hasTo ? Number(args.to) : null
  if ((hasFrom && !Number.isInteger(from)) || (hasTo && !Number.isInteger(to))) return { ok: false, error: 'from / to 要是整数 tick' }
  const lo = hasFrom ? from : to - MOTION_MAX_TICKS + 1
  const want = hasTo ? to : from + MOTION_MAX_TICKS - 1
  if (want < lo) return { ok: false, error: `to（${want}）小于 from（${lo}）` }
  if (want < first || lo > last) return { ok: false, error: `记录覆盖 tick ${first}–${last}，${lo}–${want} 不在里面` }
  const hi = Math.min(want, lo + MOTION_MAX_TICKS - 1)
  const out = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const tick = row[0]
    if (tick < lo) continue
    if (tick > hi) break
    const prev = i > 0 ? rows[i - 1] : null
    // 同一 tick 的两行（extra 行在前）之间按一步算
    const dt = prev ? Math.max(1, tick - prev[0]) : 0
    const v = prev ? (Math.hypot(row[2] - prev[2], row[4] - prev[4]) / dt * 20).toFixed(2) : '-'
    const flags = row[6] ?? 0
    let line = `${tick} ${row[1] + offset} ${row[2]} ${row[3]} ${row[4]} ${v} ${row[5]} ${flags & 1 ? 1 : 0} ${flags & 2 ? 1 : 0} ${flags & 4 ? 1 : 0} ${keysText(row[7] ?? 0)}`
    if (legs) {
      const li = legIndexAt(data.course, legs, tick)
      if (li < 0) line += ' - - - -'
      else {
        const m = legMeasure(legs[li], row[2], row[4], row[5])
        line += ` ${li + 1} ${m.dist.toFixed(2)} ${signed(m.off, 2)} ${signed(m.aim, 1)}`
      }
    }
    out.push(line)
  }
  const more = hi < want && hi < last
  return {
    ok: true,
    what: 'motion',
    value: {
      columns: legs ? MOTION_COURSE_COLUMNS : MOTION_COLUMNS,
      rows: out,
      ...(more ? { next: `一次最多 ${MOTION_MAX_TICKS} tick，后面从 from=${hi + 1} 接着查` } : {}),
      notes
    }
  }
}
