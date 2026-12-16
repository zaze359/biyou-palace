/**
 * 阵内任务派发的 HTTP 路由。
 *
 * 挂在 /lan/v1 下，沿用联阵鉴权：阵主用回环 + X-Biyou-Host-Token，
 * 仙徒用入阵时拿到的 session_token。业务状态在 taskboard.js。
 */
import { BoardError } from './taskboard.js'
import { bearerToken, errorPayload, hostAuthorized, readJson, sendJson } from './http-primitives.js'

const BASE = '/lan/v1'

const TASK_PATH = /^\/lan\/v1\/tasks\/([^/]+)\/(claim|cancel|verify|reports|authorize|answer)$/
const ASSIGNMENT_PATH = /^\/lan\/v1\/assignments\/([^/]+)\/(accept|reports|abandon)$/
const TASK_APPROVAL_PATH = /^\/lan\/v1\/tasks\/([^/]+)\/approvals\/([^/]+)$/
const ASSIGNMENT_APPROVAL_PATH = /^\/lan\/v1\/assignments\/([^/]+)\/approvals(?:\/([^/]+))?$/
const ASSIGNMENT_QUESTION_PATH = /^\/lan\/v1\/assignments\/([^/]+)\/question$/
const REVIEW_PATH = /^\/lan\/v1\/tasks\/([^/]+)\/review$/

function decodeSegment(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

function fail(res, status, code, message, details) {
  sendJson(res, status, errorPayload(code, message, details))
}

function hostOrReject(req, res, hostToken) {
  if (!hostAuthorized(req, hostToken)) {
    fail(res, 403, 'forbidden', '阵主接口仅限本机')
    return false
  }
  return true
}

function memberOrReject(req, res, room) {
  const member = room.authenticate(bearerToken(req))
  if (!member) {
    fail(res, 401, 'invalid_token', '会话不存在或已失效')
    return null
  }
  return member
}

async function readBody(req, res, maxBodyBytes) {
  const body = await readJson(req, maxBodyBytes)
  if (body === null) {
    fail(res, 400, 'invalid_request', '请求体非法或超出上限')
    return null
  }
  return body
}

/** 把 BoardError 转成统一错误体；其它异常交给上层的 500 兜底。 */
function boardCall(res, run) {
  try {
    return run()
  } catch (error) {
    if (error instanceof BoardError) {
      fail(res, error.status, error.code, error.message, error.details)
      return undefined
    }
    throw error
  }
}

/**
 * 命中任务路由时返回 true（响应已写完），否则返回 false 让 http.js 继续。
 * 只对 /lan/v1/tasks 与 /lan/v1/assignments 前缀生效，不会读别的请求体。
 */
export async function handleTaskRequest(req, res, { room, hostToken, maxBodyBytes }) {
  let path
  try {
    path = new URL(req.url, 'http://localhost').pathname.replace(/\/+$/, '') || '/'
  } catch {
    return false
  }
  const isTaskPath =
    path === `${BASE}/board` ||
    path.startsWith(`${BASE}/board/`) ||
    path === `${BASE}/tasks` ||
    path === `${BASE}/merit` ||
    path === `${BASE}/history` ||
    path === `${BASE}/tasks/inbox` ||
    path.startsWith(`${BASE}/tasks/`) ||
    path.startsWith(`${BASE}/assignments/`)
  if (!isTaskPath) return false

  const taskMatch = path.match(TASK_PATH)
  const assignmentMatch = path.match(ASSIGNMENT_PATH)

  if (req.method === 'GET') {
    if (path === `${BASE}/board/export`) {
      if (!hostOrReject(req, res, hostToken)) return true
      const board = room.tasks.exportState({ roomName: room.name })
      sendJson(res, 200, { ok: true, board })
      return true
    }

    if (path === `${BASE}/board`) {
      if (!hostOrReject(req, res, hostToken)) return true
      const board = { room_id: room.roomId, ...room.tasks.snapshot() }
      sendJson(res, 200, { ok: true, board })
      return true
    }

    if (path === `${BASE}/merit`) {
      if (!hostOrReject(req, res, hostToken)) return true
      let limit
      try {
        limit = new URL(req.url, 'http://localhost').searchParams.get('limit')
      } catch {
        limit = null
      }
      sendJson(res, 200, { ok: true, merit: room.tasks.merit({ limit }) })
      return true
    }

    if (path === `${BASE}/history`) {
      if (!hostOrReject(req, res, hostToken)) return true
      let limit
      try {
        limit = new URL(req.url, 'http://localhost').searchParams.get('limit')
      } catch {
        limit = null
      }
      sendJson(res, 200, { ok: true, history: room.tasks.history({ limit }) })
      return true
    }

    if (path === `${BASE}/tasks/inbox`) {
      const member = memberOrReject(req, res, room)
      if (!member) return true
      sendJson(res, 200, { ok: true, ...room.tasks.inbox(member) })
      return true
    }

    const questionMatch = path.match(ASSIGNMENT_QUESTION_PATH)
    if (questionMatch) {
      const member = memberOrReject(req, res, room)
      if (!member) return true
      const assignmentId = decodeSegment(questionMatch[1])
      if (!assignmentId) {
        fail(res, 400, 'invalid_request', '派差 ID 非法')
        return true
      }
      const result = boardCall(res, () => room.tasks.getQuestion(assignmentId, member))
      if (result === undefined) return true
      sendJson(res, 200, { ok: true, ...result })
      return true
    }

    const approvalReadMatch = path.match(ASSIGNMENT_APPROVAL_PATH)
    if (approvalReadMatch?.[2]) {
      const member = memberOrReject(req, res, room)
      if (!member) return true
      const assignmentId = decodeSegment(approvalReadMatch[1])
      const approvalId = decodeSegment(approvalReadMatch[2])
      if (!assignmentId || !approvalId) {
        fail(res, 400, 'invalid_request', '审批路径非法')
        return true
      }
      const result = boardCall(res, () => room.tasks.getApproval(assignmentId, approvalId, member))
      if (result === undefined) return true
      sendJson(res, 200, { ok: true, ...result })
      return true
    }

    if (taskMatch?.[2] === 'reports') {
      if (!hostOrReject(req, res, hostToken)) return true
      const ticketId = decodeSegment(taskMatch[1])
      if (!ticketId) {
        fail(res, 400, 'invalid_request', '任务 ID 非法')
        return true
      }
      const reports = boardCall(res, () => room.tasks.reportsForTicket(ticketId))
      if (reports === undefined) return true
      sendJson(res, 200, { ok: true, ticket_id: ticketId, reports })
      return true
    }

    fail(res, 404, 'not_found', '端点不存在')
    return true
  }

  if (req.method !== 'POST') {
    fail(res, 404, 'not_found', '端点不存在')
    return true
  }

  // ── 阵主：跨阵接回 ──────────────────────────────────────
  if (path === `${BASE}/board/import`) {
    if (!hostOrReject(req, res, hostToken)) return true
    const body = await readBody(req, res, maxBodyBytes)
    if (!body) return true
    const state = body.board ?? body
    if (!state || typeof state !== 'object' || state.version !== 1 || !Array.isArray(state.tickets)) {
      fail(res, 400, 'invalid_board', '任务板快照必须是 version=1 且带 tickets 数组')
      return true
    }
    const strategy = body.strategy ?? 'skip'
    if (strategy !== 'skip' && strategy !== 'overwrite') {
      fail(res, 400, 'invalid_request', 'strategy 必须是 skip 或 overwrite')
      return true
    }
    const result = boardCall(res, () => room.tasks.importExternalState(state, { strategy }))
    if (result === undefined) return true
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  // ── 阵主：创建 / 取消 / 验收 ────────────────────────────
  if (path === `${BASE}/tasks`) {
    if (!hostOrReject(req, res, hostToken)) return true
    const body = await readBody(req, res, maxBodyBytes)
    if (!body) return true
    const result = boardCall(res, () => room.tasks.create(body))
    if (result === undefined) return true
    sendJson(res, 201, { ok: true, ...result })
    return true
  }

  const decisionMatch = path.match(TASK_APPROVAL_PATH)
  if (decisionMatch) {
    if (!hostOrReject(req, res, hostToken)) return true
    const ticketId = decodeSegment(decisionMatch[1])
    const approvalId = decodeSegment(decisionMatch[2])
    if (!ticketId || !approvalId) {
      fail(res, 400, 'invalid_request', '审批路径非法')
      return true
    }
    const body = await readBody(req, res, maxBodyBytes)
    if (!body) return true
    const result = boardCall(res, () =>
      room.tasks.decideApproval(ticketId, approvalId, { allow: body.allow === true, note: body.note }),
    )
    if (result === undefined) return true
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  // 仙徒复核：受派人不能自审，只有被指定的复核人才能决定。
  const reviewMatch = path.match(REVIEW_PATH)
  if (reviewMatch) {
    const member = memberOrReject(req, res, room)
    if (!member) return true
    const ticketId = decodeSegment(reviewMatch[1])
    if (!ticketId) {
      fail(res, 400, 'invalid_request', '任务 ID 非法')
      return true
    }
    const body = await readBody(req, res, maxBodyBytes)
    if (!body) return true
    const result = boardCall(res, () =>
      room.tasks.reviewByMember(ticketId, member, { decision: body.decision, note: body.note }),
    )
    if (result === undefined) return true
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  if (
    taskMatch?.[2] === 'cancel' ||
    taskMatch?.[2] === 'verify' ||
    taskMatch?.[2] === 'authorize' ||
    taskMatch?.[2] === 'answer'
  ) {
    if (!hostOrReject(req, res, hostToken)) return true
    const ticketId = decodeSegment(taskMatch[1])
    if (!ticketId) {
      fail(res, 400, 'invalid_request', '任务 ID 非法')
      return true
    }
    const body = await readBody(req, res, maxBodyBytes)
    if (!body) return true
    const action = taskMatch[2]
    const result = boardCall(res, () => {
      if (action === 'cancel') return room.tasks.cancel(ticketId, { reason: body.reason })
      if (action === 'authorize') {
        return room.tasks.authorize(ticketId, { allow: body.allow === true, note: body.note })
      }
      if (action === 'answer') {
        return room.tasks.answerQuestion(ticketId, { answer: body.answer })
      }
      return room.tasks.verify(ticketId, {
        decision: body.decision,
        note: body.note,
        expectedRevision: body.expected_revision,
      })
    })
    if (result === undefined) return true
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  // ── 仙徒：认领 / 领命 / 回禀 / 放弃 ────────────────────
  if (taskMatch?.[2] === 'claim') {
    const member = memberOrReject(req, res, room)
    if (!member) return true
    const ticketId = decodeSegment(taskMatch[1])
    if (!ticketId) {
      fail(res, 400, 'invalid_request', '任务 ID 非法')
      return true
    }
    const result = boardCall(res, () => room.tasks.claim(ticketId, member))
    if (result === undefined) return true
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  const approvalCreateMatch = path.match(ASSIGNMENT_APPROVAL_PATH)
  if (approvalCreateMatch && !approvalCreateMatch[2]) {
    const member = memberOrReject(req, res, room)
    if (!member) return true
    const assignmentId = decodeSegment(approvalCreateMatch[1])
    if (!assignmentId) {
      fail(res, 400, 'invalid_request', '派差 ID 非法')
      return true
    }
    const body = await readBody(req, res, maxBodyBytes)
    if (!body) return true
    const result = boardCall(res, () =>
      room.tasks.requestApproval(assignmentId, member, { tool: body.tool, reason: body.reason }),
    )
    if (result === undefined) return true
    sendJson(res, 201, { ok: true, ...result })
    return true
  }

  if (assignmentMatch) {
    const member = memberOrReject(req, res, room)
    if (!member) return true
    const assignmentId = decodeSegment(assignmentMatch[1])
    if (!assignmentId) {
      fail(res, 400, 'invalid_request', '派差 ID 非法')
      return true
    }
    const action = assignmentMatch[2]

    if (action === 'accept') {
      const result = boardCall(res, () => room.tasks.accept(assignmentId, member))
      if (result === undefined) return true
      sendJson(res, 200, { ok: true, ...result })
      return true
    }

    const body = await readBody(req, res, maxBodyBytes)
    if (!body) return true

    if (action === 'reports') {
      const result = boardCall(res, () => room.tasks.report(assignmentId, member, body))
      if (result === undefined) return true
      sendJson(res, 200, { ok: true, ...result })
      return true
    }

    const result = boardCall(res, () =>
      room.tasks.abandon(assignmentId, member, { reason: body.reason }),
    )
    if (result === undefined) return true
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  fail(res, 404, 'not_found', '端点不存在')
  return true
}
