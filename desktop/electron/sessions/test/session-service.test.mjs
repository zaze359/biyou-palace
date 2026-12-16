/**
 * 会话服务：ACP 引擎适配、流式消息、审批、取消与持久化。
 *
 *   node --test electron/sessions/test/session-service.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { SessionService } from '../session-service.js'

const AGENT = join(dirname(fileURLToPath(import.meta.url)), 'fake-acp-agent.mjs')

function startService(dataDir, extra = {}) {
  const service = new SessionService({
    dataDir,
    engine: { command: process.execPath, args: [AGENT], env: { ...process.env } },
    ...extra,
  })
  return { service }
}

test('会话：创建、流式回包、审批允许、用量落库', { timeout: 20_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'biyou-session-'))
  const { service, dir } = startService(dataDir)
  try {
    const created = await service.createSession({ cwd: '/tmp', title: '测试会话' })
    assert.ok(created.session_id)
    assert.equal(service.list().length, 1)

    const approvals = []
    service.on('session.approval', (event) => approvals.push(event))
    const turn = service.send(created.session_id, '你好')

    const approval = await waitFor(() => (approvals.length ? approvals[0] : null))
    assert.ok(approval, '应收到审批请求')
    assert.equal(approval.approval.tool, 'bash')
    service.decide(created.session_id, approval.approval.approval_id, true)

    const result = await turn
    assert.equal(result.stop_reason, 'end_turn')
    assert.equal(result.usage.totalTokens, 10)

    const session = service.get(created.session_id)
    const roles = session.messages.map((message) => message.role)
    assert.deepEqual(roles, ['user', 'assistant', 'approval'])
    assert.match(session.messages[1].text, /你好（已允许）/)
    assert.equal(session.messages[1].text.includes('你'), true)
  } finally {
    await service.closeAll()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('会话：拒绝审批后继续执行', { timeout: 20_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'biyou-session-'))
  const { service, dir } = startService(dataDir)
  try {
    const created = await service.createSession({ cwd: '/tmp' })
    const approvals = []
    service.on('session.approval', (event) => approvals.push(event))
    const turn = service.send(created.session_id, '再来一次')
    const approval = await waitFor(() => (approvals.length ? approvals[0] : null))
    service.decide(created.session_id, approval.approval.approval_id, false)
    await turn
    const session = service.get(created.session_id)
    const assistant = session.messages.find((message) => message.role === 'assistant')
    assert.match(assistant.text, /已拒绝/)
  } finally {
    await service.closeAll()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('会话：取消在途回合', { timeout: 20_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'biyou-session-'))
  const { service, dir } = startService(dataDir)
  try {
    const created = await service.createSession({ cwd: '/tmp' })
    const turn = service.send(created.session_id, 'cancel-me')
    await sleep(150)
    service.cancel(created.session_id)
    const result = await turn
    assert.equal(result.stop_reason, 'cancelled')
  } finally {
    await service.closeAll()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('会话：重启后可从磁盘恢复历史（只读）', { timeout: 20_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'biyou-session-'))
  const first = startService(dataDir)
  let sessionId
  try {
    const created = await first.service.createSession({ cwd: '/tmp', title: '持久化' })
    sessionId = created.session_id
    const approvals = []
    first.service.on('session.approval', (event) => approvals.push(event))
    const turn = first.service.send(sessionId, '记住我')
    const approval = await waitFor(() => (approvals.length ? approvals[0] : null))
    first.service.decide(sessionId, approval.approval.approval_id, true)
    await turn
    await first.service.closeAll()
  } finally {
  }

  const second = new SessionService({ dataDir, engine: null })
  try {
    const restored = second.restore()
    assert.equal(restored, 1)
    const session = second.get(sessionId)
    assert.equal(session.title, '持久化')
    assert.ok(session.messages.some((message) => message.text.includes('你好')))
    assert.equal(session.closed, true)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await sleep(20)
  }
  return null
}
