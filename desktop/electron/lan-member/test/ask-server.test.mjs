/**
 * MCP 提问工具的协议测试：真实子进程 + 假联阵服务端。
 *
 *   node --test electron/lan-member/test/ask-server.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ASK_SERVER = join(HERE, '..', 'ask-server.js')

function startFakeFormation({ answer = '用方案 B', delayMs = 200 } = {}) {
  const state = { reports: [], answered: false }
  const server = createServer((req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    if (req.method === 'POST' && req.url === '/lan/v1/assignments/asg-1/reports') {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        state.reports.push(JSON.parse(body))
        setTimeout(() => { state.answered = true }, delayMs)
        send(200, { ok: true })
      })
      return
    }
    if (req.method === 'GET' && req.url === '/lan/v1/assignments/asg-1/question') {
      send(200, {
        ok: true,
        question: { text: state.reports.at(-1)?.summary ?? '', answer: state.answered ? answer : null },
      })
      return
    }
    send(404, { ok: false, error: { code: 'not_found', message: 'no route' } })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, state, base: `http://127.0.0.1:${server.address().port}` })
    })
  })
}

function startAskServer(base, { assignment = 'asg-1' } = {}) {
  const child = spawn(process.execPath, [ASK_SERVER], {
    env: {
      ...process.env,
      BIYOU_BASE_URL: base,
      BIYOU_TOKEN: 'test-token',
      BIYOU_ASSIGNMENT_ID: assignment,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stdout = new PassThrough()
  child.stdout.pipe(stdout)
  const pending = new Map()
  let buffer = ''
  let nextId = 1
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      const message = JSON.parse(line)
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message)
        pending.delete(message.id)
      }
    }
  })
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => reject(new Error(`MCP 超时：${method}`)), 8_000)
      pending.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }
  return { child, call, notify }
}

test('MCP：先应答 server/discover 探测', { timeout: 15_000 }, async () => {
  const formation = await startFakeFormation()
  const client = startAskServer(formation.base)
  try {
    const discovered = await client.call('server/discover', {})
    assert.deepEqual(discovered.result, {})
  } finally {
    client.child.kill('SIGTERM')
    formation.server.close()
  }
})

test('MCP：initialize → tools/list → tools/call 拿到阵眼回答', { timeout: 20_000 }, async () => {
  const formation = await startFakeFormation()
  const client = startAskServer(formation.base)
  try {
    const init = await client.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    assert.equal(init.result.serverInfo.name, 'biyou-ask')
    client.notify('notifications/initialized', {})

    const tools = await client.call('tools/list', {})
    assert.equal(tools.result.tools[0].name, 'ask_shifu')
    assert.ok(tools.result.tools[0].inputSchema.required.includes('question'))

    const called = await client.call('tools/call', {
      name: 'ask_shifu',
      arguments: { question: '用方案 A 还是 B？' },
    })
    assert.equal(called.result.content[0].text, '用方案 B')
    assert.equal(called.result.isError, undefined)
    assert.equal(formation.state.reports.length, 1)
    assert.equal(formation.state.reports[0].status, 'question')
    assert.match(formation.state.reports[0].summary, /方案 A 还是 B/)
  } finally {
    client.child.kill('SIGTERM')
    formation.server.close()
  }
})

test('MCP：缺少 question 时返回 isError，不打到联阵', { timeout: 20_000 }, async () => {
  const formation = await startFakeFormation()
  const client = startAskServer(formation.base)
  try {
    await client.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    const called = await client.call('tools/call', { name: 'ask_shifu', arguments: { question: '   ' } })
    assert.equal(called.result.isError, true)
    assert.equal(formation.state.reports.length, 0)
  } finally {
    client.child.kill('SIGTERM')
    formation.server.close()
  }
})

test('MCP：联阵不可达时报错而不是挂住', { timeout: 20_000 }, async () => {
  const client = startAskServer('http://127.0.0.1:9')
  try {
    await client.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    const called = await client.call('tools/call', { name: 'ask_shifu', arguments: { question: '在吗' } })
    assert.equal(called.result.isError, true)
  } finally {
    client.child.kill('SIGTERM')
  }
})
