/**
 * 碧游宫桌面客户端 · 主进程
 *
 * 职责（S1）：
 *   - 单实例锁、窗口生命周期、退出清理
 *   - 用锁定的 Node 启动 dsh web profile，拿到本地 URL
 *   - 品牌壳（本进程加载 ui/shell）+ dsh UI（WebContentsView 独立渲染进程）
 *   - 受控 IPC：渲染层只能通过 preload 白名单拿状态、重启、改布局
 */
import { app, BrowserWindow, Menu, WebContentsView, dialog, ipcMain, nativeImage, nativeTheme, shell } from 'electron'
import { createSocket } from 'node:dgram'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { DESKTOP_ROOT, defaultUserDataDir, layoutPaths, runtimeSourceRoot, pinnedNodeRoot as defaultPinnedNodeRoot } from './paths.js'
import { PINNED } from './versions.js'
import { resolveNode } from './dsh/resolve-node.js'
import { provisionProfile } from './dsh/provision.js'
import { DSH_STATE, DshServer } from './dsh/server.js'
import { redactSecrets } from './dsh/redact.js'
import { FormationHost } from './lan-host/index.js'
import { BRIDGE_ACTIONS, startLanBridge } from './lan-bridge.js'
import { MemberHost } from './lan-member/index.js'
import { DshHeadlessRunner } from './lan-member/runner.js'
import { AcpRunner } from './lan-member/acp-runner.js'
import { ensureHeadlessCredentialsPatch } from './lan-member/credentials.js'
import { SessionService } from './sessions/session-service.js'
import { ensureWardenPatch } from './sessions/warden-patch.js'
import { probeLocalModelsSettings } from '../scripts/settings-probe.mjs'

const IS_DEV = !app.isPackaged
const IS_SMOKE = process.argv.includes('--smoke')
const IS_SMOKE_QUIT = process.argv.includes('--smoke-quit')
const OPEN_DEVTOOLS = process.argv.includes('--devtools')

const USER_DATA = defaultUserDataDir()
app.setName('碧游宫')
app.setPath('userData', USER_DATA)

const paths = layoutPaths(USER_DATA)
mkdirSync(paths.logs, { recursive: true })

/** 单实例锁：第二个实例直接把已有窗口顶到前面 */
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) app.exit(0)

let mainWindow = null
let dshView = null
let dshServer = null
let lanHost = null
let memberHost = null
let sessionService = null
let lanBridge = null
// 与 dsh 的工具栏节奏对齐（14px 字号、28/32px 控件、12px 圆角），壳顶栏取 52px
let chromeHeight = 52
let cleanupDone = false
// 对话页与联阵页共用主区：联阵页在壳里，需要先隐藏 dsh 视图
let dshVisible = true

// ---------------------------------------------------------------- 日志

function log(message) {
  const line = redactSecrets(`${new Date().toISOString()} [main] ${message}\n`)
  process.stdout.write(line)
  try {
    writeFileSync(paths.desktopLog, line, { flag: 'a' })
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------- 配置

function readConfig() {
  try {
    return JSON.parse(readFileSync(paths.configFile, 'utf8'))
  } catch {
    return {}
  }
}

function writeConfig(config) {
  try {
    writeFileSync(paths.configFile, `${JSON.stringify(config, null, 2)}\n`)
  } catch (error) {
    log(`写配置失败：${error.message}`)
  }
}

const config = readConfig()

// ---------------------------------------------------------------- 窗口

function createWindow() {
  const bounds = config.window ?? {}
  const window = new BrowserWindow({
    width: bounds.width ?? 1180,
    height: bounds.height ?? 800,
    x: bounds.x,
    y: bounds.y,
    minWidth: 960,
    minHeight: 620,
    show: false,
    backgroundColor: '#0b0c10',
    title: '碧游宫',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 18 } : undefined,
    webPreferences: {
      preload: join(DESKTOP_ROOT, 'electron', 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })

  window.once('ready-to-show', () => window.show())

  window.on('resize', () => layoutDshView())
  window.on('enter-full-screen', () => layoutDshView())
  window.on('leave-full-screen', () => layoutDshView())

  window.on('close', () => {
    if (!window.isMinimized() && !window.isFullScreen()) {
      const { width, height, x, y } = window.getBounds()
      writeConfig({ ...readConfig(), window: { width, height, x, y } })
    }
  })

  window.on('closed', () => {
    destroyDshView()
    mainWindow = null
  })

  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault()
      shell.openExternal(url)
    }
  })

  window.loadFile(join(DESKTOP_ROOT, 'ui', 'shell', 'index.html'))
  mainWindow = window
  return window
}

function windowIsAlive() {
  return mainWindow !== null && !mainWindow.isDestroyed()
}

// ---------------------------------------------------------------- dsh 视图

function ensureDshView() {
  if (dshView || !windowIsAlive()) return dshView

  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      partition: 'persist:dsh',
    },
  })
  view.setBackgroundColor('#0b0c10')
  view.setVisible(false)

  // dsh UI 里的外链一律交给系统浏览器，不在壳内开新窗口
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.contentView.addChildView(view)
  dshView = view
  layoutDshView()
  return view
}

function destroyDshView() {
  if (!dshView) return
  try {
    if (windowIsAlive()) mainWindow.contentView.removeChildView(dshView)
    dshView.webContents.close()
  } catch (error) {
    log(`销毁 dsh 视图失败：${error.message}`)
  }
  dshView = null
}

function layoutDshView() {
  if (!dshView || !windowIsAlive()) return
  const [width, height] = mainWindow.getContentSize()
  dshView.setBounds({
    x: 0,
    y: chromeHeight,
    width,
    height: Math.max(0, height - chromeHeight),
  })
}

// ---------------------------------------------------------------- 状态广播

function broadcastStatus(status) {
  if (windowIsAlive()) mainWindow.webContents.send('dsh:status', status)
}

// ---------------------------------------------------------------- 联阵

/**
 * 联阵服务默认不创建：只有用户主动开阵（或 UI 查询状态）时才实例化。
 * 实例本身在 standalone 状态下不监听任何端口。
 */
function ensureLanHost() {
  if (lanHost) return lanHost
  lanHost = new FormationHost({ logger: log, appVersion: app.getVersion(), dataDir: USER_DATA })
  lanHost.on('status', (snapshot) => {
    if (windowIsAlive()) mainWindow.webContents.send('lan:status', snapshot)
  })
  return lanHost
}
/** 执行器选择：默认 ACP（支持逐次审批），可用 BIYOU_MEMBER_RUNNER=headless 回退。 */
function buildMemberRunner({ node, dshBin, patchPath }) {
  const options = {
    nodePath: node.execPath,
    dshBin,
    patchPath,
    dshHome: paths.dshHome,
    logger: log,
  }
  if (process.env.BIYOU_MEMBER_RUNNER === 'headless') return new DshHeadlessRunner(options)
  return new AcpRunner(options)
}

/** 仙徒宿主：只有用户主动「入阵」才会创建并开始轮询。 */
function ensureMemberHost() {
  if (memberHost) return memberHost
  const nodeRoot = app.isPackaged ? join(process.resourcesPath, 'node-runtime') : defaultPinnedNodeRoot()
  const node = resolveNode({ desktopRoot: DESKTOP_ROOT, pinnedNodeRoot: nodeRoot })
  const dshBin = join(
    paths.profilesRoot,
    PINNED.profile,
    'node_modules',
    '@deepseek-ai',
    'dsh',
    'lib',
    'bin.js',
  )
  memberHost = new MemberHost({
    dataDir: USER_DATA,
    nodePath: node.execPath,
    logger: log,
    runner: buildMemberRunner({ node, dshBin, patchPath: ensureHeadlessCredentialsPatch(USER_DATA) }),
  })
  memberHost.on('status', (status) => {
    if (windowIsAlive()) mainWindow.webContents.send('member:status', status)
  })
  return memberHost
}


/** 自己的会话层：dsh 只当 ACP 引擎；本地独立 agent 与外部成员共用同一套。 */
function ensureSessionService() {
  if (sessionService) return sessionService
  const nodeRoot = app.isPackaged ? join(process.resourcesPath, 'node-runtime') : defaultPinnedNodeRoot()
  const node = resolveNode({ desktopRoot: DESKTOP_ROOT, pinnedNodeRoot: nodeRoot })
  const dshBin = join(
    paths.profilesRoot,
    PINNED.profile,
    'node_modules',
    '@deepseek-ai',
    'dsh',
    'lib',
    'bin.js',
  )
  sessionService = new SessionService({
    dataDir: USER_DATA,
    logger: log,
    engine: {
      command: node.execPath,
      args: [
        dshBin,
        '--profile',
        'acp',
        '--patch',
        ensureHeadlessCredentialsPatch(USER_DATA),
        '--patch',
        ensureWardenPatch(USER_DATA, {
          entryPath: app.isPackaged
            ? join(process.resourcesPath, 'packages', 'biyou-warden', 'lib', 'index.js')
            : join(DESKTOP_ROOT, 'packages', 'biyou-warden', 'lib', 'index.js'),
        }),
      ],
      env: { ...process.env, DSH_HOME: paths.dshHome },
    },
  })
  const restored = sessionService.restore()
  if (restored > 0) log(`[session] 已恢复 ${restored} 个历史会话`)
  for (const type of ['session.created', 'session.update', 'session.approval', 'session.approval_decided', 'session.closed']) {
    sessionService.on(type, (payload) => {
      if (windowIsAlive()) mainWindow.webContents.send('session:event', { type, payload })
    })
  }
  return sessionService
}

function attachServer(server) {
  server.on('status', (status) => {
    broadcastStatus(status)
    if (status.state === DSH_STATE.READY) {
      const view = ensureDshView()
      if (view && view.webContents.getURL() !== status.url) {
        view.setVisible(dshVisible)
        view.webContents.loadURL(status.url).catch((error) => log(`载入 dsh UI 失败：${error.message}`))
      }
      if (OPEN_DEVTOOLS && view) view.webContents.openDevTools({ mode: 'detach' })
    } else if (status.state === DSH_STATE.FAILED || status.state === DSH_STATE.STOPPED) {
      // S7：自动恢复中的 FAILED 只是暂态，隐藏旧视图即可，别销毁——
      // 恢复成功后 READY 会重新 loadURL；次数用尽变成真 FAILED 再销毁。
      if (status.recovering && dshView) dshView.setVisible(false)
      else destroyDshView()
    }
  })
}

async function startDsh() {
  // S8：打包后 runtime 与锁定 Node 都放在 Resources（asar 外，避免大文件/原生模块问题）
  const runtimeRoot = app.isPackaged ? join(process.resourcesPath, 'runtime') : runtimeSourceRoot()
  const nodeRoot = app.isPackaged ? join(process.resourcesPath, 'node-runtime') : defaultPinnedNodeRoot()
  const node = resolveNode({ desktopRoot: DESKTOP_ROOT, pinnedNodeRoot: nodeRoot })
  log(`runtimeRoot=${runtimeRoot} nodeRoot=${nodeRoot}`)
  const provisioning = provisionProfile({
    userDataDir: USER_DATA,
    profile: PINNED.profile,
    runtimeRoot,
  })
  log(
    `node=${node.version}(${node.source}) dsh=${provisioning.dshVersion} profile=${PINNED.profile} ` +
      `exact=${node.exact ? 'yes' : 'no'}`,
  )

  dshServer = new DshServer({
    nodePath: node.execPath,
    nodeVersion: node.version,
    nodeEnv: node.env,
    dshBin: provisioning.dshBin,
    profile: PINNED.profile,
    host: '127.0.0.1',
    // 每次让系统分配空闲端口，避免和用户自己的 dsh web 抢 3080 之类的常见端口
    port: 0,
    cwd: paths.root,
    dshHome: provisioning.dshHome,
    logFile: paths.dshLog,
    readyTimeoutMs: IS_SMOKE ? 300_000 : 240_000,
    // S7：READY 后若 dsh 意外退出，自动重拉最多 2 次（1.2s 退避）；
    // 启动阶段失败不重试，避免坏 profile 陷入死循环。
    autoRecover: true,
    maxRecoverAttempts: 2,
    recoverDelayMs: 1200,
  })
  attachServer(dshServer)

  const status = await dshServer.start()
  if (status.state !== DSH_STATE.READY) {
    log(`dsh 启动失败：${status.error ?? 'unknown'}`)
  }
  return status
}

async function stopDsh() {
  if (!dshServer) return
  try {
    await dshServer.stop()
  } catch (error) {
    log(`停止 dsh 失败：${error.message}`)
  }
}

// ---------------------------------------------------------------- IPC

function senderIsShell(event) {
  return windowIsAlive() && event.sender.id === mainWindow.webContents.id
}

function registerIpc() {
  ipcMain.handle('app:info', (event) => {
    if (!senderIsShell(event)) return null
    return {
      name: app.getName(),
      version: app.getVersion(),
      platform: process.platform,
      isDev: IS_DEV,
      versions: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
      },
      pinned: PINNED,
      paths: { userData: USER_DATA, logs: paths.logs, dshLog: paths.dshLog },
    }
  })

  ipcMain.handle('dsh:status', (event) => (senderIsShell(event) ? (dshServer?.status ?? { state: DSH_STATE.STOPPED }) : null))

  ipcMain.handle('dsh:restart', async (event) => {
    if (!senderIsShell(event)) return null
    if (!dshServer) return await startDsh()
    return await dshServer.restart()
  })

  ipcMain.handle('dsh:log-tail', (event) => (senderIsShell(event) ? (dshServer?.tail ?? []) : []))

  ipcMain.handle('lan:status', (event) => (senderIsShell(event) ? ensureLanHost().snapshot() : null))

  ipcMain.handle('lan:open', async (event, options) => {
    if (!senderIsShell(event)) return null
    try {
      return { ok: true, ...(await ensureLanHost().open(options ?? {})) }
    } catch (error) {
      log(`开阵失败：${error.message}`)
      return { ok: false, error: { code: 'open_failed', message: error.message } }
    }
  })

  ipcMain.handle('lan:disband', async (event) => {
    if (!senderIsShell(event)) return null
    return { ok: true, ...(await ensureLanHost().stop()) }
  })

  ipcMain.handle('lan:kick', (event, memberId) => {
    if (!senderIsShell(event)) return null
    const result = ensureLanHost().kick(String(memberId ?? ''))
    return { status: result.status, ...result.body }
  })

  // 状态读取不创建宿主：bootstrap 阶段的主进程阻塞会拖慢 dsh 视图首屏。
  ipcMain.handle('member:status', (event) => {
    if (!senderIsShell(event)) return null
    if (!memberHost) return { joined: false, running: [], last_error: null, device_id: null }
    return memberHost.status()
  })

  ipcMain.handle('member:discover', async (event) => {
    if (!senderIsShell(event)) return null
    try {
      return { ok: true, rooms: await ensureMemberHost().discover({ timeoutMs: 1_200 }) }
    } catch (error) {
      return { ok: false, error: { code: 'discover_failed', message: error.message } }
    }
  })

  ipcMain.handle('member:join', async (event, options) => {
    if (!senderIsShell(event)) return null
    try {
      return { ok: true, ...(await ensureMemberHost().join(options ?? {})) }
    } catch (error) {
      return { ok: false, error: { code: error.code ?? 'join_failed', message: error.message } }
    }
  })

  ipcMain.handle('member:leave', async (event) => {
    if (!senderIsShell(event)) return null
    await ensureMemberHost().leave()
    return { ok: true, ...ensureMemberHost().status() }
  })

  ipcMain.handle('lan:action', async (event, action, args = {}) => {
    if (!senderIsShell(event)) return null
    const handler = BRIDGE_ACTIONS[action]
    if (typeof handler !== 'function') {
      return { ok: false, status: 400, value: null, error: { code: 'unknown_action', message: '不支持的操作' } }
    }
    try {
      const host = ensureLanHost()
      if (host.snapshot().state !== 'hosting') {
        return { ok: false, status: 409, value: null, error: { code: 'not_hosting', message: '还没开阵' } }
      }
      const result = await handler(host, args ?? {})
      if (result?.status && result.status >= 400) {
        return {
          ok: false,
          status: result.status,
          value: null,
          error: result.body?.error ?? { code: 'action_failed', message: '操作失败' },
        }
      }
      return { ok: true, status: result?.status ?? 200, value: result?.body ?? result ?? null }
    } catch (error) {
      return { ok: false, status: 500, value: null, error: { code: error.code ?? 'action_failed', message: error.message } }
    }
  })

  ipcMain.handle('session:list', (event) => (senderIsShell(event) ? ensureSessionService().list() : []))
  ipcMain.handle('session:create', async (event, options = {}) => {
    if (!senderIsShell(event)) return null
    try {
      return await ensureSessionService().createSession({
        cwd: typeof options.cwd === 'string' && options.cwd ? options.cwd : USER_DATA,
        title: typeof options.title === 'string' && options.title ? options.title : '新会话',
      })
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })
  ipcMain.handle('session:history', (event, sessionId) =>
    senderIsShell(event) ? ensureSessionService().get(String(sessionId ?? '')) : null,
  )
  ipcMain.handle('session:send', async (event, { sessionId, text } = {}) => {
    if (!senderIsShell(event)) return null
    try {
      return { ok: true, ...(await ensureSessionService().send(String(sessionId ?? ''), String(text ?? ''))) }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })
  ipcMain.handle('session:decide', (event, { sessionId, approvalId, allow } = {}) => {
    if (!senderIsShell(event)) return null
    try {
      return ensureSessionService().decide(String(sessionId ?? ''), String(approvalId ?? ''), allow === true)
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })
  ipcMain.handle('session:cancel', (event, sessionId) => {
    if (!senderIsShell(event)) return null
    try {
      return ensureSessionService().cancel(String(sessionId ?? ''))
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })
  ipcMain.handle('session:close', async (event, sessionId) => {
    if (!senderIsShell(event)) return null
    try {
      return await ensureSessionService().close(String(sessionId ?? ''))
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })

  ipcMain.handle('board:export', async (event) => {
    if (!senderIsShell(event)) return null
    try {
      const host = ensureLanHost()
      if (host.snapshot().state !== 'hosting') return { ok: false, error: '还没开阵' }
      const board = host.exportBoard()
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const picked = await dialog.showSaveDialog(mainWindow, {
        title: '导出任务板',
        defaultPath: join(app.getPath('downloads'), `biyou-board-${stamp}.json`),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      })
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true }
      await writeFile(picked.filePath, JSON.stringify(board, null, 2), 'utf8')
      return { ok: true, path: picked.filePath, tickets: board.tickets.length }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })

  ipcMain.handle('board:import', async (event) => {
    if (!senderIsShell(event)) return null
    try {
      const host = ensureLanHost()
      if (host.snapshot().state !== 'hosting') return { ok: false, error: '还没开阵' }
      const picked = await dialog.showOpenDialog(mainWindow, {
        title: '导入任务板',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      })
      if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true }
      const raw = await readFile(picked.filePaths[0], 'utf8')
      const state = JSON.parse(raw)
      if (!state || state.version !== 1 || !Array.isArray(state.tickets)) {
        return { ok: false, error: '不是有效的任务板快照' }
      }
      const restored = host.importBoard(state)
      return { ok: true, path: picked.filePaths[0], restored }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })

  ipcMain.handle('member:review', async (event, ticketId, decision) => {
    if (!senderIsShell(event)) return null
    try {
      const result = await ensureMemberHost().reviewTicket(
        String(ticketId ?? ''),
        decision === 'reject' ? 'reject' : 'accept',
      )
      return { ok: true, ...result }
    } catch (error) {
      return { ok: false, error: { code: error.code ?? 'review_failed', message: error.message } }
    }
  })

  ipcMain.handle('shell:open-logs', async (event) => {
    if (!senderIsShell(event)) return false
    await shell.openPath(paths.logs)
    return true
  })

  ipcMain.on('shell:chrome-height', (event, height) => {
    if (!senderIsShell(event)) return
    const next = Number(height)
    if (!Number.isFinite(next)) return
    const clamped = Math.min(120, Math.max(40, Math.round(next)))
    if (clamped === chromeHeight) return
    chromeHeight = clamped
    layoutDshView()
  })

  ipcMain.on('shell:devtools', (event) => {
    if (!senderIsShell(event)) return
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  })

  ipcMain.on('shell:dsh-visible', (event, visible) => {
    if (!senderIsShell(event)) return
    dshVisible = Boolean(visible)
    dshView?.setVisible(dshVisible)
  })
}

// ---------------------------------------------------------------- 菜单

function buildMenu() {
  const isMac = process.platform === 'darwin'
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载壳' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [{ role: 'minimize', label: '最小化' }, { role: 'close', label: '关闭' }],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '打开日志目录',
          click: () => shell.openPath(paths.logs),
        },
        {
          label: '关于碧游宫',
          click: () => app.showAboutPanel(),
        },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// ---------------------------------------------------------------- 生命周期

app.on('second-instance', () => {
  if (!windowIsAlive()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
})

app.on('window-all-closed', () => {
  // 桌面客户端关窗即退出，顺带清理 dsh 子进程；不做 macOS 常驻
  app.quit()
})

app.on('before-quit', (event) => {
  const hosting = Boolean(lanHost && lanHost.state !== 'standalone')
  const joined = Boolean(memberHost?.client?.joined)
  if (cleanupDone || (!dshServer && !hosting && !joined)) return
  event.preventDefault()
  const stopping = [stopDsh(), lanBridge ? lanBridge.close() : Promise.resolve()]
  if (hosting) stopping.push(lanHost.stop())
  if (joined) stopping.push(memberHost.leave())
  Promise.allSettled(stopping).finally(() => {
    cleanupDone = true
    app.quit()
  })
})

app.on('will-quit', () => {
  destroyDshView()
})

// 主进程被强杀前的最后一道兜底：同步发信号，避免留下孤儿 dsh
process.on('exit', () => {
  if (!dshServer) return
  if (dshServer.status.state === DSH_STATE.READY || dshServer.status.state === DSH_STATE.STARTING) {
    dshServer.killNow()
  }
})

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return
  // 默认浅色（与 dsh 白底 #ffffff / 侧栏 #f9fafb 一致）；BIYOU_THEME=light|dark|system 可覆盖。
  // dsh 的主题偏好默认「跟随系统」，所以这里定基调，dsh UI 会跟着落到同一套。
  const theme = process.env.BIYOU_THEME ?? 'light'
  nativeTheme.themeSource = ['light', 'dark', 'system'].includes(theme) ? theme : 'light'
  // S8：打包后图标从 Resources 读（asar 内路径对 nativeImage 不可靠）
  const appIconPath = app.isPackaged
    ? join(process.resourcesPath, 'icon.png')
    : join(DESKTOP_ROOT, 'assets', 'icon.png')
  if (process.platform === 'darwin') {
    const icon = nativeImage.createFromPath(appIconPath)
    if (!icon.isEmpty()) app.dock?.setIcon(icon)
  }
  app.setAboutPanelOptions({
    applicationName: '碧游宫',
    applicationVersion: app.getVersion(),
    copyright: '碧游宫 · 内网异构推理集群',
    icon: nativeImage.createFromPath(appIconPath),
  })

  buildMenu()
  registerIpc()
  // 观星台数据桥：dsh 插件通过 loopback 读取联阵/任务板。异步启动，不阻塞首屏。
  void startLanBridge({ ensureHost: ensureLanHost, dataDir: USER_DATA, logger: log })
    .then((bridge) => {
      lanBridge = bridge
    })
    .catch((error) => log(`[lan-bridge] 启动失败：${error.message}`))
  const window = createWindow()
  if (OPEN_DEVTOOLS) window.webContents.openDevTools({ mode: 'detach' })

  let status
  try {
    status = await startDsh()
  } catch (error) {
    log(`dsh 启动前置失败：${error.message}`)
    // 前置失败（Node 版本不达标、profile 依赖没装）也要让壳显示原因，而不是卡在「起阵中」
    status = { state: DSH_STATE.FAILED, error: error.message, tail: [] }
    broadcastStatus(status)
  }

  if (IS_SMOKE) {
    window.show()
    window.focus()
    app.focus({ steal: true })
    await runSmoke(window, status)
  }

  if (IS_SMOKE_QUIT) {
    // 验证「关窗即退出 → 子进程被清理」这条真实路径
    await sleep(1500)
    window.close()
  }

  app.on('activate', () => {
    if (!windowIsAlive()) createWindow()
  })
})

// ---------------------------------------------------------------- 冒烟（--smoke）

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 等 dsh 视图真正加载完（SPA 首屏渲染完还要再等一拍） */
async function waitForDshViewLoad(timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const view = dshView
    if (view && view.webContents.getURL().startsWith('http') && !view.webContents.isLoading()) return true
    await sleep(300)
  }
  return false
}

/**
 * 冒烟探针：碧游宫插件到底有没有被装进浏览器 roster、pill 有没有真的渲染出来。
 *
 * 侧栏品牌行只验证两件事：
 * 1. 碧游宫插件没有占用 `sidebar.brand.*`；
 * 2. dsh-web-app 自带的 ui-brand-official 真的渲染出 deepseek 官方字标，
 *    而不是 sidebar 的 fallback「DSH 本地构建」。
 */
async function probeBiyouPlugin() {
  const script = `(() => {
    let boot = ''
    try { boot = JSON.stringify(window.__DSH_BOOT__ ?? null) } catch {}
    const pill = document.querySelector('[data-biyou="status"]')
    const marks = document.querySelectorAll('[data-biyou="brand-mark"]')
    const name = document.querySelector('[data-biyou="brand-name"]')
    const brandRow = document.querySelector('[class*="logoRow"]')
    const brandIdentity = brandRow?.querySelector('[class*="brandIdentity"]') ?? null
    const brandMarkSvg = brandIdentity?.querySelector('[class*="brandMark"] svg') ?? null
    const brandNameSvg = brandIdentity?.querySelector('[class*="brandName"] svg') ?? null
    const brandNameViewBox = brandNameSvg?.getAttribute('viewBox') ?? null
    return {
      inBoot: boot.includes('@biyou/dsh-plugin'),
      localModelsInBoot: boot.includes('@biyou/dsh-local-models'),
      brandOfficialInBoot: boot.includes('dsh-client-ui-brand-official'),
      text: pill ? pill.textContent : null,
      state: pill ? pill.getAttribute('data-state') : null,
      brandMarkCount: marks.length,
      brandName: name ? name.textContent : null,
      officialMark: Boolean(brandMarkSvg),
      pill: Boolean(pill),
      // 官方 BrandWordmark 的 viewBox 固定为 26 0 156 24（不含鱼标的字标点）。
      officialWordmark: brandNameViewBox === '26 0 156 24',
      localBuildFallback: (brandIdentity?.textContent ?? '').includes('本地构建'),
    }
  })()`

  const deadline = Date.now() + 8_000
  let last = null
  while (Date.now() < deadline) {
    last = await dshView.webContents.executeJavaScript(script).catch((error) => ({ error: error.message }))
    if (last?.pill && last.state === 'connected') return last
    await sleep(400)
  }
  return last
}

/** S6 壳 UI：联阵入口存在、切换时 dsh 视图让位、preload 能拿到联阵状态 */
async function probeShellUi(window, initialView = null) {
  const info = await window.webContents.executeJavaScript(`(() => {
    const nav = document.querySelector('.nav-item[data-entry="lan"]')
    const panel = document.getElementById('state-lan')
    const form = document.getElementById('lan-form')
    const chip = document.getElementById('lan-pill')
    // D5：壳导航只允许客户端本体入口，业务面板不得以壳导航名义存在
    const entries = Array.from(document.querySelectorAll('.nav-item')).map((node) => node.dataset.entry)
    return {
      nav: Boolean(nav),
      panel: Boolean(panel),
      form: Boolean(form),
      chip: Boolean(chip),
      chipText: chip ? chip.textContent.trim() : null,
      navEntries: entries,
      navCount: entries.length,
      deferredNav: entries.filter(
        (entry) => entry !== 'dialog' && entry !== 'lan' && entry !== 'chat' && entry !== 'tasks',
      ),
    }
  })()`)

  const ipcState = await window.webContents
    .executeJavaScript('window.biyou.lan.status().then((snapshot) => snapshot?.state ?? null)')
    .catch(() => null)

  await window.webContents.executeJavaScript(`document.querySelector('.nav-item[data-entry="chat"]')?.click()`)
  await sleep(300)
  const chatVisible = await window.webContents.executeJavaScript(
    `!document.getElementById('state-chat')?.classList.contains('is-hidden')`,
  )
  const chatDshHidden = dshView ? !dshView.getVisible() : false
  const createdSession = await window.webContents
    .executeJavaScript(`window.biyou.session.create({ title: '冒烟会话' })`)
    .catch((error) => ({ error: error.message }))
  let sessionCreated = false
  if (createdSession?.session_id) {
    const list = await window.webContents
      .executeJavaScript(`window.biyou.session.list()`)
      .catch(() => [])
    sessionCreated = list.some((item) => item.session_id === createdSession.session_id)
    await window.webContents
      .executeJavaScript(`window.biyou.session.close('${createdSession.session_id}')`)
      .catch(() => {})
  }

  await window.webContents.executeJavaScript(`document.querySelector('.nav-item[data-entry="lan"]')?.click()`)
  await sleep(200)
  const dshHidden = dshView ? !dshView.getVisible() : false
  const lanVisible = await window.webContents.executeJavaScript(
    `!document.getElementById('state-lan')?.classList.contains('is-hidden')`,
  )
  try {
    const shot = await window.webContents.capturePage()
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(paths.smokeDir, 'lan.png'), shot.toPNG())
  } catch (error) {
    info.captureError = error.message
  }

  let uiOpened = null
  let hostingVisible = false
  let chipHosting = null
  let memberRows = 0
  let kickButtons = 0
  let kicked = false
  let taskCreated = false
  let taskCanceled = false
  let taskRows = 0
  let taskDetail = false
  let taskFilter = false
  let tasksVisible = false
  let taskRowsShell = 0
  let panelState = null
  let taskError = null
  let memberJoined = false
  let memberLeft = false
  let memberError = null
  let uiStopped = false
  try {
    const opened = await window.webContents.executeJavaScript(
      `window.biyou.lan.open({name:'壳冒烟阵',mode:'open',capacity:2,httpPort:0,discoveryPort:0,announceIntervalMs:0})`,
    )
    uiOpened = opened?.state ?? null
    await sleep(300)
    const afterOpen = await window.webContents
      .executeJavaScript('window.biyou.lan.status().then((s) => s?.state ?? null).catch((e) => `err:${e.message}`)')
      .catch((error) => `probe:${error.message}`)
    let shellError = null
    try {
      shellError = await window.webContents.executeJavaScript('window.__biyouLastError ?? null')
    } catch {
      /* 渲染层已不可用 */
    }
    info.afterOpen = afterOpen
    info.shellError = shellError
    info.bootError = await window.webContents
      .executeJavaScript('window.__biyouBootError ?? null')
      .catch(() => null)
    info.failedPanelVisible = await window.webContents
      .executeJavaScript(`!document.getElementById('state-failed')?.classList.contains('is-hidden')`)
      .catch(() => null)
    hostingVisible = await window.webContents.executeJavaScript(
      `!document.getElementById('lan-hosting')?.classList.contains('is-hidden')`,
    )
    chipHosting = await window.webContents.executeJavaScript(
      `document.getElementById('lan-text')?.textContent?.trim() ?? null`,
    )
    try {
      const shot = await window.webContents.capturePage()
      const { writeFile } = await import('node:fs/promises')
      await writeFile(join(paths.smokeDir, 'lan-hosting.png'), shot.toPNG())
    } catch (error) {
      info.captureError = error.message
    }

    const httpPort = opened?.endpoints?.http_port
    const roomId = opened?.room?.room_id
    if (httpPort && roomId) {
      const joined = await fetch(`http://127.0.0.1:${httpPort}/lan/v1/join`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          protocol: 1,
          room_id: roomId,
          device: {
            device_id: 'ui-smoke-device',
            name: '壳冒烟仙徒',
            platform: 'smoke',
            app_version: app.getVersion(),
          },
        }),
      }).then((response) => response.json())
      if (joined.ok === true) {
        await sleep(350)
        memberRows = await window.webContents.executeJavaScript(
          `document.querySelectorAll('.lan-member').length`,
        )
        kickButtons = await window.webContents.executeJavaScript(
          `document.querySelectorAll('button[data-kick]').length`,
        )
        try {
          const shot = await window.webContents.capturePage()
          const { writeFile } = await import('node:fs/promises')
          await writeFile(join(paths.smokeDir, 'lan-members.png'), shot.toPNG())
        } catch (error) {
          info.captureError = error.message
        }
        if (kickButtons > 0) {
          await window.webContents.executeJavaScript(`document.querySelector('button[data-kick]')?.click()`)
          await sleep(450)
          kicked =
            (await window.webContents.executeJavaScript(`document.querySelectorAll('.lan-member').length`)) === 0
        }
      }
    }

    // 观星台：壳内已无任务面板，改到 dsh 插件面板验证。
    // 链路：dsh 页面 → 插件 Host 同源路由 → Electron loopback 桥 → FormationHost。
    try {
      const panelOpened = await dshView.webContents.executeJavaScript(`(() => {
        const button = Array.from(document.querySelectorAll('button'))
          .find((node) => (node.getAttribute('aria-label') || '') === '观星台'
            || (node.textContent || '').trim() === '观星台')
        if (!button) return { opened: false, reason: 'no-entry' }
        button.click()
        return { opened: true }
      })()`)
      info.panelEntry = panelOpened
      await sleep(800)

      panelState = await dshView.webContents.executeJavaScript(`(() => {
        const panel = document.querySelector('[data-biyou="observe"]')
        return panel
          ? {
              present: true,
              state: panel.getAttribute('data-state'),
              tabs: panel.querySelectorAll('.bo-tab').length,
            }
          : { present: false }
      })()`)

      const created = await dshView.webContents.executeJavaScript(`(async () => {
        const response = await fetch('/api/biyou-lan/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'createTask', args: { input: { title: '壳冒烟任务', kind: 'inference' } } }),
        })
        return await response.json()
      })()`)
      taskCreated = created?.ok === true && created?.value?.ok === true
      const ticketId = created?.value?.ticket?.ticket_id ?? null

      await sleep(2_600)
      taskRows = await dshView.webContents.executeJavaScript(
        `document.querySelectorAll('[data-biyou="observe"] .bo-item').length`,
      )
      const detail = await dshView.webContents.executeJavaScript(`(async () => {
        const panel = document.querySelector('[data-biyou="observe"]')
        const button = Array.from(panel?.querySelectorAll('.bo-entry button') ?? [])
          .find((node) => (node.textContent || '').trim() === '详情')
        if (!button) return { opened: false }
        button.click()
        await new Promise((resolve) => setTimeout(resolve, 500))
        return { opened: document.querySelectorAll('[data-biyou="observe"] .bo-detail').length > 0 }
      })()`)
      taskDetail = detail?.opened === true
      const filters = await dshView.webContents.executeJavaScript(
        `document.querySelectorAll('[data-biyou="observe"] .bo-chip').length`,
      )
      taskFilter = filters === 3

      // 壳内观星台：切过去应能看到刚才通过插件派的任务
      await window.webContents.executeJavaScript(
        `document.querySelector('.nav-item[data-entry="tasks"]')?.click()`,
      )
      await sleep(800)
      tasksVisible = await window.webContents.executeJavaScript(
        `!document.getElementById('state-tasks')?.classList.contains('is-hidden')`,
      )
      taskRowsShell = await window.webContents.executeJavaScript(
        `document.querySelectorAll('#task-list .bo-entry').length`,
      )
      try {
        const shot = await dshView.webContents.capturePage()
        const { writeFile } = await import('node:fs/promises')
        await writeFile(join(paths.smokeDir, 'observe.png'), shot.toPNG())
      } catch (error) {
        info.captureError = error.message
      }

      if (ticketId) {
        const canceled = await dshView.webContents.executeJavaScript(`(async () => {
          const response = await fetch('/api/biyou-lan/action', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'cancelTask', args: { ticketId: ${JSON.stringify(ticketId)} } }),
          })
          return await response.json()
        })()`)
        taskCanceled = canceled?.ok === true && canceled?.value?.ok === true
      }
    } catch (error) {
      taskError = error.message
    }

    // 仙徒侧：真的入阵再离阵，验证 IPC → MemberHost → HTTP 这条链路
    try {
      if (httpPort && roomId) {
        const joined = await window.webContents.executeJavaScript(
          `window.biyou.member.join({ host: '127.0.0.1', port: ${httpPort}, roomId: ${JSON.stringify(roomId)} })`,
        )
        memberJoined = joined?.ok === true && joined?.joined === true
        const left = await window.webContents.executeJavaScript(`window.biyou.member.leave()`)
        memberLeft = left?.ok === true && left?.joined === false
      }
    } catch (error) {
      memberError = error.message
    }

    await window.webContents.executeJavaScript('window.biyou.lan.disband()')
    await sleep(350)
    uiStopped = await window.webContents.executeJavaScript(
      `!document.getElementById('lan-form')?.classList.contains('is-hidden')`,
    )
  } catch (error) {
    info.uiError = error.message
  }

  await window.webContents.executeJavaScript(`document.querySelector('.nav-item[data-entry="dialog"]')?.click()`)
  await sleep(200)
  const dshShown = dshView ? dshView.getVisible() : false

  return {
    ...info,
    ipcState,
    dshHidden,
    lanVisible,
    uiOpened,
    hostingVisible,
    chipHosting,
    memberRows,
    kickButtons,
    kicked,
    taskCreated,
    taskCanceled,
    taskRows,
    taskDetail,
    taskFilter,
    tasksVisible,
    taskRowsShell,
    initialView,
    chatVisible,
    chatDshHidden,
    sessionCreated,
    sessionError: createdSession?.error ?? null,
    panelState,
    taskError,
    memberJoined,
    memberLeft,
    memberError,
    uiStopped,
    dshShown,
    ok: Boolean(
      info.nav &&
        info.panel &&
        info.form &&
        info.chip &&
        info.chipText === '单机' &&
        info.navCount === 4 &&
        initialView === 'chat' &&
        info.navEntries.includes('chat') &&
        info.deferredNav.length === 0 &&
        ipcState === 'standalone' &&
        dshHidden &&
        lanVisible &&
        uiOpened === 'hosting' &&
        hostingVisible &&
        chipHosting?.includes('阵眼') &&
        memberRows === 1 &&
        kickButtons === 1 &&
        kicked &&
        chatVisible &&
        chatDshHidden &&
        sessionCreated &&
        taskCreated &&
        taskCanceled &&
        panelState?.present === true &&
        panelState?.state === 'hosting' &&
        panelState?.tabs === 3 &&
        taskRows >= 1 &&
        taskDetail &&
        taskFilter &&
        tasksVisible &&
        taskRowsShell >= 1 &&
        memberJoined &&
        memberLeft &&
        uiStopped &&
        dshShown,
    ),
  }
}

async function discoverRoomUdp(port, timeoutMs = 1500) {
  if (!port) return null
  return await new Promise((resolve) => {
    const socket = createSocket('udp4')
    let settled = false
    let timer = null
    const done = (value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        socket.close()
      } catch {
        /* 已关闭 */
      }
      resolve(value)
    }
    timer = setTimeout(() => done(null), timeoutMs)
    socket.on('error', () => done(null))
    socket.on('message', (data) => {
      try {
        done(JSON.parse(data.toString('utf8')))
      } catch {
        done(null)
      }
    })
    socket.bind(0, '127.0.0.1', () => {
      const packet = Buffer.from(JSON.stringify({ t: 'discover', v: 1 }), 'utf8')
      socket.send(packet, port, '127.0.0.1', () => {})
    })
  })
}

/**
 * S5 冒烟：默认单机 → 开阵 → HTTP 入阵/心跳 → UDP 发现 → 散阵 → 端口关闭。
 * 这里不经过 preload，只验证主进程能完整拉起并回收联阵服务。
 */
async function probeLanHost() {
  const host = ensureLanHost()
  const before = host.snapshot()
  const report = {
    defaultState: before.state,
    defaultRoom: before.room === null,
    defaultEndpoints: before.endpoints === null,
  }
  let base = null
  try {
    const snapshot = await host.open({
      name: '冒烟阵',
      mode: 'open',
      capacity: 2,
      httpPort: 0,
      discoveryPort: 0,
      announceIntervalMs: 0,
    })
    base = `http://127.0.0.1:${snapshot.endpoints.http_port}`
    const health = await fetch(`${base}/lan/v1/health`).then((response) => response.json())
    const room = await fetch(`${base}/lan/v1/room`).then((response) => response.json())
    const device = {
      device_id: 'smoke-desktop',
      name: '冒烟设备',
      platform: 'smoke',
      app_version: app.getVersion(),
    }
    const joined = await fetch(`${base}/lan/v1/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: 1, room_id: snapshot.room.room_id, device }),
    }).then((response) => response.json())
    const discovered = await discoverRoomUdp(snapshot.endpoints.discovery_port)

    report.opened = {
      state: snapshot.state,
      httpPort: snapshot.endpoints.http_port,
      discoveryPort: snapshot.endpoints.discovery_port,
      health: health.ok === true,
      roomId: room.room?.room_id === snapshot.room.room_id,
      joined: joined.ok === true && joined.room?.players === 1,
      discovered: discovered?.t === 'room' && discovered?.room_id === snapshot.room.room_id,
    }
    report.ok =
      report.defaultState === 'standalone' &&
      report.defaultRoom &&
      report.defaultEndpoints &&
      report.opened.state === 'hosting' &&
      report.opened.health &&
      report.opened.roomId &&
      report.opened.joined &&
      report.opened.discovered
  } catch (error) {
    report.error = error.message
    report.ok = false
  } finally {
    await host.stop().catch((error) => log(`冒烟散阵失败：${error.message}`))
  }

  const after = host.snapshot()
  report.afterState = after.state
  report.afterRoom = after.room
  let httpClosed = false
  if (base) {
    try {
      await fetch(`${base}/lan/v1/health`, { signal: AbortSignal.timeout(500) })
    } catch {
      httpClosed = true
    }
  }
  report.httpClosed = httpClosed
  report.ok = Boolean(report.ok && after.state === 'standalone' && after.room === null && httpClosed)
  return report
}

/** 把本地 PDF 用离屏窗口渲染成 png 预览（无合成表面环境下截图的替代证据） */
async function previewPdf(pdfPath) {
  const target = pdfPath.replace(/\.pdf$/, '.png')
  const viewer = new BrowserWindow({ show: false, webPreferences: { offscreen: true, sandbox: true } })
  try {
    await viewer.loadFile(pdfPath)
    await sleep(800)
    const shot = await viewer.webContents.capturePage()
    if (shot.isEmpty()) return null
    const { writeFile } = await import('node:fs/promises')
    await writeFile(target, shot.toPNG())
    // 预览图只作为人眼证据；可断言的口径是页面 innerText（见 settings-probe 的 text）
    return { png: join('smoke', target.split('/').pop()) }
  } finally {
    viewer.destroy()
  }
}

async function runSmoke(window, status) {
  const { writeFile } = await import('node:fs/promises')
  mkdirSync(paths.smokeDir, { recursive: true })
  const report = {
    ok: status.state === DSH_STATE.READY,
    // S7：status.url 含一次性 token，写盘与 stdout 前先打码（加载视图用的是原始值，不受影响）
    status: { ...status, url: redactSecrets(status.url) },
    app: { version: app.getVersion(), electron: process.versions.electron, node: process.versions.node },
  }

  try {
    await sleep(600)
    const shellShot = await window.webContents.capturePage()
    await writeFile(join(paths.smokeDir, 'shell.png'), shellShot.toPNG())

    const initialView = await window.webContents
      .executeJavaScript(`document.querySelector('.nav-item.is-active')?.dataset.entry ?? null`)
      .catch(() => null)
    if (dshView) {
      // 默认落在会话页时 dsh 视图是隐藏的；先切到控制台，保证设置页探针有可见的合成表面。
      await window.webContents
        .executeJavaScript(`document.querySelector('.nav-item[data-entry="dialog"]')?.click()`)
        .catch(() => {})
      await sleep(500)
      report.dshView = { loaded: await waitForDshViewLoad(), url: dshView.webContents.getURL() }
      report.dshView.colorScheme = await dshView.webContents
        .executeJavaScript("({ dark: matchMedia('(prefers-color-scheme: dark)').matches, bg: getComputedStyle(document.body).backgroundColor })")
        .catch((error) => ({ error: error.message }))
      await sleep(800)
      try {
        const dshShot = await dshView.webContents.capturePage()
        await writeFile(join(paths.smokeDir, 'dsh.png'), dshShot.toPNG())
        report.dshView.blank = dshShot.isEmpty()
      } catch (error) {
        // 窗口被遮挡 / 无合成表面时 capturePage 会失败，退回 printToPDF 仍可证明页面渲染成功
        report.dshView.captureError = error.message
        const pdf = await dshView.webContents.printToPDF({ printBackground: true })
        await writeFile(join(paths.smokeDir, 'dsh.pdf'), pdf)
      }
      report.dshView.size = dshView.getBounds()
      report.dshView.biyou = await probeBiyouPlugin()
      const biyou = report.dshView.biyou
      report.dshView.biyouOk = Boolean(
        biyou?.inBoot &&
          biyou.pill &&
          biyou.state === 'connected' &&
          // 碧游宫不占用侧栏品牌位；dsh-web-app 的官方品牌 occupant 必须真的上屏。
          biyou.brandMarkCount === 0 &&
          biyou.brandName === null &&
          biyou.brandOfficialInBoot &&
          biyou.officialMark &&
          biyou.officialWordmark &&
          !biyou.localBuildFallback,
      )
      if (!report.dshView.biyouOk) report.ok = false
      // 本地模型插件的 browser half 也必须进 roster；页面渲染由设置页探针断言。
      report.dshView.localModelsOk = Boolean(biyou?.localModelsInBoot)
      if (!report.dshView.localModelsOk) report.ok = false
      // 设置页图形验收：真的走「账号菜单 → 设置 → 内置插件 → 本地模型」，断言页面与三张卡片上屏。
      // 截图和 dsh.png 一样可能因无合成表面失败（沙箱 / CI），退回 printToPDF 留证。
      report.dshView.localModelsSettings = await probeLocalModelsSettings(dshView, async () => {
        const artifacts = { shot: null, pdf: null }
        try {
          const shot = await dshView.webContents.capturePage()
          await writeFile(join(paths.smokeDir, 'settings-local-models.png'), shot.toPNG())
          artifacts.shot = join('smoke', 'settings-local-models.png')
        } catch (error) {
          report.dshView.settingsCaptureError = error.message
        }
        if (!artifacts.shot) {
          const pdf = await dshView.webContents.printToPDF({ printBackground: true })
          const pdfPath = join(paths.smokeDir, 'settings-local-models.pdf')
          await writeFile(pdfPath, pdf)
          artifacts.pdf = join('smoke', 'settings-local-models.pdf')
          // PDF 默认 A4 分页，人眼验收不方便；再截一张它的预览图（同样是证据，失败不影响判定）
          const preview = await previewPdf(pdfPath).catch((error) => {
            log(`[smoke] PDF 预览图失败：${error.message}`)
            return null
          })
          artifacts.preview = preview?.png ?? null
        }
        return artifacts
      })
      if (!report.dshView.localModelsSettings.ok) report.ok = false
    }

    report.shell = await probeShellUi(window, initialView)
    if (!report.shell.ok) report.ok = false

    report.lan = await probeLanHost()
    if (!report.lan.ok) report.ok = false
  } catch (error) {
    report.captureError = error.message
  }

  await writeFile(join(paths.smokeDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)

  process.stdout.write(`SMOKE ${JSON.stringify(report)}\n`)
  cleanupDone = true
  await stopDsh()
  app.exit(report.ok ? 0 : 1)
}
