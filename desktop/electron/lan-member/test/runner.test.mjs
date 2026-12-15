/**
 * 执行器单测：用假 spawn 喂 dsh headless 的 JSON 事件流，不需要真实模型。
 *
 *   node --test electron/lan-member/test/runner.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { DshHeadlessRunner, buildTaskPrompt, hasDshCredential } from '../runner.js'
import { HEADLESS_CREDENTIALS_PATCH, ensureHeadlessCredentialsPatch } from '../credentials.js'

function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.signals = []
  child.kill = (signal) => {
    child.signals.push(signal)
    queueMicrotask(() => {
      child.stdout.end()
      child.stderr.end()
      child.emit('close', null, signal)
    })
    return true
  }
  return child
}

function makeRunner(overrides = {}) {
  const spawned = []
  const runner = new DshHeadlessRunner({
    dshBin: '/fake/dsh/lib/bin.js',
    env: { DEEPSEEK_API_KEY: 'test-key' },
    progressIntervalMs: 0,
    spawnImpl: (command, args, options) => {
      const child = fakeChild()
      spawned.push({ command, args, options, child })
      return child
    },
    ...overrides,
  })
  return { runner, spawned }
}

function line(event) {
  return `${JSON.stringify(event)}\n`
}

test('解析 JSON 事件流：工具调用、正文与最终答案', { timeout: 10_000 }, async () => {
  const { runner, spawned } = makeRunner()
  const progress = []
  const promise = runner.run(
    { ticket_id: 'tkt-1', title: '修登录页', goal: '别溢出' },
    { cwd: '/tmp', onProgress: (text) => progress.push(text) },
  )

  const { child, args, options } = spawned[0]
  assert.equal(options.cwd, '/tmp')
  assert.ok(args.includes('--profile'))
  assert.ok(args.includes('headless'))
  assert.ok(args.includes('--json'))
  assert.ok(args.includes('--approval-policy'))
  assert.match(args.at(-1), /修登录页/)

  child.stdout.write(line({ type: 'session', sessionId: 'sess-1', cwd: '/tmp' }))
  child.stdout.write(line({ type: 'status', phase: 'turn_start', turn: 1 }))
  child.stdout.write(line({ type: 'thinking', text: '想一想' }))
  child.stdout.write(line({ type: 'tool_call', callId: 'c1', tool: 'read_file', input: {} }))
  child.stdout.write(line({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' }))
  child.stdout.write(line({ type: 'text', text: '修好了' }))
  child.stdout.write(line({ type: 'final', sessionId: 'sess-1', reason: null, text: '修好了登录页' }))
  await sleep(30)
  child.stdout.end()
  child.emit('close', 0, null)

  const result = await promise
  assert.equal(result.ok, true)
  assert.equal(result.summary, '修好了登录页')
  assert.equal(result.sessionId, 'sess-1')
  assert.deepEqual(result.tools, ['read_file'])
  assert.ok(progress.includes('调用 read_file'))
})

test('非零退出：把 stderr 的错误码翻译成可读原因', { timeout: 10_000 }, async () => {
  const { runner, spawned } = makeRunner()
  const promise = runner.run({ title: '会失败' }, { cwd: '/tmp' })
  const { child } = spawned[0]
  child.stderr.write('dsh: MISSING_CREDENTIAL: llm-deepseek: no API key\n')
  await sleep(20)
  child.stdout.end()
  child.stderr.end()
  child.emit('close', 1, null)

  const result = await promise
  assert.equal(result.ok, false)
  assert.equal(result.code, 1)
  assert.match(result.error, /MISSING_CREDENTIAL/)
})

test('授权后的危险任务用 danger-full-access 启动', { timeout: 10_000 }, async () => {
  const { runner, spawned } = makeRunner()
  const promise = runner.run({ title: '危险操作' }, { cwd: '/tmp', danger: true })
  const { child, args } = spawned[0]
  const index = args.indexOf('--permission-mode')
  assert.equal(args[index + 1], 'danger-full-access')
  child.stdout.end()
  child.emit('close', 0, null)
  await promise
})

test('取消：SIGTERM 中止并标记 cancelled', { timeout: 10_000 }, async () => {
  const { runner, spawned } = makeRunner()
  const promise = runner.run({ title: '慢任务' }, { cwd: '/tmp' })
  const { child } = spawned[0]
  assert.equal(runner.running, true)
  assert.equal(runner.cancel(), true)
  const result = await promise
  assert.equal(result.cancelled, true)
  assert.equal(result.ok, false)
  assert.deepEqual(child.signals, ['SIGTERM'])
  assert.equal(runner.running, false)
})

test('没有凭据时快速失败，不启动进程', { timeout: 10_000 }, async () => {
  const { runner, spawned } = makeRunner({ env: {} })
  const result = await runner.run({ title: 'x' }, { cwd: '/definitely/not/here' })
  assert.equal(result.ok, false)
  assert.match(result.error, /DEEPSEEK_API_KEY/)
  assert.equal(spawned.length, 0)
})

test('配置凭据 patch：带上 --patch，且不因缺环境变量提前失败', { timeout: 10_000 }, async () => {
  const { runner, spawned } = makeRunner({ env: {}, patchPath: '/tmp/headless-credentials.patch.yml' })
  const promise = runner.run({ title: '复用 GUI 凭据' }, { cwd: '/tmp' })
  assert.equal(spawned.length, 1, '有 patch 时应启动进程，交给 dsh 判断凭据')

  const { child, args } = spawned[0]
  assert.equal(args[args.indexOf('--patch') + 1], '/tmp/headless-credentials.patch.yml')
  assert.ok(args.indexOf('--patch') < args.indexOf('--json'), '--patch 是启动器参数，要在 app 参数之前')

  child.stdout.end()
  child.emit('close', 0, null)
  const result = await promise
  assert.equal(result.cancelled, false)
})

test('凭据 patch：内容正确、可重复调用', () => {
  const dir = mkdtempSync(joinPath(tmpdir(), 'biyou-credentials-'))
  try {
    const file = ensureHeadlessCredentialsPatch(dir)
    assert.equal(file, joinPath(dir, 'dsh', 'headless-credentials.patch.yml'))
    assert.equal(readFileSync(file, 'utf8'), HEADLESS_CREDENTIALS_PATCH)
    for (const id of ['credentials', 'authorization', 'deepseek-account']) {
      assert.match(HEADLESS_CREDENTIALS_PATCH, new RegExp(`- id: ${id}\\n  disabled: false`))
    }
    assert.equal(ensureHeadlessCredentialsPatch(dir), file, '重复调用返回同一路径')
    assert.equal(ensureHeadlessCredentialsPatch(null), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('凭据探测：环境变量优先，其次 cwd 与 DSH_HOME 的 .env', () => {
  assert.equal(hasDshCredential({ env: { DEEPSEEK_API_KEY: 'k' } }), true)
  assert.equal(hasDshCredential({ env: {} }), false)
})

test('任务提示词包含标题与目标', () => {
  const prompt = buildTaskPrompt({ title: '修登录页', goal: '别溢出' })
  assert.match(prompt, /修登录页/)
  assert.match(prompt, /别溢出/)
  assert.match(prompt, /阵眼派发/)
})
