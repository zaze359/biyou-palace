/**
 * 测试用 ACP 引擎：黑白盒协议的最小实现。
 * 收到第一个 prompt 时请求一次权限，随后分两块回包。
 */
import { createInterface } from 'node:readline'

const rl = createInterface({ input: process.stdin })
let pendingPrompt = null
let first = true

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`)
const chunk = (text) =>
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  })

function finish(id) {
  send({
    jsonrpc: '2.0',
    id,
    result: { stopReason: 'end_turn', usage: { totalTokens: 10, inputTokens: 7, outputTokens: 3 } },
  })
  pendingPrompt = null
}

rl.on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }

  if (message.method === 'session/prompt') {
    const text = message.params?.prompt?.[0]?.text ?? ''
    pendingPrompt = message.id
    if (text === 'cancel-me') return
    chunk('你')
    chunk('好')
    if (first) {
      first = false
      send({
        jsonrpc: '2.0',
        id: 900,
        method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: { toolCallId: 'call-1', title: 'bash' },
          description: '执行命令',
          options: [
            { optionId: 'allow', kind: 'allow_once' },
            { optionId: 'deny', kind: 'reject_once' },
          ],
        },
      })
    } else {
      finish(message.id)
    }
    return
  }

  if (message.method === 'session/cancel') {
    if (pendingPrompt !== null) {
      send({ jsonrpc: '2.0', id: pendingPrompt, result: { stopReason: 'cancelled' } })
      pendingPrompt = null
    }
    return
  }

  if (message.id === 900 && message.result) {
    const allowed = message.result?.outcome?.optionId === 'allow'
    chunk(allowed ? '（已允许）' : '（已拒绝）')
    if (pendingPrompt !== null) finish(pendingPrompt)
    return
  }

  if (message.method && message.id !== undefined) {
    if (message.method === 'initialize') {
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    } else if (message.method === 'session/new') {
      send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 's1' } })
    } else if (message.method === 'session/close') {
      send({ jsonrpc: '2.0', id: message.id, result: {} })
    } else {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unsupported' } })
    }
  }
})
