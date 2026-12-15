/**
 * 最小 ACP 客户端：JSON-RPC over stdio（NDJSON），只实现执行一个任务需要的部分。
 *
 * 与 `dsh --profile acp` 对接：
 *   initialize → session/new → session/prompt
 *   服务端通知 session/update（agent_message_chunk / tool_call / …）
 *   服务端请求 session/request_permission（带一次性 allow/reject 选项）
 *
 * 协议参考：@agentclientprotocol/sdk v1（PROTOCOL_VERSION=1）。
 */
import { spawn } from 'node:child_process'

const PROTOCOL_VERSION = 1

export class AcpError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.data = data
  }
}

export class AcpClient {
  constructor({ command, args = [], env = process.env, cwd, logger = () => {}, spawnImpl = spawn }) {
    this.command = command
    this.args = args
    this.env = env
    this.cwd = cwd
    this.logger = logger
    this.spawnImpl = spawnImpl
    this.child = null
    this.nextId = 1
    this.pending = new Map()
    this.buffer = ''
    this.closed = false
    this.onUpdate = () => {}
    this.onPermission = null
  }

  start() {
    const child = this.spawnImpl(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child

    child.on('error', (error) => this.#failAll(error))
    child.on('close', () => {
      this.closed = true
      this.#failAll(new AcpError('closed', 'ACP 进程已退出'))
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.#onData(chunk))
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        const text = String(chunk).trim()
        if (text) this.logger(`[acp] ${text.slice(-500)}`)
      })
    }
    return this
  }

  #onData(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      this.#dispatch(message)
    }
  }

  #dispatch(message) {
    // 服务端 → 客户端请求
    if (message.method && message.id !== undefined) {
      this.#handleServerRequest(message)
      return
    }
    // 通知
    if (message.method) {
      if (message.method === 'session/update') {
        try {
          this.onUpdate(message.params?.update, message.params)
        } catch (error) {
          this.logger(`[acp] 更新处理失败：${error.message}`)
        }
      }
      return
    }
    // 响应
    if (message.id !== undefined && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) reject(new AcpError(message.error.code ?? 'error', message.error.message ?? 'ACP 错误', message.error))
      else resolve(message.result)
    }
  }

  async #handleServerRequest(message) {
    if (message.method !== 'session/request_permission') {
      this.#reply(message.id, null, { code: -32601, message: `不支持的方法：${message.method}` })
      return
    }
    const params = message.params ?? {}
    let allow = false
    try {
      allow = this.onPermission
        ? Boolean(
            await this.onPermission({
              sessionId: params.sessionId,
              toolCallId: params.toolCall?.toolCallId ?? null,
              title: params.title ?? params.toolCall?.title ?? '',
              description: params.description ?? '',
            }),
          )
        : false
    } catch (error) {
      this.logger(`[acp] 审批处理失败，按拒绝处理：${error.message}`)
      allow = false
    }
    const option = (params.options ?? []).find((item) =>
      item.kind === (allow ? 'allow_once' : 'reject_once'),
    )
    if (!option) {
      this.#reply(message.id, { outcome: { outcome: 'cancelled' } })
      return
    }
    this.#reply(message.id, { outcome: { outcome: 'selected', optionId: option.optionId } })
  }

  #reply(id, result, error = null) {
    this.#send(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result })
  }

  #send(payload) {
    if (!this.child || this.closed) return
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`)
    } catch (error) {
      this.logger(`[acp] 写入失败：${error.message}`)
    }
  }

  request(method, params) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new AcpError('closed', 'ACP 进程已退出'))
        return
      }
      this.pending.set(id, { resolve, reject })
      this.#send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method, params) {
    this.#send({ jsonrpc: '2.0', method, params })
  }

  async initialize({ clientName = 'biyou-member', clientVersion = '0.1.0' } = {}) {
    return await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: clientName, version: clientVersion },
    })
  }

  async newSession(cwd, mcpServers = []) {
    return await this.request('session/new', { cwd, mcpServers })
  }

  async prompt(sessionId, text) {
    return await this.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text }],
    })
  }

  async closeSession(sessionId) {
    try {
      await this.request('session/close', { sessionId })
    } catch {
      /* 会话可能已结束 */
    }
  }

  cancel(sessionId) {
    this.notify('session/cancel', { sessionId })
  }

  #failAll(error) {
    for (const { reject } of this.pending.values()) reject(error)
    this.pending.clear()
  }

  kill(signal = 'SIGTERM') {
    try {
      this.child?.kill(signal)
    } catch {
      /* 已退出 */
    }
  }
}
