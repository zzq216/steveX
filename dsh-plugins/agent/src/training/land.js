import { renderTemplate } from '../llm/prompts.js'
import { rng } from './sampler.js'
import { parseDistSpec } from './bow.js'

/**
 * 陆地寻路训练场（docs/陆地寻路训练场设计方案.md）：题型 route（第七稿：沿给定的折线路线走到终点，离当前段不超过走廊半宽）、
 * goal（只给起点终点，尽快走到）。
 *
 * 一轮：
 *   sample —— 定地形种类、记忆模式、场地大小；模拟起伏先生成高度图（Q2b），真实世界排好要试的源窗口（Q3）
 *   preview —— arena/land-build 放好场地、拿回格子信息；在格子信息上建可走性图，出题（Q4、Q5），算参照路线和参照用时。
 *              路线题：平地先按 dist 定起终点、再撒 points 个点按顺序连线（edge 个在最外一圈，turn 是可选的转角上限）；
 *              起伏地形和真实世界把最短路化简成折线（Q4）
 *   prepare —— 起点、路线点、终点、走廊半宽和偏离上限、开局偏航角、观察标记、记忆模式（Q6、Q4b、Q11）
 *   doomed —— 掉出场地、死亡、偏离超出上限（Q10）
 *   finish / debrief —— 判定（Q10）、判定说明（Q14）、记录（Q15）
 *
 * 可走性（Q5，F1、F2）：一格能站 = mod 给的"面"（有碰撞顶面、往上留 1.8 格、不危险）；相邻 8 格之间移动，
 * 上 ≤ 0.6 走上去、≤ 1 要跳（出发点头顶要留 dy + 1.8），走下 ≤ 3（落点那一列要留 drop + 1.8）；
 * 斜着走只在高差 ≤ 0.6 时，而且两个侧面的格子也要有高差 ≤ 0.6 的面。移动是有方向的（走得下去不一定走得上来）。
 */

export const LAND_TYPES = ['route', 'goal']
export const GROUND_CHOICES = { route: ['flat', 'synthetic', 'terrain'], goal: ['synthetic', 'terrain'] }
export const MEMORY_CHOICES = ['prefill', 'none']
export const LAND_ORIGIN = [10496, 100, 9984]
export const SIZE_MIN = 2
export const SIZE_MAX = 4
export const POINTS_MAX = 10
export const LAND_DIST_MAX = 88
/** 疾跑速度（格/tick，F3；常用值，实施时用模拟核对） */
export const SPRINT_SPEED = 0.2806
/** 走上去 / 跳上去 / 走下来的上限（F1、F2） */
export const STEP_UP = 0.6
export const JUMP_UP = 1.0
export const SAFE_DROP = 3.0
export const HEADROOM = 1.8
/** 离场地边缘至少几格（Q4、Q5） */
export const EDGE_MARGIN = 2
/** 路线题（第七稿 Q4）：相邻顶点至少隔几格、走廊半宽和偏离上限的范围 */
export const VERTEX_GAP = 3
export const WIDTH_MIN = 0.3
export const WIDTH_MAX = 3
export const OFF_LIMIT_MAX = 10
/** 平地路线：同一对起终点上最多撒几次点（Q4 第 3 步；有 turn 上限时大多数废在这里） */
const SCATTER_TRIES = 50
/** 化简成折线时沿线段的采样步长（格） */
const CORRIDOR_STEP = 0.1
/** 本轮场地在整块场地（5 × 5 区块）里最多偏移几格（第四稿 Q19）：边长 4 区块 + 16 = 80 */
export const OFFSET_MAX = 16
/** 开局偏航角不对着第一个目标：差至少这么多度（Q6） */
const YAW_AWAY = 45
/** 真实世界最多试几个窗口、模拟起伏最多重新生成几次（Q3、Q2b） */
const TERRAIN_TRIES = 20
const SYNTH_TRIES = 5
/** 同一块场地上最多抽几次题 */
const SAMPLE_TRIES = 300
export const DEFAULT_TERRAIN_SOURCES = [[2500, 2500, 16], [-2516, 2500, 16], [2500, -2516, 16], [-2516, -2516, 16]]
/** 两个题型的场地统一（2026-11-29）：边长 4 区块（64 × 64 格）、起终点距离 24-56、偏移 0-16；只有地形和路线题的中间点不同 */
const LAND_SHARED = { size: 4, dist: '24-56', offset: '0-16' }
const DEFAULTS = {
  route: { ...LAND_SHARED, ground: 'flat', points: '2-6', edge: '0-2', turn: null, width: 0.5, offLimit: 2 },
  goal: { ...LAND_SHARED, ground: 'synthetic' }
}
const RELIEF_DEFAULT = { synthetic: '4-12', terrain: '4-24' }

export const DOOMED_FELL = 'fell'
export const DOOMED_DIED = 'died'
export const DOOMED_OFFROUTE = 'offroute'

// ── 选项（§5.2）──────────────────────────────────────────────────────────

const rangeText = ({ lo, hi }) => (lo === hi ? String(lo) : `${lo}-${hi}`)

/** "k" 或 "a-b"，在 [min, max] 里（整数） */
export function parseIntRange(name, min, max, text) {
  const match = /^(\d+)(?:-(\d+))?$/.exec(String(text))
  const lo = match ? Number(match[1]) : NaN
  const hi = match ? Number(match[2] ?? match[1]) : NaN
  if (!(lo >= min && hi <= max && lo <= hi)) throw new Error(`${name} 要写 k 或 a-b（${min}–${max}，a ≤ b），收到 "${text}"`)
  return { lo, hi }
}

export const parseSizeSpec = (text) => parseIntRange('size', SIZE_MIN, SIZE_MAX, text)
export const parsePointsSpec = (text) => parseIntRange('points', 1, POINTS_MAX, text)
/** 第四稿：边缘点数（Q20）、场地偏移（Q19） */
export const parseEdgeSpec = (text) => parseIntRange('edge', 0, POINTS_MAX, text)
export const parseOffsetSpec = (text) => parseIntRange('offset', 0, OFFSET_MAX, text)
/** 第七稿（Q4）：平地路线转角的上限（度，0–180 的整数）；null = 不限 */
export function parseTurnSpec(text) {
  if (text === null || text === undefined) return null
  const v = typeof text === 'number' ? text : /^\d+$/.test(String(text)) ? Number(text) : NaN
  if (!(Number.isInteger(v) && v >= 0 && v <= 180)) throw new Error(`turn 要写 0–180 的整数（转角上限，度），收到 "${text}"`)
  return v
}

/** 一个数（可以带小数），在 [min, max] 里 */
function parseNumber(name, min, max, text) {
  const v = typeof text === 'number' ? text : /^\d+(?:\.\d+)?$/.test(String(text)) ? Number(text) : NaN
  if (!(v >= min && v <= max)) throw new Error(`${name} 要写 ${min}–${max} 的数，收到 "${text}"`)
  return v
}

/** 第七稿（Q4）：走廊半宽、偏离上限（格） */
export const parseWidthSpec = (text) => parseNumber('width', WIDTH_MIN, WIDTH_MAX, text)
export const parseOffLimitSpec = (text) => parseNumber('offLimit', WIDTH_MIN, OFF_LIMIT_MAX, text)

/** ground=flat|synthetic|terrain|any：命令行这一层只查是不是其中之一，题型自己的 setup 再查本题型收不收 */
export function parseGroundSpec(text) {
  const all = [...new Set([...GROUND_CHOICES.route, ...GROUND_CHOICES.goal]), 'any']
  if (!all.includes(String(text))) throw new Error(`ground 只能是 ${all.join(' / ')}，收到 "${text}"`)
  return String(text)
}

export function parseMemorySpec(text) {
  const all = [...MEMORY_CHOICES, 'any']
  if (!all.includes(String(text))) throw new Error(`memory 只能是 ${all.join(' / ')}，收到 "${text}"`)
  return String(text)
}

/** 场地配置里按地形种类分开写的值（{ synthetic, terrain }）或者一个值 */
const byGround = (v, ground, fallback) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v[ground] ?? fallback) : (v ?? fallback))

/**
 * 题型选项（§5.2）：命令行的优先，没写的用场地配置。返回解析好的选项；不合法抛错。
 * size、dist 在场地配置里可以按地形种类分开写（§6 的配置）。
 */
export function landOptions(type, args = {}, config = {}) {
  if (!LAND_TYPES.includes(type)) throw new Error(`unknown land type ${type}`)
  const d = DEFAULTS[type]
  const ground = parseGroundSpec(args.ground ?? config.ground ?? d.ground)
  if (ground !== 'any' && !GROUND_CHOICES[type].includes(ground)) throw new Error(`${type === 'route' ? '路线题' : '寻路题'}的 ground 只能是 ${GROUND_CHOICES[type].join(' / ')} / any，收到 "${ground}"`)
  const memory = parseMemorySpec(args.memory ?? config.memory ?? 'prefill')
  const grounds = ground === 'any' ? GROUND_CHOICES[type] : [ground]
  const size = {}
  const dist = {}
  const relief = {}
  for (const g of grounds) {
    size[g] = parseSizeSpec(args.size ?? byGround(config.size, g, d.size))
    dist[g] = parseDistSpec(args.dist ?? byGround(config.dist, g, d.dist), LAND_DIST_MAX)
    if (g !== 'flat') relief[g] = parseIntRange(`relief（${g}）`, 0, g === 'terrain' ? 34 : 40, byGround(config.relief, g, RELIEF_DEFAULT[g]))
  }
  const cliffs = parseIntRange('cliffs', 0, 8, config.cliffs ?? '1-3')
  const maxWater = config.maxWater ?? 0.25
  if (!(typeof maxWater === 'number' && maxWater >= 0 && maxWater <= 1)) throw new Error(`maxWater 要是 0–1 的数，收到 ${JSON.stringify(maxWater)}`)
  const sources = config.terrainSources ?? DEFAULT_TERRAIN_SOURCES
  if (!Array.isArray(sources) || !sources.length || !sources.every((s) => Array.isArray(s) && s.length === 3 && s.every(Number.isInteger) && s[2] >= SIZE_MAX)) {
    throw new Error('terrainSources 要是 [[cx, cz, 区块数], …]（区块数至少 4）')
  }
  const out = {
    type, ground, grounds, memory, size, dist, relief, cliffs, maxWater, terrainSources: sources,
    markers: config.markers !== false, origin: config.origin ?? LAND_ORIGIN,
    offset: parseOffsetSpec(args.offset ?? config.offset ?? d.offset)
  }
  if (type === 'route') {
    out.points = parsePointsSpec(args.points ?? config.points ?? d.points)
    out.edge = parseEdgeSpec(args.edge ?? config.edge ?? d.edge)
    out.turn = parseTurnSpec(args.turn ?? config.turn ?? d.turn)
    out.width = parseWidthSpec(args.width ?? config.width ?? d.width)
    out.offLimit = parseOffLimitSpec(args.offLimit ?? config.offLimit ?? d.offLimit)
    if (!(out.offLimit > out.width)) throw new Error(`offLimit（${out.offLimit}）要大于 width（${out.width}）`)
  }
  return out
}

// ── 模拟起伏（Q2b）──────────────────────────────────────────────────────

const between = (random, lo, hi) => lo + Math.floor(random() * (hi - lo + 1))
const smooth = (t) => t * t * (3 - 2 * t)

/** 一层值噪声：每隔 cell 格一个随机值，双线性加平滑插值 */
function valueNoise(random, w, cell) {
  const n = Math.ceil(w / cell) + 2
  const grid = Array.from({ length: n * n }, () => random())
  const out = new Float64Array(w * w)
  for (let z = 0; z < w; z++) {
    for (let x = 0; x < w; x++) {
      const gx = x / cell, gz = z / cell
      const ix = Math.floor(gx), iz = Math.floor(gz)
      const fx = smooth(gx - ix), fz = smooth(gz - iz)
      const v = (i, j) => grid[(iz + j) * n + (ix + i)]
      const a = v(0, 0) * (1 - fx) + v(1, 0) * fx
      const b = v(0, 1) * (1 - fx) + v(1, 1) * fx
      out[z * w + x] = a * (1 - fz) + b * fz
    }
  }
  return out
}

/** 相邻两列（4 邻）的高差压到最多 1 格：只往下压（削峰），直到稳定 */
export function clampSlopes(h, w) {
  let changed = true
  while (changed) {
    changed = false
    for (let z = 0; z < w; z++) {
      for (let x = 0; x < w; x++) {
        const i = z * w + x
        let m = h[i]
        if (x > 0) m = Math.min(m, h[i - 1] + 1)
        if (x < w - 1) m = Math.min(m, h[i + 1] + 1)
        if (z > 0) m = Math.min(m, h[i - w] + 1)
        if (z < w - 1) m = Math.min(m, h[i + w] + 1)
        if (m < h[i]) {
          h[i] = m
          changed = true
        }
      }
    }
  }
  return h
}

/**
 * 生成一张模拟起伏的高度图（Q2b）：
 *   1. 几层噪声叠加，缩放到 0–relief、取整；2. 相邻两列高差压到 ≤ 1；
 *   3. cliffs 处随机形状的区域整块抬高（台地，一部分留坡道）或压低（坑，都留坡道）4–6 格；4. 最低处对齐到 0。
 * @returns {{ heights: number[], relief: number, cliffs: { kind, center, delta, ramp }[] }}
 */
export function syntheticHeights(seed, w, reliefRange, cliffRange) {
  const random = rng(seed)
  const relief = between(random, reliefRange.lo, reliefRange.hi)
  const layers = [[16, 1], [8, 0.5], [4, 0.25]].map(([cell, weight]) => [valueNoise(random, w, cell), weight])
  const total = layers.reduce((s, [, weight]) => s + weight, 0)
  let h = new Array(w * w)
  let lo = Infinity, hi = -Infinity
  const raw = new Float64Array(w * w)
  for (let i = 0; i < w * w; i++) {
    raw[i] = layers.reduce((s, [layer, weight]) => s + layer[i] * weight, 0) / total
    lo = Math.min(lo, raw[i])
    hi = Math.max(hi, raw[i])
  }
  for (let i = 0; i < w * w; i++) h[i] = Math.round(((raw[i] - lo) / Math.max(1e-9, hi - lo)) * relief)
  clampSlopes(h, w)
  const cliffs = []
  const count = between(random, cliffRange.lo, cliffRange.hi)
  for (let c = 0; c < count; c++) {
    const kind = random() < 0.5 ? 'plateau' : 'pit'
    const cx = between(random, 8, w - 9), cz = between(random, 8, w - 9)
    const radius = between(random, 4, Math.max(4, Math.min(9, Math.floor(w / 5))))
    const delta = between(random, 4, 6)
    const wobble = Array.from({ length: 8 }, () => 0.75 + random() * 0.5)
    const inside = (x, z) => {
      const dx = x - cx, dz = z - cz
      const ang = (Math.atan2(dz, dx) + Math.PI) / (2 * Math.PI) * 8
      const k = Math.floor(ang) % 8, f = ang - Math.floor(ang)
      const r = radius * (wobble[k] * (1 - f) + wobble[(k + 1) % 8] * f)
      return dx * dx + dz * dz < r * r
    }
    const region = []
    for (let z = 0; z < w; z++) for (let x = 0; x < w; x++) if (inside(x, z)) region.push(z * w + x)
    if (!region.length) continue
    for (const i of region) h[i] += kind === 'plateau' ? delta : -delta
    // 坡道（Q2b 第 3 步）：坑都留一条，台地一半留；沿一个方向从边缘一格一级，宽 2 格
    const ramp = kind === 'pit' || random() < 0.5
    // 坡道朝场地中间（左右偏 60° 以内），免得伸到场地外面去
    const inward = Math.atan2(w / 2 - cz, w / 2 - cx) + (random() - 0.5) * (2 * Math.PI / 3)
    if (ramp) carveRamp(h, w, cx, cz, inward, delta, kind, inside)
    cliffs.push({ kind, center: [cx, cz], delta, ramp, region })
  }
  // 兜底：坑一定要走得出来（被后来的悬崖挡住了坡道就把这个坑填平）
  for (const c of cliffs) {
    if (c.kind !== 'pit') continue
    if (!escapes(h, w, c.center[1] * w + c.center[0], c.region)) {
      for (const i of c.region) h[i] += c.delta
      c.filled = true
    }
  }
  for (const c of cliffs) delete c.region
  const min = Math.min(...h)
  h = h.map((v) => v - min)
  return { heights: h, relief: Math.max(...h), cliffs }
}

/** 按高度图粗查：从 from 出发（上 ≤ 1、下 ≤ 3，4 邻）能不能走出 region */
function escapes(h, w, from, region) {
  const inside = new Set(region)
  const seen = new Uint8Array(w * w)
  const queue = [from]
  seen[from] = 1
  while (queue.length) {
    const i = queue.shift()
    if (!inside.has(i)) return true
    const x = i % w, z = Math.floor(i / w)
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, nz = z + dz
      if (nx < 0 || nz < 0 || nx >= w || nz >= w) continue
      const j = nz * w + nx
      const dy = h[j] - h[i]
      if (seen[j] || dy > 1 || dy < -3) continue
      seen[j] = 1
      queue.push(j)
    }
  }
  return false
}

function carveRamp(h, w, cx, cz, angle, delta, kind, inside) {
  const ux = Math.cos(angle), uz = Math.sin(angle)
  const px = -uz, pz = ux
  const cellAt = (t, side) => {
    const x = Math.round(cx + ux * t + px * side), z = Math.round(cz + uz * t + pz * side)
    return x >= 0 && z >= 0 && x < w && z < w ? z * w + x : -1
  }
  let edge = 0
  while (edge < w && inside(Math.round(cx + ux * edge), Math.round(cz + uz * edge))) edge++
  for (const side of [0, 1]) {
    if (kind === 'pit') {
      // 坑：边缘里面那几格从外面的高度一级一级往下
      const outside = cellAt(edge, side)
      if (outside < 0) continue
      for (let k = 1; k <= delta; k++) {
        const i = cellAt(edge - k, side)
        if (i >= 0) h[i] = Math.max(h[i], h[outside] - k)
      }
    } else {
      // 台地：边缘外面那几格从台地的高度一级一级往下
      const top = cellAt(edge - 1, side)
      if (top < 0) continue
      for (let k = 0; k < delta; k++) {
        const i = cellAt(edge + k, side)
        if (i >= 0) h[i] = Math.max(h[i], h[top] - (k + 1))
      }
    }
  }
}

// ── 可走性（Q5）──────────────────────────────────────────────────────────

/**
 * mod 的格子信息 → 可走性图。节点 = 某一列的某一面；地表那一面能出题的列另记 top。
 * @returns {{ w, x0, z0, nodes: { col, x, z, feet, clear, hazard }[], top: (number|-1)[], edges: [to, cost][][] }}
 */
export function buildGraph(grid, field) {
  const w = grid.width
  const nodes = []
  const byCol = []
  const top = new Array(w * w).fill(-1)
  for (let c = 0; c < w * w; c++) {
    const col = grid.columns[c]
    const n = col[1]
    const ids = []
    for (let s = 0; s < n; s++) {
      const id = nodes.length
      nodes.push({ col: c, x: c % w, z: Math.floor(c / w), feet: col[2 + 3 * s], clear: col[3 + 3 * s], hazard: col[4 + 3 * s] === 1 })
      ids.push(id)
      if (col[0] === s) top[c] = id
    }
    byCol.push(ids)
  }
  const edges = nodes.map(() => [])
  const legal = (a, b) => moveOk(nodes[a], nodes[b])
  const near = (ids, f, tol) => ids.some((i) => !nodes[i].hazard && Math.abs(nodes[i].feet - f) <= tol && nodes[i].clear >= HEADROOM)
  for (let a = 0; a < nodes.length; a++) {
    const na = nodes[a]
    if (na.hazard) continue
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dz) continue
        const x = na.x + dx, z = na.z + dz
        if (x < 0 || z < 0 || x >= w || z >= w) continue
        for (const b of byCol[z * w + x]) {
          if (!legal(a, b)) continue
          if (dx && dz) {
            const fb = nodes[b].feet
            if (Math.abs(fb - na.feet) > STEP_UP) continue
            const s1 = byCol[na.z * w + x], s2 = byCol[z * w + na.x]
            if (!near(s1, na.feet, STEP_UP) || !near(s1, fb, STEP_UP) || !near(s2, na.feet, STEP_UP) || !near(s2, fb, STEP_UP)) continue
          }
          edges[a].push([b, dx && dz ? Math.SQRT2 : 1])
        }
      }
    }
  }
  return { w, x0: field.x0, z0: field.z0, nodes, top, edges, byCol }
}

/** 从 a 走到相邻一列的 b（Q5，F1、F2） */
export function moveOk(a, b) {
  if (a.hazard || b.hazard || b.clear < HEADROOM) return false
  const dy = b.feet - a.feet
  if (dy > JUMP_UP + 1e-6) return false
  if (dy > STEP_UP + 1e-6) return a.clear >= dy + HEADROOM - 1e-6
  if (dy < -(SAFE_DROP + 1e-6)) return false
  if (dy < 0) return b.clear >= -dy + HEADROOM - 1e-6
  return true
}

/** 有向图上的最短路（Dijkstra，斜走 √2）：返回 { length, path: 节点序列 }；到不了 → null */
export function shortestPath(graph, from, to) {
  const n = graph.nodes.length
  const dist = new Float64Array(n).fill(Infinity)
  const prev = new Int32Array(n).fill(-1)
  const done = new Uint8Array(n)
  dist[from] = 0
  // 节点不多（几千个），用二叉堆
  const heap = [[0, from]]
  const push = (item) => {
    heap.push(item)
    let i = heap.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]]
      i = p
    }
  }
  const pop = () => {
    const top = heap[0]
    const last = heap.pop()
    if (heap.length) {
      heap[0] = last
      let i = 0
      for (;;) {
        const l = 2 * i + 1, r = l + 1
        let m = i
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]]
        i = m
      }
    }
    return top
  }
  while (heap.length) {
    const [d, u] = pop()
    if (done[u]) continue
    done[u] = 1
    if (u === to) break
    for (const [v, cost] of graph.edges[u]) {
      const nd = d + cost
      if (nd < dist[v]) {
        dist[v] = nd
        prev[v] = u
        push([nd, v])
      }
    }
  }
  if (!Number.isFinite(dist[to])) return null
  const path = []
  for (let v = to; v !== -1; v = prev[v]) path.push(v)
  path.reverse()
  return { length: dist[to], path }
}

/** 节点 → 脚的位置 [x, y, z]（格子中心，y 是脚的高度） */
export const nodePos = (graph, id) => [graph.x0 + graph.nodes[id].x + 0.5, graph.nodes[id].feet, graph.z0 + graph.nodes[id].z + 0.5]
const hdist = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])

/** 能出题的点：地表那一面、不危险、离边缘至少 2 格、有路可走 */
export function eligible(graph) {
  const out = []
  for (let c = 0; c < graph.top.length; c++) {
    const id = graph.top[c]
    if (id < 0) continue
    const n = graph.nodes[id]
    if (n.x < EDGE_MARGIN || n.z < EDGE_MARGIN || n.x >= graph.w - EDGE_MARGIN || n.z >= graph.w - EDGE_MARGIN) continue
    if (!graph.edges[id].length) continue
    out.push(id)
  }
  return out
}

/** 能放边缘点的格子（第四稿 Q20）：本轮场地最外一圈上、地表那一面、不危险、有路可走 */
export function eligibleEdge(graph) {
  const out = []
  for (let c = 0; c < graph.top.length; c++) {
    const id = graph.top[c]
    if (id < 0) continue
    const n = graph.nodes[id]
    if (!(n.x === 0 || n.z === 0 || n.x === graph.w - 1 || n.z === graph.w - 1)) continue
    if (!graph.edges[id].length) continue
    out.push(id)
  }
  return out
}

/** 参照用时（Q5）：路线长度 ÷ 疾跑速度，取整到 tick */
export const referenceTicks = (length) => Math.ceil(length / SPRINT_SPEED)

/** MC 的偏航角：0 朝 +z、90 朝 −x */
export const yawToward = (from, to) => (Math.atan2(-(to[0] - from[0]), to[2] - from[2]) * 180) / Math.PI
const angleDiff = (a, b) => Math.abs((((a - b) % 360) + 540) % 360 - 180)

/** 开局偏航角（Q6）：随机，但不对着第一个目标（差至少 45°） */
export function startYaw(random, from, first) {
  const toward = yawToward(from, first)
  for (let i = 0; i < 50; i++) {
    const yaw = Math.round(random() * 3600) / 10 - 180
    if (angleDiff(yaw, toward) >= YAW_AWAY) return yaw
  }
  return ((toward + 180 + 540) % 360) - 180
}

/**
 * 寻路题出题（Q5）：起点终点的直线距离在 dist 里，要有一条不用掉血的路（有向图上的最短路）。出不了 → null。
 * 路线题见 sampleFlatRoute / sampleTerrainRoute（第七稿 Q4）。
 */
export function sampleOnGraph(graph, random, { dist }) {
  const pool = eligible(graph)
  if (pool.length < 2) return null
  const pick = () => pool[Math.floor(random() * pool.length)]
  for (let attempt = 0; attempt < SAMPLE_TRIES; attempt++) {
    const start = pick()
    const goal = pick()
    const sp = nodePos(graph, start), gp = nodePos(graph, goal)
    const d = hdist(sp, gp)
    if (start === goal || d < dist.lo || d > dist.hi) continue
    const leg = shortestPath(graph, start, goal)
    if (!leg) continue
    const length = Math.round(leg.length * 100) / 100
    return {
      start: sp,
      goal: gp,
      points: [],
      dist: Math.round(d * 10) / 10,
      yaw: startYaw(random, sp, gp),
      reference: { length, ticks: referenceTicks(length), path: thinPath(leg.path.map((id) => nodePos(graph, id))) }
    }
  }
  return null
}

// ── 路线题出题（第七稿 Q4）────────────────────────────────────────────────

/** 水平方向的朝向（度，数学角：0 = +x、90 = +z），只用来算转角 */
const headingOf = (a, b) => (Math.atan2(b[2] - a[2], b[0] - a[0]) * 180) / Math.PI

/** 一串顶点（脚的位置）→ 题目：路线点、各段 { length, turn }、参照用时（路线长 ÷ 地面疾跑速度） */
export function routeTask(random, verts, edgePoints = []) {
  const legs = []
  for (let i = 1; i < verts.length; i++) {
    const length = Math.round(hdist(verts[i - 1], verts[i]) * 100) / 100
    const turn = i > 1 ? Math.round(angleDiff(headingOf(verts[i - 2], verts[i - 1]), headingOf(verts[i - 1], verts[i]))) : null
    legs.push({ length, turn })
  }
  const length = Math.round(legs.reduce((sum, l) => sum + l.length, 0) * 100) / 100
  const start = verts[0], goal = verts[verts.length - 1]
  return {
    start,
    goal,
    points: verts.slice(1, -1),
    edgePoints,
    legs,
    dist: Math.round(hdist(start, goal) * 10) / 10,
    yaw: startYaw(random, start, verts[1]),
    reference: { length, ticks: referenceTicks(length), path: verts }
  }
}

/**
 * 平地路线（Q4、Q20）：起点、终点在离边缘 ≥ 2 格的格子里抽，直线距离在 dist 里；中间按顺序撒 n 个路线点，每个点在
 * 场地里均匀随机抽（其中 k = min(抽到的 edge, n) 个在最外一圈），只要求离上一个顶点 ≥ 3 格、给了 turn 时转角不超过它；
 * 最后连到终点也要满足这两条，不满足就重撒（同一对起终点 50 次，起终点最多换 300 次）。允许自交、折返。
 * 点数和边缘点的序号整条只抽一次。出不了 → null。
 */
export function sampleFlatRoute(graph, random, { points, edge = null, dist, turn = null }) {
  const pool = eligible(graph).map((id) => nodePos(graph, id))
  if (pool.length < 2) return null
  const ring = edge && edge.hi > 0 ? eligibleEdge(graph).map((id) => nodePos(graph, id)) : []
  const pick = (list) => list[Math.floor(random() * list.length)]
  const n = between(random, points.lo, points.hi)
  let edgeIdx = []
  if (edge && edge.hi > 0) {
    const k = Math.min(between(random, edge.lo, edge.hi), n)
    const order = Array.from({ length: n }, (_, i) => i)
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1))
      ;[order[i], order[j]] = [order[j], order[i]]
    }
    edgeIdx = order.slice(0, k).sort((a, b) => a - b)
    if (k > 0 && !ring.length) return null
  }
  // 接在 verts 后面的下一个顶点 p 合不合格：离上一个顶点 ≥ 3 格，给了 turn 时转角不超过它
  const fits = (verts, p) => {
    const a = verts[verts.length - 1]
    if (hdist(a, p) < VERTEX_GAP) return false
    return turn === null || verts.length < 2 || angleDiff(headingOf(verts[verts.length - 2], a), headingOf(a, p)) <= turn
  }
  for (let attempt = 0; attempt < SAMPLE_TRIES; attempt++) {
    const sp = pick(pool)
    const gp = pick(pool)
    const d = hdist(sp, gp)
    if (d < dist.lo || d > dist.hi) continue
    for (let t = 0; t < SCATTER_TRIES; t++) {
      const verts = [sp]
      for (let i = 0; i < n && verts.length; i++) {
        const cands = (edgeIdx.includes(i) ? ring : pool).filter((p) => fits(verts, p))
        if (cands.length) verts.push(pick(cands))
        else verts.length = 0
      }
      if (verts.length && fits(verts, gp)) return routeTask(random, [...verts, gp], edgeIdx)
    }
  }
  return null
}

/**
 * 模拟起伏、真实世界的路线（Q4）：起点终点按 dist 抽，最短路化简成折线（simplifyPath）。化简不了就换一对起终点。出不了 → null。
 */
export function sampleTerrainRoute(graph, random, { dist, width }) {
  const pool = eligible(graph)
  if (pool.length < 2) return null
  for (let attempt = 0; attempt < SAMPLE_TRIES; attempt++) {
    const start = pool[Math.floor(random() * pool.length)]
    const goal = pool[Math.floor(random() * pool.length)]
    const d = hdist(nodePos(graph, start), nodePos(graph, goal))
    if (start === goal || d < dist.lo || d > dist.hi) continue
    const leg = shortestPath(graph, start, goal)
    if (!leg) continue
    const verts = simplifyPath(graph, leg.path, width)
    if (!verts) continue
    return routeTask(random, verts.map((id) => nodePos(graph, id)), [])
  }
  return null
}

/**
 * 最短路（节点序列）→ 折线的顶点（节点序列）：从当前顶点往后找最远的一个节点，使这一段走廊合格（corridorOk）。
 * 相邻节点之间都不合格（走廊碰到了坎、危险方块或场地外）→ null。
 */
export function simplifyPath(graph, path, width) {
  const out = [path[0]]
  let i = 0
  while (i < path.length - 1) {
    let next = -1
    for (let j = path.length - 1; j > i; j--) {
      if (corridorOk(graph, path[i], path[j], width)) {
        next = j
        break
      }
    }
    if (next < 0) return null
    out.push(path[next])
    i = next
  }
  return out
}

/**
 * 从节点 a 到节点 b 的这一段走廊合不合格（Q4）：沿中心线每 0.1 格取一点，
 * 中心线经过的相邻两列之间要能走（可走性图里有这条边，同 Q5）；中心线两侧各 width 格处的格子要能站、不危险、
 * 和中心线所在那一面的高差不超过 1 格（JUMP_UP：偏到那里最多是迈上 / 走下一级台阶，不会掉血）、在场地里。最后要正好走到 b 那一面。
 * 2026-12-01 从 0.6（STEP_UP）放宽到 1：0.6 时斜着跨过一级台阶的段（两侧和中心先后碰到台阶）都不合格，
 * 有台阶的地形上路线被切成一串 1–1.41 格、处处 45° 的锯齿（task-20261201110854-4：44 格 23 段），和 ② 场景"沿路线上台阶、走下坎"不符
 */
export function corridorOk(graph, a, b, width) {
  const A = graph.nodes[a], B = graph.nodes[b]
  const ax = A.x + 0.5, az = A.z + 0.5, bx = B.x + 0.5, bz = B.z + 0.5
  const len = Math.hypot(bx - ax, bz - az)
  if (!(len > 0)) return false
  const steps = Math.max(1, Math.ceil(len / CORRIDOR_STEP))
  const px = -(bz - az) / len, pz = (bx - ax) / len
  const colAt = (x, z) => {
    const cx = Math.floor(x), cz = Math.floor(z)
    return cx < 0 || cz < 0 || cx >= graph.w || cz >= graph.w ? -1 : cz * graph.w + cx
  }
  let cur = a
  for (let s = 0; s <= steps; s++) {
    const x = ax + ((bx - ax) * s) / steps, z = az + ((bz - az) * s) / steps
    const col = colAt(x, z)
    if (col < 0) return false
    if (col !== graph.nodes[cur].col) {
      const step = graph.edges[cur].find(([v]) => graph.nodes[v].col === col)
      if (!step) return false
      cur = step[0]
    }
    const feet = graph.nodes[cur].feet
    // 走廊边缘正好压在格子边界上不算进相邻那一格（w = 0.5 时直走的段就是路线经过的那一列）
    for (const o of [-(width - 1e-6), width - 1e-6]) {
      const side = colAt(x + px * o, z + pz * o)
      if (side < 0) return false
      const ok = graph.byCol[side].some((id) => {
        const nd = graph.nodes[id]
        return !nd.hazard && nd.clear >= HEADROOM && Math.abs(nd.feet - feet) <= JUMP_UP + 1e-6
      })
      if (!ok) return false
    }
  }
  return cur === b
}

/** 参照路线只留拐点（记录用） */
function thinPath(path) {
  if (path.length <= 2) return path
  const out = [path[0]]
  for (let i = 1; i + 1 < path.length; i++) {
    const a = path[i - 1], b = path[i], c = path[i + 1]
    const same = b[0] - a[0] === c[0] - b[0] && b[2] - a[2] === c[2] - b[2] && b[1] === a[1] && c[1] === b[1]
    if (!same) out.push(b)
  }
  out.push(path[path.length - 1])
  return out
}

// ── 出题（sample + preview）──────────────────────────────────────────────

const pickOne = (random, list) => list[Math.floor(random() * list.length)]
const pickRange = (random, r) => between(random, r.lo, r.hi)

/** 第一步（同步）：地形种类、记忆模式、场地大小；模拟起伏的高度图；真实世界要试的源窗口 */
export function sampleLandRound(seed, options) {
  const random = rng(seed)
  const ground = pickOne(random, options.grounds)
  const memory = options.memory === 'any' ? pickOne(random, MEMORY_CHOICES) : options.memory
  const size = pickRange(random, options.size[ground])
  const w = 16 * size
  const picked = { type: options.type, ground, memory, size, width: w, seed }
  // 第七稿（Q4）：路线题的走廊半宽、偏离上限（picked.width 是场地边长，另起名字）
  if (options.type === 'route') Object.assign(picked, { routeWidth: options.width, offLimit: options.offLimit })
  if (ground === 'synthetic') {
    picked.synthSeeds = Array.from({ length: SYNTH_TRIES }, () => Math.floor(random() * 0x100000000))
  }
  if (ground === 'terrain') {
    picked.windows = Array.from({ length: TERRAIN_TRIES }, () => {
      const [cx, cz, chunks] = pickOne(random, options.terrainSources)
      return [cx + Math.floor(random() * (chunks - size + 1)), cz + Math.floor(random() * (chunks - size + 1))]
    })
  }
  picked.sampleSeed = Math.floor(random() * 0x100000000)
  // 第四稿 Q19：本轮场地的偏移，x、z 各抽一次（放在最后抽，前面的随机数和第三稿一样）
  const off = options.offset ?? { lo: 0, hi: 0 }
  picked.offset = [pickRange(random, off), pickRange(random, off)]
  return picked
}

/**
 * 第二步（问 mod）：放好场地、拿格子信息、出题。真实世界的窗口不合格或出不了题就换下一个，模拟起伏出不了题就换一张高度图。
 * @param call (method, params) → mod 的回复 { ok, data, error }
 */
export async function previewLandRound(picked, options, call) {
  const random = rng(picked.sampleSeed)
  const base = { arena: 'land', origin: options.origin, ground: picked.ground, size: picked.size, offset: picked.offset ?? [0, 0] }
  const tries = []
  const attempts = picked.ground === 'terrain' ? picked.windows.map((win) => ({ window: { cx: win[0], cz: win[1] } }))
    : picked.ground === 'synthetic' ? picked.synthSeeds.map((s) => ({ synth: syntheticHeights(s, picked.width, options.relief.synthetic, options.cliffs) }))
      : [{}]
  for (const attempt of attempts) {
    const params = { ...base }
    if (attempt.window) Object.assign(params, { window: attempt.window, maxWater: options.maxWater, relief: [options.relief.terrain.lo, options.relief.terrain.hi] })
    if (attempt.synth) params.heights = attempt.synth.heights
    const res = await call('arena/land-build', params)
    if (!res?.ok) throw new Error(`arena/land-build: ${res?.error ?? 'no response'}`)
    const data = res.data
    if (!data.accepted) {
      tries.push({ window: attempt.window, reason: data.reason, scan: data.scan })
      continue
    }
    const graph = buildGraph(data.grid, data.field)
    const task = picked.type !== 'route' ? sampleOnGraph(graph, random, { dist: options.dist[picked.ground] })
      : picked.ground === 'flat' ? sampleFlatRoute(graph, random, { points: options.points, edge: options.edge ?? null, dist: options.dist.flat, turn: options.turn ?? null })
        : sampleTerrainRoute(graph, random, { dist: options.dist[picked.ground], width: options.width })
    if (!task) {
      tries.push({ window: attempt.window, reason: 'no-task' })
      continue
    }
    const info = { field: data.field, tries: tries.length }
    if (attempt.window) Object.assign(info, { window: [attempt.window.cx, attempt.window.cz], scan: data.scan })
    if (attempt.synth) Object.assign(info, { relief: attempt.synth.relief, cliffs: attempt.synth.cliffs.map(({ kind, delta, ramp }) => ({ kind, delta, ramp })) })
    if (picked.ground === 'terrain') info.relief = data.scan?.relief ?? null
    return { ...picked, ...task, ...info, rejected: tries }
  }
  throw new Error(`${attempts.length} 次都没放成能出题的场地（ground=${picked.ground}，${tries.map((t) => t.reason).join('、')}）`)
}

// ── 判定（Q10）───────────────────────────────────────────────────────────

/** 路线题这一轮偏离过路线（超过走廊半宽，或超出上限被提前结束）（第七稿 Q4） */
export const wentOffRoute = (land) => (land?.route?.off?.count ?? 0) > 0 || Boolean(land?.offroute)

/** 掉出场地、死亡、偏离超出上限 → 原因文字（训练器据此中止本轮）；否则 null */
export function doomedReason(status) {
  const land = status?.land
  if (!land) return null
  if (land.fell) return '掉出了场地，本轮结束'
  if (land.dead) return '死亡，本轮结束'
  if (land.offroute) return `偏离路线 ${land.offroute.dist} 格，超出上限，本轮结束`
  return null
}

/**
 * 结果（Q10）。路线题（第七稿 Q4 的结果 A）：到达终点而且全程没有偏离才是 success；到达了但偏离过是 failed，faults 记 offroute。
 */
export function judgeLand({ stopped, timedOut, taskState, final, picked, doomed = null }) {
  const land = final?.land
  const reached = land?.reachedTick !== null && land?.reachedTick !== undefined
  if (stopped && !doomed) return { outcome: 'aborted', reached, faults: [] }
  const off = picked.type === 'route' && wentOffRoute(land)
  const faults = []
  if (!reached) faults.push('unreached')
  if (off) faults.push(DOOMED_OFFROUTE)
  if (land?.fell) faults.push(DOOMED_FELL)
  if (land?.dead) faults.push(DOOMED_DIED)
  let outcome
  if (doomed) outcome = 'failed'
  else if (timedOut) outcome = 'timeout'
  else if (taskState === 'done') outcome = reached ? (off ? 'failed' : 'success') : 'false_success'
  else outcome = 'failed'
  return { outcome, reached, faults: outcome === 'success' ? [] : faults }
}

// ── 判定说明（Q14）──────────────────────────────────────────────────────

const OUTCOME_TEXT = { success: '到达', false_success: '报了完成，但没有到达', failed: '失败', timeout: '超时', aborted: '中止' }
const SOURCE_TEXT = { 'minecraft:fall': '摔落', 'minecraft:cactus': '仙人掌', 'minecraft:lava': '岩浆', 'minecraft:in_fire': '火', 'minecraft:on_fire': '着火', 'minecraft:hot_floor': '岩浆块', 'minecraft:sweet_berry_bush': '甜浆果丛', 'minecraft:freeze': '细雪冻伤', 'minecraft:in_wall': '卡在方块里窒息', 'minecraft:wither': '凋零', 'minecraft:stalagmite': '石笋' }
const num = (v, digits = 1) => (typeof v === 'number' ? v.toFixed(digits) : '?')
const pos = (v, digits = 1) => (Array.isArray(v) ? `(${v.map((c) => num(c, digits)).join(', ')})` : '?')
const sec = (ticks) => (typeof ticks === 'number' ? `${ticks} tick（${(ticks / 20).toFixed(1)} 秒）` : '?')

/** 轨迹：每秒一个点，外加到达路线点的点（Q14） */
function traceLines(record) {
  const trace = record.trace ?? []
  if (!trace.length) return ['（没有轨迹）']
  const passTicks = new Set((record.route?.passed ?? []).filter((t) => typeof t === 'number'))
  const lines = []
  let last = -Infinity
  for (const [t, x, y, z, flags] of trace) {
    if (t - last < 20 && !passTicks.has(t) && t !== trace[trace.length - 1][0]) continue
    last = t
    lines.push(`  - 第 ${t} tick：${pos([x, y, z])}${flags & 1 ? '' : '，在空中'}${flags & 2 ? '，疾跑' : ''}`)
  }
  return lines
}

/**
 * 逐 tick 移动记录（第五稿 Q22）：mod 交来的 motion 加上本轮的事件 tick（和判定说明里的一样，查的时候好定位）。
 * 没开始移动 / 旧版 mod 没有 motion → null。
 */
export function motionOf(land, picked = null) {
  const rows = land?.motion?.rows
  if (!Array.isArray(rows) || !rows.length) return null
  const moments = []
  if (typeof land.started === 'number') moments.push({ tick: land.started, what: '开始移动' })
  ;(land.route?.passed ?? []).forEach((t, i) => { if (typeof t === 'number') moments.push({ tick: t, what: `到达第 ${i + 1} 点` }) })
  // 第七稿（Q4、Q22）：mod 判出的每次偏离
  for (const e of land.route?.off?.events ?? []) {
    moments.push({ tick: e.from, what: `偏离路线：第 ${e.leg} 段，这次最远 ${e.max} 格${e.to === null || e.to === undefined ? '，没有回到路线' : ''}` })
    if (typeof e.to === 'number') moments.push({ tick: e.to, what: '回到路线' })
  }
  if (land.offroute) moments.push({ tick: land.offroute.tick, what: `偏离超出上限：离第 ${land.offroute.leg} 段 ${land.offroute.dist} 格，本轮结束` })
  if (typeof land.reachedTick === 'number') moments.push({ tick: land.reachedTick, what: '到达终点' })
  if (land.fell) {
    if (typeof land.fell.edgeTick === 'number') moments.push({ tick: land.fell.edgeTick, what: '离开场地边缘' })
    if (typeof land.fell.tick === 'number') moments.push({ tick: land.fell.tick, what: '掉出场地' })
  }
  for (const h of land.damage ?? []) moments.push({ tick: h.tick, what: `受伤（${h.source}）` })
  moments.sort((a, b) => a.tick - b.tick)
  // 题目的点和判定 tick（2026-11-30）：bt/motion.js 拿"上一个点 → 这一段目标点"的线段量每行的横偏、朝向偏差；
  // 路线题（第七稿）这就是判定用的路线，带上走廊半宽（width）
  const course = picked?.start && picked?.goal
    ? {
        start: picked.start, points: picked.points ?? [], goal: picked.goal, passed: land.route?.passed ?? [], started: land.started ?? null, reached: land.reachedTick ?? null,
        ...(picked.type === 'route' && typeof picked.routeWidth === 'number' ? { width: picked.routeWidth } : {})
      }
    : null
  return { startMs: land.motion.startMs ?? null, rows, moments, ...(course ? { course } : {}) }
}

/** 一轮的判定说明：只列事实，不给建议，不给参照路线（Q14） */
export function debriefText(record) {
  const lines = []
  const kind = record.type === 'route' ? '路线题' : '寻路题'
  lines.push(`本轮：${kind}，${GROUND_TEXT[record.ground] ?? record.ground}，${record.size} × ${record.size} 区块，记忆${record.memory === 'prefill' ? '预填' : '不预填'}。`)
  lines.push(`本轮结果：${record.outcome}（${OUTCOME_TEXT[record.outcome] ?? record.outcome}）。`)
  if (record.doomed === DOOMED_FELL) lines.push('本轮提前结束：掉出了场地。')
  if (record.doomed === DOOMED_DIED) lines.push('本轮提前结束：死亡。')
  if (record.doomed === DOOMED_OFFROUTE) lines.push('本轮提前结束：偏离路线超出上限。')
  if (record.type === 'route' && record.reached && record.outcome === 'failed' && record.faults?.includes(DOOMED_OFFROUTE)) lines.push('本轮到达了终点，但途中偏离过路线，不算做对。')
  lines.push(`起点 ${pos(record.start)}，终点 ${pos(record.goal)}。`)
  if (record.thinkMs !== null && record.thinkMs !== undefined) lines.push(`从发布任务到开始移动：${(record.thinkMs / 1000).toFixed(1)} 秒。`)
  else lines.push('没有开始移动。')
  if (record.moveTicks !== null && record.moveTicks !== undefined) lines.push(`从开始移动到到达：${sec(record.moveTicks)}。`)
  if (record.reference?.ticks) {
    lines.push(record.type === 'route'
      ? `参照用时：${record.reference.ticks} tick（按路线全长 ${num(record.reference.length, 1)} 格、以地面疾跑的速度估算；不是用时下限）。`
      : `参照用时：${record.reference.ticks} tick（按一条不掉血的最短路线、以地面疾跑的速度估算；不是用时下限）。`)
  }
  if (record.type === 'route') lines.push(...routeLines(record))
  const hurts = record.damageEvents ?? []
  if (!hurts.length) lines.push('受伤：全程没有受伤。')
  else {
    lines.push(`受伤：${hurts.length} 次，一共掉了 ${num(record.damage, 1)} 点生命值：`)
    for (const h of hurts) {
      lines.push(`  - 第 ${h.tick} tick，${SOURCE_TEXT[h.source] ?? h.source}（${h.source}），掉 ${num(h.amount, 1)} 点，剩 ${num(h.health, 1)} 点，位置 ${pos(h.pos)}${typeof h.fallDistance === 'number' ? `，摔落距离 ${num(h.fallDistance, 2)} 格` : ''}`)
    }
  }
  if (record.fell) lines.push(`掉出场地：第 ${record.fell.edgeTick} tick 在 ${pos(record.fell.edge)} 离开场地边缘，第 ${record.fell.tick} tick 掉到 ${pos(record.fell.pos)}。`)
  if (record.dead) lines.push(`死亡：第 ${record.dead.tick} tick，${SOURCE_TEXT[record.dead.source] ?? record.dead.source}（${record.dead.source}），位置 ${pos(record.dead.pos)}。`)
  lines.push('你走过的路（每秒一个点；没写"在空中"的就是站在地上）：')
  lines.push(...traceLines(record))
  if (record.motionFile) {
    lines.push(record.type === 'route'
      ? '逐 tick 的位置、水平速度、朝向和按键，以及离路线当前段（线段）的横向距离（超过走廊半宽就是偏离）和朝向偏差，可以用 bt_inspect（what: "motion"）按 tick 范围查；概览里有每次偏离、每段离路线最远的时刻。'
      : '逐 tick 的位置、水平速度、朝向和按键，以及相对起点 → 终点连线（只是量偏差的尺子）的横向偏差和朝向偏差，可以用 bt_inspect（what: "motion"）按 tick 范围查；概览里有离连线最远、离终点最近却没到达的时刻。')
  }
  return lines.join('\n')
}

/** 路线题的判定说明（第七稿 Q14）：走廊半宽和上限、每个路线点到达的 tick、每次偏离、超出上限 */
function routeLines(record) {
  const lines = []
  const legs = (record.points?.length ?? 0) + 1
  lines.push(`路线：起点 → ${record.points.map((_, i) => i + 1).join(' → ')}${record.points.length ? ' → ' : ''}终点，共 ${legs} 段；走廊半宽 ${record.width} 格，偏离上限 ${record.offLimit} 格。`)
  const passed = record.route?.passed ?? []
  record.points.forEach((p, i) => {
    const t = passed[i]
    lines.push(`  ${i + 1}. ${pos(p)}：${typeof t === 'number' ? `第 ${t} tick 到达` : '没有到达'}`)
  })
  lines.push(...legTimeLines(record))
  const offs = record.route?.off?.events ?? []
  if (!offs.length && !record.offroute) lines.push('偏离：全程没有偏离路线。')
  else if (offs.length) {
    lines.push(`偏离：${offs.length} 次，最远 ${num(record.route?.off?.max, 2)} 格：`)
    for (const e of offs) lines.push(`  - 第 ${e.leg} 段，第 ${e.from}–${typeof e.to === 'number' ? `${e.to} tick` : `? tick（没有回到路线）`}，最远 ${num(e.max, 2)} 格`)
  }
  if (record.offroute) lines.push(`偏离超出上限：第 ${record.offroute.tick} tick 在 ${pos(record.offroute.pos)}，离第 ${record.offroute.leg} 段 ${num(record.offroute.dist, 2)} 格，本轮结束。`)
  return lines
}

/**
 * 各段用时（候选评估证据补充设计方案 E1）：段长、起点 / 终点处的转角、用时、平均速度。只列事实：
 * 跨路线比较时可以拿转角、段长相近的段对着看，不用每轮自己按逐 tick 记录去拼。
 * 段长、转角来自出题（routeTask 的 legs：第 k 段的 turn 是它起点处的转角）；起止 tick：开始移动 → 各点到达 → 终点到达。
 */
function legTimeLines(record) {
  const legs = record.legs ?? []
  if (!legs.length) return []
  const passed = record.route?.passed ?? []
  const ticks = [record.final?.started ?? null, ...legs.slice(0, -1).map((_, i) => passed[i] ?? null), record.final?.reachedTick ?? null]
  const label = (i) => (i === 0 ? '起点' : i === legs.length ? '终点' : String(i))
  const turn = (t) => (typeof t === 'number' ? `${t}°` : '—')
  const lines = ['各段用时（段长 = 两点格心的水平距离；转角 = 这一段起点 / 终点处折线方向的改变量）：']
  legs.forEach((leg, i) => {
    const from = ticks[i], to = ticks[i + 1]
    const time = typeof from === 'number' && typeof to === 'number' && to >= from
      ? `${to - from} tick${to > from ? `（${num(leg.length / (to - from), 3)} 格/tick）` : ''}`
      : '没有到达'
    lines.push(`  第 ${i + 1} 段 ${label(i)} → ${label(i + 1)}：${num(leg.length, 1)} 格，起点处 ${turn(leg.turn)}，终点处 ${turn(legs[i + 1]?.turn)}，${time}`)
  })
  return lines
}

const GROUND_TEXT = { flat: '平地', synthetic: '模拟起伏地形', terrain: '真实世界地形' }

/**
 * 任务文案里的地面说明（§8 第 18 条）：只写地面是什么样，不写台阶在哪、路线绕没绕开悬崖、该怎么走。
 * 2026-12-01 之前三种地形同一份文案：模拟起伏的两轮规划都没查地形、直接套用"平地折线走廊题"的胶囊，复盘再去改平地胶囊。
 */
export const GROUND_FACT = {
  flat: '地面是平的，没有高低起伏。',
  synthetic: '地面有起伏：有台阶、坎和坡，场地里还有悬崖和坑。',
  terrain: '地面是从真实世界复制来的地形：有起伏，可能有树、水和各种方块。'
}

// ── 文案（Q7）───────────────────────────────────────────────────────────

const coord = (p) => `(${p[0].toFixed(1)}, ${Number.isInteger(p[1]) ? p[1] : p[1].toFixed(1)}, ${p[2].toFixed(1)})`
export const pointsText = (picked) => picked.points.map((p, i) => `${i + 1}. ${coord(p)}`).join('\n')
/** 走廊半宽、上限：整数不带小数点 */
const metres = (v) => String(Math.round(v * 100) / 100)

// ── 题型 ─────────────────────────────────────────────────────────────────

function makeTask(type) {
  return {
    type,
    options: type === 'route' ? ['ground', 'memory', 'size', 'points', 'edge', 'turn', 'width', 'offLimit', 'dist', 'offset'] : ['ground', 'memory', 'size', 'dist', 'offset'],

    setup(trainer, arena, arenaConfig, args) {
      if (args.item) throw new Error(`${type === 'route' ? '路线题' : '寻路题'}没有 item= 选项`)
      return { arena, arenaConfig, options: landOptions(type, args, arenaConfig) }
    },

    startText(ctx) {
      const o = ctx.options
      const parts = [`ground=${o.ground}`, `memory=${o.memory}`, `size=${o.grounds.map((g) => rangeText(o.size[g])).join('/')}`]
      if (type === 'route') parts.push(`points=${rangeText(o.points)}`, `edge=${rangeText(o.edge)}`, `turn=${o.turn ?? '不限'}`, `width=${o.width}`, `offLimit=${o.offLimit}`)
      parts.push(`dist=${o.grounds.map((g) => `${o.dist[g].lo}-${o.dist[g].hi}`).join('/')}`)
      parts.push(`offset=${rangeText(o.offset)}`)
      return parts.join('，')
    },

    batchFields() {
      return {}
    },

    sample(ctx, seed) {
      return sampleLandRound(seed, ctx.options)
    },

    preview(ctx, picked, seed, call) {
      return previewLandRound(picked, ctx.options, call)
    },

    label(ctx, picked, seed) {
      const g = GROUND_TEXT[picked.ground] ?? picked.ground
      // 题目说明只给控制台和训练日志看，不进 agent 的会话（第四稿 Q20 的"几个靠边"可以写）
      const edges = picked.edgePoints?.length ? `（${picked.edgePoints.length} 个靠边）` : ''
      const turns = (picked.legs ?? []).map((l) => l.turn).filter((t) => typeof t === 'number')
      const what = type === 'route'
        ? `路线：${g} ${picked.size}×${picked.size}，${picked.points.length + 1} 段 ${Math.round(picked.reference?.length ?? 0)} 格${turns.length ? `，最大转角 ${Math.max(...turns)}°` : ''}${edges}，宽 ${metres(picked.routeWidth)}`
        : `寻路：${g} ${picked.size}×${picked.size}，${Math.round(picked.dist)} 格`
      return `${what}，${picked.memory === 'prefill' ? '预填' : '不预填'}（seed=${seed}）`
    },

    record(ctx, picked) {
      return {
        target: `${type}:${picked.ground}`,
        type, ground: picked.ground, memory: picked.memory, size: picked.size,
        offset: picked.offset ?? null, edgePoints: type === 'route' ? (picked.edgePoints ?? []) : null,
        window: picked.window ?? null, relief: picked.relief ?? null, cliffs: picked.cliffs ?? null, scan: picked.scan ?? null, rejected: picked.rejected ?? [],
        start: picked.start, points: picked.points, goal: picked.goal, yaw: picked.yaw, dist: picked.dist,
        ...(type === 'route' ? { legs: picked.legs ?? [], width: picked.routeWidth, offLimit: picked.offLimit } : {}),
        reference: picked.reference,
        thinkMs: null, moveTicks: null, ratio: null, route: null,
        hurt: false, damage: 0, damageEvents: [], fell: null, dead: null, offroute: null, trace: [], memoryInfo: null,
        doomed: null, doomedMs: null, faults: [], final: null, reached: false, reachedMs: null
      }
    },

    prepareParams(ctx, picked, seed) {
      return {
        station: 'land', seed, watch: [], dayTime: 1000, items: [],
        land: {
          kind: type, start: picked.start, yaw: picked.yaw, points: picked.points, goal: picked.goal, markers: ctx.options.markers, memory: picked.memory,
          ...(type === 'route' ? { width: picked.routeWidth, offLimit: picked.offLimit } : {})
        }
      }
    },

    afterPrepare(ctx, picked, data) {
      const info = data?.land
      if (!info) return { error: 'arena/prepare: no land info (mod 版本太旧？)', fields: {} }
      const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-6)
      if (!same(info.start, picked.start) || !same(info.goal, picked.goal) || info.points?.length !== picked.points.length || !picked.points.every((p, i) => same(info.points[i], p))) {
        return { error: `arena/prepare: 起点、路线点、终点和题目不一致（${JSON.stringify({ start: info.start, points: info.points, goal: info.goal })}）`, fields: {} }
      }
      // 第七稿（L8）：旧 mod 不认识 width / offLimit，还按"走进格子"判——停止整组
      if (type === 'route' && (info.judge !== 'corridor' || Math.abs((info.width ?? NaN) - picked.routeWidth) > 1e-9 || Math.abs((info.offLimit ?? NaN) - picked.offLimit) > 1e-9)) {
        return { error: 'arena/prepare: mod 不支持路线题的走廊判定（第七稿），需要重新编译 mod', fields: {} }
      }
      const memory = data.memory
      if (!memory || memory.error) return { error: `arena/prepare: 记忆没有清除 / 预填好（${memory?.error ?? 'no memory info'}）`, fields: { memoryInfo: memory ?? null } }
      return { fields: { memoryInfo: { mode: memory.mode, cleared: memory.cleared, prefilled: memory.prefilled } } }
    },

    instruction(ctx, picked, prompts) {
      // Q7：写目标和规则；不说怎么走、怎么查记忆、怎么规划，不说场地多大、掉下去会怎样、记忆里有没有预填。
      // 地面是什么样（GROUND_FACT）是题目的事实，要写（§8 第 18 条）
      if (!GROUND_FACT[picked.ground]) throw new Error(`没有地面说明：ground=${picked.ground}`)
      return renderTemplate(prompts.training[type], {
        start: coord(picked.start), goal: coord(picked.goal), ground: GROUND_FACT[picked.ground], n: picked.points.length, legs: picked.points.length + 1, points: pointsText(picked),
        width: type === 'route' ? metres(picked.routeWidth) : '', limit: type === 'route' ? metres(picked.offLimit) : ''
      })
    },

    doomed(ctx, picked, status) {
      return doomedReason(status)
    },

    finish(ctx, picked, { final, stopped, timedOut, taskState, t0, doomed }) {
      const judged = judgeLand({ stopped, timedOut, taskState, final, picked, doomed })
      const land = final?.land ?? null
      const moveTicks = land?.reachedTick !== null && land?.reachedTick !== undefined && typeof land?.started === 'number' ? land.reachedTick - land.started : null
      const reachedAtMs = final?.reachedAtMs ?? land?.reachedAtMs ?? null
      const damageEvents = land?.damage ?? []
      return {
        outcome: judged.outcome, reached: judged.reached, faults: judged.faults,
        thinkMs: typeof land?.startedAtMs === 'number' ? land.startedAtMs - t0 : null,
        moveTicks,
        ratio: moveTicks !== null && picked.reference?.ticks ? Math.round((moveTicks / picked.reference.ticks) * 1000) / 1000 : null,
        route: land?.route ?? null,
        hurt: damageEvents.length > 0,
        damage: land?.hurt?.total ?? 0,
        damageEvents,
        fell: land?.fell ?? null,
        dead: land?.dead ?? null,
        offroute: land?.offroute ?? null,
        trace: land?.trace ?? [],
        // 第五稿 Q22：完整的逐 tick 移动记录，训练器写进 runtime/training/motion/<taskId>.json，不进 jsonl
        motion: motionOf(land, picked),
        doomed: doomed ? (land?.dead ? DOOMED_DIED : land?.fell ? DOOMED_FELL : land?.offroute ? DOOMED_OFFROUTE : DOOMED_FELL) : null,
        doomedMs: doomed ? doomed.at - t0 : null,
        reachedMs: reachedAtMs !== null ? reachedAtMs - t0 : null,
        final: land ? { started: land.started ?? null, reachedTick: land.reachedTick ?? null, pos: land.pos ?? null, tick: land.tick ?? null } : null
      }
    },

    timings(record) {
      return [['到达用时', record.reachedMs]]
    },

    debrief(record) {
      return debriefText(record)
    },

    annotate(record) {
      return {
        type, ground: record.ground, memory: record.memory, moveTicks: record.moveTicks ?? null, ratio: record.ratio ?? null, hurt: record.hurt ?? null,
        ...(type === 'route' ? { offCount: record.route?.off?.count ?? null, offMax: record.route?.off?.max ?? null } : {}),
        debrief: record.outcome ? debriefText(record) : null
      }
    }
  }
}

export const route = makeTask('route')
export const goal = makeTask('goal')
