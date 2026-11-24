/**
 * profile 同步单测（node --test，无需 Electron / dsh 运行时）。
 *
 * provisionProfile 是「代码改了但 UI 没变」这类问题的高频根源（用户数据副本
 * 没同步模板），但一直没单测。这里覆盖：
 *   1. 模板文件首次同步到 userData 副本
 *   2. 副本被改动后，启动会按模板覆盖回去（防状态残留）
 *   3. 模板变更后同步过去，changed=true
 *   4. node_modules 断链重建
 *   5. 用户真实目录（非 symlink）不被误删
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { provisionProfile } from '../provision.js'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'provision-'))
  const runtimeRoot = join(root, 'runtime')
  const source = join(runtimeRoot, 'home', 'profiles', 'biyou')
  const sourceModules = join(source, 'node_modules')
  // 造一个假的 dsh 包，provision 会读它的 package.json 取版本
  const dshPkg = join(sourceModules, '@deepseek-ai', 'dsh')
  mkdirSync(join(dshPkg, 'lib'), { recursive: true })
  writeFileSync(join(dshPkg, 'package.json'), JSON.stringify({ version: '0.2.2-rc.5' }))
  writeFileSync(join(dshPkg, 'lib', 'bin.js'), '')
  writeFileSync(join(source, 'package.json'), '{"name":"profile"}')
  writeFileSync(join(source, 'cordis.yml'), 'entries:\n  - base\n')
  writeFileSync(join(source, 'cordis.patch.yml'), '- id: ui-brand-official\n  disabled: false\n')
  return { root, runtimeRoot, source, sourceModules }
}

function teardown(root) {
  rmSync(root, { recursive: true, force: true })
}

test('首次同步：模板文件与 node_modules 链接就位，changed=true', () => {
  const { root, runtimeRoot, sourceModules } = setup()
  try {
    const userData = join(root, 'userData')
    const r = provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    assert.equal(r.changed, true)
    assert.equal(r.dshVersion, '0.2.2-rc.5')
    assert.equal(readFileSync(join(r.profileDir, 'cordis.patch.yml'), 'utf8'),
      '- id: ui-brand-official\n  disabled: false\n')
    assert.equal(lstatSync(join(r.profileDir, 'node_modules')).isSymbolicLink(), true)
    assert.equal(readlinkSync(join(r.profileDir, 'node_modules')), sourceModules)
  } finally {
    teardown(root)
  }
})

test('重复同步：无变化则 changed=false（幂等）', () => {
  const { root, runtimeRoot } = setup()
  try {
    const userData = join(root, 'userData')
    assert.equal(provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot }).changed, true)
    const second = provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    assert.equal(second.changed, false)
  } finally {
    teardown(root)
  }
})

test('副本被改动后：按模板覆盖回去，防状态残留', () => {
  const { root, runtimeRoot } = setup()
  try {
    const userData = join(root, 'userData')
    provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    const patch = join(userData, 'dsh', 'profiles', 'biyou', 'cordis.patch.yml')
    // 模拟 dsh panel 把官方品牌关掉后的残留
    writeFileSync(patch, '- id: ui-brand-official\n  disabled: true\n')
    const r = provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    assert.equal(r.changed, true)
    assert.equal(readFileSync(patch, 'utf8'), '- id: ui-brand-official\n  disabled: false\n')
  } finally {
    teardown(root)
  }
})

test('模板变更：同步到副本', () => {
  const { root, runtimeRoot, source } = setup()
  try {
    const userData = join(root, 'userData')
    provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    writeFileSync(join(source, 'cordis.patch.yml'), '- id: ui-brand-official\n  disabled: false\n# new line\n')
    const r = provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    assert.equal(r.changed, true)
    assert.match(readFileSync(join(r.profileDir, 'cordis.patch.yml'), 'utf8'), /new line/)
  } finally {
    teardown(root)
  }
})

test('node_modules 断链：重建链接', () => {
  const { root, runtimeRoot, sourceModules } = setup()
  try {
    const userData = join(root, 'userData')
    provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    const profileDir = join(userData, 'dsh', 'profiles', 'biyou')
    rmSync(join(profileDir, 'node_modules'), { force: true })
    // 断链：指向一个不存在的目标
    symlinkSync(join(root, 'missing'), join(profileDir, 'node_modules'), 'dir')
    const r = provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    assert.equal(r.changed, true)
    assert.equal(readlinkSync(join(profileDir, 'node_modules')), sourceModules)
  } finally {
    teardown(root)
  }
})

test('真实 node_modules 目录被尊重：不被链接替换', () => {
  const { root, runtimeRoot } = setup()
  try {
    const userData = join(root, 'userData')
    const profileDir = join(userData, 'dsh', 'profiles', 'biyou')
    mkdirSync(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
    writeFileSync(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
      JSON.stringify({ version: '0.2.2-rc.5' }))
    writeFileSync(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '')
    const r = provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    assert.equal(lstatSync(join(profileDir, 'node_modules')).isSymbolicLink(), false)
    assert.equal(r.dshVersion, '0.2.2-rc.5')
  } finally {
    teardown(root)
  }
})

test('dsh 追加的 patch 条目：重启保留，不被模板覆盖冲掉', () => {
  // 回归：dsh 把「预览版说明已确认」写进 cordis.patch.yml（ui-settings-general），
  // 旧的整文件覆盖会让它每次启动都丢失 → 每次开机重弹预览版说明。
  const { root, runtimeRoot } = setup()
  try {
    const userData = join(root, 'userData')
    provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    const patch = join(userData, 'dsh', 'profiles', 'biyou', 'cordis.patch.yml')
    const added = '- id: ui-settings-general\n  name: "@deepseek-ai/dsh-client-ui-settings-general"\n  config:\n    welcomeNoticeVersion: 2026-09-28.1\n'
    writeFileSync(patch, readFileSync(patch, 'utf8') + added)

    const r = provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    const content = readFileSync(patch, 'utf8')
    assert.equal(r.changed, false, '已经合并过的内容不应再写盘')
    assert.match(content, /welcomeNoticeVersion: 2026-09-28\.1/)
    assert.deepEqual(r.merged, [{ name: 'cordis.patch.yml', added: ['ui-settings-general'] }])

    // 幂等：再启动一次结果不变
    provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    assert.equal(readFileSync(patch, 'utf8'), content)
  } finally {
    teardown(root)
  }
})

test('模板行仍以模板为准：用户副本里被改坏的模板条目会被覆盖回去', () => {
  const { root, runtimeRoot } = setup()
  try {
    const userData = join(root, 'userData')
    provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    const patch = join(userData, 'dsh', 'profiles', 'biyou', 'cordis.patch.yml')
    // 既改坏了模板行，又追加了上游条目
    writeFileSync(
      patch,
      '- id: ui-brand-official\n  disabled: true\n- id: ui-settings-general\n  config:\n    welcomeNoticeVersion: 2026-09-28.1\n',
    )
    provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    const content = readFileSync(patch, 'utf8')
    assert.match(content, /- id: ui-brand-official\n  disabled: false/)
    assert.doesNotMatch(content, /disabled: true/)
    assert.match(content, /welcomeNoticeVersion/)
  } finally {
    teardown(root)
  }
})

test('模板删掉的条目不再保留（尊重模板删除）', () => {
  const { root, runtimeRoot, source } = setup()
  try {
    const userData = join(root, 'userData')
    writeFileSync(join(source, 'cordis.patch.yml'), '- id: ui-brand-official\n  disabled: false\n- id: legacy-row\n  config: {}\n')
    provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    const patch = join(userData, 'dsh', 'profiles', 'biyou', 'cordis.patch.yml')
    assert.match(readFileSync(patch, 'utf8'), /legacy-row/)

    // 仓库里删掉这一行
    writeFileSync(join(source, 'cordis.patch.yml'), '- id: ui-brand-official\n  disabled: false\n')
    provisionProfile({ userDataDir: userData, profile: 'biyou', runtimeRoot })
    assert.doesNotMatch(readFileSync(patch, 'utf8'), /legacy-row/)
  } finally {
    teardown(root)
  }
})
