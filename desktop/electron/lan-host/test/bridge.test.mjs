/**
 * 观星台数据桥测试：真实 loopback HTTP + 文件令牌。
 *
 *   node --test electron/lan-host/test/bridge.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startLanBridge } from '../../lan-bridge.js'

function fakeHost() {
  return {
    snapshot: () => ({
      state: 'hosting',
      room: { name: '测试阵', players: 1, capacity: 8 },
      members: [],
      board: { seq: 1, counts: {}, needs_action: 0 },
      boardRestore: null,
      endpoints: { http_port: 1 },
    }),
    board: () => ({ status: 200, body: { ok: true, board: { tickets: [{ ticket_id: 'tkt-1' }] } } }),
    createTask: (input) => ({ status: 201, body: { ok: true, ticket: { ticket_id: 'tkt-2', title: input.title } } }),
    cancelTask: () => ({ status: 409, body: { ok: false, error: { code: 'ticket_not_cancelable', message: '不行' } } }),
  }
}

async function withBridge(run) {
  const dataDir = mkdtempSync(join(tmpdir(), 'biyou-bridge-'))
  const bridge = await startLanBridge({ ensureHost: fakeHost, dataDir, logger: () => {} })
  try {
    await run(bridge, dataDir)
  } finally {
    await bridge.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('桥接文件：0600、含地址与令牌', { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, dataDir) => {
    const file = join(dataDir, 'lan-bridge.json')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.version, 1)
    assert.match(saved.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.ok(saved.token.length >= 32)
    if (process.platform !== 'win32') {
      const mode = statSync(file).mode & 0o777
      assert.equal(mode, 0o600, '令牌文件必须只有本人可读')
    }
  })
})

test('没有令牌一律 401', { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, dataDir) => {
    const saved = JSON.parse(readFileSync(join(dataDir, 'lan-bridge.json'), 'utf8'))
    const noToken = await fetch(`${bridge.url}/state`)
    assert.equal(noToken.status, 401)
    const wrong = await fetch(`${bridge.url}/state`, { headers: { authorization: 'Bearer nope' } })
    assert.equal(wrong.status, 401)
    const right = await fetch(`${bridge.url}/state`, {
      headers: { authorization: `Bearer ${saved.token}` },
    })
    assert.equal(right.status, 200)
    const payload = await right.json()
    assert.equal(payload.ok, true)
    assert.equal(payload.value.state, 'hosting')
    assert.equal(payload.value.boardRestore, null)
  })
})

test('action 白名单：board/createTask 放行、未知动作拒绝、业务错误透传', { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, dataDir) => {
    const token = JSON.parse(readFileSync(join(dataDir, 'lan-bridge.json'), 'utf8')).token
    const call = async (action, args = {}) => {
      const response = await fetch(`${bridge.url}/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, args }),
      })
      return { status: response.status, body: await response.json() }
    }

    const board = await call('board')
    assert.equal(board.status, 200)
    assert.deepEqual(board.body.value.board.tickets, [{ ticket_id: 'tkt-1' }])

    const created = await call('createTask', { input: { title: '新任务' } })
    assert.equal(created.status, 200)
    assert.equal(created.body.value.ticket.title, '新任务')

    const unknown = await call('rm -rf /')
    assert.equal(unknown.status, 400)
    assert.equal(unknown.body.error.code, 'unknown_action')

    const failed = await call('cancelTask', { ticketId: 'tkt-1' })
    assert.equal(failed.status, 409)
    assert.equal(failed.body.error.code, 'ticket_not_cancelable')
  })
})
