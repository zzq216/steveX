import { JSON_OUTPUT, jsonText, textBlocks, sessionOf } from './shared.js'
import { usageSummary } from '../capsules/stats.js'
import { STATE_SOURCES } from '../bt/validator.js'
import { SOURCE_METHODS } from '../game/state.js'
import { vocabText } from '../game/vocab.js'
import { structureOf } from '../llm/structure.js'
import { diffSpecs, diffLines } from '../bt/diff.js'

/**
 * 查知识（集成方案 §5.1）：command_docs（命令注册表）、data_shapes（树能读的数据长什么样）、
 * capsule_search / capsule_get（胶囊库）。
 *
 * data_shapes 给结构与词表，不给实例值（I13）：写处理数据的代码要知道字段名、类型、枚举型字段的取值，
 * 但不该知道此刻的值——否则又会把值抄进树里。
 *   state.*  四个状态来源：此刻的结构 + 静态词表（game/vocab.js）
 *   json.*   白名单 JSON（配方）：全量结构 + 统计出的词表——静态参考数据，取值范围就是接口
 *   nbt.*    记忆世界：只给结构——从世界状态里统计出的"取值"是实例值（附近有哪些实体）
 *
 * @param {object} services
 * @param {import('../game/state.js').GameState} services.game
 * @param {import('../game/registry.js').CommandRegistry} services.registry
 * @param {import('../capsules/library.js').CapsuleLibrary} services.library
 * @param {object} [services.json]            src/json 的查询 API（loadDocument）
 * @param {string[]} [services.jsonSources]   白名单 JSON 的数据源标识
 * @param {object|null} [services.nbt]        src/nbt 的查询 API（loadRecords）；null = 没配置记忆世界
 * @param {string[]} [services.nbtSources]
 * @param {() => string|null} [services.taskId]  任务级数据快照
 * @param {object} [services.bridge]  复盘回合里 capsule_get task/… 从复盘请求持有的草稿拷贝取（P4 §2.4）
 * @param {number} services.maxOutputChars
 */
export function knowledgeTools({ registry, library, stats = null, history = null, game, json = null, jsonSources = [], nbt = null, nbtSources = [], taskId = () => null, bridge = null, maxOutputChars }) {
  const render = (_args, value) => textBlocks(jsonText(value, maxOutputChars))
  // 胶囊的已知问题（任务历史方案 H8）：复盘时记下、还待验证的
  const notesOf = (ref) => history?.notesFor(ref) ?? []
  // 已知问题一次给一页（2026-11-30）：从新到旧，每页 capsuleIssuesMax 条（缺省 10），其余用 issuesOffset 翻
  const ISSUE_PAGE = history?.config?.capsuleIssuesMax ?? 10
  const issuesPage = (ref, entry, offset) => {
    const all = [...notesOf(ref)].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    if (!all.length) return {}
    const from = Number.isInteger(offset) && offset > 0 ? offset : 0
    const page = all.slice(from, from + ISSUE_PAGE).map((n) => ({ ...n, version: n.hash === entry.hash ? '这个版本' : n.hash ? `针对 @${n.hash}` : '版本未知' }))
    const next = from + ISSUE_PAGE < all.length ? from + ISSUE_PAGE : null
    return { knownIssues: page, ...(all.length > ISSUE_PAGE || from ? { knownIssuesTotal: all.length, knownIssuesOffset: from } : {}), ...(next !== null ? { knownIssuesNext: next } : {}) }
  }
  // 使用统计（整理方案 §4）：只展示，不参与排序；没有数据写"尚无记录"（没用过 ≠ 没用）
  const keyOf = (ref) => ref.slice(0, ref.lastIndexOf('@'))
  const usageDetail = (ref, entry) => {
    const key = keyOf(ref)
    const kind = entry.signature.returns === 'bool' ? 'condition' : 'compute'
    const named = stats.byName(key)
    const row = stats.get(ref)
    return {
      thisVersion: usageSummary(row, kind, key),
      allVersions: usageSummary(named?.total ?? null, kind, key),
      ...(named && named.versions.length > 1 ? { versions: named.versions.map(({ hash, row: r }) => `@${hash}: ${usageSummary(r, kind)}`) } : {}),
      ...(row?.lastUsed ? { firstUsed: row.firstUsed, lastUsed: row.lastUsed } : {}),
      ...(row?.errors?.length ? { recentErrors: row.errors } : {})
    }
  }
  // 版本说明（胶囊版本说明设计方案 V5、V6）：版本数、最新版跑没跑过、旧版在什么情况下更好、版本链
  const versions = library.versions ?? null
  const untested = (ref) => (stats ? !stats.ran(ref) : undefined)
  const archived = (ref) => !library.tryGet(ref)
  const olderBetterWhen = (key) => {
    if (!versions) return []
    const out = []
    for (const record of Object.values(versions.all(key))) {
      if (!record.parent || archived(`${key}@${record.parent}`)) continue
      for (const claim of record.claims ?? []) {
        if (claim.better !== 'old' || claim.status === 'refuted') continue
        out.push(`@${record.parent}：${claim.when}（${claim.basis === 'measured' ? '实测' : '推测'}，${claim.status}）`)
      }
    }
    return out.slice(0, 2)
  }
  const versionInfo = (ref) => {
    const key = keyOf(ref)
    const count = library.versionHashes(key).length
    const older = olderBetterWhen(key)
    return {
      ...(count >= 2 ? { versions: count } : {}),
      ...(untested(ref) ? { untested: true } : {}),
      ...(older.length ? { olderBetterWhen: older } : {})
    }
  }
  const versionUsage = (ref, kind) => {
    if (archived(ref)) return '已归档'
    if (!stats) return '（没有统计）'
    return stats.ran(ref) ? usageSummary(stats.get(ref), kind, keyOf(ref)) : '未执行'
  }
  // 候选的结局（2026-11-30）：转正 / 放弃 / 被修订掉，带理由——不写出来，复盘看不出一个版本是故意放弃的，会把它又存回候选
  const outcomeOf = (record) => {
    const pick = (o) => ({ ...(o.at ? { at: o.at } : {}), ...(o.by ? { by: o.by } : {}), ...(o.reason ? { reason: o.reason } : {}) })
    return {
      ...(record?.promoted ? { promoted: pick(record.promoted) } : {}),
      ...(record?.discarded ? { discarded: pick(record.discarded) } : {}),
      ...(record?.revised ? { revised: { ...(record.revised.at ? { at: record.revised.at } : {}), ...(record.revised.by ? { by: `@${record.revised.by}` } : {}) } } : {}),
      ...(record?.keeps?.length ? { keeps: record.keeps.map(pick) } : {})
    }
  }
  const versionChain = (key, latestHash, kind) => {
    if (!versions) return null
    const chain = versions.chain(key, latestHash, 5)
    const rows = chain.map(({ hash, record }) => ({
      ref: `${key}@${hash}`,
      parent: record?.parent ?? null,
      ...(record?.at ? { at: record.at } : {}),
      change: record?.change ?? '（没有记录）',
      ...(record?.changes?.length ? { changes: record.changes } : {}),
      ...(record?.none ? { none: record.none } : {}),
      // 换引用产生的版本（换引用方案 R3）：只换了这些引用
      ...(record?.repin?.length ? { repin: record.repin.map((r) => `${r.ref} @${r.from.join('/@')} → @${r.to}`) } : {}),
      ...(record?.claims?.length ? { claims: record.claims.map((c) => ({ ...(c.change ? { change: c.change } : {}), better: c.better === 'new' ? `这一版（@${hash}）` : `旧版（@${record.parent}）`, when: c.when, basis: c.basis, ...(c.evidence ? { evidence: c.evidence } : {}), status: c.status, ...(c.reviews?.length ? { reviews: c.reviews } : {}) })) } : {}),
      ...outcomeOf(record),
      usage: versionUsage(`${key}@${hash}`, kind),
      knownIssues: notesOf(key).filter((n) => n.hash === hash).length
    }))
    const inChain = new Set(chain.map((c) => c.hash))
    const others = library.versionHashes(key).filter((h) => !inChain.has(h)).map((h) => ({ ref: `${key}@${h}`, ...outcomeOf(versions.get(key, h)), usage: versionUsage(`${key}@${h}`, kind) }))
    return { rows, others }
  }
  /**
   * 数据源本身的事实（2026-11-13）：结构与词表看不出来、模型会去猜的性质。只描述数据，不说该怎么用。
   * 起因：盾牌任务猜"配方里的木板是 #minecraft:planks 标签"，写了用不上的标签解析器还存进了库；
   * 雕纹铜任务的 2x2 规划器把 [" M ", " M "] 当成 3 列宽。
   */
  const JSON_NOTES = {
    recipes: 'key / ingredients 里的标签已经展开成具体物品 id（数据里没有 #minecraft:… 形式的标签）；shaped 的 pattern 按配方生成器里的写法原样保留，可能带空格组成的空列或空行（如 [" M ", " M "]）。',
    stonecutting: '切石机配方（minecraft:stonecutting）：input 是单个物品 id，result 是产物，count 是切一次（消耗 1 个 input）得到的产物个数。',
    cooking: '烹饪配方：type 是 smelting（熔炉）/ blasting（高炉）/ smoking（烟熏炉）/ campfire_cooking（营火）；input 是能用的原料 id 列表（标签已展开），任选一种；result 是产物，count 是烧一个原料得到的产物个数；time 是烧一个所需的 tick 数。',
    smithing: '锻造台配方，两种 type：transform（升级）是 { template, base, addition, result }，template、base 是单个物品 id，addition 是能用的材料 id 列表，产物 result 保留底材的组件；trim（纹饰）是 { template, base, addition, pattern }，base、addition 是能用的物品 id 列表（标签已展开），pattern 是纹饰样式的注册名，和做出来的物品上 trim.pattern 的值相同，产物和底材是同一种物品。',
    brewing: '酿造台配方，有四组记录（records 写组名）：fuel 是能当燃料的物品 { id, charges }，charges 是一个燃料能开始几次酿造；containers 是能装药水的瓶子 { id }；potionMixes 是药水配方 { from, ingredient, to, time }，from / to 是药水注册名（和物品上 potionContents.potion 的值相同），对 containers 里的每种瓶子都成立，瓶子不变；containerMixes 是换瓶子的配方 { from, ingredient, to, time }，from / to 是瓶子的物品 id，药水种类不变；time 是酿一次的 tick 数。',
    items: '物品属性，每条一个物品：id；maxStack 是堆叠上限；remainder 是合成后留在格子里的剩余物；burn 是当燃料时在熔炉里燃烧的 tick 数（只有燃料才有这一项）；enchantable 是可附魔程度（只有能上附魔台的物品才有这一项），enchantingTable: false 表示附魔台给它出不了附魔；trimMaterial 是它当纹饰材料时对应的纹饰材料注册名（只有纹饰材料才有这一项，和做出来的物品上 trim.material 的值相同）。只收了配方表、烹饪配方、锻造配方、酿造配方里出现过的物品、全部燃料和全部可附魔物品。高炉、烟熏炉里的燃烧时长是 burn 的一半（整数除法，BlastFurnaceBlockEntity / SmokerBlockEntity 的 getBurnDuration）。'
  }
  const sourceNames = [
    ...STATE_SOURCES.map((s) => `state.${s}`),
    ...(json ? jsonSources.map((s) => `json.${s}`) : []),
    ...(nbt ? nbtSources.map((s) => `nbt.${s}`) : [])
  ]
  const defaults = sourceNames.filter((s) => !s.startsWith('nbt.'))

  /** 候选一栏（D2）：引用、改了什么、判断、使用 */
  function candidateInfo(key, hash, entry) {
    const record = versions?.get(key, hash) ?? null
    const kind = entry.signature.returns === 'bool' ? 'condition' : 'compute'
    return {
      ref: `${key}@${hash}`, use: `${key}@candidate`,
      change: record?.change ?? '（没有记录）',
      // 候选与问题核对改进设计方案 §2.1 / §1.2：分条的改动、留过几次
      ...(record?.changes?.length ? { changes: record.changes } : {}),
      ...(record?.keeps?.length ? { keeps: record.keeps } : {}),
      ...(record?.candidate?.revises ? { revises: `@${record.candidate.revises}` } : {}),
      ...(record?.claims?.length ? { claims: record.claims.map((c) => ({ ...(c.change ? { change: c.change } : {}), better: c.better === 'new' ? '候选' : '当前版', when: c.when, basis: c.basis, status: c.status })) } : {}),
      usage: versionUsage(`${key}@${hash}`, kind)
    }
  }

  /** against（D2）：from = against 那一版，to = ref 这一版 */
  function againstDiff(key, info, ref, entry, against) {
    if (!info) throw new Error(`${key} is not a library entry; against only compares versions of one library capsule`)
    let other
    if (against === 'candidate') {
      if (!info.candidate) throw new Error(`${key} has no candidate`)
      other = `${key}@${info.candidate}`
    } else if (against === 'current') other = `${key}@${info.hash}`
    else if (typeof against === 'string' && /^@[0-9a-f]{4,64}$/.test(against)) other = `${key}${against}`
    else throw new Error('against must be "candidate", "current" or "@<hash>"')
    const otherEntry = library.get(other)
    if (other === ref) return { from: other, to: ref, same: true }
    if (key.startsWith('trees/')) return { from: other, to: ref, ...diffSpecs(otherEntry.body, entry.body) }
    return {
      from: other, to: ref,
      signatureChanged: JSON.stringify(otherEntry.signature) !== JSON.stringify(entry.signature),
      lines: diffLines(otherEntry.body, entry.body)
    }
  }

  function chainFields(key, latestHash, entry) {
    if (library.versionHashes(key).length < 2 && !versions?.get(key, latestHash)) return {}
    const kind = entry.signature.returns === 'bool' ? 'condition' : 'compute'
    const chain = versionChain(key, latestHash, kind)
    if (!chain) return {}
    return { versionChain: chain.rows, ...(chain.others.length ? { otherVersions: chain.others } : {}) }
  }

  async function describe(name, signal) {
    const [kind, id] = [name.slice(0, name.indexOf('.')), name.slice(name.indexOf('.') + 1)]
    if (kind === 'state') {
      const snapshot = await game.read([id], signal)
      const vocab = vocabText(id)
      return `state.${id}: ${structureOf(snapshot[id])}${vocab ? `\n${vocab}` : ''}`
    }
    if (kind === 'json') {
      const { doc } = await json.loadDocument(id, { taskId: taskId() })
      const note = JSON_NOTES[id] ? `\n说明：${JSON_NOTES[id]}` : ''
      return `json.${id}（树里：{ "compute": "code/core.json.query", "params": { "path": "${id}", "records": <记录数组的路径>, … } }）: ${structureOf(doc, { vocab: true })}${note}`
    }
    const { records } = await nbt.loadRecords(id, { taskId: taskId() })
    return `nbt.${id}（树里：{ "compute": "code/core.nbt.query", "params": { "path": "${id}", … } }）: ${structureOf(records)}`
  }

  return [
    {
      name: 'data_shapes',
      description: [
        '树能读到的数据长什么样：字段名、类型、枚举型字段的全部取值（词表），**不返回实例值**（此刻的格子号、数量、坐标……）。写读数据的条件代码 / Compute 之前先查，不要猜字段名和取值。',
        `- state.<来源>：条件代码 / Compute 用 read 声明的 ${STATE_SOURCES.join(' / ')}，代码里是 main(params, state) 的 state.<来源>。结构随当时的界面变化（开着容器时 container 的字段更多）；字段含义用 command_docs 查对应的读取命令（${STATE_SOURCES.map((s) => `${s} → ${SOURCE_METHODS[s]}`).join('、')}）`,
        '- json.<数据源>：白名单 JSON（如配方），树里用 code/core.json.query 查；给全量记录合并后的结构与词表',
        '- nbt.<数据源>：记忆世界，树里用 code/core.nbt.query 查；只给结构',
        '列表元素合并显示，只在部分元素里有的字段标 ?；键本身是数据的对象显示成 map<键, 值>。'
      ].join('\n'),
      parameters: {
        sources: { type: 'array', items: { type: 'string', enum: sourceNames }, description: `要看哪些；省略 = ${defaults.join('、')}` }
      },
      output: {
        schema: JSON_OUTPUT,
        render: (_args, value) => textBlocks(Object.values(value).join('\n\n').slice(0, maxOutputChars))
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const names = args.sources?.length ? [...new Set(args.sources)] : defaults
        const out = {}
        await Promise.all(names.map(async (name) => {
          try {
            out[name] = await describe(name, exec?.signal)
          } catch (error) {
            out[name] = `${name}: （读取失败：${error.message}）`
          }
        }))
        return Object.fromEntries(names.map((n) => [n, out[n]]))
      }
    },
    {
      name: 'command_docs',
      description: [
        '查命令注册表：树里 cond / act / steps 能用的每一条命令（mod 原始命令 + 黑板条件）。',
        '不给参数 = 列出全部命令名与一句话说明；给 name = 该命令的参数 schema；给 prefix = 按前缀过滤（如 "container/"）。',
        'read=true 的是读取命令：不能出现在 act / steps 里，读状态请用条件代码（cond + read）或 Compute 的 read。'
      ].join('\n'),
      parameters: {
        name: { type: 'string', description: '命令全名，如 "container/slot"' },
        prefix: { type: 'string', description: '名字前缀过滤' }
      },
      output: { schema: JSON_OUTPUT, render },
      isConcurrencySafe: () => true,
      async execute(args) {
        if (args.name) {
          const [doc] = registry.docs((cmd) => cmd.name === args.name)
          if (!doc) throw new Error(`unknown command "${args.name}"; call command_docs without arguments to list them`)
          return doc
        }
        const prefix = args.prefix ?? ''
        return registry.docs((cmd) => cmd.name.startsWith(prefix)).map((doc) => ({
          name: doc.name, kind: doc.kind, ...(doc.read ? { read: true } : {}), description: doc.description
        }))
      }
    },
    {
      name: 'capsule_search',
      description: [
        '查胶囊库：可复用的条件代码（condition）、Compute 代码（compute）、子树（tree），以及本任务的代码草稿（task/）。',
        '给 query = 按空白拆成几个词，名字或说明里含任一词就返回；名字里命中的排在前面，含的词越多越靠前；不给 = 全部。',
        '只返回每条的名字（不带 @hash = 最新版）与种类；说明、契约（输入 / 输出）、正文、使用统计、已知问题、版本链都用 capsule_get 按名字取。名字写的是"领域.做什么"，先按名字挑出候选，再 capsule_get 看清楚再用。',
        `分页：一页 limit 条（默认 ${CAPSULE_SEARCH_LIMIT}，最多 ${CAPSULE_SEARCH_MAX}），total = 命中总数，后面的用 offset 接着取（结果里的 next 就是下一页的 offset）。`,
        '已下架的条目默认不返回；includeRetired = true 时一起返回，带 retired（取代者的名字；没有取代者就是 true）。',
        '有候选版本的条目带 candidate: true（复盘存下、还没转正的同名新版本；树里写 "名字@candidate" 用它，和当前版的区别用 capsule_get 的 against 查）。'
      ].join('\n'),
      parameters: {
        query: { type: 'string', description: '一个或几个词（空白分隔），不区分大小写' },
        includeRetired: { type: 'boolean', description: '也返回已下架的条目（默认 false）' },
        limit: { type: 'integer', description: `一页几条（1–${CAPSULE_SEARCH_MAX}，默认 ${CAPSULE_SEARCH_LIMIT}）` },
        offset: { type: 'integer', description: '从第几条起（0 起算，默认 0）' }
      },
      output: { schema: JSON_OUTPUT, render },
      isConcurrencySafe: () => true,
      async execute(args) {
        const words = (args.query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
        // 名字里命中的词记 2 分、只在说明里命中的记 1 分：结果只给名字，名字里看得出相关的排前面
        const score = (row) => {
          const name = keyOf(row.ref).toLowerCase()
          const text = row.description.toLowerCase()
          return words.reduce((n, w) => n + (name.includes(w) ? 2 : text.includes(w) ? 1 : 0), 0)
        }
        const rows = library.list()
          .filter((row) => args.includeRetired || !row.retired)
          .map((row) => ({ row, n: words.length ? score(row) : 1 }))
          .filter(({ n }) => n > 0)
          .sort((a, b) => b.n - a.n || keyOf(a.row.ref).localeCompare(keyOf(b.row.ref)))
        const max = Math.min(CAPSULE_SEARCH_MAX, Math.max(1, Number.isInteger(args.limit) ? args.limit : CAPSULE_SEARCH_LIMIT))
        const from = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0
        const items = rows.slice(from, from + max).map(({ row }) => ({
          ref: keyOf(row.ref), kind: row.kind,
          ...(row.draft ? { draft: true } : {}),
          ...(row.retired ? { retired: row.retired.supersededBy ?? true } : {}),
          ...(row.candidate ? { candidate: true } : {})
        }))
        const next = from + items.length
        return { total: rows.length, offset: from, items, ...(next < rows.length ? { next } : {}) }
      }
    },
    {
      name: 'capsule_get',
      description: [
        '取一个胶囊条目的说明（做什么、什么前提下用）、完整契约（signature：inputs / outputs / returns）、正文（代码或子树）与使用统计（这个版本、同名所有版本、最近的错误样本、转正前作为草稿时的数字、从任务树的节点存下的子树保存前那个原节点的执行数字、在几种参数组合上成功过与没成功过的组合）。ref 可以省略 @hash，取最新版。同名有多个版本时带 versionChain：从最新版沿替换关系往前最多 5 版，每版写改了什么、替换时记下的判断（哪一版在什么情况下更好、实测 / 推测、核对状态）、这一版的使用（"未执行" / "已归档"）与已知问题数，当过候选的写结局（promoted 转正 / discarded 放弃 / revised 被修订掉，带时间与理由）；不在链上的旧版本列在 otherVersions（同样带结局）；versions = 同名版本数（≥2 才有），untested = 这一版还没在任务里执行过，olderBetterWhen = 替换时记下的"旧版在什么情况下更好"（最多 2 条；要用旧版就写带 @hash 的引用）。',
        '正文按行号列在最后（子树按 JSON 分行）；放不下时只列前面能放下的行，并写明共几行——后面的用 start（从第几行起）/ lines（读几行）接着读，这时只返回那一段正文。只要契约与统计、不要正文：withBody: false。',
        'knownIssues = 这个名字上挂着、还没解决的已知问题（open 待验证 / blocked 受能力限制；来自以往复盘，node = 子树里的节点 id，version = 针对哪一版），从新到旧一次给一页，其余用 issuesOffset 翻。',
        '候选版本：有候选的条目带 candidate（候选的引用、改了什么、判断、使用）；ref 写 "名字@candidate" 取候选本身（带 isCandidate、current）。against = "candidate" / "current" / "@hash" 时附上 diff：from = against 那一版，to = ref 这一版；子树按节点给 added / removed / changed，代码按行给增删（op、行号、内容）和 signatureChanged。'
      ].join('\n'),
      parameters: {
        ref: { type: 'string', required: true, description: '如 "code/core.json.query"、"trees/x@1a2b3c4d"、"task/plan-grid"' },
        start: { type: 'integer', description: '只读正文：从第几行起（1 起算）。给了 start 或 lines 就只返回这一段正文' },
        lines: { type: 'integer', description: `只读正文：读几行（默认 ${BODY_PAGE_LINES}，最多 ${BODY_MAX_LINES}）` },
        withBody: { type: 'boolean', description: 'false = 不带正文，只要契约、统计与版本链' },
        against: { type: 'string', description: '和哪一版比："candidate"（候选）、"current"（当前版）或 "@hash"；给了就在结果里附上差异' },
        issuesOffset: { type: 'integer', description: `knownIssues 从第几条起（0 起算，缺省 0）：已知问题从新到旧一次给 ${ISSUE_PAGE} 条，多于这些时结果带 knownIssuesTotal 与下一页的 knownIssuesNext` }
      },
      output: { schema: JSON_OUTPUT, render: (args, value) => textBlocks(renderCapsule(args, value, maxOutputChars)) },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const draft = String(args.ref).startsWith('task/') ? bridge?.reflectDraft?.(sessionOf(exec), args.ref) : null
        if (draft) return { ref: `task/${draft.name}@${draft.hash}`, description: draft.description ?? '', signature: draft.signature, body: draft.body }
        const ref = library.pin(args.ref)
        const entry = library.get(ref)
        const host = Boolean(library.host(ref))
        const key = ref.slice(0, ref.lastIndexOf('@'))
        const info = library.readManifest()[key]
        // 候选版本实测设计方案 D2：候选一栏、和另一版的差异
        const candidateHash = info?.candidate ?? null
        const candidateFields = !candidateHash ? {} : entry.hash === candidateHash
          ? { isCandidate: true, current: `${key}@${info.hash}` }
          : { candidate: candidateInfo(key, candidateHash, entry) }
        const diff = args.against !== undefined ? againstDiff(key, info, ref, entry, args.against) : null
        return {
          ref,
          ...candidateFields,
          ...(diff ? { diff } : {}),
          description: entry.description ?? '',
          signature: entry.signature,
          ...(entry.preconditions?.length ? { preconditions: entry.preconditions } : {}),
          ...(info?.retired ? { retired: info.retired } : {}),
          ...(info && info.hash !== entry.hash ? { latest: `${key}@${info.hash}` } : {}),
          ...(stats ? { usage: usageDetail(ref, entry) } : {}),
          ...issuesPage(ref, entry, args.issuesOffset),
          ...(!host && info ? versionInfo(ref) : {}),
          ...(!host && info ? chainFields(key, info.hash, entry) : {}),
          ...(host ? { host: true, note: '宿主实现的内置查询：参数只许字面量' } : { body: entry.body })
        }
      }
    }
  ]
}

/** capsule_search 每页缺省 / 最多几条（2026-11-21：结果只给名字） */
export const CAPSULE_SEARCH_LIMIT = 30
export const CAPSULE_SEARCH_MAX = 100

/** capsule_get 一页正文的默认行数与上限 */
const BODY_PAGE_LINES = 300
const BODY_MAX_LINES = 600

/**
 * capsule_get 的文本（2026-11-13）：契约 / 统计照旧是 JSON，正文单独按行号列出——原来正文是 JSON 里的一个长字符串、
 * 排在版本链之后，整体超过 maxOutputChars 就从尾部截断，长代码的后半段永远看不到（task-20261114070515-8 复盘：
 * "The body got truncated at 20000 chars… There's no tool to slice"）。
 */
export function renderCapsule(args, value, maxChars) {
  const { body, ...meta } = value
  const bodyText = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body, null, 1)
  const all = bodyText === null ? [] : bodyText.split('\n')
  const ranged = args?.start !== undefined || args?.lines !== undefined
  if (ranged) {
    if (bodyText === null) return `${value.ref}：没有正文${value.host ? '（宿主实现的内置查询）' : ''}`
    const from = Math.max(1, Number.isInteger(args.start) ? args.start : 1)
    const count = Math.min(BODY_MAX_LINES, Math.max(1, Number.isInteger(args.lines) ? args.lines : BODY_PAGE_LINES))
    return `${value.ref} 正文（共 ${all.length} 行）\n${numbered(all, from, count, maxChars)}`
  }
  const head = jsonText(meta, maxChars)
  if (bodyText === null || args?.withBody === false) {
    return bodyText === null ? head : `${head}\n\n正文共 ${all.length} 行（没有列出；要看用 start / lines）`
  }
  const budget = Math.max(2000, maxChars - head.length - 200)
  return `${head}\n\n正文（共 ${all.length} 行）：\n${numbered(all, 1, BODY_MAX_LINES, budget)}`
}

/** 第 from 行起最多 count 行、总字符不超过 budget；没列完就写明从哪行接着读。 */
function numbered(lines, from, count, budget) {
  if (from > lines.length) return `（从第 ${from} 行起没有内容：正文共 ${lines.length} 行）`
  const out = []
  let used = 0
  let last = from - 1
  for (let n = from; n <= Math.min(lines.length, from + count - 1); n++) {
    const line = `${n}: ${lines[n - 1]}`
    if (out.length && used + line.length + 1 > budget) break
    out.push(line)
    used += line.length + 1
    last = n
  }
  const rest = last < lines.length ? `\n…（第 ${from}–${last} 行；后面还有 ${lines.length - last} 行，用 start: ${last + 1} 接着读）` : ''
  return out.join('\n') + rest
}
