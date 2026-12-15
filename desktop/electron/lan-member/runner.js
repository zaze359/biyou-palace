/**
 * 仙徒执行器：用 `dsh headless --json` 跑一个师门任务。
 *
 * 事件流形状见 dsh-headless 的 json-stream：
 *   {type:"session"} / {type:"status",phase} / {type:"thinking",text}
 *   {type:"text",text} / {type:"tool_call",tool,input} / {type:"tool_result",...}
 *   {type:"final",text,reason}
 *
 * 权限取 workspace-write + approval never：工作区内可以改文件，需要审批的
 * 危险动作一律确定性拒绝，无人值守不会卡在审批上。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'

export class RunnerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RunnerError'
    this.code = code
  }
}

/** dsh 的 headless profile 只认环境变量与 .env，不读 GUI 保存的凭据。 */
export function hasDshCredential({ cwd, dshHome, env = process.env }) {
  if (typeof env.DEEPSEEK_API_KEY === 'string' && env.DEEPSEEK_API_KEY.trim()) return true
  const candidates = []
  if (cwd) candidates.push(join(cwd, '.env'))
  if (dshHome) candidates.push(join(dshHome, '.env'))
  return candidates.some((file) => existsSync(file))
}

export function buildTaskPrompt(ticket) {
  const lines = [`[师门任务] ${ticket.title}`]
  if (ticket.goal) lines.push('', ticket.goal)
  lines.push(
    '',
    '这是阵眼派发的任务。完成后用一段话总结：做了什么、发现了什么、还剩什么。',
  )
  return lines.join('\n')
}

export class DshHeadlessRunner {
  constructor({
    nodePath = process.execPath,
    dshBin,
    dshHome = null,
    profile = 'headless',
    patchPath = null,
    permissionMode = 'workspace-write',
    approvalPolicy = 'never',
    logger = () => {},
    spawnImpl = spawn,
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
    this.permissionMode = permissionMode
    this.approvalPolicy = approvalPolicy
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
      active.child.kill('SIGTERM')
    } catch {
      /* 已退出 */
    }
    active.killTimer = setTimeout(() => {
      try {
        active.child.kill('SIGKILL')
      } catch {
        /* 已退出 */
      }
    }, 5_000)
    active.killTimer.unref?.()
    return true
  }

  /**
   * 跑一个任务。`cwd` 决定 dsh 的工作区。
   * 返回 { ok, code, summary, sessionId, tools, cancelled, error }。
   */
  run(ticket, { cwd, danger = false, onProgress = () => {} } = {}) {
    const workdir = cwd || process.cwd()
    // 有 patch 就交给 dsh 自己判断：它可能用 GUI 保存的登录态。
    if (!this.patchPath && !hasDshCredential({ cwd: workdir, dshHome: this.dshHome, env: this.env })) {
      return Promise.resolve({
        ok: false,
        code: 1,
        summary: '',
        sessionId: null,
        tools: [],
        cancelled: false,
        error: '缺少 DEEPSEEK_API_KEY：headless profile 不读 GUI 保存的凭据，请在环境变量或 .env 里提供',
      })
    }

    const args = [
      this.dshBin,
      '--profile',
      this.profile,
      ...(this.patchPath ? ['--patch', this.patchPath] : []),
      '--json',
      '--permission-mode',
      danger ? 'danger-full-access' : this.permissionMode,
      '--approval-policy',
      this.approvalPolicy,
      buildTaskPrompt(ticket),
    ]

    const child = this.spawnImpl(this.nodePath, args, {
      cwd: workdir,
      env: { ...this.env, ...(this.dshHome ? { DSH_HOME: this.dshHome } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const state = {
      child,
      cancelled: false,
      killTimer: null,
      sessionId: null,
      tools: [],
      texts: [],
      finalText: null,
      reason: null,
      stderr: '',
      lastProgressAt: 0,
    }
    this.active = state

    const emitProgress = (text, force = false) => {
      const now = Date.now()
      if (!force && now - state.lastProgressAt < this.progressIntervalMs) return
      state.lastProgressAt = now
      try {
        onProgress(text, state)
      } catch (error) {
        this.logger(`[runner] 进度回调失败：${error.message}`)
      }
    }

    const timeout = this.timeoutMs > 0
      ? setTimeout(() => {
          state.timedOut = true
          this.cancel()
        }, this.timeoutMs)
      : null
    timeout?.unref?.()

    if (child.stdout) {
      const reader = createInterface({ input: child.stdout })
      reader.on('line', (line) => {
        if (!line.trim()) return
        let event
        try {
          event = JSON.parse(line)
        } catch {
          return
        }
        this.#applyEvent(event, state, emitProgress)
      })
    }
    if (child.stderr) child.stderr.on('data', (chunk) => {
      state.stderr = (state.stderr + chunk.toString('utf8')).slice(-4_000)
    })

    return new Promise((resolve) => {
      let settled = false
      const finish = (code, signal) => {
        if (settled) return
        settled = true
        if (timeout) clearTimeout(timeout)
        if (state.killTimer) clearTimeout(state.killTimer)
        if (this.active === state) this.active = null

        const summary = state.finalText ?? state.texts.join('\n').trim()
        const failed = !state.cancelled && (code !== 0 || signal !== null)
        let error = null
        if (state.timedOut) error = '执行超时，已中止'
        else if (state.cancelled) error = '已按阵眼要求中止'
        else if (failed) error = this.#stderrReason(state.stderr) || `dsh 退出码 ${code ?? signal}`

        resolve({
          ok: !failed && !state.timedOut && !state.cancelled,
          code: code ?? -1,
          summary,
          sessionId: state.sessionId,
          tools: state.tools,
          cancelled: state.cancelled,
          error,
        })
      }
      child.once('error', (error) => {
        state.stderr += `\n${error.message}`
        finish(-1, null)
      })
      child.once('close', (code, signal) => finish(code, signal))
    })
  }

  #applyEvent(event, state, emitProgress) {
    switch (event?.type) {
      case 'session':
        state.sessionId = event.sessionId ?? null
        return
      case 'status':
        if (event.phase === 'turn_start') emitProgress('开始执行', true)
        else if (event.phase === 'step_start' && event.step > 1) emitProgress(`第 ${event.step} 步`)
        else if (event.phase === 'turn_end' && event.reason) state.reason = event.reason
        return
      case 'text':
        if (typeof event.text === 'string') {
          state.texts.push(event.text)
          if (state.texts.length > 50) state.texts.splice(0, state.texts.length - 50)
        }
        return
      case 'tool_call': {
        const tool = typeof event.tool === 'string' ? event.tool : 'tool'
        state.tools.push(tool)
        emitProgress(`调用 ${tool}`)
        return
      }
      case 'tool_result':
        if (event.status === 'error') emitProgress('工具返回错误')
        return
      case 'final':
        if (typeof event.text === 'string') state.finalText = event.text
        if (event.reason) state.reason = event.reason
        return
      default:
        return
    }
  }

  #stderrReason(stderr) {
    const match = stderr.match(/dsh:\s*([A-Z_]+):\s*(.+)/)
    if (match) return `${match[1]}: ${match[2].trim()}`
    const line = stderr.trim().split('\n').filter(Boolean).pop()
    return line ? line.slice(0, 500) : null
  }
}
