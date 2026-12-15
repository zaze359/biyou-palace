/**
 * 联阵 HTTP 服务的公共原语。
 *
 * 单独成文件是为了让 http.js 与 tasks-api.js 共用，不互相 import 形成环。
 */
import { isLoopbackAddress, safeEqual } from './util.js'

export function sendJson(res, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(body)
}

export function bearerToken(req) {
  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return ''
  return header.slice(7).trim()
}

/** 阵主接口只认回环地址 + 每次开阵随机生成的 host token */
export function hostAuthorized(req, hostToken) {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false
  return safeEqual(req.headers['x-biyou-host-token'] ?? '', hostToken)
}

/** 返回 {} 表示空请求体；返回 null 表示超限或非法 JSON（调用方按 invalid_request 处理） */
export async function readJson(req, limit) {
  const declared = Number(req.headers['content-length'] ?? 0)
  if (Number.isFinite(declared) && declared > limit) return null
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      // 不 destroy：保留连接把剩余字节排空，仍按 invalid_request 回一个 JSON 错误
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

export function errorPayload(code, message, details) {
  return { ok: false, error: { code, message, ...(details ? { details } : {}) } }
}
