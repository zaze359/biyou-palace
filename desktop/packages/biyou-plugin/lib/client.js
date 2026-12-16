window.__ModuleLoader__.load({
  id: `@biyou/dsh-plugin`,
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require("react");
    const h = React.createElement;

    /**
     * 运行状态 pill：跟随 dsh 的连接代际显示就绪 / 连接中 / 已断开。
     *
     * 挂在 `shell.overlay` 这个全帧浮层里：该 slot 本身 click-through，
     * 条目要自己退出指针事件，否则会挡住下面的应用。
     * 颜色一律用 currentColor + color-mix 推导，跟着 dsh 的深浅主题走，
     * 不在这里硬编码第二套色板。
     * @param {import('@deepseek-ai/dsh-client-connection/client').ConnectionHandle} connection
     */
    function createStatusPill(connection) {
      const subscribe = (onChange) => connection.state.subscribe(onChange);
      const getSnapshot = () => connection.state.getSnapshot();

      return function BiyouStatusPill() {
        const state = React.useSyncExternalStore(subscribe, getSnapshot, () => undefined);
        const label =
          state === "connected" ? "就绪" : state === "disconnected" ? "已断开" : "连接中";

        return h(
          "div",
          {
            "data-biyou": "status",
            "data-state": state ?? "unknown",
            title: `碧游宫 · ${label}`,
            style: {
              pointerEvents: "none",
              position: "absolute",
              right: "12px",
              bottom: "10px",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              height: "24px",
              padding: "0 10px",
              borderRadius: "999px",
              border: "1px solid color-mix(in srgb, currentColor 14%, transparent)",
              background: "color-mix(in srgb, currentColor 6%, transparent)",
              color: "inherit",
              font: "inherit",
              fontSize: "12px",
              lineHeight: "1",
              opacity: state === "disconnected" ? 0.9 : 0.72,
              userSelect: "none",
            },
          },
          h("span", {
            "aria-hidden": "true",
            style: {
              width: "6px",
              height: "6px",
              borderRadius: "999px",
              background: "currentColor",
              opacity: state === "disconnected" ? 0.95 : 0.55,
            },
          }),
          `碧游宫 · ${label}`,
        );
      };
    }

    const STATE_PATH = "/api/biyou-lan/state";
    const ACTION_PATH = "/api/biyou-lan/action";
    const PANEL_ID = "biyou.observe";

    const STATUS_LABEL = {
      pending: "待派",
      offered: "已派",
      accepted: "已领",
      running: "执行中",
      blocked: "待定夺",
      reported: "待验收",
      verifying: "待复核",
      completed: "已完成",
      failed: "失败",
      canceled: "已取消",
    };

    const CLOSED = new Set(["completed", "failed", "canceled"]);

    const fmtTime = (value) => {
      const ms = Date.parse(value);
      return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString("zh-CN", { hour12: false }) : "";
    };

    const BUDGET_LABEL = {
      ok: "预算内",
      warning: "预算预警",
      exceeded: "预算超限",
      unknown: "未计价",
    };

    async function callAction(action, args = {}) {
      const response = await fetch(ACTION_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, args }),
      });
      return await response.json();
    }

    /** 把桥接返回的 {ok,value} 逐层拆开；失败时抛出可读错误。 */
    function unwrap(response) {
      if (!response?.ok) throw new Error(response?.error?.message ?? "联阵服务未就绪");
      const value = response.value ?? null;
      if (value && value.ok === false) throw new Error(value.error?.message ?? "操作失败");
      return value;
    }

    function useObserve() {
      const [data, setData] = React.useState({ loading: true, error: null, state: null, board: null });

      React.useEffect(() => {
        let alive = true;
        const tick = async () => {
          try {
            const stateResponse = await fetch(STATE_PATH, { cache: "no-store" }).then((r) => r.json());
            if (!alive) return;
            const state = unwrap(stateResponse);
            let board = null;
            if (state.state === "hosting") {
              board = unwrap(await callAction("board"))?.board ?? null;
            }
            if (alive) setData({ loading: false, error: null, state, board });
          } catch (error) {
            if (alive) setData((current) => ({ ...current, loading: false, error: error.message }));
          }
        };
        void tick();
        const timer = setInterval(tick, 2_000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      return data;
    }

    const STYLE_ID = "biyou-observe-panel";
    const PANEL_CSS = `
.bo-page{height:100%;overflow:auto;padding:20px 24px 40px;box-sizing:border-box;font-size:13px;color:var(--dsw-alias-label-primary)}
.bo-page h1{font-size:17px;font-weight:600;margin:0 0 2px}
.bo-sub{color:var(--dsw-alias-label-secondary);font-size:12px;margin:0 0 16px}
.bo-tabs{display:flex;gap:4px;margin:0 0 12px}
.bo-tab{height:28px;padding:0 10px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}
.bo-tab[data-active="true"]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3);background:color-mix(in srgb, currentColor 8%, transparent)}
.bo-card{border:1px solid var(--dsw-alias-border-l3);border-radius:10px;padding:12px;margin-bottom:12px;background:var(--dsw-alias-bg-l1,transparent)}
.bo-row{display:flex;gap:8px;align-items:center}
.bo-row+.bo-row{margin-top:8px}
.bo-input,.bo-select{height:30px;padding:0 8px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;background:var(--dsw-alias-bg-l0,transparent);color:inherit;font:inherit;font-size:12px;min-width:0}
.bo-btn{height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3);background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}
.bo-btn[data-variant="primary"]{background:var(--dsw-alias-state-business-primary,#3964fe);border-color:transparent;color:#fff}
.bo-btn:disabled{opacity:.5;cursor:default}
.bo-list{list-style:none;margin:0;padding:0;display:grid;gap:6px}
.bo-item{display:flex;gap:10px;align-items:center;padding:9px 11px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px}
.bo-item[data-attention="true"]{border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary,#3964fe) 45%, transparent)}
.bo-dot{width:8px;height:8px;border-radius:50%;border:1px solid var(--dsw-alias-label-caption);flex:none}
.bo-dot[data-status="running"]{background:#3fbf6f;border-color:#3fbf6f}
.bo-dot[data-status="reported"],.bo-dot[data-status="blocked"]{border-color:#f7ad31}
.bo-dot[data-status="failed"]{background:#f25a5a;border-color:#f25a5a}
.bo-main{flex:1;min-width:0;display:grid;gap:2px}
.bo-main strong{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bo-meta{color:var(--dsw-alias-label-caption);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bo-entry{display:grid;gap:6px;list-style:none}
.bo-detail{border:1px solid var(--dsw-alias-border-l3);border-radius:10px;padding:10px 12px;display:grid;gap:6px;font-size:12px;overflow-wrap:anywhere}
.bo-kv{display:grid;grid-template-columns:72px 1fr;gap:8px}
.bo-k{color:var(--dsw-alias-label-caption)}
.bo-report{border-top:1px dashed var(--dsw-alias-border-l3);padding-top:6px;display:grid;gap:4px}
.bo-actions{display:flex;gap:6px;flex:none}
.bo-filter{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.bo-filter .bo-input{flex:1;min-width:160px}
.bo-chip{border:1px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-secondary);border-radius:999px;padding:4px 10px;font-size:12px;cursor:pointer}
.bo-chip[data-active="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:rgba(57,100,254,.08)}
.bo-check{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.bo-error{color:#f25a5a;font-size:12px;margin:8px 0}
.bo-restore{display:flex;justify-content:space-between;align-items:center;gap:12px;border:1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary,#3964fe) 40%, transparent);border-radius:10px;padding:10px 12px;margin-bottom:12px}
`;

    function ObserveIcon({ size = 18 }) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 16 16",
          fill: "none",
          "aria-hidden": "true",
        },
        h("path", {
          d: "M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z",
          stroke: "currentColor",
          strokeWidth: "1.2",
          strokeLinejoin: "round",
        }),
        h("circle", { cx: "8", cy: "8", r: "1.8", stroke: "currentColor", strokeWidth: "1.2" }),
      );
    }

    function ObservePanel() {
      const data = useObserve();
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [tab, setTab] = React.useState("tasks");
      const [merit, setMerit] = React.useState(null);
      const [history, setHistory] = React.useState(null);
      const [detailId, setDetailId] = React.useState(null);
      const [taskFilter, setTaskFilter] = React.useState("all");
      const [taskQuery, setTaskQuery] = React.useState("");
      const [reports, setReports] = React.useState(null);

      React.useEffect(() => {
        if (!detailId) {
          setReports(null);
          return;
        }
        let alive = true;
        const load = async () => {
          try {
            const value = unwrap(await callAction("taskReports", { ticketId: detailId }));
            if (alive) setReports(value.reports ?? []);
          } catch (failure) {
            if (alive) {
              setReports([]);
              setError(failure.message);
            }
          }
        };
        void load();
        return () => {
          alive = false;
        };
      }, [detailId]);
      const [form, setForm] = React.useState({ title: "", kind: "inference", target: "", skills: "", deps: "", isolated: false });

      const state = data.state;
      const board = data.board;
      const tickets = board?.tickets ?? [];
      const hosting = state?.state === "hosting";

      React.useEffect(() => {
        if (tab !== "history" || !hosting) return;
        let alive = true;
        const load = async () => {
          try {
            const value = unwrap(await callAction("history", { limit: 50 }));
            if (alive) setHistory(value.history);
          } catch (failure) {
            if (alive) setError(failure.message);
          }
        };
        void load();
        const timer = setInterval(load, 4_000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [tab, hosting]);

      React.useEffect(() => {
        if (tab !== "merit" || !hosting) return;
        let alive = true;
        const load = async () => {
          try {
            const value = unwrap(await callAction("merit", { limit: 50 }));
            if (alive) setMerit(value.merit);
          } catch (failure) {
            if (alive) setError(failure.message);
          }
        };
        void load();
        const timer = setInterval(load, 2_000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [tab, hosting]);

      const run = async (name, args, done) => {
        setBusy(true);
        setError(null);
        try {
          unwrap(await callAction(name, args));
          done?.();
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
        }
      };

      const submit = async (event) => {
        event.preventDefault();
        const title = form.title.trim();
        if (!title) {
          setError("请填写任务标题");
          return;
        }
        if (form.kind === "workspace" && !form.target) {
          setError("改文件的任务必须指定仙徒");
          return;
        }
        const skills = form.skills.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean);
        const input = { title, kind: form.kind, required_skills: skills };
        if (form.kind === "workspace") {
          input.execution = {
            host_member_id: form.target,
            workspace_mode: form.isolated ? "isolated" : "current",
          };
        }
        if (form.target) input.assign_to = form.target;
        await run("createTask", { input }, () => setForm({ ...form, title: "", skills: "" }));
      };

      const ticketAction = (ticket, action, extra = {}) => {
        const id = ticket.ticket_id;
        if (action === "accept" || action === "reject") {
          return run("verifyTask", { ticketId: id, decision: action }, () => {});
        }
        if (action === "authorize" || action === "deny") {
          return run("authorizeTask", { ticketId: id, allow: action === "authorize" }, () => {});
        }
        if (action === "allow" || action === "reject-approval") {
          const approval = (ticket.approvals ?? [])[0];
          return run("decideApproval", {
            ticketId: id,
            approvalId: extra.approvalId ?? approval?.approval_id,
            allow: action === "allow",
          }, () => {});
        }
        return run("cancelTask", { ticketId: id, reason: "阵眼取消" }, () => {});
      };

      const restore = (accept) => run("restoreBoard", { accept }, () => {});

      const children = [];

      children.push(h("h1", { key: "title" }, "观星台"));
      children.push(
        h(
          "p",
          { key: "sub", className: "bo-sub" },
          hosting
            ? `阵「${state.room?.name ?? ""}」· ${state.room?.players ?? 0}/${state.room?.capacity ?? 0} 人 · ${board?.counts?.running ?? 0} 个执行中`
            : "当前是单机：在碧游宫客户端「联阵」页开阵后，这里显示任务板。",
        ),
      );
      if (state?.boardRestore) {
        children.push(
          h(
            "div",
            { key: "restore", className: "bo-restore" },
            h(
              "div",
              null,
              h("strong", null, `上次阵「${state.boardRestore.name || "未命名"}」还有 ${state.boardRestore.count} 个未完成任务`),
              h("div", { className: "bo-meta" }, state.boardRestore.saved_at ?? ""),
            ),
            h(
              "div",
              { className: "bo-actions" },
              h("button", { className: "bo-btn", "data-variant": "primary", disabled: busy, onClick: () => restore(true) }, "继续"),
              h("button", { className: "bo-btn", disabled: busy, onClick: () => restore(false) }, "丢弃"),
            ),
          ),
        );
      }
      if (data.error || error) children.push(h("p", { key: "err", className: "bo-error" }, data.error ?? error));

      children.push(
        h(
          "div",
          { key: "tabs", className: "bo-tabs" },
          h(
            "button",
            {
              type: "button",
              className: "bo-tab",
              "data-active": tab === "tasks" ? "true" : "false",
              onClick: () => setTab("tasks"),
            },
            "任务",
          ),
          h(
            "button",
            {
              type: "button",
              className: "bo-tab",
              "data-active": tab === "merit" ? "true" : "false",
              onClick: () => setTab("merit"),
            },
            "功德",
          ),
          h(
            "button",
            {
              type: "button",
              className: "bo-tab",
              "data-active": tab === "history" ? "true" : "false",
              onClick: () => setTab("history"),
            },
            "历史",
          ),
        ),
      );

      if (tab === "history") {
        const records = history?.records ?? [];
        children.push(
          h(
            "ul",
            { key: "history-list", className: "bo-list" },
            ...records.map((record) =>
              h(
                "li",
                { key: record.history_id, className: "bo-item", style: { display: "block" } },
                h(
                  "details",
                  null,
                  h(
                    "summary",
                    { className: "bo-main", style: { cursor: "pointer" } },
                    h("strong", null, record.title),
                    h(
                      "span",
                      { className: "bo-meta" },
                      `${STATUS_LABEL[record.status] ?? record.status} · ${record.assignee?.member_name ?? "未知仙徒"} · ${record.finished_at}${record.merit_points != null ? ` · +${record.merit_points} 功德` : ""} · ${record.reports.length} 条回禀`,
                    ),
                  ),
                  h(
                    "div",
                    { className: "bo-meta", style: { marginTop: "8px", whiteSpace: "pre-wrap" } },
                    record.reports.length
                      ? record.reports.map((item) => `[${item.seq}] ${item.status}：${item.summary}`).join("\n")
                      : "没有回禀记录",
                  ),
                ),
              ),
            ),
          ),
        );
        if (records.length === 0) children.push(h("p", { key: "history-empty", className: "bo-meta" }, "还没有已结束的任务。"));
      } else if (tab === "merit") {
        const members = merit?.members ?? [];
        const records = merit?.records ?? [];
        children.push(
          h(
            "div",
            { key: "merit-sum", className: "bo-card" },
            h("strong", null, `累计功德 ${merit?.total ?? 0}`),
            h(
              "div",
              { className: "bo-meta", style: { marginTop: "6px" } },
              members.length === 0
                ? "还没有验收通过的任务。"
                : members.map((item) => `${item.member_name || item.member_id || "未知"} ${item.points}（${item.tickets} 单）`).join(" · "),
            ),
          ),
        );
        children.push(
          h(
            "ul",
            { key: "merit-list", className: "bo-list" },
            ...records.map((record) =>
              h(
                "li",
                { key: record.merit_id, className: "bo-item" },
                h("span", { className: "bo-dot", "data-status": "completed" }),
                h(
                  "div",
                  { className: "bo-main" },
                  h("strong", null, record.title),
                  h(
                    "span",
                    { className: "bo-meta" },
                    `+${record.points} 功德 · ${record.member_name || "未知仙徒"} · ${record.verified_at}`,
                  ),
                ),
              ),
            ),
          ),
        );
      } else if (hosting) {
        const members = board?.members ?? [];
        children.push(
          h(
            "form",
            { key: "form", className: "bo-card", onSubmit: submit },
            h(
              "div",
              { className: "bo-row" },
              h("input", {
                className: "bo-input",
                style: { flex: 2 },
                placeholder: "任务标题",
                value: form.title,
                onChange: (event) => setForm({ ...form, title: event.currentTarget.value }),
              }),
              h(
                "select",
                {
                  className: "bo-select",
                  value: form.kind,
                  onChange: (event) => setForm({ ...form, kind: event.currentTarget.value }),
                },
                h("option", { value: "inference" }, "推理"),
                h("option", { value: "workspace" }, "改文件"),
              ),
              h(
                "select",
                {
                  className: "bo-select",
                  value: form.target,
                  onChange: (event) => setForm({ ...form, target: event.currentTarget.value }),
                },
                h("option", { value: "" }, "派给谁：悬赏"),
                ...members.map((member) =>
                  h("option", { key: member.member_id, value: member.member_id }, `${member.name || member.member_id}`),
                ),
              ),
              form.kind === "workspace"
                ? h(
                    "label",
                    { className: "bo-check", title: "在仙徒本机建 git worktree，改副本，不动原工作区" },
                    h("input", {
                      type: "checkbox",
                      checked: form.isolated,
                      onChange: (event) => setForm({ ...form, isolated: event.currentTarget.checked }),
                    }),
                    "隔离副本",
                  )
                : null,
              h("input", {
                className: "bo-input",
                style: { flex: 1.4 },
                placeholder: "要求神通，逗号分隔",
                value: form.skills,
                onChange: (event) => setForm({ ...form, skills: event.currentTarget.value }),
              }),
              h("button", { className: "bo-btn", "data-variant": "primary", type: "submit", disabled: busy }, "派差"),
            ),
          ),
        );

        const query = taskQuery.trim().toLowerCase();
        const visibleTickets = tickets.filter((ticket) => {
          if (taskFilter === "attention" && !ticket.attention?.requires_action) return false;
          if (taskFilter === "active" && CLOSED.has(ticket.status)) return false;
          if (!query) return true;
          return [ticket.title, ticket.goal, ticket.ticket_id, ticket.assignment?.member_name, ticket.activity]
            .filter(Boolean)
            .some((value) => String(value).toLowerCase().includes(query));
        });

        children.push(
          h(
            "div",
            { key: "filter", className: "bo-filter" },
            ...[
              ["all", "全部"],
              ["attention", "待处理"],
              ["active", "进行中"],
            ].map(([key, label]) =>
              h(
                "button",
                {
                  key,
                  type: "button",
                  className: "bo-chip",
                  "data-active": taskFilter === key ? "true" : "false",
                  onClick: () => setTaskFilter(key),
                },
                label,
              ),
            ),
            h("input", {
              className: "bo-input",
              placeholder: "搜索标题 / 仙徒 / ID",
              value: taskQuery,
              onChange: (event) => setTaskQuery(event.currentTarget.value),
            }),
          ),
        );

        children.push(
          h(
            "ul",
            { key: "list", className: "bo-list" },
            ...visibleTickets.map((ticket) => {
              const actions = [];
              if (ticket.status === "reported" || ticket.status === "verifying") {
                const label = ticket.status === "verifying" ? "复核通过" : ticket.needs_guardian ? "初验通过" : "通过";
                actions.push(h("button", { key: "a", className: "bo-btn", "data-variant": "primary", disabled: busy, onClick: () => ticketAction(ticket, "accept") }, label));
                actions.push(h("button", { key: "r", className: "bo-btn", disabled: busy, onClick: () => ticketAction(ticket, "reject") }, "驳回"));
              } else if (ticket.status === "blocked" && ticket.last_report_status === "question") {
                actions.push(
                  h(
                    "button",
                    {
                      key: "ans",
                      className: "bo-btn",
                      "data-variant": "primary",
                      disabled: busy,
                      onClick: () => {
                        const answer = window.prompt(
                          `回答仙徒的提问：\n${ticket.question?.text ?? ""}`,
                          "",
                        );
                        if (answer === null) return;
                        void run("answerQuestion", { ticketId: ticket.ticket_id, answer });
                      },
                    },
                    "回答",
                  ),
                );
              } else if ((ticket.approvals ?? []).length > 0) {
                actions.push(h("button", { key: "y", className: "bo-btn", "data-variant": "primary", disabled: busy, onClick: () => ticketAction(ticket, "allow") }, "允许一次"));
                actions.push(h("button", { key: "n", className: "bo-btn", disabled: busy, onClick: () => ticketAction(ticket, "reject-approval") }, "拒绝"));
              } else if (ticket.status === "blocked" && ticket.last_reason_code === "needs_authorization") {
                actions.push(h("button", { key: "z", className: "bo-btn", "data-variant": "primary", disabled: busy, onClick: () => ticketAction(ticket, "authorize") }, "授权"));
                actions.push(h("button", { key: "d", className: "bo-btn", disabled: busy, onClick: () => ticketAction(ticket, "deny") }, "拒绝"));
              } else if (!CLOSED.has(ticket.status)) {
                actions.push(h("button", { key: "c", className: "bo-btn", disabled: busy, onClick: () => ticketAction(ticket, "cancel") }, "取消"));
              }
              actions.push(
                h(
                  "button",
                  {
                    key: "detail",
                    className: "bo-btn",
                    onClick: () => setDetailId((current) => (current === ticket.ticket_id ? null : ticket.ticket_id)),
                  },
                  detailId === ticket.ticket_id ? "收起" : "详情",
                ),
              );
              const deadlineMs = ticket.deadline_at ? Date.parse(ticket.deadline_at) : NaN;
              const deadlineText = Number.isFinite(deadlineMs)
                ? deadlineMs <= Date.now()
                  ? " · 已到截止"
                  : ` · 截止剩 ${Math.round((deadlineMs - Date.now()) / 60_000)}m`
                : "";
              const detailOpen = detailId === ticket.ticket_id;
              const kv = (label, value) =>
                value === null || value === undefined || value === ""
                  ? null
                  : h(
                      "div",
                      { className: "bo-kv" },
                      h("span", { className: "bo-k" }, label),
                      h("span", null, value),
                    );
              const detail = detailOpen
                ? h(
                    "div",
                    { className: "bo-detail" },
                    kv("目标", ticket.goal),
                    kv("任务 ID", ticket.ticket_id),
                    kv(
                      "类型",
                      `${ticket.kind === "workspace" ? "改文件" : "推理"} · 品阶 ${ticket.tier} · ${ticket.risk}`,
                    ),
                    kv("受派", ticket.assignment?.member_name ?? (ticket.execution?.host_member_id ? "指定仙徒" : "悬赏")),
                    kv("工作区", (ticket.execution?.paths ?? []).join("、") || null),
                    kv("隔离", ticket.execution?.workspace_mode === "isolated" ? "git worktree" : null),
                    kv("依赖", (ticket.depends_on ?? []).join("、") || null),
                    kv("截止", ticket.deadline_at),
                    kv(
                      "用量",
                      ticket.usage
                        ? `in ${ticket.usage.input_tokens ?? "?"} / out ${ticket.usage.output_tokens ?? "?"}${
                            ticket.usage.provider ? ` · ${ticket.usage.provider}/${ticket.usage.model ?? ""}` : ""
                          }`
                        : null,
                    ),
                    kv(
                      "预算",
                      ticket.budget_status
                        ? `${BUDGET_LABEL[ticket.budget_status.status] ?? "预算"}${
                            Number.isFinite(ticket.budget_status.cost)
                              ? ` · ${ticket.budget_status.cost.toFixed(4)} ${ticket.budget_status.currency ?? ""}`
                              : ""
                          }`
                        : null,
                    ),
                    ticket.question
                      ? kv(
                          "提问",
                          `${ticket.question.text}${
                            ticket.question.answer === null ? "（待回答）" : ` → ${ticket.question.answer}`
                          }`,
                        )
                      : null,
                    (ticket.approvals ?? []).length > 0
                      ? kv(
                          "审批",
                          ticket.approvals
                            .map((item) => `${item.tool || "工具"}：${item.status}`)
                            .join("；"),
                        )
                      : null,
                    h(
                      "div",
                      { className: "bo-report" },
                      h("div", { className: "bo-k" }, "时间线"),
                      (ticket.events ?? []).length === 0
                        ? h("div", { className: "bo-meta" }, "暂无记录")
                        : (ticket.events ?? []).map((event) =>
                            h(
                              "div",
                              { key: `${event.at}-${event.type}` },
                              `${fmtTime(event.at)} ${event.type}${event.detail ? `：${event.detail}` : ""}`,
                            ),
                          ),
                    ),
                    h(
                      "div",
                      { className: "bo-report" },
                      h("div", { className: "bo-k" }, "回禀"),
                      reports === null
                        ? h("div", { className: "bo-meta" }, "读取中…")
                        : reports.length === 0
                          ? h("div", { className: "bo-meta" }, "没有回禀")
                          : reports.map((report) =>
                              h(
                                "div",
                                { key: report.report_id },
                                `[${report.seq}] ${report.status}：${report.summary || ""}`,
                              ),
                            ),
                    ),
                  )
                : null;
              return h(
                "li",
                { key: ticket.ticket_id, className: "bo-entry" },
                h(
                  "div",
                  {
                    className: "bo-item",
                    "data-attention": ticket.attention?.requires_action ? "true" : "false",
                  },
                  h("span", { className: "bo-dot", "data-status": ticket.status }),
                  h(
                    "div",
                    { className: "bo-main" },
                    h("strong", { title: ticket.goal || ticket.title }, ticket.title),
                    h(
                      "span",
                      { className: "bo-meta" },
                      `${STATUS_LABEL[ticket.status] ?? ticket.status} · ${ticket.kind === "workspace" ? "改文件" : "推理"} · ${ticket.assignment?.member_name ?? (ticket.execution?.host_member_id ? "指定仙徒" : "悬赏")}${ticket.depends_on?.length ? ` · 依赖 ${ticket.depends_on.length}` : ""}${ticket.needs_guardian ? " · 需护道" : ""}${ticket.status === "verifying" && ticket.reviewer_member_id ? ` · 待 ${ticket.reviewer_name || "仙徒"} 复核` : ""}${ticket.review_error === "no_reviewer" ? " · 无合格复核人" : ""}${ticket.question && ticket.question.answer === null ? ` · 提问：${String(ticket.question.text).slice(0, 40)}` : ""}${deadlineText}${ticket.budget_status ? ` · ${BUDGET_LABEL[ticket.budget_status.status] ?? "预算"}${Number.isFinite(ticket.budget_status.cost) ? ` ${ticket.budget_status.cost.toFixed(4)}` : ""}` : ""} · #${String(ticket.ticket_id).slice(-6)}${ticket.activity ? ` · ${ticket.activity}` : ""}`,
                    ),
                  ),
                  h("div", { className: "bo-actions" }, ...actions),
                ),
                detail,
              );
            }),
          ),
        );
        if (tickets.length === 0) {
          children.push(h("p", { key: "empty", className: "bo-meta" }, "还没有师门任务。"));
        } else if (visibleTickets.length === 0) {
          children.push(h("p", { key: "empty", className: "bo-meta" }, "没有匹配的任务。"));
        }
      }

      return h("div", { "data-biyou": "observe", "data-state": state?.state ?? "unknown", className: "bo-page" }, ...children);
    }

    function ObservePanelWithStyle() {
      const [mounted, setMounted] = React.useState(false);
      React.useEffect(() => {
        if (document.querySelector(`style[data-biyou-css="${STYLE_ID}"]`) === null) {
          const tag = document.createElement("style");
          tag.dataset.biyouCss = STYLE_ID;
          tag.textContent = PANEL_CSS;
          document.head.append(tag);
        }
        setMounted(true);
        return () => {
          document.querySelector(`style[data-biyou-css="${STYLE_ID}"]`)?.remove();
        };
      }, []);
      if (!mounted) return h("div", { "data-biyou": "observe", "data-state": "loading" });
      return h(ObservePanel);
    }

    /**
     * 浏览器插件体：只注册自己那一格，不替换、不复制上游的 layout / sidebar / conversation。
     *
     * 侧栏品牌行（`sidebar.brand.mark` / `brand.name`）故意不占用：dsh-web-app 的
     * ui-brand-official 会显示 deepseek 官方发行版字标。碧游宫品牌由 Electron 壳顶栏承载。
     * @param {import('@deepseek-ai/cordis').Context} ctx - 客户端根 context。
     */
    function apply(ctx) {
      ctx.slots.inject("shell.overlay", () =>
        ctx.slots.register(
          { name: "shell.overlay", id: "biyou.status" },
          createStatusPill(ctx.connection),
        ),
      );

      // 观星台：侧栏入口 + main keyed 面板（同 id 寻址）。
      ctx.slots.inject("main", () =>
        ctx.slots.register({ name: "main", key: PANEL_ID }, ObservePanelWithStyle),
      );
      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          { name: "sidebar.panellist", id: PANEL_ID, order: 50, label: "观星台" },
          ObserveIcon,
        ),
      );

      // 不注册 sidebar.brand.* —— 由 dsh-web-app 的 ui-brand-official 占用（见 apply 注释）。
    }

    const inject = ["slots", "connection"];

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
