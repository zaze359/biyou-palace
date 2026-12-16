#!/usr/bin/env node
/**
 * 联阵端到端演练：起一个真实阵主 + 多个真实成员进程内实例，跑完整任务链路。
 *
 *   node scripts/lan-drill.mjs            # 全部场景
 *   node scripts/lan-drill.mjs --json out.json
 *
 * 不依赖模型凭据：成员用脚本化执行器，只验证协议、状态机与持久化。
 * 真实 ACP 执行由 test:member 覆盖。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync } from 'node:fs'
import { FormationHost } from '../electron/lan-host/index.js'
import { MemberHost } from '../electron/lan-member/index.js'
import { AcpRunner } from '../electron/lan-member/acp-runner.js'
import { ensureHeadlessCredentialsPatch } from '../electron/lan-member/credentials.js'

const results = []
const startedAt = Date.now()
const REAL = process.argv.includes('--real')

/** 真实模式用仓库里的 dsh 入口与锁定 Node；没有时回退当前进程。 */
function realRunnerOptions(dataDir) {
  const desktopRoot = join(import.meta.dirname, '..')
  const dshBin = join(
    desktopRoot,
    'runtime/home/profiles/biyou/node_modules/@deepseek-ai/dsh/lib/bin.js',
  )
  if (!existsSync(dshBin)) throw new Error(`找不到 dsh 入口：${dshBin}`)
  const pinnedNode = join(desktopRoot, '.runtime/node/bin/node')
  return {
    nodePath: existsSync(pinnedNode) ? pinnedNode : process.execPath,
    dshBin,
    dshHome: join(dataDir, 'dsh'),
    patchPath: ensureHeadlessCredentialsPatch(dataDir),
  }
}

function device(id, cultivation = 1) {
  return {
    device_id: `drill-${id}`,
    name: `演练-${id}`,
    platform: 'desktop',
    app_version: '0.1.0',
  }
}

function agent(cultivation = 1, maxConcurrency = 2) {
  return { root: 'inner', skills: ['chat'], tools: ['read_file', 'write_file'], max_concurrency: maxConcurrency, cultivation }
}

/** 脚本化执行器：done / approval / hang / record 四种行为。 */
class ScriptedRunner {
  constructor({ mode = 'done', usage = null, model = null, delayMs = 0 } = {}) {
    this.mode = mode
    this.usage = usage
    this.model = model
    this.delayMs = delayMs
    this.calls = []
    this.cancelled = false
    this.pending = null
  }

  async run(ticket, options = {}) {
    this.calls.push({ ticket, cwd: options.cwd, danger: options.danger === true })
    options.onProgress?.('开始执行')
    if (this.delayMs) await sleep(this.delayMs)
    if (this.mode === 'hang') {
      return await new Promise((resolve) => {
        this.pending = resolve
      })
    }
    if (this.mode === 'approval') {
      this.approved = await options.onApproval({ title: 'bash', description: '需要执行命令' })
    }
    return {
      ok: true,
      summary: `完成：${ticket.title}`,
      usage: this.usage,
      model: this.model,
      tools: ['bash'],
      cancelled: false,
      error: null,
    }
  }

  cancel() {
    this.cancelled = true
    this.pending?.({ ok: false, cancelled: true, summary: '', error: '已中止' })
    this.pending = null
  }
}

async function call(base, method, path, { body, hostToken, token } = {}) {
  const headers = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (hostToken) headers['x-biyou-host-token'] = hostToken
  if (token) headers.authorization = `Bearer ${token}`
  const response = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function waitFor(predicate, timeoutMs = 8_000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(intervalMs)
  }
  return null
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

async function scenario(name, run) {
  const started = Date.now()
  try {
    const detail = await run()
    results.push({ name, ok: true, detail: detail ?? '', ms: Date.now() - started })
  } catch (error) {
    results.push({ name, ok: false, detail: error.message, ms: Date.now() - started })
  }
}

async function skipScenario(name, reason) {
  results.push({ name, ok: true, skipped: true, detail: `跳过：${reason}`, ms: 0 })
}

async function main() {
  if (REAL && !String(process.env.DEEPSEEK_API_KEY ?? '').trim()) {
    console.error(
      '真实模式需要 DEEPSEEK_API_KEY：headless/ACP profile 不读 GUI 保存的凭据。\n' +
        '  有 key：DEEPSEEK_API_KEY=sk-... npm run drill:lan -- --real\n' +
        '  没 key：省略 --real，跑脚本化演练（不需要凭据）。',
    )
    process.exit(1)
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'biyou-drill-'))
  const repo = mkdtempSync(join(tmpdir(), 'biyou-drill-repo-'))
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(
    join(dataDir, 'lan-prices.json'),
    JSON.stringify({
      version: 1,
      currency: 'CNY',
      prices: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash', input: 0.000001, output: 0.00001 }],
    }),
  )

  const gitReady = hasGit()
  if (gitReady) {
    execFileSync('git', ['init', '-q', repo])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'drill@example.com'])
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Drill'])
    writeFileSync(join(repo, 'README.md'), '# drill\n')
    execFileSync('git', ['-C', repo, 'add', '.'])
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
  }

  const host = new FormationHost({ logger: () => {}, dataDir })
  let host2 = null
  let member2 = null
  let dataDir2 = null
  const snapshot = await host.open({
    name: '演练阵',
    mode: 'open',
    httpPort: 0,
    discovery: false,
    capacity: 12,
  })
  const base = `http://127.0.0.1:${snapshot.endpoints.http_port}`
  const roomId = snapshot.room.room_id
  const hostToken = host.snapshot({ includeHostToken: true }).hostToken

  const runners = {
    worker: new ScriptedRunner({
      model: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      usage: {
        totalTokens: 1020,
        inputTokens: 900,
        outputTokens: 120,
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
      },
    }),
    approver: new ScriptedRunner({ mode: 'approval' }),
    danger: new ScriptedRunner(),
    isolator: new ScriptedRunner(),
    hanger: new ScriptedRunner({ mode: 'hang' }),
    reviewer: new ScriptedRunner(),
    bounty: new ScriptedRunner(),
    manual: new ScriptedRunner(),
  }
  const members = {}
  const hosts = []
  async function addMember(name, cultivation, runner, extra = {}) {
    const { skills = ['chat'], ...hostOptions } = extra
    const memberHost = new MemberHost({
      dataDir,
      device: device(name, cultivation),
      agent: { ...agent(cultivation), skills },
      runner,
      logger: () => {},
      pollMs: 150,
      heartbeatMs: 1_000,
      ...hostOptions,
    })
    hosts.push(memberHost)
    const joined = await memberHost.join({ host: '127.0.0.1', port: snapshot.endpoints.http_port, roomId })
    members[name] = {
      ...joined,
      memberHost,
      client: memberHost.client,
      token: memberHost.client.credentials().token,
      device_id: memberHost.device?.device_id ?? null,
    }
    return members[name]
  }

  try {
    await addMember('worker', 3, runners.worker)
    await addMember('approver', 3, runners.approver)
    await addMember('danger', 3, runners.danger)
    await addMember('isolator', 3, runners.isolator)
    await addMember('hanger', 3, runners.hanger)
    await addMember('reviewer', 7, runners.reviewer)
    await addMember('bounty', 1, runners.bounty, { skills: ['bounty'] })
    await addMember('manual', 3, runners.manual, { autoPoll: false })
    if (REAL) {
      await addMember('real', 3, new AcpRunner({ ...realRunnerOptions(dataDir), logger: () => {} }))
    }

    const createTask = (body) => call(base, 'POST', '/lan/v1/tasks', { body, hostToken })
    const boardTicket = async (ticketId) => {
      const board = await call(base, 'GET', '/lan/v1/board', { hostToken })
      return board.body.board.tickets.find((item) => item.ticket_id === ticketId) ?? null
    }
    const waitStatus = (ticketId, status, timeout = 8_000) =>
      waitFor(async () => {
        const ticket = await boardTicket(ticketId)
        return ticket?.status === status ? ticket : null
      }, timeout)
    const verify = (ticketId, decision = 'accept', extra = {}) =>
      call(base, 'POST', `/lan/v1/tasks/${ticketId}/verify`, {
        hostToken,
        body: { decision, ...extra },
      })

    // 1. 定向派差 → 执行 → 验收 → 记功德
    await scenario('定向派差 → 执行 → 验收 → 功德', async () => {
      const created = await createTask({
        title: '演练：普通任务',
        kind: 'inference',
        tier: 2,
        assign_to: members.worker.member_id,
      })
      const ticketId = created.body.ticket.ticket_id
      const reported = await waitStatus(ticketId, 'reported')
      check(reported, '应回禀')
      check(reported.assignment.outcome === 'done', `应 done，实际 ${reported.assignment.outcome}`)
      const done = await verify(ticketId)
      check(done.body.ticket.status === 'completed', '应 completed')
      const merit = await call(base, 'GET', '/lan/v1/merit', { hostToken })
      check(merit.body.merit.total >= 2, '功德应入账')
      const history = await call(base, 'GET', '/lan/v1/history', { hostToken })
      check(history.body.history.records.some((item) => item.ticket_id === ticketId), '历史应有记录')
      return `功德 +${done.body.ticket.merit.points}`
    })

    // 2. 悬赏认领
    await scenario('悬赏认领', async () => {
      const created = await createTask({
        title: '演练：悬赏任务',
        kind: 'inference',
        tier: 1,
        required_skills: ['bounty'],
      })
      const ticketId = created.body.ticket.ticket_id
      const reported = await waitStatus(ticketId, 'reported')
      check(reported, '应被认领并执行')
      check(reported.assignment.member_id === members.bounty.member_id, '应由具备该神通的仙徒认领')
      await verify(ticketId)
      return `认领人 ${reported.assignment.member_name}`
    })

    // 3. 危险任务：先阻塞，授权后再执行
    await scenario('危险任务：授权闸', async () => {
      const created = await createTask({
        title: '演练：危险任务',
        kind: 'inference',
        tier: 3,
        risk: 'pozhen',
        assign_to: members.danger.member_id,
      })
      const ticketId = created.body.ticket.ticket_id
      const blocked = await waitStatus(ticketId, 'blocked')
      check(blocked, '应先阻塞')
      check(blocked.last_reason_code === 'needs_authorization', '原因应为 needs_authorization')
      check(runners.danger.calls.length === 0, '授权前不应执行')
      const authorized = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/authorize`, {
        hostToken,
        body: { allow: true },
      })
      check(authorized.body.ticket.execution.danger === true, '应标记 danger')
      const reported = await waitStatus(ticketId, 'reported')
      check(reported, '授权后应执行')
      check(runners.danger.calls[0]?.danger === true, '执行器应收到 danger')
      await verify(ticketId)
      return '授权后执行，danger=true'
    })

    // 4. 逐次工具审批
    await scenario('逐次审批', async () => {
      const created = await createTask({
        title: '演练：需要审批',
        kind: 'inference',
        assign_to: members.approver.member_id,
      })
      const ticketId = created.body.ticket.ticket_id
      const pending = await waitFor(async () => {
        const ticket = await boardTicket(ticketId)
        return ticket?.approvals?.length ? ticket : null
      })
      check(pending, '应出现待审批')
      const decided = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/approvals/${pending.approvals[0].approval_id}`, {
        hostToken,
        body: { allow: true },
      })
      check(decided.body.approval.status === 'allowed', '应允许')
      const reported = await waitStatus(ticketId, 'reported')
      check(reported, '审批后应继续执行')
      check(runners.approver.approved === true, '执行器应拿到允许')
      await verify(ticketId)
      return '允许一次 → 继续执行'
    })

    // 5. 护道复核：初验后由高阶仙徒复核
    await scenario('护道复核（成员复核）', async () => {
      const created = await createTask({
        title: '演练：洪阶任务',
        kind: 'inference',
        tier: 7,
        assign_to: members.worker.member_id,
      })
      const ticketId = created.body.ticket.ticket_id
      const reported = await waitStatus(ticketId, 'reported')
      check(reported, '应回禀')
      const initial = await verify(ticketId)
      check(initial.body.ticket.status === 'verifying', '初验应到 verifying')
      check(initial.body.ticket.reviewer_member_id === members.reviewer.member_id, '应指定高阶复核人')
      const reviewed = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/review`, {
        token: members.reviewer.token,
        body: { decision: 'accept' },
      })
      check(reviewed.status === 200, `复核应成功，实际 ${reviewed.status}`)
      check(reviewed.body.ticket.status === 'completed', '复核后应 completed')
      const history = await call(base, 'GET', '/lan/v1/history', { hostToken })
      const record = history.body.history.records.find((item) => item.ticket_id === ticketId)
      check(record?.reviewer?.kind === 'member', '历史应记录成员复核')
      return `复核人 ${members.reviewer.member_id.slice(0, 8)}…`
    })

    // 6. 依赖 DAG：前置完成自动放行
    await scenario('依赖 DAG', async () => {
      const first = await createTask({ title: '演练：前置', kind: 'inference', assign_to: members.worker.member_id })
      const firstId = first.body.ticket.ticket_id
      const second = await createTask({
        title: '演练：下游',
        kind: 'inference',
        depends_on: [firstId],
        assign_to: members.worker.member_id,
      })
      const secondId = second.body.ticket.ticket_id
      const blocked = await waitFor(async () => {
        const ticket = await boardTicket(secondId)
        return ticket?.last_reason_code === 'waiting_dependency' ? ticket : null
      })
      check(blocked, '下游应等依赖')
      await waitStatus(firstId, 'reported')
      await verify(firstId)
      const released = await waitStatus(secondId, 'reported')
      check(released, '前置完成后下游应自动执行')
      await verify(secondId)
      return '前置完成 → 下游放行'
    })

    // 7. 隔离工作区
    if (!gitReady) await skipScenario('隔离工作区（git worktree）', '没有 git')
    else await scenario('隔离工作区（git worktree）', async () => {
      const created = await createTask({
        title: '演练：隔离任务',
        kind: 'workspace',
        execution: { host_member_id: members.isolator.member_id, workspace_mode: 'isolated', paths: [repo] },
        assign_to: members.isolator.member_id,
      })
      const ticketId = created.body.ticket.ticket_id
      const reported = await waitStatus(ticketId, 'reported')
      check(reported, '应回禀')
      const callInfo = runners.isolator.calls.at(-1)
      check(callInfo.cwd !== repo, '不能在原仓库执行')
      check(callInfo.cwd.includes('lan-worktrees'), '应落在 worktree 目录')
      const status = execFileSync('git', ['-C', repo, 'status', '--porcelain']).toString().trim()
      check(status === '', '原仓库应保持干净')
      const reports = await call(base, 'GET', `/lan/v1/tasks/${ticketId}/reports`, { hostToken })
      const artifacts = reports.body.reports.at(-1).artifacts
      check(artifacts.some((item) => item.startsWith('branch:biyou/')), '回禀应带分支')
      await verify(ticketId)
      return artifacts[0]
    })

    // 8. 截止时间与预算
    await scenario('截止时间', async () => {
      const created = await createTask({
        title: '演练：到点任务',
        kind: 'inference',
        deadline_at: new Date(Date.now() + 300).toISOString(),
        assign_to: members.hanger.member_id,
      })
      const ticketId = created.body.ticket.ticket_id
      const failed = await waitStatus(ticketId, 'failed', 6_000)
      check(failed, '到点应失败')
      check(failed.result.decision === 'deadline_exceeded', '原因应为 deadline_exceeded')
      await waitFor(() => (runners.hanger.cancelled ? true : null), 3_000)
      check(runners.hanger.cancelled, '在途执行器应被中止')
      return '到点收口 + 执行器中止'
    })

    await scenario('预算评估', async () => {
      const created = await createTask({
        title: '演练：超预算',
        kind: 'inference',
        budget: { max_input_tokens: 1000, max_output_tokens: 100, max_cost: 0.01, currency: 'CNY' },
        assign_to: members.worker.member_id,
      })
      const ticketId = created.body.ticket.ticket_id
      const reported = await waitStatus(ticketId, 'reported')
      check(reported, '应回禀')
      check(
        reported.usage?.input_tokens === 900,
        `应记录 token 用量，实际 ${JSON.stringify(reported.usage ?? null)}（执行者 ${reported.assignment?.member_name}）`,
      )
      check(reported.budget_status?.status === 'exceeded', `应为 exceeded，实际 ${reported.budget_status?.status}`)
      check(Math.abs(reported.budget_status.cost - 0.0021) < 1e-9, '成本应为 0.0021')
      await verify(ticketId)
      return `in ${reported.usage.input_tokens} / out ${reported.usage.output_tokens} → 超限`
    })

    // 9. 提问 → 回答（手工成员，避免自动执行）
    await scenario('提问与回答', async () => {
      const created = await createTask({
        title: '演练：提问任务',
        kind: 'inference',
        assign_to: members.manual.member_id,
      })
      const ticketId = created.body.ticket.ticket_id
      const assignmentId = created.body.ticket.assignment.assignment_id
      const client = members.manual.client
      await client.accept(assignmentId)
      await client.report(assignmentId, { status: 'question', summary: '用方案 A 还是 B？', options: ['A', 'B'] })
      const blocked = await waitStatus(ticketId, 'blocked')
      check(blocked, '应阻塞等回答')
      const answered = await call(base, 'POST', `/lan/v1/tasks/${ticketId}/answer`, {
        hostToken,
        body: { answer: '用方案 B' },
      })
      check(answered.body.ticket.status === 'running', '回答后应回到 running')
      const seen = await client.getQuestion(assignmentId)
      check(seen.question?.answer === '用方案 B', '仙徒应拿到答案')
      await client.report(assignmentId, { status: 'done', summary: '按 B 完成' })
      await waitStatus(ticketId, 'reported')
      await verify(ticketId)
      return 'blocked → 回答 → running → done'
    })

    // 10. 跨阵接回：导出 → 乙阵导入 → 同设备入阵自动重绑
    await scenario('跨阵接回', async () => {
      const created = await createTask({
        title: '演练：跨阵接回',
        kind: 'workspace',
        execution: {
          host_member_id: members.isolator.member_id,
          workspace_mode: 'current',
          paths: [repo],
        },
        assign_to: members.isolator.member_id,
      })
      const ticketId = created.body.ticket.ticket_id
      const exported = host.exportBoard()
      check(exported?.version === 1, '应能导出任务板快照')

      dataDir2 = mkdtempSync(join(tmpdir(), 'biyou-drill-b-'))
      host2 = new FormationHost({ logger: () => {}, dataDir: dataDir2 })
      const snap2 = await host2.open({ name: '乙阵', mode: 'open', httpPort: 0, discovery: false, capacity: 4 })
      const base2 = `http://127.0.0.1:${snap2.endpoints.http_port}`
      const token2 = host2.snapshot({ includeHostToken: true }).hostToken

      const imported = host2.importBoard(exported, { strategy: 'skip' })
      check(imported.restored >= 1, '应接回任务')

      const before = await call(base2, 'GET', '/lan/v1/board', { hostToken: token2 })
      const waiting = before.body.board.tickets.find((item) => item.ticket_id === ticketId)
      check(waiting, '接回的任务应在乙阵')
      check(waiting.execution.host_member_id === null, '设备未入阵时应先留空')

      member2 = new MemberHost({
        dataDir: dataDir2,
        device: {
          device_id: members.isolator.device_id ?? 'drill-isolator',
          name: '乙阵-隔离机',
          platform: 'desktop',
          app_version: '0.1.0',
        },
        agent: agent(3),
        runner: new ScriptedRunner(),
        logger: () => {},
        autoPoll: false,
      })
      await member2.join({ host: '127.0.0.1', port: snap2.endpoints.http_port, roomId: snap2.room.room_id })
      const joined2 = member2.status().member_id

      const after = await call(base2, 'GET', '/lan/v1/board', { hostToken: token2 })
      const rebound = after.body.board.tickets.find((item) => item.ticket_id === ticketId)
      check(rebound.execution.host_member_id === joined2, '同设备入阵应自动重绑')

      const claimed = await member2.client.claim(ticketId)
      check(claimed.ticket.status === 'offered', '重绑后应可认领')
      return `接回 ${imported.restored} 个，设备重绑成功`
    })

    // 11. 真实 ACP 执行（--real）
    if (REAL) {
      await scenario('真实 ACP 执行', async () => {
        const created = await createTask({
          title: '演练：真实任务',
          kind: 'inference',
          goal: '只回答两个字：好的。不要使用任何工具。',
          budget: { max_wall_time_s: 180 },
          assign_to: members.real.member_id,
        })
        const ticketId = created.body.ticket.ticket_id
        const reported = await waitStatus(ticketId, 'reported', 180_000)
        check(reported, '真实执行应在 180 秒内回禀')
        check(reported.assignment.outcome === 'done', `真实执行失败：${reported.assignment.summary}`)
        check(typeof reported.assignment.summary === 'string' && reported.assignment.summary.length > 0, '应有回答')
        const done = await verify(ticketId)
        check(done.body.ticket.status === 'completed', '真实验收应 completed')
        const tokens = reported.usage
          ? `in ${reported.usage.input_tokens ?? '?'} / out ${reported.usage.output_tokens ?? '?'}`
          : '无用量'
        return `${reported.assignment.summary.slice(0, 40)}（${tokens}）`
      })
    }

    // 12. 归档与历史汇总
    await scenario('历史与归档', async () => {
      const history = await call(base, 'GET', '/lan/v1/history', { hostToken })
      check(history.body.history.records.length >= 6, `历史条数偏少：${history.body.history.records.length}`)
      const merit = await call(base, 'GET', '/lan/v1/merit', { hostToken })
      check(merit.body.merit.total > 0, '功德应为正')
      const reasons = new Set(history.body.history.records.map((item) => item.reason))
      for (const reason of ['verified', 'verified_guarded', 'deadline_exceeded']) {
        check(reasons.has(reason), `历史应包含 ${reason}`)
      }
      return `${history.body.history.records.length} 条历史 / 功德 ${merit.body.merit.total}`
    })
  } finally {
    if (member2) await member2.leave().catch(() => {})
    if (host2) await host2.stop().catch(() => {})
    if (dataDir2) rmSync(dataDir2, { recursive: true, force: true })
    for (const memberHost of hosts) await memberHost.leave().catch(() => {})
    await host.stop()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }

  const failed = results.filter((item) => !item.ok)
  const lines = []
  lines.push('# 联阵端到端演练')
  lines.push('')
  lines.push(`- 用时：${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
  lines.push(`- 模式：${REAL ? '脚本化 + 真实 ACP' : '脚本化（加 --real 跑真实模型）'}`)
  lines.push(`- 场景：${results.length}，通过 ${results.length - failed.length}，失败 ${failed.length}`)
  lines.push('')
  lines.push('| 场景 | 结果 | 细节 |')
  lines.push('| --- | --- | --- |')
  for (const item of results) {
    lines.push(
      `| ${item.name} | ${item.skipped ? '⏭️' : item.ok ? '✅' : '❌'} | ${String(item.detail).replace(/\|/g, '\\|')} |`,
    )
  }
  const report = lines.join('\n')
  console.log(report)

  const jsonIndex = process.argv.indexOf('--json')
  if (jsonIndex !== -1 && process.argv[jsonIndex + 1]) {
    writeFileSync(process.argv[jsonIndex + 1], JSON.stringify({ ok: failed.length === 0, results }, null, 2))
  }
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(`演练失败：${error.stack ?? error.message}`)
  process.exit(1)
})
