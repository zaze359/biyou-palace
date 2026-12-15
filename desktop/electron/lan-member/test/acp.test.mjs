/**
 * ACP 执行器测试：用假 ACP 服务端喂 NDJSON，不启动真实 dsh。
 *
 *   node --test electron/lan-member/test/acp.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { AcpRunner } from '../acp-runner.js'
import { AcpClient } from '../acp-client.js'

class FakeAcpServer extends EventEmitter {
  constructor({
    stopReason = 'end_turn',
    askPermission = true,
    text = '任务完成',
    hang = false,
    usage = { totalTokens: 120, inputTokens: 100, outputTokens: 20 },
    model = ['deepseek-official', 'deepseek-v4-flash'],
  } = {}) {
    super()
    this.usage = usage
    this.model = model
    this.stopReason = stopReason
    this.askPermission = askPermission
    this.hang = hang
    this.text = text
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.permissionAnswers = []
    this.methods = []
    this.closed = false
    this.buffer = ''
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        this.buffer += chunk.toString('utf8')
        let index
        while ((index = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, index).trim()
          this.buffer = this.buffer.slice(index + 1)
          if (line) this.#dispatch(JSON.parse(line))
        }
        callback()
      },
    })
  }

  #send(payload) {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  #reply(id, result) {
    this.#send({ jsonrpc: '2.0', id, result })
  }

  #dispatch(message) {
    this.methods.push(message.method)
    switch (message.method) {
      case 'initialize':
        this.#reply(message.id, {
          protocolVersion: 1,
          agentInfo: { name: 'fake', version: '0' },
          agentCapabilities: {},
        })
        return
      case 'session/new':
        this.#reply(message.id, {
          sessionId: 'sess-fake',
          configOptions: this.model
            ? [{ id: 'model', currentValue: JSON.stringify(this.model) }]
            : [],
        })
        return
      case 'session/close':
        this.closed = true
        this.#reply(message.id, {})
        return
      case 'session/cancel':
        if (this.pendingPromptId) {
          this.#reply(this.pendingPromptId, { stopReason: 'cancelled' })
          this.pendingPromptId = null
        }
        return
      case 'session/prompt': {
        this.#send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-fake',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: this.text } },
          },
        })
        if (this.hang) {
          this.pendingPromptId = message.id
          return
        }
        if (!this.askPermission) {
          this.#reply(message.id, { stopReason: this.stopReason, usage: this.usage })
          return
        }
        this.#send({
          jsonrpc: '2.0',
          id: 9001,
          method: 'session/request_permission',
          params: {
            sessionId: 'sess-fake',
            toolCall: { toolCallId: 'call-1', title: 'bash' },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        })
        this.pendingPromptId = message.id
        return
      }
      default:
        // 客户端对 session/request_permission 的应答
        if (message.id === 9001) {
          this.permissionAnswers.push(message.result?.outcome?.optionId ?? null)
          this.#reply(this.pendingPromptId, { stopReason: this.stopReason, usage: this.usage })
        }
    }
  }

  kill() {
    this.emit('close', 0, null)
  }
}

function makeRunner(server, overrides = {}) {
  return new AcpRunner({
    dshBin: '/fake/dsh/lib/bin.js',
    dshHome: '/fake/home',
    env: { DEEPSEEK_API_KEY: 'test-key' },
    spawnImpl: () => server,
    progressIntervalMs: 0,
    ...overrides,
  })
}

test('ACP 跑通：initialize → session/new → prompt → session/close', { timeout: 15_000 }, async () => {
  const server = new FakeAcpServer({ askPermission: false, text: '修好了登录页' })
  const runner = makeRunner(server)
  const progress = []
  const result = await runner.run({ title: '修登录页' }, { cwd: '/tmp', onProgress: (text) => progress.push(text) })

  assert.equal(result.ok, true)
  assert.equal(result.summary, '修好了登录页')
  assert.equal(result.sessionId, 'sess-fake')
  assert.equal(result.usage.inputTokens, 100)
  assert.deepEqual(result.model, { provider: 'deepseek-official', model: 'deepseek-v4-flash' })
  assert.deepEqual(server.methods.filter((m) => m.startsWith('session/')), ['session/new', 'session/prompt', 'session/close'])
  assert.ok(progress.includes('生成中'))
  assert.equal(server.closed, true)
})

test('需要授权且阵眼拒绝：回 reject-once', { timeout: 15_000 }, async () => {
  const server = new FakeAcpServer({ askPermission: true })
  const runner = makeRunner(server)
  const asked = []
  const result = await runner.run(
    { title: '跑个危险命令' },
    {
      cwd: '/tmp',
      onApproval: async (info) => {
        asked.push(info)
        return false
      },
    },
  )
  assert.equal(result.ok, true, '拒绝一次授权不等于任务失败')
  assert.equal(asked.length, 1)
  assert.equal(asked[0].title, 'bash')
  assert.deepEqual(server.permissionAnswers, ['reject-once'])
})

test('已授权危险任务：自动放行，不打扰阵眼', { timeout: 15_000 }, async () => {
  const server = new FakeAcpServer({ askPermission: true })
  const runner = makeRunner(server)
  let asked = 0
  const result = await runner.run(
    { title: '重启服务' },
    { cwd: '/tmp', danger: true, onApproval: async () => { asked += 1; return false } },
  )
  assert.equal(result.ok, true)
  assert.equal(asked, 0, 'danger 任务不该再问阵眼')
  assert.deepEqual(server.permissionAnswers, ['allow-once'])
})

test('没有凭据：不启动 ACP 进程', { timeout: 10_000 }, async () => {
  const server = new FakeAcpServer()
  const runner = new AcpRunner({
    dshBin: '/fake',
    dshHome: null,
    env: {},
    spawnImpl: () => {
      throw new Error('不应该启动进程')
    },
  })
  const result = await runner.run({ title: 'x' }, { cwd: '/definitely/not/here' })
  assert.equal(result.ok, false)
  assert.match(result.error, /DEEPSEEK_API_KEY/)
})

test('取消：发 session/cancel 并标记 cancelled', { timeout: 15_000 }, async () => {
  const server = new FakeAcpServer({ askPermission: false, hang: true })
  const runner = makeRunner(server)
  const promise = runner.run({ title: '慢任务' }, { cwd: '/tmp' })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(runner.running, true)
  runner.cancel()
  const result = await promise
  assert.equal(result.cancelled, true)
  assert.ok(server.methods.includes('session/cancel'))
})

test('AcpClient 把服务端请求转发给 onPermission', { timeout: 10_000 }, async () => {
  const server = new FakeAcpServer({ askPermission: true })
  const client = new AcpClient({
    command: 'node',
    args: [],
    env: {},
    spawnImpl: () => server,
  })
  client.start()
  await client.initialize()
  const created = await client.newSession('/tmp')
  assert.equal(created.sessionId, 'sess-fake')
  client.onPermission = async () => true
  const result = await client.prompt('sess-fake', 'hi')
  assert.equal(result.stopReason, 'end_turn')
  assert.deepEqual(server.permissionAnswers, ['allow-once'])
  client.kill()
})
