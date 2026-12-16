/**
 * 会话服务：碧游宫自己的会话层，引擎通过 ACP 接入。
 *
 * 本地 dsh、远端仙徒、未来的外部 agent 都只是不同的 ACP 后端；
 * 会话、消息、审批与持久化归这里，UI 只跟本服务打交道。
 *
 * 引擎配置：{ command, args, env, cwd? }
 */
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AcpClient } from '../lan-member/acp-client.js'

const MAX_MESSAGES = 2_000

/** session/new 的 model 选项：currentValue 是 JSON 字符串 `["provider","model"]`。 */
export function modelFromConfigOptions(configOptions) {
  const option = (configOptions ?? []).find((item) => item?.id === 'model')
  if (!option || typeof option.currentValue !== 'string') return null
  try {
    const parsed = JSON.parse(option.currentValue)
    if (Array.isArray(parsed) && parsed.length >= 2) {
      return { provider: String(parsed[0]), model: String(parsed[1]) }
    }
  } catch {
    return null
  }
  return null
}

function writeJson(file, value) {
  mkdirSync(join(file, '..'), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(temp, file)
}

export class SessionService extends EventEmitter {
  constructor({ dataDir, engine = null, logger = () => {}, clock = () => Date.now() }) {
    super()
    this.dataDir = dataDir
    this.engine = engine
    this.logger = logger
    this.clock = clock
    this.sessions = new Map()
    this.saveTimers = new Map()
  }

  /** 仅会话数据的目录；没有 dataDir 时退化为内存态。 */
  #dir(sessionId) {
    return this.dataDir ? join(this.dataDir, 'sessions', sessionId) : null
  }

  #summary(session) {
    return {
      session_id: session.id,
      engine_session_id: session.engineSessionId,
      title: session.title,
      cwd: session.cwd,
      model: session.model ?? null,
      closed: session.closed,
      messages: session.messages.length,
      usage: session.usage,
      created_at: session.createdAt,
      updated_at: session.updatedAt,
    }
  }

  list() {
    return [...this.sessions.values()]
      .map((session) => this.#summary(session))
      .sort((left, right) => String(right.updated_at).localeCompare(String(left.updated_at)))
  }

  get(sessionId) {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    return { ...this.#summary(session), messages: session.messages.slice(-MAX_MESSAGES) }
  }

  #require(sessionId) {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`会话不存在：${sessionId}`)
    if (session.closed) throw new Error(`会话已关闭：${sessionId}`)
    return session
  }

  #persistSoon(session) {
    if (!this.dataDir) return
    const existing = this.saveTimers.get(session.id)
    if (existing) return
    const timer = setTimeout(() => {
      this.saveTimers.delete(session.id)
      this.#persist(session)
    }, 300)
    timer.unref?.()
    this.saveTimers.set(session.id, timer)
  }

  #persist(session) {
    const dir = this.#dir(session.id)
    if (!dir) return
    try {
      writeJson(join(dir, 'session.json'), {
        version: 1,
        session_id: session.id,
        title: session.title,
        cwd: session.cwd,
        engine_session_id: session.engineSessionId,
        model: session.model,
        usage: session.usage,
        created_at: session.createdAt,
        updated_at: session.updatedAt,
        messages: session.messages.slice(-MAX_MESSAGES),
      })
    } catch (error) {
      this.logger(`[session] 落盘失败：${error.message}`)
    }
  }

  /** 从磁盘恢复历史会话（不恢复 ACP 进程，恢复后只读）。 */
  restore() {
    if (!this.dataDir) return 0
    const root = join(this.dataDir, 'sessions')
    let entries = []
    try {
      entries = readdirSync(root)
    } catch {
      return 0
    }
    let count = 0
    for (const entry of entries) {
      try {
        const raw = JSON.parse(readFileSync(join(root, entry, 'session.json'), 'utf8'))
        if (raw?.version !== 1 || typeof raw.session_id !== 'string') continue
        if (this.sessions.has(raw.session_id)) continue
        this.sessions.set(raw.session_id, {
          id: raw.session_id,
          title: typeof raw.title === 'string' ? raw.title : '历史会话',
          cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
          engineSessionId: raw.engine_session_id ?? null,
          model: raw.model ?? null,
          usage: raw.usage ?? null,
          createdAt: raw.created_at ?? new Date(0).toISOString(),
          updatedAt: raw.updated_at ?? new Date(0).toISOString(),
          messages: Array.isArray(raw.messages) ? raw.messages : [],
          pendingApprovals: new Map(),
          client: null,
          closed: true,
          currentAssistant: null,
        })
        count += 1
      } catch {
        /* 单个会话损坏不影响其它 */
      }
    }
    return count
  }

  async createSession({ cwd = process.cwd(), title = '新会话', mcpServers = [] } = {}) {
    if (!this.engine?.command) throw new Error('没有配置会话引擎')
    const client = new AcpClient({
      command: this.engine.command,
      args: this.engine.args ?? [],
      env: this.engine.env ?? process.env,
      cwd: this.engine.cwd ?? cwd,
      logger: this.logger,
      ...(this.engine.spawnImpl ? { spawnImpl: this.engine.spawnImpl } : {}),
    })
    client.start()
    await client.initialize({ clientName: 'biyou-client', clientVersion: '0.1.0' })
    const created = await client.newSession(cwd, mcpServers)
    if (!created?.sessionId) {
      client.kill()
      throw new Error('引擎没有返回 sessionId')
    }

    const session = {
      id: randomUUID(),
      engineSessionId: created.sessionId,
      model: modelFromConfigOptions(created.configOptions),
      title,
      cwd,
      createdAt: new Date(this.clock()).toISOString(),
      updatedAt: new Date(this.clock()).toISOString(),
      messages: [],
      usage: null,
      pendingApprovals: new Map(),
      client,
      closed: false,
      currentAssistant: null,
    }
    client.onUpdate = (update) => this.#onUpdate(session, update)
    client.onPermission = (info) => this.#onPermission(session, info)
    this.sessions.set(session.id, session)
    this.#persist(session)
    this.emit('session.created', this.#summary(session))
    return this.#summary(session)
  }

  #append(session, role, text, extra = {}) {
    const message = {
      id: randomUUID(),
      role,
      text: String(text ?? ''),
      at: new Date(this.clock()).toISOString(),
      ...extra,
    }
    session.messages.push(message)
    if (session.messages.length > MAX_MESSAGES) {
      session.messages.splice(0, session.messages.length - MAX_MESSAGES)
    }
    return message
  }

  #onUpdate(session, update) {
    // 真实 ACP 用 `sessionUpdate`；本地假引擎与旧测试用 `type`，两种都认。
    const type = update?.sessionUpdate ?? update?.type
    if (type === 'agent_message_chunk' && update.content?.type === 'text') {
      if (!session.currentAssistant) {
        session.currentAssistant = this.#append(session, 'assistant', '')
      }
      session.currentAssistant.text += update.content.text
    } else if (type === 'tool_call' || type === 'tool_call_update') {
      session.currentAssistant = null
      this.#append(session, 'tool', update.title ?? update.toolCallId ?? '', {
        tool_call_id: update.toolCallId ?? null,
        status: update.status ?? null,
      })
    } else if (type === 'usage_update') {
      session.usage = update
    }
    session.updatedAt = new Date(this.clock()).toISOString()
    this.#persistSoon(session)
    this.emit('session.update', { session_id: session.id, update })
  }

  #onPermission(session, info) {
    const approval = {
      approval_id: randomUUID(),
      tool: String(info?.title ?? '').slice(0, 200),
      reason: String(info?.description ?? '').slice(0, 500),
      at: new Date(this.clock()).toISOString(),
    }
    return new Promise((resolve) => {
      session.pendingApprovals.set(approval.approval_id, { approval, resolve })
      this.emit('session.approval', { session_id: session.id, approval })
    })
  }

  decide(sessionId, approvalId, allow) {
    const session = this.#require(sessionId)
    const pending = session.pendingApprovals.get(approvalId)
    if (!pending) throw new Error(`审批不存在：${approvalId}`)
    session.pendingApprovals.delete(approvalId)
    pending.resolve(Boolean(allow))
    this.#append(session, 'approval', allow ? '允许一次' : '拒绝', {
      approval_id: approvalId,
      tool: pending.approval.tool,
    })
    this.#persist(session)
    this.emit('session.approval_decided', {
      session_id: session.id,
      approval_id: approvalId,
      allow: Boolean(allow),
    })
    return { ok: true }
  }

  async send(sessionId, text) {
    const session = this.#require(sessionId)
    this.#append(session, 'user', text)
    session.currentAssistant = null
    this.#persist(session)
    try {
      const result = await session.client.prompt(session.engineSessionId, text)
      session.usage = result?.usage ?? session.usage
      return {
        stop_reason: result?.stopReason ?? 'end_turn',
        usage: result?.usage ?? null,
        model: session.model ?? null,
      }
    } finally {
      session.currentAssistant = null
      session.updatedAt = new Date(this.clock()).toISOString()
      this.#persist(session)
      this.emit('session.update', { session_id: session.id, update: { type: 'turn_end' } })
    }
  }

  cancel(sessionId) {
    const session = this.#require(sessionId)
    session.client?.cancel(session.engineSessionId)
    return { ok: true }
  }

  /** 兜底：取消没生效时直接杀掉引擎进程。 */
  kill(sessionId) {
    const session = this.sessions.get(sessionId)
    try {
      session?.client?.kill('SIGKILL')
    } catch {
      /* 已经退出 */
    }
    return { ok: true }
  }

  async close(sessionId) {
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false }
    if (!session.closed) {
      await session.client?.closeSession(session.engineSessionId)
      session.client?.kill()
      session.closed = true
      session.updatedAt = new Date(this.clock()).toISOString()
      this.#persist(session)
      this.emit('session.closed', { session_id: session.id })
    }
    return { ok: true }
  }

  async closeAll() {
    for (const session of this.sessions.values()) {
      if (!session.closed) await this.close(session.id)
    }
  }
}
