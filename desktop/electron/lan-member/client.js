/**
 * 仙徒侧联阵客户端：寻阵、入阵、心跳、收件箱、领命、回禀、离阵。
 *
 * 只依赖 Node（fetch + UDP），不碰 Electron，方便单测直接驱动。
 * 协议基准：docs/lan-formation-contract.md 与 docs/lan-task-dispatch.md。
 */
import { createSocket } from 'node:dgram'
import { EventEmitter } from 'node:events'
import { broadcastAddresses, DEFAULTS, PROTOCOL } from '../lan-host/util.js'

export class LanMemberError extends Error {
  constructor(code, message, status = 0) {
    super(message)
    this.name = 'LanMemberError'
    this.code = code
    this.status = status
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * 收集局域网内的阵。默认向全局广播与各接口定向广播发 discover；
 * 测试和单播场景可以传 `addresses` 只打指定地址。
 */
export async function discoverRooms({
  port = DEFAULTS.discoveryPort,
  timeoutMs = 1_200,
  addresses = null,
} = {}) {
  const socket = createSocket('udp4')
  const rooms = new Map()

  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, () => {
      socket.off('error', reject)
      resolve()
    })
  })

  try {
    socket.setBroadcast(true)
  } catch {
    /* 某些平台不允许，仍可单播 */
  }

  socket.on('message', (data, rinfo) => {
    let payload
    try {
      payload = JSON.parse(data.toString('utf8'))
    } catch {
      return
    }
    if (!payload || payload.t !== 'room' || typeof payload.room_id !== 'string') return
    rooms.set(payload.room_id, {
      roomId: payload.room_id,
      name: typeof payload.name === 'string' ? payload.name : '',
      mode: payload.mode === 'closed' ? 'closed' : 'open',
      capacity: Number(payload.capacity) || 0,
      players: Number(payload.players) || 0,
      host: typeof payload.host === 'string' ? payload.host : '',
      appVersion: typeof payload.app === 'string' ? payload.app : '',
      port: Number(payload.port) || 0,
      address: rinfo.address,
      seenAt: Date.now(),
    })
  })

  const targets = addresses ?? broadcastAddresses()
  const probe = Buffer.from(JSON.stringify({ t: 'discover', v: PROTOCOL }))
  for (const address of targets) {
    try {
      socket.send(probe, port, address)
    } catch {
      /* 单个地址发不出去不影响其它接口 */
    }
  }

  await sleep(timeoutMs)
  socket.close()
  return [...rooms.values()]
}

export class LanMemberClient extends EventEmitter {
  constructor({ device, agent = {}, logger = () => {}, fetchImpl = globalThis.fetch }) {
    super()
    if (!device?.device_id) throw new Error('device.device_id 不能为空')
    this.device = device
    this.agent = agent
    this.logger = logger
    this.fetchImpl = fetchImpl
    this.session = null
    this.eventsAbort = null
    /** 最近收到的审批决定：审批可能比订阅还快，先缓存再分发。 */
    this.approvalDecisions = new Map()
  }

  get joined() {
    return Boolean(this.session)
  }

  baseUrl() {
    return this.session?.baseUrl ?? ''
  }

  /** 只给本机子进程（MCP 提问工具）用的凭据，不进页面、不写日志。 */
  credentials() {
    const session = this.session
    return session ? { baseUrl: session.baseUrl, token: session.token } : null
  }

  status() {
    const session = this.session
    return {
      joined: Boolean(session),
      member_id: session?.memberId ?? null,
      room_id: session?.room?.room_id ?? null,
      room_name: session?.room?.name ?? null,
      role: session?.role ?? null,
      host: session?.host ?? null,
      lease_expires_at: session?.leaseExpiresAt ?? null,
      heartbeat_interval_seconds: session?.lease?.heartbeat_interval_seconds ?? null,
      configured: session?.configured ?? false,
    }
  }

  async #request(method, path, { body, auth = true, base = null } = {}) {
    const baseUrl = base ?? this.baseUrl()
    if (!baseUrl) throw new LanMemberError('not_joined', '尚未入阵')
    const headers = {}
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (auth && this.session?.token) headers.authorization = `Bearer ${this.session.token}`

    let response
    try {
      response = await this.fetchImpl(baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (error) {
      throw new LanMemberError('network_error', `连不上阵眼：${error.message}`)
    }

    const text = await response.text()
    let payload = null
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = null
      }
    }
    if (response.status === 401 && auth) this.emit('expired')
    if (!response.ok || payload?.ok === false) {
      const code = payload?.error?.code ?? `http_${response.status}`
      const message = payload?.error?.message ?? `请求失败（${response.status}）`
      throw new LanMemberError(code, message, response.status)
    }
    return payload ?? {}
  }

  async join({ host, port, roomId, passcode }) {
    if (!host || !port || !roomId) throw new LanMemberError('invalid_request', '缺少 host / port / room_id')
    const baseUrl = `http://${host}:${port}`
    const body = {
      protocol: PROTOCOL,
      room_id: roomId,
      device: this.device,
      agent: this.agent,
    }
    if (passcode) body.passcode = passcode
    // join 用未鉴权的请求，先把 base 临时挂上
    const saved = this.session
    this.session = { token: null, baseUrl }
    let payload
    try {
      payload = await this.#request('POST', '/lan/v1/join', { body, auth: false })
    } catch (error) {
      this.session = saved
      throw error
    }

    this.session = {
      token: payload.session_token,
      memberId: payload.member_id,
      baseUrl,
      host,
      role: payload.role ?? 'outer',
      room: payload.room ?? null,
      lease: payload.lease ?? null,
      leaseExpiresAt: null,
      configured: true,
    }
    this.emit('joined', this.status())
    void this.#listenEvents()
    return this.status()
  }

  /** 后台订阅 SSE：只关心踢人、散阵与取消，用来中止正在执行的任务。 */
  async #listenEvents() {
    this.eventsAbort?.abort()
    const abort = new AbortController()
    this.eventsAbort = abort
    const session = this.session
    if (!session) return

    try {
      const response = await this.fetchImpl(`${session.baseUrl}/lan/v1/events`, {
        headers: { authorization: `Bearer ${session.token}` },
        signal: abort.signal,
      })
      if (!response.ok || !response.body) return
      this.emit('events-open')

      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of response.body) {
        if (abort.signal.aborted) break
        buffer += decoder.decode(chunk, { stream: true })
        let index
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          this.#handleEvent(block)
        }
      }
    } catch {
      /* 连接断开由心跳失败兜底 */
    }
  }

  #handleEvent(block) {
    let type = ''
    let data = ''
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) type = line.slice(6).trim()
      else if (line.startsWith('data:')) data += line.slice(5).trim()
    }
    if (!type) return
    let payload = null
    if (data) {
      try {
        payload = JSON.parse(data)
      } catch {
        payload = null
      }
    }
    this.emit('event', { type, data: payload })
    if (type === 'task.offered' && payload?.ticket_id) this.emit('offered', payload)
    if (type === 'task.canceled' && payload?.assignment_id) this.emit('cancel', payload)
    if (type === 'approval.decided' && payload?.approval_id) {
      this.approvalDecisions.set(payload.approval_id, payload)
      if (this.approvalDecisions.size > 50) {
        const oldest = this.approvalDecisions.keys().next().value
        this.approvalDecisions.delete(oldest)
      }
      this.emit('approval', payload)
    }
    if (type === 'member.kicked' || type === 'room.closed') {
      this.emit('closed', { reason: type })
    }
  }

  async heartbeat() {
    const payload = await this.#request('POST', '/lan/v1/heartbeat')
    if (this.session) this.session.leaseExpiresAt = payload.lease_expires_at ?? null
    return payload
  }

  async inbox() {
    return await this.#request('GET', '/lan/v1/tasks/inbox')
  }

  async accept(assignmentId) {
    return await this.#request('POST', `/lan/v1/assignments/${encodeURIComponent(assignmentId)}/accept`)
  }

  async claim(ticketId) {
    return await this.#request('POST', `/lan/v1/tasks/${encodeURIComponent(ticketId)}/claim`)
  }

  async report(assignmentId, { seq, status, summary = '', reasonCode = null, artifacts = [], usage = {} }) {
    const body = { status, summary, artifacts, usage }
    if (reasonCode) body.reason_code = reasonCode
    if (Number.isInteger(seq)) body.seq = seq
    return await this.#request('POST', `/lan/v1/assignments/${encodeURIComponent(assignmentId)}/reports`, {
      body,
    })
  }

  /** 已收到的审批决定（可能早于调用方开始等待）。 */
  cachedApproval(approvalId) {
    return this.approvalDecisions.get(approvalId) ?? null
  }

  async requestApproval(assignmentId, { tool = '', reason = '' } = {}) {
    return await this.#request('POST', `/lan/v1/assignments/${encodeURIComponent(assignmentId)}/approvals`, {
      body: { tool, reason },
    })
  }

  async getQuestion(assignmentId) {
    return await this.#request('GET', `/lan/v1/assignments/${encodeURIComponent(assignmentId)}/question`)
  }

  async getApproval(assignmentId, approvalId) {
    return await this.#request(
      'GET',
      `/lan/v1/assignments/${encodeURIComponent(assignmentId)}/approvals/${encodeURIComponent(approvalId)}`,
    )
  }

  /** 护道复核：只有被指定的复核人才能调用。 */
  async review(ticketId, { decision, note = '' } = {}) {
    return await this.#request('POST', `/lan/v1/tasks/${encodeURIComponent(ticketId)}/review`, {
      body: { decision, note },
    })
  }

  async abandon(assignmentId, reason = '') {
    return await this.#request('POST', `/lan/v1/assignments/${encodeURIComponent(assignmentId)}/abandon`, {
      body: { reason },
    })
  }

  async leave() {
    this.eventsAbort?.abort()
    this.eventsAbort = null
    if (!this.session) return
    try {
      await this.#request('POST', '/lan/v1/leave')
    } catch (error) {
      this.logger(`[member] 离阵请求失败：${error.message}`)
    } finally {
      this.session = null
      this.emit('left')
    }
  }
}
