/**
 * 阵灵工具的参数映射与边界。
 *
 *   node --test packages/biyou-plugin/test/warden-tools.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createWardenTools } from '../lib/warden-tools.js'

function fakeBridge(handler) {
  const calls = []
  return {
    calls,
    callBridge: async (path, init = {}) => {
      const payload = JSON.parse(init.body ?? '{}')
      calls.push(payload)
      return handler(payload)
    },
  }
}

const board = {
  room: { name: '碧游宫', players: 1 },
  members: [
    { member_id: 'm1', name: '甲机', platform: 'desktop', status: 'active', skills: ['chat'], cultivation: 3 },
  ],
  tickets: [
    {
      ticket_id: 't1',
      title: '改登录页',
      status: 'running',
      kind: 'workspace',
      tier: 3,
      risk: 'rushi',
      assignment: { member_name: '甲机' },
      attention: { requires_action: true, categories: ['approval'] },
      execution: { paths: ['/tmp/proj'] },
      depends_on: [],
    },
    { ticket_id: 't2', title: '查资料', status: 'pending', kind: 'inference', tier: 1, risk: 'qingxiu' },
  ],
}

test('formation_status：汇总成员与待处理', async () => {
  const bridge = fakeBridge(() => ({ status: 200, payload: { ok: true, board } }))
  const tools = createWardenTools(bridge)
  const status = await tools.status()
  assert.equal(status.summary.members, 1)
  assert.equal(status.summary.tickets, 2)
  assert.equal(status.summary.attention, 1)
  assert.equal(status.tickets[0].assignee, '甲机')
  assert.equal(status.tickets[0].requires_action, true)
  assert.equal(bridge.calls[0].action, 'board')
})

test('formation_ticket：详情带回禀', async () => {
  const bridge = fakeBridge((payload) =>
    payload.action === 'taskReports'
      ? { status: 200, payload: { ok: true, reports: [{ seq: 1, status: 'done', summary: '改好了' }] } }
      : { status: 200, payload: { ok: true, board } },
  )
  const tools = createWardenTools(bridge)
  const detail = await tools.ticket({ ticket_id: 't1' })
  assert.equal(detail.title, '改登录页')
  assert.deepEqual(detail.workspace, ['/tmp/proj'])
  assert.equal(detail.reports[0].summary, '改好了')
  assert.equal(bridge.calls[0].action, 'board')
  assert.equal(bridge.calls[1].args.ticketId, 't1')
})

test('formation_dispatch：workspace 任务必须带 target，并映射 execution/assign', async () => {
  const bridge = fakeBridge(() => ({ status: 201, payload: { ok: true, ticket: { ticket_id: 't9', status: 'offered', assignment: { member_name: '甲机' } } } }))
  const tools = createWardenTools(bridge)

  await assert.rejects(() => tools.dispatch({ title: '改文件', kind: 'workspace' }), /target/)

  const result = await tools.dispatch({
    title: '改文件',
    goal: '改完登录页',
    kind: 'workspace',
    target: 'm1',
    tier: 3,
    risk: 'rushi',
  })
  assert.equal(result.ticket_id, 't9')
  assert.equal(result.assignee, '甲机')
  const sent = bridge.calls.at(-1)
  assert.equal(sent.action, 'createTask')
  assert.equal(sent.args.assign_to, 'm1')
  assert.deepEqual(sent.args.execution, { host_member_id: 'm1', workspace_mode: 'current' })
})

test('formation_cancel：取消并回传状态', async () => {
  const bridge = fakeBridge(() => ({ status: 200, payload: { ok: true, ticket: { ticket_id: 't1', status: 'canceled' } } }))
  const tools = createWardenTools(bridge)
  const result = await tools.cancel({ ticket_id: 't1', reason: '不做了' })
  assert.equal(result.status, 'canceled')
  assert.deepEqual(bridge.calls[0].args, { ticketId: 't1', reason: '不做了' })
})

test('联阵错误原样抛出，不吞', async () => {
  const bridge = fakeBridge(() => ({
    status: 409,
    payload: { ok: false, error: { code: 'member_busy', message: '仙徒正忙' } },
  }))
  const tools = createWardenTools(bridge)
  await assert.rejects(
    () => tools.dispatch({ title: 'x', target: 'm1' }),
    (error) => error.code === 'member_busy' && /正忙/.test(error.message),
  )
})
