/**
 * ACP 执行器：用 `dsh --profile acp` 跑一个师门任务，逐次审批交给阵眼。
 *
 * 与 DshHeadlessRunner 同样的返回形状，差别在：
 *   - 工具调用需要授权时，ACP 会发 `session/request_permission`；危险任务直接放行，
 *     普通任务转给 onApproval（阵眼在观星台上决定）。
 *   - 流式更新来自 `session/update`，不需要解析 stdout 的私有 JSON。
 */
import { SessionService } from '../sessions/session-service.js'
import { hasDshCredential } from './runner.js'

export class AcpRunner {
  constructor({
    nodePath = process.execPath,
    dshBin,
    dshHome = null,
    profile = 'acp',
    patchPath = null,
    logger = () => {},
    spawnImpl = undefined,
    timeoutMs = 15 * 60 * 1000,
    progressIntervalMs = 1_500,
    env = process.env,
  } = {}) {
    if (!dshBin) throw new Error('dshBin 不能为空')
    this.nodePath = nodePath
    this.dshBin = dshBin
    this.dshHome = dshHome
    this.profile = profile
    this.patchPath = patchPath
    this.logger = logger
    this.spawnImpl = spawnImpl
    this.timeoutMs = timeoutMs
    this.progressIntervalMs = progressIntervalMs
    this.env = env
    this.active = null
  }

  get running() {
    return Boolean(this.active)
  }

  cancel() {
    const active = this.active
    if (!active || active.cancelled) return false
    active.cancelled = true
    try {
      active.service.cancel(active.sessionId)
    } catch {
      /* 会话可能还没建好 */
    }
    active.killTimer = setTimeout(() => active.service.kill(active.sessionId), 5_000)
    active.killTimer.unref?.()
    return true
  }

  async run(ticket, { cwd, danger = false, mcpServers = [], onProgress = () => {}, onApproval = null, signal = null } = {}) {
    const workdir = cwd || process.cwd()
    if (!this.patchPath && !hasDshCredential({ cwd: workdir, dshHome: this.dshHome, env: this.env })) {
      return {
        ok: false,
        code: 1,
        summary: '',
        sessionId: null,
        tools: [],
        cancelled: false,
        error: '缺少 DEEPSEEK_API_KEY：ACP profile 不读 GUI 保存的凭据，请在环境变量或 .env 里提供',
      }
    }

    const args = [
      this.dshBin,
      '--profile',
      this.profile,
      ...(this.patchPath ? ['--patch', this.patchPath] : []),
    ]
    const service = new SessionService({ dataDir: null, logger: this.logger })
    service.engine = {
      command: this.nodePath,
      args,
      env: { ...this.env, ...(this.dshHome ? { DSH_HOME: this.dshHome } : {}) },
      cwd: workdir,
      ...(this.spawnImpl ? { spawnImpl: this.spawnImpl } : {}),
    }

    const state = {
      service,
      sessionId: null,
      engineSessionId: null,
      cancelled: false,
      timedOut: false,
      killTimer: null,
      texts: [],
      tools: [],
      usage: null,
      model: null,
      lastProgressAt: 0,
      error: null,
    }
    this.active = state

    const emitProgress = (text, force = false) => {
      const now = Date.now()
      if (!force && now - state.lastProgressAt < this.progressIntervalMs) return
      state.lastProgressAt = now
      try {
        onProgress(text, state)
      } catch (error) {
        this.logger(`[acp] 进度回调失败：${error.message}`)
      }
    }

    service.on('session.update', ({ update }) => {
      const kind = update?.sessionUpdate ?? update?.type
      if (kind === 'agent_message_chunk') {
        const text = update.content?.text
        if (typeof text === 'string' && text) {
          state.texts.push(text)
          if (state.texts.length > 200) state.texts.splice(0, state.texts.length - 200)
        }
        emitProgress('生成中')
      } else if (kind === 'agent_thought_chunk') {
        emitProgress('思考中')
      } else if (kind === 'tool_call') {
        const title = update.title || update.kind || '工具'
        state.tools.push(title)
        emitProgress(`调用 ${title}`)
      } else if (kind === 'tool_call_update') {
        if (update.status === 'failed') emitProgress('工具失败')
      }
    })

    service.on('session.approval', async ({ session_id, approval }) => {
      let allow = false
      if (danger) {
        allow = true
      } else if (onApproval) {
        try {
          allow = Boolean(await onApproval({ title: approval.tool, description: approval.reason }))
        } catch (error) {
          this.logger(`[acp] 审批转发失败，按拒绝处理：${error.message}`)
          allow = false
        }
      }
      service.decide(session_id, approval.approval_id, allow)
    })

    const timeout = this.timeoutMs > 0
      ? setTimeout(() => {
          state.timedOut = true
          this.cancel()
        }, this.timeoutMs)
      : null
    timeout?.unref?.()
    const onAbort = () => this.cancel()
    signal?.addEventListener?.('abort', onAbort, { once: true })

    try {
      const created = await service.createSession({ cwd: workdir, title: ticket.title, mcpServers })
      state.sessionId = created.session_id
      state.engineSessionId = created.engine_session_id
      state.model = created.model ?? null

      const result = await service.send(created.session_id, buildPrompt(ticket))
      state.usage = result.usage ?? null
      state.model = result.model ?? state.model

      const summary = state.texts.join('').trim()
      if (state.cancelled) {
        return {
          ok: false,
          code: 0,
          summary,
          sessionId: state.engineSessionId,
          tools: state.tools,
          usage: state.usage,
          model: state.model,
          cancelled: true,
          error: '已按阵眼要求中止',
        }
      }
      const ok = result.stop_reason === 'end_turn'
      return {
        ok,
        code: ok ? 0 : 1,
        summary,
        sessionId: state.engineSessionId,
        tools: state.tools,
        usage: state.usage,
        model: state.model,
        cancelled: false,
        error: ok ? null : state.timedOut ? '执行超时，已中止' : `ACP 停止原因：${result.stop_reason}`,
      }
    } catch (error) {
      const summary = state.texts.join('').trim()
      return {
        ok: false,
        code: 1,
        summary,
        sessionId: state.engineSessionId,
        tools: state.tools,
        usage: state.usage,
        model: state.model,
        cancelled: state.cancelled || state.timedOut,
        error: state.timedOut ? '执行超时，已中止' : error.message,
      }
    } finally {
      if (timeout) clearTimeout(timeout)
      if (state.killTimer) clearTimeout(state.killTimer)
      signal?.removeEventListener?.('abort', onAbort)
      await service.closeAll().catch(() => {})
      if (this.active === state) this.active = null
    }
  }
}

export { modelFromConfigOptions } from '../sessions/session-service.js'

/** 与 headless 执行器共享同一份任务提示词口径。 */
export function buildPrompt(ticket) {
  const lines = [`[师门任务] ${ticket.title}`]
  if (ticket.goal) lines.push('', ticket.goal)
  lines.push(
    '',
    '这是阵眼派发的任务。完成后用一段话总结：做了什么、发现了什么、还剩什么。',
    '如果缺少关键信息或有多个方案需要定夺，调用 ask_shifu 工具向阵眼提问，等回答后再继续；不要自己猜。',
  )
  return lines.join('\n')
}
