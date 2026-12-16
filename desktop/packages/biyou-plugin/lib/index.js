/**
 * 碧游宫插件 · Host half（观星台数据桥）。
 *
 * 浏览器侧只能同源访问 dsh 的 Web 服务，拿不到 Electron IPC；因此这里把
 * `<DSH_HOME>/../lan-bridge.json` 里的 loopback 地址与一次性令牌读出来，
 * 用两个精确路由代理给浏览器侧：
 *
 *   GET  /api/biyou-lan/state
 *   POST /api/biyou-lan/action   （白名单动作）
 *
 * 令牌只留在 Host 进程的内存里，不下发到页面。文件由 Electron 主进程每次启动重写。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const name = 'biyou-observe'
export const inject = ['webServer', 'connection']

export const STATE_PATH = '/api/biyou-lan/state'
export const ACTION_PATH = '/api/biyou-lan/action'

const MAX_BODY_BYTES = 256 * 1024
const BRIDGE_TIMEOUT_MS = 5_000
const ACTIONS = new Set([
  'board',
  'createTask',
  'cancelTask',
  'verifyTask',
  'authorizeTask',
  'decideApproval',
  'taskReports',
  'restoreBoard',
  'merit',
  'history',
  'answerQuestion',
])

/** `<DSH_HOME>/lan-bridge.json` —— Electron 把 userData 作为 DSH_HOME 的父目录。 */
function bridgeFilePath() {
  const dshHome = process.env.DSH_HOME
  return dshHome ? join(dirname(dshHome), 'lan-bridge.json') : null
}

function createBridgeReader({ logger = console } = {}) {
  let cached = { file: null, at: 0, value: null }
  return function readBridge() {
    const file = bridgeFilePath()
    if (!file) return null
    const now = Date.now()
    if (cached.file === file && now - cached.at < 2_000) return cached.value
    let value = null
    try {
      value = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') logger.warn?.(`[biyou-observe] 读取桥接文件失败：${error.message}`)
    }
    cached = { file, at: now, value }
    return value
  }
}

async function callBridge(readBridge, path, init = {}) {
  const bridge = readBridge()
  if (!bridge?.url || !bridge?.token) {
    const error = new Error('联阵服务未就绪：请先打开碧游宫客户端')
    error.code = 'BRIDGE_OFFLINE'
    throw error
  }
  const response = await fetch(`${bridge.url}${path}`, {
    ...init,
    headers: { ...(init.headers ?? {}), authorization: `Bearer ${bridge.token}` },
    signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
  })
  const text = await response.text()
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    payload = null
  }
  return { status: response.status, payload }
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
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

function rejected(req, res, connection) {
  const rejection = connection?.requestRejection?.(req)
  if (rejection === undefined) return false
  res.statusCode = rejection
  res.end()
  return true
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export async function apply(ctx) {
  const logger = ctx.logger ?? console
  const readBridge = createBridgeReader({ logger })

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: STATE_PATH,
        handler: async (req, res) => {
          if (rejected(req, res, ctx.connection)) return
          if (req.method !== 'GET') {
            res.statusCode = 405
            res.setHeader('allow', 'GET')
            res.end()
            return
          }
          try {
            const { status, payload } = await callBridge(readBridge, '/state')
            sendJson(res, status, payload ?? { ok: false, error: { code: 'EMPTY_RESPONSE', message: '桥接没有返回数据' } })
          } catch (error) {
            sendJson(res, 200, { ok: false, error: { code: error.code ?? 'BRIDGE_FAILED', message: error.message } })
          }
        },
      }),
    'biyou-observe: state route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ACTION_PATH,
        handler: async (req, res) => {
          if (rejected(req, res, ctx.connection)) return
          if (req.method !== 'POST') {
            res.statusCode = 405
            res.setHeader('allow', 'POST')
            res.end()
            return
          }
          if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
            sendJson(res, 415, { ok: false, error: { code: 'INVALID_CONTENT_TYPE', message: '只接受 application/json' } })
            return
          }
          const raw = await readBoundedBody(req)
          if (raw === null) {
            sendJson(res, 413, { ok: false, error: { code: 'BODY_TOO_LARGE', message: '请求体超过 256KB' } })
            return
          }
          let payload
          try {
            payload = JSON.parse(raw)
          } catch {
            sendJson(res, 400, { ok: false, error: { code: 'INVALID_JSON', message: '请求体不是合法 JSON' } })
            return
          }
          const action = payload?.action
          const args = payload?.args ?? {}
          if (typeof action !== 'string' || !ACTIONS.has(action)) {
            sendJson(res, 400, { ok: false, error: { code: 'UNKNOWN_ACTION', message: `不支持的操作：${String(action)}` } })
            return
          }
          if (typeof args !== 'object' || args === null || Array.isArray(args)) {
            sendJson(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'args 必须是对象' } })
            return
          }
          try {
            const { status, payload: result } = await callBridge(readBridge, '/action', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action, args }),
            })
            sendJson(res, status, result ?? { ok: false, error: { code: 'EMPTY_RESPONSE', message: '桥接没有返回数据' } })
          } catch (error) {
            sendJson(res, 200, { ok: false, error: { code: error.code ?? 'BRIDGE_FAILED', message: error.message } })
          }
        },
      }),
    'biyou-observe: action route',
  )

  logger.info?.(`[biyou-observe] 观星台桥接就绪：${STATE_PATH} / ${ACTION_PATH}`)
}
