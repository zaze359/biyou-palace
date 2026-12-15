/**
 * 仙徒宿主：入阵后拉收件箱、领命、用 dsh headless 执行、回禀。
 *
 * 桌面端只在自己「入阵」后才跑这套；默认单机不启动任何监听、不轮询。
 */
import { EventEmitter } from 'node:events'
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LanMemberClient, LanMemberError, discoverRooms } from './client.js'

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))

/** 这些神通/风险档意味着越出「工作区读写」的边界，必须先由阵眼定夺。 */
const DANGER_TOOLS = new Set(['shell', 'restart_service', 'external_send'])
const DANGER_RISKS = new Set(['pozhen', 'chuandao'])

export function needsAuthorization(ticket) {
  if (ticket?.execution?.danger === true) return false
  if (DANGER_RISKS.has(ticket?.risk)) return true
  return (ticket?.required_tools ?? []).some((tool) => DANGER_TOOLS.has(tool))
}

const DEFAULT_AGENT = {
  root: 'inner',
  skills: ['chat'],
  tools: ['read_file', 'write_file'],
  max_concurrency: 1,
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 原子写：临时文件 + rename，避免半个 JSON 留在盘上。 */
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(temp, file)
}

/** 设备标识要跨重启稳定：workspace 任务靠它认回同一台机器。 */
export function loadOrCreateDevice(dataDir, { name = hostname() } = {}) {
  if (!dataDir) {
    return { device_id: `desktop-${Math.random().toString(16).slice(2, 10)}`, name, platform: 'desktop', app_version: '0.1.0' }
  }
  const file = join(dataDir, 'lan-member.json')
  const saved = readJson(file)
  if (saved?.device?.device_id) return saved.device
  const device = {
    device_id: `desktop-${Math.random().toString(16).slice(2, 10)}${Date.now().toString(16).slice(-4)}`,
    name,
    platform: 'desktop',
    app_version: '0.1.0',
  }
  writeJson(file, { device, updated_at: new Date().toISOString() })
  return device
}

export class MemberHost extends EventEmitter {
  constructor({
    dataDir = null,
    device,
    agent = {},
    logger = () => {},
    client = null,
    runner = null,
    pollMs = 3_000,
    heartbeatMs = 10_000,
    approvalTimeoutMs = 10 * 60 * 1000,
    approvalPollMs = 3_000,
    nodePath = process.execPath,
    autoPoll = true,
  } = {}) {
    super()
    this.dataDir = dataDir
    this.logger = logger
    this.device = device ?? loadOrCreateDevice(dataDir)
    this.agent = { ...DEFAULT_AGENT, ...agent }
    this.pollMs = pollMs
    this.heartbeatMs = heartbeatMs
    this.approvalTimeoutMs = approvalTimeoutMs
    this.approvalPollMs = approvalPollMs
    this.nodePath = nodePath
    this.autoPoll = autoPoll
    this.client = client ?? new LanMemberClient({ device: this.device, agent: this.agent, logger })
    this.runner = runner
    this.pending = null
    this.pendingReviews = []
    this.active = new Map()
    this.handled = new Set()
    this.pollTimer = null
    this.heartbeatTimer = null
    this.lastError = null
    this.scratchDir = dataDir ? join(dataDir, 'lan-member-scratch') : null
    this.worktreeRoot = dataDir ? join(dataDir, 'lan-worktrees') : join(tmpdir(), 'biyou-worktrees')

    this.client.on('cancel', (payload) => this.#onCancel(payload))
    this.client.on('closed', (payload) => {
      this.logger(`[member] 阵已结束：${payload.reason}`)
      this.#stopLoops()
      this.client.session = null
      this.emitStatus()
    })
    this.client.on('expired', () => {
      this.logger('[member] 会话失效，停止执行')
      this.#stopLoops()
      this.client.session = null
      this.emitStatus()
    })
  }

  status() {
    return {
      ...this.client.status(),
      device_id: this.device.device_id,
      agent: this.agent,
      pending_reviews: this.pendingReviews.map((ticket) => ({
        ticket_id: ticket.ticket_id,
        title: ticket.title,
        tier: ticket.tier,
        risk: ticket.risk,
      })),
      running: [...this.active.values()].map((item) => ({
        assignment_id: item.assignment.assignment_id,
        ticket_id: item.ticket?.ticket_id ?? null,
        title: item.ticket?.title ?? '',
        activity: item.activity ?? '',
      })),
      last_error: this.lastError,
    }
  }

  emitStatus() {
    this.emit('status', this.status())
  }

  async discover(options = {}) {
    return await discoverRooms(options)
  }

  async join(options) {
    this.lastError = null
    const status = await this.client.join(options)
    this.#startLoops()
    this.emitStatus()
    return status
  }

  async leave() {
    this.#stopLoops()
    this.runner?.cancel()
    this.active.clear()
    await this.client.leave()
    this.emitStatus()
  }

  #startLoops() {
    this.#stopLoops()
    this.heartbeatTimer = setInterval(() => {
      this.client.heartbeat().catch((error) => {
        this.lastError = error.message
        if (error instanceof LanMemberError && error.status === 401) this.#stopLoops()
        this.emitStatus()
      })
    }, this.heartbeatMs)
    this.heartbeatTimer.unref?.()

    if (this.autoPoll) {
      this.pollTimer = setInterval(() => void this.#poll(), this.pollMs)
      this.pollTimer.unref?.()
      void this.#poll()
    }
  }

  #stopLoops() {
    if (this.pollTimer) clearInterval(this.pollTimer)
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.pollTimer = null
    this.heartbeatTimer = null
  }

  async #poll() {
    if (!this.client.joined || this.pending) return
    this.pending = (async () => {
      try {
        const inbox = await this.client.inbox()
        this.#setPendingReviews(inbox.reviews ?? [])
        await this.#reapStale(inbox.assignments ?? [])
        await this.#pickup(inbox.assignments ?? [])
        if (!this.active.size) await this.#claimOpen(inbox.open ?? [])
      } catch (error) {
        this.lastError = error.message
        this.emitStatus()
      } finally {
        this.pending = null
      }
    })()
    await this.pending
  }

  /** 上次进程留下的 accepted/running 派差：本进程没在跑，如实报失败让阵眼重派。 */
  async #reapStale(assignments) {
    for (const assignment of assignments) {
      if (this.active.has(assignment.assignment_id) || this.handled.has(assignment.assignment_id)) continue
      if (assignment.status !== 'accepted' && assignment.status !== 'running') continue
      this.handled.add(assignment.assignment_id)
      try {
        await this.client.report(assignment.assignment_id, {
          status: 'failed',
          summary: '执行器重启，无法确认上一次执行的状态',
        })
        this.logger(`[member] 回收遗留派差 ${assignment.assignment_id}`)
      } catch (error) {
        this.logger(`[member] 回收遗留派差失败：${error.message}`)
      }
    }
  }

  async #pickup(assignments) {
    for (const assignment of assignments) {
      if (assignment.status !== 'offered') continue
      if (this.handled.has(assignment.assignment_id)) continue
      this.handled.add(assignment.assignment_id)
      await this.#acceptAndRun(assignment)
      return
    }
  }

  async #claimOpen(open) {
    if (this.active.size >= (this.agent.max_concurrency ?? 1)) return
    for (const ticket of open) {
      if (ticket.kind !== 'inference') continue
      try {
        const result = await this.client.claim(ticket.ticket_id)
        const assignment = result.ticket?.assignment
        if (assignment) await this.#acceptAndRun({ ...assignment, ticket: result.ticket })
        return
      } catch (error) {
        this.logger(`[member] 认领失败：${error.message}`)
      }
    }
  }

  async #acceptAndRun(assignment) {
    if (!assignment?.assignment_id) return
    try {
      await this.client.accept(assignment.assignment_id)
    } catch (error) {
      this.logger(`[member] 领命失败：${error.message}`)
      return
    }

    const ticket = assignment.ticket
    if (!ticket) {
      await this.#reportFailure(assignment.assignment_id, '收件箱没有带任务正文')
      return
    }

    const workspace = await this.#workspaceFor(ticket)
    if (!workspace) {
      await this.#reportFailure(
        assignment.assignment_id,
        `本机没有任务要求的工作区：${(ticket.execution?.paths ?? []).join(', ') || '未声明路径'}`,
      )
      return
    }
    if (workspace.error) {
      await this.#reportFailure(assignment.assignment_id, workspace.error)
      return
    }

    if (needsAuthorization(ticket)) {
      this.logger(`[member] 任务需要危险操作授权：${ticket.ticket_id}`)
      await this.#report(assignment.assignment_id, 'blocked', '该任务需要危险操作，等待阵眼授权', {
        reasonCode: 'needs_authorization',
      })
      return
    }

    const entry = {
      assignment,
      ticket,
      activity: '',
      cancelled: false,
      timedOut: false,
      lastProgress: '开始执行',
    }
    this.active.set(assignment.assignment_id, entry)
    this.emitStatus()

    await this.client
      .report(assignment.assignment_id, { status: 'progress', summary: '开始执行' })
      .catch(() => {})

    // 预算里的墙钟上限：到点由本机中止，不依赖阵主是否在线。
    const wallSeconds = Number(ticket.budget?.max_wall_time_s)
    let wallTimer = null
    if (Number.isFinite(wallSeconds) && wallSeconds > 0) {
      wallTimer = setTimeout(() => {
        if (entry.cancelled) return
        entry.timedOut = true
        this.logger(`[member] 执行超过墙钟上限 ${wallSeconds}s，中止`)
        this.runner?.cancel()
      }, wallSeconds * 1000)
      wallTimer.unref?.()
    }

    let result
    try {
      result = await this.runner.run(ticket, {
        cwd: workspace.cwd,
        danger: ticket.execution?.danger === true,
        mcpServers: this.#askServers(assignment.assignment_id),
        onApproval: (info) => this.#askHostForApproval(assignment, info, entry),
        onProgress: (text) => {
          entry.activity = text
          this.emitStatus()
          const summary = text.slice(0, 200)
          // 同一句进度不重复上报：状态栏要的是变化，不是刷屏。
          if (summary === entry.lastProgress) return
          entry.lastProgress = summary
          void this.client
            .report(assignment.assignment_id, { status: 'progress', summary })
            .catch(() => {})
        },
      })
    } catch (error) {
      result = { ok: false, summary: '', error: error.message, cancelled: false }
    } finally {
      if (wallTimer) clearTimeout(wallTimer)
      this.active.delete(assignment.assignment_id)
    }

    if (result.cancelled) {
      if (entry.timedOut) {
        await this.#report(assignment.assignment_id, 'failed', `执行超过墙钟上限 ${wallSeconds}s，已中止`)
        this.emitStatus()
        return
      }
      this.logger(`[member] 任务已中止：${assignment.assignment_id}`)
      this.emitStatus()
      return
    }

    if (result.ok) {
      await this.#report(assignment.assignment_id, 'done', result.summary || '执行完成', {
        artifacts: workspace.artifacts,
        usage: this.#usageOf(result),
      })
    } else {
      await this.#report(assignment.assignment_id, 'failed', result.error || '执行失败')
    }
    this.emitStatus()
  }

  /**
   * 给 dsh 挂一个本机 MCP 工具 `ask_shifu`：agent 需要定夺时调用它，
   * 问题进联阵，阵眼在观星台回答后工具返回。凭据只经环境变量传给子进程。
   */
  #askServers(assignmentId) {
    const credentials = this.client.credentials?.()
    if (!credentials?.baseUrl || !credentials?.token) return []
    return [
      {
        name: 'biyou-ask',
        command: this.nodePath,
        args: [join(HERE, 'ask-server.js')],
        env: [
          { name: 'BIYOU_BASE_URL', value: credentials.baseUrl },
          { name: 'BIYOU_TOKEN', value: credentials.token },
          { name: 'BIYOU_ASSIGNMENT_ID', value: assignmentId },
        ],
      },
    ]
  }

  /**
   * 逐次工具审批：先在阵里登记一条请求，再等阵眼的推送决定。
   * SSE 断开时用 10 秒一次的安全轮询兜底；超时、取消、查询失败都按拒绝关闭。
   */
  async #askHostForApproval(assignment, info, entry) {
    if (entry?.cancelled) return false
    let created
    try {
      created = await this.client.requestApproval(assignment.assignment_id, {
        tool: String(info?.title || info?.tool || '').slice(0, 64),
        reason: String(info?.description || '').slice(0, 500),
      })
    } catch (error) {
      this.logger(`[member] 登记审批失败，按拒绝处理：${error.message}`)
      return false
    }
    const approvalId = created?.approval?.approval_id ?? null
    if (!approvalId) return false

    // 阵眼可能比我们还快：先看缓存，再订阅。
    const cached = this.client.cachedApproval(approvalId)
    if (cached) return cached.status === 'allowed'

    return await new Promise((resolve) => {
      let settled = false
      let timer = null
      let safety = null
      let cancelWatch = null

      const finish = (allowed) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (safety) clearInterval(safety)
        if (cancelWatch) clearInterval(cancelWatch)
        this.client.off('approval', onApproval)
        resolve(allowed)
      }
      const onApproval = (payload) => {
        if (payload?.approval_id !== approvalId) return
        finish(payload.status === 'allowed')
      }

      this.client.on('approval', onApproval)
      timer = setTimeout(() => {
        this.logger('[member] 审批等待超时，按拒绝处理')
        finish(false)
      }, this.approvalTimeoutMs)
      timer.unref?.()

      safety = setInterval(async () => {
        try {
          const result = await this.client.getApproval(assignment.assignment_id, approvalId)
          const status = result?.approval?.status
          if (status === 'allowed') finish(true)
          else if (status === 'denied') finish(false)
        } catch (error) {
          this.logger(`[member] 查询审批失败，按拒绝处理：${error.message}`)
          finish(false)
        }
      }, this.approvalPollMs)
      safety.unref?.()

      cancelWatch = setInterval(() => {
        if (entry?.cancelled) finish(false)
      }, 500)
      cancelWatch.unref?.()
    })
  }

  /**
   * 解析本机工作目录。返回 `{cwd, artifacts}`；没有可用目录返回 null；
   * 隔离副本创建失败返回 `{error}`（如实报失败，不回落到原工作区）。
   */
  /** 把执行器回传的 token 用量与模型整理成回禀的 usage 字段。 */
  #usageOf(result) {
    const usage = result?.usage ?? null
    const model = result?.model ?? null
    if (!usage && !model) return {}
    const pick = (value) => (Number.isFinite(value) ? Number(value) : null)
    return {
      ...(usage
        ? {
            total_tokens: pick(usage.totalTokens),
            input_tokens: pick(usage.inputTokens),
            output_tokens: pick(usage.outputTokens),
            thought_tokens: pick(usage.thoughtTokens),
            cache_read_tokens: pick(usage.cachedReadTokens),
            cache_write_tokens: pick(usage.cachedWriteTokens),
          }
        : {}),
      ...(model ? { provider: model.provider, model: model.model } : {}),
    }
  }

  async #workspaceFor(ticket) {
    const paths = Array.isArray(ticket.execution?.paths) ? ticket.execution.paths : []
    if (ticket.kind === 'workspace') {
      const target = paths.find((item) => typeof item === 'string' && item.length > 0)
      if (!target) return null
      try {
        if (!statSync(target).isDirectory()) return null
      } catch {
        return null
      }
      // 收件箱里的 ticket 是契约视图（snake_case），不是内部对象。
      if (ticket.execution?.workspace_mode !== 'isolated') return { cwd: target, artifacts: [] }
      return await this.#createWorktree(ticket, target)
    }
    // 纯推理任务不需要仓库：用独立 scratch 目录，避免写进用户工作区。
    const dir = this.scratchDir ?? join(tmpdir(), 'biyou-member-scratch')
    mkdirSync(dir, { recursive: true })
    return { cwd: dir, artifacts: [] }
  }

  /** 在成员本机用 git worktree 建隔离副本；分支留给阵眼合并。 */
  async #createWorktree(ticket, target) {
    try {
      const { stdout } = await execFileAsync('git', ['-C', target, 'rev-parse', '--show-toplevel'], {
        timeout: 15_000,
      })
      const repo = stdout.trim()
      if (!repo) throw new Error('不是 git 仓库')
      mkdirSync(this.worktreeRoot, { recursive: true })
      const slug = String(ticket.ticket_id).replace(/[^0-9A-Za-z]/g, '-')
      const dir = join(this.worktreeRoot, slug)
      const branch = `biyou/${slug}`
      await execFileAsync('git', ['-C', repo, 'worktree', 'add', '-b', branch, dir, 'HEAD'], {
        timeout: 60_000,
      })
      return { cwd: dir, artifacts: [`worktree:${dir}`, `branch:${branch}`] }
    } catch (error) {
      this.logger(`[member] 创建隔离工作区失败：${error.message}`)
      return { error: `创建隔离工作区失败：${error.message}` }
    }
  }

  /** 收件箱里的待复核任务；变了才刷新宿主状态。 */
  #setPendingReviews(reviews) {
    const next = Array.isArray(reviews) ? reviews : []
    const before = this.pendingReviews.map((ticket) => ticket.ticket_id).join(',')
    const after = next.map((ticket) => ticket.ticket_id).join(',')
    if (before === after) return
    this.pendingReviews = next
    this.emitStatus()
  }

  /** 作为复核人决定护道任务。 */
  async reviewTicket(ticketId, decision) {
    const result = await this.client.review(ticketId, { decision })
    this.pendingReviews = this.pendingReviews.filter((ticket) => ticket.ticket_id !== ticketId)
    this.emitStatus()
    return result
  }

  async #reportFailure(assignmentId, message) {
    this.logger(`[member] 任务无法执行：${message}`)
    await this.#report(assignmentId, 'failed', message)
  }

  async #report(assignmentId, status, summary, { reasonCode = null, artifacts = [], usage = null } = {}) {
    try {
      await this.client.report(assignmentId, {
        status,
        summary: String(summary).slice(0, 4_000),
        reasonCode,
        artifacts,
        ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
      })
    } catch (error) {
      // 阵眼可能已经取消或重派，回禀被拒是正常收口。
      this.logger(`[member] 回禀 ${status} 失败：${error.message}`)
    }
  }

  #onCancel(payload) {
    const entry = this.active.get(payload.assignment_id)
    if (!entry) return
    entry.cancelled = true
    this.runner?.cancel()
    this.logger(`[member] 阵眼取消任务 ${payload.ticket_id}`)
    this.emitStatus()
  }
}
