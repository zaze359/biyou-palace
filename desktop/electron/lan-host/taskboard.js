/**
 * 阵内任务板：师门任务（ticket）、派差（assignment）与回禀（report）。
 *
 * 只派给已经入阵的成员。阵眼不改别人的本地文件，所以 `workspace` 类任务
 * 只能落到 `execution.host_member_id` 指定的那台机器上；没有合格成员时
 * 任务停在 `pending`（悬赏），不降级派给不合适的仙徒。
 *
 * 状态词汇沿用 docs/agent-contract.md，成员与令牌来自 docs/lan-formation-contract.md。
 * 这里只做状态机，不碰 HTTP/SSE（事件通过 room 投递），方便单测直接驱动。
 */
import { randomBytes } from 'node:crypto'
import { clampInteger, isPlainObject, utcNowIso } from './util.js'

export const TICKET_STATUSES = Object.freeze([
  'pending',
  'offered',
  'accepted',
  'running',
  'blocked',
  'reported',
  'verifying',
  'completed',
  'failed',
  'canceled',
])

export const ASSIGNMENT_STATUSES = Object.freeze([
  'offered',
  'accepted',
  'running',
  'reported',
  'settled',
  'abandoned',
  'interrupted',
])

/** 回禀类型；`progress` 只更新进度，不唤醒阵眼 */
export const REPORT_STATUSES = Object.freeze(['progress', 'question', 'blocked', 'done', 'failed'])

const ACTIVE_ASSIGNMENT = new Set(['offered', 'accepted', 'running'])
const TERMINAL_ASSIGNMENT = new Set(['reported', 'settled', 'abandoned', 'interrupted'])
const FINAL_TICKET = new Set(['completed', 'failed', 'canceled'])

/** 同一 ticket 连续派差失败达到该次数即熔断，不再自动重试。 */
export const CIRCUIT_BREAK_FAILURES = 3

/** 每个派差保留的回禀条数上限；更早的回禀在 P1 落库前不进内存。 */
const MAX_REPORTS_PER_ASSIGNMENT = 200

const RISKS = new Set(['qingxiu', 'rushi', 'pozhen', 'chuandao'])
/** 风险档对应的功德加成；品阶本身就是基础分。 */
const RISK_MERIT = { qingxiu: 0, rushi: 1, pozhen: 2, chuandao: 3 }
const MAX_MERIT_RECORDS = 500
const MAX_HISTORY_RECORDS = 200
const MAX_HISTORY_REPORTS = 50

/** 回禀里的用量只收已知字段，避免任意对象进看板。 */
export function sanitizeUsage(raw) {
  if (!isPlainObject(raw)) return {}
  const number = (value) => (Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null)
  const text = (value, max) => (typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null)
  const usage = {
    total_tokens: number(raw.total_tokens),
    input_tokens: number(raw.input_tokens),
    output_tokens: number(raw.output_tokens),
    thought_tokens: number(raw.thought_tokens),
    cache_read_tokens: number(raw.cache_read_tokens),
    cache_write_tokens: number(raw.cache_write_tokens),
    provider: text(raw.provider, 64),
    model: text(raw.model, 128),
  }
  return Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== null))
}

/** 洪/荒阶（7/8）与破阵、传道要过护道复核才能结道果。 */
export function needsGuardianReview(ticket) {
  const tier = Number(ticket?.tier ?? 0)
  return tier >= 7 || ticket?.risk === 'pozhen' || ticket?.risk === 'chuandao'
}

/** 功德 = 品阶 + 风险加成；规则集中在这里，换算法只改一处。 */
export function meritPoints(ticket) {
  return (ticket.tier ?? 1) + (RISK_MERIT[ticket.risk] ?? 0)
}
const KINDS = new Set(['inference', 'workspace'])
const WORKSPACE_MODES = new Set(['current', 'isolated'])

/** 领域错误；HTTP 层统一转成 {"ok":false,"error":{code,message}}。 */
export class BoardError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'BoardError'
    this.status = status
    this.code = code
    this.details = details
  }
}

function newId(prefix) {
  return `${prefix}-${randomBytes(6).toString('hex')}`
}

function text(value, name, { min = 1, max = 200 } = {}) {
  if (typeof value !== 'string') throw new BoardError(400, 'invalid_request', `${name} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed.length < min || trimmed.length > max) {
    throw new BoardError(400, 'invalid_request', `${name} 需为 ${min}-${max} 个字符`)
  }
  return trimmed
}

function optionalText(value, name, max) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new BoardError(400, 'invalid_request', `${name} 必须是字符串`)
  if (value.length > max) throw new BoardError(400, 'invalid_request', `${name} 最多 ${max} 个字符`)
  return value
}

function stringList(value, name, limit = 32, maxItem = 64) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new BoardError(400, 'invalid_request', `${name} 必须是数组`)
  const items = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > maxItem) {
      throw new BoardError(400, 'invalid_request', `${name} 的每一项需为 1-${maxItem} 个字符的字符串`)
    }
    if (!items.includes(item)) items.push(item)
  }
  if (items.length > limit) throw new BoardError(400, 'invalid_request', `${name} 最多 ${limit} 项`)
  return items
}

/** 成员自述不合法时按缺省处理：入阵时 `agent` 不做校验，一个坏字段不该让看板 500。 */
function tolerantList(value, limit = 32, maxItem = 64) {
  if (!Array.isArray(value)) return []
  const items = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > maxItem) continue
    if (!items.includes(item)) items.push(item)
    if (items.length >= limit) break
  }
  return items
}

/** 成员入阵时自述的能力；字段非法一律按缺省处理，不让一个坏字段挡住派差。 */
export function memberAgent(member) {
  const agent = isPlainObject(member?.agent) ? member.agent : {}
  return {
    root: agent.root === 'inner' ? 'inner' : 'outer',
    skills: tolerantList(agent.skills),
    tools: tolerantList(agent.tools),
    maxConcurrency: clampInteger(agent.max_concurrency, 1, 1, 16),
    /** 道行 1..9；护道复核按它判断够不够格。 */
    cultivation: clampInteger(agent.cultivation, 1, 1, 9),
  }
}

function ineligibleMessage(reason) {
  switch (reason) {
    case 'member_offline':
      return '该仙徒不在阵中或已离线'
    case 'ticket_needs_binding':
      return '该任务只能由持有目标路径的仙徒执行'
    case 'skills_unmatched':
      return '该仙徒不具备所需神通'
    case 'tools_unmatched':
      return '该仙徒不具备所需法宝'
    case 'member_busy':
      return '该仙徒并发已满'
    default:
      return '没有合格仙徒'
  }
}

export class TaskBoard {
  constructor({
    room,
    clock = () => Date.now(),
    onMeritChange = null,
    onHistoryChange = null,
    priceTable = null,
    priceCurrency = null,
  }) {
    this.room = room
    this.clock = clock
    this.onMeritChange = onMeritChange
    this.onHistoryChange = onHistoryChange
    this.priceTable = priceTable
    this.priceCurrency = priceCurrency
    this.tickets = new Map()
    this.assignments = new Map()
    this.reports = new Map()
    /** 功德账本：只记验收通过的师门任务。 */
    this.meritRecords = []
    /** 任务历史：终态任务的快照与回禀，用于复盘。 */
    this.historyRecords = []
    /** 单调递增，仅用于让宿主知道「板变了」；进度回禀不推进它。 */
    this.seq = 0
  }

  // ── 查询 ────────────────────────────────────────────────

  getTicket(ticketId) {
    return this.tickets.get(String(ticketId ?? '')) ?? null
  }

  getAssignment(assignmentId) {
    return this.assignments.get(String(assignmentId ?? '')) ?? null
  }

  requireTicket(ticketId) {
    const ticket = this.getTicket(ticketId)
    if (!ticket) throw new BoardError(404, 'ticket_not_found', '师门任务不存在')
    return ticket
  }

  requireAssignment(assignmentId) {
    const assignment = this.getAssignment(assignmentId)
    if (!assignment) throw new BoardError(404, 'assignment_not_found', '派差不存在')
    return assignment
  }

  currentAssignment(ticket) {
    return ticket.currentAssignmentId ? this.getAssignment(ticket.currentAssignmentId) : null
  }

  /** 当前没有在途派差时，仍要能看到最近一次尝试（中断/放弃的原因在它身上）。 */
  lastAssignment(ticket) {
    const lastId = ticket.attempts[ticket.attempts.length - 1]
    return lastId ? this.getAssignment(lastId) : null
  }

  activeAssignmentsOf(memberId) {
    let count = 0
    for (const assignment of this.assignments.values()) {
      if (assignment.memberId === memberId && ACTIVE_ASSIGNMENT.has(assignment.status)) count += 1
    }
    return count
  }

  /** workspace 任务的属主：member_id 或 device_id 命中都算（重入阵会换 member_id）。 */
  isHostOf(ticket, member) {
    const execution = ticket.execution
    if (!member) return false
    if (execution.hostMemberId && execution.hostMemberId === member.memberId) return true
    return Boolean(execution.hostDeviceId && execution.hostDeviceId === member.deviceId)
  }

  /** 返回不合格原因；合格返回 null。并发检查可用 `ignoreConcurrency` 跳过（入阵清单一类只读场景）。 */
  eligibility(ticket, member, { ignoreConcurrency = false } = {}) {
    if (!member || member.status !== 'active') return 'member_offline'
    if (ticket.kind === 'workspace' && !this.isHostOf(ticket, member)) {
      return 'ticket_needs_binding'
    }
    const agent = memberAgent(member)
    if (ticket.requiredSkills.some((skill) => !agent.skills.includes(skill))) return 'skills_unmatched'
    if (ticket.requiredTools.some((tool) => !agent.tools.includes(tool))) return 'tools_unmatched'
    if (!ignoreConcurrency && this.activeAssignmentsOf(member.memberId) >= agent.maxConcurrency) {
      return 'member_busy'
    }
    return null
  }

  // ── 变更 ────────────────────────────────────────────────

  /**
   * 创建师门任务。带 `assignTo` 即定向派差；不带就停在 `pending` 等认领。
   * 定向对象不合格时不改派别人，任务落回悬赏并带 `assign_error` 说明。
   */
  create(input, { now = this.clock() } = {}) {
    if (!isPlainObject(input)) throw new BoardError(400, 'invalid_request', '请求体必须是 JSON 对象')

    const kind = input.kind ?? 'inference'
    if (!KINDS.has(kind)) throw new BoardError(400, 'invalid_request', 'kind 必须是 inference 或 workspace')
    const risk = input.risk ?? 'qingxiu'
    if (!RISKS.has(risk)) throw new BoardError(400, 'invalid_request', 'risk 必须是清修/入世/破阵/传道之一')
    const tier = clampInteger(input.tier, 3, 1, 8)

    const execution = isPlainObject(input.execution) ? input.execution : {}
    const workspaceMode = execution.workspace_mode ?? 'current'
    if (!WORKSPACE_MODES.has(workspaceMode)) {
      throw new BoardError(400, 'invalid_request', 'execution.workspace_mode 必须是 current 或 isolated')
    }
    const hostMemberId =
      typeof execution.host_member_id === 'string' && execution.host_member_id.trim()
        ? execution.host_member_id.trim()
        : ''
    if (kind === 'workspace' && !hostMemberId) {
      throw new BoardError(400, 'ticket_needs_binding', 'workspace 类任务必须指定 execution.host_member_id')
    }
    // 只能绑定到当前阵里的人：member_id 不是猜测值，从未入阵的 id 一律拒绝。
    const hostMember = hostMemberId ? this.room.getMember(hostMemberId) : null
    if (kind === 'workspace' && !hostMember) {
      throw new BoardError(400, 'member_not_found', 'execution.host_member_id 不在当前阵中')
    }
    // 路径上限放宽到 1024：临时目录、深目录都可能超过 64。
    const paths = stringList(execution.paths, 'execution.paths', 16, 1024)

    // 截止时间必须是可解析的未来时间；过去的时间点直接拒绝，避免一创建就超时。
    const rawDeadline = optionalText(input.deadline_at, 'deadline_at', 64)
    const deadlineMs = rawDeadline ? Date.parse(rawDeadline) : null
    if (rawDeadline && !Number.isFinite(deadlineMs)) {
      throw new BoardError(400, 'invalid_deadline', 'deadline_at 必须是 RFC 3339 时间')
    }
    if (Number.isFinite(deadlineMs) && deadlineMs <= now) {
      throw new BoardError(400, 'invalid_deadline', 'deadline_at 必须晚于当前时间')
    }
    const parsedDeadline = rawDeadline || null

    // 师门令：本次授权的不可变快照（范围 / 法宝 / 数据边界 / 到期）。
    const rawMandate = isPlainObject(input.mandate) ? input.mandate : {}
    const mandateExpiresRaw = optionalText(rawMandate.expires_at, 'mandate.expires_at', 64)
    const mandateExpiresMs = mandateExpiresRaw ? Date.parse(mandateExpiresRaw) : now + 24 * 60 * 60 * 1000
    if (!Number.isFinite(mandateExpiresMs) || mandateExpiresMs <= now) {
      throw new BoardError(400, 'invalid_mandate', 'mandate.expires_at 必须是未来的 RFC 3339 时间')
    }
    const requiredSkills = stringList(input.required_skills, 'required_skills')
    const requiredTools = stringList(input.required_tools, 'required_tools')
    const mandate = {
      mandate_id: newId('mdt'),
      scope: {
        tier_max: tier,
        risk_max: risk,
        skills: [...requiredSkills],
        tools: [...requiredTools],
        data_boundary: {
          paths,
          network: ['lan'],
          external_send: risk === 'chuandao',
        },
      },
      budget: isPlainObject(input.budget) ? { ...input.budget } : {},
      issued_by: 'router',
      issued_at: utcNowIso(now),
      expires_at: utcNowIso(mandateExpiresMs),
    }

    // 可选的护道复核人：必须在阵中，且道行够本任务品阶。
    const reviewerMemberId =
      typeof input.reviewer_member_id === 'string' && input.reviewer_member_id.trim()
        ? input.reviewer_member_id.trim()
        : null
    if (reviewerMemberId) {
      const reviewer = this.room.getMember(reviewerMemberId)
      if (!reviewer) throw new BoardError(400, 'reviewer_not_found', '指定的复核人不在当前阵中')
      if (memberAgent(reviewer).cultivation < tier) {
        throw new BoardError(400, 'reviewer_not_eligible', '指定的复核人道行低于任务品阶')
      }
    }

    // 依赖只能指向已经存在的师门任务；只允许引用前序任务，天然无环。
    const dependsOn = stringList(input.depends_on, 'depends_on', 16, 128)
    for (const dependencyId of dependsOn) {
      if (!this.tickets.has(dependencyId)) {
        throw new BoardError(400, 'dependency_not_found', `依赖的师门任务不存在：${dependencyId}`)
      }
    }

    const ticket = {
      ticketId: newId('tkt'),
      title: text(input.title, 'title', { max: 200 }),
      goal: optionalText(input.goal, 'goal', 4_000),
      kind,
      risk,
      tier,
      threadId: optionalText(input.thread_id, 'thread_id', 64) || null,
      triggerId: optionalText(input.trigger_id, 'trigger_id', 64) || null,
      requiredSkills,
      requiredTools,
      dependsOn,
      mandate,
      reviewerMemberId,
      desiredAssignee: typeof input.assign_to === 'string' && input.assign_to.trim() ? input.assign_to.trim() : null,
      execution: {
        hostMemberId: kind === 'workspace' ? hostMemberId : null,
        // 同时记 device_id：成员掉线重入阵会换 member_id，靠它仍能认出同一台机器。
        hostDeviceId: kind === 'workspace' ? hostMember.deviceId : null,
        workspaceMode: kind === 'workspace' ? workspaceMode : null,
        paths,
        // 危险操作默认不授权；只有阵眼显式 authorize 后执行器才会用 danger-full-access。
        danger: false,
      },
      budget: isPlainObject(input.budget) ? { ...input.budget } : {},
      deadlineAt: parsedDeadline,
      status: dependsOn.length > 0 && !this.#dependenciesMet(dependsOn) ? 'blocked' : 'pending',
      currentAssignmentId: null,
      attempts: [],
      failureCount: 0,
      lastReportStatus: null,
      lastReasonCode: dependsOn.length > 0 && !this.#dependenciesMet(dependsOn) ? 'waiting_dependency' : null,
      activity: '',
      result: null,
      revision: 1,
      createdAt: utcNowIso(now),
      updatedAt: utcNowIso(now),
    }
    this.tickets.set(ticket.ticketId, ticket)
    this.#event(ticket, 'created', `${kind} · ${risk} · tier ${tier}`)

    const assignTo =
      typeof input.assign_to === 'string' && input.assign_to.trim() ? input.assign_to.trim() : ''
    let assignError = null
    if (assignTo && ticket.status === 'pending') {
      try {
        this.offer(ticket.ticketId, assignTo, { now })
      } catch (error) {
        if (!(error instanceof BoardError)) throw error
        assignError = error.code
      }
    }

    if (ticket.status === 'pending') this.announceOpen(ticket)
    this.touch()

    return { ticket: this.ticketView(ticket), assign_error: assignError }
  }

  /** 指定或自动挑一个够格的复核人；受派人不能复核自己。 */
  #pickReviewer(ticket, assignment) {
    const exclude = assignment?.memberId ?? null
    const threshold = Math.max(1, Number(ticket.tier) || 1)
    if (ticket.reviewerMemberId) {
      const member = this.room.getMember(ticket.reviewerMemberId)
      if (member && member.memberId !== exclude && memberAgent(member).cultivation >= threshold) {
        return member.memberId
      }
      return null
    }
    let best = null
    for (const member of this.room.members?.values?.() ?? []) {
      if (member.status !== 'active' || member.memberId === exclude) continue
      const agent = memberAgent(member)
      if (agent.cultivation < threshold) continue
      if (!best || agent.cultivation > best.cultivation) {
        best = { memberId: member.memberId, cultivation: agent.cultivation }
      }
    }
    return best?.memberId ?? null
  }

  #requireMandate(ticket, now = this.clock()) {
    const expiresAt = Date.parse(ticket.mandate?.expires_at ?? '')
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      throw new BoardError(409, 'mandate_expired', '师门令已过期，需要重新签发')
    }
  }

  /** 任务时间线：只保留最近 50 条，进视图/历史时再截断。 */
  #event(ticket, type, detail = '') {
    if (!Array.isArray(ticket.events)) ticket.events = []
    ticket.events.push({
      at: utcNowIso(this.clock()),
      type,
      detail: String(detail ?? '').slice(0, 200),
    })
    if (ticket.events.length > 50) ticket.events.splice(0, ticket.events.length - 50)
  }

  #priceFor(usage) {
    if (!this.priceTable || !usage?.provider || !usage?.model) return null
    return this.priceTable.get(`${usage.provider}/${usage.model}`) ?? null
  }

  /** 按已记录的 token 与价格表评估预算；没有可比较项时返回 null。 */
  #evaluateBudget(ticket) {
    const budget = ticket.budget ?? {}
    const usage = ticket.usage ?? {}
    const checks = []
    const push = (kind, used, limit) => {
      if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
        checks.push({ kind, used, limit })
      }
    }
    push('input_tokens', usage.input_tokens, budget.max_input_tokens)
    push('output_tokens', usage.output_tokens, budget.max_output_tokens)

    let cost = null
    const price = this.#priceFor(usage)
    if (price && Number.isFinite(usage.input_tokens)) {
      const cached = Number.isFinite(usage.cache_read_tokens) ? usage.cache_read_tokens : 0
      const fresh = Math.max(0, usage.input_tokens - cached)
      const output = Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0
      cost = fresh * price.input + cached * (price.cache_read ?? price.input) + output * price.output
    }
    const hasCostLimit = Number.isFinite(budget.max_cost) && budget.max_cost > 0
    if (hasCostLimit) {
      if (cost === null) {
        return { status: 'unknown', reason: 'cost_unknown', checks, usage }
      }
      checks.push({ kind: 'cost', used: cost, limit: budget.max_cost })
    }
    if (checks.length === 0) return null

    const ratio = Math.max(...checks.map((item) => item.used / item.limit))
    const status = checks.some((item) => item.used >= item.limit)
      ? 'exceeded'
      : ratio >= 0.8
        ? 'warning'
        : 'ok'
    return {
      status,
      ratio,
      checks,
      cost,
      currency: budget.currency ?? this.priceCurrency ?? null,
      usage,
    }
  }

  #dependenciesMet(dependsOn) {
    return dependsOn.every((dependencyId) => this.getTicket(dependencyId)?.status === 'completed')
  }

  /** 前置任务完成后，把因此解锁的任务放回悬赏（或直接回派给原定仙徒）。 */
  #releaseDependents(completedTicketId = null) {
    const released = []
    for (const ticket of this.tickets.values()) {
      if (ticket.status !== 'blocked' || ticket.lastReasonCode !== 'waiting_dependency') continue
      if (completedTicketId && !ticket.dependsOn.includes(completedTicketId)) continue
      if (!this.#dependenciesMet(ticket.dependsOn)) continue
      ticket.status = 'pending'
      ticket.lastReasonCode = null
      ticket.revision += 1
      ticket.updatedAt = utcNowIso(this.clock())
      released.push(ticket)
    }
    for (const ticket of released) {
      if (ticket.desiredAssignee) {
        try {
          this.offer(ticket.ticketId, ticket.desiredAssignee)
          continue
        } catch {
          /* 原定仙徒不在了，退回悬赏 */
        }
      }
      this.announceOpen(ticket)
    }
    if (released.length > 0) this.touch()
    return released.length
  }

  /** 前置失败或取消时，依赖它的任务一并失败，避免永久挂着。 */
  #failDependents(failedTicketId, reason) {
    const failed = []
    for (const ticket of this.tickets.values()) {
      if (ticket.status !== 'blocked' || ticket.lastReasonCode !== 'waiting_dependency') continue
      if (!ticket.dependsOn.includes(failedTicketId)) continue
      ticket.status = 'failed'
      ticket.lastReasonCode = null
      ticket.result = {
        decision: 'dependency_failed',
        note: `前置任务 ${failedTicketId} 未完成（${reason}）`,
        at: utcNowIso(this.clock()),
      }
      ticket.revision += 1
      ticket.updatedAt = ticket.result.at
      this.archiveTicket(ticket, 'dependency_failed')
      failed.push(ticket)
    }
    if (failed.length > 0) this.touch()
    return failed.length
  }

  /** 阵眼定向派差。 */
  offer(ticketId, memberId, { now = this.clock() } = {}) {
    const ticket = this.requireTicket(ticketId)
    this.#requireMandate(ticket, now)
    if (ticket.status !== 'pending') {
      throw new BoardError(409, 'ticket_not_offerable', `任务当前为 ${ticket.status}，只有 pending 可派差`)
    }
    const member = this.room.getMember(memberId)
    const reason = this.eligibility(ticket, member)
    if (reason) {
      throw new BoardError(409, reason, ineligibleMessage(reason), {
        ticket_id: ticket.ticketId,
        member_id: memberId,
      })
    }
    this.startAttempt(ticket, member, 'host', now)
    this.#event(ticket, 'offered', member.name)
    return { ticket: this.ticketView(ticket) }
  }

  /** 悬赏认领：先到先得，服务端单线程，天然互斥。 */
  claim(ticketId, member, { now = this.clock() } = {}) {
    const ticket = this.requireTicket(ticketId)
    this.#requireMandate(ticket, now)
    if (ticket.status !== 'pending') {
      throw new BoardError(409, 'ticket_not_claimable', `任务当前为 ${ticket.status}，只有 pending 可认领`)
    }
    const reason = this.eligibility(ticket, member)
    if (reason) {
      throw new BoardError(409, reason, ineligibleMessage(reason), {
        ticket_id: ticket.ticketId,
        member_id: member.memberId,
      })
    }
    this.startAttempt(ticket, member, 'claim', now)
    this.#event(ticket, 'claimed', member.name)
    return { ticket: this.ticketView(ticket) }
  }

  startAttempt(ticket, member, source, now) {
    const assignment = {
      assignmentId: newId('asg'),
      ticketId: ticket.ticketId,
      memberId: member.memberId,
      memberName: member.name,
      source,
      status: 'offered',
      liveness: 'live',
      livenessReason: null,
      lastReportSeq: 0,
      outcome: null,
      summary: '',
      lastActivity: '',
      lastActivityAt: null,
      // 逐次工具审批：{approvalId, tool, reason, status, at, decidedAt}
      approvals: [],
      offeredAt: utcNowIso(now),
      acceptedAt: null,
      startedAt: null,
      settledAt: null,
      interruptReason: null,
    }
    this.assignments.set(assignment.assignmentId, assignment)
    this.reports.set(assignment.assignmentId, [])

    ticket.currentAssignmentId = assignment.assignmentId
    ticket.attempts.push(assignment.assignmentId)
    ticket.status = 'offered'
    // 重入阵后 member_id 变了：把属主对齐到当前成员，便于看板显示与后续校验。
    if (ticket.kind === 'workspace' && ticket.execution.hostMemberId !== member.memberId) {
      ticket.execution.hostMemberId = member.memberId
    }
    ticket.revision += 1
    ticket.updatedAt = utcNowIso(now)

    this.room.publish(member.memberId, {
      type: 'task.offered',
      data: {
        ticket_id: ticket.ticketId,
        assignment_id: assignment.assignmentId,
        title: ticket.title,
        kind: ticket.kind,
        source,
      },
    })
    this.touch()
    return assignment
  }

  /** 领命。重复调用幂等。 */
  accept(assignmentId, member, { now = this.clock() } = {}) {
    const assignment = this.requireAssignment(assignmentId)
    this.requireOwner(assignment, member)
    const ticket = this.requireTicket(assignment.ticketId)
    if (!ACTIVE_ASSIGNMENT.has(assignment.status)) {
      if (assignment.status === 'reported' || assignment.status === 'settled') {
        return { assignment: this.assignmentView(assignment), ticket: this.ticketView(ticket) }
      }
      throw new BoardError(409, 'assignment_not_active', `派差当前为 ${assignment.status}`)
    }
    if (assignment.status !== 'offered') {
      return { assignment: this.assignmentView(assignment), ticket: this.ticketView(ticket) }
    }
    assignment.status = 'accepted'
    assignment.acceptedAt = utcNowIso(now)
    if (ticket.status === 'offered') ticket.status = 'accepted'
    ticket.revision += 1
    ticket.updatedAt = utcNowIso(now)
    this.#event(ticket, 'accepted', member.name)
    this.touch()
    return { assignment: this.assignmentView(assignment), ticket: this.ticketView(ticket) }
  }

  /**
   * 回禀。`seq` 由仙徒侧分配：缺省时服务端补 `last+1`；同序号重复提交幂等；
   * 小于 last 的序号按乱序拒绝。
   */
  report(assignmentId, member, payload, { now = this.clock() } = {}) {
    if (!isPlainObject(payload)) throw new BoardError(400, 'invalid_request', '请求体必须是 JSON 对象')
    const assignment = this.requireAssignment(assignmentId)
    const ticket = this.requireTicket(assignment.ticketId)
    this.requireOwner(assignment, member)

    if (ticket.currentAssignmentId !== assignment.assignmentId) {
      // 先判「这次尝试是否已结束」：取消/重派都会把 current 置空，
      // 对仙徒来说更准确的错误是「派差已结束」，而不是「被取代」。
      if (TERMINAL_ASSIGNMENT.has(assignment.status)) {
        throw new BoardError(409, 'report_after_terminal', '派差已结束，不能再回禀')
      }
      throw new BoardError(409, 'assignment_superseded', '该派差已被新的派差取代')
    }
    if (TERMINAL_ASSIGNMENT.has(assignment.status)) {
      throw new BoardError(409, 'report_after_terminal', '派差已结束，不能再回禀')
    }

    const status = payload.status
    if (!REPORT_STATUSES.includes(status)) {
      throw new BoardError(400, 'invalid_request', `status 必须是 ${REPORT_STATUSES.join('/')}`)
    }

    const requestedSeq = payload.seq
    if (requestedSeq !== undefined && requestedSeq !== null) {
      if (!Number.isInteger(requestedSeq) || requestedSeq < 1) {
        throw new BoardError(400, 'invalid_request', 'seq 必须是正整数')
      }
    }
    const seq = Number.isInteger(requestedSeq) && requestedSeq > 0
      ? requestedSeq
      : assignment.lastReportSeq + 1
    if (seq < assignment.lastReportSeq) {
      throw new BoardError(409, 'report_seq_conflict', `seq ${seq} 小于已收到的最新序号 ${assignment.lastReportSeq}`)
    }
    if (seq === assignment.lastReportSeq) {
      const existing = this.reportsOf(assignment).find((item) => item.seq === seq)
      if (existing) {
        return { report: existing, assignment: this.assignmentView(assignment), ticket: this.ticketView(ticket), duplicate: true }
      }
    }

    const report = {
      report_id: newId('rpt'),
      ticket_id: ticket.ticketId,
      assignment_id: assignment.assignmentId,
      member_id: member.memberId,
      seq,
      status,
      summary: optionalText(payload.summary, 'summary', 4_000),
      reasonCode: optionalText(payload.reason_code, 'reason_code', 64) || null,
      // artifacts 里可能放 worktree 绝对路径，允许到 1024。
      artifacts: stringList(payload.artifacts, 'artifacts', 32, 1024),
      usage: isPlainObject(payload.usage) ? { ...payload.usage } : {},
      at: utcNowIso(now),
    }
    this.appendReport(assignment, report)

    assignment.lastReportSeq = seq
    assignment.lastActivity = report.summary
    assignment.lastActivityAt = report.at
    if (assignment.status === 'offered') {
      assignment.status = 'accepted'
      assignment.acceptedAt = assignment.acceptedAt ?? report.at
    }
    if (assignment.status === 'accepted') assignment.status = 'running'
    if (!assignment.startedAt) assignment.startedAt = report.at
    assignment.liveness = 'live'
    assignment.livenessReason = null

    ticket.lastReportStatus = status
    ticket.lastReasonCode = report.reasonCode
    ticket.activity = report.summary
    if (report.usage && Object.keys(report.usage).length > 0) {
      ticket.usage = sanitizeUsage(report.usage)
      ticket.budgetStatus = this.#evaluateBudget(ticket)
    }
    ticket.updatedAt = report.at
    this.#event(ticket, `report.${status}`, report.summary)

    if (status === 'progress') {
      // blocked 也能回到 running：仙徒拿到答复后继续干活，看板不该一直挂着「等人」。
      if (ticket.status === 'offered' || ticket.status === 'accepted') {
        ticket.status = 'running'
      } else if (ticket.status === 'blocked') {
        // 离开 blocked 是阵眼关心的事（待办数变了），这一条要唤醒；先改状态再通知。
        ticket.status = 'running'
        ticket.revision += 1
        this.touch()
      }
      // 普通进度不推进 seq、不触发宿主刷新：阵眼不该被进度刷屏。
      return { report, assignment: this.assignmentView(assignment), ticket: this.ticketView(ticket) }
    }

    if (status === 'question' || status === 'blocked') {
      if (status === 'question') {
        ticket.question = {
          text: report.summary,
          options: stringList(payload.options, 'options', 8, 200),
          asked_at: report.at,
          answered_at: null,
          answer: null,
        }
      }
      ticket.status = 'blocked'
      ticket.revision += 1
      this.touch()
      return { report, assignment: this.assignmentView(assignment), ticket: this.ticketView(ticket) }
    }

    assignment.status = 'reported'
    assignment.outcome = status
    assignment.summary = report.summary
    assignment.settledAt = report.at
    ticket.status = 'reported'
    ticket.revision += 1
    this.touch()
    return { report, assignment: this.assignmentView(assignment), ticket: this.ticketView(ticket) }
  }

  /** 仙徒请求一次工具审批；阵眼在观星台上决定。 */
  requestApproval(assignmentId, member, { tool = '', reason = '', now = this.clock() } = {}) {
    const assignment = this.requireAssignment(assignmentId)
    const ticket = this.requireTicket(assignment.ticketId)
    this.requireOwner(assignment, member)
    if (!ACTIVE_ASSIGNMENT.has(assignment.status)) {
      throw new BoardError(409, 'assignment_not_active', `派差当前为 ${assignment.status}`)
    }
    if (assignment.approvals.some((item) => item.status === 'pending')) {
      throw new BoardError(409, 'approval_pending', '已有待审批的请求')
    }
    const approval = {
      approvalId: newId('apv'),
      tool: optionalText(tool, 'tool', 64),
      reason: optionalText(reason, 'reason', 500),
      status: 'pending',
      at: utcNowIso(now),
      decidedAt: null,
      note: '',
    }
    assignment.approvals.push(approval)
    ticket.activity = `等待审批：${approval.tool || '工具操作'}`
    ticket.updatedAt = approval.at
    this.touch(now)
    return { approval: this.approvalView(assignment, approval), ticket: this.ticketView(ticket) }
  }

  /** 阵主决定一次审批。只影响这一条请求，不改任务级授权。 */
  decideApproval(ticketId, approvalId, { allow = false, note = '', now = this.clock() } = {}) {
    const ticket = this.requireTicket(ticketId)
    const assignment = this.currentAssignment(ticket) ?? this.lastAssignment(ticket)
    if (!assignment) throw new BoardError(404, 'assignment_not_found', '派差不存在')
    const approval = assignment.approvals.find((item) => item.approvalId === approvalId)
    if (!approval) throw new BoardError(404, 'approval_not_found', '审批请求不存在')
    if (approval.status !== 'pending') {
      return { approval: this.approvalView(assignment, approval), ticket: this.ticketView(ticket) }
    }
    approval.status = allow ? 'allowed' : 'denied'
    approval.decidedAt = utcNowIso(now)
    approval.note = optionalText(note, 'note', 500)
    ticket.activity = allow ? `已允许一次：${approval.tool || '工具操作'}` : `已拒绝：${approval.tool || '工具操作'}`
    ticket.updatedAt = approval.decidedAt
    // 推给仙徒：它正卡在这次审批上，别让每 800ms 轮询一次。
    this.room.publish(assignment.memberId, {
      type: 'approval.decided',
      data: {
        assignment_id: assignment.assignmentId,
        approval_id: approval.approvalId,
        status: approval.status,
        note: approval.note,
      },
    })
    this.touch(now)
    return { approval: this.approvalView(assignment, approval), ticket: this.ticketView(ticket) }
  }

  /** 仙徒轮询审批结果。 */
  getApproval(assignmentId, approvalId, member) {
    const assignment = this.requireAssignment(assignmentId)
    this.requireOwner(assignment, member)
    const approval = assignment.approvals.find((item) => item.approvalId === approvalId)
    if (!approval) throw new BoardError(404, 'approval_not_found', '审批请求不存在')
    return { approval: this.approvalView(assignment, approval) }
  }

  approvalView(assignment, approval) {
    return {
      approval_id: approval.approvalId,
      assignment_id: assignment.assignmentId,
      ticket_id: assignment.ticketId,
      tool: approval.tool,
      reason: approval.reason,
      status: approval.status,
      at: approval.at,
      decided_at: approval.decidedAt,
      note: approval.note,
    }
  }

  /** 仙徒主动放弃；计入派差失败，连续 3 次熔断。 */
  abandon(assignmentId, member, { reason = '', now = this.clock() } = {}) {
    const assignment = this.requireAssignment(assignmentId)
    const ticket = this.requireTicket(assignment.ticketId)
    this.requireOwner(assignment, member)
    if (!ACTIVE_ASSIGNMENT.has(assignment.status)) {
      throw new BoardError(409, 'assignment_not_active', `派差当前为 ${assignment.status}`)
    }
    assignment.status = 'abandoned'
    assignment.outcome = 'abandoned'
    assignment.summary = optionalText(reason, 'reason', 1_000)
    assignment.settledAt = utcNowIso(now)
    ticket.currentAssignmentId = null
    ticket.revision += 1
    ticket.updatedAt = utcNowIso(now)
    this.recordAttemptFailure(ticket, 'abandoned')
    if (ticket.status !== 'failed') {
      ticket.status = 'pending'
      this.announceOpen(ticket)
    }
    this.touch()
    return { ticket: this.ticketView(ticket), assignment: this.assignmentView(assignment) }
  }

  /** 取消任务（阵主）；在途派差按 interrupted 收口。 */
  cancel(ticketId, { reason = '', now = this.clock() } = {}) {
    const ticket = this.requireTicket(ticketId)
    if (ticket.status === 'canceled') return { ticket: this.ticketView(ticket) }
    // 已回禀的任务只能验收，不能再取消：否则「做完了」和「取消了」会同时成立。
    if (FINAL_TICKET.has(ticket.status) || ticket.status === 'reported' || ticket.status === 'verifying') {
      throw new BoardError(409, 'task_not_cancelable', `任务已 ${ticket.status}，只能走验收`)
    }
    const assignment = this.currentAssignment(ticket)
    if (assignment && ACTIVE_ASSIGNMENT.has(assignment.status)) {
      assignment.status = 'interrupted'
      assignment.interruptReason = 'host_canceled'
      assignment.settledAt = utcNowIso(now)
      this.room.publish(assignment.memberId, {
        type: 'task.canceled',
        data: { ticket_id: ticket.ticketId, assignment_id: assignment.assignmentId, reason },
      })
    }
    ticket.status = 'canceled'
    ticket.currentAssignmentId = null
    ticket.result = { decision: 'canceled', note: optionalText(reason, 'reason', 1_000), at: utcNowIso(now) }
    ticket.revision += 1
    ticket.updatedAt = ticket.result.at
    this.#event(ticket, 'canceled', ticket.result.note)
    this.archiveTicket(ticket, 'canceled')
    this.#failDependents(ticket.ticketId, 'canceled')
    this.touch()
    return { ticket: this.ticketView(ticket) }
  }

  /**
   * 验收：只有阵主能决定结道果；`accept` + `done` 才入 completed。
   * 洪/荒阶与破阵、传道先落到 `verifying`，第二次 accept 才算护道复核通过。
   */
  verify(ticketId, { decision, note = '', expectedRevision, now = this.clock() } = {}) {
    const ticket = this.requireTicket(ticketId)
    if (ticket.status !== 'reported' && ticket.status !== 'verifying') {
      throw new BoardError(409, 'ticket_not_verifiable', `任务当前为 ${ticket.status}，只有 reported / verifying 可验收`)
    }
    if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== ticket.revision) {
      throw new BoardError(409, 'revision_conflict', `revision 已变为 ${ticket.revision}`)
    }
    if (decision !== 'accept' && decision !== 'reject') {
      throw new BoardError(400, 'invalid_request', 'decision 必须是 accept 或 reject')
    }

    const assignment = this.currentAssignment(ticket)
    const stage = ticket.status === 'verifying' ? 'guardian' : 'initial'
    const guard = needsGuardianReview(ticket)

    // 驳回：无论初验还是复核，直接失败，不入功德。
    if (decision === 'reject') {
      if (assignment) assignment.status = 'settled'
      ticket.status = 'failed'
      ticket.result = {
        decision: 'reject',
        stage,
        note: optionalText(note, 'note', 1_000),
        outcome: assignment?.outcome ?? null,
        at: utcNowIso(now),
      }
      ticket.revision += 1
      ticket.updatedAt = ticket.result.at
      this.#event(ticket, 'rejected', ticket.result.note)
      this.archiveTicket(ticket, guard ? 'guardian_rejected' : 'verified')
      this.#failDependents(ticket.ticketId, 'rejected')
      this.touch()
      return { ticket: this.ticketView(ticket) }
    }

    // 初验通过但需要护道：停在 verifying，等第二次确认。
    if (guard && stage === 'initial') {
      ticket.status = 'verifying'
      ticket.reviewerMemberId = this.#pickReviewer(ticket, assignment)
      ticket.reviewError = ticket.reviewerMemberId ? null : 'no_reviewer'
      this.#event(
        ticket,
        'verifying',
        ticket.reviewerMemberId ? `复核人 ${ticket.reviewerMemberId}` : '没有合格复核人',
      )
      if (ticket.reviewerMemberId) {
        this.room.publish(ticket.reviewerMemberId, {
          type: 'review.requested',
          data: { ticket_id: ticket.ticketId, title: ticket.title, tier: ticket.tier },
        })
      }
      ticket.initialReview = {
        at: utcNowIso(now),
        note: optionalText(note, 'note', 1_000),
      }
      ticket.result = {
        decision: 'accept',
        stage: 'initial',
        note: ticket.initialReview.note,
        outcome: assignment?.outcome ?? null,
        at: ticket.initialReview.at,
      }
      ticket.revision += 1
      ticket.updatedAt = ticket.result.at
      this.touch()
      return { ticket: this.ticketView(ticket) }
    }

    // 复核通过：结道果、入功德。
    return this.#completeTicket(ticket, {
      assignment,
      decision: 'accept',
      note,
      reviewer: { kind: 'host', member_id: null, member_name: '阵主' },
      guarded: guard,
      now,
    })
  }

  /** 成员复核：只有被指定的复核人、且不是受派人才能决定。 */
  reviewByMember(ticketId, member, { decision, note = '', now = this.clock() } = {}) {
    const ticket = this.requireTicket(ticketId)
    if (ticket.status !== 'verifying') {
      throw new BoardError(409, 'ticket_not_under_review', '该任务不在护道复核阶段')
    }
    if (decision !== 'accept' && decision !== 'reject') {
      throw new BoardError(400, 'invalid_request', 'decision 必须是 accept 或 reject')
    }
    const assignment = this.currentAssignment(ticket)
    if (assignment && assignment.memberId === member?.memberId) {
      throw new BoardError(403, 'reviewer_is_assignee', '受派人不能复核自己的任务')
    }
    if (ticket.reviewerMemberId !== member?.memberId) {
      throw new BoardError(403, 'not_reviewer', '不是本次复核指定的复核人')
    }
    return this.#completeTicket(ticket, {
      assignment,
      decision,
      note,
      reviewer: { kind: 'member', member_id: member.memberId, member_name: member.name ?? null },
      guarded: true,
      now,
    })
  }

  #completeTicket(ticket, { assignment, decision, note, reviewer, guarded, now }) {
    if (decision === 'reject') {
      if (assignment) assignment.status = 'settled'
      ticket.status = 'failed'
      ticket.result = {
        decision: 'reject',
        stage: 'guardian',
        reviewer,
        note: optionalText(note, 'note', 1_000),
        outcome: assignment?.outcome ?? null,
        at: utcNowIso(now),
      }
      ticket.revision += 1
      ticket.updatedAt = ticket.result.at
      this.#event(ticket, 'rejected', ticket.result.note)
      this.archiveTicket(ticket, 'guardian_rejected')
      this.#failDependents(ticket.ticketId, 'rejected')
      this.touch()
      return { ticket: this.ticketView(ticket) }
    }
    if (assignment) assignment.status = 'settled'
    const accepted = assignment?.outcome === 'done'
    ticket.status = accepted ? 'completed' : 'failed'
    if (accepted) {
      const record = {
        merit_id: newId('mrt'),
        ticket_id: ticket.ticketId,
        title: ticket.title,
        member_id: assignment?.memberId ?? null,
        member_name: assignment?.memberName ?? null,
        tier: ticket.tier,
        risk: ticket.risk,
        points: meritPoints(ticket),
        verified_at: utcNowIso(now),
      }
      this.meritRecords.push(record)
      if (this.meritRecords.length > MAX_MERIT_RECORDS) {
        this.meritRecords.splice(0, this.meritRecords.length - MAX_MERIT_RECORDS)
      }
      ticket.merit = record
      this.onMeritChange?.(this.meritRecords)
    }
    ticket.result = {
      decision: 'accept',
      stage: guarded ? 'guardian' : 'initial',
      reviewer,
      note: optionalText(note, 'note', 1_000),
      outcome: assignment?.outcome ?? null,
      at: utcNowIso(now),
    }
    ticket.revision += 1
    ticket.updatedAt = ticket.result.at
    this.#event(ticket, 'completed', `reviewer=${reviewer.kind}`)
    this.archiveTicket(ticket, guarded ? 'verified_guarded' : 'verified')
    if (ticket.status === 'completed') this.#releaseDependents(ticket.ticketId)
    else this.#failDependents(ticket.ticketId, 'failed')
    this.touch()
    return { ticket: this.ticketView(ticket) }
  }

  /** 阵眼回答仙徒的提问：解除 blocked，把答案写回。 */
  answerQuestion(ticketId, { answer = '', now = this.clock() } = {}) {
    const ticket = this.requireTicket(ticketId)
    const text = optionalText(answer, 'answer', 2_000)
    if (ticket.status !== 'blocked' || ticket.lastReportStatus !== 'question' || !ticket.question) {
      throw new BoardError(409, 'ticket_not_awaiting_answer', '该任务不在等待回答')
    }
    if (ticket.question.answer !== null) {
      return { ticket: this.ticketView(ticket) }
    }
    ticket.question.answer = text
    ticket.question.answered_at = utcNowIso(now)
    ticket.status = 'running'
    ticket.lastReasonCode = null
    ticket.activity = `已回答：${text.slice(0, 120)}`
    ticket.revision += 1
    ticket.updatedAt = ticket.question.answered_at
    const assignment = this.currentAssignment(ticket)
    if (assignment) {
      this.room.publish(assignment.memberId, {
        type: 'question.answered',
        data: {
          ticket_id: ticket.ticketId,
          assignment_id: assignment.assignmentId,
          answer: text,
        },
      })
    }
    this.#event(ticket, 'answered', text)
    this.touch(now)
    return { ticket: this.ticketView(ticket) }
  }

  /** 仙徒轮询回答。 */
  getQuestion(assignmentId, member) {
    const assignment = this.requireAssignment(assignmentId)
    this.requireOwner(assignment, member)
    const ticket = this.requireTicket(assignment.ticketId)
    return {
      question: ticket.question
        ? {
            ticket_id: ticket.ticketId,
            text: ticket.question.text,
            options: ticket.question.options,
            asked_at: ticket.question.asked_at,
            answered_at: ticket.question.answered_at,
            answer: ticket.question.answer,
          }
        : null,
    }
  }

  /**
   * 危险操作定夺。允许后才把 `execution.danger` 置真并回到悬赏；拒绝则直接失败。
   * 只有因 `needs_authorization` 阻塞的任务可以走这里，避免变成通用状态后门。
   */
  authorize(ticketId, { allow = false, note = '', now = this.clock() } = {}) {
    const ticket = this.requireTicket(ticketId)
    if (ticket.status !== 'blocked' || ticket.lastReasonCode !== 'needs_authorization') {
      throw new BoardError(409, 'ticket_not_awaiting_authorization', '该任务不在等待危险操作授权')
    }
    const assignment = this.currentAssignment(ticket)
    if (assignment) {
      assignment.status = 'interrupted'
      assignment.interruptReason = allow ? 'authorized' : 'authorization_denied'
      assignment.settledAt = utcNowIso(now)
    }
    ticket.currentAssignmentId = null
    ticket.lastReasonCode = null

    if (!allow) {
      ticket.status = 'failed'
      ticket.result = {
        decision: 'authorization_denied',
        note: optionalText(note, 'note', 1_000),
        at: utcNowIso(now),
      }
      ticket.revision += 1
      ticket.updatedAt = ticket.result.at
      this.#event(ticket, 'authorization_denied', ticket.result.note)
      this.archiveTicket(ticket, 'authorization_denied')
      this.#failDependents(ticket.ticketId, 'authorization_denied')
      this.touch(now)
      return { ticket: this.ticketView(ticket) }
    }

    const previousMemberId = assignment?.memberId ?? null
    ticket.execution.danger = true
    this.#event(ticket, 'authorized', note)
    ticket.status = 'pending'
    ticket.revision += 1
    ticket.updatedAt = utcNowIso(now)

    // 授权后直接把活儿还给原来那台机器：既避免它落到没有文件的人手里，也省一次认领。
    if (previousMemberId) {
      try {
        this.offer(ticket.ticketId, previousMemberId, { now })
      } catch {
        this.announceOpen(ticket)
      }
    } else {
      this.announceOpen(ticket)
    }
    this.touch(now)
    return { ticket: this.ticketView(ticket) }
  }

  /**
   * 任务进入终态时归档：任务快照 + 各次尝试的回禀。
   * 只在第一次调用时生效，避免 verify/cancel/熔断重复写同一条。
   */
  archiveTicket(ticket, reason) {
    if (!ticket || ticket.historyId) return null
    const assignment = this.lastAssignment(ticket)
    const reports = []
    for (const assignmentId of ticket.attempts) {
      const attempt = this.getAssignment(assignmentId)
      for (const report of this.reports.get(assignmentId) ?? []) {
        reports.push({
          seq: report.seq,
          status: report.status,
          summary: report.summary,
          at: report.at,
          member_name: attempt?.memberName ?? null,
        })
      }
    }
    const record = {
      history_id: newId('hst'),
      ticket_id: ticket.ticketId,
      title: ticket.title,
      goal: ticket.goal,
      kind: ticket.kind,
      tier: ticket.tier,
      risk: ticket.risk,
      status: ticket.status,
      reason,
      decision: ticket.result?.decision ?? null,
      note: ticket.result?.note ?? '',
      merit_points: ticket.merit?.points ?? null,
      assignee: assignment
        ? { member_id: assignment.memberId, member_name: assignment.memberName }
        : null,
      attempts: ticket.attempts.length,
      created_at: ticket.createdAt,
      finished_at: ticket.result?.at ?? utcNowIso(this.clock()),
      reports: reports.slice(-MAX_HISTORY_REPORTS),
      reviewer: ticket.result?.reviewer ?? null,
      mandate_id: ticket.mandate?.mandate_id ?? null,
      events: (ticket.events ?? []).slice(-30),
    }
    ticket.historyId = record.history_id
    this.historyRecords.push(record)
    if (this.historyRecords.length > MAX_HISTORY_RECORDS) {
      this.historyRecords.splice(0, this.historyRecords.length - MAX_HISTORY_RECORDS)
    }
    this.onHistoryChange?.(this.historyRecords)
    return record
  }

  loadHistory(records) {
    if (!Array.isArray(records)) return 0
    this.historyRecords = records
      .filter((item) => item && typeof item.history_id === 'string')
      .slice(-MAX_HISTORY_RECORDS)
    return this.historyRecords.length
  }

  history({ limit = 50 } = {}) {
    const size = Math.max(1, Math.min(MAX_HISTORY_RECORDS, Number(limit) || 50))
    return { records: this.historyRecords.slice(-size).reverse() }
  }

  /** 读回历史账本（开阵时由宿主调用）。 */
  loadMerit(records) {
    if (!Array.isArray(records)) return 0
    this.meritRecords = records
      .filter((item) => item && typeof item.merit_id === 'string')
      .slice(-MAX_MERIT_RECORDS)
    return this.meritRecords.length
  }

  /** 功德视图：最近记录 + 按仙徒汇总。 */
  merit({ limit = 100 } = {}) {
    const records = this.meritRecords.slice(-Math.max(1, Math.min(500, Number(limit) || 100))).reverse()
    const totals = new Map()
    for (const record of this.meritRecords) {
      const key = record.member_id ?? 'unknown'
      const entry = totals.get(key) ?? {
        member_id: record.member_id,
        member_name: record.member_name,
        points: 0,
        tickets: 0,
      }
      entry.points += record.points ?? 0
      entry.tickets += 1
      entry.member_name = record.member_name ?? entry.member_name
      totals.set(key, entry)
    }
    return {
      total: this.meritRecords.reduce((sum, record) => sum + (record.points ?? 0), 0),
      records,
      members: [...totals.values()].sort((left, right) => right.points - left.points),
    }
  }

  /**
   * 跨阵接回：导入另一阵的任务板快照。
   * 成员 id 是阵内局部的，所以 workspace 任务按 device_id 重新绑定；
   * 目标设备不在本阵时先留空，等它入阵后再绑。
   */
  importExternalState(state, { now = this.clock(), strategy = 'skip' } = {}) {
    const incoming = Array.isArray(state?.tickets) ? state.tickets : []
    if (incoming.length === 0) return { restored: 0, skipped: [], conflicts: [] }

    const before = new Set(this.tickets.keys())
    const overwritten = new Set()
    const conflicts = []

    // 覆盖只允许「还没有派差、且未进入执行」的任务；进行中的一律保留并记冲突。
    if (strategy === 'overwrite') {
      for (const raw of incoming) {
        const ticketId = String(raw?.ticketId ?? '')
        if (!ticketId || !this.tickets.has(ticketId)) continue
        const existing = this.tickets.get(ticketId)
        if (existing.currentAssignmentId || !['pending', 'blocked'].includes(existing.status)) {
          conflicts.push({ ticket_id: ticketId, reason: 'ticket_active' })
          continue
        }
        this.tickets.delete(ticketId)
        overwritten.add(ticketId)
      }
    }

    const count = this.importState(state, { now })

    // 重绑：导入进来的 workspace 任务按设备找回成员
    let rebound = 0
    for (const raw of incoming) {
      const ticketId = String(raw?.ticketId ?? '')
      const ticket = this.tickets.get(ticketId)
      if (!ticket || ticket.kind !== 'workspace') continue
      const isNew = !before.has(ticketId) || overwritten.has(ticketId)
      if (!isNew) continue
      if (this.room.getMember(ticket.execution.hostMemberId)) continue
      const match = this.#memberByDevice(ticket.execution.hostDeviceId)
      if (!match) {
        ticket.execution.hostMemberId = null
        continue
      }
      ticket.execution.hostMemberId = match.memberId
      this.#event(ticket, 'rebound', match.name ?? match.memberId)
      rebound += 1
    }

    const restoredIds = new Set()
    for (const raw of incoming) {
      const ticketId = String(raw?.ticketId ?? '')
      if (!ticketId) continue
      if (this.tickets.has(ticketId) && (!before.has(ticketId) || overwritten.has(ticketId))) {
        restoredIds.add(ticketId)
      }
    }
    const conflictIds = new Set(conflicts.map((item) => item.ticket_id))
    const skipped = []
    for (const raw of incoming) {
      const ticketId = String(raw?.ticketId ?? '')
      if (!ticketId || conflictIds.has(ticketId) || restoredIds.has(ticketId)) continue
      skipped.push(ticketId)
    }

    if (count > 0 || rebound > 0) this.touch(now)
    return { restored: count, skipped, conflicts }
  }

  /** 设备入阵后，把等它的 workspace 任务绑回来。 */
  bindWorkspacesFor(member, { now = this.clock() } = {}) {
    if (!member?.deviceId) return 0
    let bound = 0
    for (const ticket of this.tickets.values()) {
      if (ticket.kind !== 'workspace') continue
      if (ticket.execution.hostDeviceId !== member.deviceId) continue
      if (this.room.getMember(ticket.execution.hostMemberId)) continue
      ticket.execution.hostMemberId = member.memberId
      this.#event(ticket, 'rebound', member.name ?? member.memberId)
      if (ticket.status === 'pending') this.announceOpen(ticket)
      bound += 1
    }
    if (bound > 0) this.touch(now)
    return bound
  }

  #memberByDevice(deviceId) {
    if (!deviceId) return null
    for (const member of this.room.members?.values?.() ?? []) {
      if (member.status === 'active' && member.deviceId === deviceId) return member
    }
    return null
  }

  /** 截止时间到点：在途派差中断、任务失败、下游连坐。返回处理条数。 */
  expireDeadlines(now = this.clock()) {
    let changed = 0
    for (const ticket of this.tickets.values()) {
      if (!['pending', 'offered', 'accepted', 'running', 'blocked'].includes(ticket.status)) continue
      const deadlineMs = Date.parse(ticket.deadlineAt ?? '')
      const mandateMs = Date.parse(ticket.mandate?.expires_at ?? '')
      const candidates = [deadlineMs, mandateMs].filter((value) => Number.isFinite(value))
      if (candidates.length === 0) continue
      const at = Math.min(...candidates)
      if (!Number.isFinite(at) || at > now) continue
      const byMandate = Number.isFinite(mandateMs) && mandateMs <= at

      const assignment = this.currentAssignment(ticket)
      if (assignment && ACTIVE_ASSIGNMENT.has(assignment.status)) {
        assignment.status = 'interrupted'
        assignment.interruptReason = byMandate ? 'mandate_expired' : 'deadline'
        assignment.settledAt = utcNowIso(now)
        this.room.publish(assignment.memberId, {
          type: 'task.canceled',
          data: {
            ticket_id: ticket.ticketId,
            assignment_id: assignment.assignmentId,
            reason: byMandate ? 'mandate_expired' : 'deadline',
          },
        })
      }
      ticket.status = 'failed'
      ticket.currentAssignmentId = null
      ticket.result = {
        decision: byMandate ? 'mandate_expired' : 'deadline_exceeded',
        note: byMandate
          ? `师门令已过期（${ticket.mandate.expires_at}）`
          : `已超过截止时间 ${ticket.deadlineAt}`,
        at: utcNowIso(now),
      }
      ticket.revision += 1
      ticket.updatedAt = ticket.result.at
      this.#event(ticket, 'expired', ticket.result.note)
      this.archiveTicket(ticket, byMandate ? 'mandate_expired' : 'deadline_exceeded')
      this.#failDependents(ticket.ticketId, byMandate ? 'mandate_expired' : 'deadline_exceeded')
      changed += 1
    }
    if (changed > 0) this.touch(now)
    return changed
  }

  recordAttemptFailure(ticket, reason) {
    ticket.failureCount += 1
    if (ticket.failureCount >= CIRCUIT_BREAK_FAILURES) {
      ticket.status = 'failed'
      ticket.result = {
        decision: 'circuit_broken',
        note: `连续 ${ticket.failureCount} 次派差未完成（最近一次：${reason}）`,
        at: utcNowIso(this.clock()),
      }
      ticket.currentAssignmentId = null
      this.archiveTicket(ticket, 'circuit_broken')
      this.#failDependents(ticket.ticketId, 'circuit_broken')
    }
  }

  announceOpen(ticket) {
    this.room.broadcast({
      type: 'task.open',
      data: {
        ticket_id: ticket.ticketId,
        title: ticket.title,
        kind: ticket.kind,
        required_skills: ticket.requiredSkills,
        tier: ticket.tier,
        risk: ticket.risk,
      },
    })
  }

  requireOwner(assignment, member) {
    if (!member || assignment.memberId !== member.memberId) {
      throw new BoardError(403, 'forbidden', '该派差不属于本仙徒')
    }
  }

  appendReport(assignment, report) {
    const list = this.reportsOf(assignment)
    list.push(report)
    if (list.length > MAX_REPORTS_PER_ASSIGNMENT) list.splice(0, list.length - MAX_REPORTS_PER_ASSIGNMENT)
  }

  reportsOf(assignment) {
    const key = assignment.assignmentId
    if (!this.reports.has(key)) this.reports.set(key, [])
    return this.reports.get(key)
  }

  // ── 成员生命周期 ────────────────────────────────────────

  /**
   * 租约过期只代表「联系不上」，不重派——重派会让两个 agent 同时改同一份文件。
   * 派差保持原状，只把存活标记降为 unverifiable，等观星台定夺。
   */
  onMemberOffline(memberId, { now = this.clock() } = {}) {
    let changed = false
    for (const assignment of this.assignments.values()) {
      if (assignment.memberId !== memberId || !ACTIVE_ASSIGNMENT.has(assignment.status)) continue
      if (assignment.liveness === 'unverifiable') continue
      assignment.liveness = 'unverifiable'
      assignment.livenessReason = 'member_offline'
      changed = true
    }
    if (changed) this.touch(now)
  }

  onMemberActive(memberId, { now = this.clock() } = {}) {
    let changed = false
    for (const assignment of this.assignments.values()) {
      if (assignment.memberId !== memberId || assignment.liveness === 'live') continue
      assignment.liveness = 'live'
      assignment.livenessReason = null
      changed = true
    }
    if (changed) this.touch(now)
  }

  /** 明确离开（离阵/被踢）：可以回收重派，因为对方确实不在阵中了。 */
  onMemberDeparted(memberId, reason, { now = this.clock() } = {}) {
    const released = []
    for (const ticket of this.tickets.values()) {
      if (FINAL_TICKET.has(ticket.status)) continue
      const assignment = this.currentAssignment(ticket)
      if (!assignment || assignment.memberId !== memberId || !ACTIVE_ASSIGNMENT.has(assignment.status)) continue
      assignment.status = 'interrupted'
      assignment.interruptReason = reason
      assignment.settledAt = utcNowIso(now)
      ticket.currentAssignmentId = null
      ticket.status = 'pending'
      ticket.revision += 1
      ticket.updatedAt = utcNowIso(now)
      released.push(ticket)
    }
    if (released.length === 0) return
    for (const ticket of released) this.announceOpen(ticket)
    this.touch(now)
  }

  /** 阵散：在途派差中断，任务板随阵结束（快照留给宿主归档）。 */
  onRoomClosed({ now = this.clock() } = {}) {
    for (const assignment of this.assignments.values()) {
      if (!ACTIVE_ASSIGNMENT.has(assignment.status)) continue
      assignment.status = 'interrupted'
      assignment.interruptReason = 'room_closed'
      assignment.settledAt = utcNowIso(now)
    }
    this.touch(now)
  }

  // ── 持久化 ──────────────────────────────────────────────

  /**
   * 只导出未终态任务：阵主退出/崩溃后，重开阵能把没做完的活接回来。
   * 在途派差与回禀不导出——重开阵后成员是新会话，旧派差不可能继续。
   */
  exportState({ now = this.clock(), roomName = '' } = {}) {
    const tickets = []
    for (const ticket of this.tickets.values()) {
      if (FINAL_TICKET.has(ticket.status)) continue
      tickets.push({
        ticketId: ticket.ticketId,
        title: ticket.title,
        goal: ticket.goal,
        kind: ticket.kind,
        risk: ticket.risk,
        tier: ticket.tier,
        threadId: ticket.threadId,
        triggerId: ticket.triggerId,
        requiredSkills: ticket.requiredSkills,
        requiredTools: ticket.requiredTools,
        dependsOn: ticket.dependsOn,
        execution: { ...ticket.execution },
        budget: ticket.budget,
        deadlineAt: ticket.deadlineAt,
        createdAt: ticket.createdAt,
      })
    }
    return {
      version: 1,
      saved_at: utcNowIso(now),
      room: { name: typeof roomName === 'string' ? roomName.slice(0, 64) : '' },
      tickets,
    }
  }

  /**
   * 恢复上次未完成的任务。成员会换新 `member_id`，所以 workspace 任务靠
   * `host_device_id` 重新对上；对不上的任务停在悬赏等人。
   */
  importState(state, { now = this.clock() } = {}) {
    if (!isPlainObject(state) || state.version !== 1 || !Array.isArray(state.tickets)) return 0
    const restored = []
    for (const raw of state.tickets) {
      if (!isPlainObject(raw)) continue
      if (typeof raw.title !== 'string' || raw.title.length === 0 || raw.title.length > 200) continue
      if (!KINDS.has(raw.kind) || !RISKS.has(raw.risk)) continue
      if (this.tickets.has(String(raw.ticketId))) continue
      const execution = isPlainObject(raw.execution) ? raw.execution : {}
      const hostMemberId = typeof execution.hostMemberId === 'string' ? execution.hostMemberId : null
      const hostDeviceId = typeof execution.hostDeviceId === 'string' ? execution.hostDeviceId : null
      if (raw.kind === 'workspace' && !hostDeviceId && !hostMemberId) continue

      const ticket = {
        ticketId: typeof raw.ticketId === 'string' ? raw.ticketId : newId('tkt'),
        title: raw.title,
        goal: typeof raw.goal === 'string' ? raw.goal : '',
        kind: raw.kind,
        risk: raw.risk,
        tier: clampInteger(raw.tier, 3, 1, 8),
        threadId: typeof raw.threadId === 'string' ? raw.threadId : null,
        triggerId: typeof raw.triggerId === 'string' ? raw.triggerId : null,
        requiredSkills: tolerantList(raw.requiredSkills),
        requiredTools: tolerantList(raw.requiredTools),
        execution: {
          hostMemberId,
          hostDeviceId,
          workspaceMode: WORKSPACE_MODES.has(execution.workspaceMode) ? execution.workspaceMode : 'current',
          paths: tolerantList(execution.paths, 16, 1024),
          danger: execution.danger === true,
        },
        // 恢复的未完成任务重新签发一份 24 小时的师门令；旧令不跨阵复用。
        mandate: {
          mandate_id: newId('mdt'),
          scope: {
            tier_max: clampInteger(raw.tier, 3, 1, 8),
            risk_max: raw.risk,
            skills: tolerantList(raw.requiredSkills),
            tools: tolerantList(raw.requiredTools),
            data_boundary: {
              paths: tolerantList(execution.paths, 16, 1024),
              network: ['lan'],
              external_send: raw.risk === 'chuandao',
            },
          },
          budget: isPlainObject(raw.budget) ? { ...raw.budget } : {},
          issued_by: 'router',
          issued_at: utcNowIso(now),
          expires_at: utcNowIso(now + 24 * 60 * 60 * 1000),
        },
        budget: isPlainObject(raw.budget) ? { ...raw.budget } : {},
        deadlineAt: typeof raw.deadlineAt === 'string' ? raw.deadlineAt : null,
        status: 'pending',
        events: [],
        dependsOn: tolerantList(raw.dependsOn, 16, 128),
        desiredAssignee: null,
        currentAssignmentId: null,
        attempts: [],
        failureCount: 0,
        lastReportStatus: null,
        lastReasonCode: null,
        activity: '',
        result: null,
        revision: 1,
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : utcNowIso(now),
        updatedAt: utcNowIso(now),
      }
      this.tickets.set(ticket.ticketId, ticket)
      this.#event(ticket, 'restored', '从任务板存档接回')
      restored.push(ticket)
    }

    if (restored.length === 0) return 0

    // 依赖只保留「同样被恢复、且仍未完成」的前置；已完成或没恢复的视为已满足。
    const restoredIds = new Set(restored.map((ticket) => ticket.ticketId))
    for (const ticket of restored) {
      ticket.dependsOn = ticket.dependsOn.filter((id) => restoredIds.has(id))
      if (ticket.dependsOn.length > 0 && !this.#dependenciesMet(ticket.dependsOn)) {
        ticket.status = 'blocked'
        ticket.lastReasonCode = 'waiting_dependency'
      }
    }

    for (const ticket of restored) {
      if (ticket.status !== 'pending') continue
      this.announceOpen(ticket)
    }
    this.touch(now)
    return restored.length
  }

  // ── 视图 ────────────────────────────────────────────────

  touch(now = this.clock()) {
    this.seq += 1
    this.generatedAt = utcNowIso(now)
    this.room.emitChange()
  }

  /** 仙徒的收件箱：指派给我的在途派差 + 我能认领的悬赏。 */
  inbox(member, { now = this.clock() } = {}) {
    const assignments = []
    for (const assignment of this.assignments.values()) {
      if (assignment.memberId !== member.memberId) continue
      if (!ACTIVE_ASSIGNMENT.has(assignment.status)) continue
      // 收件箱必须带任务正文：仙徒要知道做什么，只给 assignment_id 没法执行。
      const ticket = this.getTicket(assignment.ticketId)
      assignments.push({ ...this.assignmentView(assignment), ticket: ticket ? this.ticketView(ticket) : null })
    }
    const open = []
    for (const ticket of this.tickets.values()) {
      if (ticket.status !== 'pending') continue
      if (this.eligibility(ticket, member)) continue
      open.push(this.ticketView(ticket))
    }
    const reviews = []
    for (const ticket of this.tickets.values()) {
      if (ticket.status !== 'verifying') continue
      if (ticket.reviewerMemberId !== member.memberId) continue
      reviews.push(this.ticketView(ticket))
    }
    return {
      member_id: member.memberId,
      generated_at: utcNowIso(now),
      assignments,
      open,
      reviews,
    }
  }

  snapshot({ now = this.clock() } = {}) {
    const tickets = [...this.tickets.values()]
      .sort((left, right) => (left.updatedAt < right.updatedAt ? 1 : left.updatedAt > right.updatedAt ? -1 : 0))
      .map((ticket) => this.ticketView(ticket))
    return {
      seq: this.seq,
      generated_at: utcNowIso(now),
      counts: this.counts(),
      members: this.room.memberViews().map((view) => {
        const member = this.room.getMember(view.member_id)
        const agent = memberAgent(member)
        return {
          ...view,
          root: agent.root,
          skills: agent.skills,
          tools: agent.tools,
          max_concurrency: agent.maxConcurrency,
          active_assignments: this.activeAssignmentsOf(view.member_id),
          liveness: view.status === 'active' ? 'live' : 'unverifiable',
        }
      }),
      tickets,
    }
  }

  /** 给宿主状态栏的摘要，不必每次带整块任务板。 */
  summary() {
    return {
      seq: this.seq,
      counts: this.counts(),
      needs_action: this.needsActionCount(),
    }
  }

  counts() {
    const counts = Object.fromEntries(TICKET_STATUSES.map((status) => [status, 0]))
    for (const ticket of this.tickets.values()) counts[ticket.status] += 1
    return counts
  }

  needsActionCount() {
    let total = 0
    for (const ticket of this.tickets.values()) {
      if (this.attentionOf(ticket).requires_action) total += 1
    }
    return total
  }

  attentionOf(ticket) {
    const assignment = this.currentAssignment(ticket)
    const member = assignment ? this.room.getMember(assignment.memberId) : null
    const categories = []
    if (ticket.status === 'reported' || ticket.status === 'verifying') categories.push('approval')
    if (ticket.status === 'blocked') {
      if (ticket.lastReasonCode === 'waiting_dependency') {
        /* 等前置完成，不需要人处理 */
      } else if (ticket.lastReasonCode === 'needs_authorization') categories.push('approval')
      else categories.push(ticket.lastReportStatus === 'question' ? 'input' : 'interruption')
    }
    if (assignment?.approvals?.some((item) => item.status === 'pending')) {
      if (!categories.includes('approval')) categories.push('approval')
    }
    if (ticket.status === 'failed') categories.push('failure')
    if (assignment && ACTIVE_ASSIGNMENT.has(assignment.status)) {
      if (assignment.liveness === 'unverifiable' || member?.status === 'offline') {
        categories.push('unverifiable')
      }
    }
    return { categories, requires_action: categories.length > 0 }
  }

  nextActionOf(ticket) {
    if (ticket.status === 'reported' || ticket.status === 'verifying') return { kind: 'verify' }
    if (ticket.status === 'pending') return { kind: 'offer' }
    if (ticket.status === 'blocked') {
      if (ticket.lastReasonCode === 'waiting_dependency') return { kind: 'none' }
      return { kind: ticket.lastReasonCode === 'needs_authorization' ? 'authorize' : 'answer' }
    }
    if (ticket.status === 'running' || ticket.status === 'accepted' || ticket.status === 'offered') {
      return { kind: 'inspect' }
    }
    return { kind: 'none' }
  }

  ticketView(ticket) {
    const assignment = this.currentAssignment(ticket) ?? this.lastAssignment(ticket)
    return {
      ticket_id: ticket.ticketId,
      title: ticket.title,
      goal: ticket.goal,
      kind: ticket.kind,
      tier: ticket.tier,
      risk: ticket.risk,
      thread_id: ticket.threadId,
      trigger_id: ticket.triggerId,
      required_skills: ticket.requiredSkills,
      required_tools: ticket.requiredTools,
      depends_on: ticket.dependsOn,
      mandate: ticket.mandate ?? null,
      events: (ticket.events ?? []).slice(-30),
      execution: {
        host_member_id: ticket.execution.hostMemberId,
        host_device_id: ticket.execution.hostDeviceId,
        workspace_mode: ticket.execution.workspaceMode,
        paths: ticket.execution.paths,
        danger: ticket.execution.danger === true,
      },
      budget: ticket.budget,
      deadline_at: ticket.deadlineAt,
      status: ticket.status,
      current_assignment_id: ticket.currentAssignmentId,
      attempts: ticket.attempts.length,
      failure_count: ticket.failureCount,
      last_report_status: ticket.lastReportStatus,
      question: ticket.question ?? null,
      last_reason_code: ticket.lastReasonCode,
      activity: ticket.activity,
      result: ticket.result,
      merit: ticket.merit ?? null,
      usage: ticket.usage ?? null,
      budget_status: ticket.budgetStatus ?? null,
      needs_guardian: needsGuardianReview(ticket),
      initial_review: ticket.initialReview ?? null,
      reviewer_member_id: ticket.reviewerMemberId ?? null,
      reviewer_name: ticket.reviewerMemberId
        ? this.room.getMember(ticket.reviewerMemberId)?.name ?? null
        : null,
      review_error: ticket.reviewError ?? null,
      revision: ticket.revision,
      created_at: ticket.createdAt,
      updated_at: ticket.updatedAt,
      assignment: assignment ? this.assignmentView(assignment) : null,
      approvals: assignment
        ? assignment.approvals.filter((item) => item.status === 'pending').map((item) => this.approvalView(assignment, item))
        : [],
      attention: this.attentionOf(ticket),
      next_action: this.nextActionOf(ticket),
    }
  }

  assignmentView(assignment) {
    return {
      assignment_id: assignment.assignmentId,
      ticket_id: assignment.ticketId,
      member_id: assignment.memberId,
      member_name: assignment.memberName,
      source: assignment.source,
      status: assignment.status,
      liveness: assignment.liveness,
      liveness_reason: assignment.livenessReason,
      last_report_seq: assignment.lastReportSeq,
      outcome: assignment.outcome,
      summary: assignment.summary,
      activity: assignment.lastActivity,
      activity_at: assignment.lastActivityAt,
      offered_at: assignment.offeredAt,
      accepted_at: assignment.acceptedAt,
      started_at: assignment.startedAt,
      settled_at: assignment.settledAt,
      interrupt_reason: assignment.interruptReason,
      approvals: assignment.approvals.map((item) => this.approvalView(assignment, item)),
    }
  }

  reportsForTicket(ticketId) {
    const ticket = this.requireTicket(ticketId)
    const all = []
    // 按尝试顺序拼接：每次尝试内部本就按 seq 追加，拼起来就是时间序。
    for (const assignmentId of ticket.attempts) {
      const assignment = this.getAssignment(assignmentId)
      if (!assignment) continue
      all.push(...this.reportsOf(assignment))
    }
    return all
  }
}
