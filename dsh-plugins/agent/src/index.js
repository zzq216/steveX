import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { deriveTurnTokenUsage } from '@deepseek-ai/dsh-token-meter/client'
import { normalizeConfig, steveXRoot } from './config.js'
import { createRuntime } from './runtime.js'
import { Bridge, REFLECT_ONLY_TOOLS, CURATE_ONLY_TOOLS, REVIEW_OR_CURATE_TOOLS, KNOWLEDGE_TOOLS } from './llm/bridge.js'
import { FactTurns } from './llm/fact_turns.js'
import { FastBridge, FAST_ONLY_TOOLS, FAST_TOOLS } from './llm/fast_bridge.js'
import { ToolInputTrace } from './llm/tool_input_trace.js'
import { isMalformedError } from './llm/bridge.js'
import { loadPrompts } from './llm/prompts.js'
import { createTools } from './tools/index.js'
import { METHODS, READ_METHODS } from './game/index.js'
import { NBT_SOURCES } from './capsules/index.js'
import { Trainer, parseTrainArgs, sumTurnUsage } from './training/trainer.js'

/**
 * steveX agent 插件（DSH / Cordis 适配层，集成方案 §2.3）。
 *
 * 这是本包**唯一**接触 DSH 的文件：
 *   - 组装运行时（mod 连接、注册表、执行器），挂到 `ctx.stevexBt`
 *   - 注册用户命令 `/bt`（集成方案 §7.3），不经过模型回合
 *   - P1：注册大模型工具（src/tools/）与常驻系统提示词（prompts/system/）；
 *     执行器的 expand 请求经 Bridge 用 followup 叫醒任务所属的会话（§4.1）；
 *     绑定了请求的回合只准入该请求的工具，没提交就结束回合 → steer 提醒（§4.4）
 *   - P2：修复类请求（recover / escalate / failed / died）也经 Bridge 交给大模型——只推目录，证据由它用 bt_inspect 自己取；
 *     不属于任何会话的任务（/bt run 的手写树）仍由本地应答器回答
 *   - P3：快树反思批次经 FastBridge 交给专用会话（ctx.agents.create，每批一个）；该会话只准入 fast_* 与接口知识工具
 *   - 训练场：/bt train 经 Trainer 连续跑"给材料 → 发任务 → 判定 → 记录"（训练场设计方案）
 *   - 插件卸载 / 热重载时停掉执行器、断开 mod
 */
export const name = 'stevex-agent'
export const inject = ['commands', 'tools', 'agents', 'systemPrompt']

/** 请求回合里被拒的查询工具 → 树里的等价写法（守卫的拒绝理由里给出，模型照着改，不用猜）。 */
const IN_TREE = {
  json_query: ' Put the same params into the tree: { "compute": "code/core.json.query", "params": { …same as json_query… }, "writes": { "<key>": "result" } }. To learn the record format first, call data_shapes with sources ["json.<source>"].',
  nbt_query: ' Put the same params into the tree: { "compute": "code/core.nbt.query", "params": { …same as nbt_query… }, "writes": { "<key>": "result" } }. To learn the record format first, call data_shapes with sources ["nbt.<source>"].',
  fact_write: ' Facts are written in the task review (reflect request), where they can be checked against what this run actually did; the source locations read in this task are listed there (bt_inspect what: "sources").',
  bt_inspect: ' bt_inspect is only for repair requests (recover / escalate / failed / died). To act on the current state, read it inside the tree: { "cond": "code/…", "read": ["player"] } or { "compute": "code/…", "read": [...] }; to check that earlier steps worked, give them an "expect".',
  mod_query: ' Read state inside the tree: condition code { "cond": "code/…", "read": ["inventory"] } or { "compute": "code/…", "read": [...] } (state arrives as main(params, state)). To learn field names and enum values first, call data_shapes with sources ["state.<source>"].'
}

/**
 * 复盘回合里被拒的查询工具 → 复盘能看到同样内容的地方（2026-11-09）。IN_TREE 的"写进树里"对复盘没用：复盘不交树。
 * 任务已经结束，树读过的数据在黑板和快照里，bt_inspect 能看到值。
 */
const IN_REVIEW = {
  json_query: ' In a review, the data that the tree of this task read is already on the blackboard with its values (e.g. the recipes its code/core.json.query wrote): bt_inspect { what: "blackboard", keys: ["<key>"] }; if it was written inside a use subtree, add id: "<use node id>" — the directory in the review request lists the blackboard keys and the subtree blackboards. To learn the record format only, call data_shapes with sources ["json.<source>"].',
  nbt_query: ' In a review, look at what the tree read: bt_inspect { what: "blackboard", keys: [...] } for its query results, or the snapshots (bt_inspect what: "snapshot").',
  mod_query: ' In a review the task has ended and the live state has moved on; look at the state the task saw: bt_inspect { what: "snapshot", name: "before@<node>" / "after@<node>" } (names are in the review directory) or the blackboard.'
}

/** DSH 的 PTC 传输工具名（呈现模式 ptc 时模型唯一能直接调的工具；离线运行代码工具设计方案） */
const RUN_CODE = 'run_code'

/** 训练器发到控制台会话的通知的消息来源（T13 N2） */
const TRAIN_SOURCE_KIND = 'stevex-train'

/** 系统提示词分段的位置：DSH 内置工具说明（≤ 3100）之后、工具 SDK（5000）之前。 */
const SECTION_ORDER = 3200

const USAGE = [
  '/bt status                 当前任务、在飞请求、快树情节',
  '/bt task <指令>             开始一个新任务：叫醒大模型写大纲（规划在一个新回合里进行）',
  '/bt run <tree.json> [目标]  跑一棵手写树（编写格式或执行格式），路径相对 steveX/',
  '/bt pause | resume         暂停 / 继续任务树（快树照跑）',
  '/bt abort [理由]            放弃当前任务（默认中止流程：松键、关容器；不复盘）',
  '/bt reflect                对最近结束的任务手动发复盘请求（任务对象只留到下一个任务开始）',
  '/bt curate [all]           整理胶囊库：发一个整理请求（下架 / 改说明）。缺省只整理上次整理完成之后用过、新存的条目和与它们相关的条目，没有就不发；all = 全库在用的条目。有任务或请求没结束时不发、不排队',
  '/bt fact <陈述>             让大模型查 MC 源码确认一条事实，确认了就带引用写进事实库',
  '/bt facts [词] | check      列出事实库（按词筛）；check 重算所有引用，列出失效的',
  '/bt nodes                  任务树每个节点的状态',
  '/bt fast status            快树当前版本、arm 统计、待反思事件与批次',
  '/bt fast log [n]           快树版本链（补丁理由、来源批次）与最近批次的结局',
  '/bt fast rollback <版本>    回滚：把那一版另存为新的一版',
  '/bt fast reflect           马上把待反思事件打成一批（不等凑够）',
  '/bt fast load <file> [理由] 手动放一版快树（走同样的校验，写进版本链）',
  '/bt capsules              胶囊库条目（内置查询 + 已保存的条件 / Compute / 子树 + 本任务的草稿）',
  '/bt train <场地> [item=<物品>] [runs=<次数>] [seed=<种子>] [n=<份数>] [m=<次数>]  合成训练场（craft2x2 / craft3x3）：每轮重置、发 n 份材料、要求合成 m 次的产物、判定，记录写 runtime/training/<场地>.jsonl（需要单人世界）。n、m 写 k 或 a-b（1–64），不写时 n 在 1–64 随机；n=1 m=1 是单次模式',
  '/bt train chest [item=<物品>] [runs=…] [seed=…] [kind=take|put|mix] [rel=lt|eq|gt|mix] [chest=small|large|hopper|dispenser|mix|all] [stack=64|16|1|mix] [fill=random|full|mix] [types=k|a-b] [targets=k|a-b]  箱子训练场：从容器取 / 往容器放指定数量的物品（chest=mix 只抽大小箱子，all 连漏斗、发射器一起抽）；rel 是要求数量与实有数量的关系，fill=full 让每格都满一组，types 是物品种类数（含全部目标，1–9），targets 是每轮要搬几种目标物品（1–4，默认 1）',
  '/bt train stonecutter [runs=…] [seed=…] [materials=k|a-b] [slots=k|a-b] [fill=random|full|mix] [styles=k|a-b] [bypass=exclude|keep] [material=<材料>]  切石机训练场：把 1–3 种材料各切成指定数量的几种样式，不多不少；materials 是材料种数（1–3），slots 是每种材料占的格数（1–9），styles 是每种材料切几种样式（1–3），bypass=keep 时也拿物品栏 2×2 就能直接做出的产物出题，material 固定第一种材料',
  '/bt train furnace [runs=…] [seed=…] [station=furnace|blast_furnace|smoker|random] [raw=k|a-b] [fuel=k|a-b] [rawSlots=k|a-b] [fuelSlots=k|a-b] [n=k|a-b] [m=k|a-b] [input=<原料>] [fuelItem=<燃料>]  熔炉训练场：把 n 个原料放进原料格、m 个燃料放进燃料格，然后关掉炉子界面（炉子按原版速度工作，不要求等它烧完）；station 选炉子（缺省每轮随机），raw / fuel 是原料、燃料的总数（缺省 64–128），rawSlots / fuelSlots 是各占几格（缺省 2），input / fuelItem 固定原料、燃料',
  '/bt train enchanting [runs=…] [seed=…] [item=<物品>] [bookshelves=0-15] [xpLevel=…]  附魔台训练场：读附魔台三档的提示，把物品附魔成带有指定附魔和等级的物品，然后关掉界面；物品从 77 种可附魔物品里按类别抽，bookshelves 是附魔台周围的书架数（缺省 15），xpLevel 是每轮的经验等级（缺省 30），item 固定物品',
  '/bt train beacon [runs=…] [seed=…] [effect=<效果>] [amplifier=1|2|mix] [primary=<效果>] [level=k|a-b] [payment=<物品>] [count=k|a-b]  信标训练场：底座已搭好，用付款物品让信标提供指定的效果，然后关掉界面；effect 固定目标效果（6 个信标效果之一，再生题另要求一个主效果），amplifier 是目标级数（mix = 前 5 个效果 I、II 级各一半），primary 固定再生题的主效果，level 限定底座等级（1–4，不低于所需等级），payment 固定付款物品（铁锭、金锭、钻石、绿宝石、下界合金锭之一），count 是付款物品的数量（缺省 32–64）',
  '/bt train anvil [runs=…] [seed=…] [task=merge|rename|both] [second=same|book] [item=<物品>] [enchants=k|a-b] [curses=0|1] [xpLevel=…]  铁砧训练场：用铁砧合并附魔、改名或两样都做，把做好的物品放在物品栏里；task 固定任务（三种等概率），second 固定第二件物品是同种物品还是附魔书，item 固定物品（能附上耐久的物品之一），enchants 是第二件带几个附魔（缺省 1–3），curses=1 时第二件的附魔里可能有诅咒，xpLevel 是每轮的经验等级（缺省 216，不低于 39）',
  '/bt train smithing [runs=…] [seed=…] [tasks=k|a-b] [kind=upgrade|trim] [base=<底材>] [pattern=<纹饰样式>] [material=<纹饰材料>]  锻造台训练场：物品栏里有做出 1–4 件物品的材料（每件一份），用锻造台把钻石装备升级成下界合金、给盔甲加指定的纹饰，做好的放在物品栏里；tasks 是一轮几道题（缺省 1-4），kind 只出一类题（缺省每道题两类等概率），base 固定底材，pattern / material 固定纹饰样式和纹饰材料（写注册名，如 minecraft:sentry、minecraft:gold）',
  '/bt train loom [runs=…] [seed=…] [banners=k|a-b] [slots=k|a-b] [fill=random|full|mix] [styles=k|a-b] [spare=k|a-b] [itemPatterns=off|on] [banner=<素旗>]  织布机训练场：物品栏里有 1–3 种底色的素旗和做图案用的染料，用织布机把它们做成指定图案、指定颜色的旗帜，每种恰好指定的面数；banners 是底色种数（缺省 1-3），slots / fill 决定每种底色的规模（每种 1–3 格、每格 1–16 面或满叠），styles 是每种底色的样式数（缺省 1-3），spare 是素旗和染料比目标多发几个（缺省 0-3），itemPatterns=on 时约 1/3 的样式要用图案物（会发对应的图案物），banner 固定第一种底色',
  '/bt train cartography [runs=…] [seed=…] [task=zoom|lock|clone|mix|chain] [scale=k|a-b] [maps=k|a-b] [copies=k|a-b] [ops=k|a-b] [spare=k|a-b]  制图台训练场：物品栏里有开局地图（一叠同编号的）和这道题用的辅料，用制图台把它们做成指定的一组地图（缩放等级、是否锁定、张数都对）；task 选单项操作：zoom 放大（开局 maps 张、其中几张放大到更高级）、lock 锁定（开局 maps 张、其中几张锁定）、clone 复制（做到总共 copies 张），mix（缺省）三种等概率，chain 是随机走 ops 步（1–4）的连续操作；scale 是开局缩放等级（缺省 0-3），maps 缺省 1-3，copies 缺省 2-5，spare 是用到的辅料比最省用量多发几个（缺省 0-3）',
  '/bt train brewing [runs=…] [seed=…] [fuel=k|a-b] [raw=k|a-b] [bottles=k|a-b] [m=k|a-b] [n=k|a-b] [input=<材料>]  酿造台训练场：物品栏里有 1 格烈焰粉、1 格酿造材料和 1–3 瓶同一种药水，把 m 个烈焰粉放进燃料格、n 个材料放进材料格、几瓶药水放进药水格，然后关掉界面（不要求酿完）；fuel / raw 是发的烈焰粉、材料个数（缺省 32-64，材料不超过堆叠上限），bottles 是药水瓶数（缺省 1-3），m / n 缺省 1-32，input 固定材料',
  '/bt train crafter [runs=…] [seed=…] [item=<产物>] [n=k|a-b] [extra=k|a-b]  合成器训练场：物品栏里有某条配方 n 份的材料（每种另外多发 extra 个），把材料放进合成器，让它预览出目标、材料正好够合成 n 次，没放材料的格子全部禁用，然后关掉界面（合成器不通电，不会真的合成）；配方是全部配方、按形状分组抽，n 缺省 1-16（不超过材料的堆叠上限），extra 缺省 0-16，item 固定产物',
  '/bt train villager [runs=…] [seed=…] [profession=<职业>] [level=k|a-b] [tasks=k|a-b] [n=k|a-b] [extra=k|a-b] [item=<产物>]  村民交易训练场：正前方一只随机职业、随机等级的村民（不会动、打不坏），物品栏里有交易用的付款物，在指定的几笔交易上各交易指定次数、不做别的交易，然后关掉交易界面；交易项按原版算法从 1 级逐级生成（不出藏宝图），level 是村民等级（缺省 1-5），tasks 是几笔交易（缺省 1-4），n 是每笔的次数（缺省 1-64，再截到付款物 4 格、产物 9 格、交易次数上限），extra 是每种付款物多发几个（缺省 0-16，上限另放宽到单价的 2 倍），profession 固定职业，item 要求其中一笔的产物是它；多换、换错一发现就结束本轮',
  '/bt train grindstone [runs=…] [seed=…] [tasks=k|a-b] [kind=item|book|mix] [item=<物品>] [enchants=k|a-b] [curses=k|a-b]  砂轮训练场：正前方一个砂轮，物品栏里有 1–4 件带附魔的物品，用砂轮给它们祛魔、产物放回物品栏（不要求关界面）；tasks 是件数（缺省 1-3），kind 是物品种类（mix = 每件 1/4 的概率是附魔书），item 固定第一件，enchants 是每件的非诅咒附魔个数（缺省 1-3），curses 是每件的诅咒个数（0–2，缺省 0-1）；有耐久的物品同一轮里互不同种',
  '/bt train book [runs=…] [seed=…] [books=k|a-b] [pages=k|a-b] [edits=k|a-b]  书与笔训练场（没有工作站）：物品栏里有 1–3 本写了字的书与笔（放在随机格子，当前选中的快捷栏格也随机），把指定的页改成指定的文字或清空，没提到的页保持原样；books 是本数（缺省 1-3），pages 是每本开局几页（缺省 1-6），edits 是每本改几页（缺省 1-3，页号最大到开局页数 + 2）',
  '/bt train sign [runs=…] [seed=…] [kind=text|color|wax] [edits=k|a-b]  告示牌训练场：正前方一块立着的告示牌，三种题型各考一件事——text 逐行改写或清空正面文字（不发物品），color 用染料把正面文字改成指定颜色（发 32–64 个目标颜色的染料），wax 用蜜脾给告示牌涂蜡（发 32–64 个蜜脾）；开局每行一半概率有字、颜色随机，手上是空的；kind 固定题型（缺省每轮三种随机），edits 是 text 题改几行（缺省 1-3，不能和 kind=color / wax 一起写）',
  '/bt train bow [runs=…] [seed=…] [targets=k|a-b] [dist=a-b] [weapon=bow|crossbow|trident|fishing_rod|any]  弓箭训练场：站在射击平台上，前方 48 格见方的空场地里有 1–4 个标靶，每个指定一个面，用一支箭、一把三叉戟或一次抛竿命中它的中点（弓要拉满）；发一把弓或弩和与标靶数相同的箭，或者与标靶数相同的三叉戟，或者一根钓竿（抛竿次数等于标靶数），开局手上是空的；targets 是标靶数（缺省 1-4），dist 是眼睛到标靶的距离（缺省 8-40，钓竿缺省 3-10、最多 16），weapon 是武器（缺省 bow，any 每轮在弓、弩、三叉戟里随机，不抽钓竿）；任务中看不到落点，每一箭的结果在复盘里给出',
  '/bt train route [runs=…] [seed=…] [ground=flat|synthetic|terrain|any] [memory=prefill|none|any] [size=k|a-b] [points=k|a-b] [turn=k] [edge=k|a-b] [width=w] [offLimit=d] [dist=a-b] [offset=k|a-b]  陆地寻路·路线题：沿给定的折线路线走到终点，离当前段不能超过走廊半宽（偏离过不算做对，超过上限本轮结束）；地形是平地（缺省）、模拟起伏或复制来的真实世界，size 是场地边长（区块，2–4，缺省 4 即 64 × 64 格，和寻路题统一）；起终点按 dist（直线距离，缺省 24-56）抽；平地在场地里随机撒 points 个路线点（缺省 2-6，段数 = 点数 + 1）按顺序连成折线，其中 edge 个在场地最外一圈（缺省 0-2），turn 是可选的转角上限（度，缺省不限）；起伏地形和真实世界的路线由最短路化简而来；width 是走廊半宽（缺省 0.5 格），offLimit 是偏离上限（缺省 2 格），offset 是本轮场地在 x、z 方向各自随机偏移的格数（0–16，缺省 0-16，0 = 固定位置）；冒险模式、什么都不发，要求全程不掉血（掉血另外记录）；memory=prefill 时开局把场地写进记忆（缺省），none 只清不填；用时从开始移动算起，复盘里给轨迹、受伤和参照用时',
  '/bt train goal [runs=…] [seed=…] [ground=synthetic|terrain|any] [memory=prefill|none|any] [size=k|a-b] [dist=a-b] [offset=k|a-b]  陆地寻路·寻路题：只给起点和终点，尽快走到；地形是模拟起伏（缺省）或真实世界；场地（size 缺省 4，64 × 64 格）、dist（缺省 24-56）、offset 和其余同路线题',
  '/bt train mount [runs=…] [seed=…] [group=horse|donkey|camel|llama|nautilus] [animal=<动物>] [task=equip|unequip] [item=<物品>] [total=k|a-b] [move=k|a-b]  坐骑训练场：正前方一只已驯服、不会动的动物（马、僵尸马、驴、骡、骆驼、骆驼尸壳、羊驼、行商羊驼、鹦鹉螺、僵尸鹦鹉螺），给它装上或卸下鞍 / 马铠 / 地毯 / 鹦鹉螺铠，驴骡羊驼另要往它的箱子里放、取恰好 move 个物品；group 固定组（缺省 5 组等概率），animal 固定动物，task 固定装上 / 卸下，item / total / move 只用于驴、羊驼组',
  '/bt train status | stop    训练进度与累计结果 / 中止当前轮并停止后续轮次',
  '',
  '注意：DSH Web 只在会话开过回合后才显示命令结果。新会话里先说一句话（或 /bt task …），再用 status / nodes / capsules 这类查看命令'
].join('\n')

export function apply(ctx, rawConfig = {}) {
  // `mod` 只供测试注入假 mod；正常运行按 modUrl 连接
  const { mod, ...rest } = rawConfig
  const config = normalizeConfig(rest)
  const logger = config.logger
  const plannerOn = config.planner.enabled
  // 本地应答器只回答不属于会话的任务（bridge 在 runtime 之后才建，用闭包晚绑定）
  let bridge = null
  const runtime = createRuntime(config, {
    mod,
    responderTypes: plannerOn ? ['recover', 'escalate', 'failed', 'died'] : null,
    responderSkip: plannerOn ? (request) => bridge?.ownsTask(request.taskId) ?? false : null
  })
  const { executor } = runtime

  executor.on('task', (summary) => logger?.info?.(`[bt] task ${summary.taskId}: ${summary.state}${summary.result ? ` (${summary.result})` : ''}`))
  executor.on('error', (error) => logger?.warn?.(`[bt] executor error: ${error.message}`))
  executor.start()

  const planner = plannerOn ? setupPlanner(ctx, config, runtime) : null
  bridge = planner?.bridge ?? null
  const fastBridge = planner?.fastBridge ?? null
  const factTurns = planner?.factTurns ?? null
  const trainer = planner?.trainer ?? null

  ctx.provide('stevexBt', {
    executor,
    bridge,
    fastBridge,
    fast: runtime.fast,
    registry: runtime.registry,
    game: runtime.game,
    library: runtime.library,
    sandbox: runtime.sandbox,
    snapshot: () => executor.snapshot(),
    /**
     * 路由 task handler 用（§6.1）：在人发起的这个回合里开始规划。
     * @returns {{ ok: true, requestId, taskId, text } | { ok: false, error }}  text = 要放进本 step 的请求正文
     */
    planInTurn: ({ agent, turn, instruction }) => {
      if (!bridge) return { ok: false, error: 'stevex-agent: planner is disabled' }
      return bridge.startPlanning({ sessionId: agent.id, instruction, turn })
    },
    /**
     * 路由 fact handler 用（P5 §2.2）：在人发起的这个回合里确认一条 MC 事实。
     * @returns {{ ok: true, text } | { ok: false, error }}  text = 要放进本 step 的正文
     */
    factInTurn: ({ agent, turn, statement }) => {
      if (!factTurns) return { ok: false, error: 'stevex-agent: planner is disabled' }
      return factTurns.start({ sessionId: agent.id, statement, turn })
    }
  })

  ctx.effect(() => ctx.commands.register({
    name: 'bt',
    description: 'steveX 行为树执行器：开始任务、跑手写树、查看 / 暂停 / 放弃任务、查看胶囊库',
    // 声明 input 才能带参数：没有 input 的命令，Web 输入框只在单独输入 "/bt" 时执行，带参数就当普通消息发给模型
    input: { hint: 'status | task <指令> | fact <陈述> | facts [词|check] | run <tree.json> | pause | resume | abort [理由] | reflect | curate | nodes | fast status|log|rollback|reflect|load | capsules | train <场地>|status|stop' },
    handler: (invocation) => runCommand(executor, invocation.rawInput, {
      library: runtime.library, bridge, sessionId: invocation.agent?.id ?? null, fast: runtime.fast, facts: runtime.facts, factTurns, trainer
    })
  }))

  ctx.effect(() => () => {
    trainer?.dispose()
    bridge?.dispose()
    fastBridge?.dispose()
    runtime.dispose()
  })
}

/** 大模型侧：Bridge、FastBridge、工具、系统提示词、回合监听。 */
function setupPlanner(ctx, config, runtime) {
  const { executor, library, sandbox, registry, game } = runtime
  const logger = config.logger
  const prompts = loadPrompts(config.promptsDir)

  const toMessage = ({ text, summary, source }) => createUserMessage({
    content: [{ type: 'text', text }],
    source: { ...source, form: 'notice', summary }
  })

  const bridge = new Bridge({
    executor, library, sandbox, prompts, registry,
    reflect: config.reflect,
    candidates: config.candidates,
    // 出处检查（候选与问题核对改进设计方案 §3.2）：evidence 里的事实名要在事实库里
    factExists: (name) => Boolean(runtime.facts?.store?.get(name)),
    stats: runtime.stats,
    history: runtime.history,
    // 任务历史的回合数与 token（H1）：本任务的规划、展开、修补请求绑定过的回合，按 DSH 的会话事件算
    taskUsage: (taskId, sessionId) => taskUsage(taskId, sessionId),
    curate: config.curate,
    runtimeDir: config.runtimeDir,
    maxInvalidAttempts: config.maxInvalidAttempts,
    releaseTask: runtime.releaseTask,
    // 回合绑定了请求 → 本回合只放行该请求的工具（§5.1.2，由守卫执行）；回合结束 / 出错时 releaseTurn 解除
    onBind: (sessionId, turn, names) => bindTurnTools(sessionId, turn, names),
    log: (line) => logger?.info?.(line),
    deliver(sessionId, message) {
      const agent = ctx.agents.get(sessionId)
      if (!agent) return false
      // 执行器的 tick 不属于任何 agent 的驱动链：不要把触发它的那个 agent 带进新回合
      ctx.agents.withoutInitiator(() => agent.followup(toMessage(message)))
      return true
    },
    notify(sessionId, message) {
      ctx.agents.get(sessionId)?.inject(toMessage(message))
    },
    // 自动复盘另开会话（2026-11-07）：模型跟随任务会话当前的模型
    openReviewSession: (taskSessionId) => createSession({ selection: sessionModel(taskSessionId) ?? defaultModel() }),
    // 复盘另开会话的通知：任务会话的规划回合可能还没结束，等它空闲再插（2026-11-09）
    notifyIdle(sessionId, message) {
      const agent = ctx.agents.get(sessionId)
      if (!agent) return
      Promise.resolve(agent.whenIdle?.())
        .then(() => ctx.agents.get(sessionId)?.inject(toMessage(message)))
        .catch((e) => logger?.warn?.(`[bt] notice delivery failed: ${e?.message ?? e}`))
    },
    // 自动整理可能在复盘回合中途（bt_reflect_done 里）触发：回合还在 running 时 followup 叫不醒驱动器，等 idle 再发
    deliverIdle(sessionId, message) {
      const agent = ctx.agents.get(sessionId)
      if (!agent) return false
      Promise.resolve(agent.whenIdle?.())
        .then(() => ctx.agents.withoutInitiator(() => agent.followup(toMessage(message))))
        .catch((e) => logger?.warn?.(`[bt] curate delivery failed: ${e?.message ?? e}`))
      return true
    }
  })

  // ── 快树反思（P3 §5）：每批开一个新会话；批次结束后会话留着，日志里能看到大模型怎么想的 ──
  const creatingFast = new Set()
  // 快树反思会话用和 web 端新建会话相同的默认模型。不放进 inject：这一版 Cordis 的对象写法是"服务名 → 配置"，
  // 没有"可选依赖"；没声明就直接读 ctx.agentDefaultModel 会抛错，所以经 reflect 不严格地取，取不到就用 DSH 的缺省
  const defaultModel = () => {
    try {
      return ctx.reflect?.get?.('agentDefaultModel')?.currentSelection?.() ?? null
    } catch {
      return null
    }
  }
  /**
   * 会话当前的模型：最近一次在 web 端切换的模型（会话事件 model/selection），没切过就是建会话时的模型。
   * @returns {{ provider?, model, reasoningEffort? } | null}
   */
  const sessionModel = (sessionId) => {
    const agent = ctx.agents.get(sessionId)
    if (!agent) return null
    const events = agent.session?.snapshotEvents?.() ?? []
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'model/selection' && events[i].data?.model) return events[i].data
    }
    return agent.options?.model ? agent.options : null
  }
  /**
   * DSH 的预设注册表（2026-11-30）：会话控制器建会话时用 setup 回调把预设的插件挂到这个 agent 上
   * （agentPresets.mount），meta.agentPreset 只是标签。不挂，会话就既没有 steveX 人设、也没有 PTC 呈现——
   * 此前插件开的会话（训练每一轮、复盘、快树反思）一直是这样。不在 inject 里（同 agentDefaultModel），经 reflect 不严格地取
   */
  const presetRegistry = () => {
    try {
      return ctx.reflect?.get?.('agentPresets') ?? null
    } catch {
      return null
    }
  }
  /** 新建一个根会话（快树反思批次、训练的每一轮），返回会话 id。selection 缺省 = DSH 默认模型。 */
  async function createSession({ selection = defaultModel(), fast = false } = {}) {
    const sessionId = `session-${randomUUID()}`
    // 离线运行代码工具设计方案 §3.4：训练的任务会话、复盘会话可以换成 PTC 预设（codePreset）；快树会话不变
    const wanted = fast ? config.fast.sessionPreset : (config.planner.codePreset ?? config.fast.sessionPreset)
    let agentPreset = wanted
    let setup = null
    const presets = presetRegistry()
    if (presets?.resolve && presets?.mount) {
      try {
        agentPreset = (await presets.resolve(wanted)).id
        setup = async (agentCtx) => { await presets.mount(agentCtx, agentPreset) }
      } catch (e) {
        // 预设不存在 / 坏了：照旧只写标签（会话用 DSH 缺省组合），并告警——否则训练会静默地跑在别的组合上
        logger?.warn?.(`[bt] agent preset "${wanted}" cannot be mounted (${e?.message ?? e}); the session starts without it`)
      }
    }
    // agent/created 在 create 返回之前就发出：快树会话先登记，监听器据此给它快树会话的可见名单
    if (fast) creatingFast.add(sessionId)
    try {
      const { provider, model, reasoningEffort } = selection ?? {}
      const handle = await ctx.agents.create({
        sessionId,
        ...(model ? { agentOptions: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } } : {}),
        meta: { cwd: steveXRoot, agentPreset },
        ...(setup ? { setup } : {})
      })
      return handle.agent.id
    } finally {
      creatingFast.delete(sessionId)
    }
  }
  const followup = (sessionId, message) => {
    const agent = ctx.agents.get(sessionId)
    if (!agent) return false
    ctx.agents.withoutInitiator(() => agent.followup(toMessage(message)))
    return true
  }
  const fastBridge = new FastBridge({
    reflector: runtime.fast.reflector,
    versions: runtime.fast.versions,
    monitor: runtime.fast.monitor,
    executor, prompts,
    maxInvalidAttempts: config.maxInvalidAttempts,
    log: (line) => logger?.info?.(line),
    deliver: followup,
    openSession: () => createSession({ fast: true })
  })

  // ── 事实确认回合与"查了源码就要补事实库"（P5 §2 / §7）──
  const factTurns = new FactTurns({
    prompts,
    tools: KNOWLEDGE_TOOLS,
    // 事实库写入挪到复盘设计方案：任务回合查的源码记到任务名下，复盘时写事实（复盘关掉时照旧，E5c）
    reviewTasks: bridge.factsAtReview,
    onTaskSource: (taskId, requestId, detail) => bridge.noteSource(taskId, requestId, detail),
    taskSources: (taskId) => bridge.sourcesOf(taskId).length,
    onWrite: (source) => { if (source?.kind === 'reflect') bridge.noteFactWrite(source.requestId) },
    deliver: followup,
    onBind: (sessionId, turn, names) => bindTurnTools(sessionId, turn, names),
    remind: config.facts.remind,
    log: (line) => logger?.info?.(line),
    describe(sessionId, turn) {
      if (fastBridge.toolsFor(sessionId)) return { kind: 'fast-reflect' }
      const req = bridge.requests.get(bridge.turns.get(`${sessionId}#${turn}`))
      return req ? { kind: req.type, taskId: req.taskId, requestId: req.requestId } : { kind: 'chat' }
    }
  })

  /**
   * 任务的回合与 token：规划 / 展开 / 修补回合一份，复盘回合另一份（reflectTokens）。
   * 回合按它所在的会话分别算再相加：自动复盘另开会话（2026-11-07），复盘回合不在任务会话里。
   */
  function taskUsage(taskId, sessionId) {
    if (!sessionId) return {}
    const bySession = new Map()
    for (const req of bridge.requests.values()) {
      if (req.taskId !== taskId || req.type === 'curate') continue
      for (const bound of req.boundTurns ?? []) {
        if (!bySession.has(bound.sessionId)) bySession.set(bound.sessionId, { work: new Set(), reflect: new Set() })
        bySession.get(bound.sessionId)[req.type === 'reflect' ? 'reflect' : 'work'].add(bound.turn)
      }
    }
    const sum = (kind) => {
      let total = { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
      for (const [sid, sets] of bySession) {
        if (!sets[kind].size) continue
        const events = ctx.agents.get(sid)?.session?.snapshotEvents?.() ?? null
        const part = sumTurnUsage(events, [...sets[kind]].sort((a, b) => a - b), deriveTurnTokenUsage)
        if (!part) return null
        for (const key of Object.keys(total)) {
          if (part[key] === undefined) delete total[key]
          else total[key] += part[key]
        }
      }
      return total
    }
    const turns = [...bySession.values()].reduce((n, sets) => n + sets.work.size, 0)
    const out = { turns, tokens: turns ? sum('work') : sumTurnUsage(ctx.agents.get(sessionId)?.session?.snapshotEvents?.() ?? null, [], deriveTurnTokenUsage) }
    if ([...bySession.values()].some((sets) => sets.reflect.size)) out.reflectTokens = sum('reflect')
    return out
  }

  // ── 工具 ──
  const tools = createTools({
    facts: runtime.facts,
    history: runtime.history,
    factTurns,
    game, registry, library, bridge,
    stats: runtime.stats,
    methods: METHODS,
    readMethods: READ_METHODS,
    nbt: runtime.nbt,
    nbtSources: NBT_SOURCES,
    json: runtime.json,
    jsonSources: Object.keys(config.jsonSources),
    taskId: () => bridge.currentTaskId(),
    fastBridge,
    maxOutputChars: config.planner.maxOutputChars,
    inspectMaxBytes: config.planner.inspectMaxBytes
  })
  const toolNames = tools.map((tool) => tool.name)
  for (const tool of tools) ctx.effect(() => ctx.tools.register(defineTool(tool)))

  // ── 常驻系统提示词（§6.3）：只放很少变化的东西，不写 {{变量}} ──
  // 命令 / 胶囊清单已删除（2026-10-28）：模型规划时本来就用 command_docs / capsule_search 查，清单是重复的，
  // 且每存一条胶囊都会改写系统提示词
  const sections = [
    ['stevex:identity', prompts.system.identity],
    ['stevex:authoring', prompts.system.authoring]
  ]
  sections.forEach(([sectionName, text], i) => {
    ctx.effect(() => ctx.systemPrompt.section({ name: sectionName, order: SECTION_ORDER + i * 10, text, interpolate: false }))
  })

  // ── 工具准入（§5.1.2 / §5.4）──
  // 两层，分工不同：
  // - restrict（会话级，只在 exclusiveTools 时）：模型看得见什么。整个会话不变——工具清单一变，KV 缓存前缀就断（§6.3）
  // - guard：模型调得动什么。不在名单里的调用一律拒绝；绑定了请求的回合按该请求的名单（I13）
  // 回合级只用 guard、不再 restrict：DSH 在 agent/pre-step 之前就组装好了本步的工具清单，pre-step 里 restrict
  // 要到下一步才生效（首测日志：每个请求回合第 1 步仍是全集），还让清单每个请求回合变两次。
  // restrict 也挡不住 agent 自己那一层注册的工具（预设 delegation 组里延迟注册的 subagent），所以执法靠 guard。
  // restrict 的名字必须是已注册的全局工具；没装的内置工具（如 todo_write）跳过
  const allowList = (names) => [...new Set([...names, ...config.planner.extraTools])].filter((n) => ctx.tools.get(n))
  const agentRestrictions = new Map() // sessionId → disposer
  const turnTools = new Map() // sessionId → { turn, allowed: Set }：绑定了请求的那个回合放行的工具
  // 普通会话的名单里没有 fast_*：它们只在快树会话里能用
  const sessionAllowed = new Set([...toolNames.filter((n) => !FAST_ONLY_TOOLS.includes(n)), ...config.planner.extraTools])
  // 同一回合绑定两次（路由同时选中 fact 与 task handler）→ 取并集（P5 §2.2）
  function bindTurnTools(sessionId, turn, names) {
    const same = turnTools.get(sessionId)?.turn === turn ? turnTools.get(sessionId).allowed : []
    turnTools.set(sessionId, { turn, allowed: new Set([...same, ...names, ...config.planner.extraTools]) })
  }
  const releaseTurn = (sessionId, turn) => {
    if (turnTools.get(sessionId)?.turn === turn) turnTools.delete(sessionId)
  }
  ctx.effect(() => ctx.tools.guard((exec) => {
    const sessionId = exec.agent?.id
    if (!sessionId) return undefined
    const fastTools = fastBridge.toolsFor(sessionId)
    if (fastTools) {
      if (fastTools.includes(exec.name) || config.planner.extraTools.includes(exec.name)) return undefined
      return `steveX: ${exec.name} is not available in a fast-tree reflection session (allowed: ${fastTools.join(', ')})`
    }
    if (FAST_ONLY_TOOLS.includes(exec.name)) return `steveX: ${exec.name} is only for fast-tree reflection sessions`
    const turn = turnTools.get(sessionId)
    // 离线运行代码工具设计方案 §3.4：run_code 是 DSH 的 PTC 传输工具（只在 PTC 预设的会话里有），放行；
    // 程序里调的工具是子调用，带着同一个 agent 照样经过这里、按回合名单检查。绑定了请求的回合记一次（训练记录 codeRuns）
    if (exec.name === RUN_CODE) {
      const requestId = turn ? bridge.turns.get(`${sessionId}#${turn.turn}`) : null
      if (requestId) bridge.noteCodeRun(requestId)
      return undefined
    }
    if (REFLECT_ONLY_TOOLS.includes(exec.name) && !turn?.allowed.has(exec.name)) return `steveX: ${exec.name} is only for answering a task review (reflect) request`
    if (CURATE_ONLY_TOOLS.includes(exec.name) && !turn?.allowed.has(exec.name)) return `steveX: ${exec.name} is only for answering a capsule library curation request (/bt curate)`
    if (REVIEW_OR_CURATE_TOOLS.includes(exec.name) && !turn?.allowed.has(exec.name)) return `steveX: ${exec.name} is only for answering a task review (reflect) or capsule library curation (/bt curate) request`
    const allowed = turn?.allowed ?? (config.planner.exclusiveTools ? sessionAllowed : null)
    if (!allowed || allowed.has(exec.name)) return undefined
    if (turn && factTurns.isCheck(sessionId, turn.turn) && !bridge.turns.has(`${sessionId}#${turn.turn}`)) {
      return `steveX: ${exec.name} is not available while confirming an MC fact (allowed now: ${[...turn.allowed].join(', ')})`
    }
    const reqType = turn && bridge.requests.get(bridge.turns.get(`${sessionId}#${turn.turn}`))?.type
    // 整理回合不产出树，"树要自己读数据"那句不适用
    if (reqType === 'curate') return `steveX: ${exec.name} is not available in a capsule library curation turn (allowed now: ${[...turn.allowed].join(', ')})`
    const hint = reqType === 'reflect' ? (IN_REVIEW[exec.name] ?? IN_TREE[exec.name] ?? '') : (IN_TREE[exec.name] ?? '')
    // 事实库写入挪到复盘设计方案 E2：产出树的回合不写事实，"树要自己读数据"那句不适用
    if (exec.name === 'fact_write' && turn) return `steveX: fact_write is not available while answering an executor request (allowed now: ${[...turn.allowed].join(', ')}).${hint}`
    return turn
      ? `steveX: ${exec.name} is not available while answering an executor request (allowed now: ${[...turn.allowed].join(', ')}); the tree must read the data itself (I13).${hint}`
      : `steveX: ${exec.name} is not available in a steveX session`
  }))

  if (config.planner.exclusiveTools) {
    ctx.on('agent/created', ({ agent }) => {
      safely(agentRestrictions.get(agent.id))
      const allow = creatingFast.has(agent.id) ? allowList(FAST_TOOLS) : allowList(toolNames.filter((n) => !FAST_ONLY_TOOLS.includes(n)))
      agentRestrictions.set(agent.id, allow.length ? agent.ctx.tools.restrict({ allow }) : null)
    })
  }
  // 坏工具参数定位设计方案 Q1：参数原文一段段经 agent/assistant-stream 发来，按会话记下最近一次请求的
  const toolInputs = new ToolInputTrace({ dir: config.runtimeDir ? path.join(config.runtimeDir, 'malformed') : null })
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    try {
      toolInputs.onFrame(agent?.id, frame)
    } catch (e) {
      logger?.warn?.(`[bt] tool input trace: ${e?.message ?? e}`)
    }
  })
  ctx.on('agent/disposed', ({ agent }) => {
    agentRestrictions.delete(agent.id)
    turnTools.delete(agent.id)
    toolInputs.take(agent.id)
    factTurns.onSessionClosed(agent.id)
    fastBridge.onSessionClosed(agent.id)
    bridge.onSessionClosed(agent.id)
  })

  // ── 回合：认出执行器的请求（绑定即按请求放行工具）；没提交就提醒（§4.4）；出错就重试 ──
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    bridge.onPreStep({ sessionId: payload.agent.id, turn: payload.turn, step: payload.step, messages: decision.messages })
    factTurns.onPreStep({ sessionId: payload.agent.id, turn: payload.turn, step: payload.step, messages: decision.messages })
    return decision
  })

  // 先问请求（快树批次 / 任务请求）：还没交 → 只提醒请求；请求没事了再看"查了源码没写事实"（P5-D10）
  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    const fast = fastBridge.onTurnStopping({ sessionId: agent.id, turn })
    const result = fast === undefined ? bridge.onTurnStopping({ sessionId: agent.id, turn }) : null
    // 已经有请求在排队等这个会话（如修复请求）：事实库提醒推迟到下一回合，先让请求开回合（2026-11-21）
    const steer = fast?.steer ?? result?.steer ?? factTurns.onTurnStopping({ sessionId: agent.id, turn, defer: fast === undefined && bridge.hasQueuedRequest(agent.id) })
    if (steer) {
      agent.steer(toMessage(steer))
      return
    }
    factTurns.endTurn(agent.id, turn)
    if (fast === undefined) releaseTurn(agent.id, turn)
  })

  // 出错结束的回合不经过 turn-stopping（首测：模型返回坏的工具参数 JSON → MALFORMED_RESPONSE），
  // 不接住的话请求会一直等、挡住后面的任务。重试用 followup 开新回合，新回合按消息来源重新绑定。
  // agent/error 发出时出错的回合还在 running：此时 followup 只进收件箱、叫不醒驱动器（loop 的 wakeDriver
  // 在非 idle 阶段直接丢掉这次唤醒），回合结束后也没人再开新回合——task-20261027122523-1 就停在这里。
  // 所以等 agent 回到 idle 再 followup；不能在监听器里 await（回合要等监听器返回才能结束）。
  const retryWhenIdle = (agent, message) => {
    Promise.resolve(agent.whenIdle?.())
      .then(() => ctx.agents.withoutInitiator(() => agent.followup(toMessage(message))))
      .catch((e) => logger?.warn?.(`[bt] retry after turn error failed: ${e?.message ?? e}`))
  }
  ctx.on('agent/error', ({ agent, turn, error }) => {
    factTurns.endTurn(agent.id, turn)
    // Q2–Q4：坏工具参数时诊断出错位置、存原文；其他出错只把记录丢掉
    const attempt = toolInputs.take(agent.id)
    const toolInput = isMalformedError(error) ? toolInputs.report({ sessionId: agent.id, turn, error, attempt }) : null
    const fast = fastBridge.onTurnError({ sessionId: agent.id, turn, error, toolInput })
    if (fast !== undefined) {
      if (fast?.retry) retryWhenIdle(agent, fast.retry)
      return
    }
    releaseTurn(agent.id, turn)
    const result = bridge.onTurnError({ sessionId: agent.id, turn, error, toolInput })
    if (result?.retry) retryWhenIdle(agent, result.retry)
  })

  ctx.effect(() => () => {
    for (const dispose of agentRestrictions.values()) safely(dispose)
    agentRestrictions.clear()
    turnTools.clear()
  })

  // ── 训练场（训练场设计方案）：后台连续跑多轮，每轮一个新会话（T13）；token 用 DSH 的会话事件按回合算 ──
  const trainer = new Trainer({
    bridge, executor, game, prompts,
    history: runtime.history,
    config: config.training,
    runtimeDir: config.runtimeDir,
    async whenIdle(sessionId) {
      const agent = ctx.agents.get(sessionId)
      if (!agent) return false
      await agent.whenIdle()
      return true
    },
    // 本轮会话跟随控制台会话当前的模型，取不到就用默认模型（T13 N4）
    openSession: (consoleSessionId) => createSession({ selection: sessionModel(consoleSessionId) ?? defaultModel() }),
    notify: (sessionId, text) => ctx.agents.get(sessionId)?.inject(toMessage({ text, summary: text, source: { kind: TRAIN_SOURCE_KIND } })),
    sessionExists: (sessionId) => Boolean(ctx.agents.get(sessionId)),
    // 停止训练时打断复盘 / 整理回合：请求已经先被放弃，回合出错后不会重发
    cancelTurn: (sessionId, reason) => ctx.agents.get(sessionId)?.cancel({ kind: 'hook', reason }),
    sessionEvents: (sessionId) => ctx.agents.get(sessionId)?.session?.snapshotEvents?.() ?? null,
    deriveUsage: deriveTurnTokenUsage,
    log: (line) => logger?.info?.(line)
  })

  return { bridge, fastBridge, factTurns, trainer }
}

function safely(dispose) {
  try {
    dispose?.()
  } catch {
    // 所属 agent 已经销毁时它的限制已随之解除
  }
}

export function runCommand(executor, rawInput, { library = null, bridge = null, sessionId = null, fast = null, facts = null, factTurns = null, trainer = null } = {}) {
  const [sub = 'status', ...rest] = rawInput.trim().split(/\s+/).filter(Boolean)
  try {
    switch (sub) {
      case 'status':
        return { kind: 'success', text: formatStatus(executor.snapshot(), bridge) }
      case 'task': {
        if (!bridge) return { kind: 'error', text: '大模型侧没有启用（planner.enabled = false）' }
        if (!sessionId) return { kind: 'error', text: '/bt task 只能在会话里用' }
        if (trainer?.running()) return { kind: 'error', text: '训练进行中，任务由训练器发；要手动发任务先 /bt train stop' }
        const instruction = rawInput.trim().replace(/^task\s*/, '')
        if (!instruction) return { kind: 'error', text: `用法：\n${USAGE}` }
        const result = bridge.startPlanning({ sessionId, instruction })
        if (!result.ok) return { kind: 'error', text: result.error }
        return { kind: 'success', text: `规划请求 ${result.requestId}（任务 ${result.taskId}）已发给大模型` }
      }
      case 'run': {
        const [file, ...goalWords] = rest
        if (!file) return { kind: 'error', text: `用法：\n${USAGE}` }
        const full = path.isAbsolute(file) ? file : path.resolve(steveXRoot, file)
        const tree = JSON.parse(fs.readFileSync(full, 'utf8'))
        const taskId = executor.startTask({
          tree: tree.root ?? tree,
          goal: goalWords.join(' ') || tree.goal || path.basename(file),
          blackboard: tree.blackboard ?? {}
        })
        return { kind: 'success', text: `任务 ${taskId} 已开始（${full}）` }
      }
      case 'pause':
        executor.pauseTask()
        return { kind: 'success', text: '任务树已暂停，快树照跑' }
      case 'resume':
        executor.resumeTask()
        return { kind: 'success', text: '任务树已继续' }
      case 'abort': {
        const reason = rest.join(' ') || 'aborted by /bt abort'
        if (bridge?.planning && !bridge.activeTask()) {
          const result = bridge.abort({ sessionId: null, reason })
          return { kind: result.ok ? 'success' : 'error', text: result.ok ? `规划请求 ${result.requestId} 已放弃` : result.error }
        }
        executor.abortTask(reason)
        return { kind: 'success', text: '任务已放弃' }
      }
      case 'reflect': {
        if (!bridge) return { kind: 'error', text: '大模型侧没有启用（planner.enabled = false）' }
        if (!sessionId) return { kind: 'error', text: '/bt reflect 只能在会话里用' }
        const result = bridge.reflectLast({ sessionId })
        return result.ok ? { kind: 'success', text: `复盘请求 ${result.requestId} 已发给大模型` } : { kind: 'error', text: result.error }
      }
      case 'curate': {
        if (!bridge) return { kind: 'error', text: '大模型侧没有启用（planner.enabled = false）' }
        if (!sessionId) return { kind: 'error', text: '/bt curate 只能在会话里用' }
        // 胶囊库整理范围设计方案 R5：/bt curate = 按范围；/bt curate all = 全库
        if (rest.length > 1 || (rest.length === 1 && rest[0] !== 'all')) return { kind: 'error', text: '用法：/bt curate | /bt curate all' }
        const result = bridge.startCurate({ sessionId, trigger: 'manual', mode: rest[0] === 'all' ? 'all' : 'scoped' })
        if (!result.ok) return { kind: 'error', text: result.error }
        if (result.skipped) return { kind: 'success', text: result.text }
        return { kind: 'success', text: `整理请求 ${result.requestId} 已发给大模型（${result.mode === 'all' ? '全库' : '按范围'}）` }
      }
      case 'fact': {
        if (!factTurns) return { kind: 'error', text: '大模型侧没有启用（planner.enabled = false）' }
        if (!sessionId) return { kind: 'error', text: '/bt fact 只能在会话里用' }
        const statement = rawInput.trim().replace(/^fact\s*/, '')
        if (!statement) return { kind: 'error', text: `用法：\n${USAGE}` }
        const result = factTurns.start({ sessionId, statement })
        return result.ok ? { kind: 'success', text: '事实确认已发给大模型' } : { kind: 'error', text: result.error }
      }
      case 'facts':
        return runFactsCommand(rest, facts)
      case 'fast':
        return runFastCommand(executor, rest, fast)
      case 'capsules': {
        if (!library) return { kind: 'error', text: '没有配置胶囊库' }
        const rows = library.list()
        if (rows.length === 0) return { kind: 'success', text: '胶囊库是空的' }
        return { kind: 'success', text: rows.map((r) => `${r.ref.padEnd(40)} ${r.kind.padEnd(9)} ${r.locked ? 'locked ' : ''}${r.draft ? 'draft ' : ''}${r.description}`).join('\n') }
      }
      case 'train':
        return runTrainCommand(rest, trainer, sessionId)
      case 'nodes': {
        const snap = executor.snapshot()
        if (!snap.task) return { kind: 'success', text: '没有任务' }
        return { kind: 'success', text: snap.task.nodes.map(formatNode).join('\n') }
      }
      default:
        return { kind: 'error', text: `未知子命令 "${sub}"。\n${USAGE}` }
    }
  } catch (error) {
    return { kind: 'error', text: error.message }
  }
}

/** /bt train <场地> [选项] | status | stop（训练场设计方案 T1）。 */
function runTrainCommand(args, trainer, sessionId) {
  if (!trainer) return { kind: 'error', text: '大模型侧没有启用（planner.enabled = false）' }
  const [first] = args
  if (!first) return { kind: 'error', text: `用法：
${USAGE}` }
  if (first === 'status') return { kind: 'success', text: trainer.status() }
  if (first === 'stop') {
    const result = trainer.stop()
    return result.ok ? { kind: 'success', text: result.text } : { kind: 'error', text: result.error }
  }
  const parsed = parseTrainArgs(args)
  if (!parsed.ok) return { kind: 'error', text: parsed.error }
  const { ok, ...options } = parsed
  const result = trainer.start({ sessionId, ...options })
  return result.ok ? { kind: 'success', text: result.text } : { kind: 'error', text: result.error }
}

/** /bt facts [词] | check（P5 §10）。 */
function runFactsCommand(args, facts) {
  if (!facts) return { kind: 'error', text: '没有配置事实库' }
  if (args[0] === 'check') {
    const total = facts.store.list().length
    const bad = facts.store.check()
    if (bad.length === 0) return { kind: 'success', text: `${total} 条事实，引用全部有效` }
    return { kind: 'success', text: [`${total} 条事实，${bad.length} 处引用失效：`, ...bad.map((b) => `  ${b.name}  ${b.file}:${b.lines[0]}-${b.lines[1]}  ${b.status}`)].join('\n') }
  }
  const { total, facts: rows } = facts.store.search({ query: args.join(' '), limit: 50 })
  if (total === 0) return { kind: 'success', text: args.length ? '没有匹配的事实' : '事实库是空的' }
  const lines = rows.map((f) => `${f.name}（rev ${f.rev}）：${f.statement}\n    ${f.refs.map((r) => `${r.file}:${r.lines[0]}-${r.lines[1]}${r.stale ? `（${r.stale}）` : ''}`).join(', ')}`)
  if (total > rows.length) lines.push(`…共 ${total} 条`)
  return { kind: 'success', text: lines.join('\n') }
}

/** /bt fast …（P3 §9）。 */
function runFastCommand(executor, args, fast) {
  if (!fast) return { kind: 'error', text: '快树版本链没有启用' }
  const { versions, monitor, reflector } = fast
  let [sub = 'status', ...rest] = args
  // 旧写法 /bt fast <file.json> = load
  if (sub.endsWith('.json')) [sub, rest] = ['load', [sub, ...rest]]
  switch (sub) {
    case 'status': {
      const snap = executor.snapshot().fast
      const state = reflector.status()
      const lines = [`快树 v${snap?.version ?? 0}${snap?.next ? `（v${snap.next} 等情节结束后换上）` : ''}，版本链最新 v${versions.latest()}`]
      const stats = monitor.armStats(snap?.version ?? 0)
      if (stats.length === 0) lines.push('  （没有 arm）')
      for (const row of stats) lines.push(`  ${row.arm}：命中 ${row.hits}，掉血事件 ${row.harmed}，失败 ${row.failed}${row.lastHitAt ? `，最近 ${row.lastHitAt}` : ''}`)
      lines.push(`待反思事件：${state.pending.length ? state.pending.join(', ') : '无'}`)
      lines.push(`批次：在飞 ${state.running.join(', ') || '无'}；排队 ${state.queued.join(', ') || '无'}${reflector.enabled() ? '' : '（没有开反思：只记事件）'}`)
      if (snap?.episode) lines.push(`情节："${snap.episode.name}"（${snap.episode.phase}）`)
      return { kind: 'success', text: lines.join('\n') }
    }
    case 'log': {
      const n = Number(rest[0]) || 10
      const lines = versions.list(n).map((m) => `v${m.version}  ${m.by}${m.batchId ? ` ${m.batchId}` : ''}${m.target !== undefined ? ` ← v${m.target}` : ''}  ${m.createdAt ?? ''}\n    ${m.reason ?? ''}`)
      if (lines.length === 0) lines.push('版本链是空的（v0 = 空快树）')
      const recent = reflector.status().recent
      if (recent.length) {
        lines.push('最近的批次：')
        for (const b of recent) lines.push(`  ${b.batchId} ${b.outcome}${b.version ? ` → v${b.version}` : ''}（${b.events.join(', ')}）：${b.reason ?? ''}`)
      }
      return { kind: 'success', text: lines.join('\n') }
    }
    case 'rollback': {
      const target = Number(rest[0])
      if (!Number.isInteger(target)) return { kind: 'error', text: '用法：/bt fast rollback <版本号>' }
      const result = versions.rollback(target, rest.slice(1).join(' ') || null)
      if (!result.ok) return { kind: 'error', text: result.errors.join('\n') }
      return { kind: 'success', text: [`已回滚：v${target} 另存为 v${result.version}`, ...result.diff].join('\n') }
    }
    case 'reflect': {
      if (!reflector.enabled()) return { kind: 'error', text: '没有开反思（大模型侧没启用或 fast.reflect = false）：事件只记录' }
      monitor.flush()
      const batch = reflector.flush()
      if (!batch && reflector.status().pending.length) return { kind: 'success', text: `批次 ${reflector.status().running.join(', ')} 还在反思；它结束后，待反思事件（${reflector.status().pending.join(', ')}）自动打成下一批` }
      if (!batch) return { kind: 'success', text: '没有待反思的事件' }
      return { kind: 'success', text: `批次 ${batch.batchId}（${batch.events.join(', ')}）${batch.state === 'running' ? '已开始反思' : '已排队'}` }
    }
    case 'load': {
      const [file, ...reason] = rest
      if (!file) return { kind: 'error', text: '用法：/bt fast load <file.json> [理由]' }
      const full = path.isAbsolute(file) ? file : path.resolve(steveXRoot, file)
      const tree = JSON.parse(fs.readFileSync(full, 'utf8'))
      const result = versions.loadManual(tree, reason.join(' ') || `手动装载 ${path.basename(file)}`)
      if (!result.ok) return { kind: 'error', text: `快树不合法：\n${result.errors.join('\n')}` }
      return { kind: 'success', text: [`快树 v${result.version}：${result.arms.join(' → ') || '（没有 arm）'}（${full}）`, ...result.diff].join('\n') }
    }
    default:
      return { kind: 'error', text: `未知子命令 "fast ${sub}"。\n${USAGE}` }
  }
}

function formatStatus(snap, bridge) {
  const lines = []
  const plan = bridge?.planning ? bridge.requests.get(bridge.planning) : null
  if (plan) lines.push(`规划中：请求 ${plan.requestId}（任务 ${plan.taskId}）— ${plan.instruction}`)
  for (const r of bridge?.reflecting?.() ?? []) lines.push(`复盘中：请求 ${r.requestId}（任务 ${r.taskId}）；已存 ${r.saved.join(', ') || '无'}`)
  for (const r of bridge?.curating?.() ?? []) lines.push(`整理中：请求 ${r.requestId}（${r.trigger === 'auto' ? '自动' : '手动'}，${r.mode === 'all' ? '全库' : '按范围'}）；已改 ${r.changes} 处`)
  if (!snap.task) lines.push('任务：无')
  else {
    const t = snap.task
    lines.push(`任务 ${t.taskId}：${t.state}（树 v${t.version}）${t.goal ? ` — ${t.goal}` : ''}`)
    if (t.pending) lines.push(`  在飞请求：${t.pending.requestId} ${t.pending.type}${t.pending.stale ? '（已过期）' : ''}`)
    if (t.result) lines.push(`  结果：${t.result}`)
    const running = t.nodes.filter((n) => n.status === 'RUNNING' && !['Sequence', 'Selector', 'Match', 'Repeat'].includes(n.type))
    if (running.length) lines.push(`  正在执行：${running.map((n) => n.name ?? n.id).join(', ')}`)
  }
  if (snap.fast) {
    lines.push(`快树 v${snap.fast.version}（${snap.fast.arms.length} 个 arm）：${snap.fast.episode ? `情节"${snap.fast.episode.name}"（${snap.fast.episode.phase}）` : '空闲'}`)
  }
  return lines.join('\n')
}

function formatNode(node) {
  const extra = node.cursor !== undefined && node.cursor !== null ? ` cursor=${node.cursor}` : ''
  const err = node.error ? ` — ${node.error}` : ''
  return `${node.id.padEnd(14)} ${node.type.padEnd(16)} ${String(node.status ?? '-').padEnd(15)}${node.name ?? ''}${extra}${err}`
}
