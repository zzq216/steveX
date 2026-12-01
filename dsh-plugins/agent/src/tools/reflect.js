import { JSON_OUTPUT, textBlocks, sessionOf, DESCRIPTION_BOUNDARY } from './shared.js'

/**
 * 任务复盘（P4 §4 / §6）：capsule_save、capsule_repin（docs/胶囊换引用设计方案.md）、bt_reflect_done。只在复盘回合可用（guard，REFLECT_ONLY_TOOLS）。
 *
 * 存不进去不是工具错误：返回 { ok: false, errors }，大模型按错误原文改了重交；不计次数（P4 §4.4）。
 *
 * @param {object} services
 * @param {import('../llm/bridge.js').Bridge} services.bridge
 */
export function reflectTools({ bridge }) {
  return [
    {
      name: 'capsule_save',
      description: [
        '复盘时把这次任务里的子树或代码存进胶囊库（可以多次调用）。存进去之后，下一次规划就能 use: "trees/<name>" / compute: "code/<name>" 引用它。',
        '- folder "trees"：signature + body（编写格式的子树）。胶囊不能读调用方的任务帧：子树用到的外部值写成 signature.inputs，树里用 "$名字" 引用；写出的值是 signature.outputs。from 写它在任务树里对应的节点 id（只记出处）',
        '- folder "code"：from 写一个代码草稿（"task/<名字>"）就是转正，signature / body 省略 = 沿用草稿；也可以直接给 signature + body',
        '- 改库里已有的子树，可以交 patch 代替整棵 body：{ base?: "@<hash>", ops: [...] }，在 base 那一版（缺省 = replaces 那一版；也可以是同名的任何一版，如放弃了的候选）的正文上逐条改，节点 id 照 capsule_get 正文里的写（如 "c.2.1.5.1"）。ops 每项：{ op: "replace" | "insert-before" | "insert-after", id, node }（node 是编写格式的子树；insert 只能插进 seq / sel）、{ op: "remove", id }、{ op: "set", id, params? / name? / writes? / read? / ref? / cmd? }（只改这几个字段，整字段替换，孩子不动）。已有节点的 id 不变，新节点的 id 由系统分配（<锚点>.x1、.x2…，结果里列出）。signature / description 省略 = 沿用 base。存之前照常过全部校验',
        '- dryRun: true：只校验、不存，返回相对 base / replaces 那一版的差异（新增 / 删除 / 改动的节点与字段）和新节点的 id——先试，差异对了再去掉 dryRun 真存',
        '- 子树里引用的 task/ 草稿：本次复盘里已经转正过的会自动换成 code/ 引用；没转正的要先转正',
        '- 子树里调用代码的节点要带上它在任务树里的 read（代码读 state.<来源> 靠它）：给了 from 时会对照原节点检查，少了会被拒绝',
        '- 库里已有同名条目时必须写 replaces（它最新版的 hash），表示有意替换；否则换个名字',
        '- 写 replaces 时 versionNote 必填：change = 相对旧版改了什么；claims = 1–3 条 { better: new | old, when, basis: measured | inferred, evidence? }，各写一种情况下哪一版更好（新版更好的情况、旧版更好的情况都可以写）；旧版没有更好的情况（如纯修错）就不写 claims、写 none 说明为什么。when 写执行前或执行时能观察到的条件（材料分几堆、产量、界面开没开、2x2 / 3x3……）；比较成本以 mod 调用次数为准，执行时间受服务端与网络影响，不能单独作为依据；任务指令写了按什么比的（如按游戏 tick 计的用时），先按指令比。basis = measured 时 evidence 写哪个任务、什么数字；inferred = 推测（包括还没跑过的代码的预期），写清依据的道理，能用事实和逐 tick 记录算出数字的写上数字和怎么算的，算不了的不硬编。这些判断以后用到相关版本的任务会实测核对',
        '- description 写"做什么、什么前提下用"；相对旧版的改动与各次实测写在 versionNote 里，不写进 description',
        '- candidate: true：存成同名候选（要写 replaces = 当前版的 hash 和 versionNote），当前版不变。树里写 "名字@candidate" 就用候选；训练任务里规划会优先用候选。每个名字同时只有一个候选',
        '- 这个名字已经有候选时：本任务执行过它，先用 capsule_candidate 转正或放弃再存；没执行过，在它基础上改就写 revises（它的 hash），把它的改动一并带上；思路冲突就先用 capsule_candidate 放弃它',
        '- 候选子树里引用同一次复盘存下的候选、又没写 hash 的，自动钉到那个候选；只存候选代码时，用到它的子树还钉着当前版，要让候选跑到就同时存那些子树的候选',
        '- 字面量和这次任务里观察到的值相同（快照里的格子号、坐标、物品 id，查询 / 初始黑板里的值）会被拒绝：改成参数或读取；确实是常量就写进 keepLiterals，每条带理由（键照抄被拒时给的位置）。代码只比字符串'
      ].join('\n'),
      parameters: {
        requestId: { type: 'string', required: true, description: '复盘请求 id，如 "c1"' },
        folder: { type: 'string', enum: ['code', 'trees'], required: true, description: '存成子树（trees）还是代码（code）' },
        name: { type: 'string', required: true, description: '库内名字：小写字母 / 数字开头，可用 . _ -，如 "craft.wooden-pickaxe"' },
        description: { type: 'string', required: true, description: `一句话：做什么、在什么前提下用。规划时在胶囊清单里看到的就是这一行。${DESCRIPTION_BOUNDARY}` },
        from: { type: 'string', description: 'trees：任务树里的节点 id（如 "n1.3"）；code：要转正的草稿（如 "task/plan-grid"）' },
        signature: { type: 'json', description: '{ inputs?, outputs?, returns? }；code 转正时可省略' },
        body: { type: 'json', description: 'trees：编写格式的子树；code：TS / JS 源码（定义 main(params, state)）。code 转正时可省略；子树交了 patch 就不写' },
        patch: { type: 'json', description: '子树：在库里某一版上改，代替整棵 body。{ base?: "@<hash>", ops: [{ op, id, node? / 字段 }] }（见说明）' },
        dryRun: { type: 'boolean', description: 'true = 只校验、不存，返回差异' },
        preconditions: { type: 'array', items: { type: 'string' }, description: '可选：适用条件' },
        replaces: { type: 'string', description: '替换库里已有的同名条目时：它当前最新版的 hash' },
        keepLiterals: { type: 'object', additionalProperties: true, description: '确认保留的字面量 { "<被拒时给出的位置>": "为什么是常量" }' },
        versionNote: { type: 'json', description: '写 replaces 时必填：{ change, claims: [{ better: "new"|"old", when, basis: "measured"|"inferred", evidence? }] } 或 { change, none }；子树一次改了几处（最多 3 处）时写 { changes: [{ id?, nodes: ["子树里的节点 id"], change, claims: [1–2 条] }] }，每处改动列它改的节点，判断写在各自的 claims 里' },
        candidate: { type: 'boolean', description: 'true = 存成同名候选，当前版不变（要写 replaces 与 versionNote）' },
        revises: { type: 'string', description: '修订现有的候选时：它的 hash（只在它本任务没执行过时可以）' }
      },
      output: { schema: JSON_OUTPUT, render: (_args, value) => textBlocks(renderSave(value)) },
      async execute(args, exec) {
        return JSON.parse(JSON.stringify(bridge.saveCapsule({ sessionId: sessionOf(exec), ...args })))
      }
    },
    {
      name: 'capsule_candidate',
      description: [
        '给一个候选版本下结论：promote = 转正（当前版换成候选，原当前版成为它的上一版）；discard = 放弃（候选清空，版本文件留着）；keep = 留着（改动这次没起作用，候选不变，以后的任务再测）。',
        '- 本任务执行过的候选，结束复盘前必须下结论；转正只能转本任务执行过的（要有实测依据）',
        '- keep 只在改动这次没起作用时可以：改动的节点一次都没执行（复盘请求的"候选"一节列着每个改动节点的执行次数），或它的版本判断都已在 task_assess 里核为 open（这次的情况说明不了）。reason 写哪个条件没出现、依据是什么。每个候选最多留几次（请求里写着），到了就必须转正或放弃',
        '- 一个候选带几处改动（versionNote.changes）时，按改动分条看这次的执行：有一处失败就放弃，再在它的基础上存一个只带好的改动的新候选（versionNote.change 写明去掉了哪处、为什么）',
        '- reason 写这次的实测说明了什么；放弃时写清是思路不行还是参数 / 实现不行，"没有收益"要用覆盖候选主要动作的实测（如它走的每一段的整段数据），不凭某一个时刻的读数'
      ].join('\n'),
      parameters: {
        requestId: { type: 'string', required: true, description: '复盘请求 id，如 "c1"' },
        ref: { type: 'string', required: true, description: '胶囊名字，如 "trees/walk.points-in-order"' },
        action: { type: 'string', enum: ['promote', 'discard', 'keep'], required: true, description: 'promote = 转正，discard = 放弃，keep = 改动这次没起作用、留着' },
        reason: { type: 'string', required: true, description: '这次的实测说明了什么' }
      },
      output: { schema: JSON_OUTPUT, render: (_args, value) => textBlocks(renderCandidate(value)) },
      async execute(args, exec) {
        return JSON.parse(JSON.stringify(bridge.decideCandidate({ sessionId: sessionOf(exec), requestId: args.requestId, ref: args.ref, action: args.action, reason: args.reason })))
      }
    },
    {
      name: 'capsule_repin',
      description: [
        '把库里一棵子树（最新版）里指定名字的胶囊引用换成那些名字现在的最新版，存成这棵子树的新版本。子树里的其他内容（signature、正文、其余引用、description）原样保留；版本说明由系统写成"只换了引用"。',
        '- refs 写要换的名字，不带 @hash（如 ["code/x"]）；树里没有这个名字、或已经是最新版会报错',
        '- 换完照常校验子树：新版的输入 / 输出变了导致校验不过时什么都不存，要用就用 capsule_save 手工重存',
        '- 不会自动往上换：结果里列出还钉着这棵树旧版的子树'
      ].join('\n'),
      parameters: {
        requestId: { type: 'string', required: true, description: '复盘请求 id，如 "c1"' },
        tree: { type: 'string', required: true, description: '要换引用的子树，如 "trees/craft.batch"（就是它的最新版）' },
        refs: { type: 'array', items: { type: 'string' }, required: true, description: '要换成最新版的名字，如 ["code/craft.plan"]' }
      },
      output: { schema: JSON_OUTPUT, render: (_args, value) => textBlocks(renderRepin(value)) },
      async execute(args, exec) {
        return JSON.parse(JSON.stringify(bridge.repinCapsule({ sessionId: sessionOf(exec), requestId: args.requestId, tree: args.tree, refs: args.refs })))
      }
    },
    {
      name: 'bt_reflect_done',
      description: '结束复盘。summary 写存了什么、为什么；什么都没存就写为什么这次没有值得存的。',
      parameters: {
        requestId: { type: 'string', required: true, description: '复盘请求 id，如 "c1"' },
        summary: { type: 'string', required: true, description: '复盘的结论' }
      },
      output: {
        schema: JSON_OUTPUT,
        render: (_args, value) => textBlocks(value.ok ? `复盘 ${value.requestId} 已结束；存下：${value.saved.join(', ') || '（无）'}` : `没有结束：${value.error}`)
      },
      async execute(args, exec) {
        return bridge.reflectDone({ sessionId: sessionOf(exec), requestId: args.requestId, summary: args.summary })
      }
    }
  ]
}

const pinnedText = (rows) => rows.map((r) => `${r.ref}（钉着 ${r.pins.join('、')}）`).join('；')

function renderRepin(value) {
  if (value.ok) {
    const lines = [`已存：${value.ref}（换了：${value.changes.map((c) => `${c.ref} @${c.from.join('/@')} → @${c.to}`).join('；')}）`]
    lines.push(value.dependents.length ? `最新版还钉着它旧版的子树：${pinnedText(value.dependents)}` : '没有别的子树钉着它的旧版')
    return lines.join('\n')
  }
  if (value.errors) return `没有换：\n${value.errors.map((e) => `- ${e}`).join('\n')}`
  return `没有换：${value.error}`
}

function renderCandidate(value) {
  if (!value.ok) return `没有处理：${value.error}`
  const lines = [value.action === 'promote' ? `已转正：${value.key}@${value.hash}（原当前版 ${value.parent} 成为它的上一版）`
    : value.action === 'keep' ? `已留着：${value.key}@${value.hash} 仍是候选（第 ${value.kept} 次，最多 ${value.maxKeeps} 次；当前版仍是 ${value.current}）`
      : `已放弃：${value.key}@${value.hash}（当前版仍是 ${value.current}）`]
  if (value.pinnedOld) lines.push(`最新版还钉着它旧版的子树：${pinnedText(value.pinnedOld)}`)
  return lines.join('\n')
}

function renderSave(value) {
  if (value.ok && value.dryRun) {
    const d = value.diff
    const lines = [`试算通过（没有存）${value.against ? `：相对 ${value.against}` : ''}`]
    if (d) {
      if (d.added.length) lines.push(`新增节点：${d.added.map((n) => `${n.id}${n.name ? `（${n.name}）` : ''}`).join('、')}`)
      if (d.removed.length) lines.push(`删除节点：${d.removed.map((n) => n.id).join('、')}`)
      for (const c of d.changed) lines.push(`改动 ${c.id}：${Object.entries(c.fields).map(([k, v]) => `${k} ${JSON.stringify(v.from)} → ${JSON.stringify(v.to)}`).join('；')}`)
      if (!d.added.length && !d.removed.length && !d.changed.length) lines.push('和它没有差异')
    }
    if (value.newIds?.length) lines.push(`新节点的 id：${value.newIds.join('、')}`)
    if (value.rewritten) lines.push(`引用会换：${value.rewritten.map((r) => `${r.id} ${r.from} → ${r.to}`).join('；')}`)
    return lines.join('\n')
  }
  if (value.ok) {
    const lines = [`已存：${value.ref}${value.candidate ? `（候选；当前版仍是 ${value.current}${value.revised ? `；顶替了修订前的候选 ${value.revised}` : ''}）` : ''}${value.created ? '' : '（库里已有完全相同的条目，没有新写）'}`]
    if (value.rewritten) lines.push(`引用已换：${value.rewritten.map((r) => `${r.id} ${r.from} → ${r.to}`).join('；')}`)
    if (value.patchedFrom) lines.push(`补丁打在 ${value.patchedFrom} 上${value.newIds?.length ? `；新节点：${value.newIds.join('、')}` : ''}`)
    if (value.from?.node) lines.push(`出处 ${value.from.node}：这次任务里执行 ${value.from.runs} 次，成功 ${value.from.successes} 次`)
    if (value.from?.draft) lines.push(`转正自 ${value.from.draft}`)
    if (value.keptLiterals) lines.push(`保留的字面量：${Object.keys(value.keptLiterals).join(', ')}`)
    if (value.pinnedOld) lines.push(`最新版还钉着它旧版的子树：${pinnedText(value.pinnedOld)}`)
    if (value.notice) lines.push(`提醒：${value.notice}`)
    return lines.join('\n')
  }
  if (value.errors) return `没有存：\n${value.errors.map((e) => `- ${e}`).join('\n')}\n请修正后重交（不计次数）。`
  return `没有存：${value.error}`
}
