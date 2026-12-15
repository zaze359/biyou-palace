/**
 * 设置页图形验收探针：在真实 dsh UI 里打开设置 → 内置插件 → 本地模型，
 * 断言页面组件真的上屏、无报错、三张卡片齐全，并截图留证。
 *
 * 为什么需要它：`npm run smoke` 的 `localModelsOk` 只证明插件的 browser half
 * 进了 boot roster（包被加载），不证明 occupant 渲染成功。设置页此前只有
 * 「人工看一次」这一种验收方式，本次改成可复跑的脚本。
 *
 * 进入路径（2026-11-25 实测 rc.5，每次冒烟都用新 DSH_HOME，所以每步都要走）：
 *   1. 新 DSH_HOME 首启先弹「预览版说明」，点「继续」后写入设置
 *      `ui-settings-general.welcomeNoticeVersion`，之后不再出现；
 *   2. 设置入口在侧栏底部「账号菜单」里（「设置 ⌥⌘,」）；`sidebar.settings` 的
 *      独立按钮与 `settings.open` 快捷键在本 web 壳都不存在——别再去猜 aria-label；
 *   3. 左侧导航「内置插件」→ tab「本地模型」（slot `settings.plugins.tab`，
 *      tab id 形如 `:r1v:-tab-biyou.local-models`）。
 *
 * 判定口径（全部满足才 ok）：
 *   - 弹层打开，导航能点到「内置插件」；
 *   - 「插件列表」与「本地模型」两个 tab 都在，切到「本地模型」后页面出现；
 *   - 页面节点 `[data-biyou="local-models"]` 存在、`data-state="ready"`、`data-models > 0`；
 *   - 运行时 / 模型 / 服务三张卡片齐全（`[data-biyou-section]`）；
 *   - 页面无失败文案（ERROR_MARKERS），截图非空。
 */

const NAV_LABEL = '内置插件'
const TAB_ID_PREFIX = '-tab-biyou.local-models'
const PAGE_SELECTOR = '[data-biyou="local-models"]'
/** 插件渲染失败时的典型文案；正文里的「本地模型」是正常标题，不计入 */
const ERROR_MARKERS = ['插件渲染失败', '渲染失败', 'Something went wrong', 'did not activate', 'failed to load']
/** 首次启动的「预览版说明」确认按钮 */
const ACCOUNT_MENU_LABEL = '账号菜单'
const WELCOME_BUTTON = '继续'

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function evaluate(view, body) {
  return view.webContents
    .executeJavaScript(`(() => { try { ${body} } catch (error) { return { error: String(error && error.message ? error.message : error) } } })()`)
    .catch((error) => ({ error: error.message }))
}

async function clickable(view, label) {
  return evaluate(
    view,
    `const node = Array.from(document.querySelectorAll('button'))
       .find((item) => (item.getAttribute('aria-label') || '').trim() === ${JSON.stringify(label)}
         || (item.textContent || '').trim() === ${JSON.stringify(label)})
     if (!node) return { found: false }
     node.click()
     return { found: true }`,
  )
}

/**
 * 账号菜单 → 「设置」：菜单渲染有延迟，第一次点击可能落在 hydration 之前。
 * 先纯轮询（避免把刚打开的菜单又点关），1.5 秒还没出现才补点一次。
 */
async function openSettingsItem(view) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await clickable(view, ACCOUNT_MENU_LABEL)
    const deadline = Date.now() + 1_500
    while (Date.now() < deadline) {
      const found = await evaluate(
        view,
        `const item = Array.from(document.querySelectorAll('[role="menuitem"], button'))
           .find((node) => /^设置/.test((node.textContent || '').trim()))
         if (!item) return { found: false }
         item.click()
         return { found: true, attempts: ${attempt + 1} }`,
      )
      if (found?.found) return found
      await sleep(150)
    }
  }
  return { found: false }
}

async function waitFor(view, body, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await evaluate(view, body)
    if (last?.done) return last
    await sleep(200)
  }
  return last
}

/**
 * @param {import('electron').WebContentsView} dshView
 * @param {() => Promise<{shot: string|null, pdf: string|null, preview?: string|null}>} capture
 *   - 落盘证据：优先 png 截图；失败时退回 pdf + 预览图（都是人眼证据，判定用页面文本）
 */
export async function probeLocalModelsSettings(dshView, capture) {
  const result = { ok: false }
  if (!dshView) {
    result.error = 'dsh 视图不存在'
    return result
  }

  const steps = (result.steps = {})
  try {
    // 1. 预览版说明（仅新 DSH_HOME 首启出现）
    steps.welcome = await waitFor(
      dshView,
      `const dialog = document.querySelector('[role="dialog"]')
       if (!dialog) return { done: true, present: false }
       const title = (dialog.querySelector('h2') || {}).textContent
       if ((title || '').trim() !== '预览版说明') return { done: true, present: false, title: title || null }
       const button = Array.from(dialog.querySelectorAll('button'))
         .find((node) => (node.textContent || '').trim() === ${JSON.stringify(WELCOME_BUTTON)})
       if (!button) return { done: false }
       button.click()
       return { done: true, present: true, clicked: true }`,
      2_000,
    )
    await sleep(400)

    // 2. 打开设置：rc.5 的 web 壳把入口收在「账号菜单 → 设置（⌥⌘,）」，
    //    侧栏 footer 没有独立的设置按钮，快捷键 settings.open 在本壳也未注册。
    steps.accountMenu = await clickable(dshView, ACCOUNT_MENU_LABEL)
    steps.settings = await openSettingsItem(dshView)
    await waitFor(
      dshView,
      `return { done: document.querySelector('[role="dialog"]') !== null }`,
      3_000,
    )
    steps.dialog = await evaluate(
      dshView,
      `return { dialogs: document.querySelectorAll('[role="dialog"]').length }`,
    )

    // 3. 左侧导航「内置插件」
    steps.nav = await evaluate(
      dshView,
      `const dialog = document.querySelector('[role="dialog"]')
       if (!dialog) return { found: false, reason: 'no-dialog' }
       const node = Array.from(dialog.querySelectorAll('button'))
         .find((item) => (item.textContent || '').trim() === ${JSON.stringify(NAV_LABEL)})
       if (!node) return { found: false, reason: 'no-nav' }
       node.click()
       return { found: true }`,
    )
    await sleep(400)

    // 4. tab「本地模型」（id 形如 :r0:-tab-biyou.local-models）
    steps.tabs = await evaluate(
      dshView,
      `const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
         .map((node) => ({ id: node.id, label: (node.textContent || '').trim() }))
       const target = Array.from(document.querySelectorAll('[role="tab"]'))
         .find((node) => (node.id || '').endsWith(${JSON.stringify(TAB_ID_PREFIX)}))
         || Array.from(document.querySelectorAll('[role="tab"]'))
           .find((node) => (node.textContent || '').trim() === '本地模型')
       if (target) target.click()
       return { labels: tabs.map((tab) => tab.label), ids: tabs.map((tab) => tab.id), clicked: Boolean(target) }`,
    )

    // 5. 页面就绪
    const deadline = Date.now() + 12_000
    let page = { present: false }
    while (Date.now() < deadline) {
      page = await evaluate(
        dshView,
        `const node = document.querySelector(${JSON.stringify(PAGE_SELECTOR)})
         if (!node) return { present: false }
         const rect = node.getBoundingClientRect()
         return {
           present: true,
           state: node.getAttribute('data-state'),
           models: Number(node.getAttribute('data-models') || 0),
           sections: Array.from(node.querySelectorAll('[data-biyou-section]')).map((item) => item.getAttribute('data-biyou-section')),
           heading: (node.querySelector('h2') || {}).textContent || null,
           textLength: (node.textContent || '').length,
           text: (node.innerText || '').replace(/\s+/g, ' ').slice(0, 600),
           visible: rect.width > 0 && rect.height > 0,
           errorMarkers: ${JSON.stringify(ERROR_MARKERS)}.filter((marker) => (node.textContent || '').includes(marker)),
         }`,
      )
      if (page?.present && page.state === 'ready') break
      await sleep(400)
    }
    result.page = page
    await sleep(300)

    if (page?.present) {
      result.artifacts = await capture().catch((error) => {
        result.captureError = error.message
        return null
      })
    }

    const tabs = steps.tabs?.labels ?? []
    result.ok = Boolean(
      steps.welcome?.done &&
        steps.accountMenu?.found &&
        steps.settings?.found &&
        (steps.dialog?.dialogs ?? 0) > 0 &&
        steps.nav?.found &&
        steps.tabs?.clicked &&
        tabs.includes('插件列表') &&
        tabs.includes('本地模型') &&
        page.present &&
        page.state === 'ready' &&
        page.models > 0 &&
        ['runtime', 'models', 'server'].every((name) => (page.sections ?? []).includes(name)) &&
        page.visible &&
        (page.textLength ?? 0) > 80 &&
        (page.errorMarkers ?? []).length === 0 &&
        // 上屏口径：页面可见文本必须同时出现标题、两张卡片的分区和模型计数，
        // 防止「节点在 DOM 里但内容为空」假通过
        ['本地模型', '运行时', '模型（', '服务状态'].every((word) => (page.text ?? '').includes(word)) &&
        /模型（\d+\/\d+ 可服务）/.test(page.text ?? '') &&
        // 证据判定：能截图用截图；无合成表面（CI / 沙箱）退到 PDF + 预览图
        Boolean(result.artifacts),
    )

    // 收尾：关掉设置弹层，避免影响后续壳冒烟对 dsh 视图的截图
    await evaluate(
      dshView,
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true,
         code: 'Escape', keyCode: 27, which: 27 }))
       return true`,
    ).catch(() => null)
  } catch (error) {
    result.error = error.message
    result.ok = false
  }

  return result
}