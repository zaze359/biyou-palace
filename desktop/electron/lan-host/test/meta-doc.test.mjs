/**
 * 协议自述与接入文档的一致性：新增能力时不能只改一边。
 *
 *   node --test electron/lan-host/test/meta-doc.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const HTTP = join(HERE, '..', 'http.js')
const DOC = join(HERE, '..', '..', '..', '..', 'docs', 'lan-member-protocol.md')

function featureKeys() {
  const source = readFileSync(HTTP, 'utf8')
  const start = source.indexOf('const FEATURES')
  const end = source.indexOf('})', start)
  const block = source.slice(start, end)
  return [...block.matchAll(/(\w+):\s*true/g)].map((match) => match[1])
}

test('/meta 声明的每个能力都写进了仙徒接入文档', () => {
  const features = featureKeys()
  assert.ok(features.length >= 6, `应解析到能力列表，实际 ${features.join(',')}`)
  const doc = readFileSync(DOC, 'utf8')
  for (const feature of features) {
    assert.ok(doc.includes(feature), `文档缺少能力说明：${feature}`)
  }
  assert.ok(doc.includes('/lan/v1/meta'), '文档应告诉客户端先读 /meta')
})
