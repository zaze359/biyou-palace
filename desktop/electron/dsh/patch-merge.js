/**
 * `cordis.patch.yml` 的三方合并。
 *
 * 背景：provision 每次启动都把仓库模板同步到 userData 副本，保证「改了代码 UI 要变」。
 * 但 dsh 自己也会往这份 patch 里写配置——例如首次确认「预览版说明」后追加
 *
 *   - id: ui-settings-general
 *     name: "@deepseek-ai/dsh-client-ui-settings-general"
 *     config:
 *       welcomeNoticeVersion: 2026-09-28.1
 *
 * 整文件覆盖会把这行冲掉，表现为「每次启动都重新弹预览版说明」。
 *
 * 合并规则（按 `- id:` 为键的顶层条目）：
 *   1. 上次同步基线（state 文件）里没有、用户副本里有的条目 → 用户新增，保留；
 *   2. 模板里有的条目 → 以模板为准（改了仓库就生效，状态残留仍会被覆盖回去）；
 *   3. 其余情况按模板整体生成，注释与顺序沿用模板。
 *
 * 这样 dsh 追加的状态能活下来，而碧游宫自己维护的行仍然完全由模板决定。
 * 解析是行级的、不依赖 YAML 库：只认零缩进的 `- ` 开头条目。
 */

/** 从 patch 文本里按顶层条目切出来，保留每段原文（含其前的注释行） */
export function splitPatchEntries(text) {
  const lines = String(text ?? '').split('\n')
  const header = []
  const entries = []
  let current = null
  for (const line of lines) {
    if (/^-(\s|$)/.test(line)) {
      // 顶层条目：`- id: x` 或 `- name: ...` 多行写法（id 在下一行零缩进处）
      const sameLine = line.match(/^-\s+id:\s*["']?([^"'\s#]+)["']?/)
      current = { id: sameLine ? sameLine[1] : null, lines: [line] }
      entries.push(current)
      continue
    }
    // 只认零缩进（或与 `- ` 对齐的两个空格）的 id，避免把 insert 列表里的
    // `    - id: ui-biyou` 误当顶层条目
    const idMatch = current ? line.match(/^\s{0,2}id:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/) : null
    if (idMatch && current.id === null) current.id = idMatch[1]
    if (current) current.lines.push(line)
    else header.push(line)
  }
  return { header, entries }
}

function renderHeader(header) {
  const text = header.join('\n').replace(/\n*$/, '')
  return text ? `${text}\n` : ''
}

function renderEntry(entry) {
  return entry.lines.join('\n').replace(/\n*$/, '\n')
}

/** 取出条目集合里 id → 原文，未带 id 的条目按原文去重 */
function collect(entries) {
  const byId = new Map()
  const anonymous = new Set()
  for (const entry of entries) {
    if (entry.id) byId.set(entry.id, renderEntry(entry))
    else anonymous.add(renderEntry(entry))
  }
  return { byId, anonymous }
}

/**
 * @param {{ template: string, current?: string|null, baseline?: string|null }} input
 *   template - 仓库模板原文
 *   current  - 用户副本现状（不存在传空）
 *   baseline - 上次同步时写下的模板原文；缺失时退化为「按 id 判断」
 * @returns {{ content: string, added: string[] }}
 */
export function mergePatch({ template, current = null, baseline = null }) {
  const built = splitPatchEntries(template)
  const templateSet = collect(built.entries)
  const templateIds = new Set(templateSet.byId.keys())

  if (!current) {
    const content = renderHeader(built.header) + built.entries.map(renderEntry).join('')
    return { content: normalize(content), added: [] }
  }

  const base = collect(splitPatchEntries(baseline ?? '').entries)
  const user = collect(splitPatchEntries(current).entries)

  // 1 + 2：模板行一律以模板为准；用户副本里模板与基线都没有的条目视为 dsh 追加，保留
  const appended = []
  for (const [id, text] of user.byId) {
    if (templateIds.has(id)) continue
    if (base.byId.has(id)) continue // 基线有、模板已删除 → 尊重模板的删除
    appended.push({ id, text })
  }
  for (const text of user.anonymous) {
    if (templateSet.anonymous.has(text)) continue
    if (base.anonymous.has(text)) continue
    appended.push({ id: null, text })
  }

  const content = normalize(
    renderHeader(built.header) + built.entries.map(renderEntry).join('') + appended.map((item) => item.text).join(''),
  )
  return { content, added: appended.map((item) => item.id).filter(Boolean) }
}

function normalize(content) {
  return content.replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n')
}