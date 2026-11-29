# 以往任务逐 tick 记录查询设计方案

> 状态：**第一稿，已实施**（2026-11-29）。审阅结论：决策点按建议执行（Q1 新工具、Q2 规划类回合不给、Q3 整理回合加 `task_search` / `task_get`、Q4 归档的查不到）。插件 404 条测试通过（新增 1 条）；只改插件和提示词，重启 DSH 生效。实施说明见 §7。
>
> 一句话：复盘和 `/bt curate` 整理时，能查**以往任务**的逐 tick 移动记录（不只是正在复盘的这一轮），用来核对以往任务里记下的判断；`task_get` 告诉 agent 哪条记录有逐 tick 记录。

## 1. 起因

平地路线题（2026-11-29）：任务 `…130716-2` 的复盘 c2 用一个时刻的读数（落地那一 tick 的 5.5 格/秒）断定"疾跑跳没有速度收益"，放弃了跳跃版候选。逐 tick 记录里那三段跳着跑的整段平均是 6.96 / 6.35 / 6.25 格/秒（疾跑 5.5–5.6）。

这种错误判断写进了任务历史（评估的问题、放弃候选的理由）。以后的复盘核对它时（`以往任务里待验证的问题`，可以核成 `wrong`），**拿不到那一轮的逐 tick 记录**：`bt_inspect what:"motion"` 只给正在复盘的这一轮。整理回合（`/bt curate`）更是一条任务记录都看不到，胶囊上挂的问题只能照单全收。

已经补了"放弃候选要用覆盖主要动作的实测"的复盘规则（`skills/review.md`）；这里补的是**核对以往判断时拿得到证据**。

## 2. 已核实的事实

| 事实 | 位置 |
|---|---|
| 逐 tick 记录由训练器写成 `runtime/training/motion/<taskId>.json`，只有陆地寻路训练场的轮次有 | `bridge.motionFile`（`src/llm/bridge.js` 1194 行），`training/trainer.js` |
| `bt_inspect what:"motion"` 只在复盘回合、只看复盘请求持有的那个任务 | `bridge.inspect` 1453–1458 行 |
| 查询本身（概览 / 按 tick 范围、列、速度、说明）在 `queryMotion`，和任务无关 | `src/bt/motion.js` |
| 复盘回合有 `task_search` / `task_get`；整理回合只有知识类工具（`command_docs`、`data_shapes`、`capsule_search`、`capsule_get`、事实工具）和 `capsule_retire`、`capsule_describe`、`bt_curate_done` | `bridge.js` 72–78 行 |
| `task_get` 在规划 / 执行中的任务里调用时记"参考过"（复盘时列出它的待验证问题）；整理回合里调用不记 | `noteHistoryView` 801 行 |
| 胶囊上挂的已知问题带出处任务 id（`notes.json` 的 `id` = `任务#序号`），`capsule_get` 里看得到 | `history/store.js`、`tools/knowledge.js` |
| 训练重置时，归档的任务的逐 tick 记录移进 `runtime/training/_archive-*`，不再在 `motion/` 里 | 本日的清理脚本 |

## 3. 设计

### M1　新工具 `task_motion`

- 参数：`taskId`（必填）、`from` / `to`（tick，可选）。查询规则、输出和 `bt_inspect what:"motion"` 完全一样（同一个 `queryMotion`：不给范围 = 概览，给范围 = 逐 tick 的行，一次最多 100 tick），输出上限同 motion（12000 字节）。
- 数据：`runtime/training/motion/<taskId>.json`。没有 → 说明原因（"这个任务没有逐 tick 记录：只有陆地寻路训练场的轮次有，归档了的也没有"）。
- `ms` 列：读得到那个任务的 `runtime/tasks/<taskId>/events.jsonl` 的 `task/start` 就从它起算（和那个任务的事件同一把尺子），读不到就按本轮训练开始起算，说明里写明是哪一种（`queryMotion` 已有两种说明）。
- 正在复盘的这一轮照样可以用 `task_motion` 查（等同 `bt_inspect what:"motion"`），`bt_inspect` 的 motion 不变。

### M2　哪些回合能用

- **复盘回合**：加进 `REFLECT_TOOLS`。
- **整理回合**：加进 `CURATE_TOOLS`，同时给整理回合加 `task_search`、`task_get`——胶囊上挂的问题、版本判断都写着出处任务，整理时要能看到那条任务记录，再查它的逐 tick 记录。整理回合里 `task_get` 不记"参考过"（现在就是这样）。
- 规划、展开、修复回合不加（见 Q2）。

### M3　`task_get` 写明有没有逐 tick 记录

任务记录的渲染里，有逐 tick 记录的加一行"逐 tick 移动记录：tick a–b，共 n 行（task_motion 查）"。不预先算任何统计（速度、段落），只告诉有没有、范围多大——查什么由 agent 决定。

### M4　提示词

- `skills/review.md` 核对以往问题那一条加半句："以往任务的逐 tick 记录用 `task_motion` 查"。
- 整理的提示词（`skills/curate.md`）加一句：判断胶囊上挂的问题、版本判断是否成立时，可以用 `task_get` 看出处任务、`task_motion` 查它的逐 tick 记录。

## 4. 决策点

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| Q1 | 用新工具还是扩展 `bt_inspect` | A. 新工具 `task_motion`<br>B. `bt_inspect what:"motion"` 加 `taskId` | **A**。`bt_inspect` 是"当前这个任务发生了什么"，整理回合没有当前任务，也不该有 `bt_inspect`；以往任务的证据和 `task_get` 归在一起（任务历史类工具） |
| Q2 | 规划 / 展开 / 修复回合给不给 | 不给 / 给 | **不给**。用户这次要的是复盘和整理；规划回合不能用 `bt_inspect`，以往任务的逐 tick 数据给规划，等于让规划自己做复盘的活，规划回合会变得更长（这一批规划已经 177–431 s）。以后有需要再开 |
| Q3 | 整理回合加不加 `task_search` / `task_get` | 加 / 只加 `task_motion` | **加**。只有 `task_motion` 时，整理只能从胶囊问题的 id 去查逐 tick，看不到那条任务的树和评估，判断不全 |
| Q4 | 归档了的任务 | 查不到 / 也能查 | **查不到**：归档就是不让 agent 再看到 |

## 5. 实施

| 步 | 内容 | 文件 |
|---|---|---|
| 1 | `bridge.taskMotion({ taskId, from, to })`：读文件、对齐 `task/start`、调 `queryMotion`；`bridge.motionSummaryOf(taskId)` 给 `task_get` 用 | `src/llm/bridge.js` |
| 2 | 工具 `task_motion`（任务历史工具里）；`task_get` 的渲染加一行 | `src/tools/history.js` |
| 3 | `REFLECT_TOOLS`、`CURATE_TOOLS` 加工具；整理回合加 `task_search`、`task_get` | `src/llm/bridge.js` |
| 4 | 提示词两处 | `prompts/skills/review.md`、`prompts/skills/curate.md` |
| 5 | 测试：复盘回合查以往任务、整理回合查、规划回合被拒、没有记录时的说明、`ms` 对齐、`task_get` 那一行；工具数的测试跟着改 | `test/` |

只改插件和提示词，重启 DSH 生效。

## 6. 验收

- 插件测试通过。
- 下一批训练里，复盘核对以往问题时能用 `task_motion` 查那一轮的逐 tick 记录；`/bt curate` 时能看任务记录、查逐 tick。

## 7. 实施说明（2026-11-29）

1. **`bridge`**（`src/llm/bridge.js`）：`taskMotion({ taskId, from, to })`（taskId 只收 `task-…` 形式，防止拼出别的路径）、`motionSummaryOf(taskId)`、`taskStartMsOf(taskId)`（读 `runtime/tasks/<taskId>/events.jsonl` 里第一条 `task/start`）。工具清单：`REFLECT_TOOLS` 加 `task_motion`；`CURATE_TOOLS` 加 `task_search`、`task_get`、`task_motion`；`task_motion` 进 `REVIEW_OR_CURATE_TOOLS`，别的回合调用由 guard 拒绝。
2. **工具**（`src/tools/history.js`）：`task_motion`，输出上限同 motion（12000 字节，超了提示缩小 tick 范围）；`task_get` 的结果带 `motion`（有逐 tick 记录时），渲染成一行"逐 tick 移动记录：tick a–b，共 n 行（复盘、整理回合用 task_motion 查）"。
3. **提示词**：`skills/review.md` 核对以往问题那一条末尾加"以往任务的逐 tick 移动记录用 `task_motion` 查"；`skills/curate.md` "能用的工具"加一条"看出处任务"。
4. **测试**：`test/reflect.test.js` 新增一条（对齐 `task/start`、读不到时按本轮算、没有记录、id 不合法、各回合的工具清单）；工具数 32→33、普通会话 29→30；`history.test.js` 里"整理回合不给 `task_search`"改成给；原 motion 测试里"复盘请求里没有逐 tick 移动记录"收窄到目录那一行（提示词里现在也提到逐 tick 记录）。
5. 同一天按用户的决定撤掉了任务 `…130716-2` 和它的复盘（`_scratch/undo-20261129-c2-jump.mjs`，备份在 `_scratch/backup-20261129-c2-jump/`）：跳跃版候选 `trees/walk.points-in-order@0d696600` 恢复成候选，c2 的潜行补走候选放弃，两条说明恢复成 c2 改之前的。
