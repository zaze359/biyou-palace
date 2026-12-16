#!/usr/bin/env node
/**
 * 会话层 PoC：用本地 dsh（ACP）跑一个会话，验证「自研会话层 + dsh 引擎」。
 *
 *   node scripts/session-poc.mjs
 *
 * 不需要模型凭据也能验证 ACP 握手与 session/new；有 DEEPSEEK_API_KEY 时会真的对话。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionService } from '../electron/sessions/session-service.js'
import { ensureHeadlessCredentialsPatch } from '../electron/lan-member/credentials.js'
import { ensureWardenPatch } from '../electron/sessions/warden-patch.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const HAS_KEY = Boolean(String(process.env.DEEPSEEK_API_KEY ?? '').trim())
const desktopRoot = join(HERE, '..')
const dataDir = mkdtempSync(join(tmpdir(), 'biyou-session-poc-'))

function engineConfig() {
  const dshBin = join(desktopRoot, 'runtime/home/profiles/biyou/node_modules/@deepseek-ai/dsh/lib/bin.js')
  if (!existsSync(dshBin)) throw new Error(`找不到 dsh 入口：${dshBin}`)
  const pinned = join(desktopRoot, '.runtime/node/bin/node')
  return {
    command: existsSync(pinned) ? pinned : process.execPath,
    args: [
      dshBin,
      '--profile',
      'acp',
      '--patch',
      ensureHeadlessCredentialsPatch(dataDir),
      '--patch',
      ensureWardenPatch(dataDir, {
        entryPath: join(desktopRoot, 'packages', 'biyou-warden', 'lib', 'index.js'),
      }),
    ],
    env: { ...process.env, DSH_HOME: join(dataDir, 'dsh') },
  }
}

const service = new SessionService({
  dataDir,
  engine: engineConfig(),
  logger: (line) => {
    if (/error|warden|plugin/i.test(String(line))) console.error(line)
  },
})
let printed = ''

service.on('session.update', ({ update }) => {
  if (update?.type === 'agent_message_chunk' && update.content?.type === 'text') {
    printed += update.content.text
    process.stdout.write(update.content.text)
  }
})
service.on('session.approval', ({ session_id, approval }) => {
  // PoC 不需要工具；一律拒绝，避免卡住。
  service.decide(session_id, approval.approval_id, false)
})

try {
  const created = await service.createSession({ cwd: process.cwd(), title: '会话 PoC' })
  console.log(`[poc] 会话已建立：${created.session_id.slice(0, 8)}…（ACP 握手通过）`)

  const turn = service.send(created.session_id, '只回答两个字：好的。不要使用任何工具。')
  const timeout = new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 60_000))
  const result = await Promise.race([turn, timeout])
  if (result.timeout) {
    console.log('\n[poc] 60 秒内没有回包，已取消')
    service.cancel(created.session_id)
    process.exitCode = 1
  } else {
    console.log(`\n[poc] 回合结束：stop_reason=${result.stop_reason}`)
    if (result.usage) console.log(`[poc] 用量：${JSON.stringify(result.usage)}`)
    if (!HAS_KEY) console.log('[poc] 未设置 DEEPSEEK_API_KEY；上面的握手仍已验证会话层可用。')
  }
  const session = service.get(created.session_id)
  console.log(`[poc] 消息数：${session.messages.length}`)
} catch (error) {
  console.error(`[poc] 失败：${error.message}`)
  if (!HAS_KEY) console.error('[poc] 注：ACP 握手与 session/new 已通过；模型调用需要 DEEPSEEK_API_KEY。')
  process.exitCode = 1
} finally {
  await service.closeAll().catch(() => {})
  rmSync(dataDir, { recursive: true, force: true })
}
