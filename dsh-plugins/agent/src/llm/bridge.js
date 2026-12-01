import fs from 'node:fs'
import path from 'node:path'
import { TreeError } from '../bt/executor.js'
import { renderTree, ancestorsOf } from '../bt/overview.js'
import { renderDirectory, buildReflectDirectory, renderReflectDirectory } from '../bt/evidence.js'
import { capsuleNameProblem, repinTree, saveCapsule, saveDraft } from '../capsules/save.js'
import { CapsuleVersions } from '../capsules/versions.js'
import { collectEvidence, checkLiterals, addShownValues, addSnapshotValues, seenLiteralHits, valueKey } from '../capsules/literals.js'
import { walkSpec } from '../bt/build.js'
import { diffSpecs } from '../bt/diff.js'
import { planPatch } from '../bt/patch.js'
import { compileTree } from '../bt/compiler.js'
import { libraryRows, renderLibrary, checkReason, appendCurateLog, lastDoneCurate, lastCurateSeq, curateScope, renderScope, scopeCounts, treeRefs } from '../capsules/curate.js'
import { renderTemplate } from './prompts.js'
import { formatProfile, callLines } from '../history/profile.js'
import { groupByNode } from '../history/store.js'
import crypto from 'node:crypto'
import { loadMotion, motionSummary, queryMotion } from '../bt/motion.js'
import { usageSummary } from '../capsules/stats.js'

/**
 * 执行器 ↔ 大模型会话的桥（集成方案 §4）。零 DSH 依赖：会话只通过注入的 deliver / notify 触达。
 *
 * 请求：
 *   plan    新任务：人下指令（/bt task 或路由 task handler）→ 大模型写大纲 → bt_submit_tree
 *   expand  任务树到达 PendingExpansion → 执行器挂起 → followup 叫醒大模型 → bt_submit_expansion
 *   recover / escalate / failed / died（P2）  被快树打断 / 根失败 / 死亡并已重生 → 执行器挂起 → 消息只推目录（P2 §4.2），
 *           证据由大模型用 bt_inspect 自己取 → bt_submit_patch（空补丁 = 原树继续）或 bt_abort_task
 *   reflect（P4）  任务结束 → 复盘：capsule_save（可多次）→ bt_reflect_done。不是执行器的请求、不挡新任务：
 *           请求自己持有结束的任务对象和草稿的拷贝，新任务换掉 executor.task 也不影响（P4 §2.3 / §2.4）
 *   curate（整理方案 §5）  胶囊库整理：/bt curate，或每结束 curate.everyTasks 个任务自动发（默认 0 = 只能手动）。
 *           只在空闲时发；缺省给整理范围（上次完成的整理之后用过、新存的条目和相关条目，胶囊库整理范围设计方案），
 *           /bt curate all 给全库清单 → capsule_retire / capsule_describe（可多次）→ bt_curate_done。不属于任何任务
 * 不属于任何会话的任务（/bt run 的手写树）的修复请求不经过这里，由本地应答器回答（ownsTask）。
 *
 * - 一个请求对应一个会话：plan 属于下指令的会话，任务属于 plan 所在的会话（§7.2）
 * - 回合绑定：followup 消息的来源 `{ kind: 'stevex-bt', requestId }` 在该回合第一个 step 被认出；
 *   路由 task handler 在人发起的回合里直接绑定。绑定的回合只准入该请求需要的工具（§5.1.2）
 * - 必须以提交结束回合（I5）：回合要结束时请求仍未回答 → 返回提醒文本（由适配层 steer），算一次不合法尝试
 * - 同一请求第 maxInvalidAttempts 次不合法（含提醒）→ plan 作废 / 任务失败（§4.2）
 * - 代码草稿（I11）：提交工具的 `code` 字段先写进任务草稿区，再编译校验树
 * - 产出树的回合不给数据（I13）：不准入 mod_query / nbt_query / json_query，记忆世界的值看不到——
 *   大模型只能用 `$键` 引用、把判断写进树，树才能提取成可复用的胶囊。
 *   例外（2026-11-13）：展开请求里任务自己执行出来的小值（≤ EXPAND_VALUE_BYTES，如规划器的 mode / missing）直接给，
 *   并附上前面失败分支停在哪、所在子树的黑板；大块数据与记忆世界查询结果仍只给形状
 *
 * @typedef {{ text: string, summary: string, source: object }} OutgoingMessage
 */
export const SOURCE_KIND = 'stevex-bt'

/**
 * 产出树的请求共用的工具：只有接口知识（I13，§5.1.2；fact_search / mc_source_* 在 P5）。
 * 读状态 / 查记忆 / 查数据（mod_query / nbt_query / json_query）在产出树的回合都不给——树要用到的数据由树自己读。
 * 不产出树的复盘 / 整理回合给 nbt_query、json_query（REVIEW_DATA_TOOLS，2026-12-01）；mod_query 只在普通问答回合。
 */
/**
 * 事实库与 MC 源码（P5-D11）：接口知识，不是此刻的世界状态，进所有回合。
 * fact_write 不给产出树的回合（规划 / 展开 / 修复）：事实在复盘时对照这次执行的结果写（事实库写入挪到复盘设计方案 E2）；
 * 复盘关掉时（reflect.enabled = false）照旧给（E5c，见 Bridge.requestTools）。
 */
export const FACT_TOOLS = Object.freeze(['fact_search', 'fact_get', 'mc_source_search', 'mc_source_read', 'fact_write'])
export const KNOWLEDGE_TOOLS = Object.freeze(['command_docs', 'data_shapes', 'capsule_search', 'capsule_get', ...FACT_TOOLS])
/** 产出树的回合的接口知识：没有 fact_write（E2） */
const TREE_KNOWLEDGE_TOOLS = Object.freeze(KNOWLEDGE_TOOLS.filter((name) => name !== 'fact_write'))
/**
 * 修复请求（P2）：多一个 bt_inspect——能看自己的状态与树自己的执行过程（快照、事件、黑板值、现场读取），
 * 记忆世界的值仍然不给（P2 §4.5）。
 */
/**
 * 任务历史（任务历史与复盘评估设计方案 H5）：查做过的同类任务。规划、展开、修补、复盘、整理回合可用
 * （整理回合 2026-11-29 起也给：胶囊上挂的问题、版本判断都写着出处任务）。task_assess 只在复盘回合（H2）。
 * task_motion（《以往任务逐tick记录查询设计方案》）：查以往任务的逐 tick 移动记录，只在复盘、整理回合。
 */
export const HISTORY_TOOLS = Object.freeze(['task_search', 'task_get'])
const PATCH_TOOLS = Object.freeze([...TREE_KNOWLEDGE_TOOLS, ...HISTORY_TOOLS, 'bt_view', 'bt_inspect', 'bt_write_code', 'bt_submit_patch', 'bt_abort_task'])
export const PATCH_TYPES = Object.freeze(['recover', 'escalate', 'failed', 'died'])
/**
 * 复盘 / 整理回合的只读数据查询（2026-12-01，用户决定）：nbt_query（记忆世界）、json_query（白名单数据文件）。
 * 这两个回合不产出树，I13（"树要用的数据由树自己读"）管不到；之前复盘只能看树自己读过的值，
 * 树没读地形时复盘就没有地形证据（模拟起伏路线题：复盘想查台阶被拒，只能从位置 / 速度推测）。
 * 训练时下一轮要等复盘 / 整理结束才开（trainer 的"等复盘 / 整理结束"），这时记忆世界还是这一轮的场地。
 * mod_query 仍不给：读的是实时状态，任务结束后现场已经变了（看快照，见 index.js 的 IN_REVIEW）。
 */
export const REVIEW_DATA_TOOLS = Object.freeze(['nbt_query', 'json_query'])
/** 复盘（P4 §3.2）：任务已结束，没有树可改；bt_inspect 不给 live（由执行器拒绝）。 */
/** capsule_describe 也给复盘（2026-11-07）：只能改这次任务用到的 / 本次复盘存下的条目的说明，好把实测写进说明 */
/** capsule_repin（docs/胶囊换引用设计方案.md R6）：只在复盘回合 */
const REFLECT_TOOLS = Object.freeze([...KNOWLEDGE_TOOLS, ...HISTORY_TOOLS, ...REVIEW_DATA_TOOLS, 'task_motion','bt_view', 'bt_inspect', 'capsule_save', 'capsule_candidate', 'capsule_repin', 'capsule_describe', 'task_assess', 'bt_reflect_done'])
/** 只在复盘回合可用的工具（guard 据此拒绝其他回合的调用） */
export const REFLECT_ONLY_TOOLS = Object.freeze(['capsule_save', 'capsule_candidate', 'capsule_repin', 'task_assess', 'bt_reflect_done'])
/** 整理（整理方案 §5.4）：接口知识 + 下架 / 改说明 / 结束。不给 capsule_save：不经任务验证的新代码不进库 */
const CURATE_TOOLS = Object.freeze([...KNOWLEDGE_TOOLS, ...HISTORY_TOOLS, ...REVIEW_DATA_TOOLS, 'task_motion','capsule_retire', 'capsule_describe', 'bt_curate_done'])
/** 只在整理回合可用的工具（guard 据此拒绝其他回合的调用） */
export const CURATE_ONLY_TOOLS = Object.freeze(['capsule_retire', 'bt_curate_done'])
/** 只在复盘 / 整理回合可用的工具（guard 据此拒绝其他回合的调用） */
export const REVIEW_OR_CURATE_TOOLS = Object.freeze(['capsule_describe', 'task_motion'])
export const REQUEST_TOOLS = Object.freeze({
  reflect: REFLECT_TOOLS,
  curate: CURATE_TOOLS,
  plan: Object.freeze([...TREE_KNOWLEDGE_TOOLS, ...HISTORY_TOOLS, 'bt_write_code', 'bt_submit_tree', 'bt_abort_task']),
  expand: Object.freeze([...TREE_KNOWLEDGE_TOOLS, ...HISTORY_TOOLS, 'bt_view', 'bt_write_code', 'bt_submit_expansion', 'bt_abort_task']),
  recover: PATCH_TOOLS,
  escalate: PATCH_TOOLS,
  failed: PATCH_TOOLS,
  died: PATCH_TOOLS
})
const SUBMIT_TOOL = { reflect: 'bt_reflect_done', curate: 'bt_curate_done', plan: 'bt_submit_tree', expand: 'bt_submit_expansion', recover: 'bt_submit_patch', escalate: 'bt_submit_patch', failed: 'bt_submit_patch', died: 'bt_submit_patch' }
/** 修复请求用哪个 skill（集成方案 §4.6）：被打断 → 慢树恢复；根失败 → 慢树反思。 */
const PATCH_SKILL = { recover: 'recover', escalate: 'recover', died: 'recover', failed: 'reflect' }
const ACTIVE = ['running', 'suspended', 'paused']
/** 谁结束的任务不复盘（P4-D1）：人放弃的（可以手动 /bt reflect）、会话没了的 */
const NO_REFLECT_BY = ['user', 'session']

export class Bridge {
  /**
   * @param {object} options
   * @param {import('../bt/executor.js').Executor} options.executor
   * @param {import('../capsules/library.js').CapsuleLibrary} options.library
   * @param {import('../capsules/sandbox.js').Sandbox} options.sandbox
   * @param {object} options.prompts  loadPrompts() 的结果
   * @param {(sessionId: string, message: OutgoingMessage) => boolean} options.deliver  叫醒会话（followup）；找不到会话返回 false
   * @param {(sessionId: string, message: OutgoingMessage) => void} [options.notify]    不叫醒地告知（任务结束）
   * @param {(sessionId: string, message: OutgoingMessage) => void} [options.notifyIdle]  等会话空闲再不叫醒地告知（复盘另开会话的通知）；缺省 = notify
   * @param {string|null} [options.runtimeDir]  代码草稿落在 <runtimeDir>/tasks/<taskId>/code/
   * @param {number} [options.maxInvalidAttempts=3]
   * @param {(taskId: string) => void} [options.releaseTask]  规划作废时释放查询 API 按任务钉住的快照
   * @param {(sessionId: string, turn: number, tools: string[]) => void} [options.onBind]  回合绑定了请求：适配层据此限制工具
   * @param {object} [options.registry]  命令注册表（capsule_save 的字面量检查查枚举参数）
   * @param {object} [options.reflect]   { enabled, onFailed, literalCheck }（P4 §9）
   * @param {import('../capsules/stats.js').CapsuleStats} [options.stats]  胶囊使用统计（整理清单、自动整理的计数）
   * @param {object} [options.curate]    { everyTasks, listLimit }（整理方案 §5.2 / §5.3）
   * @param {(sessionId, message) => boolean} [options.deliverIdle]  等会话空闲再 followup（自动整理可能在别的回合中途触发）；缺省 = deliver
   */
  constructor({ executor, library, sandbox, prompts, deliver, notify = () => {}, runtimeDir = null, maxInvalidAttempts = 3, releaseTask = () => {}, onBind = () => {}, log = () => {}, now = () => Date.now(), registry = null, reflect = {}, stats = null, curate = {}, deliverIdle = null, history = null, taskUsage = null, openReviewSession = null, notifyIdle = null, reflectHoldMs = 60000, candidates = {}, factExists = null }) {
    this.executor = executor
    this.library = library
    this.sandbox = sandbox
    this.registry = registry
    this.reflectConfig = { enabled: true, onFailed: true, onDone: 'changed', literalCheck: true, session: 'new', ...reflect }
    /** 给自动复盘开新会话（2026-11-07）：(任务会话 id) => Promise<新会话 id>；不给 = 复盘留在任务会话里 */
    this.openReviewSession = openReviewSession
    this.lastDrafts = null        // 最近结束的任务的草稿拷贝（/bt reflect 手动复盘用）
    // 弓箭训练场设计方案 Q13：taskId → { debrief, ended, pending, timer }；复盘要等训练场判定的任务
    this.reflectHolds = new Map()
    this.reflectHoldMs = reflectHoldMs
    this.reflectSeq = 0
    // 候选版本实测设计方案 D3：训练任务（startPlanning 时标的）的规划 / 展开 / 修复请求写"优先用候选"
    this.candidateConfig = { prefer: 'training', maxKeeps: 3, ...candidates }
    /** 出处检查用（候选与问题核对改进设计方案 §3.2）：(事实名) => 事实库里有没有 */
    this.factExists = factExists
    this.trainingTasks = new Set()
    this.stats = stats
    // 任务历史（任务历史方案）：null = 不记；taskUsage(taskId, sessionId) → { turns, tokens }
    this.history = history
    this.taskUsage = taskUsage
    this.historyViews = new Map() // taskId → Set(被 task_get 看过的记录)：本任务的前驱（H7）
    // 事实库写入挪到复盘设计方案 E1：taskId → 规划 / 展开 / 修复回合查过的源码（位置，不含内容）；复盘结束后释放
    this.sourceReads = new Map()
    this.curateConfig = { everyTasks: 0, listLimit: 150, ...curate }
    this.curateSeq = 0
    this.curateSession = null    // 最近一个结束的任务所属的会话：自动整理发到这里
    this.prompts = prompts
    this.deliver = deliver
    this.deliverIdle = deliverIdle ?? deliver
    this.notify = notify
    this.notifyIdle = notifyIdle ?? notify
    this.runtimeDir = runtimeDir
    this.maxInvalidAttempts = maxInvalidAttempts
    this.releaseTask = releaseTask
    this.onBind = onBind
    this.log = log
    this.now = now
    this.requests = new Map()     // requestId → 请求记录
    this.turns = new Map()        // "sessionId#turn" → requestId
    this.taskSessions = new Map() // taskId → sessionId
    this.planning = null          // 在等大纲的 plan requestId（任务串行：至多一个）
    this.seq = 0
    this.onRequest = this.onRequest.bind(this)
    this.onTask = this.onTask.bind(this)
    executor.on('request', this.onRequest)
    executor.on('task', this.onTask)
  }

  dispose() {
    this.executor.off('request', this.onRequest)
    this.executor.off('task', this.onTask)
  }

  /** 这个任务属于某个会话（它的修复请求交给大模型，本地应答器跳过）。 */
  ownsTask(taskId) {
    return this.taskSessions.has(taskId)
  }

  activeTask() {
    const task = this.executor.task
    return task && ACTIVE.includes(task.state) ? task : null
  }

  /** 查询工具用的任务 id（任务级数据快照）：在跑的任务，或正在规划的那个。 */
  currentTaskId() {
    return this.activeTask()?.taskId ?? (this.planning ? this.requests.get(this.planning).taskId : null)
  }

  // ── 新任务 ───────────────────────────────────────────────────────────────

  /**
   * 开一个规划请求（§6.1）。
   * - `turn` 给了：在人发起的这个回合里规划（路由 task handler），返回要放进本 step 的请求正文
   * - 没给：followup 叫醒会话，规划在一个新回合里进行（/bt task）
   * @returns {{ ok: true, requestId, taskId, text?, tools? } | { ok: false, error: string }}
   */
  startPlanning({ sessionId, instruction, turn = null, training = false }) {
    const goal = typeof instruction === 'string' ? instruction.trim() : ''
    if (!goal) return { ok: false, error: '指令是空的' }
    const task = this.activeTask()
    if (task) {
      return { ok: false, error: `当前任务 ${task.taskId}${task.goal ? `（${task.goal}）` : ''}还在 ${task.state}；要开始新任务，先放弃它（/bt abort 或 bt_abort_task）` }
    }
    if (this.planning) {
      const old = this.requests.get(this.planning)
      return { ok: false, error: `规划请求 ${old.requestId}（${old.instruction}）还在等 bt_submit_tree；先提交，或用 bt_abort_task 放弃` }
    }

    const taskId = this.executor.newTaskId()
    const requestId = `p${++this.seq}`
    this.library.beginDrafts(taskId, this.runtimeDir ? path.join(this.runtimeDir, 'tasks', taskId, 'code') : null)
    const req = { requestId, type: 'plan', taskId, sessionId, instruction: goal, invalidAttempts: 0, answered: false, closed: false, createdAt: this.now() }
    this.requests.set(requestId, req)
    this.planning = requestId
    if (training) this.trainingTasks.add(taskId)
    const text = renderTemplate(this.prompts.requests.plan, {
      taskId, requestId, instruction: goal, maxAttempts: this.maxInvalidAttempts, skill: this.prompts.skills.outline,
      candidates: this.preferCandidatesText(taskId)
    })
    this.log(`[bt] plan ${requestId} (${taskId}): ${goal}`)

    if (turn !== null) {
      this.bindTurn(sessionId, turn, requestId)
      return { ok: true, requestId, taskId, text, tools: this.requestTools('plan') }
    }
    if (!this.deliver(sessionId, this.message(req, text, `规划任务：${goal}`))) {
      this.closePlan(req, 'session not found')
      return { ok: false, error: `找不到会话 ${sessionId}` }
    }
    return { ok: true, requestId, taskId }
  }

  // ── 执行器发来的请求 ─────────────────────────────────────────────────────

  onRequest(request) {
    if (PATCH_TYPES.includes(request.type)) return this.onPatchRequest(request)
    if (request.type !== 'expand') return
    const { taskId, requestId, evidence } = request
    const sessionId = this.taskSessions.get(taskId)
    if (!sessionId) {
      this.log(`[bt] expand ${requestId}: 任务 ${taskId} 不属于任何会话（/bt run 跑的手写树），保持挂起；/bt abort 结束`)
      return
    }
    const req = { requestId, type: 'expand', taskId, sessionId, nodeId: evidence.nodeId, goal: evidence.goal, answered: false, closed: false, createdAt: this.now(), seen: new Map() }
    this.requests.set(requestId, req)
    // 消息里给出的值记下来，提交时比对写死值（2026-11-13，只警告）
    const hidden = new Set(request.context?.hidden ?? [])
    const shown = (values, prefix) => {
      for (const [key, value] of Object.entries(values ?? {})) {
        if (!hidden.has(key) && Buffer.byteLength(JSON.stringify(value) ?? '') <= EXPAND_VALUE_BYTES) addShownValues(value, `${prefix}${key}`, this.seenAdder(req))
      }
    }
    shown(request.blackboard, '黑板 ')
    for (const frame of request.context?.frames ?? []) shown(frame.values, `子树 ${frame.id} 的黑板 `)
    for (const failure of request.context?.failures ?? []) {
      for (const frame of failure.frames ?? []) shown(frame.values, `子树 ${frame.id} 退出时的黑板 `)
    }
    const task = this.executor.task
    const text = renderTemplate(this.prompts.requests.expand, {
      taskId, requestId,
      version: task.version,
      taskGoal: task.goal ?? '（无）',
      nodeId: evidence.nodeId,
      goal: evidence.goal,
      path: ancestorsOf(task.spec, evidence.nodeId).join(' › ') || '（根）',
      tree: renderTree(task.spec, { statuses: statusMap(task), mark: evidence.nodeId }),
      blackboard: blackboardView(request.blackboard, { hidden: request.context?.hidden }),
      context: renderExpansionContext(request.context),
      drafts: this.draftRefs().join(', ') || '（无）',
      candidates: this.preferCandidatesText(taskId),
      maxAttempts: this.maxInvalidAttempts,
      skill: this.prompts.skills.expand
    })
    if (!this.deliver(sessionId, this.message(req, text, `展开 ${evidence.nodeId}：${evidence.goal}`))) {
      // 会话被关掉而任务还在跑：任务立即失败，不 resume（§7.2 审阅点 6）。不在 tick 里重入执行器
      queueMicrotask(() => {
        if (this.activeTask()?.taskId === taskId) this.executor.abortTask(`session ${sessionId} is gone`, { by: 'session' })
      })
    }
  }

  /** recover / escalate / failed（P2 §4）：消息只推目录与树，证据由大模型用 bt_inspect 自己取。 */
  onPatchRequest(request) {
    const { taskId, requestId, type, evidence, directory } = request
    const sessionId = this.taskSessions.get(taskId)
    if (!sessionId) return // 本地应答器回答
    const nodeId = directory?.path.at(-1)?.id ?? null
    const req = { requestId, type, taskId, sessionId, nodeId, answered: false, closed: false, createdAt: this.now(), seen: new Map() }
    this.requests.set(requestId, req)
    const task = this.executor.task
    const text = renderTemplate(this.prompts.requests[type], {
      taskId, requestId,
      version: task.version,
      taskGoal: task.goal ?? '（无）',
      directory: renderDirectory(directory),
      tree: renderTree(task.spec, { statuses: statusMap(task), mark: nodeId, markLabel: type === 'failed' ? '← 失败' : type === 'died' ? '← 死亡时在跑' : '← 被中断' }),
      drafts: this.draftRefs().join(', ') || '（无）',
      candidates: this.preferCandidatesText(taskId),
      maxAttempts: this.maxInvalidAttempts,
      skill: this.prompts.skills[PATCH_SKILL[type]]
    })
    const summary = type === 'failed'
      ? `修复：${evidence.nodeId ?? '?'} 失败`
      : type === 'died'
        ? `恢复：死亡并已重生（${evidence.deathMessage ?? '无死亡信息'}）`
        : `恢复：快树情节「${evidence.fastArm}」打断了 ${evidence.interrupted?.id ?? '?'}`
    if (!this.deliver(sessionId, this.message(req, text, summary))) {
      queueMicrotask(() => {
        if (this.activeTask()?.taskId === taskId) this.executor.abortTask(`session ${sessionId} is gone`, { by: 'session' })
      })
    }
  }

  onTask(summary) {
    if (!summary || (summary.state !== 'done' && summary.state !== 'failed')) return
    const { taskId } = summary
    // 草稿区照旧关掉（新任务的 beginDrafts 不受影响），复盘读的是这份拷贝（P4 §2.4）
    this.lastDrafts = copyDrafts(this.library, taskId)
    this.library.endDrafts(taskId)
    const ended = `任务已结束（${summary.state}${summary.result ? `：${summary.result}` : ''}）`
    for (const req of this.requests.values()) {
      if (req.taskId !== taskId || req.type === 'reflect' || req.closed) continue
      req.closed = true
      req.closeReason ??= ended
    }
    const sessionId = this.taskSessions.get(taskId)
    this.taskSessions.delete(taskId)
    const hold = this.reflectHolds.get(taskId)
    if (hold) hold.ended = true
    if (!sessionId) {
      if (hold) this.reflectHolds.delete(taskId)
      return this.maybeCurate()
    }
    this.curateSession = sessionId
    const task = this.executor.task?.taskId === taskId ? this.executor.task : null
    // 发了复盘就先不整理：复盘结束（closeReflect）时再查
    if (task && this.shouldReflect(summary, task, { verdict: Boolean(hold) })) {
      if (hold) {
        // 弓箭训练场设计方案 Q13：等训练场判定出来，带上判定说明再发；最多等 reflectHoldMs
        hold.pending = { sessionId, task, drafts: this.lastDrafts, summary }
        if (hold.debrief !== null) return this.sendHeldReflect(taskId, hold.debrief)
        hold.timer = setTimeout(() => this.sendHeldReflect(taskId, '（训练场判定没有按时给出）'), this.reflectHoldMs)
        hold.timer.unref?.()
        this.executor.log(taskId, { event: 'reflect/held' })
        return
      }
      if (this.startReflect({ sessionId, task, drafts: this.lastDrafts }).ok) return
    } else if (hold) {
      this.reflectHolds.delete(taskId)
    }
    this.endWithoutReflect(summary, task, sessionId)
  }

  /** 任务结束、不复盘（或复盘发不出去）：写任务历史，往任务会话插一条结束通知，看要不要整理。 */
  endWithoutReflect(summary, task, sessionId) {
    const { taskId } = summary
    if (task) this.writeHistory(task, { sessionId })
    this.sourceReads.delete(taskId)
    const text = renderTemplate(this.prompts.requests.task_end, {
      taskId, state: summary.state, goal: summary.goal ?? '（无）', result: summary.result ?? '（无）'
    })
    this.notify(sessionId, { text, summary: `任务 ${taskId} ${summary.state}`, source: { kind: SOURCE_KIND, taskId, reason: 'task-end' } })
    this.maybeCurate()
  }

  // ── 复盘（P4）─────────────────────────────────────────────────────────────

  shouldReflect(summary, task = null, { verdict = false } = {}) {
    const { enabled, onFailed, onDone } = this.reflectConfig
    if (!enabled) return false
    if (summary.state === 'done') {
      // 弓箭训练场设计方案 Q13：有训练场判定说明的任务一定复盘（每一箭的结果都是新信息）
      if (onDone === 'always' || !task || verdict) return true
      const changed = this.doneChanges(task)
      if (changed.length) return true
      const why = '和参考过的同类任务比没有新情况（没有展开 / 修补、没有节点报错、没有执行新草稿或第一次跑的胶囊版本、没有查过源码，mod 调用次数相同）'
      this.executor.log(task.taskId, { event: 'reflect/skipped', reason: why })
      this.log(`[bt] reflect skipped for ${task.taskId}: ${why}`)
      return false
    }
    return onFailed && !NO_REFLECT_BY.includes(summary.by)
  }

  /**
   * done 的任务有没有值得复盘的新情况（reflect.onDone = 'changed'，2026-11-21）。@returns {string[]} 有哪些；空 = 例行重复
   * 训练里同一类任务反复做：执行早就稳定了，每次复盘还是把同一批问题再核对一遍、把同一棵树再存一版（坐骑场地 6 轮 5 版）。
   */
  /**
   * 这个任务里第一次执行的胶囊版本（2026-11-22）：这次之前既没被引用执行过，也没有保存前作为草稿 / 原节点的数字。
   * 它替换旧版时记下的"哪一版在什么情况下更好"要等它第一次跑才核对得了。任务结束时统计可能已经并进了这次的数字，扣掉再看。
   * 没有统计 → []（不按这条判断）
   */
  firstRuns(task) {
    if (!this.stats) return []
    const calls = new Map()
    for (const e of task.events ?? []) {
      if (e.event === 'node' && e.phase === 'exit' && typeof e.ref === 'string' && !e.ref.startsWith('task/')) calls.set(e.ref, (calls.get(e.ref) ?? 0) + 1)
    }
    const counted = this.stats.data?.tasks?.includes(task.taskId) ?? false
    return [...calls].filter(([ref, n]) => {
      const row = this.stats.get(ref)
      const before = (row?.calls ?? 0) - (counted ? n : 0)
      return before <= 0 && !(row?.draft?.calls > 0) && !(row?.origin?.calls > 0)
    }).map(([ref]) => ref).sort()
  }

  doneChanges(task) {
    const out = []
    const views = [...(this.historyViews.get(task.taskId) ?? [])]
    const refs = views.map((id) => this.history?.read(id)).filter((rec) => rec?.outcome === 'done' && Number.isFinite(rec.metrics?.modCalls))
    if (refs.length === 0) out.push('没有参考过做成的同类任务')
    if ((task.versions?.length ?? 0) > 1) out.push('树展开或修补过')
    const events = task.events ?? []
    if (events.some((e) => e.event === 'request')) out.push('执行中发过请求')
    if (events.some((e) => e.event === 'node' && e.phase === 'exit' && e.status === 'FAILURE' && e.error)) out.push('有节点报错')
    if (events.some((e) => e.event === 'node' && e.phase === 'exit' && typeof e.ref === 'string' && e.ref.startsWith('task/'))) out.push('执行了新草稿')
    const first = this.firstRuns(task)
    if (first.length) out.push(`第一次执行这些胶囊版本：${first.join('、')}`)
    // 事实库写入挪到复盘设计方案 E5a：查过的源码只能在复盘时写成事实，例行重复也要复盘
    if (this.factsAtReview && this.sourcesOf(task.taskId).length) out.push('本任务的回合查过 MC 源码')
    const calls = this.history?.profile(task.taskId)?.modCalls
    if (refs.length && Number.isFinite(calls) && calls !== Math.min(...refs.map((rec) => rec.metrics.modCalls))) out.push('mod 调用次数和参考任务不同')
    if (refs.length && !Number.isFinite(calls)) out.push('没有成本画像')
    return out
  }

  /**
   * 发一个复盘请求（任务结束时自动；/bt reflect 手动）。
   * @returns {{ ok: true, requestId } | { ok: false, error }}
   */
  /**
   * 弓箭训练场设计方案 Q13：训练器登记"这个任务的复盘要等训练场判定"。任务结束时复盘请求先挂起，
   * 等 releaseReflect 交来判定说明再发，最多等 reflectHoldMs。人手动发起的复盘（/bt reflect）不等。
   */
  holdReflect(taskId) {
    if (taskId) this.reflectHolds.set(taskId, { debrief: null, ended: false, pending: null, timer: null })
  }

  /** 交来判定说明（Q13）：复盘已经挂起就带上它发出；任务还没结束就先存着；任务已经结束、不复盘就丢掉。 */
  releaseReflect(taskId, debrief) {
    const hold = this.reflectHolds.get(taskId)
    if (!hold) return
    if (hold.pending) return this.sendHeldReflect(taskId, debrief)
    if (hold.ended) return this.reflectHolds.delete(taskId)
    hold.debrief = String(debrief ?? '')
  }

  sendHeldReflect(taskId, debrief) {
    const hold = this.reflectHolds.get(taskId)
    if (!hold?.pending) return
    this.reflectHolds.delete(taskId)
    if (hold.timer) clearTimeout(hold.timer)
    const { sessionId, task, drafts, summary } = hold.pending
    if (this.startReflect({ sessionId, task, drafts, debrief: String(debrief ?? '') }).ok) return
    this.endWithoutReflect(summary, task, sessionId)
  }

  startReflect({ sessionId, task, drafts = null, manual = false, debrief = null }) {
    const open = [...this.requests.values()].find((r) => r.type === 'reflect' && r.taskId === task.taskId && this.isOpen(r))
    if (open) return { ok: false, error: `任务 ${task.taskId} 的复盘请求 ${open.requestId} 还没结束` }
    const requestId = `c${++this.reflectSeq}`
    const req = {
      requestId, type: 'reflect', taskId: task.taskId, sessionId, task,
      drafts: drafts?.taskId === task.taskId ? drafts : { taskId: task.taskId, entries: new Map(), latest: new Map() },
      saved: [], described: [], promoted: new Map(), reminded: false, errors: 0, answered: false, closed: false, createdAt: this.now(),
      predecessors: [...(this.historyViews.get(task.taskId) ?? [])], assessment: null, claimReview: []
    }
    req.versionClaims = this.openVersionClaims(task)
    // 候选版本实测设计方案 D4：这个任务用过 / 没用到的候选，按发请求时的 manifest 算
    req.candidateUse = this.candidateUse(task)
    this.requests.set(requestId, req)
    const directory = buildReflectDirectory(task, { drafts: draftList(req.drafts), sources: this.sourcesOf(task.taskId).length, motion: motionSummary(loadMotion(this.motionFile(task.taskId))) })
    const text = renderTemplate(this.prompts.requests.reflect, {
      requestId, taskId: task.taskId,
      state: task.state,
      by: BY_TEXT[task.finishedBy] ?? task.finishedBy ?? '?',
      seconds: Math.round(((task.finishedAt ?? this.now()) - task.startedAt) / 1000),
      goal: task.goal ?? '（无）',
      result: task.result ?? '（无）',
      manual: manual ? '（人手动发起的复盘）\n\n' : '',
      // 弓箭训练场设计方案 Q13：训练场的判定说明，只在有时出现
      debrief: debrief ? `## 训练场判定\n\n这一轮由训练场判定，下面是它看到的结果（只是事实）：\n\n${debrief}\n\n` : '',
      directory: renderReflectDirectory(directory),
      tree: renderTree(task.spec, { statuses: statusMap(task) }),
      profile: this.history ? `${formatProfile(this.history.profile(task.taskId))}\n${renderLlmLine(this.llmUsage(task.taskId, sessionId), this.history.profile(task.taskId))}` : '（没有启用任务历史）',
      review: this.history ? this.renderReviewQueue(req) : '（没有启用任务历史）',
      versionClaims: renderVersionClaims(req.versionClaims),
      candidates: this.renderCandidateUse(req.candidateUse),
      compare: this.history ? renderCompare({ ...this.history.profile(task.taskId), ...this.llmUsage(task.taskId, sessionId) }, req.predecessors.map((id) => this.history.read(id)).filter(Boolean)) : '（没有启用任务历史）',
      skill: this.prompts.skills.review
    })
    this.executor.log(task.taskId, { event: 'reflect/start', requestId, manual: manual || undefined })
    const message = this.message(req, text, `复盘：任务 ${task.taskId} ${task.state}${task.goal ? `（${task.goal}）` : ''}`)
    if (!manual && this.reflectConfig.session === 'new' && this.openReviewSession) {
      req.taskSessionId = sessionId
      req.opening = this.openInReviewSession(req, message)
      return { ok: true, requestId }
    }
    if (!this.deliver(sessionId, message)) {
      this.closeReflect(req, 'abandoned', `session ${sessionId} not found`)
      return { ok: false, error: `找不到会话 ${sessionId}` }
    }
    this.log(`[bt] reflect ${requestId} (${task.taskId} ${task.state})`)
    return { ok: true, requestId }
  }

  /**
   * 自动复盘另开会话（2026-11-07）：复盘用不到规划回合的推理，留在任务会话里每一步都要重读它（一个任务多读上百万 token）。
   * 复盘请求本身自带树、成本画像、目录，证据用 bt_inspect 取，不依赖任务会话的上下文。
   * 新会话开不出来就退回任务会话。开的过程中请求被放弃（停止训练）就不再发。之后的整理也在复盘会话里做。
   */
  async openInReviewSession(req, message) {
    const taskSession = req.taskSessionId
    let target = taskSession
    try {
      target = (await this.openReviewSession(taskSession)) || taskSession
    } catch (error) {
      this.log(`[bt] reflect ${req.requestId}: 开复盘会话失败，改在任务会话里复盘：${error?.message ?? error}`)
    }
    if (req.closed) return
    req.sessionId = target
    if (this.curateSession === taskSession) this.curateSession = target
    if (target !== taskSession) {
      // 等任务会话空闲再插：任务可能比规划回合的最后一步结束得还早（task-20261109120252-4 只执行 6 s），
      // 插进还在跑的规划回合，模型会当成要它复盘，用规划回合的工具去做（2026-11-09）
      const text = `（仅通知，不需要处理）任务 ${req.taskId} 的复盘 ${req.requestId} 在新会话 ${target} 里进行。`
      this.notifyIdle(taskSession, { text, summary: text, source: { kind: SOURCE_KIND, taskId: req.taskId, requestId: req.requestId, reason: 'reflect-session' } })
    }
    if (!this.deliver(target, message)) {
      this.closeReflect(req, 'abandoned', `session ${target} not found`)
      return
    }
    this.log(`[bt] reflect ${req.requestId} (${req.taskId}) in session ${target}`)
  }

  /** 这个任务的复盘所在的会话（训练器等它们空闲了再开下一轮）。 */
  reviewSessions(taskId) {
    const out = new Set()
    for (const req of this.requests.values()) if (req.type === 'reflect' && req.taskId === taskId && req.sessionId) out.add(req.sessionId)
    return [...out]
  }

  /** /bt reflect：对最近结束、任务对象还在内存里的任务手动复盘。 */
  reflectLast({ sessionId }) {
    const task = this.executor.task
    if (!task || (task.state !== 'done' && task.state !== 'failed')) return { ok: false, error: task ? `任务 ${task.taskId} 还在 ${task.state}` : '没有已结束的任务（任务对象只保留到下一个任务开始）' }
    return this.startReflect({ sessionId, task, drafts: this.lastDrafts, manual: true })
  }

  /** 本会话在飞的复盘请求（bt_inspect / bt_view / capsule_get 在复盘回合里看它持有的任务）。 */
  reflectRequestFor(sessionId) {
    if (!sessionId) return null
    return [...this.requests.values()].find((r) => r.type === 'reflect' && r.sessionId === sessionId && this.isOpen(r)) ?? null
  }

  /** 在飞的复盘请求（/bt status）。 */
  reflecting() {
    return [...this.requests.values()].filter((r) => r.type === 'reflect' && this.isOpen(r))
      .map((r) => ({ requestId: r.requestId, taskId: r.taskId, saved: [...r.saved] }))
  }

  /** capsule_get task/… 在复盘回合里：从请求持有的草稿拷贝取。@returns {object|null} */
  reflectDraft(sessionId, ref) {
    const req = this.reflectRequestFor(sessionId)
    return req ? findDraft(req.drafts, ref) : null
  }

  /**
   * capsule_save（P4 §4）。
   * @returns {{ ok: true, ref, created, rewritten?, from?, keptLiterals? } | { ok: false, errors: string[] } | { ok: false, error }}
   */
  saveCapsule({ sessionId, requestId, folder, name, description, from, signature, body, preconditions, replaces, keepLiterals, versionNote, candidate = false, revises, patch, dryRun = false }) {
    const check = this.checkRequest(sessionId, requestId, 'reflect')
    if (check.error) return { ok: false, error: check.error }
    const { req } = check
    const errors = []
    if (folder !== 'code' && folder !== 'trees') errors.push('folder must be "code" or "trees"')
    // 补丁（胶囊补丁保存设计方案）：description 可以不写，沿用 base 那一版的说明
    if (patch === undefined && (typeof description !== 'string' || !description.trim())) errors.push('description is required: one line saying what it does and when it applies — it is the line the planner sees in the capsule list')
    if (errors.length) return { ok: false, errors }

    const key = `${folder}/${name}`
    const existing = this.library.readManifest()[key]
    // 命名规则（2026-11-21）：新名字要写成"领域.做什么"；已有的名字替换时不查
    const nameProblem = existing ? null : capsuleNameProblem(name)
    if (nameProblem) return { ok: false, errors: [nameProblem] }
    if (existing) {
      if (existing.locked) return { ok: false, errors: [`${key} is locked (a hand-made base entry) and cannot be replaced; pick another name`] }
      const current = this.library.tryGet(`${key}@${existing.hash}`)
      const info = `${key}@${existing.hash}: ${existing.description || '(no description)'}; signature ${JSON.stringify(current?.signature ?? null)}`
      if (replaces === undefined) return { ok: false, errors: [`${key} already exists (${info}). To improve it, resubmit with replaces: "${existing.hash}"; if this is something else, pick another name`] }
      if (replaces !== existing.hash) return { ok: false, errors: [`replaces "${replaces}" is not the latest version of ${key} (latest: ${info}); look at it with capsule_get and resubmit on top of it`] }
      // 版本说明（胶囊版本说明设计方案 V2）：替换时必填，先校验再存
      const checked = CapsuleVersions.check(versionNote)
      if (!checked.ok) return { ok: false, errors: checked.errors }
      versionNote = checked.note
      // 一个候选带几处改动（候选与问题核对改进设计方案 §2.1）：只用于子树，节点在 check 钩子里对着差异核
      if (versionNote.changes && folder !== 'trees') return { ok: false, errors: ['versionNote.changes 只用于子树（trees/…）：代码胶囊的改动就是整段代码，写 change + claims'] }
    } else if (replaces !== undefined) {
      return { ok: false, errors: [`replaces given, but there is no ${key} in the library yet`] }
    }
    // 候选（候选版本实测设计方案 D1）：已有候选时要说清是哪种做法
    if (candidate !== true && candidate !== false && candidate !== undefined) return { ok: false, errors: ['candidate must be true or false'] }
    if (revises !== undefined && !candidate) return { ok: false, errors: ['revises only goes with candidate: true (revising the existing candidate)'] }
    if (candidate && !existing) return { ok: false, errors: [`${key} is not in the library yet: a candidate needs a current version to compete with; save it without candidate`] }
    const currentCandidate = existing?.candidate ?? null
    const candidateRan = currentCandidate ? this.candidateRan(req.task, key, currentCandidate) : false
    if (candidate && currentCandidate) {
      if (revises === undefined) return { ok: false, errors: [candidateExistsText(key, currentCandidate, candidateRan)] }
      if (revises !== currentCandidate) return { ok: false, errors: [`revises "${revises}" is not the candidate of ${key} (its candidate is @${currentCandidate})`] }
      if (candidateRan) return { ok: false, errors: [`${key}@${currentCandidate} ran in this task: decide on it first with capsule_candidate (promote if this run showed it is better than the current version, discard otherwise), then save the new candidate`] }
    } else if (candidate && revises !== undefined) {
      return { ok: false, errors: [`${key} has no candidate right now; leave out revises`] }
    }
    if (!candidate && currentCandidate && candidateRan) {
      return { ok: false, errors: [`${key} has a candidate @${currentCandidate} that ran in this task: decide on it first with capsule_candidate (promote / discard), then replace the current version`] }
    }

    // 补丁（胶囊补丁保存设计方案 §2）：在 base 那一版的执行格式正文上应用 ops，已有节点 id 不变，新节点 <锚点>.x<n>
    let compiled = false
    let patched = null
    if (patch !== undefined) {
      const made = this.applyCapsulePatch({ key, folder, existing, replaces, patch, body, from })
      if (!made.ok) return made
      patched = made
      body = made.body
      compiled = true
      signature ??= made.base.signature
      if (typeof description !== 'string' || !description.trim()) description = made.base.description ?? existing.description ?? ''
      if (preconditions === undefined && made.base.preconditions?.length) preconditions = made.base.preconditions
    }

    // 子树的 body 写成了 JSON 文本（同一个参数存代码胶囊时就是源码字符串，容易混）：能解析成对象就照常用，
    // 解析不了就直接说明收到的是字符串（2026-11-15 复盘 c5：23 次字符串 body 都被当成"节点格式不对"）
    if (folder === 'trees' && typeof body === 'string' && !compiled) {
      let parsed
      try {
        parsed = JSON.parse(body)
      } catch (error) {
        return { ok: false, errors: [`body is a string that is not valid JSON (${error.message}); for trees, pass the subtree object itself (authoring format), not JSON text`] }
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, errors: ['body is a string; for trees, pass the subtree object itself (authoring format), not JSON text'] }
      }
      body = parsed
    }
    const entry = { name, description: description.trim(), signature, body, ...(preconditions ? { preconditions } : {}) }
    let fromInfo = null
    let draft = null
    if (folder === 'code' && from !== undefined) {
      draft = findDraft(req.drafts, from)
      if (!draft) return { ok: false, errors: [`from: no draft ${from} in task ${req.taskId} (drafts: ${draftList(req.drafts).map((d) => d.ref).join(', ') || 'none'})`] }
      entry.signature ??= draft.signature
      entry.body ??= draft.body
      fromInfo = { draft: `task/${draft.name}@${draft.hash}` }
    }
    if (folder === 'trees' && from !== undefined) {
      const node = req.task.byId.get(from)
      if (!node) return { ok: false, errors: [`from: no node ${from} in task ${req.taskId}'s tree`] }
      const exits = req.task.events.filter((e) => e.event === 'node' && e.phase === 'exit' && e.id === from)
      fromInfo = { node: from, runs: exits.length, successes: exits.filter((e) => e.status === 'SUCCESS').length }
    }
    if (entry.signature === undefined || entry.body === undefined) {
      return { ok: false, errors: [folder === 'trees' ? 'a tree capsule needs signature and body (the subtree in authoring format)' : 'a code capsule needs signature and body, or from: a task/ draft to promote'] }
    }

    let hits = []
    const result = saveCapsule({ library: this.library, sandbox: this.sandbox, registry: this.registry }, folder, entry, {
      candidate: Boolean(candidate), compiled, dryRun: Boolean(dryRun),
      // 候选子树（D1）：引用同一次复盘存下的候选、没写哈希的，钉到候选
      pinCandidate: candidate && folder === 'trees' ? (ref) => req.candidatesSaved?.get(ref) ?? null : null,
      rewriteDraft: (ref) => {
        const target = parseDraftRef(ref)
        const promoted = target && req.promoted.get(target.name)
        if (!promoted || (target.hash && target.hash !== promoted.hash)) return null
        return promoted.ref
      },
      check: (kind, compiled) => {
        const errors = kind === 'trees' && from !== undefined ? missingReads(req, from, compiled) : []
        if (kind === 'trees' && versionNote?.changes) {
          const old = this.library.tryGet(`${key}@${replaces}`)
          if (old) errors.push(...checkChangeNodes(versionNote.changes, changedNodes(old.body, compiled)))
        }
        if (!this.reflectConfig.literalCheck) return errors
        const outcome = checkLiterals({
          folder: kind, body: compiled, keep: keepLiterals ?? {}, registry: this.registry,
          evidence: collectEvidence(req.task, { from: kind === 'trees' ? from ?? null : null })
        })
        hits = outcome.hits
        return [...errors, ...outcome.errors]
      }
    })
    if (!result.ok) return result
    // 试算（§2.3）：校验都过了，不写库；给出相对 base（补丁）/ replaces 那一版的差异
    if (result.dryRun) {
      const baseRef = patched?.base ? `${key}@${patched.baseHash}` : existing ? `${key}@${replaces ?? existing.hash}` : null
      const old = baseRef ? this.library.tryGet(baseRef) : null
      return {
        ok: true, dryRun: true, saved: false,
        ...(folder === 'trees' && old ? { against: baseRef, diff: diffSpecs(old.body, result.body) } : {}),
        ...(patched ? { newIds: patched.ids } : {}), ...(result.rewritten ? { rewritten: result.rewritten } : {})
      }
    }
    if (draft) req.promoted.set(draft.name, { hash: draft.hash, ref: result.ref })
    if (!req.saved.includes(result.ref)) req.saved.push(result.ref)
    const savedHash = result.ref.slice(result.ref.lastIndexOf('@') + 1)
    let notice = null
    if (candidate) {
      this.library.versions.record(key, savedHash, { parent: replaces, by: req.taskId, note: versionNote, candidate: revises ? { revises } : { at: new Date(this.now()).toISOString() } })
      if (result.previous) this.library.versions.mark(key, result.previous, { revised: { by: savedHash, at: new Date(this.now()).toISOString() } })
      ;(req.candidatesSaved ??= new Map()).set(key, savedHash)
      if (folder === 'code') notice = this.codeOnlyCandidateNotice(key, req)
    } else if (existing && savedHash !== replaces) this.library.versions.record(key, savedHash, { parent: replaces, by: req.taskId, note: versionNote })
    const keptLiterals = hits.length ? Object.fromEntries(hits.map((h) => [h.path, keepLiterals[h.path]])) : undefined
    this.executor.log(req.taskId, {
      event: 'capsule/saved', requestId, ref: result.ref, folder, from: from ?? undefined,
      replaces: replaces ?? undefined, created: result.created, keptLiterals,
      versionNote: existing && savedHash !== replaces ? versionNote : undefined,
      candidate: candidate || undefined, revises: revises ?? undefined
    })
    this.log(`[bt] reflect ${requestId}: saved ${result.ref}`)
    // 换引用方案 §3：存了同名新版，列出最新版还钉着它旧版的子树（只是信息）
    const pinnedOld = existing && savedHash !== replaces && !candidate ? this.library.staleDependents(key) : []
    return { ok: true, ref: result.ref, created: result.created, ...(patched ? { patchedFrom: `${key}@${patched.baseHash}`, newIds: patched.ids } : {}), ...(candidate ? { candidate: true, current: `${key}@${existing.hash}`, ...(result.previous ? { revised: `${key}@${result.previous}` } : {}) } : {}), ...(result.rewritten ? { rewritten: result.rewritten } : {}), ...(fromInfo ? { from: fromInfo } : {}), ...(keptLiterals ? { keptLiterals } : {}), ...(pinnedOld.length ? { pinnedOld } : {}), ...(notice ? { notice } : {}) }
  }

  /**
   * 胶囊补丁（胶囊补丁保存设计方案 §2）：取 base 那一版（缺省 = replaces / 当前版）的执行格式正文，用 planPatch 应用 ops
   * （root: null 不做时序检查；认 set；新节点 id = <锚点>.x<n>，不和已有的重）。
   * @returns {{ ok: true, body, base, baseHash, ids } | { ok: false, errors: string[] }}
   */
  applyCapsulePatch({ key, folder, existing, replaces, patch, body, from }) {
    if (folder !== 'trees') return { ok: false, errors: ['patch only works for trees (a tree capsule); a code capsule is saved as its full source in body'] }
    if (body !== undefined) return { ok: false, errors: ['give either patch or body, not both'] }
    if (from !== undefined) return { ok: false, errors: ['patch does not go with from: from saves a node of this task\'s tree; patch edits a library version'] }
    if (!existing) return { ok: false, errors: [`${key} is not in the library yet: there is no version to patch; save it the first time with a full body`] }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Array.isArray(patch.ops) || patch.ops.length === 0) {
      return { ok: false, errors: ['patch must be { base?: "@<hash>", ops: [{ op, id, node? }, …] } with at least one op'] }
    }
    const baseHash = typeof patch.base === 'string' && patch.base.trim() ? patch.base.trim().replace(/^.*@/, '') : (replaces ?? existing.hash)
    const base = this.library.tryGet(`${key}@${baseHash}`)
    if (!base) return { ok: false, errors: [`patch.base: ${key}@${baseHash} is not a version of ${key} in the library (capsule_get shows its versions)`] }
    const plan = planPatch({
      spec: base.body, root: null, ops: patch.ops, version: 0, allowSet: true,
      newId: (anchor, _n, taken) => {
        let k = 1
        while (taken.has(`${anchor}.x${k}`)) k++
        return `${anchor}.x${k}`
      },
      compile: (node, rootId) => {
        try {
          const spec = compileTree(node, { kind: 'task', rootId })
          let nodeCount = 0
          walkSpec(spec, () => { nodeCount++ })
          return { spec, check: { ok: true, errors: [], nodeCount } }
        } catch (error) {
          return { spec: null, check: { ok: false, errors: [error.message], nodeCount: 0 } }
        }
      }
    })
    if (plan.errors.length) return { ok: false, errors: plan.errors.map((e) => `patch.${e}`) }
    return { ok: true, body: plan.spec, base, baseHash, ids: plan.ids }
  }

  /**
   * capsule_repin（docs/胶囊换引用设计方案.md）：把库里子树 tree 最新版中 refs 列出的名字的引用换成最新版，存成它的新版本。
   * 版本说明由系统生成（R3）；不自动连锁（R5），结果里列出还钉着这棵树旧版的子树。
   * @returns {{ ok: true, ref, created, changes, dependents } | { ok: false, errors: string[] } | { ok: false, error }}
   */
  repinCapsule({ sessionId, requestId, tree, refs }) {
    const check = this.checkRequest(sessionId, requestId, 'reflect')
    if (check.error) return { ok: false, error: check.error }
    const { req } = check
    const result = repinTree({ library: this.library, registry: this.registry }, tree, refs)
    if (!result.ok) return result
    const key = result.ref.slice(0, result.ref.lastIndexOf('@'))
    const moved = result.changes.map((c) => `${c.ref} @${c.from.join('/@')} → @${c.to}`).join('；')
    // 换回了库里已有的某一版（内容完全相同）：那一版已有自己的记录，不覆盖
    if (!this.library.versions?.get(key, result.hash)) this.library.versions?.record(key, result.hash, {
      parent: result.parent, by: req.taskId, repin: result.changes,
      note: { change: `只换了引用：${moved}`, none: `只换了引用，两版的差别见被换胶囊的版本说明（${result.changes.map((c) => `${c.ref}@${c.to}`).join('、')}）`, claims: [] }
    })
    if (!req.saved.includes(result.ref)) req.saved.push(result.ref)
    this.executor.log(req.taskId, { event: 'capsule/repinned', requestId, ref: result.ref, parent: result.parent, changes: result.changes, created: result.created })
    this.log(`[bt] reflect ${requestId}: repinned ${result.ref} (${moved})`)
    return { ok: true, ref: result.ref, parent: result.parent, created: result.created, changes: result.changes, dependents: this.library.staleDependents(key) }
  }

  /** bt_reflect_done（P4 §6.1）：结束复盘。summary 必填，什么都没存也要写为什么。 */
  reflectDone({ sessionId, requestId, summary }) {
    const check = this.checkRequest(sessionId, requestId, 'reflect')
    if (check.error) return { ok: false, error: check.error }
    const { req } = check
    if (typeof summary !== 'string' || !summary.trim()) return { ok: false, error: 'summary is required: what you saved and why, or why nothing was worth saving' }
    if (this.history && req.task?.state === 'done' && !req.assessment) {
      return { ok: false, error: '任务做成了：先用 task_assess 评估这次的树（成本高、耗时多或容易出错的地方；没有就写 none 和理由），再结束复盘' }
    }
    // 候选版本实测设计方案 D4：本任务执行过的候选要先转正或放弃
    const pending = (req.candidateUse?.ran ?? []).filter((c) => this.library.candidateOf(c.key) === c.hash && !req.keptCandidates?.has(`${c.key}@${c.hash}`))
    if (pending.length) {
      return { ok: false, error: `本任务执行过这些候选，结束复盘前要用 capsule_candidate 按这次的实测转正、放弃，或（改动这次没起作用时）留着：${pending.map((c) => `${c.key}@${c.hash}`).join('、')}` }
    }
    req.answered = true
    const saved = [...req.saved]
    this.closeReflect(req, 'done', summary.trim())
    return { ok: true, requestId, taskId: req.taskId, saved }
  }

  closeReflect(req, outcome, reason) {
    req.closed = true
    req.closedAt = this.now()
    req.closeReason ??= `${outcome}：${reason}`
    // §3.1：deferred 等的是结束复盘那一刻这个名字的候选（名字@哈希）；那时已经没有候选 = 只写名字，下次就重新列出
    if (req.assessment?.review?.length) {
      const manifest = this.library.readManifest()
      for (const item of req.assessment.review) {
        if (item.status === 'deferred' && item.waitingFor && !item.waitingFor.includes('@')) {
          const cand = manifest[item.waitingFor]?.candidate
          if (cand) item.waitingFor = `${item.waitingFor}@${cand}`
        }
      }
    }
    if (req.task) this.writeHistory(req.task, { sessionId: req.sessionId, assessment: req.assessment, predecessors: req.predecessors, reflect: req })
    for (const item of req.claimReview ?? []) this.library.versions?.review(item.key, item.newHash, item.index, { status: item.status, evidence: item.evidence, by: req.taskId })
    this.executor.log(req.taskId, { event: `reflect/${outcome}`, requestId: req.requestId, saved: [...req.saved], described: req.described.map((c) => c.key), reason })
    this.log(`[bt] reflect ${req.requestId} ${outcome}: ${reason}`)
    // 证据随请求释放（P4 §2.4）；同一个任务没有别的复盘开着时，查源码的记账也释放（E1）
    if (![...this.requests.values()].some((r) => r !== req && r.type === 'reflect' && r.taskId === req.taskId && this.isOpen(r))) this.sourceReads.delete(req.taskId)
    req.task = null
    req.drafts = null
    this.maybeCurate()
  }

  // ── 任务历史（任务历史与复盘评估设计方案）──────────────────────────────────

  /** task_assess（H2、H3）：评估这次的树；同一次复盘里再调用就覆盖。 */
  assess({ sessionId, requestId, issues, none, review, claims }) {
    if (!this.history) return { ok: false, error: '没有启用任务历史' }
    const check = this.checkRequest(sessionId, requestId, 'reflect')
    if (check.error) return { ok: false, error: check.error }
    const { req } = check
    const result = this.history.checkAssessment({ issues, none, review }, {
      taskId: req.taskId, spec: req.task?.spec ?? null, predecessors: req.predecessors,
      candidateKeys: this.candidateKeys(req), factExists: this.factExists, stillWaiting: this.stillWaiting,
      savedCandidates: new Set(req.candidatesSaved?.keys() ?? []), candidateNodes: this.candidateNodes(req), registryHash: this.registryHash()
    })
    const claimCheck = checkClaimReview(claims, req.versionClaims ?? [])
    const errors = [...(result.ok ? [] : result.errors), ...claimCheck.errors]
    if (errors.length) return { ok: false, errors }
    req.assessment = result.assessment
    req.claimReview = claimCheck.items
    return { ok: true, requestId, issues: result.assessment.issues.length, none: Boolean(result.assessment.none), reviewed: result.assessment.review.length, claims: claimCheck.items.length }
  }

  /**
   * 涉及这个任务所用版本的 open 判断（胶囊版本说明方案 V4）：用到的版本 = 各版本树里钉住的引用 + 执行时进过的（成本画像，含子树里的）。
   * @returns {Array<{ key, newHash, oldHash, index, claim, side, used }>}
   */
  openVersionClaims(task) {
    const versions = this.library.versions
    if (!versions) return []
    const used = new Set()
    const add = (ref) => { if (typeof ref === 'string' && ref.includes('@') && !ref.startsWith('task/')) used.add(ref) }
    // 只看这次实际执行到的版本（2026-11-21）：树里写了、但这次没跑到的兜底分支，核对不了它的判断。没有事件时退回看树
    if (task.events) {
      for (const e of task.events) if (e.event === 'node' && e.phase === 'exit') add(e.ref)
    } else {
      for (const spec of [task.spec, ...(task.versions ?? []).map((v) => v?.spec)]) if (spec) walkSpec(spec, (node) => add(node.ref))
    }
    const out = new Map()
    for (const ref of used) {
      const at = ref.lastIndexOf('@')
      for (const item of versions.claimsInvolving(ref.slice(0, at), ref.slice(at + 1))) {
        if (item.claim.status !== 'open') continue
        // 新版一侧是放弃 / 被修订掉的候选、这次只跑了旧版：它不会再跑，判断核对不了，不列（2026-11-30：
        // 列出来让复盘以为候选"丢了"，把放弃过的版本又存回候选）。这次按哈希跑了它本身照常列
        const outcome = versions.get(item.key, item.newHash)
        if (item.side === 'old' && (outcome?.discarded || outcome?.revised)) continue
        const id = `${item.key}@${item.newHash}#${item.index}`
        const prev = out.get(id)
        out.set(id, { ...item, used: [...new Set([...(prev?.used ?? []), item.side])] })
      }
    }
    return [...out.values()]
  }

  /**
   * task_get 看了一条记录：记成这个会话当前任务的前驱（H7）。当前任务 = 这个会话在等的大纲请求的任务，或它在跑的任务。
   * 复盘回合里看的不算（任务已经结束）。@returns 记到了哪个任务；没有 → null
   */
  noteHistoryView(sessionId, recordId) {
    const plan = this.planning && this.requests.get(this.planning)
    let taskId = plan && this.isOpen(plan) && plan.sessionId === sessionId ? plan.taskId : null
    const task = this.activeTask()
    if (!taskId && task && this.taskSessions.get(task.taskId) === sessionId) taskId = task.taskId
    if (!taskId || taskId === recordId) return null
    let views = this.historyViews.get(taskId)
    if (!views) {
      this.historyViews.set(taskId, views = new Set())
      while (this.historyViews.size > 5) this.historyViews.delete(this.historyViews.keys().next().value)
    }
    views.add(recordId)
    return taskId
  }

  /** 任务结束：写一条记录（H4）。出错只记日志，不影响任务流程。 */
  writeHistory(task, { sessionId = null, assessment = null, predecessors = null, reflect = null } = {}) {
    if (!this.history) return null
    try {
      const usage = { ...this.llmUsage(task.taskId, sessionId), ...(reflect ? { reflectMs: reflect.closedAt - reflect.createdAt } : {}), ...this.factCounts(task.taskId) }
      return this.history.record({
        task: { taskId: task.taskId, goal: task.goal, state: task.state, result: task.result, finishedBy: task.finishedBy, spec: task.spec },
        tree: task.spec ? renderTree(task.spec, { statuses: statusMap(task) }) : '',
        assessment,
        predecessors: predecessors ?? [...(this.historyViews.get(task.taskId) ?? [])],
        usage,
        ...(reflect?.candidateUse ? { candidates: candidateRows(reflect.candidateUse) } : {})
      })
    } catch (error) {
      this.log(`[bt] history ${task.taskId}: ${error.message}`)
      return null
    }
  }

  /** 这个任务的 LLM 用时与 token（任务历史方案 §7.3）：规划回合（发请求 → 交树）、规划 / 展开 / 修补回合的 token、复盘回合的 token。 */
  llmUsage(taskId, sessionId) {
    const usage = this.taskUsage?.(taskId, sessionId) ?? {}
    const plan = [...this.requests.values()].find((r) => r.type === 'plan' && r.taskId === taskId)
    return { ...usage, ...(plan?.answeredAt ? { planMs: plan.answeredAt - plan.createdAt } : {}) }
  }

  /**
   * 放弃所有在飞的复盘 / 整理请求（训练器 /bt train stop：一轮做完、正在复盘时也要能停下）。
   * 先关请求、再由调用方取消回合：回合被取消后走 agent/error，请求已经关了就不会重发。
   * @returns {string[]} 这些请求所在的会话（调用方去取消它们的当前回合）
   */
  abandonReviews(reason) {
    const sessions = new Set()
    for (const req of [...this.requests.values()]) {
      if (!this.isOpen(req)) continue
      if (req.type === 'reflect') this.closeReflect(req, 'abandoned', reason)
      else if (req.type === 'curate') this.closeCurate(req, 'abandoned', reason)
      else continue
      if (req.sessionId) sessions.add(req.sessionId)
    }
    return [...sessions]
  }

  // ── 整理（整理方案 §5）───────────────────────────────────────────────────

  /** 为什么现在不能整理；null = 空闲（没有在跑的任务、没有规划 / 复盘 / 整理请求没结束） */
  busyReason() {
    const task = this.activeTask()
    if (task) return `任务 ${task.taskId} 还在 ${task.state}`
    if (this.planning) return `规划请求 ${this.planning} 还没结束`
    const held = [...this.reflectHolds.entries()].find(([, h]) => h.pending)
    if (held) return `任务 ${held[0]} 的复盘在等训练场判定`
    const open = [...this.requests.values()].find((r) => (r.type === 'reflect' || r.type === 'curate') && this.isOpen(r))
    if (open) return `${open.type === 'reflect' ? '复盘' : '整理'}请求 ${open.requestId} 还没结束`
    return null
  }

  /** 自动整理（C1 / C2）：everyTasks > 0、攒够了、空闲时才发；忙就等下一次检查（任务结束 / 复盘结束） */
  maybeCurate() {
    const every = this.curateConfig.everyTasks
    if (!(every > 0) || !this.stats || !this.curateSession) return
    if (this.stats.curateState().sinceLast < every) return
    if (this.busyReason()) return
    const result = this.startCurate({ sessionId: this.curateSession, trigger: 'auto' })
    if (!result.ok) this.log(`[bt] auto curate not sent: ${result.error}`)
    else if (result.skipped) this.log(`[bt] auto curate skipped: ${result.text}`)
  }

  /**
   * 发一个整理请求（/bt curate 手动；自动见 maybeCurate）。忙时直接返回说明，不排队（§5.2）。
   * mode（胶囊库整理范围设计方案 R5）：'scoped' = 上次完成的整理之后用过、新存的条目和相关条目（R1–R3）；'all' = 全库在用的条目。
   * 从没完成过整理时 scoped 改按 all 发（R1）；范围是空的不发，返回 skipped 和说明（R6），自动整理的计数照旧清零。
   * @returns {{ ok: true, requestId, mode } | { ok: true, skipped: true, text } | { ok: false, error }}
   */
  startCurate({ sessionId, trigger = 'manual', mode = 'scoped' }) {
    const busy = this.busyReason()
    if (busy) return { ok: false, error: `${busy}；等它结束再整理（不排队）` }
    const state = this.stats?.curateState() ?? { sinceLast: 0, lastAt: null, lastRequestId: null }
    const rows = libraryRows(this.library, this.stats, this.history)
    const done = mode === 'scoped' ? lastDoneCurate(this.library.dir) : null
    let since = null
    let library
    let scope = null
    let fallback = null
    if (mode === 'scoped' && !done) {
      mode = 'all'
      fallback = '还没有完成过整理，这次整理全库。'
    }
    if (mode === 'scoped') {
      since = done.at
      scope = curateScope(rows, { since, refsOf: (key) => { const row = rows.find((r) => r.key === key); return row ? treeRefs(this.library, row) : null } })
      if (!scope.core.length) {
        this.stats?.curateSkipped?.()
        return { ok: true, skipped: true, text: `上次整理（${since}）之后没有任务用过、也没有新存的胶囊，不需要整理。要整理全库用 /bt curate all` }
      }
      library = renderScope(scope)
    } else {
      library = renderLibrary(rows, { listLimit: this.curateConfig.listLimit })
    }
    // 请求号接着 curate.jsonl 里已有的编（DSH 重启后不再从 k1 重来，回看记录时不会撞号）
    if (this.curateSeq === 0) this.curateSeq = lastCurateSeq(this.library.dir)
    const requestId = `k${++this.curateSeq}`
    const req = { requestId, type: 'curate', sessionId, trigger, mode, since, scope: scope ? scopeCounts(scope) : null, sinceLast: state.sinceLast, changes: [], reminded: false, answered: false, closed: false, createdAt: this.now() }
    this.requests.set(requestId, req)
    const lastLine = done
      ? `上次整理完成于 ${done.at}（${done.requestId ?? '—'}，${done.mode === 'scoped' ? '按范围' : '全库'}）`
      : state.lastAt ? `上次发起整理：${state.lastAt}（${state.lastRequestId}）` : '还没有整理过'
    const text = renderTemplate(this.prompts.requests.curate, {
      requestId,
      trigger: trigger === 'auto'
        ? `（自动发起：自上次整理以来已经结束了 ${state.sinceLast} 个任务，达到 curate.everyTasks = ${this.curateConfig.everyTasks}。人可以随时取消这一回合。）`
        : fallback === null && mode === 'all' ? '（人用 /bt curate all 发起：整理全库）' : '（人用 /bt curate 发起）',
      last: [fallback, `${lastLine}，之后结束了 ${state.sinceLast} 个任务`].filter(Boolean).join('\n'),
      title: mode === 'scoped' ? '本次整理范围' : '胶囊库',
      scope: mode === 'scoped' ? '先看一遍本次整理范围' : '看一遍库',
      library,
      // 整理回合放行的工具（与守卫用的同一份名单，不会和实际放行的不一致）
      tools: CURATE_TOOLS.map((name) => `\`${name}\``).join('、'),
      skill: this.prompts.skills.curate
    })
    const summary = trigger === 'auto' ? `整理胶囊库：已累计 ${state.sinceLast} 个任务` : '整理胶囊库'
    const send = trigger === 'auto' ? this.deliverIdle : this.deliver
    if (!send(sessionId, this.message(req, text, summary))) {
      this.closeCurate(req, 'abandoned', `session ${sessionId} not found`)
      return { ok: false, error: `找不到会话 ${sessionId}` }
    }
    this.stats?.curateStarted(requestId, new Date(this.now()).toISOString())
    this.log(`[bt] curate ${requestId} (${trigger}, ${mode}${scope ? ` ${JSON.stringify(req.scope)}` : ''})`)
    return { ok: true, requestId, mode }
  }

  /** 在飞的整理请求（/bt status）。 */
  curating() {
    return [...this.requests.values()].filter((r) => r.type === 'curate' && this.isOpen(r))
      .map((r) => ({ requestId: r.requestId, trigger: r.trigger, mode: r.mode, changes: r.changes.length }))
  }

  /** capsule_retire（§5.4）：按名字下架 / 撤销。reason 必填。 */
  retireCapsule({ sessionId, requestId, ref, reason, supersededBy, undo = false }) {
    const check = this.checkRequest(sessionId, requestId, 'curate')
    if (check.error) return { ok: false, error: check.error }
    const why = checkReason(reason)
    if (why.error) return { ok: false, error: why.error }
    let change
    try {
      if (undo) {
        const r = this.library.unretire(ref)
        change = { op: 'undo', key: r.key, before: r.before, reason: why.reason }
      } else {
        const r = this.library.retire(ref, { reason: why.reason, supersededBy: supersededBy ?? null, at: new Date(this.now()).toISOString(), by: requestId })
        change = { op: 'retire', key: r.key, before: r.before, after: r.after }
      }
    } catch (error) {
      return { ok: false, error: error.message }
    }
    check.req.changes.push(change)
    this.log(`[bt] curate ${requestId}: ${change.op} ${change.key}`)
    return { ok: true, ...change }
  }

  /**
   * capsule_describe（§5.4）：改说明，不产生新版本。整理回合能改库里任何条目；
   * 复盘回合只能改这次任务用到的（树里引用的、执行时进过的）和本次复盘存下的条目。
   */
  describeCapsule({ sessionId, requestId, ref, description }) {
    const check = this.checkRequest(sessionId, requestId, ['curate', 'reflect'])
    if (check.error) return { ok: false, error: check.error }
    const { req } = check
    if (typeof description !== 'string' || !description.trim()) return { ok: false, error: 'description is required: one line saying what it does and when it applies' }
    const key = typeof ref === 'string' ? ref.trim().split('@')[0] : ''
    if (req.type === 'reflect') {
      const allowed = this.reflectRefs(req)
      if (!allowed.has(key)) {
        return { ok: false, error: `复盘时只能改这次任务用到的或本次复盘存下的条目的说明；${key || ref} 不在其中（这次能改：${[...allowed].sort().join('、') || '无'}）。其他条目要到整理（/bt curate）时改` }
      }
    }
    let r
    try {
      r = this.library.describe(ref, description.trim())
    } catch (error) {
      return { ok: false, error: error.message }
    }
    const change = { op: 'describe', key: r.key, before: r.before, after: r.after }
    if (req.type === 'reflect') {
      req.described.push(change)
      this.executor.log(req.taskId, { event: 'reflect/describe', requestId, key: r.key, before: r.before, after: r.after })
      this.log(`[bt] reflect ${requestId}: describe ${r.key}`)
    } else {
      req.changes.push(change)
      this.log(`[bt] curate ${requestId}: describe ${r.key}`)
    }
    return { ok: true, ...change }
  }

  /** 复盘回合能改说明的条目：任务树（各版本）里引用的、执行时进过的（含子树里的）、本次复盘存下的（不含 task/ 草稿）。 */
  reflectRefs(req) {
    const keys = new Set()
    const add = (ref) => { if (typeof ref === 'string' && !ref.startsWith('task/')) keys.add(ref.split('@')[0]) }
    for (const spec of [req.task?.spec, ...(req.task?.versions ?? []).map((v) => v?.spec)]) if (spec) walkSpec(spec, (node) => add(node.ref))
    for (const c of this.history?.profile(req.taskId)?.capsules ?? []) add(c.ref)
    for (const ref of req.saved) add(ref)
    return keys
  }

  /** bt_curate_done：结束整理。reason 必填，什么都没改也要写为什么。 */
  curateDone({ sessionId, requestId, reason }) {
    const check = this.checkRequest(sessionId, requestId, 'curate')
    if (check.error) return { ok: false, error: check.error }
    if (typeof reason !== 'string' || !reason.trim()) return { ok: false, error: 'reason is required: what you changed and why, or why nothing needed changing' }
    const { req } = check
    req.answered = true
    this.closeCurate(req, 'done', reason.trim())
    return { ok: true, requestId, changes: req.changes }
  }

  closeCurate(req, outcome, reason) {
    req.closed = true
    req.closeReason ??= `${outcome}：${reason}`
    const pick = (op) => req.changes.filter((c) => c.op === op)
    appendCurateLog(this.library.dir, {
      requestId: req.requestId, at: new Date(this.now()).toISOString(), trigger: req.trigger, mode: req.mode ?? 'all', since: req.since ?? null, scope: req.scope ?? null, sinceLast: req.sinceLast, outcome,
      retired: pick('retire'), undone: pick('undo'), described: pick('describe'), reason
    })
    this.log(`[bt] curate ${req.requestId} ${outcome}: ${reason}`)
  }

  // ── 回合 ─────────────────────────────────────────────────────────────────

  /** 事实挪到复盘写（E1–E4）：复盘开着才挪；复盘关掉 → 照旧在任务回合提醒、给 fact_write（E5c） */
  get factsAtReview() {
    return this.reflectConfig?.enabled !== false
  }

  /** 这类请求的回合放行的工具：复盘关掉时产出树的回合照旧给 fact_write（E5c） */
  requestTools(type) {
    const tools = REQUEST_TOOLS[type]
    return !this.factsAtReview && type !== 'reflect' && type !== 'curate' ? [...tools, 'fact_write'] : tools
  }

  /** E1：任务回合查了一次源码（FactTurns 报来）；请求上另记次数给训练记录（E6） */
  noteSource(taskId, requestId, detail = {}) {
    if (!taskId) return
    const list = this.sourceReads.get(taskId) ?? []
    list.push({ ...detail, requestId, at: new Date(this.now()).toISOString() })
    this.sourceReads.set(taskId, list)
    const req = requestId ? this.requests.get(requestId) : null
    if (req) req.sourceReads = (req.sourceReads ?? 0) + 1
  }

  // ── 候选版本（docs/候选版本实测设计方案.md）────────────────────────────

  /** 候选 key@hash 在这个任务里执行过（有带这个引用的节点进入或退出事件：任务在它里面中断时只有进入事件） */
  candidateRan(task, key, hash) {
    const ref = `${key}@${hash}`
    return Boolean(task?.events?.some((e) => e.event === 'node' && (e.phase === 'exit' || e.phase === 'enter') && e.ref === ref))
  }

  /**
   * 这个任务涉及的候选（D4）：ran = 执行过的候选；pinnedNotRan = 写进了树、没执行到的候选；
   * notChosen = 用到的条目有候选、这次用的是当前版。按此刻的 manifest 算。
   */
  candidateUse(task) {
    const manifest = this.library.readManifest()
    const refs = new Set()
    if (task?.spec) walkSpec(task.spec, (node) => { if (typeof node.ref === 'string') refs.add(node.ref) })
    const exits = new Map()
    // 进入次数（2026-12-01）：任务在候选里面中断时没有退出事件，只有进入事件，也算执行过
    const enters = new Map()
    for (const e of task?.events ?? []) {
      if (e.event !== 'node' || typeof e.ref !== 'string') continue
      if (e.phase === 'enter') {
        refs.add(e.ref)
        enters.set(e.ref, (enters.get(e.ref) ?? 0) + 1)
        continue
      }
      if (e.phase !== 'exit') continue
      refs.add(e.ref)
      const row = exits.get(e.ref) ?? { runs: 0, successes: 0 }
      row.runs++
      if (e.status === 'SUCCESS') row.successes++
      exits.set(e.ref, row)
    }
    const out = { ran: [], pinnedNotRan: [], notChosen: [] }
    const seen = new Set()
    for (const ref of refs) {
      const at = ref.lastIndexOf('@')
      if (at < 0) continue
      const key = ref.slice(0, at)
      const hash = ref.slice(at + 1)
      const info = manifest[key]
      if (!info?.candidate || seen.has(`${key}@${hash}`)) continue
      seen.add(`${key}@${hash}`)
      if (hash === info.candidate) {
        const row = exits.get(ref) ?? { runs: 0, successes: 0 }
        const unfinished = Math.max(0, (enters.get(ref) ?? 0) - row.runs)
        if (row.runs || unfinished) out.ran.push({ key, hash, current: info.hash, ...row, ...(unfinished ? { unfinished } : {}), evidence: this.candidateEvidence(task, key, hash, info.hash) })
        else out.pinnedNotRan.push({ key, hash, current: info.hash })
      } else if (hash === info.hash && !refs.has(`${key}@${info.candidate}`)) {
        out.notChosen.push({ key, hash: info.candidate, current: info.hash })
      }
    }
    return out
  }

  /**
   * 候选这次的改动有没有起作用（候选与问题核对改进设计方案 §1.1、§2.2）。子树：改动的节点与它们的执行，
   * 有 changes 的按改动分条；代码：整个胶囊就是改动（执行数据见 ran 行）。@returns {object|null}
   */
  candidateEvidence(task, key, hash, currentHash) {
    if (!key.startsWith('trees/')) return { kind: 'code' }
    const cand = this.library.tryGet(`${key}@${hash}`)
    const cur = this.library.tryGet(`${key}@${currentHash}`)
    if (!cand || !cur) return null
    const diff = changedNodes(cur.body, cand.body)
    const ref = `${key}@${hash}`
    const record = this.library.versions?.get(key, hash) ?? null
    const changes = (record?.changes ?? []).map((c) => ({
      id: c.id, change: c.change, nodes: c.nodes, rows: nodeRuns(task, ref, c.nodes),
      claims: (record.claims ?? []).map((cl, i) => (cl.change === c.id ? i : null)).filter((i) => i !== null)
    }))
    return { kind: 'trees', touched: nodeRuns(task, ref, diff.touched), removed: diff.removed, changes }
  }

  /** 复盘请求的"候选"一节（D4）；没有涉及候选 = 空串 */
  renderCandidateUse(use) {
    if (!use || (!use.ran.length && !use.pinnedNotRan.length && !use.notChosen.length)) return ''
    const change = (key, hash) => this.library.versions?.get(key, hash)?.change ?? '（没有记录）'
    const usage = (ref) => {
      const entry = this.library.tryGet(ref)
      const kind = entry?.signature?.returns === 'bool' ? 'condition' : 'compute'
      return this.stats?.ran?.(ref) ? usageSummary(this.stats.get(ref), kind, ref.slice(0, ref.lastIndexOf('@'))) : '未执行'
    }
    const lines = ['## 候选', '']
    if (use.ran.length) {
      lines.push('本任务执行过的候选（结束复盘前要用 `capsule_candidate` 下结论：比当前版好就转正、没变好或失败就放弃；改动这次没起作用——改动的节点一次没执行，或它的版本判断这次全部说明不了——可以留着，等以后的任务再测）：')
      for (const c of use.ran) {
        const keeps = this.library.versions?.get(c.key, c.hash)?.keeps?.length ?? 0
        lines.push(`- ${c.key}@${c.hash}（当前版 @${c.current}）：改动：${change(c.key, c.hash)}；这次执行 ${c.runs} 次、成功 ${c.successes} 次${c.unfinished ? `，另有 ${c.unfinished} 次进去了、任务在它里面中断（没走完）` : ''}；当前版：${usage(`${c.key}@${c.current}`)}；已留过 ${keeps} 次（最多 ${this.candidateConfig.maxKeeps} 次）`)
        const ev = c.evidence
        if (ev?.kind === 'trees') {
          if (ev.changes.length) {
            for (const ch of ev.changes) lines.push(`  - 改动 ${ch.id}（${ch.change}）：${ch.rows.map(runsText).join('；')}${ch.claims.length ? `；对应版本判断 ${ch.claims.map((i) => `[${i}]`).join('')}` : ''}`)
          } else if (ev.touched.length) {
            lines.push(`  - 改动的节点这次的执行：${ev.touched.map(runsText).join('；')}`)
          }
          if (ev.removed.length) lines.push(`  - 候选里删掉的节点：${ev.removed.join('、')}`)
        }
      }
      lines.push('')
    }
    if (use.pinnedNotRan.length) {
      lines.push('写进了树、但没执行到的候选（不要求下结论）：')
      for (const c of use.pinnedNotRan) lines.push(`- ${c.key}@${c.hash}（当前版 @${c.current}）：改动：${change(c.key, c.hash)}`)
      lines.push('')
    }
    if (use.notChosen.length) {
      lines.push('本任务用到的条目有候选，这次用的是当前版：')
      for (const c of use.notChosen) lines.push(`- ${c.key}@${c.current}：候选 @${c.hash}（改动：${change(c.key, c.hash)}）`)
      lines.push('')
    }
    return `${lines.join('\n')}\n`
  }

  /** 训练任务的规划 / 展开 / 修复请求里那一句（D3）；不适用或库里没有候选 = 空串 */
  preferCandidatesText(taskId) {
    const prefer = this.candidateConfig.prefer
    if (prefer === 'off' || (prefer === 'training' && !this.trainingTasks.has(taskId))) return ''
    if (!Object.values(this.library.readManifest()).some((info) => info.candidate && !info.retired)) return ''
    return '**候选版本**：胶囊库里有候选版本的胶囊（`capsule_search` 结果标 `candidate`），优先用候选：写 `名字@candidate`。候选和原版的区别用 `capsule_get` 的 `against` 查。\n\n'
  }

  /** 只存了候选代码（D1）：库里用到它的子树都钉着当前版、这次复盘又没存那些子树的候选 → 提醒一句 */
  codeOnlyCandidateNotice(key, req) {
    const users = []
    for (const [treeKey, info] of Object.entries(this.library.readManifest())) {
      if (!treeKey.startsWith('trees/') || info.retired || req.candidatesSaved?.has(treeKey)) continue
      const entry = this.library.tryGet(`${treeKey}@${info.hash}`)
      if (!entry) continue
      let uses = false
      walkSpec(entry.body, (node) => { if (typeof node.ref === 'string' && node.ref.startsWith(`${key}@`)) uses = true })
      if (uses) users.push(treeKey)
    }
    if (!users.length) return null
    return `${key} 在 ${users.join('、')} 里用到，那些子树钉着当前版；要让候选跑到，同时存它们的候选（子树里不写哈希的 ${key} 会自动钉到这个候选）`
  }

  /**
   * capsule_candidate（D4）：转正或放弃一个候选。只在复盘回合；转正要求它在本任务里执行过。
   * @returns {{ ok: true, key, hash, action, current?, pinnedOld? } | { ok: false, error }}
   */
  decideCandidate({ sessionId, requestId, ref, action, reason }) {
    const check = this.checkRequest(sessionId, requestId, 'reflect')
    if (check.error) return { ok: false, error: check.error }
    const { req } = check
    if (action !== 'promote' && action !== 'discard' && action !== 'keep') return { ok: false, error: 'action must be "promote", "discard" or "keep"' }
    const why = typeof reason === 'string' ? reason.trim() : ''
    if (!why) return { ok: false, error: 'reason is required: what this task\'s run showed' }
    const key = typeof ref === 'string' ? ref.replace(/@.*$/, '') : ''
    const info = this.library.readManifest()[key]
    if (!info) return { ok: false, error: `no capsule named ${key || JSON.stringify(ref)}` }
    if (!info.candidate) return { ok: false, error: `${key} has no candidate` }
    const hash = info.candidate
    const at = new Date(this.now()).toISOString()
    if (action === 'promote') {
      if (!this.candidateRan(req.task, key, hash)) return { ok: false, error: `${key}@${hash} did not run in this task: only a candidate this task ran can be promoted (there is no measurement to go on)` }
      const promoted = this.library.promoteCandidate(key)
      this.library.versions.mark(key, hash, { promoted: { at, by: req.taskId, reason: why } })
      const pinnedOld = this.library.staleDependents(key)
      this.executor.log(req.taskId, { event: 'capsule/candidate', requestId, ref: `${key}@${hash}`, action, reason: why })
      return { ok: true, key, hash, action, current: `${key}@${promoted.hash}`, parent: `${key}@${promoted.parent}`, ...(pinnedOld.length ? { pinnedOld } : {}) }
    }
    if (action === 'keep') return this.keepCandidate(req, key, hash, info, why, at)
    this.library.clearCandidate(key)
    this.library.versions.mark(key, hash, { discarded: { at, by: req.taskId, reason: why } })
    this.executor.log(req.taskId, { event: 'capsule/candidate', requestId, ref: `${key}@${hash}`, action, reason: why })
    return { ok: true, key, hash, action, current: `${key}@${info.hash}` }
  }

  /**
   * capsule_candidate keep（候选与问题核对改进设计方案 §1.2）：改动这次没起作用 → 候选留着、不下结论。
   * 条件（满足一条）：改动的节点一次都没执行；或它的版本判断这次在 task_assess 里全部核为 open。最多留 maxKeeps 次。
   */
  keepCandidate(req, key, hash, info, why, at) {
    const ran = (req.candidateUse?.ran ?? []).find((c) => c.key === key && c.hash === hash)
    if (!ran) return { ok: false, error: `${key}@${hash} did not run in this task: there is nothing to decide (a candidate that did not run stays as it is)` }
    const record = this.library.versions?.get(key, hash) ?? {}
    const keeps = record.keeps ?? []
    const max = this.candidateConfig.maxKeeps
    if (keeps.length >= max) return { ok: false, error: `${key}@${hash} has already been kept ${keeps.length} times (max ${max}): promote or discard it now` }
    const ev = ran.evidence
    const rows = ev?.kind === 'trees' ? (ev.changes.length ? ev.changes.flatMap((c) => c.rows) : ev.touched) : null
    const neverRan = Boolean(rows?.length) && rows.every((r) => r.runs === 0 && !r.unfinished)
    const claims = record.claims ?? []
    const reviewed = new Map((req.claimReview ?? []).filter((r) => r.key === key && r.newHash === hash).map((r) => [r.index, r.status]))
    const allOpen = claims.length > 0 && claims.every((_, i) => reviewed.get(i) === 'open')
    if (!neverRan && !allOpen) {
      const missing = claims.map((_, i) => i).filter((i) => reviewed.get(i) !== 'open')
      return {
        ok: false,
        error: `keep needs evidence that the change did not take effect this time: either the changed nodes never ran (${rows ? rows.map(runsText).join('; ') : 'a code candidate always runs as a whole'}), ` +
          (claims.length
            ? `or every version claim of ${key}@${hash} is reviewed "open" in task_assess first (not yet open: ${missing.map((i) => `[${i}]`).join('')}). `
            : `or it has version claims reviewed "open" (it has none). `) +
          'Otherwise promote (better than the current version) or discard (not better / failed).'
      }
    }
    this.library.versions.mark(key, hash, { keeps: [...keeps, { at, by: req.taskId, reason: why }] })
    ;(req.keptCandidates ??= new Set()).add(`${key}@${hash}`)
    this.executor.log(req.taskId, { event: 'capsule/candidate', requestId: req.requestId, ref: `${key}@${hash}`, action: 'keep', reason: why })
    return { ok: true, key, hash, action: 'keep', current: `${key}@${info.hash}`, kept: keeps.length + 1, maxKeeps: max }
  }

  /** 陆地寻路方案 Q22：训练器写的逐 tick 移动记录（<runtime>/training/motion/<taskId>.json）；没有 runtime 目录 → null */
  motionFile(taskId) {
    return this.runtimeDir && taskId ? path.join(this.runtimeDir, 'training', 'motion', `${taskId}.json`) : null
  }

  /**
   * task_motion（《以往任务逐tick记录查询设计方案》M1）：任意一个任务的逐 tick 记录，查法同 bt_inspect what=motion。
   * ms 能对上那个任务的 task/start（runtime/tasks/<taskId>/events.jsonl）就从它起算，对不上按本轮训练开始算。
   */
  taskMotion({ taskId, from = null, to = null } = {}) {
    if (typeof taskId !== 'string' || !/^task-[\w-]+$/.test(taskId)) return { ok: false, error: 'taskId 要写任务 id，如 "task-20261129125850-1"（task_search 结果里的）' }
    const data = loadMotion(this.motionFile(taskId))
    if (!data) return { ok: false, error: `${taskId} 没有逐 tick 移动记录：只有陆地寻路训练场的轮次有，已归档的也没有` }
    return queryMotion(data, { from, to }, { taskStartMs: this.taskStartMsOf(taskId) })
  }

  /** task_get 用：有逐 tick 记录 → { from, to, rows }，没有 → null */
  motionSummaryOf(taskId) {
    return motionSummary(loadMotion(this.motionFile(taskId)))
  }

  /** 以往任务 task/start 的时刻（epoch 毫秒）：读 runtime/tasks/<taskId>/events.jsonl；读不到 → null */
  taskStartMsOf(taskId) {
    const file = this.runtimeDir ? path.join(this.runtimeDir, 'tasks', taskId, 'events.jsonl') : null
    if (!file || !fs.existsSync(file)) return null
    try {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.includes('"task/start"')) continue
        const at = Date.parse(JSON.parse(line).at)
        return Number.isFinite(at) ? at : null
      }
    } catch {
      return null
    }
    return null
  }

  /** E1：这个任务的回合查过的源码 */
  sourcesOf(taskId) {
    return this.sourceReads?.get(taskId) ?? []
  }

  /** E6：复盘回合成功写了一条事实 */
  noteFactWrite(requestId) {
    const req = this.requests.get(requestId)
    if (req?.type === 'reflect') req.factWrites = (req.factWrites ?? 0) + 1
  }

  /** 离线运行代码工具设计方案 §3.4：这个请求的回合里调了一次 run_code（PTC 预设的会话） */
  noteCodeRun(requestId) {
    const req = this.requests.get(requestId)
    if (req) req.codeRuns = (req.codeRuns ?? 0) + 1
  }

  /** E6：任务各请求上的查源码次数、复盘写的事实条数 */
  factCounts(taskId) {
    const reqs = [...this.requests.values()].filter((r) => r.taskId === taskId)
    return { sourceReads: reqs.reduce((n, r) => n + (r.sourceReads ?? 0), 0), factWrites: reqs.reduce((n, r) => n + (r.factWrites ?? 0), 0) }
  }

  bindTurn(sessionId, turn, requestId) {
    const key = turnKey(sessionId, turn)
    if (this.turns.get(key) === requestId) return
    this.turns.set(key, requestId)
    // 回合绑定在回合结束时就删掉了；训练器事后要按任务统计回合与 token，所以在请求上留一份
    const req = this.requests.get(requestId)
    if (req) (req.boundTurns ??= []).push({ sessionId, turn })
    this.onBind(sessionId, turn, this.requestTools(this.requests.get(requestId).type))
  }

  /**
   * agent/pre-step：第一个 step 认出 followup 消息带来的请求，绑定回合。
   * @returns {{ requestId, tools: string[] } | null}  绑定了请求的回合 → 该请求准入的工具
   */
  onPreStep({ sessionId, turn, step, messages = [] }) {
    const key = turnKey(sessionId, turn)
    if (step === 1) {
      for (const message of messages) {
        const source = message?.source
        if (source?.kind === SOURCE_KIND && this.requests.has(source.requestId)) this.bindTurn(sessionId, turn, source.requestId)
      }
    }
    const requestId = this.turns.get(key)
    if (!requestId) return null
    return { requestId, tools: this.requestTools(this.requests.get(requestId).type) }
  }

  /**
   * agent/turn-stopping（I5）。
   * @returns {null | { steer: OutgoingMessage } | { failed: true }}
   *   null = 回合可以结束（释放工具限制）；steer = 发提醒让回合再跑一步；failed = 尝试用完，请求作废
   */
  onTurnStopping({ sessionId, turn }) {
    const key = turnKey(sessionId, turn)
    const requestId = this.turns.get(key)
    if (!requestId) return null
    const req = this.requests.get(requestId)
    if (!this.isOpen(req)) {
      this.turns.delete(key)
      return null
    }
    if (req.type === 'curate') {
      // 整理没结束：提醒一次；再没结束就按 abandoned 关闭，已经做的改动保留（照复盘）
      if (!req.reminded) {
        req.reminded = true
        const text = renderTemplate(this.prompts.requests.curate_reminder, { requestId, changes: String(req.changes.length) })
        return { steer: { text, summary: `提醒：整理 ${requestId} 还没有结束`, source: { kind: SOURCE_KIND, requestId, reason: 'reminder' } } }
      }
      this.turns.delete(key)
      this.closeCurate(req, 'abandoned', 'the turn ended again without bt_curate_done')
      return null
    }
    if (req.type === 'reflect') {
      // 复盘没交（P4-D10）：提醒一次；再没交就按 abandoned 关闭，已经存进库的胶囊保留
      if (!req.reminded) {
        req.reminded = true
        const text = renderTemplate(this.prompts.requests.reflect_reminder, { requestId, saved: req.saved.join(', ') || '（还没有）' })
        return { steer: { text, summary: `提醒：复盘 ${requestId} 还没有结束`, source: { kind: SOURCE_KIND, taskId: req.taskId, requestId, reason: 'reminder' } } }
      }
      this.turns.delete(key)
      this.closeReflect(req, 'abandoned', 'the turn ended again without bt_reflect_done')
      return null
    }
    const attemptsLeft = this.chargeAttempt(req, 'the turn ended without a submission')
    if (attemptsLeft <= 0) {
      this.turns.delete(key)
      return { failed: true }
    }
    const text = renderTemplate(this.prompts.requests.reminder, { requestId, submitTool: SUBMIT_TOOL[req.type], attemptsLeft })
    return { steer: { text, summary: `提醒：请求 ${requestId} 还没有提交`, source: { kind: SOURCE_KIND, taskId: req.taskId, requestId, reason: 'reminder' } } }
  }

  /**
   * agent/error：绑定了请求的回合因错误结束（如模型返回了坏的工具参数 JSON）。
   * 这种回合不经过 turn-stopping，不处理的话请求会一直等下去、挡住后面的任务。
   * 算一次不合法尝试，解除回合绑定；还有次数 → 返回一条重试消息（由适配层 followup 开新回合，新回合按来源重新绑定）。
   * 模型 API / 网络故障（流提前断开、超时、限流、5xx……，2026-11-07）不是模型的错：不算不合法尝试，
   * 每个请求另有 TRANSIENT_RETRY_MAX 次重试；用完之后再出这类错照常计次。
   * toolInput（坏工具参数定位设计方案 Q3）：坏工具参数时 ToolInputTrace.report 的结果 { detail, summary }，detail 放进重试消息
   * @returns {null | { retry: OutgoingMessage } | { failed: true }}
   */
  onTurnError({ sessionId, turn, error, toolInput = null }) {
    const key = turnKey(sessionId, turn)
    const requestId = this.turns.get(key)
    if (!requestId) return null
    this.turns.delete(key)
    const req = this.requests.get(requestId)
    if (!this.isOpen(req)) return null
    const message = errorText(error)
    // 整理回合出错（含人取消）：不自动重发（§5.2），要整理就再敲 /bt curate
    if (req.type === 'curate') {
      this.closeCurate(req, 'abandoned', `the turn errored: ${message}`)
      return null
    }
    const transient = isTransientError(error) && (req.transientRetries ?? 0) < TRANSIENT_RETRY_MAX
    // 坏的工具参数 JSON（代码草稿单独提交设计方案 D4）：树根本没交上来，前 MALFORMED_RETRY_MAX 次不计次
    const isMalformed = isMalformedError(error)
    if (isMalformed) req.malformedTurns = (req.malformedTurns ?? 0) + 1
    const malformed = isMalformed && (req.malformedRetries ?? 0) < MALFORMED_RETRY_MAX
    let charge
    if (transient) {
      req.transientRetries = (req.transientRetries ?? 0) + 1
      charge = `这是模型 API / 网络的故障，不算不合法尝试（这类重试还剩 ${TRANSIENT_RETRY_MAX - req.transientRetries} 次）。`
      this.log(`[bt] ${requestId}: transient turn error, retry ${req.transientRetries}/${TRANSIENT_RETRY_MAX}: ${message}`)
    } else if (malformed) {
      req.malformedRetries = (req.malformedRetries ?? 0) + 1
      charge = `模型返回的工具参数不是合法 JSON，不算不合法尝试（这类重试还剩 ${MALFORMED_RETRY_MAX - req.malformedRetries} 次）。`
      this.log(`[bt] ${requestId}: malformed tool input, retry ${req.malformedRetries}/${MALFORMED_RETRY_MAX}: ${message}`)
    } else {
      const attemptsLeft = this.chargeAttempt(req, `the turn errored: ${message}`)
      if (attemptsLeft <= 0) return { failed: true }
      charge = req.type === 'reflect'
        ? `还能再出错 ${attemptsLeft} 次，用完复盘按放弃关闭。`
        : `这次出错算作一次不合法尝试，还剩 ${attemptsLeft} 次。`
    }
    // 坏工具参数定位设计方案 Q2–Q4：坏工具参数时说明错在哪（只列事实），日志多一行位置
    const detail = isMalformed ? toolInput?.detail ?? '' : ''
    if (isMalformed && toolInput?.summary) this.log(`[bt] ${requestId}: malformed tool input ${toolInput.summary}`)
    const template = req.type === 'reflect' ? this.prompts.requests.reflect_retry : this.prompts.requests.retry
    const drafts = this.draftRefs()
    const text = renderTemplate(template, { requestId, submitTool: SUBMIT_TOOL[req.type], charge, error: message, detail, drafts: drafts.length ? drafts.map((ref) => `\`${ref}\``).join('、') : '（没有）' })
    return { retry: { text, summary: `重试：请求 ${requestId}（上一回合出错）`, source: { kind: SOURCE_KIND, taskId: req.taskId, requestId, reason: 'retry' } } }
  }

  /** 计一次不合法尝试（plan 自己计；expand 记在执行器的在飞请求上）。用完 → 规划作废 / 任务失败。@returns 剩余次数 */
  chargeAttempt(req, reason) {
    if (req.type === 'reflect') {
      req.errors++
      const left = this.maxInvalidAttempts - req.errors
      if (left <= 0) this.closeReflect(req, 'abandoned', `${req.errors} turns errored (last: ${reason})`)
      return left
    }
    if (req.type === 'plan') {
      req.invalidAttempts++
      const left = this.maxInvalidAttempts - req.invalidAttempts
      if (left <= 0) this.closePlan(req, `no valid outline after ${req.invalidAttempts} attempts (last: ${reason})`)
      return left
    }
    const result = this.executor.recordInvalidAttempt(req.requestId, [reason])
    return result.taskFailed || result.error ? 0 : result.attemptsLeft
  }

  /** 会话被关掉（agent/disposed）：它的规划作废，它的任务立即失败（§7.2 审阅点 6）。 */
  onSessionClosed(sessionId) {
    for (const key of [...this.turns.keys()]) if (key.startsWith(`${sessionId}#`)) this.turns.delete(key)
    const plan = this.planning && this.requests.get(this.planning)
    if (plan && plan.sessionId === sessionId) this.closePlan(plan, 'session closed')
    for (const req of this.requests.values()) if (req.type === 'reflect' && req.sessionId === sessionId && this.isOpen(req)) this.closeReflect(req, 'abandoned', 'session closed')
    for (const req of this.requests.values()) if (req.type === 'curate' && req.sessionId === sessionId && this.isOpen(req)) this.closeCurate(req, 'abandoned', 'session closed')
    if (this.curateSession === sessionId) this.curateSession = null
    const task = this.activeTask()
    if (task && this.taskSessions.get(task.taskId) === sessionId) this.executor.abortTask(`session ${sessionId} was closed`, { by: 'session' })
  }

  // ── 提交（工具调用） ─────────────────────────────────────────────────────

  /** bt_submit_tree：新任务的大纲。不合法 → 错误原文 + 剩余次数（§4.2 的校验—修正循环，同一回合内修正）。 */
  submitTree({ sessionId, requestId, tree, code, blackboard }) {
    const check = this.checkRequest(sessionId, requestId, 'plan')
    if (check.error) return { ok: false, error: check.error }
    const { req } = check
    let errors = this.writeDrafts(code)
    if (errors.length === 0) {
      try {
        this.executor.startTask({ tree, goal: req.instruction, taskId: req.taskId, blackboard: blackboard ?? {} })
      } catch (error) {
        errors = error instanceof TreeError ? error.errors : [error.message]
      }
    }
    if (errors.length > 0) {
      req.invalidAttempts++
      const attemptsLeft = this.maxInvalidAttempts - req.invalidAttempts
      this.log(`[bt] plan ${requestId}: outline invalid (attempt ${req.invalidAttempts}): ${errors.join(' | ')}`)
      if (attemptsLeft <= 0) {
        this.closePlan(req, `outline invalid ${req.invalidAttempts} times`)
        return { ok: false, errors, attemptsLeft: 0, planningFailed: true }
      }
      return { ok: false, errors, attemptsLeft }
    }
    req.answered = true
    req.answeredAt = this.now()
    this.planning = null
    this.taskSessions.set(req.taskId, req.sessionId)
    const task = this.executor.task
    return { ok: true, taskId: task.taskId, requestId, version: task.version, tree: renderTree(task.spec), ...this.retiredWarnings(task.spec) }
  }

  /**
   * bt_write_code（代码草稿单独提交设计方案 D1、D2）：给自己正在回答的规划 / 展开 / 修复请求写一条任务内代码草稿。
   * 校验同提交工具的 code 字段（saveDraft：签名 + 沙箱编译）；写错只返回错误原文，不计不合法尝试。
   * 写下的草稿留在本任务草稿区，之后本任务的任何提交都能用 task/名字 引用（回合出错也不丢）。
   */
  writeCode({ sessionId, requestId, name, signature, body, description }) {
    const check = this.checkRequest(sessionId, requestId, ['plan', 'expand', ...PATCH_TYPES])
    if (check.error) return { ok: false, error: check.error }
    const entry = { signature, body, ...(description ? { description } : {}) }
    const result = saveDraft({ library: this.library, sandbox: this.sandbox }, name, entry)
    if (!result.ok) return { ok: false, errors: result.errors }
    check.req.draftWrites = (check.req.draftWrites ?? 0) + 1
    return { ok: true, requestId, name, ref: result.ref, hash: result.hash }
  }

  /** bt_submit_expansion：替换一个 PendingExpansion。 */
  submitExpansion({ sessionId, requestId, subtree, code }) {
    const check = this.checkRequest(sessionId, requestId, 'expand')
    if (check.error) return { ok: false, error: check.error }
    const { req } = check
    const draftErrors = this.writeDrafts(code)
    if (draftErrors.length) return { ok: false, errors: draftErrors, ...this.executor.recordInvalidAttempt(requestId, draftErrors) }
    const result = this.executor.submitExpansion(requestId, subtree)
    if (!result.ok) return result
    req.answered = true
    return { ok: true, taskId: req.taskId, requestId, version: result.version, ids: result.ids, ...this.submissionWarnings(req, result.ids, code) }
  }

  /** bt_submit_patch：回答修复请求（P2 §3）。`ops: []` = 原树继续。 */
  submitPatch({ sessionId, requestId, ops, code }) {
    const check = this.checkRequest(sessionId, requestId, PATCH_TYPES)
    if (check.error) return { ok: false, error: check.error }
    const { req } = check
    const draftErrors = this.writeDrafts(code)
    if (draftErrors.length) return { ok: false, errors: draftErrors, ...this.executor.recordInvalidAttempt(requestId, draftErrors) }
    const result = this.executor.submitPatch(requestId, ops ?? [])
    if (!result.ok) return result
    req.answered = true
    return { ok: true, taskId: req.taskId, requestId, version: result.version, ids: result.ids, ...this.submissionWarnings(req, result.ids, code) }
  }

  /**
   * 复盘请求的"以往任务里待验证的问题"：参考过的任务的问题 + 挂在这次执行过的胶囊上的，按"胶囊 + 子树节点"归组，
   * 列前 capsuleIssuesMax 组（2026-11-30：同一处的问题各次复盘重复记下，按条列会把老的设想挤到后页）
   */
  renderReviewQueue(req) {
    const { records, extra } = this.history.reviewQueue(req.taskId, req.predecessors, { stillWaiting: this.stillWaiting, registryHash: this.registryHash() })
    const page = this.history.config.capsuleIssuesMax
    const groups = groupByNode(extra)
    return renderOpenIssues(records, { groups: groups.slice(0, page), totalGroups: groups.length, total: extra.length, page })
  }

  /**
   * 命令表的指纹（2026-11-30）：命令名、说明、参数。有设想的问题核为 blocked 时记下它；以后命令表变了（加了命令、
   * 改了说明），这些问题重新列出——缺的能力可能已经有了。没有命令表 = null（不记、不比）
   */
  registryHash() {
    if (!this.registry?.list) return null
    if (this._registryHash) return this._registryHash
    const rows = this.registry.list().map((c) => `${c.name}|${c.description ?? ''}|${JSON.stringify(c.params ?? {})}`).sort()
    this._registryHash = crypto.createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 12)
    return this._registryHash
  }

  /** 此刻有候选的胶囊名（库里的 + 本次复盘存下的）：deferred 只能等它们（§3.1） */
  candidateKeys(req) {
    const keys = new Set(Object.entries(this.library.readManifest()).filter(([, info]) => info.candidate && !info.retired).map(([key]) => key))
    for (const key of req?.candidatesSaved?.keys() ?? []) keys.add(key)
    return keys
  }

  /**
   * 此刻每个子树候选相对当前版改动的节点（2026-11-30）：deferred 只能等改同一处的候选、"做进了候选"要改到问题所在的节点。
   * 代码候选不列（整段代码就是改动，问题也没有节点）。@returns {Map<string, string[]>}
   */
  candidateNodes(req) {
    const out = new Map()
    const manifest = this.library.readManifest()
    for (const key of this.candidateKeys(req)) {
      if (!key.startsWith('trees/')) continue
      const info = manifest[key]
      const cand = info?.candidate && this.library.tryGet(`${key}@${info.candidate}`)
      const cur = info?.hash && this.library.tryGet(`${key}@${info.hash}`)
      if (!cand || !cur) continue
      const diff = changedNodes(cur.body, cand.body)
      out.set(key, [...diff.touched, ...diff.removed])
    }
    return out
  }

  /**
   * deferred 的问题还在不在等（§3.1）：等的候选（名字@哈希）仍是那个名字的候选、且 since 之后没被留过 → 还在等。
   * 只有名字（结束复盘时已经没有候选）→ 不等了。箭头函数：传给 TaskHistory 时 this 不丢
   */
  stillWaiting = (waitingFor, since) => {
    const at = String(waitingFor ?? '').lastIndexOf('@')
    if (at < 0) return false
    const key = waitingFor.slice(0, at)
    const hash = waitingFor.slice(at + 1)
    if (this.library.readManifest()[key]?.candidate !== hash) return false
    return !(this.library.versions?.get(key, hash)?.keeps ?? []).some((k) => k.at > since)
  }

  /** bt_inspect what=issues（2026-11-30）：挂在这次执行过的胶囊上的待核对问题，按节点组，从第 offset 组起一页 */
  issuesPage(req, args) {
    if (!this.history) return { ok: false, error: '没有启用任务历史' }
    const { extra } = this.history.reviewQueue(req.taskId, req.predecessors, { stillWaiting: this.stillWaiting, registryHash: this.registryHash() })
    const all = groupByNode(extra)
    const page = this.history.config.capsuleIssuesMax
    const offset = Number.isInteger(args?.offset) && args.offset > 0 ? args.offset : 0
    const groups = all.slice(offset, offset + page).map((g) => ({
      group: g.group, capsule: g.capsule, ...(g.node ? { node: g.node } : {}),
      issues: g.items.map((item) => {
        const opens = (item.issue.reviews ?? []).filter((r) => r.status === 'open').length
        return {
          record: item.taskId, issue: item.issue.index, version: item.capsule,
          where: item.issue.where, kind: item.issue.kind, problem: item.issue.problem, evidence: item.issue.evidence,
          ...(item.issue.idea ? { idea: item.issue.idea } : {}), ...(opens ? { reviewedOpen: opens } : {}),
          ...(item.issue.status === 'deferred' ? { waitedFor: item.issue.waitingFor ?? null } : {}),
          ...(item.issue.status === 'blocked' ? { blockedBefore: true } : {}), at: item.at
        }
      })
    }))
    const next = offset + page < all.length ? offset + page : null
    return { ok: true, what: 'issues', value: { totalGroups: all.length, total: extra.length, offset, groups, ...(next !== null ? { next } : {}) } }
  }

  /** bt_inspect（P2 §4.4）：当前任务；复盘回合里看复盘请求持有的那个已结束的任务（P4 §2.4）。 */
  async inspect(args, { sessionId = null } = {}) {
    const req = this.reflectRequestFor(sessionId)
    if (args?.what === 'issues') {
      if (!req) return { ok: false, error: 'issues 只在复盘回合可看（挂在这次执行过的胶囊上的待核对问题）' }
      return this.issuesPage(req, args)
    }
    // E3：本任务的规划 / 展开 / 修复回合查过的源码，只在复盘回合
    if (args?.what === 'sources') {
      if (!req) return { ok: false, error: 'sources 只在复盘回合可看（规划 / 展开 / 修复回合查过的源码，就在你自己的对话里）' }
      const reads = this.sourcesOf(req.taskId)
      return { ok: true, what: 'sources', value: { total: reads.length, reads } }
    }
    // Q22：逐 tick 移动记录，只在陆地训练场那一轮的复盘里有
    if (args?.what === 'motion') {
      if (!req) return { ok: false, error: 'motion 只在陆地寻路训练场那一轮的复盘里可看' }
      const data = loadMotion(this.motionFile(req.taskId))
      if (!data) return { ok: false, error: '这个任务没有逐 tick 移动记录（只有陆地寻路训练场的轮次有）' }
      return queryMotion(data, args, { taskStartMs: taskStartMs(req.task) })
    }
    if (req) return this.executor.inspect(args, { task: req.task, reflect: true })
    const result = await this.executor.inspect(args)
    // 修复回合里看到的值记在在飞请求上，提交补丁时比对写死值（2026-11-13）
    const pending = this.requests.get(this.executor.task?.pending?.requestId)
    if (pending?.seen && result?.ok) {
      const add = this.seenAdder(pending)
      const value = result.value ?? {}
      if (args?.what === 'blackboard') for (const [key, v] of Object.entries(value.values ?? {})) addShownValues(v, `bt_inspect 黑板 ${args.id ? `${args.id} 的 ` : ''}${key}`, add)
      if (args?.what === 'snapshot') addSnapshotValues(value.state ?? value.diff ?? {}, `快照 ${value.name ?? value.to} 的 `, add)
      if (args?.what === 'live') addSnapshotValues(value.state ?? {}, `${value.name} 的 `, add)
    }
    return result
  }

  /**
   * 记一个"这个请求里看到的值"：任务参数（开局黑板里的值）除外——它们本来就在指令里（2026-11-13）。
   * @returns {(value, where) => void}
   */
  seenAdder(req) {
    const params = new Set()
    const initial = this.executor.task?.taskId === req.taskId ? this.executor.task.initialBlackboard : null
    addShownValues(initial ?? {}, '', (value) => params.add(valueKey(value)))
    return (value, where) => {
      const key = valueKey(value)
      if (key && !params.has(key) && !req.seen.has(key)) req.seen.set(key, where)
    }
  }

  /** 展开 / 补丁通过后的警告：用了已下架的名字（D9）+ 新节点里写死了这个请求里看到的值（2026-11-13）。 */
  submissionWarnings(req, ids, code) {
    const warnings = this.retiredWarnings(this.executor.task?.spec, ids).warnings ?? []
    const task = this.executor.task
    if (req.seen?.size && task) {
      const nodes = (ids ?? []).map((id) => task.byId.get(id)?.spec).filter(Boolean)
      const hits = seenLiteralHits({ nodes, code, seen: req.seen, registry: this.registry })
      if (hits.length) {
        this.executor.log(req.taskId, { event: 'literal/warning', requestId: req.requestId, hits })
        for (const hit of hits) {
          warnings.push(`${hit.path} = ${JSON.stringify(hit.value)} is the same as ${hit.where}, a value of this run that this request showed you. Written into the tree it only fits this run: reference the key with "$…" or read it in the tree (if it really is a game constant, ignore this). The tree still runs — this is only a warning`)
        }
      }
    }
    return warnings.length ? { warnings } : {}
  }

  /** bt_abort_task：放弃规划中的新任务，或放弃在跑的任务（默认中止流程，进 failed）。 */
  abort({ sessionId, requestId = null, reason }) {
    const text = reason || 'abandoned by the model'
    const plan = this.planning && this.requests.get(this.planning)
    if (plan && (!requestId || requestId === plan.requestId)) {
      if (sessionId && plan.sessionId !== sessionId) return { ok: false, error: `规划请求 ${plan.requestId} 属于另一个会话` }
      this.closePlan(plan, `abandoned: ${text}`)
      return { ok: true, cancelled: 'plan', requestId: plan.requestId, taskId: plan.taskId }
    }
    const task = this.activeTask()
    if (!task) return { ok: false, error: '没有正在规划或进行的任务' }
    const owner = this.taskSessions.get(task.taskId)
    if (sessionId && owner && owner !== sessionId) return { ok: false, error: `任务 ${task.taskId} 属于另一个会话` }
    this.executor.abortTask(text, { by: 'agent' })
    return { ok: true, cancelled: 'task', taskId: task.taskId }
  }

  /** bt_view：当前任务树（带 id 与状态）、黑板、在飞请求、代码草稿。复盘回合里看复盘的那个任务。 */
  view({ sessionId = null } = {}) {
    const reflect = this.reflectRequestFor(sessionId)
    if (reflect) {
      const task = reflect.task
      return {
        planning: null,
        reviewing: reflect.requestId,
        task: {
          taskId: task.taskId, goal: task.goal, state: task.state, version: task.version, result: task.result, pending: null,
          tree: renderTree(task.spec, { statuses: statusMap(task) }),
          blackboard: blackboardShape(task.blackboard.snapshot()),
          drafts: draftList(reflect.drafts).map((d) => d.ref)
        }
      }
    }
    const plan = this.planning ? this.requests.get(this.planning) : null
    const planning = plan ? { requestId: plan.requestId, taskId: plan.taskId, instruction: plan.instruction } : null
    const task = this.executor.task
    if (!task) return { task: null, planning }
    const pending = task.pending
    return {
      planning,
      task: {
        taskId: task.taskId,
        goal: task.goal,
        state: task.state,
        version: task.version,
        result: task.result,
        pending: pending ? {
          requestId: pending.requestId, type: pending.type, stale: pending.stale,
          nodeId: pending.evidence?.nodeId ?? pending.evidence?.interrupted?.id ?? null,
          title: this.executor.directory(task)?.title ?? null
        } : null,
        tree: renderTree(task.spec, { statuses: statusMap(task), mark: pending?.type === 'expand' ? pending.evidence.nodeId : null }),
        blackboard: blackboardShape(task.blackboard.snapshot()),
        drafts: this.draftRefs()
      }
    }
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  /**
   * 树里引用了已下架的名字（D9）：只警告、不拦——下架可能是误判，带哈希的引用照常能跑。
   * ids 给了只看这些新节点（展开 / 补丁），没给看整棵树（大纲）。@returns {{ warnings?: string[] }}
   */
  retiredWarnings(spec, ids = null) {
    if (!spec) return {}
    const manifest = this.library.readManifest()
    const only = ids ? new Set(ids) : null
    const warnings = []
    walkSpec(spec, (node) => {
      if (typeof node.ref !== 'string' || (only && !only.has(node.id))) return
      const key = node.ref.split('@')[0]
      const retired = manifest[key]?.retired
      if (!retired) return
      warnings.push(`[${node.id}] ${key} is retired (${retired.reason})${retired.supersededBy ? `; superseded by ${retired.supersededBy}` : ''}. The tree still runs — this is only a warning`)
    })
    return warnings.length ? { warnings } : {}
  }

  /**
   * 有没有已经发给这个会话、还在排队等新回合的请求（开着、还没绑到任何回合）。
   * 回合要结束时，"查了源码没写事实"的提醒先给它让路（2026-11-21，task-20261121063943-1：修复请求在提醒那一步后面排了 41 秒）。
   */
  hasQueuedRequest(sessionId) {
    const bound = new Set(this.turns.values())
    for (const req of this.requests.values()) {
      if (req.sessionId === sessionId && this.isOpen(req) && !bound.has(req.requestId)) return true
    }
    return false
  }

  isOpen(req) {
    if (!req || req.answered || req.closed) return false
    if (!['plan', 'reflect', 'curate'].includes(req.type)) return this.executor.task?.pending?.requestId === req.requestId
    return true
  }

  checkRequest(sessionId, requestId, type) {
    const req = this.requests.get(requestId)
    if (!req) return { error: `没有请求 ${requestId}` }
    if (Array.isArray(type) ? !type.includes(req.type) : req.type !== type) return { error: `${requestId} 是 ${req.type} 请求，请用 ${SUBMIT_TOOL[req.type]} 回答` }
    if (sessionId && req.sessionId !== sessionId) return { error: `请求 ${requestId} 属于另一个会话` }
    if (req.answered) return { error: `请求 ${requestId} 已经回答过` }
    if (req.closed) return { error: `请求 ${requestId} 已关闭${req.closeReason ? `：${req.closeReason}` : ''}；本回合交不上了，不必再交` }
    if (!this.isOpen(req)) return { error: `请求 ${requestId} 已关闭（执行器已经不在等它）` }
    return { req }
  }

  closePlan(req, reason) {
    req.closed = true
    req.closeReason ??= reason
    if (this.planning === req.requestId) this.planning = null
    this.library.endDrafts(req.taskId)
    this.releaseTask(req.taskId)
    this.log(`[bt] plan ${req.requestId} closed: ${reason}`)
  }

  /** 提交工具的 code 字段 → 任务草稿区。@returns {string[]} 错误 */
  writeDrafts(code) {
    if (code === undefined || code === null) return []
    if (typeof code !== 'object' || Array.isArray(code)) return ['code must be an object { <name>: { signature, body, description? } }']
    const errors = []
    for (const [name, entry] of Object.entries(code)) {
      const result = saveDraft({ library: this.library, sandbox: this.sandbox }, name, entry)
      if (!result.ok) errors.push(...result.errors.map((e) => `code.${name}: ${e}`))
    }
    return errors
  }

  draftRefs() {
    return this.library.list().filter((row) => row.draft).map((row) => row.ref)
  }

  message(req, text, summary) {
    return { text, summary: summary.length > 120 ? `${summary.slice(0, 119)}…` : summary, source: { kind: SOURCE_KIND, ...(req.taskId ? { taskId: req.taskId } : {}), requestId: req.requestId, reason: req.type } }
  }
}

/** 每个请求不计次的 API / 网络故障重试上限 */
const TRANSIENT_RETRY_MAX = 5
/** 每个请求不计次的"坏工具参数 JSON"重试上限（代码草稿单独提交设计方案 D4）；用完再出照常计次 */
const MALFORMED_RETRY_MAX = 2
const MODEL_FAULT = /invalid json|malformed|tool input|schema|invalid arguments/i
const TRANSIENT = /stream ended before message_stop|stream (?:was )?(?:closed|interrupted|aborted)|premature close|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network|timed? ?out|timeout|rate.?limit|overloaded|too many requests|service unavailable|bad gateway|gateway timeout|\b(?:429|500|502|503|504|529)\b/i

/** 回合出错是不是模型返回了坏的工具参数（JSON 不完整 / 不合法、不符合 schema）。 */
export function isMalformedError(error) {
  return MODEL_FAULT.test(`${error?.code ?? ''} ${errorText(error)}`)
}

/** 回合出错是不是模型 API / 网络的故障（而不是模型交了坏东西）。人或训练器取消回合不算。 */
export function isTransientError(error) {
  const text = `${error?.code ?? ''} ${errorText(error)}`
  if (MODEL_FAULT.test(text) || /cancel|abort(?:ed)? by|training stopped/i.test(text)) return false
  return TRANSIENT.test(text) || ['ETIMEDOUT', 'ECONNRESET', 'STREAM_INTERRUPTED', 'NETWORK_ERROR', 'RATE_LIMITED', 'OVERLOADED'].includes(error?.code)
}

function errorText(error) {
  const text = error?.message ?? (typeof error === 'string' ? error : JSON.stringify(error))
  return String(text ?? 'unknown error').slice(0, 500)
}

const BY_TEXT = { tree: '根 SUCCESS', agent: '你用 bt_abort_task 放弃', user: '人放弃', session: '会话没了', executor: '执行器判定失败' }

/** 草稿区的拷贝（任务结束前取）：{ taskId, entries: Map<"task/name@hash", entry>, latest: Map<name, hash> } */
function copyDrafts(library, taskId) {
  const drafts = library.drafts
  if (!drafts || drafts.taskId !== taskId) return { taskId, entries: new Map(), latest: new Map() }
  return { taskId, entries: new Map(drafts.entries), latest: new Map(drafts.latest) }
}

function draftList(drafts) {
  return [...(drafts?.latest ?? [])].map(([name, hash]) => ({ ref: `task/${name}@${hash}`, name }))
}

function parseDraftRef(ref) {
  const match = typeof ref === 'string' ? /^task\/([a-z0-9][a-z0-9._-]*)(?:@([0-9a-f]{4,64}))?$/.exec(ref) : null
  return match ? { name: match[1], hash: match[2] ?? null } : null
}

/**
 * 子树胶囊丢了 read（P4 §4.4，游戏内验收发现）：出处子树里调用某段代码的节点带着 read，胶囊里调用同一段代码的节点却少了其中的来源。
 * 代码读 state.<来源>，节点不 read 它，运行时 state 就是 undefined——保存时看不出来，要等下一次任务用到才失败。
 * "同一段代码"按名字认：出处里的 task/<草稿> 看它在本次复盘里转正成了哪个 code/<名字>；code/<名字> 不论版本。
 * @returns {string[]}
 */
export function missingReads(req, from, compiled) {
  let origin = null
  walkSpec(req.task.spec, (node) => { if (node.id === from) origin = node })
  if (!origin) return []
  const codeName = (ref) => {
    if (typeof ref !== 'string') return null
    const draft = parseDraftRef(ref)
    if (draft) {
      const promoted = req.promoted.get(draft.name)
      return promoted ? promoted.ref.replace(/@[0-9a-f]+$/, '') : null
    }
    return ref.startsWith('code/') ? ref.replace(/@[0-9a-f]+$/, '') : null
  }
  const reads = new Map() // code/<名字> → [{ id, read }]
  walkSpec(origin, (node) => {
    const name = codeName(node.ref)
    if (!name || !node.read?.length) return
    if (!reads.has(name)) reads.set(name, [])
    reads.get(name).push({ id: node.id, read: node.read })
  })
  const errors = []
  walkSpec(compiled, (node) => {
    const name = codeName(node.ref)
    for (const call of reads.get(name) ?? []) {
      const missing = call.read.filter((source) => !(node.read ?? []).includes(source))
      if (missing.length) {
        errors.push(`[${node.id}] ${name}: in this task ${call.id} called it with read: ${JSON.stringify(call.read)}, here read is ${JSON.stringify(node.read ?? [])} — without it state.${missing[0]} is undefined inside the code; add ${JSON.stringify(missing)} to read (or, if this call really does not need it, the code must not touch state.${missing[0]})`)
        break
      }
    }
  })
  return errors
}

/** task/name（最新版）或 task/name@hash → 草稿条目（带 name、hash）。 */
function findDraft(drafts, ref) {
  const target = parseDraftRef(ref)
  if (!target || !drafts) return null
  const hash = target.hash ?? drafts.latest.get(target.name)
  const entry = hash && drafts.entries.get(`task/${target.name}@${hash}`)
  return entry ? { ...entry, name: target.name, hash } : null
}

function turnKey(sessionId, turn) {
  return `${sessionId}#${turn}`
}

function statusMap(task) {
  return new Map([...task.byId.values()].map((node) => [node.id, node.lastStatus]))
}

/**
 * 黑板形状（I13）：一行一个键，只给类型与结构（列表长度、对象字段），**不给值**。
 * 大模型据此知道"有什么可以 `$键` 引用"，但看不到可以抄成字面量的具体值。
 */
export function blackboardShape(snapshot) {
  const entries = Object.entries(snapshot ?? {})
  if (entries.length === 0) return '（空）'
  return entries.map(([key, value]) => `${key}: ${shapeOf(value)}`).join('\n')
}

/** 展开请求里直接给值的上限（序列化后的字节数）：失败原因这类枚举、短列表在内，大块数据只给形状。 */
export const EXPAND_VALUE_BYTES = 200

/**
 * 展开请求里的黑板（2026-11-13 起）：小的值直接给（`键 = 值`），大块数据与记忆世界查询结果只给形状。
 * 记忆世界的值仍然看不到（I13）；任务自己执行出来的小结论（规划器的 mode、缺了什么……）看得到。
 * @param {object} snapshot
 * @param {{ hidden?: string[], maxBytes?: number }} [options]
 */
export function blackboardView(snapshot, { hidden = [], maxBytes = EXPAND_VALUE_BYTES } = {}) {
  const entries = Object.entries(snapshot ?? {})
  if (entries.length === 0) return '（空）'
  const hide = new Set(hidden)
  return entries.map(([key, value]) => {
    if (hide.has(key)) return `${key}: ${shapeOf(value)}（记忆世界查询结果，只给形状）`
    const text = JSON.stringify(value)
    const bytes = Buffer.byteLength(text ?? '')
    return bytes <= maxBytes ? `${key} = ${text}` : `${key}: ${shapeOf(value)}（${bytes} 字节，只给形状）`
  }).join('\n')
}

/** 展开请求的现场（evidence.buildExpansionContext）→ 消息里的两段；都没有就是空串。 */
export function renderExpansionContext(context, { maxBytes = EXPAND_VALUE_BYTES } = {}) {
  if (!context) return ''
  const label = (node) => `${node.id}${node.name ? `「${node.name}」` : ''}`
  const sections = []
  if (context.failures?.length) {
    sections.push(['## 前面没做成的分支（近的在前）', '',
      ...context.failures.map((f) => [
        `- ${f.at.id === f.arm.id ? label(f.arm) : `${label(f.arm)}：失败在 ${label(f.at)}`}（${f.at.type}）；错误：${f.error ?? (f.at.type === 'Condition' ? '（无：条件不成立）' : '（无）')}`,
        ...(f.frames ?? []).map((frame) => `  子树 ${frame.id}（${frame.ref ?? '?'}）退出时的黑板：\n${blackboardView(frame.values, { hidden: context.hidden, maxBytes }).replace(/^/gm, '    ')}`)
      ].join('\n'))
    ].join('\n'))
  }
  if (context.frames?.length) {
    sections.push(['## 展开点所在子树的黑板（由外到内；展开出来的节点读写最里面一层，读不到再回落上面的任务黑板）', '',
      ...context.frames.map((f) => `${f.id}（${f.ref ?? '?'}）：\n${blackboardView(f.values, { hidden: context.hidden, maxBytes }).replace(/^/gm, '  ')}`)
    ].join('\n'))
  }
  return sections.length ? `\n${sections.join('\n\n')}\n` : ''
}

const MAX_SHAPE_DEPTH = 3
const MAX_SHAPE_FIELDS = 12

/**
 * 值的形状：`int` / `string` / `list(3) of {id: string, count: int}` / `{pattern: list(3) of string, …}`。
 * @param {object} [options]  { maxDepth, maxFields }：状态来源的形状（data_shapes）要看得更深、字段更全
 */
export function shapeOf(value, depth = 0, { maxDepth = MAX_SHAPE_DEPTH, maxFields = MAX_SHAPE_FIELDS } = {}) {
  const sub = (v) => shapeOf(v, depth + 1, { maxDepth, maxFields })
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'number'
  if (typeof value === 'string') return 'string'
  if (Array.isArray(value)) {
    if (value.length === 0) return 'list(0)'
    if (depth >= maxDepth) return `list(${value.length})`
    const kinds = [...new Set(value.map(sub))]
    const item = kinds.length <= 3 ? kinds.join(' | ') : `${kinds.slice(0, 3).join(' | ')} | …`
    return `list(${value.length}) of ${item}`
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    if (keys.length === 0) return '{}'
    if (depth >= maxDepth) return `{${keys.length} 个字段}`
    const fields = keys.slice(0, maxFields).map((k) => `${k}: ${sub(value[k])}`)
    if (keys.length > maxFields) fields.push(`…另 ${keys.length - maxFields} 个字段`)
    return `{${fields.join(', ')}}`
  }
  return typeof value
}

/** 复盘请求里"和参考过的同类任务比"一段（任务历史方案 H12）：只列数字，不下结论。 */
export function renderCompare(profile, records) {
  if (records.length === 0) return '（没有：这次规划 / 展开 / 修补时没有用 task_get 参考过以往任务）'
  const sec = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : '?')
  const row = (label, m) => `${label}：mod 调用 ${m?.modCalls ?? '?'} 次，执行 ${sec(m?.execMs)}，回合 ${m?.turns ?? '?'}` +
    `；规划 ${sec(m?.planMs)}，执行中等 LLM ${sec(m?.waitMs)}，复盘 ${m?.reflectMs === 'now' ? '（进行中）' : sec(m?.reflectMs)}` +
    `，token ${m?.tokens?.total ?? '?'}${m?.reflectTokens?.total ? `（复盘另 ${m.reflectTokens.total}）` : ''}`
  // 调用胶囊时传的参数（候选评估证据补充 E3）：版本和参数并排看。这次没调胶囊、以往也没调的就不写这一行
  const mine = callLines(profile)
  const callRow = (calls) => (calls === null ? '  调用：（这条记录没有记参数）' : `  调用：${calls.join('；')}`)
  const lines = [row('这次', profile ? { ...profile, reflectMs: 'now' } : null)]
  if (mine?.length) lines.push(callRow(mine))
  for (const rec of records) {
    lines.push(`${row(rec.taskId, rec.metrics)}（${rec.outcome}；${rec.goal}）`)
    const theirs = callLines(rec.profile)
    if (theirs?.length || (theirs === null && mine?.length)) lines.push(callRow(theirs))
  }
  return lines.join('\n')
}

/** 复盘请求里"涉及这次所用版本的待核对判断"一段（胶囊版本说明方案 V4）。 */
function renderVersionClaims(items) {
  if (!items?.length) return '（没有）'
  const lines = ['（`task_assess` 的 claims 里每条写 { ref: "<名字>@<新版哈希>", claim: <方括号里的序号>, status: confirmed | refuted | open, evidence }）']
  for (const item of items) {
    const better = item.claim.better === 'new' ? `新版 @${item.newHash} 更好` : `旧版 @${item.oldHash} 更好`
    const used = item.used.map((side) => (side === 'new' ? `新版 @${item.newHash}` : `旧版 @${item.oldHash}`)).join('、')
    lines.push(`${item.key}@${item.newHash}（替换了 @${item.oldHash}）[${item.index}]${item.claim.change ? `（改动 ${item.claim.change}）` : ''} ${better}：${item.claim.when}（${item.claim.basis === 'measured' ? `实测：${item.claim.evidence ?? ''}` : '推测'}）；这次用到的是${used}`)
  }
  return lines.join('\n')
}

/** 只因孩子列表变了才算改动的字段（候选与问题核对改进设计方案 §1.1） */
const STRUCTURAL_FIELDS = new Set(['children', 'child', 'until', 'expect'])
/** 只是说明文字的字段：改了不影响执行，不算改动（2026-11-30：候选改了几个节点的 name，根节点被当成改动、"下面失败 27 次"） */
const DESCRIPTIVE_FIELDS = new Set(['name'])

/**
 * 候选子树相对当前版改动的节点（§1.1）。touched = 新增的 + 真改了字段的（只因孩子增删才"改动"的祖先不算）；
 * removed = 候选里没有了的；all = diffSpecs 列出的全部 id；consequence = 只因孩子增删才算改动的祖先。
 */
export function changedNodes(currentBody, candidateBody) {
  const raw = diffSpecs(currentBody, candidateBody)
  const behavioral = (c) => Object.keys(c.fields).some((k) => !DESCRIPTIVE_FIELDS.has(k))
  const d = { ...raw, changed: raw.changed.filter(behavioral) }
  const addRemove = [...d.added, ...d.removed].map((n) => n.id)
  const consequence = d.changed
    .filter((c) => Object.keys(c.fields).filter((k) => !DESCRIPTIVE_FIELDS.has(k)).every((k) => STRUCTURAL_FIELDS.has(k)) && addRemove.some((id) => id.startsWith(`${c.id}.`)))
    .map((c) => c.id)
  const touched = [...d.added.map((n) => n.id), ...d.changed.map((c) => c.id).filter((id) => !consequence.includes(id))]
  return { touched, removed: d.removed.map((n) => n.id), all: [...d.added, ...d.changed, ...d.removed].map((n) => n.id), consequence }
}

/**
 * changes 的节点核对（§2.1）：每个列出的节点要改动过（自己或下面的节点在差异里）；差异里每个节点要被某处改动覆盖
 * （等于列出的节点、在它下面，或只因孩子增删才改动的祖先）。@returns {string[]} 错误
 */
export function checkChangeNodes(changes, diff) {
  const errors = []
  const under = (id, top) => id === top || id.startsWith(`${top}.`)
  const listed = changes.flatMap((c) => c.nodes.map((node) => ({ id: c.id, node })))
  for (const { id, node } of listed) {
    if (!diff.all.some((d) => under(d, node))) errors.push(`versionNote.changes ${id} 列的节点 ${node} 相对旧版没有改动（它和它下面的节点都没变）`)
  }
  const uncovered = diff.all.filter((d) => !listed.some(({ node }) => under(d, node) || (diff.consequence.includes(d) && node.startsWith(`${d}.`))))
  if (uncovered.length) errors.push(`这些节点相对旧版改动了，但没写进任何一处改动的 nodes：${uncovered.join('、')}（每处改动要覆盖它改的节点，免得以后分不清是哪一处的效果）`)
  return errors
}

/**
 * 候选的节点这次的执行（§1.1）：找 ref = 候选引用的 use 节点，数 "<use>/<节点>" 的退出、成功 / 失败。
 * 只数这个节点自己的结果：它下面的条件判否、选择器换分支是正常的控制流，不算失败（2026-11-30 去掉"下面的节点失败 N 次"）。
 * type = 节点类型（条件节点的失败就是判否）。
 */
export function nodeRuns(task, ref, nodes) {
  const events = (task?.events ?? []).filter((e) => e.event === 'node' && (e.phase === 'exit' || e.phase === 'enter') && typeof e.id === 'string')
  // 用到这个胶囊的节点：进入或退出时带着这个引用（任务在子树里中断时只有进入事件，2026-12-01）
  const uses = [...new Set(events.filter((e) => e.ref === ref).map((e) => e.id))]
  return nodes.map((node) => {
    const row = { node, type: null, runs: 0, successes: 0, failures: 0 }
    let entered = 0
    for (const use of uses) {
      const id = `${use}/${node}`
      for (const e of events) {
        if (e.id !== id) continue
        row.type ??= e.type ?? null
        if (e.phase === 'enter') {
          entered++
          continue
        }
        row.runs++
        if (e.status === 'SUCCESS') row.successes++
        else if (e.status === 'FAILURE') row.failures++
      }
    }
    // 进去了、没有退出：任务在这个节点里面中断
    if (entered > row.runs) row.unfinished = entered - row.runs
    return row
  })
}

const runsText = (r) => `${r.node} 执行 ${r.runs} 次${r.runs ? (r.type === 'Condition' ? `（判真 ${r.successes} / 判否 ${r.failures}）` : `（成功 ${r.successes} / 失败 ${r.failures}）`) : ''}${r.unfinished ? `，另有 ${r.unfinished} 次进去了、任务在里面中断` : ''}`

/** task_assess 的 claims：只能核对复盘请求里列出的判断。@returns {{ items, errors }} */
function checkClaimReview(claims, open) {
  const errors = []
  const items = []
  if (claims === undefined || claims === null) return { items, errors }
  if (!Array.isArray(claims)) return { items, errors: ['claims 要是数组'] }
  const byId = new Map(open.map((item) => [`${item.key}@${item.newHash}#${item.index}`, item]))
  const listed = open.map((item) => `{ ref: "${item.key}@${item.newHash}", claim: ${item.index} }`)
  for (const [i, c] of claims.entries()) {
    const at = `claims[${i}]`
    const ref = typeof c?.ref === 'string' ? c.ref.trim() : ''
    const index = typeof c?.claim === 'string' && /^\s*\[?\d+\]?\s*$/.test(c.claim) ? Number(c.claim.replace(/[[\]\s]/g, '')) : c?.claim
    const item = byId.get(`${ref}#${index}`)
    if (!item) {
      errors.push(listed.length
        ? `${at}：对不上待核对的判断（ref=${JSON.stringify(c?.ref)}，claim=${JSON.stringify(c?.claim)}）。ref 写"名字@新版哈希"，claim 写方括号里的序号；这次能核对的是：${listed.join('、')}`
        : `${at}：这次没有可核对的版本判断（复盘请求里没有列出），不用写 claims`)
    }
    if (!['confirmed', 'refuted', 'open'].includes(c?.status)) errors.push(`${at}.status 要是 confirmed / refuted / open 之一`)
    if (typeof c?.evidence !== 'string' || !c.evidence.trim()) errors.push(`${at}.evidence 必填：凭什么这么判断（这次的条件与指标）`)
    if (item) items.push({ key: item.key, newHash: item.newHash, index: item.index, status: c.status, evidence: String(c.evidence ?? '').trim() })
  }
  return { items, errors }
}

/** 成本画像后面的一行：LLM 回合花的时间与 token（执行的成本画像只算树执行）。 */
function renderLlmLine(usage, profile) {
  const sec = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : '?')
  return `LLM 回合：规划（发请求到交树）${sec(usage.planMs)}，执行中等 LLM（展开 / 修补）${sec(profile?.waitMs)}；规划 / 展开 / 修补回合 token ${usage.tokens?.total ?? '?'}（复盘回合不在内）`
}

/**
 * 复盘请求里"前驱的待验证问题"一段（H7）。
 * 以往复盘已经核为 open 过的，标出次数（2026-11-29）：skills/review.md 要求这种问题这次落地成候选、或给出设想行不通的证据。
 */
export function renderOpenIssues(records, capsuleIssues = null) {
  const extra = capsuleIssues?.total ? capsuleIssues : null
  if (records.length === 0 && !extra) return '（没有：这次规划 / 展开 / 修补时没有用 task_get 参考过以往任务、参考的任务没有待验证的问题，这次执行过的胶囊上也没有挂着待核对的问题）'
  const lines = ['（`task_assess` 的 review 里每条写 { record: "<任务 id>", issue: <方括号里的序号>, status, evidence }；按节点归组的，一组也可以写 { group: "<组名>", status, evidence } 一次核对整组）']
  const issueLine = (issue, via = null) => {
    const opens = (issue.reviews ?? []).filter((r) => r.status === 'open').length
    const back = issue.status === 'deferred' ? `（等的候选 ${issue.waitingFor ?? '?'} 已有结论，重新列出）`
      : issue.status === 'blocked' ? '（核为 blocked 之后命令表有变化——加了命令或改了说明——重新列出）' : ''
    const mark = `${back}${opens ? `（以往复盘已核为 open ${opens} 次）` : ''}`
    const at = via ? `（挂在 ${via.capsule}${via.node ? ` 的 ${via.node}` : ''}）` : issue.node ? `（子树里的 ${issue.node}）` : ''
    return `  [${issue.index}]${mark} ${issue.where}${at}（${issue.kind}）：${issue.problem}；证据：${issue.evidence}${issue.idea ? `；当时的设想：${issue.idea}` : ''}`
  }
  if (records.length) lines.push('**这次参考过的任务**：')
  for (const rec of records) {
    lines.push(`${rec.taskId}（${rec.goal}）`)
    for (const issue of rec.issues) lines.push(issueLine(issue))
    if (rec.omitted) lines.push(`  （另有 ${rec.omitted} 条待验证的没列：挂在这次没执行到的胶囊上、在等某个候选的结论，或没有设想、已被以往复盘多次核为 open。这次不用核对，task_get 里照样看得到）`)
  }
  if (extra) {
    const shown = extra.groups.length
    const rest = extra.totalGroups - shown
    lines.push(`**挂在这次执行过的胶囊上的**（不论这次参考没参考那个任务；按"胶囊 + 子树里的节点"归组，同一处的问题在一组：共 ${extra.totalGroups} 组 / ${extra.total} 条，有设想的组在前、再按组里最新一条的时间从新到旧，列了 ${shown} 组${rest > 0 ? `，其余 ${rest} 组用 \`bt_inspect({ what: "issues", offset: ${shown} })\` 翻看，每页 ${extra.page} 组，同样可以核对` : ''}）：`)
    for (const g of extra.groups) {
      lines.push(`组 ${g.group}（${g.items.length} 条${g.node ? '' : '，没有节点信息'}）：`)
      for (const item of g.items) lines.push(`${issueLine(item.issue, { capsule: item.capsule }).replace(/^ {2}\[/, `  ${item.taskId} [`)}`)
    }
  }
  return lines.join('\n')
}

/** 本任务 task/start 事件的时刻（epoch 毫秒）；内存里的事件被挤掉了就用 startedAt */
function taskStartMs(task) {
  const start = (task?.events ?? []).find((e) => e.event === 'task/start')
  const at = start ? Date.parse(start.at) : NaN
  if (Number.isFinite(at)) return at
  return typeof task?.startedAt === 'number' ? task.startedAt : null
}

/** 已有候选时 capsule_save 不说清做法（D1）：列出几种做法 */
function candidateExistsText(key, hash, ran) {
  return [
    `${key} already has a candidate @${hash}. Say which of these you mean:`,
    ran
      ? `- it ran in this task: first decide on it with capsule_candidate (promote if this run showed it is better than the current version, discard otherwise), then save the new candidate (after promote, replaces = the new current version; after discard, replaces = the current version and say in versionNote.change which discarded candidate it builds on)`
      : `- build on it (it has not run yet): resubmit with revises: "${hash}" and carry its changes over; versionNote.change lists all changes against the current version and says "修订自 @${hash}"`,
    ...(ran ? [] : [`- a different idea that conflicts with it: discard it first with capsule_candidate (say why), then save the new candidate`]),
    `- not sure yet: record the idea in task_assess and leave the candidate as it is`
  ].join('\n')
}

/** 任务历史里的候选一栏（D6） */
function candidateRows(use) {
  return [
    ...use.ran.map((c) => ({ ref: `${c.key}@${c.hash}`, current: `${c.key}@${c.current}`, ran: true })),
    ...use.pinnedNotRan.map((c) => ({ ref: `${c.key}@${c.hash}`, current: `${c.key}@${c.current}`, ran: false }))
  ]
}
