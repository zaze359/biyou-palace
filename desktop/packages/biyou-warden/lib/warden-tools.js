/**
 * 阵灵工具：把联阵任务板包装成 agent 可调用的四个动作。
 *
 * 只做「办事」不做「定夺」：派差/取消/查看；验收、危险授权、护道复核
 * 不在这里暴露，必须由人到观星台处理。
 */

/** 建工具输出：agent 看到的是紧凑 JSON 文本。 */
export function jsonOutput(schema) {
  return {
    schema,
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

function fail(message, code) {
  const error = new Error(message)
  if (code) error.code = code
  return error
}

/**
 * @param {{ callBridge: (path: string, init?: object) => Promise<{status:number,payload:any}> }} deps
 */
export function createWardenTools({ callBridge }) {
  async function action(name, args = {}) {
    const { status, payload } = await callBridge('/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: name, args }),
    })
    if (!payload || payload.ok === false) {
      throw fail(payload?.error?.message ?? `联阵返回 HTTP ${status}`, payload?.error?.code ?? 'BRIDGE_ACTION_FAILED')
    }
    return payload
  }

  async function board() {
    const payload = await action('board', {})
    const board = payload.board
    if (!board) throw fail('联阵没有返回任务板', 'BRIDGE_EMPTY')
    return board
  }

  const ticketView = (ticket) => ({
    ticket_id: ticket.ticket_id,
    title: ticket.title,
    status: ticket.status,
    kind: ticket.kind,
    tier: ticket.tier,
    risk: ticket.risk,
    assignee: ticket.assignment?.member_name ?? null,
    depends_on: ticket.depends_on ?? [],
    deadline_at: ticket.deadline_at ?? null,
    requires_action: ticket.attention?.requires_action === true,
    attention: ticket.attention?.categories ?? [],
  })

  return {
    /** 阵况：成员 + 任务 + 待处理。 */
    async status() {
      const snapshot = await board()
      const tickets = (snapshot.tickets ?? []).map(ticketView)
      return {
        room: snapshot.room ?? null,
        members: (snapshot.members ?? []).map((member) => ({
          member_id: member.member_id,
          name: member.name,
          platform: member.platform,
          status: member.status,
          skills: member.skills ?? [],
          cultivation: member.cultivation ?? null,
        })),
        tickets,
        summary: {
          members: (snapshot.members ?? []).length,
          tickets: tickets.length,
          attention: tickets.filter((ticket) => ticket.requires_action).length,
        },
      }
    },

    /** 单任务详情：状态 + 时间线 + 回禀。 */
    async ticket({ ticket_id }) {
      const snapshot = await board()
      const ticket = (snapshot.tickets ?? []).find((item) => item.ticket_id === ticket_id)
      if (!ticket) throw fail(`任务不存在：${ticket_id}`, 'TICKET_NOT_FOUND')
      const reports = (await action('taskReports', { ticketId: ticket_id })).reports ?? []
      return {
        ...ticketView(ticket),
        goal: ticket.goal ?? '',
        workspace: ticket.execution?.paths ?? [],
        usage: ticket.usage ?? null,
        budget_status: ticket.budget_status ?? null,
        question: ticket.question ?? null,
        approvals: (ticket.approvals ?? []).map((item) => ({
          tool: item.tool,
          status: item.status,
        })),
        events: (ticket.events ?? []).map((event) => ({ at: event.at, type: event.type })),
        reports: reports.map((report) => ({
          seq: report.seq,
          status: report.status,
          summary: report.summary,
        })),
      }
    },

    /** 派差：建任务并指派（或留作悬赏）。 */
    async dispatch({ title, goal = '', kind = 'inference', tier, risk = 'qingxiu', target, deadline_at, budget }) {
      const body = { title, kind, risk }
      if (goal) body.goal = goal
      if (tier !== undefined) body.tier = tier
      if (deadline_at) body.deadline_at = deadline_at
      if (budget && typeof budget === 'object') body.budget = budget
      if (target) body.assign_to = target
      if (kind === 'workspace') {
        if (!target) throw fail('改文件任务必须指定 target（已入阵成员）', 'TARGET_REQUIRED')
        body.execution = { host_member_id: target, workspace_mode: 'current' }
      }
      const payload = await action('createTask', body)
      const ticket = payload.ticket ?? {}
      return {
        ticket_id: ticket.ticket_id,
        status: ticket.status,
        assignee: ticket.assignment?.member_name ?? null,
        ...(payload.assign_error ? { assign_error: payload.assign_error } : {}),
      }
    },

    /** 取消任务。 */
    async cancel({ ticket_id, reason = '' }) {
      const payload = await action('cancelTask', { ticketId: ticket_id, reason })
      return {
        ticket_id: payload.ticket?.ticket_id ?? ticket_id,
        status: payload.ticket?.status ?? 'canceled',
      }
    },
  }
}
