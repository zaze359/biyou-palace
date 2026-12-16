/**
 * 品牌壳渲染层：顶栏、dsh 启动状态、联阵页。
 *
 * 对话页由主进程用 WebContentsView 承载；切到「联阵」时隐藏该视图，
 * 让壳自己的联阵页占用主区。这里不 iframe、不往 dsh 页面注入脚本。
 */
// 壳是唯一没有构建步骤的渲染层：留一份最后一次异常，冒烟可以直接读它。
window.addEventListener("error", (event) => {
  window.__biyouLastError = String(event.error?.stack || event.message || "unknown error");
});
window.addEventListener("unhandledrejection", (event) => {
  window.__biyouLastError = String(event.reason?.stack || event.reason || "unhandled rejection");
});

const api = window.biyou

const els = {
  chrome: document.getElementById('chrome'),
  statusPill: document.getElementById('status-pill'),
  statusText: document.getElementById('status-text'),
  lanPill: document.getElementById('lan-pill'),
  lanText: document.getElementById('lan-text'),
  restart: document.getElementById('btn-restart'),
  logs: document.getElementById('btn-logs'),
  retry: document.getElementById('btn-retry'),
  openLogs: document.getElementById('btn-open-logs'),
  panels: {
    starting: document.getElementById('state-starting'),
    failed: document.getElementById('state-failed'),
    ready: document.getElementById('state-ready'),
    lan: document.getElementById('state-lan'),
    chat: document.getElementById('state-chat'),
  },
  failedMessage: document.getElementById('failed-message'),
  failedTail: document.getElementById('failed-tail'),
  bootMeta: document.getElementById('boot-meta'),
  steps: Array.from(document.querySelectorAll('.steps li')),
  toast: document.getElementById('toast'),

  lanBadge: document.getElementById('lan-badge'),
  lanForm: document.getElementById('lan-form'),
  lanName: document.getElementById('lan-name'),
  lanCapacity: document.getElementById('lan-capacity'),
  lanPasscode: document.getElementById('lan-passcode'),
  lanPasscodeField: document.getElementById('lan-passcode-field'),
  lanOpen: document.getElementById('lan-open'),
  lanError: document.getElementById('lan-error'),
  lanHosting: document.getElementById('lan-hosting'),
  lanRoomName: document.getElementById('lan-room-name'),
  lanRoomMode: document.getElementById('lan-room-mode'),
  lanRoomPlayers: document.getElementById('lan-room-players'),
  lanRoomPort: document.getElementById('lan-room-port'),
  lanRoomDiscovery: document.getElementById('lan-room-discovery'),
  lanMembers: document.getElementById('lan-members'),
  lanMembersCount: document.getElementById('lan-members-count'),
  lanEmpty: document.getElementById('lan-empty'),
  lanExport: document.getElementById('lan-export'),
  lanImport: document.getElementById('lan-import'),
  lanRefresh: document.getElementById('lan-refresh'),
  lanDisband: document.getElementById('lan-disband'),
  memberBadge: document.getElementById('member-badge'),
  memberIdle: document.getElementById('member-idle'),
  memberDiscover: document.getElementById('member-discover'),
  memberRooms: document.getElementById('member-rooms'),
  memberRoomsEmpty: document.getElementById('member-rooms-empty'),
  memberJoined: document.getElementById('member-joined'),
  memberRoomName: document.getElementById('member-room-name'),
  memberHost: document.getElementById('member-host'),
  memberRole: document.getElementById('member-role'),
  memberRunning: document.getElementById('member-running'),
  memberError: document.getElementById('member-error'),
  chatNew: document.getElementById('chat-new'),
  chatList: document.getElementById('chat-list'),
  chatCount: document.getElementById('chat-count'),
  chatEmpty: document.getElementById('chat-empty'),
  chatTitle: document.getElementById('chat-title'),
  chatLog: document.getElementById('chat-log'),
  chatApproval: document.getElementById('chat-approval'),
  chatApprovalText: document.getElementById('chat-approval-text'),
  chatAllow: document.getElementById('chat-allow'),
  chatDeny: document.getElementById('chat-deny'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  chatSend: document.getElementById('chat-send'),
  chatCancel: document.getElementById('chat-cancel'),
  memberLeave: document.getElementById('member-leave'),
  memberReviews: document.getElementById('member-reviews'),
  memberReviewsCount: document.getElementById('member-reviews-count'),
  memberReviewList: document.getElementById('member-review-list'),
}

const STATUS_TEXT = {
  starting: '启动中',
  ready: '就绪',
  failed: '启动失败',
  stopped: '已停止',
}

let toastTimer = null
// 默认落在自己的会话页；dsh Web 作为控制台保留（观星台还在里面）。
let currentView = 'chat'
let lastDshStatus = null
let lanSnapshot = null
let memberStatus = null
let discoveredRooms = []

function toast(message) {
  els.toast.textContent = message
  els.toast.classList.add('is-visible')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => els.toast.classList.remove('is-visible'), 2200)
}

function showPanel(name) {
  for (const [key, node] of Object.entries(els.panels)) {
    node.classList.toggle('is-hidden', key !== name)
  }
}

function setSteps(activeStep) {
  const order = ['profile', 'runtime', 'ui']
  const activeIndex = order.indexOf(activeStep)
  for (const item of els.steps) {
    const index = order.indexOf(item.dataset.step)
    item.classList.toggle('is-done', activeIndex > index || activeStep === 'done')
    item.classList.toggle('is-active', index === activeIndex)
  }
}

// ---------------------------------------------------------------- dsh 状态

function renderDsh(status) {
  if (!status) return
  lastDshStatus = status
  const state = status.state ?? 'starting'
  els.statusPill.dataset.state = state
  els.statusText.textContent = STATUS_TEXT[state] ?? state
  els.restart.disabled = state === 'starting'

  // 只有「控制台」在前台时才由 dsh 状态接管主区；会话/联阵页不受影响。
  if (currentView !== 'dialog') return

  if (state === 'starting') {
    showPanel('starting')
    setSteps('runtime')
    const bits = []
    if (status.node) bits.push(`Node ${status.node}`)
    bits.push(`profile ${status.profile ?? 'biyou'}`)
    els.bootMeta.textContent = bits.join(' · ')
    return
  }

  if (state === 'ready') {
    setSteps('done')
    showPanel('ready')
    const bits = [`Node ${status.node ?? '?'}`, `pid ${status.pid ?? '?'}`]
    if (status.url) bits.push(new URL(status.url).host)
    els.bootMeta.textContent = bits.join(' · ')
    return
  }

  if (state === 'failed') {
    showPanel('failed')
    setSteps('runtime')
    // S7：自动恢复中的 FAILED 是暂态，显示恢复提示而不是错误堆栈
    if (status.recovering) {
      els.failedMessage.textContent = status.error ?? 'dsh 意外退出，正在恢复…'
      els.failedTail.classList.add('is-hidden')
      els.restart.disabled = true
      return
    }
    els.failedMessage.textContent = status.error ?? '未知错误'
    els.failedTail.textContent = (status.tail ?? []).slice(-12).join('\n') || '（无输出，详见 dsh.log）'
    els.failedTail.classList.toggle('is-hidden', !(status.tail ?? []).length)
    return
  }

  showPanel('starting')
  setSteps('profile')
}

// ---------------------------------------------------------------- 联阵

function showLanError(message) {
  els.lanError.textContent = message ?? ''
  els.lanError.classList.toggle('is-hidden', !message)
}

function syncLanMode() {
  const mode = document.querySelector('input[name="lan-mode"]:checked')?.value ?? 'open'
  els.lanPasscodeField.hidden = mode !== 'closed'
}

function lanOptions() {
  const name = els.lanName.value.trim()
  if (!name) throw new Error('请填写阵名')
  const mode = document.querySelector('input[name="lan-mode"]:checked')?.value ?? 'open'
  const capacity = Number(els.lanCapacity.value)
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64) {
    throw new Error('容量需为 1-64 的整数')
  }
  const options = { name, mode, capacity }
  if (mode === 'closed') {
    const passcode = els.lanPasscode.value
    if (passcode.length < 4 || passcode.length > 64) throw new Error('阵符需为 4-64 个字符')
    options.passcode = passcode
  }
  return options
}

function renderMembers(members) {
  els.lanMembers.replaceChildren()
  els.lanMembersCount.textContent = `${members.length} 人`
  els.lanEmpty.classList.toggle('is-hidden', members.length > 0)

  for (const member of members) {
    const item = document.createElement('li')
    item.className = 'lan-member'

    const main = document.createElement('div')
    main.className = 'lan-member-main'
    const name = document.createElement('strong')
    name.textContent = member.name || member.member_id
    const meta = document.createElement('span')
    meta.className = 'lan-member-meta'
    const role = member.role === 'inner' ? '内门' : '外门'
    meta.textContent = `${member.platform || '未知平台'} · ${role} · ${member.device_id ?? ''}`
    main.append(name, meta)

    const status = document.createElement('span')
    status.className = 'lan-member-status'
    status.dataset.status = member.status ?? 'active'
    status.textContent = member.status === 'offline' ? '离线' : '在线'

    const kick = document.createElement('button')
    kick.type = 'button'
    kick.className = 'text-button'
    kick.dataset.kick = member.member_id
    kick.textContent = '移出'

    item.append(main, status, kick)
    els.lanMembers.append(item)
  }
}

function showMemberError(message) {
  els.memberError.textContent = message ?? ''
  els.memberError.classList.toggle('is-hidden', !message)
}

function renderRooms(rooms) {
  discoveredRooms = rooms
  els.memberRooms.replaceChildren()
  els.memberRoomsEmpty.classList.toggle('is-hidden', rooms.length > 0)
  for (const room of rooms) {
    const item = document.createElement('li')
    item.className = 'lan-room-item'

    const main = document.createElement('div')
    main.className = 'lan-room-main'
    const name = document.createElement('strong')
    name.textContent = room.name || room.roomId
    const meta = document.createElement('span')
    meta.className = 'lan-room-meta'
    const secure = room.mode === 'closed' ? '闭阵' : '开放阵'
    meta.textContent = `${room.host || '未知阵主'} · ${room.players}/${room.capacity} · ${secure}`
    main.append(name, meta)

    const join = document.createElement('button')
    join.type = 'button'
    join.className = 'ghost'
    join.dataset.roomId = room.roomId
    join.textContent = '入阵'

    item.append(main, join)
    els.memberRooms.append(item)
  }
}

function renderMember(status) {
  memberStatus = status
  if (!status) return
  const joined = Boolean(status.joined)
  els.memberBadge.textContent = joined ? '已入阵' : '未入阵'
  els.memberBadge.classList.toggle('is-ok', joined)
  els.memberIdle.classList.toggle('is-hidden', joined)
  els.memberJoined.classList.toggle('is-hidden', !joined)
  if (!joined) {
    els.memberRooms.replaceChildren()
    els.memberRoomsEmpty.classList.add('is-hidden')
    return
  }
  els.memberRoomName.textContent = status.room_name || status.room_id || '—'
  els.memberHost.textContent = status.host || '—'
  els.memberRole.textContent = status.role === 'inner' ? '内门仙徒' : '外门仙徒'
  renderMemberReviews(status.pending_reviews ?? [])
  const running = status.running ?? []
  els.memberRunning.textContent = running.length
    ? `${running.length} 个任务：${running.map((item) => item.title || item.ticket_id).join('、')}`
    : '空闲'
  showMemberError(status.last_error ?? '')
}

function renderMemberReviews(reviews) {
  const show = reviews.length > 0
  els.memberReviews.classList.toggle('is-hidden', !show)
  els.memberReviewsCount.textContent = show ? `${reviews.length} 个` : ''
  els.memberReviewList.replaceChildren()
  for (const review of reviews) {
    const item = document.createElement('li')
    item.className = 'lan-review'

    const main = document.createElement('div')
    main.className = 'lan-review-main'
    const title = document.createElement('strong')
    title.textContent = review.title || review.ticket_id
    const meta = document.createElement('span')
    meta.className = 'lan-member-meta'
    meta.textContent = `品阶 ${review.tier ?? '?'} · ${review.risk ?? ''} · #${String(review.ticket_id).slice(-6)}`
    main.append(title, meta)

    const actions = document.createElement('div')
    actions.className = 'lan-review-actions'
    for (const [label, decision, className] of [
      ['复核通过', 'accept', 'primary'],
      ['驳回', 'reject', 'ghost'],
    ]) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = className
      button.dataset.reviewTicket = review.ticket_id
      button.dataset.reviewDecision = decision
      button.textContent = label
      actions.append(button)
    }

    item.append(main, actions)
    els.memberReviewList.append(item)
  }
}

function renderLan(snapshot) {
  if (!snapshot) return
  lanSnapshot = snapshot
  const state = snapshot.state ?? 'standalone'
  const hosting = state === 'hosting' && Boolean(snapshot.room)
  const players = snapshot.room?.players ?? 0

  els.lanPill.dataset.state = hosting ? 'hosting' : state
  els.lanText.textContent = hosting
    ? `阵眼 · ${players} 人`
    : state === 'starting'
      ? '开阵中'
      : state === 'stopping'
        ? '散阵中'
        : '单机'
  els.lanBadge.textContent = hosting ? '阵眼' : state === 'starting' ? '开阵中' : state === 'stopping' ? '散阵中' : '单机'
  els.lanBadge.classList.toggle('is-ok', hosting)

  els.lanForm.classList.toggle('is-hidden', hosting)
  els.lanHosting.classList.toggle('is-hidden', !hosting)
  els.lanOpen.disabled = state !== 'standalone'
  if (!hosting) return

  const room = snapshot.room
  els.lanRoomName.textContent = room.name
  els.lanRoomMode.textContent = room.mode === 'closed' ? '闭阵' : '开放阵'
  els.lanRoomPlayers.textContent = `${room.players} / ${room.capacity}`
  els.lanRoomPort.textContent = `:${snapshot.endpoints?.http_port ?? '—'}`
  const discovery = snapshot.discovery
  els.lanRoomDiscovery.textContent = discovery?.ok
    ? `UDP :${discovery.port}`
    : discovery?.enabled
      ? '不可用'
      : '已关闭'
  renderMembers(snapshot.members ?? [])
}

async function refreshLan() {
  if (!api?.lan) return
  try {
    renderLan(await api.lan.status())
  } catch (error) {
    showLanError(`读取联阵状态失败：${error.message}`)
  }
}

// ---------------------------------------------------------------- 会话

let chatSessions = []
let chatId = null
let chatApproval = null
let chatRefreshTimer = null

async function loadChat() {
  if (!api?.session) return
  try {
    chatSessions = (await api.session.list()) ?? []
  } catch (error) {
    toast(`读取会话失败：${error.message}`)
    return
  }
  els.chatCount.textContent = `${chatSessions.length} 个`
  els.chatEmpty.classList.toggle('is-hidden', chatSessions.length > 0)
  renderChatList()
  if (chatSessions.length === 0) {
    chatId = null
    els.chatTitle.textContent = '未选择会话'
    els.chatLog.replaceChildren()
    return
  }
  if (!chatId) await selectChat(chatSessions[0].session_id)
}

function renderChatList() {
  els.chatList.replaceChildren()
  for (const session of chatSessions) {
    const item = document.createElement('li')
    item.className = 'chat-item'
    item.dataset.active = session.session_id === chatId ? 'true' : 'false'
    const name = document.createElement('strong')
    name.textContent = session.title || '未命名'
    const meta = document.createElement('span')
    meta.className = 'lan-member-meta'
    meta.textContent = `${session.messages} 条 · ${session.closed ? '历史' : '可继续'}`
    item.append(name, meta)
    item.addEventListener('click', () => void selectChat(session.session_id))
    els.chatList.append(item)
  }
}

async function selectChat(sessionId) {
  if (!api?.session) return
  const session = await api.session.history(sessionId)
  if (!session) return
  chatId = sessionId
  chatApproval = null
  els.chatApproval.classList.add('is-hidden')
  els.chatTitle.textContent = `${session.title || '会话'}${session.closed ? '（历史，只读）' : ''}`
  renderChatLog(session.messages ?? [])
  renderChatList()
}

function renderChatLog(messages) {
  els.chatLog.replaceChildren()
  for (const message of messages) {
    const row = document.createElement('div')
    row.className = 'chat-msg'
    row.dataset.role = message.role
    const who = document.createElement('span')
    who.className = 'chat-who'
    who.textContent =
      message.role === 'user' ? '我' : message.role === 'assistant' ? 'agent' : message.role === 'tool' ? '工具' : '审批'
    const text = document.createElement('div')
    text.className = 'chat-text'
    text.textContent = message.text || '…'
    row.append(who, text)
    els.chatLog.append(row)
  }
  els.chatLog.scrollTop = els.chatLog.scrollHeight
}

async function refreshChatNow() {
  if (!chatId || !api?.session) return
  const session = await api.session.history(chatId)
  if (session) renderChatLog(session.messages ?? [])
}

function scheduleChatRefresh() {
  if (chatRefreshTimer) return
  chatRefreshTimer = setTimeout(() => {
    chatRefreshTimer = null
    void refreshChatNow()
  }, 120)
}

async function decideChat(allow) {
  if (!chatId || !chatApproval || !api?.session) return
  const approvalId = chatApproval.approval_id
  chatApproval = null
  els.chatApproval.classList.add('is-hidden')
  await api.session.decide(chatId, approvalId, allow)
  scheduleChatRefresh()
}

if (api?.session) {
  api.session.onEvent(({ type, payload }) => {
    if (type === 'session.created') {
      void loadChat()
      return
    }
    if (payload?.session_id !== chatId) return
    if (type === 'session.update') scheduleChatRefresh()
    else if (type === 'session.approval') {
      chatApproval = payload.approval
      els.chatApprovalText.textContent = `${payload.approval.tool || '工具'}：${payload.approval.reason || ''}`
      els.chatApproval.classList.remove('is-hidden')
    } else if (type === 'session.approval_decided') {
      chatApproval = null
      els.chatApproval.classList.add('is-hidden')
      scheduleChatRefresh()
    }
  })
}

els.chatNew.addEventListener('click', async () => {
  if (!api?.session) return
  const created = await api.session.create({ title: `会话 ${chatSessions.length + 1}` })
  if (!created?.session_id) {
    toast(created?.error ?? '创建会话失败')
    return
  }
  await loadChat()
  await selectChat(created.session_id)
})

els.chatForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const text = els.chatInput.value.trim()
  if (!text || !api?.session) return
  if (!chatId) {
    const created = await api.session.create({ title: text.slice(0, 20) })
    if (!created?.session_id) {
      toast(created?.error ?? '创建会话失败')
      return
    }
    await loadChat()
    await selectChat(created.session_id)
  }
  els.chatInput.value = ''
  els.chatSend.disabled = true
  try {
    const result = await api.session.send(chatId, text)
    if (result?.ok === false) toast(result.error ?? '发送失败')
    await refreshChatNow()
  } finally {
    els.chatSend.disabled = false
    void loadChat()
  }
})

els.chatAllow.addEventListener('click', () => void decideChat(true))
els.chatDeny.addEventListener('click', () => void decideChat(false))
els.chatCancel.addEventListener('click', async () => {
  if (chatId && api?.session) await api.session.cancel(chatId)
})

function activateView(view) {
  currentView = view
  for (const item of document.querySelectorAll('.nav-item')) {
    item.classList.toggle('is-active', item.dataset.entry === view)
  }
  if (view === 'chat') {
    api?.shell.setDshVisible(false)
    showPanel('chat')
    void loadChat()
    return
  }
  if (view === 'lan') {
    api?.shell.setDshVisible(false)
    showPanel('lan')
    if (lanSnapshot) renderLan(lanSnapshot)
    else refreshLan()
    return
  }
  api?.shell.setDshVisible(true)
  if (lastDshStatus) renderDsh(lastDshStatus)
  else showPanel('starting')
}

// ---------------------------------------------------------------- 启动

async function bootstrap() {
  if (!api) {
    showPanel('failed')
    els.failedMessage.textContent = '未注入 preload 桥接，页面可能被直接打开了。'
    return
  }

  document.body.classList.add(`platform-${api.platform}`)

  const info = await api.app.info()
  if (info) {
    els.bootMeta.textContent = `Electron ${info.versions.electron} · 壳 Node ${info.versions.node} · dsh ${info.pinned.dsh}`
    // 顶栏左上角留空：不显示品牌与版本号（macOS 原生标题栏为 hiddenInset，也不显示标题）
  }

  renderDsh(await api.dsh.status())
  api.dsh.onStatus(renderDsh)

  if (api.member) {
    api.member.onStatus(renderMember)
    try {
      renderMember(await api.member.status())
    } catch (error) {
      toast(`读取入阵状态失败：${error.message}`)
    }
  }

  if (api.lan) {
    api.lan.onStatus(renderLan)
    try {
      renderLan(await api.lan.status())
    } catch (error) {
      toast(`读取联阵状态失败：${error.message}`)
    }
  }
  syncLanMode()
  activateView(currentView)
}

// 顶栏高度交给主进程，dsh 视图据此让位（拖动/缩放/全屏都会重算）
function reportChromeHeight() {
  const height = Math.round(els.chrome.getBoundingClientRect().height)
  api?.shell.setChromeHeight(height)
}

new ResizeObserver(reportChromeHeight).observe(els.chrome)
reportChromeHeight()

// ---------------------------------------------------------------- 交互

els.restart.addEventListener('click', async () => {
  toast('正在重启 dsh 运行时…')
  const status = await api.dsh.restart()
  if (status) renderDsh(status)
})

els.logs.addEventListener('click', () => api.shell.openLogs())
els.openLogs.addEventListener('click', () => api.shell.openLogs())

els.retry.addEventListener('click', async () => {
  showPanel('starting')
  setSteps('runtime')
  const status = await api.dsh.restart()
  if (status) renderDsh(status)
})

// 壳导航只承载客户端本体入口（对话 = dsh 视图、联阵 = 联阵页）。
// 业务面板（观星台/功德殿/藏经阁）按归属标准归 dsh 插件 slot，不在这里开导航位；
// 出现未知 entry 直接忽略，不再弹「后置阶段交付」占位提示。
for (const item of document.querySelectorAll('.nav-item')) {
  item.addEventListener('click', () => {
    const entry = item.dataset.entry
    if (entry === 'dialog' || entry === 'lan' || entry === 'chat') activateView(entry)
  })
}

for (const radio of document.querySelectorAll('input[name="lan-mode"]')) {
  radio.addEventListener('change', syncLanMode)
}

els.lanForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!api?.lan) {
    showLanError('联阵接口未就绪')
    return
  }
  showLanError('')
  els.lanOpen.disabled = true
  try {
    const result = await api.lan.open(lanOptions())
    if (result?.ok === false) {
      showLanError(result.error?.message ?? '开阵失败')
      return
    }
    renderLan(result)
    toast('已开阵')
  } catch (error) {
    showLanError(error.message)
  } finally {
    els.lanOpen.disabled = lanSnapshot?.state !== 'standalone'
  }
})

els.lanExport.addEventListener('click', async () => {
  const result = await api.board.exportFile()
  if (result?.ok) toast(`已导出 ${result.tickets} 个任务`)
  else if (result && !result.canceled) toast(result.error ?? '导出失败')
})

els.lanImport.addEventListener('click', async () => {
  const result = await api.board.importFile()
  if (result?.ok) {
    const extra = []
    if (result.skipped?.length) extra.push(`跳过 ${result.skipped.length}`)
    if (result.conflicts?.length) extra.push(`冲突 ${result.conflicts.length}`)
    toast(`已接回 ${result.restored} 个任务${extra.length ? `（${extra.join("，")}）` : ""}`)
    renderLan(await api.lan.status())
  } else if (result && !result.canceled) {
    toast(result.error ?? '导入失败')
  }
})

els.lanRefresh.addEventListener('click', () => void refreshLan())

els.lanDisband.addEventListener('click', async () => {
  if (!api?.lan) return
  if (!window.confirm('确定散阵？所有仙徒会回到单机。')) return
  try {
    renderLan(await api.lan.disband())
    toast('已散阵')
  } catch (error) {
    toast(`散阵失败：${error.message}`)
  }
})

els.lanMembers.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-kick]')
  if (!button || !api?.lan) return
  button.disabled = true
  try {
    const result = await api.lan.kick(button.dataset.kick)
    if (result?.status !== 200) toast(result?.error?.message ?? '移出失败')
    else toast('已移出')
    await refreshLan()
  } catch (error) {
    toast(`移出失败：${error.message}`)
    await refreshLan()
  }
})

els.memberDiscover.addEventListener('click', async () => {
  if (!api?.member) return
  els.memberDiscover.disabled = true
  showMemberError('')
  try {
    const result = await api.member.discover()
    if (result?.ok === false) {
      showMemberError(result.error?.message ?? '寻阵失败')
      return
    }
    renderRooms(result.rooms ?? [])
    if ((result.rooms ?? []).length === 0) toast('没有发现局域网里的阵')
  } catch (error) {
    showMemberError(error.message)
  } finally {
    els.memberDiscover.disabled = false
  }
})

els.memberRooms.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-room-id]')
  if (!button || !api?.member) return
  const room = discoveredRooms.find((item) => item.roomId === button.dataset.roomId)
  if (!room) return
  let passcode
  if (room.mode === 'closed') {
    passcode = window.prompt(`「${room.name || room.roomId}」是闭阵，请输入阵符`)
    if (passcode === null) return
  }
  button.disabled = true
  showMemberError('')
  try {
    const result = await api.member.join({
      host: room.address,
      port: room.port,
      roomId: room.roomId,
      passcode,
    })
    if (result?.ok === false) {
      showMemberError(result.error?.message ?? '入阵失败')
      return
    }
    renderMember(result)
    renderRooms([])
    toast('已入阵')
  } catch (error) {
    showMemberError(error.message)
  } finally {
    button.disabled = false
  }
})

els.memberReviewList.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-review-ticket]')
  if (!button || !api?.member) return
  button.disabled = true
  try {
    const result = await api.member.review(button.dataset.reviewTicket, button.dataset.reviewDecision)
    if (result?.ok === false) {
      showMemberError(result.error?.message ?? '复核失败')
    } else {
      toast(button.dataset.reviewDecision === 'accept' ? '已复核通过' : '已驳回')
    }
    renderMember(await api.member.status())
  } catch (error) {
    showMemberError(`复核失败：${error.message}`)
  } finally {
    button.disabled = false
  }
})

els.memberLeave.addEventListener('click', async () => {
  if (!api?.member) return
  try {
    renderMember(await api.member.leave())
    toast('已离阵')
  } catch (error) {
    showMemberError(`离阵失败：${error.message}`)
  }
})

// 双击顶栏空白处不应触发导航；hiddenInset 下系统已处理缩放，这里只挡住意外选择
els.chrome.addEventListener('dblclick', (event) => {
  if (event.target === els.chrome) event.preventDefault()
})

bootstrap().catch((error) => {
  window.__biyouBootError = String(error?.stack || error)
  if (currentView !== 'lan') showPanel('failed')
  els.failedMessage.textContent = `壳初始化失败：${error.message}`
})
