/**
 * MCP stdio server：给仙徒一个「向阵眼提问」的工具。
 *
 * dsh 的 ACP 通道只转发权限请求，不转发 ask_user_question；所以这里用 ACP
 * 支持的 stdio MCP 挂一个 ask_shifu 工具，工具内部走联阵的问题/回答接口。
 *
 * 环境变量（由 MemberHost 注入）：
 *   BIYOU_BASE_URL / BIYOU_TOKEN / BIYOU_ASSIGNMENT_ID
 */
import { setTimeout as sleep } from 'node:timers/promises'

const BASE = process.env.BIYOU_BASE_URL ?? ''
const TOKEN = process.env.BIYOU_TOKEN ?? ''
const ASSIGNMENT = process.env.BIYOU_ASSIGNMENT_ID ?? ''
const POLL_MS = 1_000
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, message) {
  send({ jsonrpc: '2.0', id, error: { code: -32000, message } })
}

async function post(path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }
  if (!response.ok || payload?.ok === false) {
    throw new Error(payload?.error?.message ?? `HTTP ${response.status}`)
  }
  return payload
}

async function get(path) {
  const response = await fetch(`${BASE}${path}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok === false) {
    throw new Error(payload?.error?.message ?? `HTTP ${response.status}`)
  }
  return payload
}

async function askShifu(question) {
  await post(`/lan/v1/assignments/${encodeURIComponent(ASSIGNMENT)}/reports`, {
    status: 'question',
    summary: question,
  })
  const deadline = Date.now() + DEFAULT_TIMEOUT_MS
  while (Date.now() < deadline) {
    const payload = await get(`/lan/v1/assignments/${encodeURIComponent(ASSIGNMENT)}/question`)
    const answer = payload?.question?.answer
    if (typeof answer === 'string') return answer
    await sleep(POLL_MS)
  }
  throw new Error('阵眼没有在时限内回答')
}

async function handle(message) {
  if (message.method === 'initialize') {
    reply(message.id, {
      protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'biyou-ask', version: '0.1.0' },
    })
    return
  }
  if (message.method === 'notifications/initialized') return
  // dsh 在 initialize 之前会发一个扩展探测；按「无附加能力」应答，避免握手被打断。
  if (message.method === 'server/discover') {
    reply(message.id, {})
    return
  }
  if (message.method === 'tools/list') {
    reply(message.id, {
      tools: [
        {
          name: 'ask_shifu',
          description: '向阵眼（碧游宫客户端）提问，并阻塞等待回答。任务缺少信息或有多个方案需要定夺时使用。',
          inputSchema: {
            type: 'object',
            properties: {
              question: { type: 'string', description: '要问阵眼的问题，尽量具体' },
            },
            required: ['question'],
          },
        },
      ],
    })
    return
  }
  if (message.method === 'tools/call') {
    const question = String(message.params?.arguments?.question ?? '').trim()
    try {
      if (!question) throw new Error('question 不能为空')
      if (!BASE || !TOKEN || !ASSIGNMENT) throw new Error('提问通道未配置')
      const answer = await askShifu(question)
      reply(message.id, { content: [{ type: 'text', text: answer }] })
    } catch (error) {
      reply(message.id, { content: [{ type: 'text', text: error.message }], isError: true })
    }
    return
  }
  if (message.id !== undefined) replyError(message.id, `不支持的方法：${message.method}`)
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    void handle(message)
  }
})
