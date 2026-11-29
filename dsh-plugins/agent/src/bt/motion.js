/**
 * 逐 tick 移动记录（docs/陆地寻路训练场设计方案.md 第五稿 Q22）：bt_inspect 的 what=motion。
 *
 * 数据来自 mod 的 arena/finish（land.motion），训练器写成 <runtime>/training/motion/<taskId>.json：
 *   { taskId, arena, startMs（本轮开始的 epoch 毫秒）, rows: [[tick, ms（本轮开始后）, x, y, z, yaw, flags, keys]], moments: [{ tick, what }] }
 * flags：1 在地上、2 疾跑、4 同一个服务器 tick 里先收到的移动包位置（《陆地判定按移动包设计方案》J2：这种行 tick 相同、排在这个 tick 那一行前面）
 * 这里只做查询：不给范围 = 概览（范围、时刻的尺子、按键变化表、事件 tick）；给 from / to = 逐 tick 的行。不做分析。
 * 每行写成一个空格分隔的字符串：bt_inspect 按缩进 JSON 输出，数组会一个元素占一行。
 */
import fs from 'node:fs'

/** 一次最多给多少 tick（5 秒） */
export const MOTION_MAX_TICKS = 100
/** 概览里的按键变化表最多几条 */
export const MOTION_MAX_KEY_CHANGES = 200
/** motion 的输出上限（bt_inspect 其余是 8000）：100 行约 6–7 KB */
export const MOTION_MAX_BYTES = 12000

/** 按键位 → 命令名（mod 的 keyBits：1 前进 2 后退 4 左 8 右 16 跳 32 潜行 64 疾跑） */
const KEY_NAMES = [[1, 'up'], [2, 'down'], [4, 'left'], [8, 'right'], [16, 'jump'], [32, 'sneak'], [64, 'sprint']]

/** 没按键 → '-' */
export function keysText(bits) {
  return KEY_NAMES.filter(([bit]) => bits & bit).map(([, name]) => name).join('+') || '-'
}

export const MOTION_COLUMNS = 'tick ms x y z v yaw ground sprinting extra keys'

const MS_TASK = 'ms：从本任务的 task/start 事件起算的毫秒数，和 bt_inspect events 里的 at 减去 task/start 的 at 是同一把尺子'
const MS_ROUND = 'ms：从本轮训练开始起算的毫秒数（这次对不上 task/start 的时刻）'
const NOTES = [
  'v：水平速度（格/秒），用这一行和上一行的位置差算（每一行是一次移动；同一 tick 的两行之间按一步算）；第一行没有上一行，写 -',
  'ground：1 在地上、0 不在；sprinting：1 游戏里处于疾跑状态；keys：按着的键，用命令名写（up / down / left / right / jump / sneak / sprint），多个用 + 连，没按写 -',
  '每行是服务器看到的位置：每个服务器 tick 结束时一行；客户端和服务器的 tick 不严格同步，偶尔一个服务器 tick 里会收到两个客户端 tick 的移动，先收到的那个位置另占一行，extra 写 1（tick 相同，排在前面），下一个 tick 可能没有新位置（v 为 0）。训练场判经过、到达看的是这里的每一行'
]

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
  const notes = [aligned ? MS_TASK : MS_ROUND, ...NOTES]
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
        moments: (data.moments ?? []).map((m) => `${m.tick} ${m.what}`),
        usage: `给 from / to（tick）查逐 tick 的行，一次最多 ${MOTION_MAX_TICKS} tick；行的列是 ${MOTION_COLUMNS}`,
        notes: [notes[0], 'keys：按着的键，用命令名写（up / down / left / right / jump / sneak / sprint），多个用 + 连，没按写 -']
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
    out.push(`${tick} ${row[1] + offset} ${row[2]} ${row[3]} ${row[4]} ${v} ${row[5]} ${flags & 1 ? 1 : 0} ${flags & 2 ? 1 : 0} ${flags & 4 ? 1 : 0} ${keysText(row[7] ?? 0)}`)
  }
  const more = hi < want && hi < last
  return {
    ok: true,
    what: 'motion',
    value: {
      columns: MOTION_COLUMNS,
      rows: out,
      ...(more ? { next: `一次最多 ${MOTION_MAX_TICKS} tick，后面从 from=${hi + 1} 接着查` } : {}),
      notes
    }
  }
}
