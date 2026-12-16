/**
 * preload：渲染层唯一的权力边界。
 *
 * sandbox: true + contextIsolation: true，这里的 API 是白名单，不暴露 ipcRenderer、
 * require、fs 等任何原始能力。后续 S3/S5 的主进程能力也按同样方式逐个开口子。
 * 注意：sandbox 下 preload 只能是 CommonJS。
 */
const { contextBridge, ipcRenderer } = require('electron')

const subscribe = (channel, callback) => {
  const handler = (_event, payload) => callback(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.off(channel, handler)
}

contextBridge.exposeInMainWorld('biyou', {
  platform: process.platform,

  app: {
    info: () => ipcRenderer.invoke('app:info'),
  },

  dsh: {
    status: () => ipcRenderer.invoke('dsh:status'),
    restart: () => ipcRenderer.invoke('dsh:restart'),
    logTail: () => ipcRenderer.invoke('dsh:log-tail'),
    onStatus: (callback) => subscribe('dsh:status', callback),
  },

  shell: {
    /** 告诉主进程品牌壳顶部占多高，dsh 视图据此让位 */
    setChromeHeight: (height) => ipcRenderer.send('shell:chrome-height', height),
    openLogs: () => ipcRenderer.invoke('shell:open-logs'),
    devtools: () => ipcRenderer.send('shell:devtools'),
    /** 切到联阵页时隐藏 dsh 视图，回对话页再显示 */
    setDshVisible: (visible) => ipcRenderer.send('shell:dsh-visible', visible),
  },

  lanTasks: {
    /** 观星台白名单动作：board/createTask/cancelTask/verifyTask/… */
    action: (action, args = {}) => ipcRenderer.invoke('lan:action', action, args),
  },
  session: {
    /** 会话列表（含历史） */
    list: () => ipcRenderer.invoke('session:list'),
    /** 新建会话：{ cwd?, title? } */
    create: (options = {}) => ipcRenderer.invoke('session:create', options),
    /** 读取单个会话（消息 + 用量） */
    history: (sessionId) => ipcRenderer.invoke('session:history', sessionId),
    /** 发送一条消息 */
    send: (sessionId, text) => ipcRenderer.invoke('session:send', { sessionId, text }),
    /** 审批：allow=true 允许一次 */
    decide: (sessionId, approvalId, allow) =>
      ipcRenderer.invoke('session:decide', { sessionId, approvalId, allow }),
    cancel: (sessionId) => ipcRenderer.invoke('session:cancel', sessionId),
    close: (sessionId) => ipcRenderer.invoke('session:close', sessionId),
    onEvent: (callback) => subscribe('session:event', callback),
  },
  board: {
    /** 导出当前任务板到用户选择的文件 */
    exportFile: () => ipcRenderer.invoke('board:export'),
    /** 从另一阵的快照接回任务 */
    importFile: () => ipcRenderer.invoke('board:import'),
  },
  lan: {
    status: () => ipcRenderer.invoke('lan:status'),
    /** options: { name, mode: 'open'|'closed', passcode, capacity } */
    open: (options) => ipcRenderer.invoke('lan:open', options),
    disband: () => ipcRenderer.invoke('lan:disband'),
    kick: (memberId) => ipcRenderer.invoke('lan:kick', memberId),
    onStatus: (callback) => subscribe('lan:status', callback),
  },

  /** 仙徒侧：入阵后在本地执行派差（dsh headless） */
  member: {
    status: () => ipcRenderer.invoke('member:status'),
    discover: () => ipcRenderer.invoke('member:discover'),
    join: (options) => ipcRenderer.invoke('member:join', options),
    leave: () => ipcRenderer.invoke('member:leave'),
    /** 作为护道复核人决定任务 */
    review: (ticketId, decision) => ipcRenderer.invoke('member:review', ticketId, decision),
    onStatus: (callback) => subscribe('member:status', callback),
  },
})
