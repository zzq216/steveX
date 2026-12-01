import fs from 'node:fs'
import path from 'node:path'

import { buildProfile } from './profile.js'

/**
 * 任务历史（任务历史与复盘评估设计方案 H4–H9）。
 *
 *   <dir>/<taskId>.json        一个任务一条记录：指令、指标、成本画像、最终树、用到的胶囊、复盘评估、前驱
 *   <dir>/index.json           检索用的摘要（task_search 只读它）
 *   <dir>/archive/<taskId>.json 归档的记录（H9）
 *   <capsulesDir>/notes.json   胶囊的已知问题（H8）：和 stats.json 一样在条目之外，不改哈希
 *
 * 系统给证据、agent 写结论：成本画像由 profile.js 算；问题与改进设想只来自复盘里的 task_assess。
 * 问题状态 open（待验证）→ resolved / wrong / blocked，由下一次参考了这条记录（task_get）的任务在复盘时核对（H7）。
 * blocked = 受现有能力限制：不再进核对队列，仍作为胶囊的已知问题可见；记问题时也可以直接标 blocked（2026-11-07）。
 * 只列这次能核对的（2026-11-21）：挂在胶囊上的问题，这次没执行到那个胶囊就不列；已经被 reviewOpenMax 次复盘核为 open
 * （一直没有新证据）的不再列。没列的照样是 open，task_get 与 capsule_get 里看得到。
 * 问题跟着胶囊走（2026-11-30）：where 是子树里的节点时也挂到那棵子树上（notes.json 带 node）；复盘时除了参考过的任务，
 * 挂在这次执行过的胶囊上的 open 问题也进核对队列（reviewQueue），请求里列前 capsuleIssuesMax 条，其余 bt_inspect what=issues 翻页。
 */
const VERSION = 1
const KINDS = ['cost', 'time', 'turns', 'fragile', 'other']
// deferred（候选与问题核对改进设计方案 §3.1）：等某个候选有结论；不计入核为 open 的次数，等着的时候不列出
const REVIEW_STATUS = ['resolved', 'open', 'wrong', 'blocked', 'deferred']
const ISSUE_STATUS = ['open', 'blocked']
const ISSUE_FIELDS = ['where', 'node', 'kind', 'problem', 'evidence', 'idea', 'status']
/** 事件只为还没写记录的任务缓存；最多留这么多个任务 */
const KEEP_EVENT_TASKS = 3

export const HISTORY_DEFAULTS = Object.freeze({
  // capsuleIssuesMax（2026-11-30）：复盘请求里"挂在这次执行过的胶囊上"的问题一次列几条，其余用 bt_inspect what=issues 翻页
  profileTop: 10, repeatMin: 3, reviewMax: 10, issuesMax: 5, reviewOpenMax: 2, capsuleIssuesMax: 10,
  treeChars: 8000, archiveUnseenDays: 30, maxActive: 500
})

/**
 * review 里的一项指向哪条以往问题。issue 照说明写序号（数字或数字字符串）；
 * 也认 record 写成 "task-x#0" / "task-x [0]…"，以及 issue 抄了那条问题的原文（只匹配到一条时）。
 */
function reviewTarget(item, openRecords) {
  const raw = String(item?.record ?? '').trim()
  const head = /^(task-[\w-]*\w)\s*(?:(?:#|\[)\s*(\d+))?/.exec(raw)
  const record = head ? head[1] : raw
  let issue = item?.issue
  if (typeof issue === 'string' && /^\s*\[?\s*\d+\s*\]?\s*$/.test(issue)) issue = Number(issue.replace(/[[\]\s]/g, ''))
  if ((issue === undefined || issue === null || issue === '') && head?.[2] !== undefined) issue = Number(head[2])
  if (typeof issue === 'string' && issue.trim()) {
    const text = issue.trim()
    const hits = (openRecords.find((r) => r.taskId === record)?.issues ?? [])
      .filter((it) => text.includes(it.problem.slice(0, 20)) || it.problem.includes(text) || text === it.where || text.startsWith(`${it.where}（`))
    if (hits.length === 1) issue = hits[0].index
  }
  return { record, issue }
}

export class TaskHistory {
  /**
   * @param {object} options
   * @param {string|null} options.dir          记录目录；null = 只在内存里（测试）
   * @param {string|null} [options.capsulesDir] 胶囊库目录（notes.json）
   * @param {object} [options.config]          HISTORY_DEFAULTS 的覆盖
   */
  constructor({ dir = null, capsulesDir = null, config = {}, now = () => Date.now() } = {}) {
    this.dir = dir
    this.notesFile = capsulesDir ? path.join(capsulesDir, 'notes.json') : null
    this.config = { ...HISTORY_DEFAULTS, ...config }
    this.now = now
    this.events = new Map() // taskId → 事件
    this.memory = new Map() // dir 为 null 时的记录
    this.index = this.loadIndex()
    this.notes = this.loadNotes()
  }

  // ── 事件与成本画像（H1）──────────────────────────────────────────────────

  /** 执行器的一条事件（executor.on('event')）。 */
  observe(record) {
    const taskId = record?.taskId
    if (!taskId) return
    let list = this.events.get(taskId)
    if (!list) {
      this.events.set(taskId, list = [])
      while (this.events.size > KEEP_EVENT_TASKS) this.events.delete(this.events.keys().next().value)
    }
    list.push(record)
  }

  profile(taskId) {
    const events = this.events.get(taskId)
    return events ? buildProfile(events, { top: this.config.profileTop, repeatMin: this.config.repeatMin }) : null
  }

  /** 这次任务里出现过的节点 id 与胶囊引用（task_assess 校验 where 用）：事件 + 最终树规格 */
  known(taskId, spec = null) {
    const ids = new Set()
    const refs = new Set()
    for (const e of this.events.get(taskId) ?? []) {
      if (e.event !== 'node') continue
      ids.add(e.id)
      if (e.ref) refs.add(e.ref)
    }
    walk(spec, (key, value) => {
      if (key === 'id') ids.add(value)
      else if (['ref', 'use', 'compute', 'cond'].includes(key) && /^(code|trees|task)\//.test(value)) refs.add(value)
    })
    return { ids, refs }
  }

  // ── 评估（H2、H3）────────────────────────────────────────────────────────

  /**
   * 校验 task_assess 的参数。@returns {{ ok: true, assessment } | { ok: false, errors: string[] }}
   * @param {object} args          { issues?, none?, review? }
   * @param {object} context       { taskId, spec, predecessors: string[] }
   */
  /**
   * context 另有（候选与问题核对改进设计方案 §3）：candidateKeys = 此刻有候选的胶囊名（deferred 只能等它们）；
   * factExists(name) = 事实库里有没有这条（出处检查）；stillWaiting(waitingFor, since) = deferred 的问题还在不在等（见 reviewable）
   */
  checkAssessment(args, { taskId, spec, predecessors = [], candidateKeys = null, factExists = null, stillWaiting = null, savedCandidates = null, candidateNodes = null, registryHash = null }) {
    const errors = []
    const issues = Array.isArray(args.issues) ? args.issues : args.issues == null ? [] : null
    if (issues === null) errors.push('issues 要是数组')
    const none = typeof args.none === 'string' && args.none.trim() ? args.none.trim() : null
    if (issues && issues.length === 0 && !none) errors.push('没有问题时写 none（为什么没有问题）；有问题时写 issues')
    if (issues && issues.length > 0 && none) errors.push('issues 和 none 只能写一个')
    if (issues && issues.length > this.config.issuesMax) errors.push(`issues 最多 ${this.config.issuesMax} 条（只记最重要的）`)
    const { ids, refs } = this.known(taskId, spec)
    const cleaned = []
    for (const [i, issue] of (issues ?? []).entries()) {
      const at = `issues[${i}]`
      if (!issue || typeof issue !== 'object') { errors.push(`${at} 要是对象`); continue }
      // 不认识的字段报错，不悄悄丢（2026-11-30：复盘写了 node，被丢掉了）
      const unknown = Object.keys(issue).filter((k) => !ISSUE_FIELDS.includes(k))
      if (unknown.length) errors.push(`${at} 不认识的字段 ${unknown.join(', ')}（可用：${ISSUE_FIELDS.join(' / ')}）`)
      const where = typeof issue.where === 'string' ? issue.where.trim() : ''
      if (!where) errors.push(`${at}.where 必填：节点 id 或胶囊引用`)
      else if (!ids.has(where) && !matchesRef(where, refs)) errors.push(`${at}.where "${where}" 不在这次的树里（写节点 id，或树里用到的胶囊引用，可以不带 @hash）`)
      // node（2026-11-30）：where 写子树引用时，问题在子树里的哪个节点（子树里的 id，如 "c.2.1.5.1"）
      const node = typeof issue.node === 'string' ? issue.node.trim().replace(/^\/+/, '') : ''
      if (issue.node !== undefined) {
        if (!node) errors.push(`${at}.node 要是非空字符串（子树里的节点 id，如 "c.2.1.5.1"）`)
        else if (!/^trees\//.test(where)) errors.push(`${at}.node 只和子树引用一起写（where 是 "trees/…"）；where 已经是节点 id（如 "n1.6/c.2.1"）时不用写 node`)
        else if (ids.size && ![...ids].some((id) => id.endsWith(`/${node}`))) errors.push(`${at}.node "${node}" 不在这次执行过的子树节点里（写子树里的 id，如 events 里 "n1.6/c.2.1.5.1" 斜杠后面那段）`)
      }
      if (!KINDS.includes(issue.kind)) errors.push(`${at}.kind 要是 ${KINDS.join(' / ')} 之一`)
      for (const field of ['problem', 'evidence']) if (typeof issue[field] !== 'string' || !issue[field].trim()) errors.push(`${at}.${field} 必填`)
      if (issue.idea !== undefined && typeof issue.idea !== 'string') errors.push(`${at}.idea 要是字符串`)
      if (issue.status !== undefined && !ISSUE_STATUS.includes(issue.status)) errors.push(`${at}.status 要是 ${ISSUE_STATUS.join(' / ')} 之一（不写 = open）`)
      cleaned.push({
        where, ...(node ? { node } : {}), kind: issue.kind, problem: String(issue.problem ?? '').trim(), evidence: String(issue.evidence ?? '').trim(),
        ...(typeof issue.idea === 'string' && issue.idea.trim() ? { idea: issue.idea.trim() } : {}),
        ...(issue.status === 'blocked' ? { status: 'blocked' } : {})
      })
    }
    const review = []
    // 能核对的 = 复盘请求里列的 + 挂在这次执行过的胶囊上、没列出来的（bt_inspect what=issues 翻得到的，2026-11-30）
    const queue = this.reviewQueue(taskId, predecessors, { stillWaiting, registryHash })
    const openRecords = [...queue.records, ...groupByTask(queue.extra)]
    const open = new Map(openRecords.flatMap((r) => r.issues.map((issue) => [`${r.taskId}#${issue.index}`, issue])))
    const listed = [...open.keys()].map((key) => { const [record, index] = key.split('#'); return `{ record: "${record}", issue: ${index} }` })
    // 按节点归组（2026-11-30）：{ group, status, evidence } 展开成组里的每一条，各自照常校验
    const groups = new Map(groupByNode(queue.extra).map((g) => [g.group, g]))
    const items = []
    for (const [i, item] of (Array.isArray(args.review) ? args.review : []).entries()) {
      if (item && typeof item === 'object' && item.group !== undefined) {
        const g = groups.get(String(item.group).trim())
        if (!g) { errors.push(`review[${i}].group "${item.group}" 不在这次的核对队列里（组名照复盘请求 / bt_inspect what=issues 里写的抄，如 "trees/walk.points-in-order#c.2.1.5.1"）`); continue }
        if (item.record !== undefined || item.issue !== undefined) { errors.push(`review[${i}]：写了 group 就不写 record / issue`); continue }
        const { group: _g, ...rest } = item
        for (const it of g.items) items.push({ at: `review[${i}]（组 ${g.group} 的 ${it.taskId}#${it.issue.index}）`, item: { ...rest, record: it.taskId, issue: it.issue.index } })
      } else items.push({ at: `review[${i}]`, item })
    }
    for (const { at, item } of items) {
      const { record, issue } = reviewTarget(item, openRecords)
      if (!open.has(`${record}#${issue}`)) {
        errors.push(listed.length
          ? `${at}：对不上待验证的问题（record=${JSON.stringify(item?.record)}，issue=${JSON.stringify(item?.issue)}）。record 写任务 id，issue 写复盘请求里该问题前面方括号中的序号（数字）；这次能核对的是：${listed.join('、')}`
          : `${at}：这次没有可核对的以往问题（复盘请求里没有列出），不用写 review`)
      }
      const status = item?.status
      if (!REVIEW_STATUS.includes(status)) errors.push(`${at}.status 要是 ${REVIEW_STATUS.join(' / ')} 之一`)
      if (typeof item?.evidence !== 'string' || !item.evidence.trim()) errors.push(`${at}.evidence 必填：凭什么这么判断（如这次的指标）`)
      // §3.1 等候选：waitingFor 必须是此刻有候选的胶囊
      let waitingFor = null
      if (status === 'deferred') {
        const name = typeof item?.waitingFor === 'string' ? item.waitingFor.trim().replace(/@.*$/, '') : ''
        if (!name) errors.push(`${at}.waitingFor 必填（status 是 deferred）：等的是哪个胶囊的候选，写胶囊名，如 "trees/walk.points-in-order"`)
        else if (!candidateKeys?.has(name)) errors.push(`${at}.waitingFor "${name}" 现在没有候选：deferred 只能等一个已有的、或本次复盘存下的候选。没有候选就把设想做成候选，或核成别的状态并写出出处`)
        else {
          // 2026-11-30 补：只能等"改同一处"的候选——候选位被占不是理由（一个候选可以带几处改动）
          const miss = this.nodeMismatch(record, open.get(`${record}#${issue}`), name, candidateNodes)
          if (miss) errors.push(`${at}：这条问题在 ${name} 的 ${miss.node}，它等的候选改的是 ${miss.changed.join('、')}，不是同一处，不算冲突——"候选位被占用"不是 deferred 的理由。把设想做进这个候选（versionNote.changes 多写一处改动）再核 open；或核为 blocked（写明现有哪条命令做不到）/ wrong（带出处）`)
          else waitingFor = name
        }
      } else if (item?.waitingFor !== undefined) errors.push(`${at}.waitingFor 只和 status: "deferred" 一起写`)
      // §3.2 有设想的问题：再次核为 open、核为 wrong / blocked 要有出处
      const target = open.get(`${record}#${issue}`)
      // 2026-11-30 补：出处被拿来证明"问题还在"，设想却一直没动——核为 open 达 reviewOpenMax 次后不能再只核 open，
      // 除非这次复盘存下了这个胶囊的候选（设想做进了候选）
      const capsule = target?.idea ? this.issueCapsule(record, target) : null
      // 存下的候选要改到这条问题所在的节点，才算"设想做进了候选"（2026-11-30 补）
      const unrelated = capsule && savedCandidates?.has(capsule) ? this.nodeMismatch(record, target, capsule, candidateNodes) : null
      const madeCandidate = Boolean(capsule && savedCandidates?.has(capsule) && !unrelated)
      const opens = target ? openReviews(target) : 0
      if (target?.idea && status === 'open' && opens >= this.config.reviewOpenMax && unrelated) {
        errors.push(`${at}：这条问题在 ${capsule} 的 ${unrelated.node}，这次存下的候选改的是 ${unrelated.changed.join('、')}，没改到它，不算设想做进了候选。把这处改动也写进候选（versionNote.changes 多写一处）后再核 open；或核为 deferred（只在两处确实改同一个节点时）/ blocked / wrong`)
      } else if (target?.idea && status === 'open' && opens >= this.config.reviewOpenMax && !madeCandidate) {
        errors.push(`${at}：这条有设想的问题已被复盘核为 open ${opens} 次，不能再只核 open（写"问题还在"的实测不算处理了设想）。四选一：把设想做成${capsule ? ` ${capsule} 的` : ''}候选（先用 capsule_save 存候选，再核 open、写明做进了哪个候选）；核为 deferred 等一个已有的候选；核为 blocked，写明现有的哪条命令 / 工具做不到什么；核为 wrong，带出处说明设想行不通`)
      } else if (target?.idea && status === 'blocked' && !hasCitation(item?.evidence, factExists) && !namesCommand(item?.evidence)) {
        errors.push(`${at}：有设想的问题核为 blocked，要写明缺的是什么能力——现有的哪条命令 / 工具（如 blackboard/compare、key/up）做不到什么，或给出出处（事实名、实测 tick、源码行号）`)
      } else if (target?.idea && status !== 'blocked' && !madeCandidate && needsCitation(target, status) && !hasCitation(item?.evidence, factExists)) {
        errors.push(`${at}：这条问题有设想${status === 'open' ? '、以往已被复盘核为 open 过' : ''}，核为 ${status} 要在 evidence 里写出处——事实库里的事实名、实测（任务 id 或"本任务 / 这次"加 tick，如 "tick 1194–1198"）、或源码（xxx.java 加行号）。拿不出出处：把设想做成候选，或标 deferred 等某个已有的候选`)
      }
      review.push({ record, issue, status, evidence: String(item?.evidence ?? '').trim(), ...(waitingFor ? { waitingFor } : {}), ...(status === 'blocked' && registryHash ? { registryHash } : {}) })
    }
    if (args.review !== undefined && !Array.isArray(args.review)) errors.push('review 要是数组')
    if (errors.length) return { ok: false, errors }
    return { ok: true, assessment: { issues: cleaned, none, review } }
  }

  // ── 记录（H4）────────────────────────────────────────────────────────────

  /**
   * 任务结束（复盘结束，或不复盘时）写一条记录。
   * @param {object} input
   * @param {{ taskId, goal, state, result?, finishedBy?, spec?, versions? }} input.task
   * @param {string} [input.tree]           最终树的文本（renderTree）
   * @param {object|null} [input.assessment] checkAssessment 的结果
   * @param {string[]} [input.predecessors]
   * @param {{ turns?: number, tokens?: object|null }} [input.usage]
   * @param {object} [input.training]
   * @returns {object} 写下的记录
   */
  record({ task, tree = '', assessment = null, predecessors = [], usage = {}, training = null, candidates = null }) {
    const taskId = task.taskId
    const profile = this.profile(taskId)
    // 同一个任务再写一次（手动 /bt reflect 补评估）：看过的次数、前驱沿用
    const prev = this.read(taskId)
    const capsules = [...new Set((profile?.capsules ?? []).map((c) => c.ref).concat([...this.known(taskId, task.spec).refs]))].filter((r) => !r.startsWith('task/')).sort()
    const issues = (assessment?.issues ?? []).map((issue, index) => ({ index, ...issue, status: issue.status === 'blocked' ? 'blocked' : 'open' }))
    const record = {
      version: VERSION,
      taskId,
      at: new Date(this.now()).toISOString(),
      goal: task.goal ?? '',
      outcome: task.state ?? profile?.outcome ?? null,
      ...(task.finishedBy ? { by: task.finishedBy } : {}),
      ...(task.result ? { result: String(task.result).slice(0, 500) } : {}),
      metrics: {
        execMs: profile?.execMs ?? null, waitMs: profile?.waitMs ?? null, durationMs: profile?.durationMs ?? null,
        modCalls: profile?.modCalls ?? null, actions: profile?.actions ?? null, reads: profile?.reads ?? null,
        nodeRuns: profile?.nodeRuns ?? null, turns: usage.turns ?? null, tokens: usage.tokens ?? null,
        planMs: usage.planMs ?? null, reflectMs: usage.reflectMs ?? null, reflectTokens: usage.reflectTokens ?? null,
        // 事实库写入挪到复盘设计方案 E6：任务回合查源码的次数、复盘写成的事实条数
        sourceReads: usage.sourceReads ?? null, factWrites: usage.factWrites ?? null
      },
      profile,
      tree,
      spec: task.spec ?? null,
      capsules,
      keywords: keywordsOf(task.goal, capsules),
      assessment: assessment ? { issues, none: assessment.none ?? null, review: assessment.review ?? [] } : null,
      predecessors: [...new Set([...(prev?.predecessors ?? []), ...predecessors])],
      retrieved: prev?.retrieved ?? { count: 0, last: null },
      // 候选版本实测设计方案 D6：这个任务用到的候选 [{ ref, current, ran }]
      ...(candidates?.length ? { candidates } : prev?.candidates ? { candidates: prev.candidates } : {}),
      ...(training ? { training } : {})
    }
    this.writeRecord(record)
    this.index[taskId] = summaryOf(record)
    for (const issue of issues) this.addNote(record, issue)
    if (assessment?.review?.length) this.applyReview(taskId, assessment.review)
    // 淘汰规则 1（H9）：前驱的问题都核对完了，又有了后继 → 归档
    for (const id of record.predecessors) {
      const prev = this.read(id)
      if (prev && !prev.archived && (prev.assessment?.issues ?? []).every((issue) => issue.status !== 'open')) this.archive(id, 'closed: all issues reviewed and a later task built on it')
    }
    this.saveIndex()
    return record
  }

  /** 给已有的记录补字段（训练器写 training 标记）。@returns {object|null} */
  annotate(taskId, fields) {
    const rec = this.read(taskId)
    if (!rec) return null
    Object.assign(rec, fields)
    this.writeRecord(rec)
    if (this.index[taskId]) {
      this.index[taskId] = summaryOf(rec)
      this.saveIndex()
    }
    return rec
  }

  applyReview(reviewerId, review) {
    for (const item of review) {
      const prev = this.read(item.record)
      const issue = prev?.assessment?.issues?.find((x) => x.index === item.issue)
      if (!issue) continue
      const at = new Date(this.now()).toISOString()
      issue.status = item.status
      if (item.status === 'deferred') {
        issue.waitingFor = item.waitingFor ?? null
        issue.deferredAt = at
      } else {
        delete issue.waitingFor
        delete issue.deferredAt
      }
      // blocked 时的命令表指纹（2026-11-30）：以后命令表变了（加了命令 / 改了说明），有设想的 blocked 问题重新列出
      if (item.status === 'blocked' && item.registryHash) issue.blockedRegistry = item.registryHash
      else delete issue.blockedRegistry
      issue.reviews = [...(issue.reviews ?? []), { by: reviewerId, status: item.status, evidence: item.evidence, ...(item.waitingFor ? { waitingFor: item.waitingFor } : {}), at }]
      this.writeRecord(prev)
      if (this.index[item.record]) this.index[item.record] = summaryOf(prev)
      this.updateNote(`${item.record}#${item.issue}`, item.status)
    }
  }

  /**
   * 这些记录里还待验证的问题（复盘请求列给 agent 核对，H7）。
   * 给了 taskId（正在复盘的任务）：只列这次能核对的（见文件头）；omitted = 没列的条数。
   */
  openIssues(taskIds, { taskId = null, stillWaiting = null, registryHash = null } = {}) {
    const ran = taskId ? this.ranCapsules(taskId) : null
    const out = []
    for (const id of taskIds) {
      const rec = this.read(id)
      const open = (rec?.assessment?.issues ?? []).filter((issue) => issue.status === 'open' || issue.status === 'deferred' || capabilityChanged(issue, registryHash))
      const issues = taskId ? open.filter((issue) => this.reviewable(issue, ran, stillWaiting)) : open
      const omitted = open.length - issues.length
      if (issues.length || omitted) out.push({ taskId: id, goal: rec.goal, issues: issues.slice(0, this.config.reviewMax), ...(omitted ? { omitted } : {}) })
    }
    return out
  }

  /**
   * 复盘的核对队列（2026-11-30）：records = 参考过的任务（predecessors）里的问题，照 openIssues；
   * extra = 挂在这次执行过的胶囊上（notes.json）、还 open、没在 records 里的问题，按记下的时间从新到旧——
   * 不靠规划回合有没有 task_get 过那个任务，问题跟着胶囊走。复盘请求只列 extra 的前 capsuleIssuesMax 条。
   * @returns {{ records: Array<object>, extra: Array<{ taskId, goal, at, capsule, node, issue }> }}
   */
  reviewQueue(taskId, predecessors = [], { stillWaiting = null, registryHash = null } = {}) {
    const records = this.openIssues(predecessors, { taskId, stillWaiting, registryHash })
    const seen = new Set(records.flatMap((r) => r.issues.map((issue) => `${r.taskId}#${issue.index}`)))
    const ran = taskId ? this.ranCapsules(taskId) : null
    const extra = []
    for (const name of [...(ran ?? [])].sort()) {
      for (const note of this.notes.issues[name] ?? []) {
        if ((note.status !== 'open' && note.status !== 'deferred' && note.status !== 'blocked') || seen.has(note.id)) continue
        const [recordId, index] = note.id.split('#')
        if (recordId === taskId) continue
        const rec = this.read(recordId)
        const issue = rec?.assessment?.issues?.find((x) => x.index === Number(index))
        if (!issue || (issue.status !== 'open' && issue.status !== 'deferred' && !capabilityChanged(issue, registryHash)) || !this.reviewable(issue, null, stillWaiting)) continue
        seen.add(note.id)
        extra.push({ taskId: recordId, goal: rec.goal, at: rec.at ?? note.at ?? '', capsule: `${name}${note.hash ? `@${note.hash}` : ''}`, ...(note.node ? { node: note.node } : {}), issue })
      }
    }
    // §3.3 有设想的在前，再按记下的时间从新到旧
    extra.sort((a, b) => (Boolean(b.issue.idea) - Boolean(a.issue.idea)) || (a.at < b.at ? 1 : a.at > b.at ? -1 : a.issue.index - b.issue.index))
    return { records, extra }
  }

  /** 问题挂在哪个胶囊上（名字，不带哈希）：notes.json 里的记录优先，没有就按记录的 where / 规格推；都没有 = null */
  issueCapsule(recordId, issue) {
    const id = `${recordId}#${issue.index}`
    for (const [name, list] of Object.entries(this.notes.issues)) if (list.some((n) => n.id === id)) return name
    const rec = this.read(recordId)
    return rec ? this.noteTarget(rec, issue)?.name ?? null : null
  }

  /** 问题在子树里的哪个节点（notes.json 的 node，或按记录的 where / 规格推）；不知道 = null */
  issueNode(recordId, issue) {
    const id = `${recordId}#${issue.index}`
    for (const list of Object.values(this.notes.issues)) {
      const note = list.find((n) => n.id === id)
      if (note) return note.node ?? null
    }
    const rec = this.read(recordId)
    return rec ? this.noteTarget(rec, issue)?.node ?? null : null
  }

  /**
   * 问题所在的节点和某个胶囊的候选改动的节点不重叠 → { node, changed }；重叠、或查不了（问题没有节点信息、
   * 候选的改动不知道）→ null。重叠 = 同一个节点，或一个在另一个下面。
   */
  nodeMismatch(recordId, issue, capsule, candidateNodes) {
    if (!issue) return null
    const node = this.issueNode(recordId, issue)
    const changed = candidateNodes?.get(capsule)
    if (!node || !changed?.length) return null
    const under = (a, b) => a === b || a.startsWith(`${b}.`)
    return changed.some((c) => under(node, c) || under(c, node)) ? null : { node, changed }
  }

  /** 一条 open 的问题这次还要不要列出来核对。ran = 这次执行过的胶囊名字（null = 不知道，不按它筛） */
  reviewable(issue, ran, stillWaiting = null) {
    // §3.1 等候选的：那个候选还没有结论就不列；stillWaiting 不给 = 当它还在等
    if (issue.status === 'deferred' && issue.waitingFor && (stillWaiting ? stillWaiting(issue.waitingFor, issue.deferredAt ?? '') : true)) return false
    // §3.3 没有设想的：核为 open 达 reviewOpenMax 次不再列；有设想的不因次数退出
    if (!issue.idea && openReviews(issue) >= this.config.reviewOpenMax) return false
    if (ran && /^(code|trees)\//.test(issue.where)) return ran.has(issue.where.split('@')[0])
    return true
  }

  /** 这个任务里执行过的胶囊名字（节点退出事件的 ref，不含草稿）。事件不在内存里 → null */
  ranCapsules(taskId) {
    const events = this.events.get(taskId)
    if (!events) return null
    const names = new Set()
    for (const e of events) {
      if (e.event === 'node' && e.phase === 'exit' && typeof e.ref === 'string' && !e.ref.startsWith('task/')) names.add(e.ref.split('@')[0])
    }
    return names
  }

  // ── 检索（H5）────────────────────────────────────────────────────────────

  /** @returns {Array<object>}  没有匹配 → [] */
  search({ query = '', outcome = null, limit = 20, archived = false } = {}) {
    const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    return Object.values(this.index)
      .filter((row) => (archived || !row.archived) && (!outcome || row.outcome === outcome))
      .map((row) => {
        const hay = [row.goal, ...row.keywords, ...row.capsules].join('\n').toLowerCase()
        return { row, n: words.length ? words.filter((w) => hay.includes(w)).length : 1 }
      })
      .filter(({ n }) => n > 0)
      .sort((a, b) => b.n - a.n || (a.row.at < b.row.at ? 1 : -1))
      .slice(0, Math.max(1, Math.min(limit, 50)))
      .map(({ row }) => ({
        taskId: row.taskId, at: row.at, goal: row.goal, outcome: row.outcome,
        execMs: row.execMs, modCalls: row.modCalls, turns: row.turns,
        openIssues: row.openIssues, capsules: row.capsules.slice(0, 5),
        ...(row.archived ? { archived: true } : {})
      }))
  }

  /**
   * 完整记录（task_get）：树太长时截断，node 给了就只给以它开头的那些行。看过一次记一次（淘汰用）。
   * @returns {object|null}
   */
  get(taskId, { node = null } = {}) {
    const rec = this.read(taskId)
    if (!rec) return null
    rec.retrieved = { count: (rec.retrieved?.count ?? 0) + 1, last: new Date(this.now()).toISOString() }
    this.writeRecord(rec)
    if (this.index[taskId]) {
      this.index[taskId] = summaryOf(rec)
      this.saveIndex()
    }
    let tree = rec.tree ?? ''
    let treeNote = null
    if (node) {
      const lines = tree.split('\n').filter((line) => {
        const head = line.trimStart()
        return head === node || head.startsWith(`${node} `) || head.startsWith(`${node}.`) || head.startsWith(`${node}/`)
      })
      tree = lines.join('\n') || `（树里没有以 ${node} 开头的节点）`
    } else if (tree.length > this.config.treeChars) {
      tree = tree.slice(0, this.config.treeChars)
      treeNote = `树太长，只给了前 ${this.config.treeChars} 字符；用 node 参数看某个节点的子树（如 node: "n1.6"）`
    }
    const { spec, ...rest } = rec
    return { ...rest, tree, ...(treeNote ? { treeNote } : {}) }
  }

  // ── 胶囊的已知问题（H8）──────────────────────────────────────────────────

  /**
   * 问题挂到哪个胶囊上：where 是胶囊引用 → 它；where 是子树里的节点（"n1.6/c.2.1"）→ 包着它的最内层子树（2026-11-30，
   * 之前这类问题只留在任务记录里，下一次用这棵子树时看不到）。where 是 use 节点本身、或任务树自己的节点 → null。
   * @returns {{ name, hash, node? } | null}
   */
  noteTarget(record, issue) {
    if (/^(code|trees)\//.test(issue.where)) {
      const name = issue.where.split('@')[0]
      return { name, hash: issue.where.includes('@') ? issue.where.split('@')[1] : refHash(record.capsules, name), ...(issue.node ? { node: issue.node } : {}) }
    }
    const owner = subtreeOwner(record.spec, issue.where)
    return owner ? { name: owner.ref.split('@')[0], hash: owner.ref.split('@')[1] ?? null, node: owner.node } : null
  }

  addNote(record, issue) {
    const target = this.noteTarget(record, issue)
    if (!target) return false
    const { name, hash, node } = target
    const id = `${record.taskId}#${issue.index}`
    const list = this.notes.issues[name] ?? []
    if (list.some((n) => n.id === id)) return false
    list.push({ id, hash, ...(node ? { node } : {}), kind: issue.kind, problem: issue.problem, evidence: issue.evidence, status: issue.status ?? 'open', at: record.at })
    this.notes.issues[name] = list
    this.saveNotes()
    return true
  }

  updateNote(id, status) {
    let changed = false
    for (const list of Object.values(this.notes.issues)) {
      for (const note of list) if (note.id === id && note.status !== status) { note.status = status; changed = true }
    }
    if (changed) this.saveNotes()
  }

  /** 一个胶囊（名字，可带 @hash）的已知问题：待验证的（open）与受现有能力限制的（blocked）。@returns {Array<object>} */
  notesFor(ref) {
    const name = String(ref).split('@')[0]
    return (this.notes.issues[name] ?? []).filter((note) => note.status === 'open' || note.status === 'blocked' || note.status === 'deferred')
  }

  // ── 淘汰（H9）────────────────────────────────────────────────────────────

  /**
   * 规则 2、3（规则 1 在写记录时执行）。@returns {Array<{ taskId, reason }>}
   * @param {{ apply?: boolean }} [options]  false = 演练，只列出
   */
  gc({ apply = false } = {}) {
    const now = this.now()
    const active = Object.values(this.index).filter((row) => !row.archived)
    const keep = (row) => row.openIssues > 0 && row.retrieved > 0 // 规则 4：还有待验证问题、且被看过
    const out = []
    const cutoff = now - this.config.archiveUnseenDays * 86_400_000
    for (const row of active) {
      if (!keep(row) && row.retrieved === 0 && Date.parse(row.at) < cutoff) out.push({ taskId: row.taskId, reason: `never retrieved in ${this.config.archiveUnseenDays} days` })
    }
    const left = active.filter((row) => !out.some((o) => o.taskId === row.taskId))
    if (left.length > this.config.maxActive) {
      const order = left.filter((row) => !keep(row)).sort((a, b) => (a.retrieved - b.retrieved) || (a.at < b.at ? -1 : 1))
      for (const row of order.slice(0, left.length - this.config.maxActive)) out.push({ taskId: row.taskId, reason: `over ${this.config.maxActive} active records` })
    }
    if (apply) {
      for (const { taskId, reason } of out) this.archive(taskId, reason)
      this.saveIndex()
    }
    return out
  }

  archive(taskId, reason) {
    const rec = this.read(taskId)
    if (!rec || rec.archived) return
    rec.archived = { at: new Date(this.now()).toISOString(), reason }
    if (this.dir) {
      fs.mkdirSync(path.join(this.dir, 'archive'), { recursive: true })
      writeAtomic(path.join(this.dir, 'archive', `${taskId}.json`), JSON.stringify(rec, null, 1) + '\n')
      fs.rmSync(path.join(this.dir, `${taskId}.json`), { force: true })
    } else {
      this.memory.set(taskId, rec)
    }
    if (this.index[taskId]) this.index[taskId] = summaryOf(rec)
  }

  // ── 存储 ─────────────────────────────────────────────────────────────────

  read(taskId) {
    if (!/^[\w.-]+$/.test(String(taskId))) return null
    if (!this.dir) return this.memory.get(taskId) ?? null
    for (const file of [path.join(this.dir, `${taskId}.json`), path.join(this.dir, 'archive', `${taskId}.json`)]) {
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'))
    }
    return null
  }

  writeRecord(rec) {
    if (!this.dir) return void this.memory.set(rec.taskId, rec)
    const file = rec.archived ? path.join(this.dir, 'archive', `${rec.taskId}.json`) : path.join(this.dir, `${rec.taskId}.json`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    writeAtomic(file, JSON.stringify(rec, null, 1) + '\n')
  }

  loadIndex() {
    const file = this.dir && path.join(this.dir, 'index.json')
    if (!file || !fs.existsSync(file)) return {}
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return data.version === VERSION ? data.tasks ?? {} : {}
  }

  saveIndex() {
    if (!this.dir) return
    fs.mkdirSync(this.dir, { recursive: true })
    writeAtomic(path.join(this.dir, 'index.json'), JSON.stringify({ version: VERSION, tasks: this.index }, null, 1) + '\n')
  }

  loadNotes() {
    if (this.notesFile && fs.existsSync(this.notesFile)) {
      const data = JSON.parse(fs.readFileSync(this.notesFile, 'utf8'))
      if (data.version === VERSION) return { version: VERSION, issues: data.issues ?? {} }
    }
    return { version: VERSION, issues: {} }
  }

  saveNotes() {
    if (!this.notesFile) return
    fs.mkdirSync(path.dirname(this.notesFile), { recursive: true })
    writeAtomic(this.notesFile, JSON.stringify(this.notes, null, 1) + '\n')
  }
}

function summaryOf(rec) {
  return {
    taskId: rec.taskId, at: rec.at, goal: rec.goal, outcome: rec.outcome,
    execMs: rec.metrics?.execMs ?? null, modCalls: rec.metrics?.modCalls ?? null, turns: rec.metrics?.turns ?? null,
    planMs: rec.metrics?.planMs ?? null, waitMs: rec.metrics?.waitMs ?? null, reflectMs: rec.metrics?.reflectMs ?? null,
    openIssues: (rec.assessment?.issues ?? []).filter((issue) => issue.status === 'open').length,
    assessed: Boolean(rec.assessment),
    predecessors: rec.predecessors ?? [],
    capsules: (rec.capsules ?? []).map((ref) => ref.split('@')[0]),
    keywords: rec.keywords ?? [],
    retrieved: rec.retrieved?.count ?? 0,
    ...(rec.training ? { training: rec.training } : {}),
    ...(rec.archived ? { archived: true } : {})
  }
}

/** 检索词：指令里的物品 id（含不带命名空间的写法）+ 胶囊名和名字里的各段 */
function keywordsOf(goal, capsules) {
  const words = new Set()
  for (const id of String(goal ?? '').match(/[a-z0-9_]+:[a-z0-9_/.]+/g) ?? []) {
    words.add(id)
    words.add(id.split(':')[1])
  }
  for (const ref of capsules) {
    const name = ref.split('@')[0]
    words.add(name)
    for (const part of name.split(/[/.\-]/)) if (part.length > 2) words.add(part)
  }
  return [...words]
}

function matchesRef(where, refs) {
  for (const ref of refs) if (ref === where || ref.startsWith(`${where}@`)) return true
  return false
}

/**
 * 子树里的节点 "n1.6/c.2.1" → 任务树里那个 use 节点（n1.6）引用的子树与节点在子树里的 id（c.2.1）。
 * 只看任务树自己的规格：子树里再套的子树不在规格里，问题挂在最外层那棵上，node 带着完整的内部路径。
 * @returns {{ ref: string, node: string } | null}
 */
export function subtreeOwner(spec, where) {
  const at = typeof where === 'string' ? where.indexOf('/') : -1
  if (!spec || at <= 0 || at === where.length - 1) return null
  const head = where.slice(0, at)
  let found = null
  const visit = (n) => {
    if (found || !n || typeof n !== 'object') return
    if (Array.isArray(n)) return n.forEach(visit)
    const ref = typeof n.ref === 'string' ? n.ref : typeof n.use === 'string' ? n.use : null
    if (n.id === head && ref?.startsWith('trees/')) { found = ref; return }
    for (const v of Object.values(n)) if (v && typeof v === 'object') visit(v)
  }
  visit(spec)
  return found ? { ref: found, node: where.slice(at + 1) } : null
}

/**
 * reviewQueue 的 extra 按"胶囊 + 子树节点"归组（2026-11-30）：同一处的问题（各次复盘重复记下的）放在一组，
 * 一次列出、可以一次核对；没有节点信息的问题各自成组。组的先后：有设想的组在前，再按组里最新一条的时间从新到旧。
 * @returns {Array<{ group, capsule, node, items, idea, at }>}
 */
export function groupByNode(extra) {
  const groups = new Map()
  for (const item of extra) {
    const name = item.capsule.split('@')[0]
    const key = item.node ? `${name}#${item.node}` : `${name}#${item.taskId}#${item.issue.index}`
    let g = groups.get(key)
    if (!g) groups.set(key, g = { group: key, capsule: name, node: item.node ?? null, items: [], idea: false, at: '' })
    g.items.push(item)
    if (item.issue.idea) g.idea = true
    if (item.at > g.at) g.at = item.at
  }
  return [...groups.values()].sort((a, b) => (Number(b.idea) - Number(a.idea)) || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
}

/** 有设想、核为 blocked 时记下的命令表指纹和现在的不一样 = 能力有变化，重新列出（2026-11-30） */
export function capabilityChanged(issue, registryHash) {
  return issue.status === 'blocked' && Boolean(issue.idea) && Boolean(registryHash) && Boolean(issue.blockedRegistry) && issue.blockedRegistry !== registryHash
}

/** reviewQueue 的 extra 按任务归组成 openIssues 的形状 [{ taskId, goal, issues, via }]，组的先后按第一次出现 */
export function groupByTask(extra) {
  const groups = new Map()
  for (const item of extra) {
    let g = groups.get(item.taskId)
    if (!g) groups.set(item.taskId, g = { taskId: item.taskId, goal: item.goal, issues: [], via: new Map() })
    g.issues.push(item.issue)
    g.via.set(item.issue.index, { capsule: item.capsule, ...(item.node ? { node: item.node } : {}) })
  }
  return [...groups.values()]
}

/** 被复盘核为 open 的次数（§3.3） */
function openReviews(issue) {
  return (issue.reviews ?? []).filter((r) => r.status === 'open').length
}

/** §3.2 什么时候要出处：有设想的问题再次核为 open（以往核为 open 过），或核为 wrong / blocked */
function needsCitation(issue, status) {
  if (status === 'wrong' || status === 'blocked') return true
  return status === 'open' && openReviews(issue) >= 1
}

/**
 * evidence 里有没有出处（§3.2）：源码（xxx.java 加行号）、实测（任务 id 或"本任务 / 这次 / 本轮"加 tick）、
 * 或事实库里存在的事实名。只看有没有，不判断内容。
 */
/** blocked 的理由里点名了现有的命令 / 工具（如 blackboard/compare、key/up、bt_inspect）：不算胶囊名（code/ trees/ task/） */
export function namesCommand(text) {
  const s = String(text ?? '')
  for (const m of s.matchAll(/[a-z][a-z_]*\/[a-z0-9_/.-]+/g)) if (!/^(code|trees|task)\//.test(m[0])) return true
  return /\b(bt|capsule|task|fact|mc_source|data|command)_[a-z_]+\b/.test(s)
}

export function hasCitation(text, factExists = null) {
  const s = String(text ?? '')
  if (/\.java\b\D{0,8}\d+/.test(s)) return true
  if (/task-\d{14}-\d+|本任务|这次|本轮|这一轮/.test(s) && /tick\s*\d+|\d{3,}\s*[–—\-~～至到]\s*\d{3,}|motion\s*\d+/i.test(s)) return true
  if (factExists) for (const m of s.matchAll(/[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+/g)) if (factExists(m[0])) return true
  return false
}

function refHash(capsules, name) {
  const ref = (capsules ?? []).find((r) => r.split('@')[0] === name)
  return ref ? ref.split('@')[1] : null
}

function walk(value, visit, key = null) {
  if (value === null || value === undefined) return
  if (typeof value === 'string') return key ? visit(key, value) : undefined
  if (Array.isArray(value)) return value.forEach((v) => walk(v, visit, key))
  if (typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, visit, k)
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}
