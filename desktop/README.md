# 碧游宫桌面客户端

macOS / Windows 桌面客户端：**Electron 品牌壳 + dsh 运行时 + 本地模型 + 联阵服务**。
默认单机自闭环，不广播、不监听联阵；用户主动「开阵」后才进入联阵模式（S5）。

> 任务：`.trellis/tasks/11-21-desktop-client`（设计见同目录 `design.md` / `implement.md`）
> 命名一律按 `docs/naming.md`：阵眼、仙徒、观星台、功德殿、藏经阁、香火。

## 一、版本锁定

| 组件 | 版本 | 落地方式 |
|---|---|---|
| Node | **24.22.3** | `desktop/.node-version` + `.nvmrc`；`npm run node:bootstrap` 下载到 `desktop/.runtime/node` |
| Electron | **44.7.0** | `devDependencies.electron` 精确版本 |
| dsh | **0.2.2-rc.5** | `runtime/home/profiles/biyou/package.json` 精确版本 |

三处必须一致，`npm run check` 会交叉校验 `package.json` / `.node-version` /
`electron/versions.js` / profile 清单，任何一处漂移都会直接报错。

为什么还要单独下载 Node：dsh 的 `engines` 要求 `>=24.9.0`，而 Electron 44.7.0 内置的
Node 是 24.21.0——能用，但不是锁定版本。所以约定：

1. 有 `.runtime/node` → 用它（**唯一真正锁定版本的路径**）；
2. 没有 → 依次回退 Electron 内置 Node、PATH 上的 node，要求 `>=24.9.0`；
3. 回退时状态里会标注 `exact=no`，`dsh.log` 第一行也会记下来。

## 二、目录

```text
desktop/
├── start.sh / start.command  一键启动（Finder 可双击）
├── electron/
│   ├── main.js            主进程：单实例、窗口、视图布局、IPC、退出清理
│   ├── preload.cjs        渲染层唯一权力边界（sandbox + contextIsolation）
│   ├── paths.js           userData 目录布局
│   ├── versions.js        版本锁定单一事实来源
│   ├── dsh/
│   │   ├── resolve-node.js  选 Node（锁定 → Electron → PATH）
│   │   ├── provision.js     仓库 profile → userData（node_modules 用软链）
│   │   └── server.js        dsh 子进程生命周期 + URL 解析 + 探活 + 进程组清理
│   └── lan-host/          联阵服务（S5）：默认不启动，开阵才监听
│       ├── index.js       FormationHost：开阵/散阵、端口选择、状态快照、任务板入口
│       ├── room.js        房间状态机：成员、令牌、租约、封禁、限速；持有任务板
│       ├── taskboard.js   任务板：师门任务/派差/回禀/熔断/注意力
│       ├── tasks-api.js   /lan/v1/tasks、/lan/v1/assignments、/lan/v1/board
│       ├── http.js        /lan/v1 HTTP/JSON + SSE
│       ├── http-primitives.js  sendJson/readJson/鉴权小工具
│       ├── discovery.js   UDP 广播公告与 discover 响应
│       └── util.js        常量、地址判断、Argon2id、令牌
├── lan-bridge.js          观星台数据桥：loopback HTTP，给 dsh 插件读任务板
├── lan-member/            仙徒侧：入阵、拉收件箱、执行、回禀
│   ├── client.js          寻阵(UDP)/入阵/心跳/收件箱/领命/回禀/离阵 + SSE
│   ├── runner.js          dsh headless --json 执行器（事件→进度、取消、凭据探测）
│   └── index.js           MemberHost：轮询、自动领命、执行、回禀、遗留派差回收
├── ui/shell/              品牌壳：顶栏、状态、启动/失败/就绪三态
├── packages/biyou-plugin/ 碧游宫 dsh 客户端插件（状态浮层；侧栏保留 deepseek 官方品牌）
├── packages/biyou-local-models/ 本地模型插件（运行时 / GGUF / llama-server / provider）
├── runtime/home/profiles/biyou/   dsh profile 模板（bundles + 补丁层）
├── assets/
│   ├── icon.png             应用图标（写实青萍剑 logo；npm run icon 重生成）
│   └── brand/
│       ├── icon-photo.png   图标事实源：写实水墨青萍剑（剑主体、青莲背景）
│       ├── icon.svg         几何副版图标源（npm run icon -- --geo）
│       └── mark.svg         单色几何标记（现未占用；dsh 侧栏保留 deepseek 官方品牌）
└── scripts/               版本自检、Node 下载、无头冒烟、图标生成、插件链接
```

### 品牌 Logo 接入

正式 Logo 是**写实水墨青萍剑**（`docs/brand/logo-master.png`，剑为绝对主体、青莲为背景注脚），
图标事实源为 `assets/brand/icon-photo.png`；设计推导与规范见 `docs/brand/`。

| 落点 | 用什么 | 为什么 |
|---|---|---|
| 应用图标（Dock / 窗口 / 关于面板） | `assets/icon.png`，源自写实 logo，带圆角与透明边距 | 大尺寸写实笔触可辨；透明底 + 圆角 + 内缩让 Dock 呈现为系统应用图标，不会顶满格子或显示成直角方图 |
| 壳顶栏左上角 | **留空占位**，不显示 logo / 名称 / 版本号 | 2026-11-22 改决：碧游宫不占任何品牌位，左上角空出；空白区仍可拖拽窗口 |
| 关于面板 | `nativeImage` 载 `assets/icon.png` | 同上 |
| dsh 侧栏品牌位 | **碧游宫插件不占用**；显式启用 dsh-web-app 的 `ui-brand-official`，显示 deepseek 官方字标 | dsh 侧栏保留官方发行版外观，不显示「DSH 本地构建」fallback |

重生成图标：

```bash
npm run icon              # 写实 logo（默认）
npm run icon -- --geo     # 几何副版（回溯旧样式）
```

注意：`render-icon.main.cjs` 支持 PNG（写实）与 SVG（几何）两种源；改事实源后跑 `npm run icon`，
不要手工覆盖 `assets/icon.png`。渲染时会把源图放进透明画布、加圆角遮罩并四周内缩
（默认 inset 10%、radius 22%，可给 `render-icon.main.cjs` 传第 4/5 个参数调整）——
`app.dock.setIcon()` 不会给满幅不透明方图自动加圆角，所以图标本身必须带 alpha 与留白。
事实源 `assets/brand/icon-photo.png` 保持满幅原作不动。

## 三、快速开始

### 一键启动（推荐）

```bash
bash desktop/start.sh                 # 自检 → 起壳（缺依赖会提示安装）
bash desktop/start.sh --setup         # 首次：装 Electron + dsh 依赖 + 锁定 Node，再起壳
```

macOS 也可以直接在 Finder 里双击 `desktop/start.command`。

从仓库根统一入口进来等价：

```bash
bash start.sh desktop                 # 等同 bash desktop/start.sh
bash start.sh desktop --smoke-dsh     # 参数原样透传
```

常用开关：

| 开关 | 作用 |
|---|---|
| `--setup` | 缺什么装什么（Electron / dsh 依赖 / 锁定 Node） |
| `--no-sandbox` | 受限环境（容器、CI、无签名沙箱）追加 `--no-sandbox` |
| `--smoke` / `--smoke-quit` | 壳冒烟：截图报告 / 验证关窗清理 |
| `--smoke-dsh` | 只验 dsh 接入，不需要图形界面 |
| `--dsh` | 只起 dsh（终端），不开壳 |

### 手动分步

```bash
cd desktop
npm install                 # Electron 44.7.0
npm run dsh:install         # dsh 运行时依赖（@deepseek-ai/dsh 0.2.2-rc.5）
npm run node:bootstrap      # 可选但推荐：下载锁定 Node 24.22.3
npm run dev                 # 起壳，自动拉起 dsh web profile
```

没有图形环境时验证接入链路：

```bash
npm run smoke:dsh           # 起 → 解析 URL → HTTP 探活 → 停 → 查残留
npm run smoke               # Electron 壳冒烟，截图写到 <userData>/smoke/
```

## 四、和 dsh 的集成方式

**子进程 + 打印的 URL，不 import。**

```text
Electron 主进程
  └─ spawn <node> <profile>/node_modules/@deepseek-ai/dsh/lib/bin.js
        --profile biyou --host 127.0.0.1 --port 0 --no-open
     ↓ stdout: "dsh web: http://127.0.0.1:52341/?token=..."
  ├─ HTTP 探活（带 token 的那条 URL）
  └─ WebContentsView.loadURL(该 URL)   ← dsh UI 在独立渲染进程里
```

理由：

- dsh 要求 Node >=24.9，Electron 内置 Node 版本不受我们控制，隔离进程最稳；
- dsh 会自己起 shell / 工具子进程，`detached: true` 单独进程组，退出时按组发
  `SIGTERM`（5 秒后 `SIGKILL`），避免残留；
- dsh 崩了只影响它自己，壳还能显示失败原因 + 重试。

品牌壳（本进程）与 dsh UI（WebContentsView）是两块独立渲染：壳只负责顶栏与状态，
不 iframe、不往 dsh 页面注入脚本，避免被上游 DOM 变化带崩。

**dsh 只做单 Agent 运行时/UI**：profile 只装 `dsh-base` + `dsh-web-app`，不启用
`dsh-agent-team` 这类集群级编排——跨 Agent 调度属于阵图/联阵，不属于桌面端。

### 归属与交互边界

一条判断标准先立住：

> **要进 dsh 界面或能力上下文 → dsh 插件；只管开应用 / 管进程 / 管联阵 → 客户端本体。**

插件的**机制**来自 dsh（`apply(ctx)`、`ctx.slots`、`window.__ModuleLoader__`、profile 的
`cordis.patch.yml`），**代码**属于碧游宫（`@biyou/*`）——既不是 Electron 插件，也不是
dsh 官方插件，是碧游宫基于 dsh 契约编写、挂进自己 profile 的 dsh 插件。

客户端与 dsh 的交互不是对等双向：

| 方向 | 通道 |
|---|---|
| 客户端 → dsh | 控制下行：spawn / restart / 信号；profile / `DSH_HOME` / 主题预设 |
| dsh → 客户端 | 状态上行：stdout `dsh web:` + `exit` + 客户端主动探活（**不是 dsh 回调**） |
| 客户端 → dsh UI | `WebContentsView.loadURL`，容器 → 内容 |
| 业务调用 | **无通道**：客户端不调 dsh Agent / 模型 API，dsh 不调联阵 / 窗口 |

`dsh:status` 读的是客户端自己维护的 `DshServer.status`，dsh 进程不知道 Electron 存在。
这是刻意取舍：dsh 可独立运行、崩溃隔离、不产生第二套需要双向同步的状态；代价是业务不通，
正好逼着业务能力走 dsh 契约。

已知边界：联阵 `FormationHost` 在主进程，dsh 插件不感知阵况——要让观星台显示联阵状态，
须新开通道（Host half 暴露 service，或客户端推 snapshot）。

**D5 已撤场（2026-11-24）**：自建壳顶栏导航只剩「对话 / 联阵」两项，都是客户端本体
（对话 = 承载 dsh 视图、联阵 = 联阵页）。原「观星台 / 功德殿 / 藏经阁」三个导航是
点开只弹「后置阶段交付」的占位，按归属标准属于要进 dsh 界面能力的业务，一律归
dsh 插件 slot，不再以壳导航名义存在；`shell.js` 对未知 entry 直接忽略，不再弹占位提示。
冒烟 `report.shell.navEntries` 锁定为 `["dialog","lan"]`、`deferredNav` 为空数组，
防止后置入口悄悄回到壳里。

完整论证见 `.trellis/tasks/11-21-desktop-client/design.md` 文末「归属与交互边界」。

### 碧游宫插件（`packages/biyou-plugin`）

品牌、观星台、功德殿、状态浮层不做成"第二个壳"，而是做成 **dsh 客户端插件**，
注册进上游已有的 slot。这样会话、工作区、设置仍归上游所有，我们只贡献自己那几格。

> 2026-11-22 范围调整：单机首版直接使用 dsh 原生 Agent，**观星台/功德殿面板后置**；
> 当前插件只承载运行状态浮层。侧栏品牌位由 dsh-web-app 的 `ui-brand-official` 占用，
> 保持 deepseek 官方发行版外观；碧游宫品牌不再占用这两个 slot。
> 任务外壳/账本同理后置，见任务 `11-21-desktop-client`。

```text
packages/biyou-plugin/
├── package.json   exports["./client"] + dsh.client{platform:"web", inject:[...]}
└── lib/
    ├── index.js   node half：apply() 为空，只为了让插件成为正常 Cordis row
    └── client.js  browser half：window.__ModuleLoader__.load({id, factory}) 包着的
                   CJS factory，末尾 exports.apply / exports.inject
```

用的 slot（rc.5 实测存在）：

| slot | 当前用途 |
|---|---|
| `shell.overlay` | 右下角「碧游宫 · 就绪 / 连接中 / 已断开」状态 pill（跟随 dsh 连接状态） |
| `sidebar.brand.mark` / `brand.name` | 碧游宫插件**不占用**；由 dsh-web-app 的 `ui-brand-official` 提供 deepseek 官方 mark / wordmark |
| `main`（keyed）+ `sidebar.panellist` | 预留：观星台 / 功德殿（后置，单机首版不实现） |

产物格式是 dsh 自有的同步加载格式，**不是标准 ESM**：`window.__ModuleLoader__.load`
拿到的 factory 里 `require("react")` 由宿主提供，所以 lib 下的文件是手写的、可直接运行，
不需要打包器。改完 `lib/` 里的文件重启即可，`rev` 由内容哈希自动变。

挂载方式与上游登记 `ui-open-in-app` 完全一致：

1. `scripts/link-plugin.mjs` 把包链进 profile 的 `node_modules`（幂等、离线，只建符号链接，
   不碰 1.2 GB 依赖树）；`start.sh` 每次启动前会跑一次。
2. `runtime/home/profiles/biyou/cordis.patch.yml` 里插一行
   `- insert: [{id: ui-biyou, name: '@biyou/dsh-plugin'}]`。

```bash
npm run plugin:link      # 手动链接（start.sh 已自动做）
npm run plugin:check     # 只校验链接是否指向正确
```

验收口径：`npm run smoke` 的 `report.json` 里 `dshView.biyouOk` 应为 `true`，且
`dshView.biyou` 至少包含 `{ inBoot: true, pill: true, state: "connected",
brandMarkCount: 0, brandName: null, brandOfficialInBoot: true,
officialMark: true, officialWordmark: true, localBuildFallback: false }`。
`inBoot` 证明进了 `window.__DSH_BOOT__`（browser roster），`pill` 证明状态 occupant
真的渲染上屏；`brandMarkCount: 0` 与 `brandName: null` 证明碧游宫没有占用品牌位，
后四项共同守住 deepseek 官方品牌真的上屏、没有落回「DSH 本地构建」fallback。
`dshView.localModelsOk=true` 证明本地模型插件的 browser half 也进了 roster。

**设置页渲染由 `dshView.localModelsSettings.ok` 断言**（2026-11-25 起自动化，不再靠人工看）：
冒烟会真的在 dsh 页面里走一遍
「预览版说明（新 DSH_HOME 才弹）→ 账号菜单 → 设置 → 内置插件 → 本地模型」，
然后校验页面节点 `[data-biyou="local-models"]` 的 `data-state="ready"`、`data-models > 0`、
三张卡片（`运行时 / 模型 / 服务状态`）都在，且可见文本里同时出现标题、`模型（N/M 可服务）`
与两个分区名——防「节点在 DOM 里但内容为空」的假通过。

截图与 `dsh.png` 同样可能因无合成表面失败（沙箱 / CI）：失败时改用 `printToPDF` 落
`smoke/settings-local-models.pdf`，再用离屏窗口渲染 `smoke/settings-local-models.png` 作为人眼证据。

### 本地模型插件（`packages/biyou-local-models`）

设置页入口：**账号菜单（侧栏底部「更多」）→ 设置 → 内置插件 → 本地模型**（slot
`settings.plugins.tab`，id `biyou.local-models`）。

> rc.5 的 web 壳没有独立的「设置」按钮，`settings.open` 快捷键在这个壳里也没注册；
> 入口只收在账号菜单里（显示为「设置 ⌥⌘,」）。侧栏那个「插件」是插件管理面板，
> 不是设置弹层——2026-11-25 做设置页自动化验收时踩过，别再按 aria-label 猜。

Host half 与 Browser half 装在同一个 Cordis row 里：

```text
Host half（lib/index.js）
  ├─ RuntimeManager   固定清单 → 下载 → SHA-256 → 解压 → 激活
  ├─ ModelManager     精选目录 / GGUF 导入 / 分片完整性 / registry
  ├─ Supervisor       一个 llama-server router（preset + 按需加载 + 空闲卸载 + 退避重启）
  ├─ LocalProvider    ctx.llm.registerAdapter(['biyou-local'], adapter)
  └─ Bridge           /api/biyou-local/{status,action}（同源 + 白名单 + 256KB 上限）

Browser half（lib/client.js）
  └─ Runtime / Models / Status 三区，2s 轮询，不直接碰 Node/文件系统
```

- 运行时固定在 `lib/runtime/manifest.json`：llama.cpp `b12620`，macOS x64/arm64
  （Metal）与 Windows x64（CPU/Vulkan/CUDA）；不抓 latest，不支持组合直接拒绝。
- 模型固定在 `lib/runtime/catalog.json`：Qwen3 8B / 4B / 1.7B 的 Q4_K_M，记录
  revision、sha256、上下文、内存估算与许可证；下载默认走 Hugging Face，可在
  `cordis.patch.yml` 的插件 config 里配 `mirror`。
- 服务用 router 模式：`--models-preset` 描述已安装模型，模型第一次请求时加载，
  空闲 15 分钟 `/models/unload`；崩溃按 1/5/15/60 秒退避；退出/热重载清理进程组。
- API key 随机生成在 `<DSH_HOME>/local-models/state/.api_key`（0600），只通过
  `--api-key-file` 传给 router，不写日志、不回前端。
- 数据目录：`<userData>/dsh/local-models/`（runtimes / models / cache / state / logs）。
- 导入本地 `.gguf` 只建符号链接（Windows 无权限时退硬链接），不复制原文件；
  文件头读取失败仍可入库，但标注 unverified。

```bash
cd desktop
node packages/biyou-local-models/test/unit/run.mjs
node packages/biyou-local-models/test/integration/run.mjs
# 或：npm run test:local-models
```

单元测试覆盖清单、平台选择、下载/续传/校验、GGUF 头、分片完整性、SSE 解析与去敏；
集成测试用假 runtime + 假 llama-server 跑通导入 → 启动 → 对话/工具调用 → 空闲卸载
→ 崩溃重启 → 退出清理。真实 llama-server 已在 macOS x64 + Qwen2.5 0.5B 上手工验证；
Windows 仍需真机跑一次。

### 联阵服务（`electron/lan-host`，S5）

默认单机时**不创建实例、不监听端口**。用户主动开阵后，主进程成为阵主/阵眼：

```text
FormationHost
  ├─ HTTP/JSON  /lan/v1/{health,room,join,heartbeat,leave,events}
  ├─ 阵主 API   /lan/v1/{members,members/:id/kick,disband}（仅回环 + X-Biyou-Host-Token）
  ├─ UDP 发现   0.0.0.0:4021，每 2s 广播，响应 {"t":"discover","v":1}
  ├─ 会话       开放阵/闭阵；闭阵阵符只存 Argon2id 哈希
  └─ 租约       10s 心跳 / 30s TTL；过期标 offline，重新心跳可恢复
```

- HTTP 从 `4022` 起选空闲端口，冲突递增；实际端口写入发现报文 `port`。
- 开放阵无阵符；闭阵 4–64 字符阵符，校验通过即入阵，无阵主逐次确认。
- 入阵校验顺序：限速（IP+device，5 次/分钟）→ 协议 → 阵号/状态 → 容量 → 设备 → 封禁 → 阵符。
- 踢人撤销令牌、本次阵封禁 `device_id`，被踢端通过 SSE 收到 `member.kicked` 后回单机。
- 散阵广播 `room.closed`、停止 UDP 公告、关闭 SSE 与 HTTP；退出时同样清理。
- 阵主令牌每次开阵随机生成，只存在主进程内，不写日志、不回 HTTP。

渲染层通过 preload 白名单调用：`biyou.lan.status/open/disband/kick/onStatus`。

### 开阵 UI（S6）

壳顶栏新增「联阵」入口与单机/阵眼状态条；联阵页占用主区，切到联阵时隐藏 dsh 视图，
回「对话」再显示，联阵服务在后台继续运行。页面包含：

- 开阵表单：阵名、开放阵/闭阵、阵符（闭阵才显示）、容量；
- 阵眼信息：模式、仙徒数/容量、HTTP 端口、UDP 发现端口；
- 成员列表：平台、内门/外门、在线/离线，行内「移出」；
- 刷新与散阵（散阵前二次确认）。

```bash
npm run test:lan     # 52 个集成用例：联阵 9 + 任务派发 21 + 桥接 3 + 归属/壳 5
python3 scripts/lan_formation_acceptance.py   # 协议回归（Python 参考实现）
npm run smoke        # Electron 内开阵 → 入阵 → UDP 发现 → 散阵；含 UI 切换与截图
```

`npm run smoke` 的 `report.shell` 会校验联阵入口、表单、状态条、dsh 视图让位与
开阵/散阵后的页面状态；再打开 dsh 侧栏的「观星台」，经同源路由派一条任务、展开详情、取消它，
并真的入阵再离阵（`panelState` / `taskCreated` / `taskDetail` / `taskFilter` / `taskCanceled` / `memberJoined` / `memberLeft`），
输出 `smoke/lan.png`、`smoke/lan-hosting.png`、`smoke/observe.png`。

### 阵内任务派发（P0）

阵眼把师门任务派给**已经入阵**的仙徒。协议见
[`docs/lan-task-dispatch.md`](../docs/lan-task-dispatch.md)，状态机在
`electron/lan-host/taskboard.js`，HTTP 在 `tasks-api.js`。

- **两类任务**：`inference`（纯推理，任何合格成员可接）与 `workspace`（要改本地文件，
  只能落到 `execution.host_member_id` 指定的那台机器）。派给错误成员一律拒绝，不降级改派。
- **两条路径**：`assign_to` 定向派差；不指定就进悬赏（`pending`），合格成员用
  `POST /lan/v1/tasks/{id}/claim` 认领。定向对象不合格时任务落回悬赏，响应带 `assign_error`。
- **终态**：仙徒报 `done/failed` → `reported`，阵主 `verify` 才落 `completed`/`failed`。
  「做完了但结论不好」应报 `done`，避免巡阵反复重派。
- **回禀**：`seq` 严格递增（重复提交幂等、乱序 409、终态后 409）；`progress` **不唤醒阵眼**
  （不推进 `board.seq`），`question/blocked/done/failed` 才唤醒。
- **租约不等于进程已停**：成员 `offline` 只把在途派差的 `liveness` 降为 `unverifiable`，
  **不重派**；只有主动离阵/被踢/自己放弃才回收。
- **熔断**：同一任务连续 3 次派差失败 → `failed` + `circuit_broken`，不再自动重试。
- **默认入口**：客户端启动落在自己的「会话」页；dsh Web 改名「控制台」保留，
  因为观星台仍以 dsh UI slot 承载（等它迁到自己的界面后才能真正移除）。
- **会话层（方案 B）**：dsh 降为引擎，会话归碧游宫（`electron/sessions/`），
  统一走 ACP；本地 dsh、远端仙徒、阵灵与外部 agent 共用同一套会话/审批逻辑。
  壳内已有「会话」页（新建/发送/流式/审批/停止），默认就是「阵灵」人格
  （system prompt + `formation_*` 工具）；仙徒的 ACP 执行器也复用同一适配器，
  本地独立 agent 与外部成员只差引擎配置。dsh 的「对话」暂留为高级视图。
  验证：`npm run session:poc`（见 [设计](docs/session-layer.md)）。
- **阵灵工具**：独立插件 `@biyou/dsh-warden` 注册 `formation_status` / `formation_ticket` /
  `formation_dispatch` / `formation_cancel`，web 与会话引擎（acp）都挂；
  agent 可在对话里查看阵况与派差，验收/危险授权/护道复核仍归人（[设计](docs/lan-warden.md)）。
- **成员端复核**：入阵页会列出「待我复核」，可直接「复核通过 / 驳回」；状态来自收件箱
  `reviews`，与观星台里的阵主代审是两条独立路径。
- **成员接入契约**：仙徒客户端按 [`docs/lan-member-protocol.md`](../docs/lan-member-protocol.md)
  实现；入阵前先读 `GET /lan/v1/meta` 协商能力（features / limits / 仙箓字段）。
- **提问通道**：执行器给 dsh 挂一个本机 MCP 工具 `ask_shifu`；agent 需要澄清时调用它，
  任务进 `blocked`，观星台出现「回答」按钮，答案原路返回给 agent（凭据只走子进程环境变量）。
- **跨阵接回**：联阵页可「导出任务板 / 导入任务板」（文件对话框），底层是
  `/lan/v1/board/export` 与 `/board/import`；默认跳过重复任务，`overwrite` 只替换
  未派差的 pending 任务，运行中的任务不会被覆盖。workspace 任务按 `device_id` 重绑，
  设备未入阵时先等它。
- **师门令**：创建任务时签发不可变授权（范围/法宝/数据边界/预算/到期），派差与巡检都校验；
  到期收口为 `failed / mandate_expired`，历史保留 `mandate_id`。恢复任务板时重新签发 24 小时令。
- **时间与预算**：`deadline_at` 由阵主每秒巡检（到点中断派差、任务失败、下游连坐）；
  `budget.max_wall_time_s` 由仙徒本机计时并中止执行器。执行器回传 ACP 的真实 token 用量，
  阵主按 `<userData>/lan-prices.json` 计算成本：80% 预警、100% 超限（看板显示，仍由阵眼验收）；
  没有价目时标 `unknown`，不猜价格。
- **依赖 DAG**：创建时可填 `depends_on`；前置未完成的任务停在 `blocked / waiting_dependency`，
  不派差也不需要人管；前置完成自动解锁并回派原仙徒，前置失败则连带失败（`dependency_failed`）。
- **隔离工作区**：表单勾「隔离副本」（`workspace_mode=isolated`）时，仙徒在本机用
  `git worktree` 建副本（分支 `biyou/<ticket>`，目录 `<userData>/lan-worktrees/`），
  回禀带 worktree 路径与分支；建不出副本就报失败，**不会回落到原工作区**。
- **危险操作要定夺（任务级）**：`pozhen` / `chuandao` 或带 `shell` / `restart_service` / `external_send`
  的任务，仙徒先回禀 `blocked + needs_authorization`；观星台点「授权」后任务回派原机器，
  点「拒绝」直接判失败，执行器从未启动。
- **逐次工具审批**：授权后执行的每个权限请求仍会送到观星台（「允许一次 / 拒绝」）。
  一次授权只管一条命令；决定通过 SSE 推给仙徒（断线时 3 秒兜底），超时、取消、查询失败一律按拒绝关闭。
- **宿主入口**：`FormationHost.snapshot().board` 给状态栏摘要（`seq`/`counts`/`needs_action`）；
  渲染层用 `biyou.lan.board()/createTask()/cancelTask()/verifyTask()/taskReports()` 走 IPC。
- **观星台在 dsh 插件里**（侧栏「观星台」）：三个标签「任务 / 功德 / 历史」。任务页是表单 + 列表 +
  通过/驳回/取消/授权/允许一次；功德页是累计功德、仙徒功德榜与最近入账记录；
  历史页是终态任务快照，展开可见每次尝试的完整回禀。
  任务行点「详情」可看目标、工作区/隔离模式、依赖、截止、token 用量与预算、提问与审批、
  任务时间线与全部回禀。列表支持「全部 / 待处理 / 进行中」筛选与标题/仙徒/ID 搜索。
  壳的联阵页只管开阵、入阵与成员，不再承载业务面板（D5 归属标准）。
- **数据通道**：Electron 主进程起一个只绑回环的桥（`electron/lan-bridge.js`），
  把地址与一次性令牌写进 `<userData>/lan-bridge.json`（0600）；dsh 插件的 Host half 读它，
  用两个同源路由 `/api/biyou-lan/{state,action}` 代理给浏览器侧。令牌不下发到页面。
- **护道复核**：洪/荒阶（`tier≥7`）或破阵、传道的任务，第一次「初验通过」只到 `verifying`。
  可指定（或自动挑选）一名「非受派人、道行 ≥ 品阶」的仙徒复核，受派人不能自审；
  挑不到合格复核人时由阵主以长老身份复核。历史记录里带 `reviewer.kind`（`member`/`host`）。
- **功德入账**：验收通过（`accept` 且结论 `done`）才记功德，`功德 = 品阶 + 风险加成`；
  账本单独写 `<userData>/lan-merit.json`，跨阵累计，与任务板互不影响。
- **落盘与归档**：变更 300ms 防抖原子写 `<userData>/lan-board.json`（只存未终态任务）。
  下次开阵不会自动继承：旧快照先移到 `lan-board-archive/`，界面提示「上次阵还有 N 个未完成任务」，
  点「继续」才接回（置 `pending`，按 `device_id` 重新绑定机器），点「丢弃」只清引用、归档保留。

```bash
npm run test:lan     # 13 个任务派发用例：定向/悬赏/回禀顺序/阻塞恢复/租约/离阵重派/重入阵/熔断/取消/权限/坏自述/落盘恢复
```

### 仙徒侧：入阵与执行

一台桌面可以只做阵眼，也可以「入阵」当仙徒。入阵后它才会：

1. 每 3 秒拉一次收件箱，看到派给自己的差事就领命；
2. 用 **dsh ACP profile**（`dsh --profile acp`）跑任务：`workspace` 类在本机目标目录里跑，
   `inference` 类在 `<userData>/lan-member-scratch` 里跑；
3. 把 `session/update` 翻译成进度回禀，结束时回禀 `done` / `failed`；
4. 工具要授权时，ACP 的 `session/request_permission` 会被转成观星台上的「允许一次 / 拒绝」；
5. 收到 `task.canceled` 就 `session/cancel` 中止。

回退：`BIYOU_MEMBER_RUNNER=headless` 时改用 `dsh headless --json`（无逐次审批，权限固定
`workspace-write` + `never`）。

界面在联阵页「入阵（作为仙徒）」：寻阵 → 选阵 → 入阵（闭阵弹阵符）→ 显示阵名/阵眼/执行中任务 → 离阵。

**凭据**：第一次入阵会在 `<userData>/dsh/headless-credentials.patch.yml` 写一层 patch
（启用 `credentials` / `authorization` / `deepseek-account`），用 `dsh --patch` 启动，
因此复用 GUI 已保存的登录态。没有登录态时可回退到 `DEEPSEEK_API_KEY` 或 `.env`；
两者都没有时执行器不启动子进程，直接回禀 `MISSING_CREDENTIAL`。

```bash
npm run test:member  # 34 个用例：寻阵/入阵/定向/悬赏/工作区/隔离 worktree/提问工具/危险授权/逐次审批/取消/阵散 + ACP + 凭据 patch
```

已知边界：

- mDNS（`_biyou._tcp.local.`）仍为 P1；当前用 UDP 广播兜底，Android 无 mDNS 也能发现。
- 租约过期只标 `offline` 并广播事件，成员仍占用容量；在途派差按 `unverifiable` 等人定夺。
- 任务板只落**未终态**任务；已完成/已取消的不入档，回禀历史也不落盘。
- 执行器的审批策略是 `never`：需要人工批准的动作一律拒绝，不会转给阵眼定夺。
- `daemon`（`dsh web`）与 `headless` 是两套 profile，执行器不共享 GUI 的登录态与模型选择。
- 落盘文件是单份 `lan-board.json`，不按阵归档；重开阵会把上次未完成任务带进新阵。
- 移动端执行器未接线：Android 需要自己拉收件箱并驱动本地节点；桌面侧已用 dsh headless 跑通。
- 执行器审批策略固定 `never`：需要人工批准的动作为确定性拒绝，不会转给阵眼定夺。

### 端到端演练

```bash
npm test                               # 门禁：联阵 + 仙徒 + 演练，约 20 秒
npm run drill:lan                      # 只跑演练，约 3 秒
npm run drill:lan -- --json drill.json # 同时落一份机器可读报告
DEEPSEEK_API_KEY=sk-... npm run drill:lan -- --real   # 额外跑一次真实 ACP 执行
```

起一个真实阵主 + 7 个真实成员实例（脚本化执行器，不需要模型凭据），按真实 HTTP/SSE 跑：

定向派差 → 执行 → 验收 → 功德 · 悬赏认领 · 危险授权闸 · 逐次审批 · 护道复核（成员复核）·
依赖 DAG · 隔离 worktree · 截止时间 · 预算评估 · 提问回答 · 跨阵接回 · 历史归档。

输出 Markdown 表格；任一场景失败退出码为 1，可直接当回归门禁。
没有 `git` 的环境里，隔离工作区场景会标 ⏭️ 跳过，其余照常跑。

`--real` 用仓库里的 dsh 入口与锁定 Node 起一个真实 ACP 成员，临时 `DSH_HOME`，任务只有一句「回答两个字」。
它需要 `DEEPSEEK_API_KEY`（headless/ACP profile 不读 GUI 保存的凭据）；没有 key 时会直接退出并给出提示。
密钥无效时也能验证链路：真实执行会以 provider 的鉴权错误作为 `failed` 回禀，不会被吞掉或挂住。
这条演练抓到过一个真实缺陷：`MemberHost` 回禀时漏传 `usage`，导致预算永远 `unknown`。

## 五、数据与配置

一切可写数据都在 userData（macOS：`~/Library/Application Support/biyou-desktop`），
**不写仓库目录**：

```text
<userData>/
├── config.json              窗口位置尺寸（S1 仅此一项）
├── dsh/                     DSH_HOME
│   ├── profiles/biyou/      profile 运行时副本；node_modules 软链回仓库模板
│   └── headless-credentials.patch.yml  执行器复用 GUI 凭据的 patch（自动生成）
├── logs/desktop.log         壳日志
├── logs/dsh.log             dsh stdout/stderr（4 MB 轮转）
├── lan-board.json           当前阵的任务板（只留未终态任务；散阵/退出时原子写）
├── lan-board-archive/       历史阵留下的未完成任务（开阵时询问是否接回）
├── lan-merit.json           功德账本（跨阵累计，验收通过才入账）
├── lan-history.json         任务历史（终态任务 + 回禀，最多 200 条）
├── lan-prices.json          价格表（provider/model 每 token 价；缺省则预算标 unknown）
├── lan-worktrees/           隔离副本（每个 workspace 任务一个 git worktree）
└── smoke/                   npm run smoke 的截图与报告
```

仓库里的 `runtime/home/profiles/biyou` 只是模板：启动时把 `package.json` /
`cordis.yml` / `cordis.patch.yml` / `pnpm-workspace.yaml` 同步到 userData，
`node_modules` 用符号链接指回模板，避免每次启动复制上百 MB。

**`cordis.patch.yml` 例外，走三方合并**（`electron/dsh/patch-merge.js`）：dsh 自己也会往这份
patch 里写状态——首次确认「预览版说明」会追加 `- id: ui-settings-general` +
`config.welcomeNoticeVersion`。整文件覆盖会把它冲掉，表现为**每次启动都重新弹预览版说明**
（2026-11-25 发现并修复）。合并规则：

| 条目 | 结果 |
|---|---|
| 模板里有 | 以模板为准（改仓库立刻生效，被改坏的状态仍会被覆盖回去） |
| 模板没有、上次基线也没有（dsh 追加） | 保留，不删 |
| 模板删掉、基线里有 | 跟着删（尊重模板删除） |

基线原文存在 `<profileDir>/.biyou-baseline/cordis.patch.yml`，每次同步后更新。
`test:s7` 里 3 个用例锁住这套规则（追加保留 + 幂等、模板行覆盖、模板删除生效）。

环境变量（调试用）：

| 变量 | 作用 |
|---|---|
| `BIYOU_NODE` | 指定跑 dsh 的 node 可执行文件 |
| `BIYOU_USER_DATA` | 覆盖 userData 目录（干净环境验证、CI 隔离） |
| `BIYOU_NO_SANDBOX` | `=1` 时给 Electron 追加 `--no-sandbox`（受限环境专用） |
| `DSH_HOME` | 由主进程设置，不要在外部改 |

## 六、脚本

| 命令 | 说明 |
|---|---|
| `bash start.sh` | 一键启动（同 `npm run dev`，带环境自检与补装） |
| `npm run dev` | 自检 → 起壳（开发模式，非打包） |
| `npm start` | 起壳，同样先自检 |
| `npm run check` | 版本交叉校验 + 依赖检查 |
| `npm run dsh:install` | 安装 / 更新 profile 依赖 |
| `npm run node:bootstrap` | 下载锁定 Node 到 `.runtime/node`（解压前按官方 `SHASUMS256.txt` 校验 sha256，不符即删包报错） |
| `npm run dsh:web` | 只起 dsh（终端里），用于判断「壳的问题还是 dsh 的问题」 |
| `npm run smoke:dsh` | dsh 接入无头冒烟（CI 可跑） |
| `npm run smoke` | Electron 壳冒烟：截图 + 报告写到 `<userData>/smoke/` |
| `npm run smoke:quit` | 验证「关窗 → 清理 dsh 子进程 → 无残留」 |
| `npm run test:lan` | 联阵、任务派发、观星台桥接与壳/插件归属测试 |
| `npm run test:member` | 仙徒侧集成测试（寻阵/入阵/执行/危险授权/逐次审批/取消/阵散 + ACP + 凭据 patch） |
| `npm run test:plugin` | 阵灵工具的参数映射与错误透传 |
| `npm run test:session` | 会话层：ACP 适配、流式、审批、取消、持久化 |
| `npm run session:poc` | 用本地 dsh（ACP）跑一个会话，验证「自研会话层 + dsh 引擎」 |
| `npm test` | 统一门禁：`test:lan` + `test:member` + `test:drill` |
| `npm run test:drill` / `drill:lan` | 端到端演练：12 个场景跑通全链路并输出报告 |
| `npm run test:s7` | 健壮性单测（日志脱敏 / 崩溃恢复 / profile 同步与断链重建 / patch 三方合并） |
| `npm run icon` | 重新生成图标占位 |
| `scripts/patch-electron-name.mjs` | 开发态把 Electron.app 的 bundle 名改成「碧游宫」（dev 启动器自动调用，幂等） |
| `scripts/settings-probe.mjs` | 设置页图形验收探针（冒烟自动调用）：走账号菜单 → 设置 → 内置插件 → 本地模型并断言渲染 |

启动器 `scripts/dev.mjs` 会剔除 `ELECTRON_RUN_AS_NODE` 与 `NODE_OPTIONS` 再拉起 Electron：

- 前者会让 Electron 退化成纯 Node，报 `module 'electron' does not provide an export named 'BrowserWindow'`；
- 后者里的 `--require` 垫片（沙箱、APM）会污染主进程，也会通过环境继承搞坏 dsh 的原子写。

受限环境（容器 / CI / 无签名沙箱，Chromium sandbox 起不来）设 `BIYOU_NO_SANDBOX=1` 即可追加 `--no-sandbox`。

**开发态 Dock 应用名**：macOS Dock / 菜单栏显示的名字取自 app bundle 的 `Info.plist`，不是运行时的
`app.setName()`。开发模式直跑 `node_modules/electron/dist/Electron.app`，其 bundle 名默认 "Electron"，
因此启动器会先跑 `scripts/patch-electron-name.mjs`，幂等地把 `CFBundleName` / `CFBundleDisplayName`
改成 `productName`（碧游宫），并留一份 `Info.plist.biyou-bak` 备份。打包产物由 electron-builder 按
`productName` 生成，不受此脚本影响。`npm install` 重装 electron 会覆盖 plist，下次 `npm run dev` 自动重打补丁。

## 六·五、打包（S8）

V2 只产**未签名**包，不做签名/公证/自动更新。

```bash
npm run build -- --mac     # macOS：.app + .zip → dist/（dmg 需在无沙箱 CI 上另开）
npm run build -- --win     # Windows：NSIS .exe（CI 上跑）
npm run build -- --linux   # Linux：AppImage
```

前置（否则 `build.mjs` 直接报错，不产出半成品）：

- `npm run dsh:install`：dsh 运行时依赖（约 1.4 GB）；
- `npm run node:bootstrap`：锁定的 Node 24.22.3。

打包布局（`electron-builder.yml`）：

```text
app.asar/                 主进程 / preload / ui/shell / assets / @noble/hashes
Contents/Resources/
  ├─ runtime/             dsh profile + node_modules（asar 外，可加载原生模块）
  ├─ node-runtime/node/   锁定的 Node 24.22.3（跑 dsh 用）
  └─ icon.png
<userData>/dsh/profiles/biyou/node_modules → Resources/runtime/...（软链）
```

`main.js` 用 `app.isPackaged` 切换路径：开发读仓库 `desktop/runtime`，打包读 `Resources/runtime`。
构建产物附 `dist/build-manifest.json`（版本、commit、构建时间、每个产物的 SHA-256），
交给 `11-21-client-packaging` 做 CI 矩阵与校验和核对。

## 七、阶段验收对照

- [x] `desktop/` 骨架：package.json、主进程、preload、渲染入口
- [x] dsh / Electron / Node 三处版本锁定 + `npm run check` 交叉校验
- [x] 开发模式接入 dsh：本地 profile 子进程 + URL 探活 + WebContentsView 承载 UI
- [x] 单实例锁、窗口生命周期、退出清理（进程组）
- [x] 品牌壳：应用名、图标占位、首页入口、运行时状态
- [x] 冒烟可复现：`smoke:dsh` 全绿、`smoke` 出截图/报告、`smoke:quit` 无残留进程
- [x] S5 联阵服务：默认不监听；开放/闭阵、UDP 发现、心跳租约、踢人、散阵、SSE
- [x] S6 开阵页 / 成员列表 / 踢人/散阵 / 单机/阵眼状态条
- [x] S7 健壮性：日志脱敏、崩溃自动恢复（≤2 次）、无残留进程；`test:s7` 10/10
- [x] S8 打包：macOS `.app` + `.zip` 构建成功、资源布局与校验和清单核对通过（Windows NSIS 脚本就绪，CI 产物待 client-packaging）
- [x] D5 自建壳撤场：壳导航只保留客户端本体「对话 / 联阵」，后置业务面板从壳里移除
- [ ] 打包后 GUI 启动冒烟（需真实桌面环境人工验收；本沙箱 codesign/LaunchServices 限制无法完成）
- [x] 观星台 → 已迁入 dsh 插件（`sidebar.panellist` + `main` keyed），壳不再承载
- [ ] 功德殿 → 后置（以 dsh 插件 slot 承载，不进壳）

## 八、已知限制

- 未做签名/公证、自动更新（V2.0 非目标）。
- `cordis.patch.yml` 只放碧游宫自己的两行（品牌插件、本地模型插件）；模型入口、品牌人设、Agent Teams 禁用项按需追加。
- dsh UI 首屏是「请选择模型」：本地模型插件安装并加载模型后会出现在选择器；未安装时仍需云端凭据。
- 主题只有 `BIYOU_THEME` 环境变量这一个开关，且需重启生效；设置页里的主题切换留到 S6。
- 冷启动 5~10 秒（dsh 要加载几百个 ESM 插件）；`dsh.log` 有完整启动日志。
- 首次启动 dsh 需要模型凭据；`~/.dsh` 的既有登录不会自动复用（用独立 DSH_HOME）。
- Windows 的 Node 自动下载未实现，开发时回退 Electron 内置 Node 即可。
- 运行时依赖约 1.2 GB（dsh 的 web bundle 全家桶），S8 打包时需要裁剪。
- 联阵 mDNS 未实现（P1），当前只有 UDP 广播发现。
- 联阵配置不持久化：重启后一律回单机，需要用户重新开阵。
- dsh 在 READY 后崩溃会自动重拉最多 2 次（1.2 秒退避）；启动阶段失败不重试，需手动点「重试启动」。日志与冒烟报告中的 token 一律打码。

## 九、视觉规范（以 dsh 为准）

壳是 dsh 的同色系延伸，**不引入第二套色板**。以下取值是在 Electron 里起 dsh 后
用 `getComputedStyle` 实测得到的，不是猜的。

**默认浅色**（`nativeTheme.themeSource = 'light'`），深色走
`@media (prefers-color-scheme: dark)`。切主题用环境变量，不用改代码：

```bash
BIYOU_THEME=dark  ./start.sh     # light | dark | system，缺省 light
BIYOU_THEME=system ./start.sh    # 跟随系统
```

浅色（默认）：

| token | 值 | 用途 |
|---|---|---|
| `--bg-base` | `#ffffff` | 窗口底、顶栏底 |
| `--bg-layer-1` / `--bg-layer-2` | `#f9fafb` / `#f1f3f5` | 侧栏底 / 分组底（与 dsh 侧栏同值） |
| `--bg-raised` | `#ffffff` | toast、抬升面 |
| `--line` / `--line-strong` | `rgba(0,0,0,.08)` / `.12` | 分隔线、控件描边 |
| `--text` / `--text-2` / `--text-3` | `#0f1115` / `#61666b` / `#8a9099` | 主 / 次 / 三级文字 |
| `--hover` / `--active` | `rgba(0,0,0,.04)` / `.06` | 行 hover / 选中 pill |
| `--accent` / `--accent-hover` | `#3964fe` / `#4176e6` | 主按钮、品牌块、就绪指示 |
| `--warning` / `--danger` | `#f7ad31` / `#f25a5a` | 启动中 / 失败 |

深色覆盖（同变量名，只换值）：

| token | 浅色 | 深色 |
|---|---|---|
| `--bg-base` | `#ffffff` | `#151517` |
| `--bg-layer-1` / `--bg-layer-2` | `#f9fafb` / `#f1f3f5` | `#1b1b1c` / `#2b2d31` |
| `--bg-raised` | `#ffffff` | `#43454a` |
| `--line` / `--line-strong` | `rgba(0,0,0,.08)` / `.12` | `rgba(255,255,255,.10)` / `.16` |
| `--text` / `--text-2` / `--text-3` | `#0f1115` / `#61666b` / `#8a9099` | `#f9fafb` / `#cfd3d6` / `#adb2b8` |
| `--hover` / `--active` | `rgba(0,0,0,.04)` / `.06` | `rgba(255,255,255,.06)` / `.10` |

控件规格对齐 dsh：高度 28（图标按钮）/ 32（行）/ 34~38（主按钮），圆角 8（小控件）
/ 12（行与卡片），字号 12（caption）/ 13（辅助）/ 14（正文与导航）/ 17（面板标题），
字体栈与 dsh 完全一致（`-apple-system, system-ui, "Segoe UI", "PingFang SC", …`）。
顶栏取 52px，与 dsh 工具栏节奏衔接。

一致性的关键前提：壳定了 `themeSource`，dsh UI 的「跟随系统」就会落到同一套，
不会出现白壳配深色 dsh。改主题后要复核这一点，别只看壳自己。

复核方式：改完样式跑 `npm run smoke`，把 `shell.png` 与 `dsh.png` 并排看——
两块的底色、描边、圆角必须能无缝拼在一起；`report.json` 里
`dshView.colorScheme.dark` 要和当前主题一致（浅色应为 `false`、`bg` 为 `rgb(255, 255, 255)`）。
dsh 自带的侧栏品牌行属于 dsh UI 本身，S6 用壳内入口弱化，不做 DOM 注入。
