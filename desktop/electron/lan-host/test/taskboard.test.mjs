/**
 * 阵内任务派发集成测试：真实 HTTP + SSE，按「只派给已入阵成员」的场景跑。
 *
 *   node --test electron/lan-host/test/taskboard.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { FormationHost } from '../index.js'

function device(prefix) {
  const suffix = Math.random().toString(16).slice(2, 10)
  return {
    device_id: `${prefix}-${suffix}`,
    name: `仙徒 ${suffix}`,
    platform: 'android',
    app_version: '0.1.0',
  }
}

function agent(overrides = {}) {
  return {
    root: 'inner',
    skills: ['chat'],
    tools: ['read_file', 'write_file'],
    max_concurrency: 1,
    ...overrides,
  }
}

function joinBody(roomId, dev, agentBody = agent()) {
  return { protocol: 1, room_id: roomId, device: dev, agent: agentBody }
}

async function call(base, method, path, { body, token, hostToken } = {}) {
  const headers = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (token) headers.authorization = `Bearer ${token}`
  if (hostToken) headers['x-biyou-host-token'] = hostToken
  const response = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text }
  }
  return { status: response.status, body: json }
}

async function startHost(options = {}, extra = {}) {
  const host = new FormationHost({
    logger: () => {},
    hostName: '测试阵主',
    platform: 'macos',
    appVersion: '0.1.0',
    ...extra,
  })
  const snapshot = await host.open({
    name: '测试阵',
    mode: 'open',
    httpPort: 0,
    discovery: false,
    ...options,
  })
  return {
    host,
    base: `http://127.0.0.1:${snapshot.endpoints.http_port}`,
    roomId: snapshot.room.room_id,
    hostToken: host.snapshot({ includeHostToken: true }).hostToken,
  }
}

async function join(base, roomId, prefix, agentBody = agent()) {
  const joined = await call(base, 'POST', '/lan/v1/join', {
    body: joinBody(roomId, device(prefix), agentBody),
  })
  assert.equal(joined.status, 200, `入阵应成功：${JSON.stringify(joined.body)}`)
  return { memberId: joined.body.member_id, token: joined.body.session_token }
}

function createTask(base, hostToken, body) {
  return call(base, 'POST', '/lan/v1/tasks', { body, hostToken })
}

test('定向派差：workspace 任务只认目标机器，齐全流程到验收', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const owner = await join(base, roomId, 'owner')
    const other = await join(base, roomId, 'other')

    // 指定了别的成员 → 拒绝，不静默改派
    const wrong = await createTask(base, hostToken, {
      title: '改本地文件',
      kind: 'workspace',
      execution: { host_member_id: owner.memberId, paths: ['/tmp/proj'] },
      assign_to: other.memberId,
    })
    assert.equal(wrong.status, 201)
    assert.equal(wrong.body.assign_error, 'ticket_needs_binding')
    assert.equal(wrong.body.ticket.status, 'pending')

    const created = await createTask(base, hostToken, {
      title: '改本地文件',
      goal: '修复登录页',
      kind: 'workspace',
      tier: 3,
      risk: 'rushi',
      execution: { host_member_id: owner.memberId, paths: ['/tmp/proj'] },
      required_tools: ['write_file'],
      assign_to: owner.memberId,
    })
    assert.equal(created.status, 201)
    assert.equal(created.body.ticket.status, 'offered')
    assert.ok(created.body.ticket.current_assignment_id)
    const ticketId = created.body.ticket.ticket_id
    const assignmentId = created.body.ticket.assignment.assignment_id

    // 只有目标成员看到这条派差
    const otherInbox = await call(base, 'GET', '/lan/v1/tasks/inbox', { token: other.token })
    assert.equal(otherInbox.status, 200)
    assert.equal(otherInbox.body.assignments.length, 0)

    const inbox = await call(base, 'GET', '/lan/v1/tasks/inbox', { token: owner.token })
    assert.equal(inbox.body.assignments.length, 1)
    assert.equal(inbox.body.assignments[0].assignment_id, assignmentId)

    const accepted = await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/accept`, {
      token: owner.token,
    })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.ticket.status, 'accepted')

    const boardBefore = await call(base, 'GET', '/lan/v1/board', { hostToken })
    const seqBefore = boardBefore.body.board.seq

    const progress = await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, {
      token: owner.token,
      body: { seq: 1, status: 'progress', summary: 'write_file: src/login.tsx' },
    })
    assert.equal(progress.status, 200)
    assert.equal(progress.body.ticket.status, 'running')

    // 进度不唤醒阵眼：board.seq 不推进
    const boardAfter = await call(base, 'GET', '/lan/v1/board', { hostToken })
    assert.equal(boardAfter.body.board.seq, seqBefore)
    const runningTicket = boardAfter.body.board.tickets.find((item) => item.ticket_id === ticketId)
    assert.equal(runningTicket.activity, 'write_file: src/login.tsx')

    const done = await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, {
      token: owner.token,
      body: { seq: 2, status: 'done', summary: '已修好', artifacts: ['patch'] },
    })
    assert.equal(done.status, 200)
    assert.equal(done.body.ticket.status, 'reported')
    assert.equal(done.body.ticket.attention.requires_action, true)

    const verified = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/verify`, {
      hostToken,
      body: { decision: 'accept' },
    })
    assert.equal(verified.status, 200)
    assert.equal(verified.body.ticket.status, 'completed')

    const reports = await call(base, 'GET', `/lan/v1/tasks/${ticketId}/reports`, { hostToken })
    assert.equal(reports.body.reports.length, 2)
    assert.deepEqual(reports.body.reports.map((item) => item.status), ['progress', 'done'])
  } finally {
    await host.stop()
  }
})

test('悬赏兜底：无定向时开放认领，技能不匹配置为不合格', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const coder = await join(base, roomId, 'coder', agent({ skills: ['chat'], max_concurrency: 2 }))
    const phone = await join(base, roomId, 'phone', agent({ root: 'outer', skills: ['ocr'], tools: [] }))

    const created = await createTask(base, hostToken, {
      title: 'OCR 一张截图',
      kind: 'inference',
      required_skills: ['ocr'],
    })
    assert.equal(created.status, 201)
    assert.equal(created.body.ticket.status, 'pending')
    const ticketId = created.body.ticket.ticket_id

    // 技能不匹配的人看不到、也抢不到
    const coderInbox = await call(base, 'GET', '/lan/v1/tasks/inbox', { token: coder.token })
    assert.equal(coderInbox.body.open.length, 0)
    const refused = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/claim`, { token: coder.token })
    assert.equal(refused.status, 409)
    assert.equal(refused.body.error.code, 'skills_unmatched')

    const phoneInbox = await call(base, 'GET', '/lan/v1/tasks/inbox', { token: phone.token })
    assert.equal(phoneInbox.body.open.length, 1)

    const claimed = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/claim`, { token: phone.token })
    assert.equal(claimed.status, 200)
    assert.equal(claimed.body.ticket.status, 'offered')
    assert.equal(claimed.body.ticket.assignment.member_id, phone.memberId)
  } finally {
    await host.stop()
  }
})

test('回禀顺序：乱序拒绝、重复幂等、终态后拒绝、越权拒绝', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const owner = await join(base, roomId, 'seq-owner')
    const intruder = await join(base, roomId, 'seq-intruder')

    const created = await createTask(base, hostToken, {
      title: '回禀顺序',
      kind: 'inference',
      assign_to: owner.memberId,
    })
    const ticketId = created.body.ticket.ticket_id
    const assignmentId = created.body.ticket.assignment.assignment_id
    const report = (body, token = owner.token) =>
      call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, { token, body })

    assert.equal((await report({ seq: 1, status: 'progress', summary: '开始' })).status, 200)

    const duplicated = await report({ seq: 1, status: 'progress', summary: '开始' })
    assert.equal(duplicated.status, 200)
    assert.equal(duplicated.body.duplicate, true)

    assert.equal((await report({ seq: 2, status: 'progress', summary: '继续' })).status, 200)

    const outOfOrder = await report({ seq: 1, status: 'progress' })
    assert.equal(outOfOrder.status, 409)
    assert.equal(outOfOrder.body.error.code, 'report_seq_conflict')

    const zero = await report({ seq: 0, status: 'progress' })
    assert.equal(zero.status, 400)
    assert.equal(zero.body.error.code, 'invalid_request')

    const forbidden = await report({ seq: 3, status: 'progress' }, intruder.token)
    assert.equal(forbidden.status, 403)
    assert.equal(forbidden.body.error.code, 'forbidden')

    const done = await report({ seq: 3, status: 'done', summary: '完成' })
    assert.equal(done.status, 200)
    assert.equal(done.body.ticket.status, 'reported')

    const afterTerminal = await report({ seq: 4, status: 'progress', summary: '再报' })
    assert.equal(afterTerminal.status, 409)
    assert.equal(afterTerminal.body.error.code, 'report_after_terminal')

    // 验收前不能重复取消/验收出错也应有稳定错误码
    const canceled = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/cancel`, { hostToken, body: {} })
    assert.equal(canceled.status, 409)
    assert.equal(canceled.body.error.code, 'task_not_cancelable')
  } finally {
    await host.stop()
  }
})

test('租约过期只降存活标记，不重派；重新心跳恢复', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost({
    leaseTtlSeconds: 1,
    heartbeatIntervalSeconds: 1,
    expirySweepMs: 50,
  })
  try {
    const owner = await join(base, roomId, 'lease-owner')
    const created = await createTask(base, hostToken, {
      title: '写文件',
      kind: 'workspace',
      execution: { host_member_id: owner.memberId },
      assign_to: owner.memberId,
    })
    const assignmentId = created.body.ticket.assignment.assignment_id

    await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/accept`, { token: owner.token })

    const offline = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      return board.body.board.members[0]?.status === 'offline' ? board.body.board : null
    }, 4000)
    assert.ok(offline, '租约应过期')

    const ticket = offline.tickets[0]
    assert.equal(ticket.status, 'accepted', '不许因为联系不上就重派/改状态')
    assert.equal(ticket.assignment.liveness, 'unverifiable')
    assert.equal(ticket.assignment.status, 'accepted')
    assert.deepEqual(ticket.attention.categories, ['unverifiable'])

    const heartbeat = await call(base, 'POST', '/lan/v1/heartbeat', { token: owner.token })
    assert.equal(heartbeat.status, 200)

    const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
    assert.equal(board.body.board.tickets[0].assignment.liveness, 'live')
    assert.equal(board.body.board.tickets[0].attention.requires_action, false)
  } finally {
    await host.stop()
  }
})

test('明确离阵才回收重派', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const leaver = await join(base, roomId, 'leaver', agent({ skills: ['chat'], max_concurrency: 2 }))
    const created = await createTask(base, hostToken, {
      title: '可重派任务',
      kind: 'inference',
      assign_to: leaver.memberId,
    })
    const ticketId = created.body.ticket.ticket_id

    assert.equal((await call(base, 'POST', '/lan/v1/leave', { token: leaver.token })).status, 200)

    const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
    const ticket = board.body.board.tickets[0]
    assert.equal(ticket.status, 'pending')
    assert.equal(ticket.assignment.interrupt_reason, 'left')
    assert.equal(ticket.assignment.status, 'interrupted')

    const newcomer = await join(base, roomId, 'newcomer', agent({ skills: ['chat'], max_concurrency: 2 }))
    const claimed = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/claim`, { token: newcomer.token })
    assert.equal(claimed.status, 200)
    assert.equal(claimed.body.ticket.status, 'offered')
    assert.equal(claimed.body.ticket.assignment.member_id, newcomer.memberId)
  } finally {
    await host.stop()
  }
})

test('连续三次放弃触发熔断，不再自动重试', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'breaker', agent({ skills: ['chat'], max_concurrency: 2 }))
    const created = await createTask(base, hostToken, {
      title: '会失败的任务',
      kind: 'inference',
      assign_to: worker.memberId,
    })
    const ticketId = created.body.ticket.ticket_id

    let assignmentId = created.body.ticket.assignment.assignment_id
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const abandoned = await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/abandon`, {
        token: worker.token,
        body: { reason: `第 ${attempt} 次失败` },
      })
      assert.equal(abandoned.status, 200)
      if (attempt < 3) {
        assert.equal(abandoned.body.ticket.status, 'pending')
        const claimed = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/claim`, {
          token: worker.token,
        })
        assert.equal(claimed.status, 200)
        assignmentId = claimed.body.ticket.assignment.assignment_id
      }
    }

    const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
    const ticket = board.body.board.tickets[0]
    assert.equal(ticket.status, 'failed')
    assert.equal(ticket.failure_count, 3)
    assert.equal(ticket.result.decision, 'circuit_broken')
  } finally {
    await host.stop()
  }
})

test('阵主取消：在途派差中断并通知仙徒', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  let events
  try {
    const worker = await join(base, roomId, 'cancel-worker')
    const created = await createTask(base, hostToken, {
      title: '会被取消',
      kind: 'inference',
      assign_to: worker.memberId,
    })
    const ticketId = created.body.ticket.ticket_id
    const assignmentId = created.body.ticket.assignment.assignment_id

    events = await openEvents(base, worker.token)
    const canceled = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/cancel`, {
      hostToken,
      body: { reason: '阵主改主意了' },
    })
    assert.equal(canceled.status, 200)
    assert.equal(canceled.body.ticket.status, 'canceled')

    const received = await readEvents(events.reader, (text) => text.includes('event: task.canceled'))
    assert.match(received.text, /event: task\.canceled/)

    const late = await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, {
      token: worker.token,
      body: { seq: 1, status: 'done' },
    })
    assert.equal(late.status, 409)
    assert.equal(late.body.error.code, 'report_after_terminal')
  } finally {
    events?.controller.abort()
    await host.stop()
  }
})

test('权限与阵散：成员不能看板，散阵后在途派差中断', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'perm')
    const created = await createTask(base, hostToken, {
      title: '权限检查',
      kind: 'inference',
      assign_to: worker.memberId,
    })
    assert.equal((await call(base, 'GET', '/lan/v1/board', { token: worker.token })).status, 403)
    assert.equal((await createTask(base, '', { title: 'x' })).status, 403)

    const invalid = await createTask(base, hostToken, { title: '', kind: 'inference' })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.error.code, 'invalid_request')

    const unbound = await createTask(base, hostToken, { title: '无归属', kind: 'workspace' })
    assert.equal(unbound.status, 400)
    assert.equal(unbound.body.error.code, 'ticket_needs_binding')

    const before = await call(base, 'GET', '/lan/v1/board', { hostToken })
    const liveTicket = before.body.board.tickets.find(
      (item) => item.ticket_id === created.body.ticket.ticket_id,
    )
    assert.equal(liveTicket.status, 'offered')

    await call(base, 'POST', '/lan/v1/disband', { hostToken })
    // 散阵清理是异步的（先回响应再关监听），等宿主动作真正回到 standalone
    assert.ok(await waitFor(async () => host.state === 'standalone', 3000), '散阵后应回到 standalone')
    const afterDisband = host.board()
    assert.equal(afterDisband.status, 409)
    assert.equal(afterDisband.body.error.code, 'room_not_found')
  } finally {
    await host.stop()
  }
})

test('掉线重入阵后仍能接回自己的 workspace 任务', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const dev = device('rejoin')
    const first = await call(base, 'POST', '/lan/v1/join', {
      body: joinBody(roomId, dev, agent({ skills: ['chat'], max_concurrency: 2 })),
    })
    assert.equal(first.status, 200)

    const created = await createTask(base, hostToken, {
      title: '重入阵也要能接回',
      kind: 'workspace',
      execution: { host_member_id: first.body.member_id },
      assign_to: first.body.member_id,
    })
    assert.equal(created.status, 201)
    const ticketId = created.body.ticket.ticket_id

    // 离阵 → 任务回到悬赏
    await call(base, 'POST', '/lan/v1/leave', { token: first.body.session_token })

    // 同一台机器重入阵：device_id 不变，member_id 会换
    const second = await call(base, 'POST', '/lan/v1/join', {
      body: joinBody(roomId, dev, agent({ skills: ['chat'], max_concurrency: 2 })),
    })
    assert.equal(second.status, 200)
    assert.notEqual(second.body.member_id, first.body.member_id)

    const claimed = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/claim`, {
      token: second.body.session_token,
    })
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body))
    assert.equal(claimed.body.ticket.assignment.member_id, second.body.member_id)
    assert.equal(claimed.body.ticket.execution.host_member_id, second.body.member_id)
  } finally {
    await host.stop()
  }
})

test('提问阻塞后继续：progress 回到 running 并唤醒', { timeout: 20_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'asker')
    const created = await createTask(base, hostToken, {
      title: '要问一句',
      kind: 'inference',
      assign_to: worker.memberId,
    })
    const ticketId = created.body.ticket.ticket_id
    const assignmentId = created.body.ticket.assignment.assignment_id
    const report = (body) =>
      call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, { token: worker.token, body })

    assert.equal((await report({ seq: 1, status: 'question', summary: '改共享组件还是只改这一页？' })).status, 200)

    const blocked = await call(base, 'GET', '/lan/v1/board', { hostToken })
    const blockedTicket = blocked.body.board.tickets.find((item) => item.ticket_id === ticketId)
    assert.equal(blockedTicket.status, 'blocked')
    assert.deepEqual(blockedTicket.attention.categories, ['input'])
    assert.equal(blockedTicket.next_action.kind, 'answer')

    assert.equal((await report({ seq: 2, status: 'progress', summary: '只改这一页' })).status, 200)

    const running = await call(base, 'GET', '/lan/v1/board', { hostToken })
    const runningTicket = running.body.board.tickets.find((item) => item.ticket_id === ticketId)
    assert.equal(runningTicket.status, 'running')
    assert.equal(runningTicket.attention.requires_action, false)
    assert.ok(running.body.board.seq > blocked.body.board.seq, '离开 blocked 应该唤醒宿主')
  } finally {
    await host.stop()
  }
})

test('成员自述非法不拖垮看板', { timeout: 20_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const joined = await call(base, 'POST', '/lan/v1/join', {
      body: joinBody(roomId, device('bad-agent'), {
        root: 'weird',
        skills: 'chat',
        tools: [1, 'read_file'],
        max_concurrency: -5,
      }),
    })
    assert.equal(joined.status, 200)

    const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
    assert.equal(board.status, 200)
    const member = board.body.board.members[0]
    assert.equal(member.root, 'outer')
    assert.deepEqual(member.skills, [])
    assert.deepEqual(member.tools, ['read_file'])
    assert.equal(member.max_concurrency, 1)
  } finally {
    await host.stop()
  }
})

test('任务板归档：重开阵先询问，继续才接回', { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(joinPath(tmpdir(), 'biyou-board-'))
  const boardFile = joinPath(dataDir, 'lan-board.json')
  const archiveDir = joinPath(dataDir, 'lan-board-archive')
  try {
    const first = await startHost({ name: '第一阵' }, { dataDir })
    const worker = await join(first.base, first.roomId, 'persist', agent({ skills: ['chat'], max_concurrency: 2 }))
    const kept = await createTask(first.base, first.hostToken, {
      title: '没做完的活',
      kind: 'workspace',
      execution: { host_member_id: worker.memberId, paths: ['/tmp/proj'] },
      assign_to: worker.memberId,
    })
    const finished = await createTask(first.base, first.hostToken, {
      title: '已取消的活',
      kind: 'inference',
    })
    await call(first.base, 'POST', `/lan/v1/tasks/${finished.body.ticket.ticket_id}/cancel`, {
      hostToken: first.hostToken,
      body: {},
    })

    await first.host.stop()
    assert.ok(existsSync(boardFile), '散阵后应留下任务板存档')
    const saved = JSON.parse(readFileSync(boardFile, 'utf8'))
    assert.equal(saved.version, 1)
    assert.equal(saved.room.name, '第一阵')
    assert.deepEqual(saved.tickets.map((item) => item.title), ['没做完的活'])

    // 重开阵：不自动继承，先给出「上次还有 N 个」的提示
    const second = await startHost({ name: '第二阵' }, { dataDir })
    try {
      const initial = second.host.snapshot()
      assert.deepEqual(
        { name: initial.boardRestore?.name, count: initial.boardRestore?.count },
        { name: '第一阵', count: 1 },
        '开阵应提示上次未完成任务',
      )
      const beforeAccept = await call(second.base, 'GET', '/lan/v1/board', { hostToken: second.hostToken })
      assert.equal(beforeAccept.body.board.tickets.length, 0, '未确认前不得混进新阵')

      const restored = second.host.restoreArchivedBoard({ accept: true })
      assert.equal(restored.status, 200)
      assert.equal(restored.body.restored, 1)
      assert.ok(existsSync(archiveDir), '旧快照应归档')

      const board = await call(second.base, 'GET', '/lan/v1/board', { hostToken: second.hostToken })
      assert.equal(board.body.board.tickets.length, 1)
      assert.equal(board.body.board.tickets[0].title, '没做完的活')
      assert.equal(board.body.board.tickets[0].ticket_id, kept.body.ticket.ticket_id)
      assert.equal(board.body.board.tickets[0].status, 'pending')
      assert.equal(second.host.snapshot().boardRestore, null, '决定后不再提示')
    } finally {
      await second.host.stop()
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('任务板归档：选择丢弃则不继承，归档文件仍保留', { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(joinPath(tmpdir(), 'biyou-board-'))
  try {
    const first = await startHost({ name: '甲阵' }, { dataDir })
    await createTask(first.base, first.hostToken, { title: '遗落的活', kind: 'inference' })
    await first.host.stop()

    const second = await startHost({ name: '乙阵' }, { dataDir })
    try {
      assert.equal(second.host.snapshot().boardRestore?.count, 1)
      const dropped = second.host.restoreArchivedBoard({ accept: false })
      assert.equal(dropped.status, 200)
      assert.equal(dropped.body.restored, 0)
      assert.ok(existsSync(dropped.body.archive), '丢弃只是不引用，归档要留着')

      const board = await call(second.base, 'GET', '/lan/v1/board', { hostToken: second.hostToken })
      assert.equal(board.body.board.tickets.length, 0)
      assert.equal(second.host.snapshot().boardRestore, null)
    } finally {
      await second.host.stop()
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('功德：验收通过才入账、驳回不入账、跨阵保留', { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(joinPath(tmpdir(), 'biyou-merit-'))
  try {
    const first = await startHost({ name: '功德阵' }, { dataDir })
    const worker = await join(first.base, first.roomId, 'merit', agent({ skills: ['chat'], max_concurrency: 2 }))
    const base = first.base

    const run = async (ticketId, assignmentId, token) => {
      await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/accept`, { token })
      await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, {
        token,
        body: { status: 'done', summary: '做完了' },
      })
      return ticketId
    }

    const good = await createTask(base, first.hostToken, {
      title: '该记功德的活',
      kind: 'inference',
      tier: 3,
      risk: 'qingxiu',
      assign_to: worker.memberId,
    })
    await run(good.body.ticket.ticket_id, good.body.ticket.assignment.assignment_id, worker.token)
    const accepted = await call(base, 'POST', `/lan/v1/tasks/${good.body.ticket.ticket_id}/verify`, {
      hostToken: first.hostToken,
      body: { decision: 'accept' },
    })
    assert.equal(accepted.body.ticket.status, 'completed')
    assert.equal(accepted.body.ticket.merit.points, 3)

    const bad = await createTask(base, first.hostToken, {
      title: '会被驳回的活',
      kind: 'inference',
      tier: 5,
      risk: 'rushi',
      assign_to: worker.memberId,
    })
    await run(bad.body.ticket.ticket_id, bad.body.ticket.assignment.assignment_id, worker.token)
    await call(base, 'POST', `/lan/v1/tasks/${bad.body.ticket.ticket_id}/verify`, {
      hostToken: first.hostToken,
      body: { decision: 'reject' },
    })

    const merit = await call(base, 'GET', '/lan/v1/merit', { hostToken: first.hostToken })
    assert.equal(merit.status, 200)
    assert.equal(merit.body.merit.total, 3, '只有验收通过的入账')
    assert.equal(merit.body.merit.records.length, 1)
    assert.equal(merit.body.merit.records[0].title, '该记功德的活')
    assert.equal(merit.body.merit.members[0].member_id, worker.memberId)
    assert.equal(merit.body.merit.members[0].points, 3)

    await first.host.stop()

    // 账本与任务板分开落盘：新阵里任务板是空的，但功德还在
    const second = await startHost({ name: '另一个阵' }, { dataDir })
    try {
      const carried = second.host.merit()
      assert.equal(carried.status, 200)
      assert.equal(carried.body.merit.total, 3)
      assert.equal(carried.body.merit.records[0].member_name.length > 0, true)
      const board = await call(second.base, 'GET', '/lan/v1/board', { hostToken: second.hostToken })
      assert.equal(board.body.board.tickets.length, 0, '任务板不继承已完成任务')
    } finally {
      await second.host.stop()
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('任务历史：终态归档带回禀，重启后仍在', { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(joinPath(tmpdir(), 'biyou-history-'))
  try {
    const first = await startHost({ name: '历史阵' }, { dataDir })
    const worker = await join(first.base, first.roomId, 'history', agent({ skills: ['chat'], max_concurrency: 2 }))
    const base = first.base

    const completed = await createTask(base, first.hostToken, {
      title: '完成并验收',
      kind: 'inference',
      tier: 4,
      risk: 'rushi',
      assign_to: worker.memberId,
    })
    const completedId = completed.body.ticket.ticket_id
    const completedAssignment = completed.body.ticket.assignment.assignment_id
    await call(base, 'POST', `/lan/v1/assignments/${completedAssignment}/accept`, { token: worker.token })
    await call(base, 'POST', `/lan/v1/assignments/${completedAssignment}/reports`, {
      token: worker.token,
      body: { status: 'progress', summary: '开始做' },
    })
    await call(base, 'POST', `/lan/v1/assignments/${completedAssignment}/reports`, {
      token: worker.token,
      body: { status: 'done', summary: '做完了' },
    })
    await call(base, 'POST', `/lan/v1/tasks/${completedId}/verify`, {
      hostToken: first.hostToken,
      body: { decision: 'accept' },
    })

    const rejected = await createTask(base, first.hostToken, {
      title: '完成但被驳回',
      kind: 'inference',
      assign_to: worker.memberId,
    })
    const rejectedId = rejected.body.ticket.ticket_id
    const rejectedAssignment = rejected.body.ticket.assignment.assignment_id
    await call(base, 'POST', `/lan/v1/assignments/${rejectedAssignment}/reports`, {
      token: worker.token,
      body: { status: 'done', summary: '结果不合要求' },
    })
    await call(base, 'POST', `/lan/v1/tasks/${rejectedId}/verify`, {
      hostToken: first.hostToken,
      body: { decision: 'reject', note: '不合要求' },
    })

    const canceled = await createTask(base, first.hostToken, { title: '被取消的活', kind: 'inference' })
    await call(base, 'POST', `/lan/v1/tasks/${canceled.body.ticket.ticket_id}/cancel`, {
      hostToken: first.hostToken,
      body: { reason: '不需要了' },
    })

    const history = await call(base, 'GET', '/lan/v1/history', { hostToken: first.hostToken })
    assert.equal(history.status, 200)
    const records = history.body.history.records
    assert.equal(records.length, 3)

    const done = records.find((item) => item.ticket_id === completedId)
    assert.equal(done.status, 'completed')
    assert.equal(done.reason, 'verified')
    assert.equal(done.merit_points, 5)
    assert.equal(done.assignee.member_id, worker.memberId)
    assert.deepEqual(done.reports.map((item) => item.status), ['progress', 'done'])

    const failed = records.find((item) => item.ticket_id === rejectedId)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.merit_points, null)
    assert.equal(failed.note, '不合要求')
    assert.equal(failed.reports.length, 1)

    const dropped = records.find((item) => item.ticket_id === canceled.body.ticket.ticket_id)
    assert.equal(dropped.status, 'canceled')
    assert.equal(dropped.reason, 'canceled')

    await first.host.stop()

    const second = await startHost({ name: '新阵' }, { dataDir })
    try {
      const carried = second.host.history()
      assert.equal(carried.status, 200)
      assert.equal(carried.body.history.records.length, 3, '历史跨阵保留')
      const carriedDone = carried.body.history.records.find((item) => item.ticket_id === completedId)
      assert.equal(carriedDone.reports.length, 2)
    } finally {
      await second.host.stop()
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('隔离工作区：创建时保留 isolated 声明', { timeout: 20_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'isolated', agent({ skills: ['chat'], max_concurrency: 2 }))
    const created = await createTask(base, hostToken, {
      title: '想开隔离副本',
      kind: 'workspace',
      execution: {
        host_member_id: worker.memberId,
        workspace_mode: 'isolated',
        paths: ['/tmp/proj'],
      },
      assign_to: worker.memberId,
    })
    assert.equal(created.status, 201)
    assert.equal(created.body.ticket.execution.workspace_mode, 'isolated')
  } finally {
    await host.stop()
  }
})

test('依赖 DAG：前置未完成不派差，完成后自动放行', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'dag', agent({ skills: ['chat'], max_concurrency: 3 }))
    const first = await createTask(base, hostToken, {
      title: '第一步',
      kind: 'inference',
      assign_to: worker.memberId,
    })
    const firstId = first.body.ticket.ticket_id

    const second = await createTask(base, hostToken, {
      title: '第二步',
      kind: 'inference',
      depends_on: [firstId],
      assign_to: worker.memberId,
    })
    assert.equal(second.status, 201)
    assert.equal(second.body.ticket.status, 'blocked')
    assert.equal(second.body.ticket.last_reason_code, 'waiting_dependency')
    assert.deepEqual(second.body.ticket.attention.categories, [], '等依赖不需要人处理')
    assert.equal(second.body.ticket.next_action.kind, 'none')

    // 前置未完成时不可认领
    const claim = await call(base, 'POST', `/lan/v1/tasks/${second.body.ticket.ticket_id}/claim`, {
      token: worker.token,
    })
    assert.equal(claim.status, 409)
    assert.equal(claim.body.error.code, 'ticket_not_claimable')

    // 完成前置 → 第二步自动解锁并回派给原定仙徒
    await call(base, 'POST', `/lan/v1/assignments/${first.body.ticket.assignment.assignment_id}/accept`, {
      token: worker.token,
    })
    await call(base, 'POST', `/lan/v1/assignments/${first.body.ticket.assignment.assignment_id}/reports`, {
      token: worker.token,
      body: { status: 'done', summary: '第一步完成' },
    })
    await call(base, 'POST', `/lan/v1/tasks/${firstId}/verify`, {
      hostToken,
      body: { decision: 'accept' },
    })

    const released = await call(base, 'GET', '/lan/v1/board', { hostToken })
    const secondTicket = released.body.board.tickets.find(
      (item) => item.ticket_id === second.body.ticket.ticket_id,
    )
    assert.equal(secondTicket.status, 'offered')
    assert.equal(secondTicket.assignment.member_id, worker.memberId)
  } finally {
    await host.stop()
  }
})

test('依赖 DAG：前置失败时依赖任务连带失败', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'dag-fail', agent({ skills: ['chat'], max_concurrency: 3 }))
    const first = await createTask(base, hostToken, { title: '会失败的前置', kind: 'inference' })
    const firstId = first.body.ticket.ticket_id
    const second = await createTask(base, hostToken, {
      title: '下游任务',
      kind: 'inference',
      depends_on: [firstId],
    })
    const secondId = second.body.ticket.ticket_id
    assert.equal(second.body.ticket.status, 'blocked')

    await call(base, 'POST', `/lan/v1/tasks/${firstId}/cancel`, {
      hostToken,
      body: { reason: '不做了' },
    })

    const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
    const downstream = board.body.board.tickets.find((item) => item.ticket_id === secondId)
    assert.equal(downstream.status, 'failed')
    assert.equal(downstream.result.decision, 'dependency_failed')

    const history = await call(base, 'GET', '/lan/v1/history', { hostToken })
    const record = history.body.history.records.find((item) => item.ticket_id === secondId)
    assert.equal(record.reason, 'dependency_failed')
  } finally {
    await host.stop()
  }
})

test('依赖 DAG：不存在的依赖直接拒绝', { timeout: 20_000 }, async () => {
  const { host, base, hostToken } = await startHost()
  try {
    const bad = await createTask(base, hostToken, {
      title: '依赖不存在',
      kind: 'inference',
      depends_on: ['tkt-missing'],
    })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.code, 'dependency_not_found')
  } finally {
    await host.stop()
  }
})

test('提问与回答：blocked → 阵眼回答 → running', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'ask', agent({ skills: ['chat'], max_concurrency: 2 }))
    const created = await createTask(base, hostToken, {
      title: '需要澄清的任务',
      kind: 'inference',
      assign_to: worker.memberId,
    })
    const ticketId = created.body.ticket.ticket_id
    const assignmentId = created.body.ticket.assignment.assignment_id

    await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/accept`, { token: worker.token })
    const asked = await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, {
      token: worker.token,
      body: { status: 'question', summary: '用方案 A 还是 B？', options: ['A', 'B'] },
    })
    assert.equal(asked.status, 200)
    assert.equal(asked.body.ticket.status, 'blocked')
    assert.deepEqual(asked.body.ticket.attention.categories, ['input'])
    assert.equal(asked.body.ticket.next_action.kind, 'answer')
    assert.equal(asked.body.ticket.question.answer, null)

    const waiting = await call(base, 'GET', `/lan/v1/assignments/${assignmentId}/question`, {
      token: worker.token,
    })
    assert.equal(waiting.body.question.answer, null)

    const answered = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/answer`, {
      hostToken,
      body: { answer: '用方案 B' },
    })
    assert.equal(answered.status, 200)
    assert.equal(answered.body.ticket.status, 'running')
    assert.equal(answered.body.ticket.question.answer, '用方案 B')
    assert.equal(answered.body.ticket.attention.requires_action, false)

    const seen = await call(base, 'GET', `/lan/v1/assignments/${assignmentId}/question`, {
      token: worker.token,
    })
    assert.equal(seen.body.question.answer, '用方案 B')

    const again = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/answer`, {
      hostToken,
      body: { answer: '再答一次' },
    })
    assert.equal(again.status, 409)
    assert.equal(again.body.error.code, 'ticket_not_awaiting_answer')
  } finally {
    await host.stop()
  }
})

test('截止时间：到点收口、下游连坐、创建时拒绝过去时间', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const past = await createTask(base, hostToken, {
      title: '过去的截止时间',
      kind: 'inference',
      deadline_at: new Date(Date.now() - 60_000).toISOString(),
    })
    assert.equal(past.status, 400)
    assert.equal(past.body.error.code, 'invalid_deadline')

    const invalid = await createTask(base, hostToken, {
      title: '非法时间',
      kind: 'inference',
      deadline_at: 'not-a-date',
    })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.error.code, 'invalid_deadline')

    const worker = await join(base, roomId, 'deadline', agent({ skills: ['chat'], max_concurrency: 3 }))
    const soon = new Date(Date.now() + 200).toISOString()
    const first = await createTask(base, hostToken, {
      title: '很快到期',
      kind: 'inference',
      deadline_at: soon,
      assign_to: worker.memberId,
    })
    const firstId = first.body.ticket.ticket_id
    const downstream = await createTask(base, hostToken, {
      title: '依赖它的任务',
      kind: 'inference',
      depends_on: [firstId],
    })
    const downstreamId = downstream.body.ticket.ticket_id

    const failed = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === firstId)
      return ticket?.status === 'failed' ? ticket : null
    }, 5_000)
    assert.ok(failed, '到点应自动失败')
    assert.equal(failed.result.decision, 'deadline_exceeded')

    const history = await call(base, 'GET', '/lan/v1/history', { hostToken })
    assert.equal(history.body.history.records.find((item) => item.ticket_id === firstId).reason, 'deadline_exceeded')

    const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
    const child = board.body.board.tickets.find((item) => item.ticket_id === downstreamId)
    assert.equal(child.status, 'failed')
    assert.equal(child.result.decision, 'dependency_failed')
  } finally {
    await host.stop()
  }
})

test('复核人身份：指定高阶仙徒复核，受派人不能自审', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'worker', agent({ skills: ['chat'], cultivation: 3 }))
    const reviewer = await join(base, roomId, 'reviewer', agent({ skills: ['chat'], cultivation: 7 }))

    const created = await createTask(base, hostToken, {
      title: '洪阶任务',
      kind: 'inference',
      tier: 7,
      risk: 'qingxiu',
      assign_to: worker.memberId,
      reviewer_member_id: reviewer.memberId,
    })
    const ticketId = created.body.ticket.ticket_id
    const assignmentId = created.body.ticket.assignment.assignment_id

    await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/accept`, { token: worker.token })
    await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, {
      token: worker.token,
      body: { status: 'done', summary: '交付' },
    })
    const initial = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/verify`, {
      hostToken,
      body: { decision: 'accept' },
    })
    assert.equal(initial.body.ticket.status, 'verifying')
    assert.equal(initial.body.ticket.reviewer_member_id, reviewer.memberId)
    assert.equal(initial.body.ticket.review_error, null)

    // 复核人在收件箱里看到待复核
    const inbox = await call(base, 'GET', '/lan/v1/tasks/inbox', { token: reviewer.token })
    assert.equal(inbox.body.reviews.length, 1)
    assert.equal(inbox.body.reviews[0].ticket_id, ticketId)

    // 受派人不能自审
    const selfReview = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/review`, {
      token: worker.token,
      body: { decision: 'accept' },
    })
    assert.equal(selfReview.status, 403)
    assert.equal(selfReview.body.error.code, 'reviewer_is_assignee')

    // 非指定复核人也不行
    const outsider = await join(base, roomId, 'outsider', agent({ skills: ['chat'], cultivation: 9 }))
    const wrong = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/review`, {
      token: outsider.token,
      body: { decision: 'accept' },
    })
    assert.equal(wrong.status, 403)
    assert.equal(wrong.body.error.code, 'not_reviewer')

    const reviewed = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/review`, {
      token: reviewer.token,
      body: { decision: 'accept' },
    })
    assert.equal(reviewed.status, 200)
    assert.equal(reviewed.body.ticket.status, 'completed')
    assert.equal(reviewed.body.ticket.merit.points, 7)

    const history = await call(base, 'GET', '/lan/v1/history', { hostToken })
    const record = history.body.history.records[0]
    assert.equal(record.reviewer.kind, 'member')
    assert.equal(record.reviewer.member_id, reviewer.memberId)
  } finally {
    await host.stop()
  }
})

test('复核人身份：没有合格复核人时由阵主复核并如实记录', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'lonely', agent({ skills: ['chat'], cultivation: 1 }))
    const created = await createTask(base, hostToken, {
      title: '没人够格复核',
      kind: 'inference',
      tier: 7,
      assign_to: worker.memberId,
    })
    const ticketId = created.body.ticket.ticket_id
    const assignmentId = created.body.ticket.assignment.assignment_id
    await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/accept`, { token: worker.token })
    await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, {
      token: worker.token,
      body: { status: 'done', summary: '交付' },
    })

    const initial = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/verify`, {
      hostToken,
      body: { decision: 'accept' },
    })
    assert.equal(initial.body.ticket.status, 'verifying')
    assert.equal(initial.body.ticket.reviewer_member_id, null)
    assert.equal(initial.body.ticket.review_error, 'no_reviewer')

    const done = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/verify`, {
      hostToken,
      body: { decision: 'accept' },
    })
    assert.equal(done.body.ticket.status, 'completed')

    const history = await call(base, 'GET', '/lan/v1/history', { hostToken })
    assert.equal(history.body.history.records[0].reviewer.kind, 'host')
  } finally {
    await host.stop()
  }
})

test('复核人身份：创建时指定的复核人道行不足直接拒绝', { timeout: 20_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const low = await join(base, roomId, 'low', agent({ skills: ['chat'], cultivation: 2 }))
    const rejected = await createTask(base, hostToken, {
      title: '复核人不够格',
      kind: 'inference',
      tier: 7,
      reviewer_member_id: low.memberId,
    })
    assert.equal(rejected.status, 400)
    assert.equal(rejected.body.error.code, 'reviewer_not_eligible')
  } finally {
    await host.stop()
  }
})

test('预算：按价格表评估 token 与成本，缺价则标 unknown', { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(joinPath(tmpdir(), 'biyou-budget-'))
  writeFileSync(
    joinPath(dataDir, 'lan-prices.json'),
    JSON.stringify({
      version: 1,
      currency: 'CNY',
      prices: [
        {
          provider: 'deepseek-official',
          model: 'deepseek-v4-flash',
          input: 0.000001,
          output: 0.00001,
        },
      ],
    }),
  )
  const { host, base, roomId, hostToken } = await startHost({}, { dataDir })
  try {
    const worker = await join(base, roomId, 'budget', agent({ skills: ['chat'], max_concurrency: 3 }))
    const deliver = async (ticket, usage) => {
      await call(base, 'POST', `/lan/v1/assignments/${ticket.assignment.assignment_id}/accept`, {
        token: worker.token,
      })
      await call(base, 'POST', `/lan/v1/assignments/${ticket.assignment.assignment_id}/reports`, {
        token: worker.token,
        body: { status: 'done', summary: '完成', usage },
      })
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      return board.body.board.tickets.find((item) => item.ticket_id === ticket.ticket_id)
    }

    const over = await deliver(
      (await createTask(base, hostToken, {
        title: '超预算',
        kind: 'inference',
        budget: { max_input_tokens: 1000, max_output_tokens: 100, max_cost: 0.01, currency: 'CNY' },
        assign_to: worker.memberId,
      })).body.ticket,
      {
        input_tokens: 900,
        output_tokens: 120,
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
      },
    )
    assert.equal(over.budget_status.status, 'exceeded')
    assert.ok(Math.abs(over.budget_status.cost - 0.0021) < 1e-9, `成本应为 0.0021，实际 ${over.budget_status.cost}`)
    assert.equal(over.budget_status.currency, 'CNY')
    assert.equal(over.usage.input_tokens, 900)

    const warning = await deliver(
      (await createTask(base, hostToken, {
        title: '接近预算',
        kind: 'inference',
        budget: { max_input_tokens: 1000, max_output_tokens: 100 },
        assign_to: worker.memberId,
      })).body.ticket,
      {
        input_tokens: 850,
        output_tokens: 85,
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
      },
    )
    assert.equal(warning.budget_status.status, 'warning')
    assert.ok(warning.budget_status.ratio >= 0.8)

    const unpriced = await deliver(
      (await createTask(base, hostToken, {
        title: '未计价模型',
        kind: 'inference',
        budget: { max_cost: 0.001 },
        assign_to: worker.memberId,
      })).body.ticket,
      {
        input_tokens: 100,
        output_tokens: 10,
        provider: 'unknown-provider',
        model: 'unknown-model',
      },
    )
    assert.equal(unpriced.budget_status.status, 'unknown')
    assert.equal(unpriced.budget_status.reason, 'cost_unknown')
  } finally {
    await host.stop()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('师门令：创建即签发不可变授权，到期自动收口', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'mandate', agent({ skills: ['chat'], max_concurrency: 3 }))
    const created = await createTask(base, hostToken, {
      title: '带师门令的任务',
      kind: 'workspace',
      tier: 4,
      risk: 'rushi',
      execution: { host_member_id: worker.memberId, paths: ['/tmp/proj'] },
      required_tools: ['write_file'],
      assign_to: worker.memberId,
    })
    const ticket = created.body.ticket
    assert.ok(ticket.mandate?.mandate_id?.startsWith('mdt-'), '应签发师门令')
    assert.equal(ticket.mandate.scope.tier_max, 4)
    assert.equal(ticket.mandate.scope.risk_max, 'rushi')
    assert.deepEqual(ticket.mandate.scope.tools, ['write_file'])
    assert.deepEqual(ticket.mandate.scope.data_boundary.paths, ['/tmp/proj'])
    assert.equal(ticket.mandate.scope.data_boundary.external_send, false)
    assert.ok(Date.parse(ticket.mandate.expires_at) > Date.now())

    const bad = await createTask(base, hostToken, {
      title: '非法师门令',
      kind: 'inference',
      mandate: { expires_at: new Date(Date.now() - 1_000).toISOString() },
    })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.code, 'invalid_mandate')

    const shortLived = await createTask(base, hostToken, {
      title: '短命师门令',
      kind: 'inference',
      mandate: { expires_at: new Date(Date.now() + 300).toISOString() },
      assign_to: worker.memberId,
    })
    const ticketId = shortLived.body.ticket.ticket_id
    const failed = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const item = board.body.board.tickets.find((entry) => entry.ticket_id === ticketId)
      return item?.status === 'failed' ? item : null
    }, 6_000)
    assert.ok(failed, '师门令到期应收口')
    assert.equal(failed.result.decision, 'mandate_expired')

    const history = await call(base, 'GET', '/lan/v1/history', { hostToken })
    const record = history.body.history.records.find((item) => item.ticket_id === ticketId)
    assert.equal(record.reason, 'mandate_expired')
    assert.ok(record.mandate_id?.startsWith('mdt-'), '历史应记录师门令 id')
  } finally {
    await host.stop()
  }
})

test('任务时间线：记录创建、派差、回禀与验收', { timeout: 30_000 }, async () => {
  const { host, base, roomId, hostToken } = await startHost()
  try {
    const worker = await join(base, roomId, 'timeline', agent({ skills: ['chat'], max_concurrency: 2 }))
    const created = await createTask(base, hostToken, {
      title: '时间线任务',
      kind: 'inference',
      assign_to: worker.memberId,
    })
    const ticketId = created.body.ticket.ticket_id
    const assignmentId = created.body.ticket.assignment.assignment_id
    await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/accept`, { token: worker.token })
    await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, {
      token: worker.token,
      body: { status: 'done', summary: '交付' },
    })
    const reported = await waitFor(async () => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
      return ticket?.status === 'reported' ? ticket : null
    })
    assert.ok(reported, '应回禀')

    await call(base, 'POST', `/lan/v1/tasks/${ticketId}/verify`, {
      hostToken,
      body: { decision: 'accept' },
    })
    const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
    const ticket = board.body.board.tickets.find((item) => item.ticket_id === ticketId)
    const types = ticket.events.map((event) => event.type)
    for (const expected of ['created', 'offered', 'accepted', 'report.done', 'completed']) {
      assert.ok(types.includes(expected), `时间线缺少 ${expected}：${types.join(',')}`)
    }
    assert.ok(ticket.events.every((event) => Number.isFinite(Date.parse(event.at))), '每条都要有时间')

    const history = await call(base, 'GET', '/lan/v1/history', { hostToken })
    const record = history.body.history.records.find((item) => item.ticket_id === ticketId)
    assert.ok(record.events.some((event) => event.type === 'completed'), '历史应带时间线')
  } finally {
    await host.stop()
  }
})

test('跨阵接回：按 device_id 重绑，别的设备不能领', { timeout: 30_000 }, async () => {
  const dirA = mkdtempSync(joinPath(tmpdir(), 'biyou-xa-'))
  const dirB = mkdtempSync(joinPath(tmpdir(), 'biyou-xb-'))
  const devA = { device_id: 'fixed-dev-1', name: '甲机', platform: 'desktop', app_version: '0.1.0' }
  const devB = { device_id: 'fixed-dev-2', name: '乙机', platform: 'desktop', app_version: '0.1.0' }
  const first = await startHost({ name: '甲阵' }, { dataDir: dirA })
  let second = null
  try {
    const joinedA = await call(first.base, 'POST', '/lan/v1/join', {
      body: joinBody(first.roomId, devA, agent()),
    })
    assert.equal(joinedA.status, 200)
    const memberA = joinedA.body.member_id
    const tokenA = joinedA.body.session_token

    const workspace = await createTask(first.base, first.hostToken, {
      title: '甲机的活',
      kind: 'workspace',
      execution: { host_member_id: memberA, paths: ['/tmp/proj'] },
      assign_to: memberA,
    })
    const inference = await createTask(first.base, first.hostToken, {
      title: '推理活',
      kind: 'inference',
    })
    assert.equal(workspace.status, 201)
    assert.equal(inference.status, 201)

    const exported = await call(first.base, 'GET', '/lan/v1/board/export', { hostToken: first.hostToken })
    assert.equal(exported.status, 200)
    assert.equal(exported.body.board.version, 1)
    await first.host.stop()

    second = await startHost({ name: '乙阵' }, { dataDir: dirB })
    const imported = await call(second.base, 'POST', '/lan/v1/board/import', {
      hostToken: second.hostToken,
      body: { board: exported.body.board },
    })
    assert.equal(imported.status, 200)
    assert.equal(imported.body.restored, 2)

    let board = await call(second.base, 'GET', '/lan/v1/board', { hostToken: second.hostToken })
    const importedWorkspace = board.body.board.tickets.find((item) => item.title === '甲机的活')
    assert.equal(importedWorkspace.execution.host_member_id, null, '设备不在阵中时先留空')
    assert.equal(importedWorkspace.status, 'pending')

    // 别的设备不能领
    const joinedB = await call(second.base, 'POST', '/lan/v1/join', {
      body: joinBody(second.roomId, devB, agent()),
    })
    const denied = await call(second.base, 'POST', `/lan/v1/tasks/${importedWorkspace.ticket_id}/claim`, {
      token: joinedB.body.session_token,
    })
    assert.equal(denied.status, 409)
    assert.equal(denied.body.error.code, 'ticket_needs_binding')

    // 原设备入阵 → 自动重绑，可以领
    const joinedSame = await call(second.base, 'POST', '/lan/v1/join', {
      body: joinBody(second.roomId, devA, agent()),
    })
    board = await call(second.base, 'GET', '/lan/v1/board', { hostToken: second.hostToken })
    const rebound = board.body.board.tickets.find((item) => item.title === '甲机的活')
    assert.equal(rebound.execution.host_member_id, joinedSame.body.member_id)

    const claimed = await call(second.base, 'POST', `/lan/v1/tasks/${rebound.ticket_id}/claim`, {
      token: joinedSame.body.session_token,
    })
    assert.equal(claimed.status, 200)
    assert.equal(claimed.body.ticket.assignment.member_id, joinedSame.body.member_id)
  } finally {
    if (second) await second.host.stop()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('导入冲突：默认跳过，overwrite 替换 pending，运行中不覆盖', { timeout: 30_000 }, async () => {
  const dirA = mkdtempSync(joinPath(tmpdir(), 'biyou-ca-'))
  const dirB = mkdtempSync(joinPath(tmpdir(), 'biyou-cb-'))
  const dev = { device_id: 'fixed-conflict-1', name: '甲机', platform: 'desktop', app_version: '0.1.0' }
  const first = await startHost({ name: '甲阵' }, { dataDir: dirA })
  let second = null
  try {
    const joinedA = await call(first.base, 'POST', '/lan/v1/join', {
      body: joinBody(first.roomId, dev, agent()),
    })
    await createTask(first.base, first.hostToken, {
      title: '甲机的活',
      kind: 'workspace',
      execution: { host_member_id: joinedA.body.member_id, paths: ['/tmp/proj'] },
      assign_to: joinedA.body.member_id,
    })
    await createTask(first.base, first.hostToken, { title: '推理活', kind: 'inference' })
    const exported = await call(first.base, 'GET', '/lan/v1/board/export', { hostToken: first.hostToken })
    await first.host.stop()

    second = await startHost({ name: '乙阵' }, { dataDir: dirB })
    const joinedB = await call(second.base, 'POST', '/lan/v1/join', {
      body: joinBody(second.roomId, dev, agent()),
    })
    const imported = await call(second.base, 'POST', '/lan/v1/board/import', {
      hostToken: second.hostToken,
      body: { board: exported.body.board },
    })
    assert.equal(imported.body.restored, 2)

    // 默认 skip：重复导入不覆盖，报告 skipped
    const again = await call(second.base, 'POST', '/lan/v1/board/import', {
      hostToken: second.hostToken,
      body: { board: exported.body.board },
    })
    assert.equal(again.body.restored, 0)
    assert.equal(again.body.skipped.length, 2)

    // overwrite：替换 pending，标题更新
    const changed = JSON.parse(JSON.stringify(exported.body.board))
    changed.tickets.find((item) => item.kind === 'inference').title = '推理活（改）'
    const overwritten = await call(second.base, 'POST', '/lan/v1/board/import', {
      hostToken: second.hostToken,
      body: { board: changed, strategy: 'overwrite' },
    })
    assert.equal(overwritten.body.restored, 2)
    let board = await call(second.base, 'GET', '/lan/v1/board', { hostToken: second.hostToken })
    assert.ok(board.body.board.tickets.some((item) => item.title === '推理活（改）'))

    // 运行中的任务不允许被覆盖
    const workspaceTicket = board.body.board.tickets.find((item) => item.kind === 'workspace')
    const claimed = await call(second.base, 'POST', `/lan/v1/tasks/${workspaceTicket.ticket_id}/claim`, {
      token: joinedB.body.session_token,
    })
    assert.equal(claimed.status, 200)
    changed.tickets.find((item) => item.kind === 'workspace').title = '被改动'
    const conflict = await call(second.base, 'POST', '/lan/v1/board/import', {
      hostToken: second.hostToken,
      body: { board: changed, strategy: 'overwrite' },
    })
    assert.equal(conflict.body.conflicts.length, 1)
    assert.equal(conflict.body.conflicts[0].reason, 'ticket_active')
    assert.equal(conflict.body.restored, 1, '另一个 pending 任务仍可覆盖')
    board = await call(second.base, 'GET', '/lan/v1/board', { hostToken: second.hostToken })
    assert.ok(board.body.board.tickets.some((item) => item.title === '甲机的活'), '在途任务保持原样')
  } finally {
    if (second) await second.host.stop()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('护道复核：洪阶与破阵要两次确认才结道果', { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(joinPath(tmpdir(), 'biyou-guard-'))
  let first = null
  try {
    first = await startHost({ name: '护道阵' }, { dataDir })
    const base = first.base
    const worker = await join(base, first.roomId, 'guard', agent({ skills: ['chat'], max_concurrency: 3 }))

    const deliver = async (ticketId, assignmentId) => {
      await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/accept`, { token: worker.token })
      await call(base, 'POST', `/lan/v1/assignments/${assignmentId}/reports`, {
        token: worker.token,
        body: { status: 'done', summary: '交付' },
      })
    }
    const verify = (ticketId, decision = 'accept') =>
      call(base, 'POST', `/lan/v1/tasks/${ticketId}/verify`, {
        hostToken: first.hostToken,
        body: { decision },
      })

    // 洪阶：第一次 accept 只到 verifying，不入功德、不归档
    const high = await createTask(base, first.hostToken, {
      title: '洪阶任务',
      kind: 'inference',
      tier: 7,
      risk: 'qingxiu',
      assign_to: worker.memberId,
    })
    await deliver(high.body.ticket.ticket_id, high.body.ticket.assignment.assignment_id)

    const initial = await verify(high.body.ticket.ticket_id)
    assert.equal(initial.body.ticket.status, 'verifying')
    assert.equal(initial.body.ticket.needs_guardian, true)
    assert.equal(initial.body.ticket.merit, null)
    assert.equal(initial.body.ticket.result.stage, 'initial')
    assert.deepEqual(initial.body.ticket.attention.categories, ['approval'])

    const beforeGuard = await call(base, 'GET', '/lan/v1/merit', { hostToken: first.hostToken })
    assert.equal(beforeGuard.body.merit.total, 0, '护道前不入功德')
    const historyBefore = await call(base, 'GET', '/lan/v1/history', { hostToken: first.hostToken })
    assert.equal(historyBefore.body.history.records.length, 0, '护道前不归档')

    const guarded = await verify(high.body.ticket.ticket_id)
    assert.equal(guarded.body.ticket.status, 'completed')
    assert.equal(guarded.body.ticket.merit.points, 7)

    const history = await call(base, 'GET', '/lan/v1/history', { hostToken: first.hostToken })
    assert.equal(history.body.history.records[0].reason, 'verified_guarded')
    assert.equal(history.body.history.records[0].merit_points, 7)

    // 破阵（低品阶）同样要护道
    const risky = await createTask(base, first.hostToken, {
      title: '破阵任务',
      kind: 'inference',
      tier: 3,
      risk: 'pozhen',
      assign_to: worker.memberId,
    })
    await deliver(risky.body.ticket.ticket_id, risky.body.ticket.assignment.assignment_id)
    const riskyFirst = await verify(risky.body.ticket.ticket_id)
    assert.equal(riskyFirst.body.ticket.status, 'verifying')

    // 复核阶段驳回
    const rejected = await verify(risky.body.ticket.ticket_id, 'reject')
    assert.equal(rejected.body.ticket.status, 'failed')
    const historyAfter = await call(base, 'GET', '/lan/v1/history', { hostToken: first.hostToken })
    assert.equal(historyAfter.body.history.records[0].reason, 'guardian_rejected')
    assert.equal(historyAfter.body.history.records[0].merit_points, null)

    // 普通任务仍一步到 completed
    const plain = await createTask(base, first.hostToken, {
      title: '普通任务',
      kind: 'inference',
      tier: 3,
      risk: 'qingxiu',
      assign_to: worker.memberId,
    })
    await deliver(plain.body.ticket.ticket_id, plain.body.ticket.assignment.assignment_id)
    const plainDone = await verify(plain.body.ticket.ticket_id)
    assert.equal(plainDone.body.ticket.status, 'completed')
    assert.equal(plainDone.body.ticket.result.stage, 'initial')
  } finally {
    await first?.host.stop()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('探测：任务板默认空，未开阵时宿主操作返回 409', { timeout: 10_000 }, async () => {
  const host = new FormationHost({ logger: () => {} })
  try {
    assert.equal(host.board().status, 409)
    assert.equal(host.board().body.error.code, 'room_not_found')
    assert.equal(host.createTask({ title: 'x' }).status, 409)
  } finally {
    await host.stop()
  }
})

async function waitFor(predicate, timeoutMs = 3000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(intervalMs)
  }
  return null
}

async function openEvents(base, token) {
  const controller = new AbortController()
  const response = await fetch(`${base}/lan/v1/events`, {
    headers: { authorization: `Bearer ${token}` },
    signal: controller.signal,
  })
  return { response, controller, reader: response.body.getReader() }
}

async function readEvents(reader, predicate, timeoutMs = 4000) {
  const decoder = new TextDecoder()
  let text = ''
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now())
    const result = await Promise.race([
      reader.read(),
      sleep(remaining).then(() => ({ timeout: true })),
    ])
    if (result.timeout) break
    if (result.done) return { text, done: true }
    text += decoder.decode(result.value, { stream: true })
    if (predicate(text)) return { text, done: false }
  }
  throw new Error(`等待 SSE 事件超时，已收到：\n${text}`)
}
