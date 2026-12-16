/**
 * 观星台的数据桥：Electron 主进程暴露一个只读/白名单的 loopback HTTP 接口。
 *
 * 为什么需要它：dsh 插件跑在独立的渲染进程与 dsh 进程里，拿不到 Electron IPC；
 * 插件 Host half 通过 `<userData>/lan-bridge.json` 拿到地址与一次性令牌，再代理给浏览器侧。
 *
 * 安全边界：
 *   - 只绑 127.0.0.1，仅接受回环来源；
 *   - 每次启动生成新令牌，文件 0600；
 *   - 只暴露白名单动作，不接受前端传命令或任意路径。
 */
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isLoopbackAddress } from './lan-host/util.js'

const MAX_BODY_BYTES = 256 * 1024

/** 观星台允许的动作 → 宿主方法。壳 IPC 与会话桥共用同一张表。 */
export const BRIDGE_ACTIONS = {
  board: (host) => host.board(),
  createTask: (host, args) => host.createTask(args.input ?? args),
  cancelTask: (host, args) => host.cancelTask(String(args.ticketId ?? ''), { reason: args.reason }),
  verifyTask: (host, args) =>
    host.verifyTask(String(args.ticketId ?? ''), {
      decision: args.decision,
      note: args.note,
      expectedRevision: args.expectedRevision,
    }),
  authorizeTask: (host, args) =>
    host.authorizeTask(String(args.ticketId ?? ''), { allow: args.allow === true, note: args.note }),
  decideApproval: (host, args) =>
    host.decideApproval(String(args.ticketId ?? ''), String(args.approvalId ?? ''), {
      allow: args.allow === true,
      note: args.note,
    }),
  taskReports: (host, args) => host.taskReports(String(args.ticketId ?? '')),
  merit: (host, args) => host.merit({ limit: args.limit }),
  history: (host, args) => host.history({ limit: args.limit }),
  restoreBoard: (host, args) => host.restoreArchivedBoard({ accept: args.accept === true }),
  answerQuestion: (host, args) =>
    host.taskAction((tasks) => tasks.answerQuestion(String(args.ticketId ?? ''), { answer: args.answer })),
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readBoundedBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        req.resume()
        resolve(null)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

function tokenMatches(header, token) {
  const value = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : ''
  const a = Buffer.from(value, 'utf8')
  const b = Buffer.from(token, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * @param {{ ensureHost: () => object, dataDir: string, logger?: (message: string) => void }} options
 */
export async function startLanBridge({ ensureHost, dataDir, logger = () => {} }) {
  const token = randomBytes(32).toString('base64url')
  let bridgeFile = null

  const server = createServer(async (req, res) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: '仅限回环访问' } })
      return
    }
    if (!tokenMatches(req.headers.authorization, token)) {
      sendJson(res, 401, { ok: false, error: { code: 'invalid_token', message: '桥接令牌无效' } })
      return
    }

    const url = new URL(req.url, 'http://127.0.0.1')

    try {
      if (req.method === 'GET' && url.pathname === '/state') {
        const host = ensureHost()
        const snapshot = host.snapshot()
        sendJson(res, 200, {
          ok: true,
          value: {
            state: snapshot.state,
            room: snapshot.room,
            members: snapshot.members,
            board: snapshot.board,
            boardRestore: snapshot.boardRestore,
            endpoints: snapshot.endpoints,
          },
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/action') {
        const raw = await readBoundedBody(req)
        if (raw === null) {
          sendJson(res, 413, { ok: false, error: { code: 'body_too_large', message: '请求体超过 256KB' } })
          return
        }
        let payload
        try {
          payload = JSON.parse(raw)
        } catch {
          sendJson(res, 400, { ok: false, error: { code: 'invalid_json', message: '请求体不是合法 JSON' } })
          return
        }
        const action = payload?.action
        const args = payload?.args ?? {}
        if (typeof action !== 'string' || !Object.hasOwn(BRIDGE_ACTIONS, action)) {
          sendJson(res, 400, { ok: false, error: { code: 'unknown_action', message: `不支持的操作：${action}` } })
          return
        }
        if (typeof args !== 'object' || args === null || Array.isArray(args)) {
          sendJson(res, 400, { ok: false, error: { code: 'invalid_args', message: 'args 必须是对象' } })
          return
        }
        const result = BRIDGE_ACTIONS[action](ensureHost(), args)
        // 成功统一 200（201/202 对桥接调用方没有意义），业务错误保留宿主状态码。
        if (result?.status && result.status >= 400) {
          sendJson(res, result.status, result.body ?? { ok: false, error: { code: 'action_failed', message: '操作失败' } })
          return
        }
        sendJson(res, 200, { ok: true, value: result?.body ?? result ?? null })
        return
      }

      sendJson(res, 404, { ok: false, error: { code: 'not_found', message: '端点不存在' } })
    } catch (error) {
      logger(`[lan-bridge] ${req.method} ${url.pathname} 失败：${error.message}`)
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: { code: 'bridge_failed', message: error.message } })
      } else {
        res.destroy()
      }
    }
  })

  const port = await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })

  bridgeFile = join(dataDir, 'lan-bridge.json')
  mkdirSync(dirname(bridgeFile), { recursive: true })
  const temp = `${bridgeFile}.tmp`
  writeFileSync(
    temp,
    JSON.stringify({ version: 1, url: `http://127.0.0.1:${port}`, token, pid: process.pid }, null, 2),
    { encoding: 'utf8', mode: 0o600 },
  )
  renameSync(temp, bridgeFile)
  logger(`[lan-bridge] listening on 127.0.0.1:${port}`)

  return {
    url: `http://127.0.0.1:${port}`,
    file: bridgeFile,
    close: async () => {
      await new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

export { BRIDGE_ACTIONS as LAN_BRIDGE_ACTIONS }
