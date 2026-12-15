# 仙徒侧接入契约（LAN Member Protocol v1）

> 版本：v1.0 · 2026-12-09
> 读者：实现仙徒客户端的同学（Android / iOS / 桌面临时成员）。
> 协议基准：`lan-formation-contract.md`（发现与准入）、`lan-task-dispatch.md`（任务与回合）。
> 本文只写**成员端要做什么**，不复述阵主内部实现。

---

## 0. 先读能力自述

入阵前先问一次阵主支持什么，不要按版本号猜：

```http
GET /lan/v1/meta
```

```json
{
  "ok": true,
  "meta": {
    "protocol": 1,
    "service": "biyou-lan-formation",
    "features": {
      "tasks": true, "approvals": true, "questions": true, "review": true,
      "merit": true, "history": true, "workspaceIsolation": true, "deadlines": true
    },
    "limits": {
      "capacity": 8, "lease_ttl_seconds": 30,
      "heartbeat_interval_seconds": 10, "max_body_bytes": 1000000
    },
    "agent_card": {
      "required": ["root"],
      "optional": ["skills", "tools", "models", "max_concurrency", "cultivation"],
      "roots": ["inner", "outer"],
      "cultivation": { "min": 1, "max": 9 }
    }
  }
}
```

**兼容规则**：未知字段忽略；`features` 里为 `false` 或缺失的能力不要调用对应端点。

---

## 1. 寻阵

UDP `4021`，发一行 JSON：

```json
{ "t": "discover", "v": 1 }
```

阵主回 `room` 报文（字段见发现契约）。客户端需要记住：`room_id`、`port`、`address`（响应来源 IP）、`mode`、`capacity`、`players`。

---

## 2. 入阵

```http
POST /lan/v1/join
Content-Type: application/json
```

```json
{
  "protocol": 1,
  "room_id": "<发现拿到的 room_id>",
  "passcode": "闭阵必填；开放阵省略",
  "device": {
    "device_id": "android-8f3a...",
    "name": "客厅的手机",
    "platform": "android",
    "app_version": "0.1.0"
  },
  "agent": {
    "root": "outer",
    "skills": ["chat", "ocr"],
    "tools": ["read_file"],
    "models": ["qwen3-1.7b"],
    "max_concurrency": 1,
    "cultivation": 2
  }
}
```

| 字段 | 说明 |
|---|---|
| `device_id` | 本机持久化，**重装后可变**；任务重派靠它认回同一台机器 |
| `agent.root` | `inner`（PC）或 `outer`（移动端），决定展示与默认角色 |
| `agent.skills` | 能接的神通；派差按它过滤 |
| `agent.tools` | 持有的法宝；`workspace` 类任务会校验 |
| `agent.max_concurrency` | 同时能接几个差事（默认 1） |
| `agent.cultivation` | 道行 1–9；**护道复核**要求 `cultivation ≥ 任务品阶` |

成功响应：

```json
{
  "ok": true,
  "member_id": "7b1c...",
  "session_token": "…只返回一次，安全保存…",
  "role": "outer",
  "room": { "room_id": "...", "name": "...", "players": 2, "capacity": 8 },
  "lease": { "ttl_seconds": 30, "heartbeat_interval_seconds": 10 }
}
```

失败见第 12 节错误码。

---

## 3. 心跳与租约

```http
POST /lan/v1/heartbeat
Authorization: Bearer <session_token>
```

每 `heartbeat_interval_seconds` 一次；`401 invalid_token` 表示会话失效，**停止轮询并回单机**。

租约过期（阵主标记 `offline`）只表示「联系不上」，不会重派你的任务；恢复心跳即可继续。

---

## 4. 收件箱（核心轮询）

```http
GET /lan/v1/tasks/inbox
Authorization: Bearer <session_token>
```

```json
{
  "ok": true,
  "member_id": "7b1c...",
  "generated_at": "2026-12-09T00:00:00Z",
  "assignments": [ { "assignment_id": "asg-…", "status": "offered", "ticket": { … } } ],
  "open": [ { "ticket_id": "tkt-…", "status": "pending", … } ],
  "reviews": [ { "ticket_id": "tkt-…", "status": "verifying", … } ]
}
```

| 数组 | 含义 | 客户端动作 |
|---|---|---|
| `assignments` | 指派给我的在途派差（`offered/accepted/running`），**带完整 task 快照** | `offered` → 领命并执行 |
| `open` | 我能认领的悬赏（已按神通/法宝/并发过滤） | 按策略 claim（可只接 `inference`） |
| `reviews` | 我作为复核人待审的护道任务 | 调 `/tasks/{id}/review`；桌面端已内置界面 |

建议轮询间隔 3 秒；同时保持 SSE（第 10 节）用于即时唤醒。

---

## 5. 领命与认领

```http
POST /lan/v1/assignments/{assignment_id}/accept
Authorization: Bearer <session_token>
```

幂等：已领过返回当前状态。

```http
POST /lan/v1/tasks/{ticket_id}/claim
Authorization: Bearer <session_token>
```

先到先得；不合格返回 `409 skills_unmatched` / `tools_unmatched` / `member_busy` / `ticket_needs_binding`。

---

## 6. 回禀

```http
POST /lan/v1/assignments/{assignment_id}/reports
Authorization: Bearer <session_token>
```

```json
{
  "seq": 1,
  "status": "progress",
  "summary": "write_file: src/login.tsx",
  "reason_code": null,
  "artifacts": ["branch:biyou/tkt-123"],
  "usage": { "steps": 3 }
}
```

| `status` | 含义 | 阵主反应 |
|---|---|---|
| `progress` | 进度 | 不唤醒，只更新看板 activity |
| `question` | 向阵眼提问 | 任务 `blocked`，看板出现「回答」 |
| `blocked` | 被阻塞 | 任务 `blocked` |
| `done` | 做完 | 任务 `reported`，等验收 |
| `usage`（可选） | token 用量与模型 | 阵主据此评估预算 |
| `failed` | 做不完（缺权限/环境起不来） | 任务 `reported`，验收落 `failed` |

规则：

- `seq` 缺省由服务端补 `last+1`；**同一 seq 重复提交幂等**（返回原回禀 + `duplicate:true`）；
- `seq` 小于已收到的最新值 → `409 report_seq_conflict`；
- 派差已结束（取消/重派）→ `409 report_after_terminal` / `assignment_superseded`；
- `done` 之后再报非终态 → `409 report_after_terminal`；
- 「做完了但结果不好」报 `done`，把问题写进 `summary`，不要报 `failed`。

---

## 7. 提问与回答

`status=question` 时：

```json
{ "status": "question", "summary": "用方案 A 还是 B？", "options": ["A", "B"] }
```

然后轮询：

```http
GET /lan/v1/assignments/{assignment_id}/question
```

```json
{ "ok": true, "question": { "text": "…", "options": ["A","B"], "answer": null } }
```

`answer` 变成字符串后继续执行。阵主回答后任务状态回到 `running`。

---

## 8. 逐次工具审批（可选能力）

需要危险操作授权时：

```http
POST /lan/v1/assignments/{assignment_id}/approvals
{ "tool": "shell", "reason": "执行迁移脚本" }
```

```json
{ "ok": true, "approval": { "approval_id": "apv-…", "status": "pending" } }
```

轮询：

```http
GET /lan/v1/assignments/{assignment_id}/approvals/{approval_id}
```

`status`：`pending` / `allowed` / `denied`。同一派差同时只允许一条待审批（`409 approval_pending`）。
也可订阅 SSE `approval.decided`，避免轮询。

**默认拒绝**：超时、查不到、任务取消，都按拒绝处理。

---

## 9. 作为复核人

```http
POST /lan/v1/tasks/{ticket_id}/review
Authorization: Bearer <session_token>
{ "decision": "accept", "note": "复核通过" }
```

- 只有 `reviews` 里出现的任务、且 `reviewer_member_id` 是自己才可调用；
- 受派人调用 → `403 reviewer_is_assignee`；非指定复核人 → `403 not_reviewer`；
- `accept` 结道果并记功德；`reject` 记 `guardian_rejected`。

---

## 10. SSE 事件

```http
GET /lan/v1/events
Authorization: Bearer <session_token>
Accept: text/event-stream
```

| event | 载荷 | 客户端动作 |
|---|---|---|
| `task.offered` | `{ticket_id, assignment_id, title, kind, source}` | 拉一次收件箱 |
| `task.open` | `{ticket_id, …}` | 拉一次收件箱（悬赏） |
| `task.canceled` | `{ticket_id, assignment_id, reason}` | **中止本地执行** |
| `approval.decided` | `{assignment_id, approval_id, status, note}` | 结束等待 |
| `question.answered` | `{ticket_id, assignment_id, answer}` | 结束等待 |
| `review.requested` | `{ticket_id, title, tier}` | 提示有人请你复核 |
| `member.*` / `room.closed` | 成员变化/散阵 | 散阵时回单机 |

事件只是通知，正文靠拉取；SSE 断开期间的事件不会补发。

---

## 11. 状态机（客户端）

```text
idle ──寻阵──▶ discovering ──选择──▶ joining ──200──▶ joined
joined ──心跳失败/401──▶ idle
joined ──member.kicked/room.closed──▶ idle
joined ──离阵──▶ leaving ──▶ idle
```

任务侧：

```text
offered ──accept──▶ accepted ──首个回禀──▶ running
running ──question/blocked──▶ blocked ──answer──▶ running
running ──done/failed──▶ reported（等服务端验收）
```

---

## 12. 错误码

| code | HTTP | 场景 |
|---|---|---|
| `invalid_token` | 401 | 会话失效，回单机 |
| `forbidden` | 403 | 操作别人的派差 / 不是复核人 / 受派人自审 |
| `invalid_request` | 400 | 字段非法、JSON 错误 |
| `ticket_not_found` / `assignment_not_found` | 404 | id 不存在 |
| `ticket_not_claimable` / `ticket_not_offerable` | 409 | 状态不允许 |
| `member_offline` / `skills_unmatched` / `tools_unmatched` / `member_busy` | 409 | 派差对象不合格 |
| `ticket_needs_binding` | 409 | `workspace` 任务只能由目标机器执行 |
| `assignment_not_active` / `assignment_superseded` | 409 | 派差已结束/被取代 |
| `report_seq_conflict` / `report_after_terminal` | 409 | 回禀序号/终态问题 |
| `approval_pending` / `approval_not_found` | 409/404 | 审批状态 |
| `ticket_not_awaiting_answer` | 409 | 没有待回答的问题 |
| `ticket_not_under_review` | 409 | 不在复核阶段 |
| `reviewer_is_assignee` / `not_reviewer` | 403 | 复核身份 |

---

## 13. 最小实现清单（Android 对照）

| 能力 | 最小实现 |
|---|---|
| 设备身份 | `device_id` 持久化（DataStore）；`cultivation` 可配置 |
| 传输 | OkHttp + 协程；SSE 用 `EventSource` 或流式读取 |
| 轮询 | 心跳按 `heartbeat_interval_seconds`；收件箱 3 秒 |
| 执行 | 本地推理任务只需实现 `inference`；`workspace` 任务返回 `failed`（没有文件权限） |
| 回禀 | 本地维护 `seq` 自增；`done/failed` 只发一次 |
| 取消 | 收到 `task.canceled` 立即中止并释放资源 |
| 提问 | 可先不做；不支持时不要发 `question` |

**不需要**实现：发现广播（只做寻阵）、任务板、功德、历史、复核——这些是阵主/观星台的职责。

---

## 14. 验收建议

1. 用 `/meta` 判断能力，再决定是否显示任务页；
2. 重复提交同一 `seq` 回禀应幂等；
3. 收到 `task.canceled` 后不再发 `done`；
4. 心跳断开 > 租约后恢复，任务仍应可继续（阵主不重派）；
5. 用 `workspace` 任务验证：本机没有目标目录时必须报 `failed`，不能假装成功。

---

## 参考

- [联阵协议](lan-formation-contract.md) · [任务与回合](lan-task-dispatch.md)
- 参考实现：`desktop/electron/lan-member/client.js`（Node，无框架）
