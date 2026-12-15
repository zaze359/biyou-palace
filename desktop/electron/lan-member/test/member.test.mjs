/**
 * 仙徒侧集成测试：真实 FormationHost + 真实 HTTP/UDP，执行器用假实现。
 *
 *   node --test electron/lan-member/test/member.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { FormationHost } from '../../lan-host/index.js'
import { MemberHost } from '../index.js'
import { discoverRooms } from '../client.js'

const DEVICE = {
  device_id: 'test-member-device',
  name: '测试仙徒',
  platform: 'desktop',
  app_version: '0.1.0',
}

const AGENT = { root: 'inner', skills: ['chat'], tools: ['read_file', 'write_file'], max_concurrency: 1 }

class FakeRunner {
  constructor({ result = { ok: true, summary: '已修好登录页', cancelled: false, error: null }, hang = false } = {}) {
    this.result = result
    this.hang = hang
    this.calls = []
    this.cancelled = false
    this.#pending = null
  }

  #pending

  run(ticket, { cwd, danger = false, mcpServers = [], onProgress } = {}) {
    this.calls.push({ ticket, cwd, danger, mcpServers })
    onProgress?.('开始执行')
    if (!this.hang) return Promise.resolve(this.result)
    return new Promise((resolve) => {
      this.#pending = resolve
    })
  }

  cancel() {
    this.cancelled = true
    this.#pending?.({ ok: false, cancelled: true, summary: '', error: '已按阵眼要求中止' })
    this.#pending = null
  }
}

/** 会先向阵眼要一次工具审批的假执行器。 */
class ApprovingRunner {
  constructor() {
    this.approvals = []
    this.cancelled = false
  }

  async run(ticket, { onApproval } = {}) {
    const allowed = await onApproval({ title: 'bash', description: '需要执行一条命令' })
    this.approvals.push(allowed)
    return { ok: true, summary: `approval=${allowed}`, cancelled: false, error: null }
  }

  cancel() {
    this.cancelled = true
  }
}

async function startHost() {
  const host = new FormationHost({
    logger: () => {},
    hostName: '测试阵主',
    platform: 'macos',
    appVersion: '0.1.0',
  })
  const snapshot = await host.open({
    name: '测试阵',
    mode: 'open',
    httpPort: 0,
    discoveryPort: 0,
    announceIntervalMs: 0,
    discovery: true,
  })
  return {
    host,
    snapshot,
    port: snapshot.endpoints.http_port,
    roomId: snapshot.room.room_id,
    hostToken: host.snapshot({ includeHostToken: true }).hostToken,
  }
}

async function call(base, method, path, { body, hostToken } = {}) {
  const headers = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (hostToken) headers['x-biyou-host-token'] = hostToken
  const response = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function waitFor(predicate, timeoutMs = 6_000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(intervalMs)
  }
  return null
}

function makeMember(runner, extra = {}) {
  return new MemberHost({
    device: DEVICE,
    agent: AGENT,
    runner,
    logger: () => {},
    pollMs: 150,
    heartbeatMs: 1_000,
    ...extra,
  })
}

/** 建一个可用的临时 git 仓库，供隔离工作区测试。 */
function makeRepo() {
  const dir = mkdtempSync(joinPath(tmpdir(), 'biyou-repo-'))
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'])
  writeFileSync(joinPath(dir, 'README.md'), '# repo\n')
  execFileSync('git', ['-C', dir, 'add', '.'])
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'init'])
  return dir
}

test('寻阵：UDP discover 能看到阵与端口', { timeout: 20_000 }, async () => {
  const { host, snapshot } = await startHost()
  try {
    const rooms = await discoverRooms({
      port: snapshot.endpoints.discovery_port,
      addresses: ['127.0.0.1'],
      timeoutMs: 600,
    })
    assert.equal(rooms.length, 1)
    assert.equal(rooms[0].roomId, snapshot.room.room_id)
    assert.equal(rooms[0].port, snapshot.endpoints.http_port)
    assert.equal(rooms[0].mode, 'open')
  } finally {
    await host.stop()
  }
})

test('入阵 → 定向派差 → 自动领命执行 → 回禀 → 验收', { timeout: 30_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new FakeRunner()
  const member = makeMember(runner)
  const base = `http://127.0.0.1:${port}`
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    assert.equal(joined.joined, true)
    assert.equal(joined.member_id, member.status().member_id)

    const members = await call(base, 'GET', '/lan/v1/members', { hostToken })
    assert.equal(members.body.members.length, 1)

    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: {
        title: '修复登录页',
        kind: 'inference',
        assign_to: member.status().member_id,
      },
    })
    assert.equal(created.status, 201)
    const ticketId = created.body.ticket.ticket_id

    const reported = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    })
    assert.ok(reported, '仙徒应执行完并回禀')
    assert.equal(reported.assignment.outcome, 'done')
    assert.equal(runner.calls.length, 1)
    assert.equal(runner.calls[0].ticket.title, '修复登录页')

    const reports = await call(base, 'GET', `/lan/v1/tasks/${ticketId}/reports`, { hostToken })
    assert.deepEqual(
      reports.body.reports.map((item) => item.status),
      ['progress', 'done'],
    )
    assert.match(reports.body.reports[1].summary, /已修好/)

    const verified = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/verify`, {
      hostToken,
      body: { decision: 'accept' },
    })
    assert.equal(verified.body.ticket.status, 'completed')
  } finally {
    await member.leave()
    await host.stop()
  }
})

test('悬赏：合格仙徒自动认领推理任务', { timeout: 30_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new FakeRunner({ result: { ok: true, summary: '识别完成', cancelled: false, error: null } })
  const member = makeMember(runner)
  const base = `http://127.0.0.1:${port}`
  try {
    await member.join({ host: '127.0.0.1', port, roomId })

    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: { title: '识别一张截图', kind: 'inference', required_skills: ['chat'] },
    })
    const ticketId = created.body.ticket.ticket_id

    const reported = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    })
    assert.ok(reported, '悬赏应被认领并执行')
    assert.equal(reported.assignment.member_id, member.status().member_id)
  } finally {
    await member.leave()
    await host.stop()
  }
})

test('工作区不存在：如实报失败，不假装执行', { timeout: 20_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new FakeRunner()
  const member = makeMember(runner)
  const base = `http://127.0.0.1:${port}`
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: {
        title: '改一个不存在的目录',
        kind: 'workspace',
        execution: { host_member_id: joined.member_id, paths: ['/definitely/not/here'] },
        assign_to: joined.member_id,
      },
    })
    const ticketId = created.body.ticket.ticket_id

    const failed = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    })
    assert.ok(failed, '应回禀（失败）')
    assert.equal(failed.assignment.outcome, 'failed')
    assert.equal(runner.calls.length, 0, '没有工作区就不该启动执行器')

    const reports = await call(base, 'GET', `/lan/v1/tasks/${ticketId}/reports`, { hostToken })
    assert.match(reports.body.reports.at(-1).summary, /本机没有任务要求的工作区/)
  } finally {
    await member.leave()
    await host.stop()
  }
})

test('危险任务先阻塞，授权后才带 danger-full-access 执行', { timeout: 30_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new FakeRunner()
  const member = makeMember(runner)
  const base = `http://127.0.0.1:${port}`
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: {
        title: '重启服务',
        kind: 'inference',
        risk: 'pozhen',
        assign_to: joined.member_id,
      },
    })
    const ticketId = created.body.ticket.ticket_id

    const blocked = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'blocked' ? ticket : null
    })
    assert.ok(blocked, '危险任务应先停下等授权')
    assert.equal(blocked.last_reason_code, 'needs_authorization')
    assert.deepEqual(blocked.attention.categories, ['approval'])
    assert.equal(blocked.next_action.kind, 'authorize')
    assert.equal(runner.calls.length, 0, '授权前不许执行')

    const authorized = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/authorize`, {
      hostToken,
      body: { allow: true },
    })
    assert.equal(authorized.status, 200)
    assert.equal(authorized.body.ticket.execution.danger, true)
    assert.equal(authorized.body.ticket.status, 'offered', '授权后应直接回派给原机器')

    const done = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    })
    assert.ok(done, '授权后应执行完成')
    assert.equal(runner.calls.length, 1)
    assert.equal(runner.calls[0].danger, true, '授权后必须用 danger 模式')
  } finally {
    await member.leave()
    await host.stop()
  }
})

test('拒绝授权：任务直接失败，不执行', { timeout: 20_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new FakeRunner()
  const member = makeMember(runner)
  const base = `http://127.0.0.1:${port}`
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: { title: '外发数据', kind: 'inference', risk: 'chuandao', assign_to: joined.member_id },
    })
    const ticketId = created.body.ticket.ticket_id

    await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'blocked' ? ticket : null
    })

    const denied = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/authorize`, {
      hostToken,
      body: { allow: false, note: '不允许外发' },
    })
    assert.equal(denied.status, 200)
    assert.equal(denied.body.ticket.status, 'failed')
    assert.equal(denied.body.ticket.result.decision, 'authorization_denied')
    assert.equal(runner.calls.length, 0)
  } finally {
    await member.leave()
    await host.stop()
  }
})

test('墙钟上限：超过 budget.max_wall_time_s 本机自动中止', { timeout: 30_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new FakeRunner({ hang: true })
  const member = makeMember(runner)
  const base = `http://127.0.0.1:${port}`
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: {
        title: '会超时的任务',
        kind: 'inference',
        budget: { max_wall_time_s: 1 },
        assign_to: joined.member_id,
      },
    })
    const ticketId = created.body.ticket.ticket_id

    const started = await waitFor(() => (runner.calls.length > 0 ? true : null))
    assert.ok(started, '执行器应已启动')

    const reported = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    }, 8_000)
    assert.ok(reported, '超时后应回禀')
    assert.equal(reported.assignment.outcome, 'failed')
    assert.equal(runner.cancelled, true, '超时后应中止执行器')

    const reports = await call(base, 'GET', `/lan/v1/tasks/${ticketId}/reports`, { hostToken })
    assert.match(reports.body.reports.at(-1).summary, /墙钟上限/)
  } finally {
    await member.leave()
    await host.stop()
  }
})

test('执行器带 ask_shifu MCP 工具，凭据只经环境变量', { timeout: 20_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new FakeRunner()
  const member = makeMember(runner, { nodePath: process.execPath })
  const base = `http://127.0.0.1:${port}`
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: { title: '需要提问的任务', kind: 'inference', assign_to: joined.member_id },
    })
    const ticketId = created.body.ticket.ticket_id

    await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    })

    const servers = runner.calls[0].mcpServers
    assert.equal(servers.length, 1)
    assert.equal(servers[0].name, 'biyou-ask')
    assert.equal(servers[0].command, process.execPath)
    assert.ok(servers[0].args[0].endsWith('ask-server.js'))
    const env = Object.fromEntries(servers[0].env.map((item) => [item.name, item.value]))
    assert.equal(env.BIYOU_ASSIGNMENT_ID, created.body.ticket.assignment.assignment_id)
    assert.ok(env.BIYOU_TOKEN)
    assert.match(env.BIYOU_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/)
  } finally {
    await member.leave()
    await host.stop()
  }
})

test('隔离工作区：在成员本机建 worktree，不动原仓库', { timeout: 40_000 }, async () => {
  const dataDir = mkdtempSync(joinPath(tmpdir(), 'biyou-member-'))
  const repo = makeRepo()
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new FakeRunner({ result: { ok: true, summary: '改完了', cancelled: false, error: null } })
  const member = makeMember(runner, { dataDir })
  const base = `http://127.0.0.1:${port}`
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: {
        title: '在隔离副本里改',
        kind: 'workspace',
        execution: { host_member_id: joined.member_id, workspace_mode: 'isolated', paths: [repo] },
        assign_to: joined.member_id,
      },
    })
    const ticketId = created.body.ticket.ticket_id

    const reported = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    })
    assert.ok(reported, '应执行完成')
    assert.equal(runner.calls.length, 1)

    const cwd = runner.calls[0].cwd
    assert.notEqual(cwd, repo, '不能在原仓库里执行')
    assert.ok(cwd.includes('lan-worktrees'), `应落在 worktree 根目录，实际 ${cwd}`)
    assert.ok(existsSync(joinPath(cwd, 'README.md')), '副本应有检出内容')

    // 原仓库保持干净
    const status = execFileSync('git', ['-C', repo, 'status', '--porcelain']).toString().trim()
    assert.equal(status, '', '原仓库不应被改动')

    const reports = await call(base, 'GET', `/lan/v1/tasks/${ticketId}/reports`, { hostToken })
    const artifacts = reports.body.reports.at(-1).artifacts
    assert.ok(artifacts.some((item) => item.startsWith('branch:biyou/')), `回禀应带分支：${artifacts}`)
    assert.ok(artifacts.some((item) => item.startsWith('worktree:')))
  } finally {
    await member.leave()
    await host.stop()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }
})

test('隔离工作区：不是 git 仓库时如实报失败，不回落到原目录', { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(joinPath(tmpdir(), 'biyou-member-'))
  const plain = mkdtempSync(joinPath(tmpdir(), 'biyou-plain-'))
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new FakeRunner()
  const member = makeMember(runner, { dataDir })
  const base = `http://127.0.0.1:${port}`
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: {
        title: '普通目录也要隔离',
        kind: 'workspace',
        execution: { host_member_id: joined.member_id, workspace_mode: 'isolated', paths: [plain] },
        assign_to: joined.member_id,
      },
    })
    const ticketId = created.body.ticket.ticket_id

    const reported = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    })
    assert.ok(reported)
    assert.equal(reported.assignment.outcome, 'failed')
    assert.equal(runner.calls.length, 0, '建不出副本就不该启动执行器')

    const reports = await call(base, 'GET', `/lan/v1/tasks/${ticketId}/reports`, { hostToken })
    assert.match(reports.body.reports.at(-1).summary, /创建隔离工作区失败/)
  } finally {
    await member.leave()
    await host.stop()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(plain, { recursive: true, force: true })
  }
})

test('逐次审批：阵眼允许一次后继续执行', { timeout: 30_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new ApprovingRunner()
  const member = makeMember(runner)
  const base = `http://127.0.0.1:${port}`
  let polls = 0
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    await new Promise((resolve) => {
      member.client.once('events-open', resolve)
      setTimeout(resolve, 1_500)
    })
    const original = member.client.getApproval.bind(member.client)
    member.client.getApproval = async (...args) => {
      polls += 1
      return await original(...args)
    }
    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: { title: '要跑命令的任务', kind: 'inference', assign_to: joined.member_id },
    })
    const ticketId = created.body.ticket.ticket_id

    const waiting = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.approvals?.length ? ticket : null
    })
    assert.ok(waiting, '观星台应看到待审批')
    assert.equal(waiting.approvals[0].tool, 'bash')
    assert.ok(waiting.attention.categories.includes('approval'))

    const decided = await call(
      base,
      'POST',
      `/lan/v1/tasks/${ticketId}/approvals/${waiting.approvals[0].approval_id}`,
      { hostToken, body: { allow: true, note: '允许一次' } },
    )
    assert.equal(decided.status, 200)
    assert.equal(decided.body.approval.status, 'allowed')

    const done = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    })
    assert.ok(done, '允许后应继续执行并回禀')
    assert.deepEqual(runner.approvals, [true])

    const reports = await call(base, 'GET', `/lan/v1/tasks/${ticketId}/reports`, { hostToken })
    assert.match(reports.body.reports.at(-1).summary, /approval=true/)
    assert.equal(polls, 0, '阵眼的决定应通过 SSE 推送，而不是轮询')
  } finally {
    await member.leave()
    await host.stop()
  }
})

test('逐次审批：阵眼拒绝后按拒绝继续', { timeout: 30_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new ApprovingRunner()
  const member = makeMember(runner)
  const base = `http://127.0.0.1:${port}`
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: { title: '会被拒绝的任务', kind: 'inference', assign_to: joined.member_id },
    })
    const ticketId = created.body.ticket.ticket_id

    const waiting = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.approvals?.length ? ticket : null
    })
    assert.ok(waiting)

    await call(base, 'POST', `/lan/v1/tasks/${ticketId}/approvals/${waiting.approvals[0].approval_id}`, {
      hostToken,
      body: { allow: false },
    })

    await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    })
    assert.deepEqual(runner.approvals, [false])
  } finally {
    await member.leave()
    await host.stop()
  }
})

test('成员端复核：待复核进入成员状态，复核后结道果', { timeout: 30_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const worker = makeMember(new FakeRunner(), {
    device: { ...DEVICE, device_id: 'review-worker' },
    agent: { ...AGENT, cultivation: 3 },
    autoPoll: false,
  })
  const reviewer = makeMember(new FakeRunner(), {
    device: { ...DEVICE, device_id: 'review-reviewer' },
    agent: { ...AGENT, cultivation: 7 },
  })
  const base = `http://127.0.0.1:${port}`
  try {
    const workerJoined = await worker.join({ host: '127.0.0.1', port, roomId })
    const reviewerJoined = await reviewer.join({ host: '127.0.0.1', port, roomId })

    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: {
        title: '需要护道的任务',
        kind: 'inference',
        tier: 7,
        assign_to: workerJoined.member_id,
        reviewer_member_id: reviewerJoined.member_id,
      },
    })
    const ticketId = created.body.ticket.ticket_id
    const assignmentId = created.body.ticket.assignment.assignment_id
    await worker.client.accept(assignmentId)
    await worker.client.report(assignmentId, { status: 'done', summary: '交付' })

    const initial = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/verify`, {
      hostToken,
      body: { decision: 'accept' },
    })
    assert.equal(initial.body.ticket.status, 'verifying')

    const pending = await waitFor(
      () => (reviewer.status().pending_reviews?.length ? reviewer.status() : null),
      6_000,
    )
    assert.ok(pending, '复核人应看到待复核')
    assert.equal(pending.pending_reviews[0].ticket_id, ticketId)

    const reviewed = await reviewer.reviewTicket(ticketId, 'accept')
    assert.equal(reviewed.ticket.status, 'completed')
    assert.equal(reviewer.status().pending_reviews.length, 0, '复核后应清空')

    const history = await call(base, 'GET', '/lan/v1/history', { hostToken })
    const record = history.body.history.records.find((item) => item.ticket_id === ticketId)
    assert.equal(record.reviewer.kind, 'member')
    assert.equal(record.reviewer.member_id, reviewerJoined.member_id)
  } finally {
    await worker.leave()
    await reviewer.leave()
    await host.stop()
  }
})

test('阵眼取消：SSE 通知到达，执行器被中止', { timeout: 30_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const runner = new FakeRunner({ hang: true })
  const member = makeMember(runner)
  const base = `http://127.0.0.1:${port}`
  try {
    const joined = await member.join({ host: '127.0.0.1', port, roomId })
    const created = await call(base, 'POST', '/lan/v1/tasks', {
      hostToken,
      body: { title: '会被取消', kind: 'inference', assign_to: joined.member_id },
    })
    const ticketId = created.body.ticket.ticket_id

    const started = await waitFor(() => (runner.calls.length > 0 ? true : null))
    assert.ok(started, '执行器应已启动')

    const canceled = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/cancel`, {
      hostToken,
      body: { reason: '阵眼改主意' },
    })
    assert.equal(canceled.status, 200)

    const stopped = await waitFor(() => (runner.cancelled ? true : null), 5_000)
    assert.ok(stopped, '应收到 task.canceled 并中止执行器')
  } finally {
    await member.leave()
    await host.stop()
  }
})

test('阵散：仙徒停止轮询并回到未入阵', { timeout: 20_000 }, async () => {
  const { host, port, roomId, hostToken } = await startHost()
  const member = makeMember(new FakeRunner())
  const base = `http://127.0.0.1:${port}`
  try {
    await member.join({ host: '127.0.0.1', port, roomId })
    assert.equal(member.status().joined, true)

    await call(base, 'POST', '/lan/v1/disband', { hostToken })
    const closed = await waitFor(() => (member.status().joined === false ? true : null), 5_000)
    assert.ok(closed, '阵散后客户端应标记为未入阵')
  } finally {
    await member.leave()
    await host.stop()
  }
})
