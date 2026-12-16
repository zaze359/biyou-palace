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
import { createWardenTools, jsonOutput } from './warden-tools.js'

export const name = 'biyou-observe'
export const inject = ['webServer', 'connection', 'tools']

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

  // ── 阵灵工具：只做办事（查看/派差/取消），验收与授权仍归人 ──────────
  const warden = createWardenTools({
    callBridge: (path, init) => callBridge(readBridge, path, init),
  })
  const wardenWhen = () => Boolean(readBridge())

  const ticketSummarySchema = {
    type: 'object',
    properties: {
      ticket_id: { type: 'string' },
      title: { type: 'string' },
      status: { type: 'string' },
      kind: { type: 'string' },
      tier: { type: 'number' },
      risk: { type: 'string' },
      assignee: { type: 'string' },
      depends_on: { type: 'array', items: { type: 'string' } },
      deadline_at: { type: 'string' },
      requires_action: { type: 'boolean' },
      attention: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: true,
  }

  ctx.tools.register(
    {
      name: 'formation_status',
      description:
        '查看碧游宫联阵：成员、任务与待处理事项。用户问「阵里现在什么情况」「谁在忙」时使用。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: jsonOutput({
        type: 'object',
        properties: {
          room: { type: 'object', additionalProperties: true },
          members: { type: 'array', items: { type: 'object', additionalProperties: true } },
          tickets: { type: 'array', items: ticketSummarySchema },
          summary: { type: 'object', additionalProperties: true },
        },
        additionalProperties: true,
      }),
      async execute() {
        return await warden.status()
      },
    },
    { when: wardenWhen },
  )

  ctx.tools.register(
    {
      name: 'formation_ticket',
      description: '查看单个师门任务的详情：状态、时间线、回禀、预算。只读。',
      parameters: {
        type: 'object',
        properties: { ticket_id: { type: 'string', description: '任务 ID' } },
        required: ['ticket_id'],
        additionalProperties: false,
      },
      output: jsonOutput({ ...ticketSummarySchema, additionalProperties: true }),
      async execute(args) {
        return await warden.ticket({ ticket_id: String(args?.ticket_id ?? '') })
      },
    },
    { when: wardenWhen },
  )

  ctx.tools.register(
    {
      name: 'formation_dispatch',
      description:
        '派一个师门任务：建任务并指派给已入阵仙徒（或留作悬赏）。改文件任务必须给 target。' +
        '验收与危险授权不在此工具面内，请让用户到观星台处理。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '任务标题' },
          goal: { type: 'string', description: '目标与验收标准' },
          kind: { type: 'string', enum: ['inference', 'workspace'], description: '默认 inference' },
          tier: { type: 'number', description: '品阶 1-8' },
          risk: { type: 'string', enum: ['qingxiu', 'rushi', 'pozhen', 'chuandao'] },
          target: { type: 'string', description: '指派给哪个成员；留空为悬赏' },
          deadline_at: { type: 'string', description: 'RFC 3339 截止时间' },
          budget: { type: 'object', additionalProperties: true },
        },
        required: ['title'],
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          ticket_id: { type: 'string' },
          status: { type: 'string' },
          assignee: { type: 'string' },
          assign_error: { type: 'string' },
        },
        additionalProperties: true,
      }),
      async execute(args) {
        return await warden.dispatch({
          title: String(args?.title ?? ''),
          goal: args?.goal,
          kind: args?.kind,
          tier: args?.tier,
          risk: args?.risk,
          target: args?.target,
          deadline_at: args?.deadline_at,
          budget: args?.budget,
        })
      },
    },
    { when: wardenWhen },
  )

  ctx.tools.register(
    {
      name: 'formation_cancel',
      description: '取消一个尚未回禀的师门任务。',
      parameters: {
        type: 'object',
        properties: {
          ticket_id: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['ticket_id'],
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: { ticket_id: { type: 'string' }, status: { type: 'string' } },
        additionalProperties: true,
      }),
      async execute(args) {
        return await warden.cancel({ ticket_id: String(args?.ticket_id ?? ''), reason: args?.reason })
      },
    },
    { when: wardenWhen },
  )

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
