# 恢复请求 {{requestId}}（任务 {{taskId}}，树 v{{version}}）

任务：{{taskGoal}}

任务树被快树打断过，快树认出了局面但**没有处理成功**（目录里有它的错误原文）。任务树现在挂起，等你决定怎么继续。

## 目录

```text
{{directory}}
```

目录只列出有哪些东西可看，内容用 `bt_inspect` 取（`what` 与参数见工具说明）。看哪些、看多少由你决定。
会话里有 `run_code` 时，可以在程序里用出错时的输入（`bt_inspect` 取）重跑出错的代码，确认改对了再交补丁。

以往做过的同类任务用 `task_search` 查，`task_get` 看它的树、成本画像和复盘时记下的问题。以往从 MC 源码确认过的游戏机制存在事实库里（每条带源码引用）：确认机制先用 `fact_search` 查，库里没有再查源码。

## 当前树

```text
{{tree}}
```

{{candidates}}本任务的代码草稿：{{drafts}}

请按下面的「慢树恢复」决定怎么继续，用 `bt_submit_patch` 提交（`requestId: "{{requestId}}"`；`ops: []` = 原树继续），或用 `bt_abort_task` 放弃。不合法时工具会返回逐条错误，请在本回合内修正后重交；同一请求最多 {{maxAttempts}} 次。

{{skill}}
