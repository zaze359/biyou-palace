/**
 * 阵灵工具插件（Host only）：把 formation_* 工具挂到 agent 作用域。
 *
 * 只做办事，不做定夺：验收、危险授权、护道复核不在这里暴露。
 * 数据经 `<DSH_HOME>/../lan-bridge.json` 的 loopback 桥访问阵主。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createWardenTools, jsonOutput } from './warden-tools.js'

export const name = 'biyou-warden'
export const inject = ['tools']

const BRIDGE_TIMEOUT_MS = 5_000

function bridgeFilePath() {
  const dshHome = process.env.DSH_HOME
  return dshHome ? join(dirname(dshHome), 'lan-bridge.json') : null
}

function readBridge(logger) {
  const file = bridgeFilePath()
  if (!file) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') logger?.warn?.(`[biyou-warden] 读取桥接文件失败：${error.message}`)
    return null
  }
}

async function callBridge(bridge, path, init = {}) {
  if (!bridge?.url || !bridge?.token) {
    const error = new Error('联阵服务未就绪：请先打开碧游宫客户端')
    error.code = 'BRIDGE_OFFLINE'
    throw error
  }
  const response = await fetch(`${bridge.url}${path}`, {
    ...init,
    headers: { ...(init.headers ?? {}), authorization: `Bearer ${bridge.token}` },
    signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
  })
  const text = await response.text()
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    payload = null
  }
  return { status: response.status, payload }
}

export function apply(ctx) {
  const logger = ctx.logger ?? console
  const warden = createWardenTools({
    callBridge: (path, init) => callBridge(readBridge(logger), path, init),
  })
  const available = () => Boolean(readBridge(logger))

  const ticketSummarySchema = {
    type: 'object',
    properties: {
      ticket_id: { type: 'string' },
      title: { type: 'string' },
      status: { type: 'string' },
      kind: { type: 'string' },
      tier: { type: 'number' },
      risk: { type: 'string' },
      assignee: { type: 'string' },
      depends_on: { type: 'array', items: { type: 'string' } },
      deadline_at: { type: 'string' },
      requires_action: { type: 'boolean' },
      attention: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: true,
  }

  ctx.tools.register(
    {
      name: 'formation_status',
      description:
        '查看碧游宫联阵：成员、任务与待处理事项。用户问「阵里现在什么情况」「谁在忙」时使用。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: jsonOutput({
        type: 'object',
        properties: {
          room: { type: 'object', additionalProperties: true },
          members: { type: 'array', items: { type: 'object', additionalProperties: true } },
          tickets: { type: 'array', items: ticketSummarySchema },
          summary: { type: 'object', additionalProperties: true },
        },
        additionalProperties: true,
      }),
      async execute() {
        return await warden.status()
      },
    },
    { when: available },
  )

  ctx.tools.register(
    {
      name: 'formation_ticket',
      description: '查看单个师门任务的详情：状态、时间线、回禀、预算。只读。',
      parameters: {
        type: 'object',
        properties: { ticket_id: { type: 'string', description: '任务 ID' } },
        required: ['ticket_id'],
        additionalProperties: false,
      },
      output: jsonOutput({ ...ticketSummarySchema, additionalProperties: true }),
      async execute(args) {
        return await warden.ticket({ ticket_id: String(args?.ticket_id ?? '') })
      },
    },
    { when: available },
  )

  ctx.tools.register(
    {
      name: 'formation_dispatch',
      description:
        '派一个师门任务：建任务并指派给已入阵仙徒（或留作悬赏）。改文件任务必须给 target。' +
        '验收与危险授权不在此工具面内，请让用户到观星台处理。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '任务标题' },
          goal: { type: 'string', description: '目标与验收标准' },
          kind: { type: 'string', enum: ['inference', 'workspace'], description: '默认 inference' },
          tier: { type: 'number', description: '品阶 1-8' },
          risk: { type: 'string', enum: ['qingxiu', 'rushi', 'pozhen', 'chuandao'] },
          target: { type: 'string', description: '指派给哪个成员；留空为悬赏' },
          deadline_at: { type: 'string', description: 'RFC 3339 截止时间' },
          budget: { type: 'object', additionalProperties: true },
        },
        required: ['title'],
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: {
          ticket_id: { type: 'string' },
          status: { type: 'string' },
          assignee: { type: 'string' },
          assign_error: { type: 'string' },
        },
        additionalProperties: true,
      }),
      async execute(args) {
        return await warden.dispatch({
          title: String(args?.title ?? ''),
          goal: args?.goal,
          kind: args?.kind,
          tier: args?.tier,
          risk: args?.risk,
          target: args?.target,
          deadline_at: args?.deadline_at,
          budget: args?.budget,
        })
      },
    },
    { when: available },
  )

  ctx.tools.register(
    {
      name: 'formation_cancel',
      description: '取消一个尚未回禀的师门任务。',
      parameters: {
        type: 'object',
        properties: {
          ticket_id: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['ticket_id'],
        additionalProperties: false,
      },
      output: jsonOutput({
        type: 'object',
        properties: { ticket_id: { type: 'string' }, status: { type: 'string' } },
        additionalProperties: true,
      }),
      async execute(args) {
        return await warden.cancel({ ticket_id: String(args?.ticket_id ?? ''), reason: args?.reason })
      },
    },
    { when: available },
  )
}
