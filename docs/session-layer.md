# 会话层设计（Session Layer）

> 状态：PoC 已落地（2026-12-16）
> 决策：采用方案 B —— **dsh 降为引擎，会话层与领域层归碧游宫，统一走 ACP**。

---

## 1. 为什么

dsh 提供模型接入、工具循环、上下文压缩、权限、MCP、本地模型等「引擎」能力；
碧游宫真正要控制的是**会话体验**与**领域逻辑**（阵、任务、阵灵）。

把 dsh 当引擎、自己定义会话层，可以让下面四种形态共用同一套下游逻辑：

```text
客户端独立 agent      → 本地 dsh（ACP）
和外部一起（仙徒）    → 远端 dsh（ACP）
阵灵                  → 本地 dsh + formation_* 工具
未来其它 agent        → 任意 ACP 后端
```

差别只在「上游连的是谁」，会话、消息、审批、任务、功德都是同一套。

## 2. 分层

```text
UI（壳 / dsh Web / 未来移动端）
        │
SessionService（本仓库 electron/sessions）
        │  create / send / cancel / decide / close
Engine Adapter（ACP 客户端，复用 lan-member/acp-client.js）
        │  initialize → session/new → session/prompt
        └─ 本地 dsh --profile acp ｜ 远端仙徒 ｜ 外部 ACP agent
```

## 3. SessionService

文件：`desktop/electron/sessions/session-service.js`

```js
const service = new SessionService({ dataDir, engine: { command, args, env } })
const { session_id } = await service.createSession({ cwd, title })
service.on('session.update', ({ session_id, update }) => {})   // 流式文本 / 工具调用
service.on('session.approval', ({ session_id, approval }) => {}) // 等待人决定
service.decide(session_id, approval_id, allow)
await service.send(session_id, '你好')
service.cancel(session_id)
await service.close(session_id)
service.list() / service.get(session_id) / service.restore()
```

### 消息模型

```json
{ "id": "…", "role": "user|assistant|tool|approval", "text": "…", "at": "…" }
```

- 流式更新同时接受真实 ACP 的 `sessionUpdate` 与旧测试的 `type` 字段；
  `agent_message_chunk` 追加到当前 assistant 消息；
- `tool_call` / `tool_call_update` 记成 `tool` 消息；
- 审批决定记成 `approval` 消息，便于回看是谁放行的。

### 存储

```text
<userData>/sessions/<session_id>/session.json
```

`restore()` 只恢复历史（只读，不重启 ACP 进程）；单个文件损坏不影响其它会话。

## 4. 引擎参数

本地 dsh：

```js
{
  command: <pinned node>,
  args: [<dsh bin>, '--profile', 'acp', '--patch', credentialsPatch],
  env: { ...process.env, DSH_HOME: <隔离目录> },
}
```

远端成员复用同一结构，只是 `command/args` 换成远端启动方式（局域网 ACP）。

## 5. 迁移阶段

| 阶段 | 内容 | 状态 |
|---|---|---|
| S1 | SessionService + ACP 适配 + 本地 dsh PoC | ✅ |
| S2 | 壳内会话页（流式、审批条），dsh Web 暂留 | ✅ |
| S3 | 阵灵工具与人格挂进会话引擎（`@biyou/dsh-warden` + personaPrefix） | ✅ |
| S4 | MemberHost 的 AcpRunner 改为复用 SessionService 适配器 | ✅ |
| S5 | dsh Web 降为「控制台」，会话页成为默认首页 | ✅ |
| S5.1 | 观星台迁入壳（任务/功德/历史、派差与定夺） | ✅ |

## 6. 与现有模块的关系

- `lan-member/acp-client.js`：已是通用 ACP 客户端，会话层直接复用；
- `lan-member/acp-runner.js`：已改为复用 SessionService（S4），只保留任务语义
  （提示词、危险授权、进度节流、超时）与返回形状；
- `packages/biyou-warden`：阵灵工具（`formation_*`），web 与 acp 两个 profile 都挂；
  acp 侧用绝对入口路径 patch，避免依赖运行时才有的 `node_modules`；
- 任务协议、联阵协议不变。

## 7. 开放问题

1. 会话与「阵」的关系：一个阵一个默认会话，还是任意会话都能挂 formation 工具？（当前：壳内会话独立于阵）
2. 多引擎会话：同一会话中途换引擎（本地 ↔ 远端）是否允许？初版禁止。
3. 引擎进程生命周期：按会话常驻，还是空闲回收？
4. 审批超时：目前不自动放行，等 S2 UI 定策略。
