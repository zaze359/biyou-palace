/**
 * 阵灵补丁：人格与工具入口都要写进 acp profile 的补丁。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { wardenPatchBody } from '../warden-patch.js'

test('warden patch 包含阵灵人格与绝对工具入口', () => {
  const body = wardenPatchBody('/tmp/pkg/lib/index.js')
  assert.match(body, /- id: system-prompt/)
  assert.match(body, /personaPrefix: \|-/)
  assert.match(body, /阵灵/)
  assert.match(body, /formation_status/)
  assert.match(body, /name: '\/tmp\/pkg\/lib\/index\.js'/)
  assert.match(body, /- id: biyou-warden/)
})

test('入口路径里的单引号按 YAML 规则转义', () => {
  const body = wardenPatchBody("/tmp/it's/lib/index.js")
  assert.match(body, /\/tmp\/it''s\/lib\/index\.js/)
})
