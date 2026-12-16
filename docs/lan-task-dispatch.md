# 阵内任务派发（LAN Task Dispatch）

> 版本：v1.0 · 2026-12-03
> 范围：阵眼把师门任务派给**已经入阵**的仙徒，以及领命、回禀、验收。
> 不包含：联阵发现与准入（见 `lan-formation-contract.md`）、任务内容与道具（见 `agent-contract.md`）、
> 集群推理编排（见 `orchestration-contract.md`）。

---

## 一、边界与原则

1. **只派给已入阵成员**。阵眼不跨机建 worktree、不引入未入阵设备；任务对象里的 `member_id`
   就是 `agent_id`。
2. **写本地文件的任务只能落到文件所有者**。`workspace` 类任务必须带
   `execution.host_member_id`；派给别的成员一律拒绝，不降级改派。
3. **没有合格仙徒时进悬赏**（`pending`），不静默降阶。
4. **阵散不重派**；阵主进程退出即阵散，任务板随阵结束。

实现位置：`desktop/electron/lan-host/taskboard.js`（状态机）、`tasks-api.js`（HTTP）、
`http.js`（挂载）、`index.js`（宿主方法）。

---

## 二、对象

### 2.1 师门任务 `ticket`

| 字段 | 类型 | 说明 |
|---|---|---|
| `ticket_id` | string | `tkt-<hex>` |
| `title` / `goal` | string | 标题必填，目标可选 |
| `kind` | `inference` \| `workspace` | 纯推理 / 需要改本地文件 |
| `tier` | 1..8 | 品阶，缺省 3 |
| `risk` | `qingxiu`/`rushi`/`pozhen`/`chuandao` | 缺省 `qingxiu` |
| `execution.host_member_id` | string \| null | `workspace` 必填，且只允许该成员认领 |
| `execution.host_device_id` | string \| null | 创建时记下的设备；成员掉线重入阵会换 `member_id`，靠它仍认得出同一台机器 |
| `execution.workspace_mode` | `current` \| `isolated` | `current` 直接改原工作区；`isolated` 要求成员本机建 git worktree 副本 |
| `execution.danger` | boolean | 是否已由阵眼授权危险操作；默认 `false`，只有 `authorize` 能置真 |
| `execution.paths` | string[] | 目标路径，仅用于展示与后续冲突提示，不是锁 |
| `required_skills` / `required_tools` | string[] | 必须被仙徒自述覆盖 |
| `depends_on` | string[] | 前置师门任务；未完成时本任务停在 `blocked` |
| `mandate` | object | 师门令：范围、法宝、数据边界、预算、到期；创建时签发，不可修改 |
| `events` | array | 任务时间线（创建/派差/领命/回禀/授权/验收…），最多 50 条，视图取最近 30 条 |
| `status` | 见 2.3 | |
| `current_assignment_id` | string \| null | 在途派差；中断/放弃后置空，最近一次尝试仍可查 |
| `failure_count` | integer | 连续派差失败次数，达 3 熔断 |
| `revision` | integer | 每次状态变更 +1，供宿主 UI 做 CAS |
| `attention` / `next_action` | object | 由服务端算出的「要不要人管」，见 2.5 |

### 2.2 派差 `assignment`

一次尝试。重派/重试会生成新的 `assignment_id`，旧的那条保留为历史。

| 字段 | 说明 |
|---|---|
| `assignment_id` | `asg-<hex>`，回禀的身份凭据 |
| `status` | `offered → accepted → running → reported → settled`；异常：`abandoned` / `interrupted` |
| `liveness` | `live` \| `unverifiable`；租约过期只降这个，不改 `status` |
| `last_report_seq` | 回禀序号，严格递增 |
| `outcome` | `done` / `failed` / `abandoned` |
| `interrupt_reason` | `left` / `kicked` / `host_canceled` / `room_closed` |

### 2.3 状态机

```text
ticket：pending ──派差/认领──▶ offered ──领命──▶ accepted ──回禀──▶ running
                                                    │                │
                                                    └──question/blocked──▶ blocked
                                                                     │
                                        done / failed 回禀 ──────────▶ reported
                                                                     │
                                              验收 accept+done ──────▶ completed
                                              验收 reject/失败 ──────▶ failed
        pending|offered|accepted|running|blocked ──取消──▶ canceled
```

- `pending → reported` 的每一步都只由**服务端**推进；仙徒只能提交回禀。
- `reported` 的任务**不能取消**，只能验收：否则「做完了」和「取消了」会同时成立。
- 回禀 `progress` 不改变 `assignment.outcome`，只把状态推到 `running`。

### 2.4 回禀 `report`

```json
{ "seq": 3, "status": "done", "summary": "已修好登录页", "artifacts": ["patch"], "usage": { "steps": 4 } }
```

| `status` | 是否唤醒阵眼 | ticket 变化 |
|---|---|---|
| `progress` | **否**（普通进度不推进 `board.seq`；离开 `blocked` 例外） | `offered/accepted/blocked → running` |
| `question` | 是 | `→ blocked`，`attention=["input"]` |
| `blocked` | 是 | `→ blocked`，`attention=["interruption"]` |
| `done` | 是 | `→ reported`，等验收 |
| `failed` | 是 | `→ reported`，验收时落 `failed` |
| `reason_code` | — | 回禀可带稳定原因码；`needs_authorization` 表示等阵眼授权 |

`failed` 只表示**做不完**（没权限、环境起不来）。做完了但结论不好（测试发现 bug）仍然报 `done`，
把问题写进 `summary`——否则巡阵会反复重派一个已经跑完的任务。

**序号语义**：缺省自动补 `last+1`；等于 `last` 视为重复提交，返回已有回禀且 `duplicate: true`；
小于 `last` 返回 `409 report_seq_conflict`；非正整数返回 `400`。

### 2.3.1 依赖

`depends_on` 只允许引用**已经存在**的师门任务（创建时校验，天然无环）。

```text
创建时前置未完成 → ticket=blocked，last_reason_code=waiting_dependency
前置 completed    → 自动解锁：回到 pending，并优先回派给原定仙徒（desiredAssignee）
前置 failed/canceled/熔断/拒绝授权 → 下游连带 failed，result.decision=dependency_failed
```

- 等待依赖**不需要人处理**：`attention.categories = []`、`next_action.kind = "none"`。
- 依赖未满足时不能认领（`409 ticket_not_claimable`），也不能被定向派差。
- 依赖链只在「前序完成」时才向前推进；没有超时，也不会静默降级。
- 下游失败会进历史（`reason=dependency_failed`），便于复盘是哪里断的。

### 2.3.2 时间与预算

| 字段 | 强制方式 |
|---|---|
| `deadline_at` | 阵主每秒巡检：到点的任务中断在途派差、`failed / deadline_exceeded`、下游连坐失败；创建时拒绝过去时间 |
| `budget.max_wall_time_s` | 仙徒本机计时，到点调用执行器 `cancel()`，回禀 `failed`（墙钟上限），不依赖阵主在线 |
| `budget.max_input_tokens` / `max_output_tokens` | 执行器回传真实 token 用量后判定，`>= 100%` 记 `exceeded`，`>= 80%` 记 `warning` |
| `budget.max_cost` | 按 `<userData>/lan-prices.json` 的价格表计算；没有该 provider/model 的价目时记 `unknown`，不猜价格 |
| `mandate.expires_at` | 阵主巡检：到期中断派差、任务 `failed / mandate_expired`、下游连坐；派差/认领时也校验 |

- 截止时间只作用于执行阶段（`pending`/`offered`/`accepted`/`running`/`blocked`）；
  已回禀（`reported`/`verifying`）的任务不再被截止时间打断。
- 到点的在途派差会收到 `task.canceled`（`reason=deadline`），执行器按取消收口。
- `budget` 里的 token / 成本字段目前只记录、不强制；ACP 的 usage 事件不足以按任务计价。

#### 计价与预算状态

执行器（ACP）在 `session/prompt` 返回里带 `usage`：`totalTokens` / `inputTokens` / `outputTokens` /
`thoughtTokens` / `cachedReadTokens` / `cachedWriteTokens`，并带上模型路由（`provider/model`）。
回禀把这些原样带回，阵主按价格表评估：

```json
{
  "version": 1,
  "currency": "CNY",
  "prices": [
    { "provider": "deepseek-official", "model": "deepseek-v4-flash", "input": 0.000001, "output": 0.00001, "cache_read": 0.0000002 }
  ]
}
```

- 成本 = `(input - cacheRead) × input价 + cacheRead × cache_read价 + output × output价`；
  没给 `cache_read` 时按 `input` 价计，不会凭空打折。
- 任务视图新增 `events`（时间线）与 `usage` / `budget_status: {status, ratio, checks, cost, currency}`；
  `status` 为 `ok` / `warning` / `exceeded` / `unknown`。
- 预算超限**不自动拒绝**：任务照常进入 `reported`，由阵眼验收时决定接受还是驳回；
  看板会显示「预算超限」。
- 价格表缺失或 provider/model 不在表里 → `unknown`，`max_cost` 不做判定（避免用错价格）。

#### 师门令（mandate）

创建任务时同时签发一份**不可变**授权快照：

```json
{
  "mandate_id": "mdt-…",
  "scope": {
    "tier_max": 4, "risk_max": "rushi",
    "skills": ["chat"], "tools": ["write_file"],
    "data_boundary": { "paths": ["/tmp/proj"], "network": ["lan"], "external_send": false }
  },
  "budget": { "max_wall_time_s": 600 },
  "issued_by": "router",
  "issued_at": "…",
  "expires_at": "…"
}
```

- 范围从任务本身派生（品阶/风险/神通/法宝/路径），不另外填写，避免两处不一致。
- 默认 24 小时到期；可用 `mandate.expires_at` 指定（必须是未来时间，否则 `400 invalid_mandate`）。
- **不可修改**：扩大范围只能新建任务与新的师门令。
- 派差/认领时校验未过期（`409 mandate_expired`）；巡检到点则收口为 `failed / mandate_expired`，
  历史记录保留 `mandate_id` 以便审计。
- 任务板归档恢复时会**重新签发**一份 24 小时师门令，旧令不跨阵复用。

### 2.4.1 护道复核

洪/荒阶（`tier ≥ 7`）或 `risk` 为 `pozhen` / `chuandao` 的任务，验收要过两关：

```text
reported --verify accept--> verifying（初验通过，不入功德、不归档）
verifying --verify accept--> completed（护道复核通过，结道果、入功德）
reported|verifying --verify reject--> failed（护道阶段驳回记 guardian_rejected）
```

- 只有 `verifying` 的第二次 `accept` 才算复核通过；普通任务仍一步到 `completed`。
- **复核人身份**：创建时可用 `reviewer_member_id` 指定；未指定则自动挑「在阵、非受派人、道行 ≥ 品阶」的
  仙徒；挑不到时 `review_error=no_reviewer`，由阵主以长老身份复核。
- 成员复核走 `POST /lan/v1/tasks/{id}/review`（成员令牌）：受派人返回 `403 reviewer_is_assignee`，
  非指定复核人返回 `403 not_reviewer`；复核结果记入历史 `reviewer: {kind:'member'|'host', member_id, member_name}`。
- 复核人会在收件箱 `reviews` 里看到待复核任务；桌面端的「入阵」页已提供复核界面。
- `verifying` 任务不能被取消，`attention=["approval"]`、`next_action="verify"`。
- 历史记录的 `reason` 区分 `verified` / `verified_guarded` / `guardian_rejected`，
  `result.stage` 区分初验与复核。

### 2.5 注意力（观星台排序依据）

`attention.categories` 取值：`approval`（等验收）、`input`（仙徒在提问）、
`interruption`（被阻塞）、`failure`（失败/熔断）、`unverifiable`（联系不上或存活不可验证）。
`requires_action` 为真即在等人。

`next_action.kind`：`offer`（待派/悬赏）、`answer`（要回答）、`verify`（要验收）、
`inspect`（在跑，只能看）、`none`。

---

## 三、HTTP 端点

沿用联阵鉴权：阵主 `X-Biyou-Host-Token` + 仅回环；仙徒 `Authorization: Bearer <session_token>`。

| 方法 | 路径 | 谁调 | 说明 |
|---|---|---|---|
| POST | `/lan/v1/tasks` | 阵主 | 创建；带 `assign_to` 即定向派差，否则进悬赏。`201` |
| GET | `/lan/v1/board` | 阵主 | 全量快照：`counts` / `members` / `tickets` |
| GET | `/lan/v1/tasks/inbox` | 仙徒 | 指派给我的在途派差 + 我能认领的悬赏 |
| POST | `/lan/v1/tasks/{id}/claim` | 仙徒 | 悬赏认领（先到先得） |
| POST | `/lan/v1/tasks/{id}/cancel` | 阵主 | 取消；在途派差转 `interrupted` |
| POST | `/lan/v1/tasks/{id}/verify` | 阵主 | `{decision: accept\|reject, note?, expected_revision?}` |
| POST | `/lan/v1/tasks/{id}/authorize` | 阵主 | `{allow: boolean, note?}`：危险操作定夺 |
| GET | `/lan/v1/tasks/{id}/reports` | 阵主 | 该任务全部回禀（跨尝试，按时间） |
| GET | `/lan/v1/merit` | 阵主 | 功德账本与功德榜 |
| GET | `/lan/v1/history` | 阵主 | 终态任务与回禀（复盘用） |
| POST | `/lan/v1/assignments/{id}/accept` | 仙徒 | 领命，幂等 |
| POST | `/lan/v1/assignments/{id}/reports` | 仙徒 | 回禀 |
| POST | `/lan/v1/assignments/{id}/abandon` | 仙徒 | 主动放弃（计入失败） |
| POST | `/lan/v1/assignments/{id}/approvals` | 仙徒 | 请求一次工具审批 `{tool, reason}` |
| GET | `/lan/v1/assignments/{id}/question` | 仙徒 | 读取当前提问与回答 |
| POST | `/lan/v1/tasks/{id}/answer` | 阵主 | 回答仙徒的提问 `{answer}` |
| POST | `/lan/v1/tasks/{id}/review` | 仙徒（复核人） | 护道复核 `{decision, note?}` |
| GET | `/lan/v1/assignments/{id}/approvals/{approval_id}` | 仙徒 | 轮询审批结果 |
| POST | `/lan/v1/tasks/{id}/approvals/{approval_id}` | 阵主 | 决定审批 `{allow, note?}` |

### 3.1 创建请求

```json
{
  "title": "修复登录页样式错位",
  "goal": "让 375px 宽度下不再溢出",
  "kind": "workspace",
  "tier": 3,
  "risk": "rushi",
  "execution": { "host_member_id": "7b1c…", "workspace_mode": "current", "paths": ["/Users/me/proj/src"] },
  "required_tools": ["write_file"],
  "assign_to": "7b1c…"
}
```

定向对象不合格时**不报错也不改派**：任务以 `pending` 落库，响应带 `assign_error`
（`member_offline` / `ticket_needs_binding` / `skills_unmatched` / `tools_unmatched` / `member_busy`）。

### 3.2 错误码

| code | HTTP | 场景 |
|---|---|---|
| `forbidden` | 403 | 阵主接口非回环 / 仙徒操作别人的派差 |
| `invalid_token` | 401 | 会话失效 |
| `invalid_request` | 400 | 字段非法（含 `seq` 非正整数） |
| `ticket_needs_binding` | 400 | `workspace` 任务没给 `host_member_id` |
| `member_not_found` | 400 | `workspace` 任务绑定的成员不在当前阵中 |
| `ticket_not_found` / `assignment_not_found` | 404 | |
| `ticket_not_offerable` / `ticket_not_claimable` | 409 | 状态不允许派差/认领 |
| `ticket_not_cancelable` / `ticket_not_verifiable` | 409 | 状态不允许取消/验收 |
| `member_offline` / `skills_unmatched` / `tools_unmatched` / `member_busy` | 409 | 派差对象不合格 |
| `assignment_not_active` | 409 | 派差已结束 |
| `assignment_superseded` | 409 | 已被新派差取代 |
| `report_seq_conflict` | 409 | 序号乱序 |
| `report_after_terminal` | 409 | 已结束的派差继续回禀 |

---

## 四、不变量

1. **租约过期 ≠ 进程已停**。成员 `offline` 只把在途派差的 `liveness` 降为 `unverifiable`，
   **不重派**——手机锁屏 30 秒就重派会让两个 agent 同时改同一份文件。只有
   `member.left` / `member.kicked` / `assignment.abandon` 才允许回收重派。
2. **回禀只对在途派差生效**。取消或重派后旧派差的回禀返回 `409`。
3. **熔断**：同一任务连续 3 次派差失败（放弃/中断）→ `failed` + `circuit_broken`，不再自动重试；
   仙徒自己报的 `failed` 不计入这个次数。
4. **进度不唤醒**：`progress` 回禀不推进 `board.seq`，宿主不会被普通进度刷屏。
5. **护道复核**：洪/荒阶与破阵、传道任务必须在 `verifying` 阶段再确认一次才结道果；
   初验通过不算完成，也不提前入功德。
6. **危险操作默认不执行**：`pozhen` / `chuandao` 或带 `shell` / `restart_service` / `external_send` 的任务，
   必须先由阵眼 `authorize`；授权前执行器不会启动。
7. **隔离就真的隔离**：`isolated` 在成员本机建 worktree；建不出来就失败，不偷偷改原工作区。
8. **依赖只引用前序**：`depends_on` 创建时校验存在性；前置完成自动放行，前置失败连坐失败。
9. **到点即收口**：`deadline_at` 由阵主巡检强制，`max_wall_time_s` 由仙徒本机强制；
   超时任务失败并进历史，不会悄悄继续跑。
10. **师门令不可变**：范围在创建时签发，到期即失效；扩大范围只能新建任务。
11. **写操作有归属**：`workspace` 任务只能绑定当前阵内的成员（不存在的 id 直接拒绝）；
   属主靠 `member_id` 或 `host_device_id` 命中，掉线重入阵换 `member_id` 后仍能接回自己的任务。
   扩容只能新开任务。

---

## 五、SSE 事件

沿用 `GET /lan/v1/events`，只是新增类型；事件只带 id，正文靠拉取。

| event | 投递对象 | 说明 |
|---|---|---|
| `task.offered` | 目标仙徒 | 有派差给你（定向或认领成功） |
| `task.open` | 全阵 | 出现可认领的悬赏 |
| `task.canceled` | 被取消的仙徒 | 阵主取消 |
| `approval.decided` | 请求审批的仙徒 | 阵眼已决定那条工具审批 `{assignment_id, approval_id, status, note}` |

`board` 全量快照通过 `GET /lan/v1/board` 拉取；阵主侧的状态栏由 `FormationHost.snapshot().board`
（`seq` / `counts` / `needs_action`）驱动，不逐条推送。dsh 插件的观星台打开时每 2 秒拉一次看板，
因为 `progress` 不推事件。

### 5.1 数据通道

观星台在 dsh 插件里，拿不到 Electron IPC，所以走三层：

```text
dsh 页面 → 同源 /api/biyou-lan/{state,action}（插件 Host half）
        → loopback http://127.0.0.1:<port>（Electron 主进程 lan-bridge.js）
        → FormationHost 的 board/task 方法
```

- 桥每次启动生成新令牌，写 `<userData>/lan-bridge.json`（0600）；令牌只留在插件 Host 进程，不下发页面。
- 桥只绑回环、只认白名单动作（`board`/`createTask`/`cancelTask`/`verifyTask`/`authorizeTask`/
  `decideApproval`/`taskReports`/`restoreBoard`）。
- 插件 Host 的同源路由复用 dsh 的 `connection.requestRejection` 栅栏，请求体上限 256KB。

---

## 六、与既有契约的关系

| 契约 | 负责 |
|---|---|
| 本文件 | 阵内派发、认领、回禀、验收、熔断 |
| `lan-formation-contract.md` | 发现、入阵、心跳、租约、踢人、散阵、SSE |
| `agent-contract.md` | 仙箓/师门令/因果簿的完整字段与 `/agent/v1/*` 目标形态 |
| `orchestration-contract.md` | 一次请求如何拆步骤、经 NewAPI 在节点上推理并聚合 |
| [lan-member-protocol.md](./lan-member-protocol.md) | 仙徒客户端（Android/iOS）接入清单与错误码 |

当前实现是 `agent-contract.md` 的**子集**：只落地 ticket / assignment / report 与 `attention`，
师门令（`mandate`）、功德入账、`/agent/v1/*` 命名空间尚未接线。

---

## 七、仙徒侧：入阵与执行

实现在 `desktop/electron/lan-member/`：`client.js`（协议）、`runner.js`（执行）、`index.js`（宿主）。

### 7.1 入阵客户端

- 寻阵：向 UDP `4021` 发 `{"t":"discover","v":1}`，收 `room` 报文；结果带来源地址，直接用于入阵。
- 入阵：`POST /lan/v1/join`，带上 `device` 与 `agent` 能力自述；拿到 `member_id` + `session_token`。
- 心跳：按租约间隔续租；401 视为会话失效，停止轮询与执行。
- 收件箱：`GET /lan/v1/tasks/inbox`，**每个派差附带完整 task 快照**（标题、目标、工作区路径），
  否则仙徒只知道 `assignment_id`、没法执行。
- SSE：`task.canceled` → 中止执行器；`member.kicked` / `room.closed` → 停轮询、回未入阵。
- 设备标识持久化在 `<userData>/lan-member.json`：成员重入阵会换 `member_id`，靠 `device_id` 认回任务。

### 7.2 执行器

用 dsh 自带的一次性任务模式：

```text
dsh --profile headless --json     --permission-mode workspace-write --approval-policy never     "<任务提示词>"
```

- `--json` 的按行事件（`session` / `status` / `tool_call` / `text` / `final`）直接映射成进度回禀，
  `final.text` 作为回禀正文；工具名进看板的 activity。
- `permission-mode=workspace-write` + `approval-policy=never`：工作区内可以改文件，
  需要审批的危险动作确定性拒绝——无人值守不会卡在审批上。
- 工作目录：`workspace` 类任务用 `execution.paths[0]`（必须是本机存在的目录，否则**如实报失败**，不启动执行器）；
  `inference` 类任务用 `<userData>/lan-member-scratch`，不往用户工作区里写。
- 撤销：`task.canceled` → `SIGTERM`，5 秒后 `SIGKILL`；结果标记 `cancelled`，不再回禀终态。
- 遗留派差：进程重启后，收件箱里仍是 `accepted` / `running` 的派差一律回禀 `failed`
  （「执行器重启，无法确认上一次执行的状态」），不假装还在跑。

**凭据**：headless profile 默认关掉凭据服务，不读 GUI 登录态。执行器第一次入阵时会在
`<userData>/dsh/headless-credentials.patch.yml` 写一层 patch，并用 `dsh --patch <file>` 启动：

```yaml
- id: credentials
  disabled: false
- id: authorization
  disabled: false
- id: deepseek-account
  disabled: false
```

这样执行器复用 GUI 已保存的凭据（`--dump-config` 可确认 `credentials.disabled: false`）。
没有 GUI 登录态时仍可回退到环境变量 `DEEPSEEK_API_KEY` 或工作目录 / `$DSH_HOME` 的 `.env`；
两者都没有时 dsh 自身返回 `MISSING_CREDENTIAL`，执行器原样回禀。

### 7.3 危险操作闸

执行器默认只拿到 `workspace-write` 沙箱：工作区内可改文件，需要审批的动作一律拒绝。
当任务满足以下任一条件时，改走「先定夺、再执行」：

- `risk` 是 `pozhen`（破阵）或 `chuandao`（传道）；
- `required_tools` 里出现 `shell` / `restart_service` / `external_send`；
- `execution.danger` 仍为 `false`。

流程：

```text
仙徒领命 → 判定需要授权 → 回禀 blocked + reason_code=needs_authorization
  → ticket=blocked，attention=["approval"]，next_action=authorize
  → 观星台点「授权」：POST /tasks/{id}/authorize {allow:true}
       execution.danger=true，任务回到悬赏并优先回派给原机器
  → 仙徒重新领命；ACP 执行器对之后的权限请求自动放行（headless 回退时用 danger-full-access）
点「拒绝」：ticket=failed，result.decision=authorization_denied，执行器从未启动
```

- 「授权」是一次性、任务级的：只对这一个 ticket 生效，不改全局策略。
- 只有 `blocked` 且 `last_reason_code=needs_authorization` 的任务能走 `authorize`，
  防止它变成改任何状态的后门（否则 `409 ticket_not_awaiting_authorization`）。
- 这是**任务级闸门**，不是逐次工具审批：一次授权后，该任务内的危险动作都会执行。
  逐次审批需要客户端与 dsh 的 ACP 通道（`session/request_permission`）对接，属于后续工作。

### 7.4 逐次工具审批

任务级授权只管「这个任务允许危险操作」；一次任务里到底哪条命令能跑，由 ACP 的
`session/request_permission` 逐条问：

```text
ACP 请求授权
  → 仙徒 POST /assignments/{id}/approvals {tool, reason}
  → 观星台看到待审批（attention=["approval"]），点「允许一次 / 拒绝」
  → 阵主 POST /tasks/{ticket_id}/approvals/{approval_id} {allow}
  → 阵主把 approval.decided 推到仙徒的 SSE，仙徒应答 ACP
```

- **一次性**：每条请求单独决定，`allow-once` 只对该次调用有效。
- **默认拒绝**：没有处理者、超时（10 分钟）、查询失败、任务被取消，一律按拒绝关闭。
- `execution.danger=true` 的任务不再打扰阵眼，直接自动放行（阵眼已经在任务级做过定夺）。
- 同一派差同时只允许一条待审批请求（`409 approval_pending`）。
- 决定走 SSE 推送（`approval.decided`），仙徒收到即应答；SSE 断开时每 3 秒兜底查一次，
  所以断线不会把任务永远挂住。
- ACP 执行器与桌面 `dsh web` 共用一个 `DSH_HOME`（已验证可并发运行，互不影响）。

### 7.5 隔离工作区（git worktree）

`workspace_mode=isolated` 时，执行器不是简单换个目录，而是在**成员本机**建一份副本：

```text
git -C <目标路径> rev-parse --show-toplevel        # 确认是 git 仓库
git -C <repo> worktree add -b biyou/<ticket> \
    <userData>/lan-worktrees/<ticket> HEAD
```

- 执行器的工作目录是副本，**原工作区不会被改动**（测试里会断言 `git status` 仍干净）。
- 分支名 `biyou/<ticket_id>`，副本留在 `<userData>/lan-worktrees/` 供阵眼检查或合并；
  回禀的 `artifacts` 带 `worktree:<路径>` 与 `branch:<分支>`。
- 目标不是 git 仓库、或 worktree 创建失败时，**如实报失败**，绝不回落到原目录执行。
- 与 Orca 的差别：Orca 由协调者跨机建 worktree；这里由成员在本机建，因为阵眼没有远端执行权。

### 7.6 提问通道（MCP `ask_shifu`）

ACP 只转发权限请求，不转发 `ask_user_question`；所以执行器在 `session/new` 里给 dsh 挂一个
本机 stdio MCP 工具：

```text
agent --tools/call--> ask_shifu {question}
  → POST /lan/v1/assignments/{id}/reports {status:"question", summary: question}
  → ticket=blocked，attention=["input"]，next_action="answer"
  → 观星台点「回答」，POST /lan/v1/tasks/{id}/answer {answer}
  → ticket 回到 running，工具轮询 GET /assignments/{id}/question 拿到答案并返回给 agent
```

- 凭据（联阵地址、成员令牌、assignment id）只通过 MCP 子进程的环境变量传递，不进页面、不写日志。
- 提问等待上限 10 分钟；超时、联阵不可达、参数为空都返回 `isError`，不会把 agent 挂死。
- 提示词会明确要求「缺少信息或有多个方案时调用 ask_shifu，不要自己猜」。
- 回退执行器（`BIYOU_MEMBER_RUNNER=headless`）没有 MCP，提问能力不可用。

### 7.7 跨阵接回

```http
GET  /lan/v1/board/export        # 阵主：导出当前任务板快照
POST /lan/v1/board/import        # 阵主：导入另一阵的快照
# body: { "board": <snapshot>, "strategy": "skip" | "overwrite" }
# 返回: { "restored": n, "skipped": [ticket_id], "conflicts": [{ticket_id, reason}] }
```

**冲突策略**：

- `skip`（默认）：已有同 id 的任务保持不动，计进 `skipped`；
- `overwrite`：只替换 `pending` / `blocked` 且没有在途派差的任务；
  进行中的任务（`offered`/`accepted`/`running`/`reported`/`verifying`）**不会被覆盖**，
  计进 `conflicts`，原因 `ticket_active`。

- 成员 id 是阵内局部的，导入后 **workspace 任务按 `device_id` 重新绑定**；
- 目标设备还没入阵时先留空（`host_member_id = null`），任务停在 `pending`，
  等该设备入阵时自动绑定并回到悬赏；
- 别的设备认领 workspace 任务仍返回 `409 ticket_needs_binding`；
- 导入会重新签发 24 小时师门令，旧令不跨阵复用；
- 导入不改变源阵的任何东西（快照是拷贝，源阵需要自己继续或清理）。

---

## 八、落盘与归档

- 变更后 300ms 防抖，原子写 `<userData>/lan-board.json`（临时文件 + rename）；散阵时立即刷一次。
- **只存未终态任务**：`completed` / `failed` / `canceled` 不入档，回禀历史也不落盘。
- 快照带 `room.name` 与 `saved_at`，用来在开阵时告诉用户「这是哪个阵留下的」。

### 开阵时的归档流程

开阵不再默默继承上次任务——不同阵混在一起会让派差错人、错机器：

```text
开阵 → 发现上次还有未完成任务
  → 把 lan-board.json 移到 lan-board-archive/board-<时间>.json（不可变归档）
  → 快照里给出 boardRestore: {name, saved_at, count}
  → 用户点「继续」：importState 接回当前阵，任务置 pending
  → 用户点「丢弃」：只清引用，归档文件保留，可手动找回
```

- 未做决定前，当前阵的任务板是空的；新任务照常写入新的 `lan-board.json`。
- 接回时在途派差与 `failure_count` 清零；`workspace` 任务靠 `host_device_id` 重新对上那台机器。
- 存档损坏或版本不认识时整体忽略并记日志，不阻断开阵。

## 九、功德入账

验收通过才记功德——回禀、交接、口头完成都不入账（对应 R9）。

- 记分：`功德 = 品阶 + 风险加成`，加成 清修 0 / 入世 1 / 破阵 2 / 传道 3。
  规则集中在 `taskboard.js` 的 `meritPoints()`，换算法只改一处。
- 触发点：`verify` 且 `decision=accept` 且回禀结论是 `done`；驳回或失败不入账。
  需要护道的任务只有在**复核通过**那一次才入账。
- 记录：`{merit_id, ticket_id, title, member_id, member_name, tier, risk, points, verified_at}`，
  最多保留 500 条。
- 持久化：`<userData>/lan-merit.json`（`{version:1, saved_at, records}`，原子写）。
  **与任务板分开**：任务板只留未完成任务，功德是跨阵累计，新阵照样能读到。
- 查询：`GET /lan/v1/merit?limit=100`（阵主）→ `{total, records, members}`；
  `members` 是按仙徒汇总的功德榜。

## 十、任务历史

终态任务会归档一份可复盘的快照，和功德账本互补：功德只记分数，历史记证据。

- 触发点：验收（`verified`）、取消（`canceled`）、拒绝危险授权（`authorization_denied`）、
  熔断（`circuit_broken`）。同一条任务只归档一次。
- 记录内容：任务快照（标题/目标/类型/品阶/风险）、终态与 `result`、受派人、尝试次数、
  起止时间、**各次尝试的回禀**（最多 50 条）、入账功德。
- 持久化：`<userData>/lan-history.json`（`{version:1, saved_at, records}`，原子写），
  最多 200 条，跨阵保留；与任务板（只留未完成）互不影响。
- 查询：`GET /lan/v1/history?limit=50`（阵主）→ `{records}`，按结束时间倒序。
- 界面：观星台「历史」标签，展开一条可见完整回禀。

## 十一、未实现（后续）

- 移动端执行器：`inference` 类任务需要 Android 客户端拉收件箱并驱动本地节点。
- 师门令与香火预算校验（护道复核已实现）。

