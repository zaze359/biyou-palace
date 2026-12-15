/**
 * 联阵 HTTP/JSON + SSE 服务。
 *
 * 路由与错误码严格按 docs/lan-formation-contract.md：
 *   GET  /lan/v1/health
 *   GET  /lan/v1/room
 *   POST /lan/v1/join
 *   POST /lan/v1/heartbeat
 *   POST /lan/v1/leave
 *   GET  /lan/v1/events
 *   GET  /lan/v1/members                    （阵主：仅回环 + host token）
 *   POST /lan/v1/members/{id}/kick          （阵主）
 *   POST /lan/v1/disband                    （阵主）
 *
 * 任务派发路由在 tasks-api.js（/lan/v1/tasks、/lan/v1/assignments、/lan/v1/board）。
 */
import { createServer } from 'node:http'
import { DEFAULTS, errorBody, isPrivateAddress } from './util.js'
import { bearerToken, hostAuthorized, readJson, sendJson } from './http-primitives.js'
import { handleTaskRequest } from './tasks-api.js'

const BASE = '/lan/v1'

/**
 * 成员端能力自述：让 Android 等客户端在入阵前就知道支持哪些特性，
 * 而不是按版本号猜。新增能力时同时更新这里和 docs/lan-member-protocol.md。
 */
const FEATURES = Object.freeze({
  tasks: true,
  approvals: true,
  questions: true,
  review: true,
  merit: true,
  history: true,
  workspaceIsolation: true,
  deadlines: true,
})

function streamEvents(req, res, room, keepAliveMs) {
  const member = room.authenticate(bearerToken(req))
  if (!member) {
    sendJson(res, 401, errorBody('invalid_token', '会话不存在或已失效'))
    return
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.flushHeaders?.()

  let closed = false
  let timer = null
  let unsubscribe = () => {}

  const finish = () => {
    if (closed) return
    closed = true
    if (timer) clearInterval(timer)
    unsubscribe()
    if (!res.writableEnded) {
      try {
        res.end()
      } catch {
        /* 连接已断开 */
      }
    }
  }

  unsubscribe = room.onMemberEvent(member.memberId, (event) => {
    if (closed) return
    if (!event) {
      finish()
      return
    }
    try {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`)
    } catch {
      finish()
      return
    }
    if (event.type === 'member.kicked' || event.type === 'room.closed') finish()
  })

  timer = setInterval(() => {
    if (closed) return
    try {
      res.write(': keepalive\n\n')
    } catch {
      finish()
    }
  }, keepAliveMs)
  timer.unref?.()

  // 只监听 response 的 close：IncomingMessage 的 close 在请求体读完时就可能触发，
  // 会把 SSE 刚建立就关掉。
  res.on('close', finish)
}

async function handleRequest(req, res, { room, hostToken, keepAliveMs, maxBodyBytes }) {
  const remote = req.socket.remoteAddress
  if (!isPrivateAddress(remote)) {
    sendJson(res, 403, errorBody('forbidden', '联阵仅限局域网访问'))
    return
  }

  let path
  try {
    path = new URL(req.url, 'http://localhost').pathname.replace(/\/+$/, '') || '/'
  } catch {
    sendJson(res, 400, errorBody('invalid_request', '请求路径非法'))
    return
  }

  // 任务派发路由先接管，未命中的路径继续走联阵原有分支。
  if (await handleTaskRequest(req, res, { room, hostToken, maxBodyBytes })) return

  if (req.method === 'GET') {
    if (path === '/') {
      sendJson(res, 200, {
        ok: true,
        service: 'biyou-lan-formation',
        protocol: 1,
        endpoints: [
          'GET /lan/v1/health',
          'GET /lan/v1/meta',
          'GET /lan/v1/room',
          'POST /lan/v1/join',
          'POST /lan/v1/heartbeat',
          'POST /lan/v1/leave',
          'GET /lan/v1/events',
          'GET /lan/v1/members',
          'POST /lan/v1/members/{member_id}/kick',
          'POST /lan/v1/disband',
          'GET /lan/v1/board',
          'GET /lan/v1/board/export',
          'POST /lan/v1/board/import',
          'POST /lan/v1/tasks',
          'GET /lan/v1/tasks/inbox',
          'POST /lan/v1/tasks/{ticket_id}/claim',
          'POST /lan/v1/tasks/{ticket_id}/cancel',
          'POST /lan/v1/tasks/{ticket_id}/verify',
          'POST /lan/v1/tasks/{ticket_id}/authorize',
          'POST /lan/v1/tasks/{ticket_id}/answer',
          'POST /lan/v1/tasks/{ticket_id}/review',
          'GET /lan/v1/assignments/{assignment_id}/question',
          'GET /lan/v1/merit',
          'GET /lan/v1/history',
          'GET /lan/v1/tasks/{ticket_id}/reports',
          'POST /lan/v1/assignments/{assignment_id}/accept',
          'POST /lan/v1/assignments/{assignment_id}/reports',
          'POST /lan/v1/assignments/{assignment_id}/abandon',
          'POST /lan/v1/assignments/{assignment_id}/approvals',
          'GET /lan/v1/assignments/{assignment_id}/approvals/{approval_id}',
          'POST /lan/v1/tasks/{ticket_id}/approvals/{approval_id}',
        ],
      })
      return
    }
    if (path === `${BASE}/health`) {
      sendJson(res, 200, { ok: true, service: 'biyou-lan-formation', protocol: 1 })
      return
    }
    if (path === `${BASE}/meta`) {
      sendJson(res, 200, {
        ok: true,
        meta: {
          protocol: 1,
          service: 'biyou-lan-formation',
          features: { ...FEATURES },
          limits: {
            capacity: room.capacity,
            lease_ttl_seconds: Math.round((room.leaseTtlMs ?? 0) / 1000),
            heartbeat_interval_seconds: room.heartbeatIntervalSeconds ?? null,
            max_body_bytes: maxBodyBytes,
          },
          agent_card: {
            required: ['root'],
            optional: ['skills', 'tools', 'models', 'max_concurrency', 'cultivation'],
            roots: ['inner', 'outer'],
            cultivation: { min: 1, max: 9 },
          },
        },
      })
      return
    }
    if (path === `${BASE}/room`) {
      sendJson(res, 200, { ok: true, room: room.view() })
      return
    }
    if (path === `${BASE}/members`) {
      if (!hostAuthorized(req, hostToken)) {
        sendJson(res, 403, errorBody('forbidden', '阵主接口仅限本机'))
        return
      }
      sendJson(res, 200, { ok: true, members: room.memberViews() })
      return
    }
    if (path === `${BASE}/events`) {
      streamEvents(req, res, room, keepAliveMs)
      return
    }
    sendJson(res, 404, errorBody('not_found', '端点不存在'))
    return
  }

  if (req.method === 'POST') {
    if (path === `${BASE}/join`) {
      // 非法 JSON 也交给 room.join：先计限速，再按 invalid_request 拒绝，
      // 与契约「先限速再校验」的校验顺序一致。
      const payload = await readJson(req, maxBodyBytes)
      const result = await room.join(payload, remote ?? '')
      sendJson(res, result.status, result.body, result.headers)
      return
    }

    if (path === `${BASE}/heartbeat`) {
      const member = room.authenticate(bearerToken(req))
      if (!member) {
        sendJson(res, 401, errorBody('invalid_token', '会话不存在或已失效'))
        return
      }
      const result = room.heartbeat(member)
      sendJson(res, result.status, result.body)
      return
    }

    if (path === `${BASE}/leave`) {
      const member = room.authenticate(bearerToken(req))
      if (!member) {
        sendJson(res, 401, errorBody('invalid_token', '会话不存在或已失效'))
        return
      }
      const result = room.leave(member)
      sendJson(res, result.status, result.body)
      return
    }

    if (path === `${BASE}/disband`) {
      if (!hostAuthorized(req, hostToken)) {
        sendJson(res, 403, errorBody('forbidden', '阵主接口仅限本机'))
        return
      }
      const closed = room.disband()
      sendJson(res, 200, { ok: true, closed })
      return
    }

    const kickMatch = path.match(/^\/lan\/v1\/members\/([^/]+)\/kick$/)
    if (kickMatch) {
      if (!hostAuthorized(req, hostToken)) {
        sendJson(res, 403, errorBody('forbidden', '阵主接口仅限本机'))
        return
      }
      let memberId
      try {
        memberId = decodeURIComponent(kickMatch[1])
      } catch {
        sendJson(res, 400, errorBody('invalid_request', '成员 ID 非法'))
        return
      }
      const result = room.kick(memberId)
      sendJson(res, result.status, result.body)
      return
    }

    sendJson(res, 404, errorBody('not_found', '端点不存在'))
    return
  }

  sendJson(res, 404, errorBody('not_found', '端点不存在'))
}

export function createLanServer({ room, hostToken, keepAliveMs = DEFAULTS.keepAliveMs, maxBodyBytes = DEFAULTS.maxBodyBytes, logger = () => {} }) {
  const server = createServer((req, res) => {
    handleRequest(req, res, { room, hostToken, keepAliveMs, maxBodyBytes }).catch((error) => {
      logger(`[lan] 请求处理失败：${error.message}`)
      if (!res.headersSent) {
        sendJson(res, 500, errorBody('internal_error', '阵主内部错误'))
      } else {
        res.destroy()
      }
    })
  })

  server.on('clientError', (error, socket) => {
    logger(`[lan] 客户端请求非法：${error.message}`)
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
  })

  return server
}
