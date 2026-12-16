/**
 * 桌面端联阵服务（阵主 / 阵眼）。
 *
 * 默认 standalone：不创建任何监听。用户主动开阵后才绑定 HTTP 与 UDP，
 * 散阵或退出时全部关闭。协议基准：docs/lan-formation-contract.md
 */
import { EventEmitter } from 'node:events'
import { hostname } from 'node:os'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Room } from './room.js'
import { createLanServer } from './http.js'
import { DiscoveryService } from './discovery.js'
import { BoardError, TaskBoard } from './taskboard.js'
import {
  DEFAULTS,
  errorBody,
  generateToken,
  hashPasscode,
  platformName,
} from './util.js'

function integerOption(value, fallback, min, max, label) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${label}必须是 ${min}-${max} 的整数`)
  }
  return number
}

function normalizeOptions(options = {}) {
  const name = typeof options.name === 'string' ? options.name.trim() : '碧游宫'
  if (name.length === 0 || name.length > 64) throw new Error('阵名需为 1-64 个字符')

  const mode = options.mode ?? 'open'
  if (mode !== 'open' && mode !== 'closed') throw new Error('mode 必须是 open 或 closed')

  const passcode = typeof options.passcode === 'string' ? options.passcode : ''
  if (mode === 'closed' && (passcode.length < 4 || passcode.length > 64)) {
    throw new Error('闭阵阵符需为 4-64 个字符')
  }

  return {
    name,
    mode,
    passcode,
    capacity: integerOption(options.capacity, DEFAULTS.capacity, 1, 64, '容量'),
    httpPort: integerOption(options.httpPort, DEFAULTS.httpPort, 0, 65535, 'HTTP 端口'),
    discoveryPort: integerOption(options.discoveryPort, DEFAULTS.discoveryPort, 0, 65535, '发现端口'),
    bind: typeof options.bind === 'string' && options.bind ? options.bind : '0.0.0.0',
    discovery: options.discovery !== false,
    leaseTtlSeconds: integerOption(options.leaseTtlSeconds, DEFAULTS.leaseTtlSeconds, 1, 300, '租约 TTL'),
    heartbeatIntervalSeconds: integerOption(
      options.heartbeatIntervalSeconds,
      DEFAULTS.heartbeatIntervalSeconds,
      1,
      300,
      '心跳间隔',
    ),
    rateLimitAttempts: integerOption(options.rateLimitAttempts, DEFAULTS.rateLimitAttempts, 1, 1000, '限速次数'),
    rateLimitWindowMs: integerOption(options.rateLimitWindowMs, DEFAULTS.rateLimitWindowMs, 1000, 3_600_000, '限速窗口'),
    announceIntervalMs: integerOption(
      options.announceIntervalMs,
      DEFAULTS.announceIntervalMs,
      0,
      60_000,
      '公告间隔',
    ),
    expirySweepMs: integerOption(options.expirySweepMs, DEFAULTS.expirySweepMs, 10, 60_000, '租约巡检间隔'),
    keepAliveMs: integerOption(options.keepAliveMs, DEFAULTS.keepAliveMs, 1000, 120_000, 'SSE keepalive'),
    maxBodyBytes: integerOption(options.maxBodyBytes, DEFAULTS.maxBodyBytes, 1024, 8_000_000, '请求体上限'),
  }
}

function listenWithFallback(server, host, startPort) {
  const candidates = startPort === 0 ? [0] : Array.from({ length: 100 }, (_, index) => startPort + index)
  return new Promise((resolve, reject) => {
    let index = 0
    const tryNext = () => {
      if (index >= candidates.length) {
        reject(new Error(`无法绑定 HTTP 端口 ${startPort}-${startPort + 99}`))
        return
      }
      const port = candidates[index++]
      const onError = (error) => {
        server.off('listening', onListening)
        if (error.code === 'EADDRINUSE') {
          tryNext()
          return
        }
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve(server.address().port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    }
    tryNext()
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }
    server.close(finish)
    server.closeIdleConnections?.()
    const timer = setTimeout(() => {
      server.closeAllConnections?.()
      finish()
    }, 300)
    timer.unref?.()
  })
}

export class FormationHost extends EventEmitter {
  constructor({
    logger = () => {},
    hostName = hostname(),
    platform = platformName(),
    appVersion = '0.1.0',
    dataDir = null,
  } = {}) {
    super()
    this.logger = logger
    this.hostName = hostName
    this.platform = platform
    this.appVersion = appVersion
    this.state = 'standalone'
    this.room = null
    this.server = null
    this.discovery = null
    this.discoveryInfo = null
    this.hostToken = null
    this.httpPort = 0
    this.bind = '0.0.0.0'
    this.expiryTimer = null
    this.stopPromise = null
    this.boardFile = dataDir ? join(dataDir, 'lan-board.json') : null
    this.boardArchiveDir = dataDir ? join(dataDir, 'lan-board-archive') : null
    this.boardSaveTimer = null
    this.meritFile = dataDir ? join(dataDir, 'lan-merit.json') : null
    this.meritSaveTimer = null
    this.historyFile = dataDir ? join(dataDir, 'lan-history.json') : null
    this.historySaveTimer = null
    this.priceFile = dataDir ? join(dataDir, 'lan-prices.json') : null
    /** 上次未完成的任务：归档后等用户决定「继续 / 丢弃」。 */
    this.pendingBoardRestore = null
  }

  get hosting() {
    return this.state === 'hosting'
  }

  snapshot({ includeHostToken = false } = {}) {
    const room = this.room
    const httpBase = room ? `http://${this.bind === '0.0.0.0' ? '127.0.0.1' : this.bind}:${this.httpPort}/lan/v1` : null
    return {
      state: this.state,
      host: {
        name: this.hostName,
        platform: this.platform,
        app_version: this.appVersion,
      },
      room: room?.view() ?? null,
      members: room?.memberViews() ?? [],
      board: room?.tasks.summary() ?? null,
      boardRestore: this.pendingBoardRestore
        ? {
            name: this.pendingBoardRestore.name,
            saved_at: this.pendingBoardRestore.savedAt,
            count: this.pendingBoardRestore.count,
          }
        : null,
      endpoints: room
        ? {
            http: httpBase,
            http_port: this.httpPort,
            events: `${httpBase}/events`,
            discovery_port: this.discoveryInfo?.port ?? null,
          }
        : null,
      discovery: this.discoveryInfo,
      ...(includeHostToken && this.hostToken ? { hostToken: this.hostToken } : {}),
    }
  }

  emitStatus() {
    try {
      this.emit('status', this.snapshot())
    } catch (error) {
      this.logger(`[lan] 状态广播失败：${error.message}`)
    }
  }

  async open(options = {}) {
    if (this.state !== 'standalone') throw new Error('联阵已在运行，请先散阵')
    const config = normalizeOptions(options)

    this.state = 'starting'
    this.emitStatus()

    let room = null
    let server = null
    let discovery = null
    try {
      const passcode = config.mode === 'closed' ? await hashPasscode(config.passcode) : null
      const prices = this.readPrices()
      room = new Room({
        name: config.name,
        mode: config.mode,
        capacity: config.capacity,
        hostName: this.hostName,
        hostPlatform: this.platform,
        appVersion: this.appVersion,
        passcode,
        leaseTtlSeconds: config.leaseTtlSeconds,
        heartbeatIntervalSeconds: config.heartbeatIntervalSeconds,
        rateLimitAttempts: config.rateLimitAttempts,
        rateLimitWindowMs: config.rateLimitWindowMs,
        onMeritChange: () => this.scheduleMeritSave(),
        onHistoryChange: () => this.scheduleHistorySave(),
        priceTable: prices.table,
        priceCurrency: prices.currency,
      })
      const hostToken = generateToken()
      server = createLanServer({
        room,
        hostToken,
        keepAliveMs: config.keepAliveMs,
        maxBodyBytes: config.maxBodyBytes,
        logger: this.logger,
      })
      const port = await listenWithFallback(server, config.bind, config.httpPort)
      room.httpPort = port

      this.room = room
      this.loadMerit()
      this.loadHistory()
      this.server = server
      this.hostToken = hostToken
      this.httpPort = port
      this.bind = config.bind
      this.discoveryInfo = { enabled: false, ok: false, port: null }

      if (config.discovery) {
        discovery = new DiscoveryService({
          room,
          port: config.discoveryPort,
          announceIntervalMs: config.announceIntervalMs,
          logger: this.logger,
        })
        try {
          const info = await discovery.start()
          this.discovery = discovery
          this.discoveryInfo = { enabled: true, ok: true, port: info.port }
        } catch (error) {
          discovery.close()
          this.discoveryInfo = { enabled: true, ok: false, port: null, error: error.message }
          this.logger(`[lan] UDP 发现不可用，HTTP 入阵仍可工作：${error.message}`)
        }
      }

      this.expiryTimer = setInterval(() => room.expire(), config.expirySweepMs)
      this.expiryTimer.unref?.()
      room.on('change', () => {
        this.emitStatus()
        this.scheduleBoardSave()
      })
      room.once('disbanded', () => this.onRoomDisbanded())

      this.detectPreviousBoard()
      this.state = 'hosting'
      this.emitStatus()
      this.logger(
        `[lan] 开阵 name=${room.name} mode=${room.mode} http=:${port} discovery=${
          this.discoveryInfo?.ok ? `:${this.discoveryInfo.port}` : 'off'
        }`,
      )
      return this.snapshot()
    } catch (error) {
      discovery?.close()
      room?.disband()
      if (server) await closeServer(server).catch(() => {})
      this.reset()
      this.state = 'standalone'
      this.emitStatus()
      throw error
    }
  }

  kick(memberId) {
    if (!this.room) return { status: 404, body: errorBody('room_not_found', '阵不存在或已解散') }
    return this.room.kick(memberId)
  }

  // ── 任务板落盘 ──────────────────────────────────────────

  /**
   * 开阵时检查上一次留下的任务板：有未完成任务就**归档**，不自动带进新阵。
   * 用户在新阵里决定「继续」还是「丢弃」，避免不同阵的任务混在一起。
   */
  detectPreviousBoard() {
    if (!this.boardFile || !this.room) return
    let raw
    try {
      raw = readFileSync(this.boardFile, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger(`[lan] 读取任务板失败：${error.message}`)
      return
    }

    let state
    try {
      state = JSON.parse(raw)
    } catch (error) {
      this.logger(`[lan] 任务板存档损坏，已忽略：${error.message}`)
      return
    }
    const tickets = Array.isArray(state?.tickets) ? state.tickets : []
    if (state?.version !== 1 || tickets.length === 0) return

    try {
      mkdirSync(this.boardArchiveDir, { recursive: true })
      const stamp = String(state.saved_at ?? new Date().toISOString()).replace(/[^0-9A-Za-z]/g, '-')
      let archive = join(this.boardArchiveDir, `board-${stamp}.json`)
      let suffix = 1
      while (existsSync(archive)) archive = join(this.boardArchiveDir, `board-${stamp}-${suffix++}.json`)
      renameSync(this.boardFile, archive)
      this.pendingBoardRestore = {
        file: archive,
        name: typeof state.room?.name === 'string' ? state.room.name : '',
        savedAt: state.saved_at ?? null,
        count: tickets.length,
      }
      this.logger(`[lan] 上次有 ${tickets.length} 个未完成任务，已归档：${archive}`)
    } catch (error) {
      this.logger(`[lan] 归档上次任务板失败：${error.message}`)
    }
  }

  /** 用户决定是否把归档的任务接进当前阵。 */
  restoreArchivedBoard({ accept = false } = {}) {
    const pending = this.pendingBoardRestore
    if (!pending) return { status: 409, body: errorBody('no_pending_restore', '没有可恢复的任务板') }
    const room = this.room
    if (!room) return { status: 409, body: errorBody('room_not_found', '阵不存在或已解散') }

    this.pendingBoardRestore = null
    if (!accept) {
      // 丢弃只是不再引用；归档文件保留，方便手动找回。
      this.flushBoardSave(room)
      return { status: 200, body: { ok: true, restored: 0, archive: pending.file } }
    }

    let count = 0
    try {
      const state = JSON.parse(readFileSync(pending.file, 'utf8'))
      count = room.tasks.importState(state)
    } catch (error) {
      this.logger(`[lan] 恢复任务板失败：${error.message}`)
      return { status: 500, body: errorBody('restore_failed', `恢复任务板失败：${error.message}`) }
    }
    this.flushBoardSave(room)
    return { status: 200, body: { ok: true, restored: count, archive: pending.file } }
  }

  /** 导出当前任务板快照（跨阵接回用）。 */
  exportBoard() {
    if (!this.room) return null
    return this.room.tasks.exportState({ roomName: this.room.name })
  }

  /** 导入另一阵的任务板快照；返回接回条数。 */
  importBoard(state, { strategy = 'skip' } = {}) {
    if (!this.room) throw new Error('阵不存在或已解散')
    const result = this.room.tasks.importExternalState(state, { strategy })
    this.scheduleBoardSave()
    return result
  }

  scheduleBoardSave() {
    if (!this.boardFile || this.boardSaveTimer) return
    this.boardSaveTimer = setTimeout(() => {
      this.boardSaveTimer = null
      this.flushBoardSave(this.room)
    }, 300)
    this.boardSaveTimer.unref?.()
  }

  /** 原子写：先落临时文件再 rename，避免半个 JSON 留在盘上。 */
  flushBoardSave(room = this.room) {
    if (!this.boardFile) return
    if (this.boardSaveTimer) {
      clearTimeout(this.boardSaveTimer)
      this.boardSaveTimer = null
    }
    if (!room) return
    try {
      mkdirSync(dirname(this.boardFile), { recursive: true })
      const temp = `${this.boardFile}.tmp`
      writeFileSync(temp, JSON.stringify(room.tasks.exportState({ roomName: room.name }), null, 2), 'utf8')
      renameSync(temp, this.boardFile)
    } catch (error) {
      this.logger(`[lan] 写入任务板失败：${error.message}`)
    }
  }

  /**
   * 价格表（每 token 价）：`<userData>/lan-prices.json`
   * `{"version":1,"currency":"CNY","prices":[{"provider","model","input","output","cache_read"?}]}`
   * 没有条目时按「未计价」处理，不猜价格。
   */
  readPrices() {
    if (!this.priceFile) return { table: null, currency: null }
    let raw
    try {
      raw = readFileSync(this.priceFile, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger(`[lan] 读取价格表失败：${error.message}`)
      return { table: null, currency: null }
    }
    try {
      const state = JSON.parse(raw)
      if (state?.version !== 1 || !Array.isArray(state.prices)) return { table: null, currency: null }
      const table = new Map()
      for (const entry of state.prices) {
        if (!entry?.provider || !entry?.model) continue
        if (!Number.isFinite(entry.input) || !Number.isFinite(entry.output)) continue
        table.set(`${entry.provider}/${entry.model}`, {
          input: entry.input,
          output: entry.output,
          cache_read: Number.isFinite(entry.cache_read) ? entry.cache_read : null,
        })
      }
      const currency = typeof state.currency === 'string' ? state.currency : null
      this.logger(`[lan] 已载入 ${table.size} 条价格`)
      return { table, currency }
    } catch (error) {
      this.logger(`[lan] 价格表损坏，已忽略：${error.message}`)
      return { table: null, currency: null }
    }
  }

  // ── 功德账本 ────────────────────────────────────────────

  loadMerit() {
    if (!this.meritFile || !this.room) return 0
    let raw
    try {
      raw = readFileSync(this.meritFile, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger(`[lan] 读取功德账本失败：${error.message}`)
      return 0
    }
    try {
      const state = JSON.parse(raw)
      if (state?.version !== 1) return 0
      const count = this.room.tasks.loadMerit(state.records)
      if (count > 0) this.logger(`[lan] 已载入 ${count} 条功德记录`)
      return count
    } catch (error) {
      this.logger(`[lan] 功德账本损坏，已忽略：${error.message}`)
      return 0
    }
  }

  scheduleMeritSave() {
    if (!this.meritFile || this.meritSaveTimer) return
    this.meritSaveTimer = setTimeout(() => {
      this.meritSaveTimer = null
      this.flushMeritSave(this.room)
    }, 300)
    this.meritSaveTimer.unref?.()
  }

  flushMeritSave(room = this.room) {
    if (!this.meritFile) return
    if (this.meritSaveTimer) {
      clearTimeout(this.meritSaveTimer)
      this.meritSaveTimer = null
    }
    if (this.historySaveTimer) {
      clearTimeout(this.historySaveTimer)
      this.historySaveTimer = null
    }
    if (!room) return
    try {
      mkdirSync(dirname(this.meritFile), { recursive: true })
      const temp = `${this.meritFile}.tmp`
      writeFileSync(
        temp,
        JSON.stringify({ version: 1, saved_at: new Date().toISOString(), records: room.tasks.meritRecords }, null, 2),
        'utf8',
      )
      renameSync(temp, this.meritFile)
    } catch (error) {
      this.logger(`[lan] 写入功德账本失败：${error.message}`)
    }
  }

  // ── 任务历史 ────────────────────────────────────────────

  loadHistory() {
    if (!this.historyFile || !this.room) return 0
    let raw
    try {
      raw = readFileSync(this.historyFile, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger(`[lan] 读取任务历史失败：${error.message}`)
      return 0
    }
    try {
      const state = JSON.parse(raw)
      if (state?.version !== 1) return 0
      return this.room.tasks.loadHistory(state.records)
    } catch (error) {
      this.logger(`[lan] 任务历史损坏，已忽略：${error.message}`)
      return 0
    }
  }

  scheduleHistorySave() {
    if (!this.historyFile || this.historySaveTimer) return
    this.historySaveTimer = setTimeout(() => {
      this.historySaveTimer = null
      this.flushHistorySave(this.room)
    }, 300)
    this.historySaveTimer.unref?.()
  }

  flushHistorySave(room = this.room) {
    if (!this.historyFile) return
    if (this.historySaveTimer) {
      clearTimeout(this.historySaveTimer)
      this.historySaveTimer = null
    }
    if (!room) return
    try {
      mkdirSync(dirname(this.historyFile), { recursive: true })
      const temp = `${this.historyFile}.tmp`
      writeFileSync(
        temp,
        JSON.stringify({ version: 1, saved_at: new Date().toISOString(), records: room.tasks.historyRecords }, null, 2),
        'utf8',
      )
      renameSync(temp, this.historyFile)
    } catch (error) {
      this.logger(`[lan] 写入任务历史失败：${error.message}`)
    }
  }

  /** 终态任务与回禀，用于复盘。 */
  history(options = {}) {
    const room = this.room
    if (!room) return { status: 409, body: errorBody('room_not_found', '阵不存在或已解散') }
    return { status: 200, body: { ok: true, history: room.tasks.history({ limit: options.limit }) } }
  }

  /** 观星台/功德殿读取：最近记录 + 按仙徒汇总。 */
  merit(options = {}) {
    const room = this.room
    if (!room) return { status: 409, body: errorBody('room_not_found', '阵不存在或已解散') }
    return { status: 200, body: { ok: true, merit: room.tasks.merit({ limit: options.limit }) } }
  }

  /** 任务板操作统一收口：未开阵返回 409，领域错误按 BoardError 的状态码回给调用方。 */
  taskAction(run) {
    const room = this.room
    if (!room) return { status: 409, body: errorBody('room_not_found', '阵不存在或已解散') }
    try {
      return { status: 200, body: { ok: true, ...run(room.tasks) } }
    } catch (error) {
      if (error instanceof BoardError) {
        return {
          status: error.status,
          body: {
            ok: false,
            error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
          },
        }
      }
      throw error
    }
  }

  board() {
    const room = this.room
    if (!room) return { status: 409, body: errorBody('room_not_found', '阵不存在或已解散') }
    return { status: 200, body: { ok: true, board: { room_id: room.roomId, ...room.tasks.snapshot() } } }
  }

  createTask(input) {
    return this.taskAction((tasks) => tasks.create(input))
  }

  cancelTask(ticketId, options = {}) {
    return this.taskAction((tasks) => tasks.cancel(ticketId, { reason: options.reason }))
  }

  verifyTask(ticketId, options = {}) {
    return this.taskAction((tasks) =>
      tasks.verify(ticketId, {
        decision: options.decision,
        note: options.note,
        expectedRevision: options.expectedRevision,
      }),
    )
  }

  authorizeTask(ticketId, options = {}) {
    return this.taskAction((tasks) =>
      tasks.authorize(ticketId, { allow: options.allow === true, note: options.note }),
    )
  }

  decideApproval(ticketId, approvalId, options = {}) {
    return this.taskAction((tasks) =>
      tasks.decideApproval(ticketId, approvalId, { allow: options.allow === true, note: options.note }),
    )
  }

  taskReports(ticketId) {
    return this.taskAction((tasks) => ({ reports: tasks.reportsForTicket(ticketId) }))
  }

  async disband() {
    return await this.stop()
  }

  async stop() {
    if (this.stopPromise) return this.stopPromise
    if (this.state === 'standalone') return this.snapshot()
    this.stopPromise = this.shutdown()
    try {
      return await this.stopPromise
    } finally {
      this.stopPromise = null
    }
  }

  async shutdown() {
    this.state = 'stopping'
    const room = this.room
    const server = this.server
    this.room = null
    this.server = null

    this.flushBoardSave(room)
    this.flushMeritSave(room)
    this.flushHistorySave(room)
    room?.disband()
    this.discovery?.close()
    this.discovery = null
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer)
      this.expiryTimer = null
    }
    if (server) await closeServer(server)

    this.hostToken = null
    this.httpPort = 0
    this.discoveryInfo = null
    this.state = 'standalone'
    this.emitStatus()
    this.logger('[lan] 散阵完成')
    return this.snapshot()
  }

  reset() {
    this.pendingBoardRestore = null
    if (this.meritSaveTimer) {
      clearTimeout(this.meritSaveTimer)
      this.meritSaveTimer = null
    }
    if (this.historySaveTimer) {
      clearTimeout(this.historySaveTimer)
      this.historySaveTimer = null
    }
    if (this.boardSaveTimer) {
      clearTimeout(this.boardSaveTimer)
      this.boardSaveTimer = null
    }
    this.room = null
    this.server = null
    this.discovery = null
    this.discoveryInfo = null
    this.hostToken = null
    this.httpPort = 0
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer)
      this.expiryTimer = null
    }
  }

  onRoomDisbanded() {
    if (this.state !== 'hosting') return
    this.state = 'stopping'
    this.emitStatus()
    // 让 disband 的 HTTP 响应先写回客户端，再关闭监听
    const timer = setTimeout(() => {
      this.stop().catch((error) => this.logger(`[lan] 散阵清理失败：${error.message}`))
    }, 150)
    timer.unref?.()
  }
}

export { Room } from './room.js'
export { DiscoveryService } from './discovery.js'
export { TaskBoard, BoardError } from './taskboard.js'
