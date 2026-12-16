/**
 * 壳联阵页的静态一致性：shell.js 里 getElementById 引用的 id 必须在 index.html 里存在。
 *
 * 这类拼错只会在真机上抛 null 引用，headless 下用一条静态检查兜住。
 *
 *   node --test electron/lan-host/test/shell-dom.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const shellDir = join(here, '..', '..', '..', 'ui', 'shell')

function read(name) {
  return readFileSync(join(shellDir, name), 'utf8')
}

function idsInHtml(html) {
  const ids = new Set()
  for (const match of html.matchAll(/\sid="([^"]+)"/g)) ids.add(match[1])
  return ids
}

function idsInScript(script) {
  const ids = new Set()
  for (const match of script.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)) ids.add(match[1])
  return ids
}

test('shell.js 引用的元素 id 都在 index.html 里', () => {
  const html = read('index.html')
  const script = read('shell.js')
  const available = idsInHtml(html)
  const referenced = idsInScript(script)

  assert.ok(referenced.size > 20, `应解析到一批 id，实际 ${referenced.size}`)
  const missing = [...referenced].filter((id) => !available.has(id))
  assert.deepEqual(missing, [], `shell.js 引用了不存在的 id：${missing.join(', ')}`)
})

test('壳不再承载任务面板：任务归 dsh 插件', () => {
  const html = read('index.html')
  const script = read('shell.js')
  for (const id of ['lan-task-form', 'lan-task-list', 'lan-tasks-count', 'lan-restore']) {
    assert.equal(html.includes(`id="${id}"`), false, `壳里不应再有 #${id}`)
  }
  assert.equal(/lanTaskForm|lanTaskList|renderTasks/.test(script), false, '壳脚本不应再处理任务板')
})

test('观星台在 dsh 插件里注册：sidebar.panellist + main keyed', () => {
  const client = readFileSync(join(shellDir, '..', '..', 'packages', 'biyou-plugin', 'lib', 'client.js'), 'utf8')
  assert.match(client, /"data-biyou": "observe"/)
  assert.match(client, /name: "main", key: PANEL_ID/)
  assert.match(client, /name: "sidebar\.panellist", id: PANEL_ID/)
  assert.match(client, /\/api\/biyou-lan\/state/)
  assert.match(client, /\/api\/biyou-lan\/action/)
})

test('壳内有观星台（任务/功德/历史）', () => {
  const html = read('index.html')
  for (const id of ['state-tasks', 'task-list', 'task-form', 'tasks-tabs', 'tasks-merit', 'tasks-history']) {
    assert.ok(html.includes(`id="${id}"`), `缺少节点 #${id}`)
  }
  assert.ok(html.includes('data-entry="tasks"'), '导航缺少观星台入口')
  const script = read('shell.js')
  assert.match(script, /api\.lanTasks\.action\(/)
  assert.match(script, /verifyTask/)
  assert.match(script, /decideApproval/)
})

test('壳内有自研会话页（SessionService 前端）', () => {
  const html = read('index.html')
  for (const id of ['state-chat', 'chat-list', 'chat-log', 'chat-form', 'chat-approval', 'chat-new']) {
    assert.ok(html.includes(`id="${id}"`), `缺少节点 #${id}`)
  }
  assert.ok(html.includes('data-entry="chat"'), '导航缺少会话入口')
  assert.ok(html.includes('控制台'), 'dsh Web 应作为控制台保留')
  const script = read('shell.js')
  assert.match(script, /api\.session\.create\(/)
  assert.match(script, /api\.session\.send\(/)
  assert.match(script, /api\.session\.decide\(/)
})

test('联阵页有任务板导出/导入入口', () => {
  const html = read('index.html')
  assert.ok(html.includes('id="lan-export"'), '缺少导出按钮')
  assert.ok(html.includes('id="lan-import"'), '缺少导入按钮')
  const script = read('shell.js')
  assert.match(script, /api\.board\.exportFile\(\)/)
  assert.match(script, /api\.board\.importFile\(\)/)
})

test('入阵页有成员端复核界面', () => {
  const html = read('index.html')
  for (const id of ['member-reviews', 'member-reviews-count', 'member-review-list']) {
    assert.ok(html.includes(`id="${id}"`), `缺少节点 #${id}`)
  }
  const script = read('shell.js')
  assert.match(script, /renderMemberReviews/)
  assert.match(script, /api\.member\.review\(/)
})

test('插件 Host 暴露同源桥接路由', () => {
  const index = readFileSync(join(shellDir, '..', '..', 'packages', 'biyou-plugin', 'lib', 'index.js'), 'utf8')
  assert.match(index, /\/api\/biyou-lan\/state/)
  assert.match(index, /\/api\/biyou-lan\/action/)
  assert.match(index, /lan-bridge\.json/)
  assert.match(index, /requestRejection/)
})
