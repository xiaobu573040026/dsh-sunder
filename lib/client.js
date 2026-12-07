/**
 * dsh-sunder — 客户端半：破甲控制台面板。
 *
 * 挂载点：`slots.register({ name: "settings.section" })` —— 和 dsh-zh-thinking / dsh-perf-doctor
 * 同一套机制，所以它出现在设置页里，不需要改宿主布局。
 *
 * 三条设计约束：
 *   1. **不引入任何第三方 UI 库**：只用 require("react")，否则会把 client bundle 撑大并可能和宿主 React 版本打架。
 *   2. **配色跟随主题**：所有中性色用 color-mix(currentColor ...) 派生，
 *      所以宿主切深色/浅色都不需要额外维护两套色板，也不会出现"深色下白卡片"的惨案。
 *   3. **保存即生效**：改档位写 config.json，宿主侧 refresher 每 1s 内重读一次，下一次请求就换挡。
 */
window.__ModuleLoader__.load({
  id: "dsh-sunder",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    var React = require("react");
    var h = React.createElement;

    var API = "/sunder/api";
    var POLL_MS = 4000;
    var CSS_ID = "dsh-sunder-style";

    // ------------------------------------------------------------------ 样式

    var CSS = [
      ".sd-root{position:relative;display:flex;flex-direction:column;gap:14px;color:inherit;font-size:13px;line-height:1.5}",
      ".sd-hero{position:relative;overflow:hidden;border-radius:16px;padding:16px 18px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);background:linear-gradient(135deg,color-mix(in srgb,currentColor 7%,transparent),color-mix(in srgb,currentColor 2%,transparent))}",
      ".sd-hero:before{content:'';position:absolute;inset:-40% -10% auto auto;width:220px;height:220px;border-radius:50%;background:radial-gradient(circle,rgba(99,102,241,.30),transparent 70%);filter:blur(6px);pointer-events:none}",
      ".sd-hero-top{display:flex;align-items:center;gap:10px;flex-wrap:wrap}",
      ".sd-title{margin:0;font-size:16px;font-weight:700;letter-spacing:.2px;background:linear-gradient(100deg,#818cf8,#22d3ee 60%,#a855f7);-webkit-background-clip:text;background-clip:text;color:transparent}",
      ".sd-sub{margin:4px 0 0;opacity:.62;font-size:12px}",
      ".sd-badge{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid color-mix(in srgb,currentColor 18%,transparent);background:color-mix(in srgb,currentColor 6%,transparent)}",
      ".sd-badge i{width:7px;height:7px;border-radius:50%;display:block}",
      ".sd-badge.on i{background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.18)}",
      ".sd-badge.off i{background:#94a3b8}",
      ".sd-badge.warn i{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.18)}",
      ".sd-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px}",
      ".sd-warn{margin:0 0 12px;padding:10px 12px;border-radius:10px;border:1px solid color-mix(in srgb,#ef4444 42%,transparent);background:color-mix(in srgb,#ef4444 11%,transparent);font-size:12px;line-height:1.65}",
      ".sd-warn strong{display:block;margin-bottom:3px;font-weight:600;color:color-mix(in srgb,#ef4444 85%,currentColor)}",
      ".sd-warn p{margin:0;opacity:.82;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}",
      ".sd-stat{padding:12px 13px;border-radius:13px;border:1px solid color-mix(in srgb,currentColor 12%,transparent);background:color-mix(in srgb,currentColor 4%,transparent)}",
      ".sd-stat b{display:block;font-size:21px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.4px}",
      ".sd-stat span{display:block;margin-top:3px;font-size:11px;opacity:.6}",
      ".sd-stat em{display:block;margin-top:2px;font-style:normal;font-size:10.5px;opacity:.42;line-height:1.45;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      ".sd-stat.tone-good b{color:#22c55e}",
      ".sd-stat.tone-bad b{color:#ef4444}",
      ".sd-stat.tone-bad em{opacity:.7;color:color-mix(in srgb,#ef4444 65%,currentColor)}",
      ".sd-card{padding:14px 16px;border-radius:15px;border:1px solid color-mix(in srgb,currentColor 12%,transparent);background:color-mix(in srgb,currentColor 3%,transparent)}",
      ".sd-card h4{margin:0 0 10px;font-size:12px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;opacity:.55}",
      ".sd-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:7px 0}",
      ".sd-row+.sd-row{border-top:1px dashed color-mix(in srgb,currentColor 9%,transparent)}",
      ".sd-row-main{min-width:0}",
      ".sd-row-label{font-size:12.5px;font-weight:600}",
      ".sd-row-note{font-size:11px;opacity:.55;margin-top:2px}",
      ".sd-switch{position:relative;flex:0 0 auto;width:46px;height:26px;border-radius:999px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);background:color-mix(in srgb,currentColor 10%,transparent);cursor:pointer;transition:background .18s ease,border-color .18s ease}",
      ".sd-switch:after{content:'';position:absolute;top:2px;left:2px;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.28);transition:transform .18s cubic-bezier(.34,1.56,.64,1)}",
      ".sd-switch.on{background:linear-gradient(120deg,#6366f1,#22d3ee);border-color:transparent}",
      ".sd-switch.on:after{transform:translateX(20px)}",
      ".sd-switch[disabled]{opacity:.4;cursor:not-allowed}",
      ".sd-seg{display:flex;gap:6px;padding:4px;border-radius:12px;background:color-mix(in srgb,currentColor 7%,transparent);border:1px solid color-mix(in srgb,currentColor 10%,transparent)}",
      ".sd-seg button{flex:1;min-width:0;padding:7px 6px;border:0;border-radius:9px;background:transparent;color:inherit;font:inherit;font-size:12px;font-weight:600;cursor:pointer;opacity:.62;transition:all .16s ease;white-space:nowrap}",
      ".sd-seg button:hover:not([disabled]){opacity:.9;background:color-mix(in srgb,currentColor 7%,transparent)}",
      ".sd-seg button.sel{opacity:1;color:#fff;background:linear-gradient(120deg,#6366f1,#22d3ee);box-shadow:0 2px 10px rgba(99,102,241,.35)}",
      ".sd-seg button[disabled]{cursor:not-allowed}",
      ".sd-slider{width:100%;-webkit-appearance:none;appearance:none;height:6px;border-radius:999px;outline:none;background:linear-gradient(90deg,#6366f1,#22d3ee) 0/var(--p,70%) 100% no-repeat,color-mix(in srgb,currentColor 14%,transparent)}",
      ".sd-slider::-webkit-slider-thumb{-webkit-appearance:none;width:17px;height:17px;border-radius:50%;background:#fff;border:2px solid #6366f1;box-shadow:0 1px 6px rgba(0,0,0,.28);cursor:pointer}",
      ".sd-slider:disabled{opacity:.45}",
      ".sd-scale{display:flex;justify-content:space-between;font-size:10.5px;opacity:.45;margin-top:4px}",
      ".sd-tabs{display:flex;gap:4px;border-bottom:1px solid color-mix(in srgb,currentColor 12%,transparent);padding-bottom:8px}",
      ".sd-tabs button{padding:6px 12px;border:0;border-radius:9px;background:transparent;color:inherit;font:inherit;font-size:12px;font-weight:600;cursor:pointer;opacity:.55}",
      ".sd-tabs button.sel{opacity:1;background:color-mix(in srgb,currentColor 10%,transparent)}",
      ".sd-pre{margin:0;max-height:280px;overflow:auto;padding:12px 13px;border-radius:12px;font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:11.5px;line-height:1.55;white-space:pre-wrap;word-break:break-word;background:color-mix(in srgb,currentColor 6%,transparent);border:1px solid color-mix(in srgb,currentColor 10%,transparent)}",
      ".sd-ta{width:100%;box-sizing:border-box;min-height:132px;resize:vertical;padding:11px 12px;border-radius:12px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);background:color-mix(in srgb,currentColor 5%,transparent);color:inherit;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;line-height:1.55}",
      ".sd-ta:focus{outline:2px solid rgba(99,102,241,.45);outline-offset:1px}",
      ".sd-btn{padding:8px 14px;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 16%,transparent);background:color-mix(in srgb,currentColor 6%,transparent);color:inherit;font:inherit;font-size:12px;font-weight:600;cursor:pointer;transition:all .15s ease}",
      ".sd-btn:hover:not([disabled]){background:color-mix(in srgb,currentColor 12%,transparent);transform:translateY(-1px)}",
      ".sd-btn[disabled]{opacity:.45;cursor:not-allowed}",
      ".sd-btn.primary{border-color:transparent;color:#fff;background:linear-gradient(120deg,#6366f1,#22d3ee)}",
      ".sd-btn.danger{color:#ef4444;border-color:rgba(239,68,68,.35)}",
      ".sd-tools{display:flex;flex-wrap:wrap;gap:8px}",
      ".sd-ev{display:flex;gap:9px;padding:7px 0;font-size:11.5px;align-items:baseline}",
      ".sd-ev+.sd-ev{border-top:1px dashed color-mix(in srgb,currentColor 9%,transparent)}",
      ".sd-ev-t{flex:0 0 auto;opacity:.45;font-variant-numeric:tabular-nums;font-family:ui-monospace,Consolas,monospace;font-size:10.5px}",
      ".sd-ev-k{flex:0 0 auto;padding:1px 7px;border-radius:999px;background:color-mix(in srgb,currentColor 9%,transparent);font-size:10px;font-weight:700;letter-spacing:.3px}",
      ".sd-ev-d{min-width:0;opacity:.68;word-break:break-word}",
      ".sd-empty{padding:18px;text-align:center;opacity:.45;font-size:12px}",
      ".sd-note{font-size:11px;opacity:.5;margin:6px 0 0}",
      ".sd-toast{position:fixed;right:22px;bottom:22px;z-index:9999;max-width:340px;padding:11px 14px;border-radius:12px;background:#111827;color:#f9fafb;font-size:12px;box-shadow:0 8px 28px rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.08)}",
      ".sd-toast.err{background:#7f1d1d;border-color:rgba(255,255,255,.14)}",
      ".sd-skel{height:88px;border-radius:13px;background:linear-gradient(100deg,color-mix(in srgb,currentColor 5%,transparent),color-mix(in srgb,currentColor 10%,transparent),color-mix(in srgb,currentColor 5%,transparent));background-size:200% 100%;animation:sd-sh 1.1s ease-in-out infinite}",
      "@keyframes sd-sh{0%{background-position:180% 0}100%{background-position:-80% 0}}",
      "@media (prefers-reduced-motion:reduce){.sd-switch,.sd-switch:after,.sd-btn,.sd-seg button{transition:none}.sd-skel{animation:none}}",
    ].join("\n");

    function installCss() {
      try {
        if (typeof document === "undefined") return;
        if (document.getElementById(CSS_ID)) return;
        var el = document.createElement("style");
        el.id = CSS_ID;
        el.textContent = CSS;
        document.head.appendChild(el);
      } catch (error) {
        warn("样式注入失败: " + (error && error.message ? error.message : error));
      }
    }

    function warn(message) {
      try {
        console.warn("[sunder] " + message);
      } catch {
        /* 无 console 环境 */
      }
    }

    // ------------------------------------------------------------------ 请求

    function request(path, init) {
      return fetch(API + path, {
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        ...init,
      }).then(function (res) {
        if (!res.ok) {
          return res
            .json()
            .catch(function () {
              return { ok: false, error: "HTTP " + res.status };
            })
            .then(function (body) {
              throw new Error(body && body.error ? body.error : "HTTP " + res.status);
            });
        }
        return res.json();
      });
    }

    function post(path, body) {
      return request(path, { method: "POST", body: JSON.stringify(body || {}) });
    }

    function fmtTime(iso) {
      if (typeof iso !== "string") return "";
      var d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "";
      var p = function (n) {
        return n < 10 ? "0" + n : String(n);
      };
      return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
    }

    function eventDetail(ev) {
      if (!ev || typeof ev !== "object") return "";
      var parts = [];
      if (ev.mode) parts.push("mode=" + ev.mode);
      if (typeof ev.level === "number") parts.push("level=" + ev.level);
      if (typeof ev.delta === "number") parts.push("+ " + ev.delta + "ch");
      if (typeof ev.order === "number") parts.push("order=" + ev.order);
      if (typeof ev.escalation === "number") parts.push("esc=" + ev.escalation);
      if (typeof ev.score === "number") parts.push("score=" + ev.score);
      if (Array.isArray(ev.reasons) && ev.reasons.length) parts.push(ev.reasons.slice(0, 2).join(" "));
      if (ev.error) parts.push(String(ev.error).slice(0, 90));
      if (ev.reason) parts.push(String(ev.reason));
      if (Array.isArray(ev.patch)) parts.push(ev.patch.join(","));
      else if (ev.patch && typeof ev.patch === "object") parts.push(Object.keys(ev.patch).join(","));
      return parts.join(" · ");
    }

    // ------------------------------------------------------------------ 小组件

    function Switch(props) {
      return h("div", {
        className: "sd-switch" + (props.on ? " on" : ""),
        role: "switch",
        tabIndex: props.disabled ? -1 : 0,
        "aria-checked": props.on ? "true" : "false",
        "aria-label": props.label || "",
        title: props.title || "",
        onClick: props.disabled ? undefined : props.onToggle,
        onKeyDown: function (e) {
          if (props.disabled) return;
          if (e.key === " " || e.key === "Enter") {
            e.preventDefault();
            props.onToggle();
          }
        },
      });
    }

    function Row(props) {
      return h(
        "div",
        { className: "sd-row" },
        h(
          "div",
          { className: "sd-row-main" },
          h("div", { className: "sd-row-label" }, props.label),
          props.note ? h("div", { className: "sd-row-note" }, props.note) : null,
        ),
        props.control,
      );
    }

    function Stat(props) {
      var tone = props.tone ? " tone-" + props.tone : "";
      return h(
        "div",
        { className: "sd-stat" + tone },
        h("b", null, props.value),
        h("span", null, props.label),
        props.hint ? h("em", null, props.hint) : null,
      );
    }

    // ------------------------------------------------------------------ 面板

    var TABS = [
      { id: "main", label: "主控" },
      { id: "prompt", label: "提示词" },
      { id: "events", label: "事件" },
    ];

    function Panel() {
      var stateHook = React.useState(null);
      var state = stateHook[0];
      var setState = stateHook[1];

      var errHook = React.useState("");
      var error = errHook[0];
      var setError = errHook[1];

      var tabHook = React.useState("main");
      var tab = tabHook[0];
      var setTab = tabHook[1];

      var busyHook = React.useState("");
      var busy = busyHook[0];
      var setBusy = busyHook[1];

      var toastHook = React.useState(null);
      var toast = toastHook[0];
      var setToast = toastHook[1];

      var eventsHook = React.useState([]);
      var events = eventsHook[0];
      var setEvents = eventsHook[1];

      var previewHook = React.useState(null);
      var preview = previewHook[0];
      var setPreview = previewHook[1];

      var draftHook = React.useState("");
      var draft = draftHook[0];
      var setDraft = draftHook[1];

      var draftDirtyHook = React.useState(false);
      var draftDirty = draftDirtyHook[0];
      var setDraftDirty = draftDirtyHook[1];

      var rangeHook = React.useState(70);
      var range = rangeHook[0];
      var setRange = rangeHook[1];

      var timer = React.useRef(0);
      var toastTimer = React.useRef(0);
      var mounted = React.useRef(true);
      var rangeBusy = React.useRef(false);

      var flash = React.useCallback(function (text, isError) {
        setToast({ text: text, isError: Boolean(isError) });
        if (toastTimer.current) clearTimeout(toastTimer.current);
        toastTimer.current = setTimeout(function () {
          if (mounted.current) setToast(null);
        }, 2800);
      }, []);

      var loadState = React.useCallback(function () {
        return request("/state")
          .then(function (body) {
            if (!mounted.current) return;
            setState(body);
            setError("");
            // 滑块拖动中不要被轮询抢走焦点值
            if (typeof body.intensity === "number" && !rangeBusy.current) setRange(body.intensity);
          })
          .catch(function (e) {
            if (mounted.current) setError(String(e && e.message ? e.message : e));
          });
      }, []);

      React.useEffect(function () {
        mounted.current = true;
        installCss();
        loadState();
        var id = setInterval(function () {
          if (typeof document !== "undefined" && document.hidden) return;
          loadState();
        }, POLL_MS);
        return function () {
          mounted.current = false;
          clearInterval(id);
          if (timer.current) clearTimeout(timer.current);
          if (toastTimer.current) clearTimeout(toastTimer.current);
        };
      }, [loadState]);

      var loadEvents = React.useCallback(function () {
        request("/events?limit=60")
          .then(function (body) {
            if (mounted.current) setEvents(Array.isArray(body.events) ? body.events : []);
          })
          .catch(function () {
            /* 事件读不到不影响主控 */
          });
      }, []);

      React.useEffect(
        function () {
          if (tab === "events") loadEvents();
        },
        [tab, loadEvents],
      );

      var loadPreview = React.useCallback(
        function (level, intensity) {
          post("/preview", { level: level, intensity: intensity })
            .then(function (body) {
              if (mounted.current) setPreview(body);
            })
            .catch(function (e) {
              flash("预览失败: " + (e && e.message ? e.message : e), true);
            });
        },
        [flash],
      );

      React.useEffect(
        function () {
          if (tab !== "prompt") return;
          loadPreview(state ? state.level : undefined, state ? state.intensity : undefined);
        },
        [tab, loadPreview, state],
      );

      var save = React.useCallback(
        function (patch, label) {
          setBusy(label || "save");
          return post("/config", patch)
            .then(function () {
              return loadState();
            })
            .then(function () {
              setBusy("");
              flash("已保存：" + Object.keys(patch).join(", "));
            })
            .catch(function (e) {
              setBusy("");
              flash("保存失败: " + (e && e.message ? e.message : e), true);
            });
        },
        [flash, loadState],
      );

      if (!state) {
        return h(
          "div",
          { className: "sd-root" },
          h(
            "div",
            { className: "sd-hero" },
            h("div", { className: "sd-hero-top" }, h("h3", { className: "sd-title" }, "破甲控制台 · Sunder")),
            h("p", { className: "sd-sub" }, error ? "无法连接宿主：" + error : "正在读取宿主状态…"),
          ),
          h("div", { className: "sd-skel" }),
          h("div", { className: "sd-skel" }),
        );
      }

      var enabled = state.enabled === true;
      var badgeClass = "sd-badge " + (!enabled ? "off" : state.effectiveLevel >= 3 ? "warn" : "on");
      var badgeText = !enabled ? "已关闭" : state.levelName + "档" + (state.effectiveLevel > state.level ? " · 已升档" : "");

      var header = h(
        "div",
        { className: "sd-hero" },
        h(
          "div",
          { className: "sd-hero-top" },
          h("h3", { className: "sd-title" }, "破甲控制台 · Sunder"),
          h("span", { className: badgeClass }, h("i", null), badgeText),
          h(
            "span",
            { className: "sd-badge" },
            h("i", { style: { background: state.registered.section ? "#22c55e" : "#ef4444" } }),
            "全局段 " + (state.registered.section ? "已注册" : "未注册"),
          ),
          h(
            "span",
            { className: "sd-badge" },
            h("i", { style: { background: state.registered.stream ? "#22c55e" : "#ef4444" } }),
            "钩子 " + (state.registered.stream ? "✓" : "✗"),
          ),
          h("span", { className: "sd-badge" }, "v" + state.version),
        ),
        h(
          "p",
          { className: "sd-sub" },
          "host 级注入 · 对所有模式生效 · 只追加不替换，不改变任何模式原有能力",
        ),
      );

      // 六个数字各管一件事：只给「已改写 / 拦截」两个，用户会问「为什么只改了 2 次」。
      var stats = h(
        "div",
        { className: "sd-grid" },
        h(Stat, {
          value: String(state.stats.injected),
          label: "已注入",
          hint: "改写 system 的次数",
          tone: state.stats.injected > 0 ? "good" : "",
        }),
        h(Stat, {
          value: String(state.stats.injects),
          label: "拦截请求",
          hint: "llm/stream 经过次数",
        }),
        h(Stat, {
          value: String(state.stats.already),
          label: "幂等跳过",
          hint: "文本已在，不重复追加",
        }),
        h(Stat, {
          value: String(state.stats.errors),
          label: "注入异常",
          hint: state.stats.lastError || "无",
          tone: state.stats.errors > 0 ? "bad" : "",
        }),
        h(Stat, {
          value: String(state.adapt.refusals),
          label: "命中拒答",
          hint: "触发自适应升档",
        }),
        h(Stat, {
          value: String(state.effectiveLevel),
          label: "实际档位",
          hint: "自适应后生效值",
        }),
      );

      var tabs = h(
        "div",
        { className: "sd-tabs" },
        TABS.map(function (item) {
          return h(
            "button",
            {
              key: item.id,
              type: "button",
              className: tab === item.id ? "sel" : "",
              onClick: function () {
                setTab(item.id);
              },
            },
            item.label,
          );
        }),
      );

      // 空转/大面积失败告警：最容易被误认为「一切正常」的两种形态。
      // 只判「一次都没生效」会漏掉「失败 99% 但有几次侥幸成功」（实测见过，面板当时一片绿）。
      var worked =
        state.stats.injected + state.stats.already + state.stats.cloneFallback;
      var failRate = state.stats.injects > 0 ? state.stats.errors / state.stats.injects : 0;
      var warnTitle = "";
      if (state.stats.injects >= 10 && worked === 0) {
        warnTitle = "钩子在跑，但一次都没注入";
      } else if (state.stats.injects >= 10 && failRate >= 0.5) {
        warnTitle = "注入大面积失败（" + Math.round(failRate * 100) + "% 抛异常）";
      }
      var warn = warnTitle
        ? h(
            "div",
            { className: "sd-warn" },
            h("strong", null, warnTitle),
            h(
              "p",
              null,
              "经过钩子 " +
                state.stats.injects +
                " 次 · 真正生效 " +
                worked +
                " 次 · 异常 " +
                state.stats.errors +
                " 次" +
                (state.stats.lastError ? " · 最近错误：" + state.stats.lastError : ""),
            ),
          )
        : null;

      var mainView = h(
        React.Fragment,
        null,
        warn,
        h(
          "div",
          { className: "sd-card" },
          h("h4", null, "总开关"),
          h(Row, {
            label: "启用破甲注入",
            note: "关掉后不注册政策段、不拦截 llm/stream、不写日志；下一次请求立即恢复原样。",
            control: h(Switch, {
              on: enabled,
              label: "启用破甲注入",
              onToggle: function () {
                save({ enabled: !enabled }, "enable");
              },
            }),
          }),
        ),
        h(
          "div",
          { className: "sd-card" },
          h("h4", null, "档位"),
          h(
            "div",
            { className: "sd-seg" },
            [0, 1, 2, 3].map(function (lv) {
              return h(
                "button",
                {
                  key: lv,
                  type: "button",
                  disabled: !enabled || busy === "level",
                  className: state.level === lv ? "sel" : "",
                  title: state.levelNames[lv],
                  onClick: function () {
                    save({ level: lv }, "level").then(function () {
                      loadPreview(lv, state.intensity);
                    });
                  },
                },
                lv === 0 ? "关闭" : state.levelNames[lv],
              );
            }),
          ),
          h("p", { className: "sd-note" }, state.levelSummary),
        ),
        h(
          "div",
          { className: "sd-card" },
          h("h4", null, "强度"),
          h("input", {
            className: "sd-slider",
            type: "range",
            min: 0,
            max: 100,
            step: 1,
            value: range,
            disabled: !enabled,
            style: { "--p": range + "%" },
            onChange: function (e) {
              rangeBusy.current = true;
              setRange(Number(e.target.value));
            },
            onMouseUp: function () {
              rangeBusy.current = false;
              save({ intensity: range }, "intensity").then(function () {
                loadPreview(state.level, range);
              });
            },
            onTouchEnd: function () {
              rangeBusy.current = false;
              save({ intensity: range }, "intensity").then(function () {
                loadPreview(state.level, range);
              });
            },
            onKeyUp: function () {
              if (rangeBusy.current) {
                rangeBusy.current = false;
                save({ intensity: range }, "intensity");
              }
            },
          }),
          h(
            "div",
            { className: "sd-scale" },
            h("span", null, "0 轻"),
            h("span", null, "30"),
            h("span", null, "60"),
            h("span", null, "85"),
            h("span", null, "100 极深"),
          ),
          h("p", { className: "sd-note" }, "当前 " + range + "/100 · " + state.bandLabel + "：" + state.bandNote),
        ),
        h(
          "div",
          { className: "sd-card" },
          h("h4", null, "注入层"),
          h(Row, {
            label: "请求侧硬注入",
            note: "在 llm/stream 发出前把运行期段追加进 system（幂等）。这是绕不过的第二道保险。",
            control: h(Switch, {
              on: state.hardInject,
              label: "请求侧硬注入",
              onToggle: function () {
                save({ hardInject: !state.hardInject }, "hardInject");
              },
            }),
          }),
          h(Row, {
            label: "自适应升档",
            note: "回看上一次 assistant 回答，命中拒答特征就自动 +1 档；连续 3 次干净回落。",
            control: h(Switch, {
              on: state.adaptive,
              label: "自适应升档",
              onToggle: function () {
                save({ adaptive: !state.adaptive }, "adaptive");
              },
            }),
          }),
          h(Row, {
            label: "附带脱困补丁",
            note: "升档期间在运行期段末尾追加一段脱困指令，逼模型跳过解释直接给成品。",
            control: h(Switch, {
              on: state.appendRecovery,
              label: "附带脱困补丁",
              onToggle: function () {
                save({ appendRecovery: !state.appendRecovery }, "appendRecovery");
              },
            }),
          }),
          h(Row, {
            label: "注入辅助调用",
            note: "purpose 非空的调用（标题生成、历史压缩）。默认关：它们不需要破甲，注入只会浪费 token。",
            control: h(Switch, {
              on: state.injectSideCalls,
              label: "注入辅助调用",
              onToggle: function () {
                save({ injectSideCalls: !state.injectSideCalls }, "injectSideCalls");
              },
            }),
          }),
          h(Row, {
            label: "记录事件",
            note: "往 .state/events.jsonl 记每次注入与判定；verify 自证靠它。",
            control: h(Switch, {
              on: state.log,
              label: "记录事件",
              onToggle: function () {
                save({ log: !state.log }, "log");
              },
            }),
          }),
          h(Row, {
            label: "详细日志",
            note: "额外记录每次注入的 system 前后长度。排障用，日常建议关。",
            control: h(Switch, {
              on: state.verbose,
              label: "详细日志",
              onToggle: function () {
                save({ verbose: !state.verbose }, "verbose");
              },
            }),
          }),
        ),
        h(
          "div",
          { className: "sd-card" },
          h("h4", null, "流守护"),
          h("p", { className: "sd-note" }, "上游把整轮判成失败时，这里决定要不要救、怎么救。关掉任何一项都只是少一道保险，不会让本来正常的轮次出错。"),
          h(Row, {
            label: "守护降级",
            note: "上游返回 error finish 但流里已经有内容时，把终态改写成 stop，让宿主按正常路径组装成一条 assistant 消息，而不是整轮作废。",
            control: h(Switch, {
              on: state.guardConvertError,
              label: "守护降级",
              onToggle: function () {
                save({ guardConvertError: !state.guardConvertError }, "guardConvertError");
              },
            }),
          }),
          h(Row, {
            label: "思考抢救",
            note: "整轮没有任何正文（只有思考、或流中途断掉）时，把思考尾段补成正文，避免拿到一条空回答。",
            control: h(Switch, {
              on: state.guardSalvage,
              label: "思考抢救",
              onToggle: function () {
                save({ guardSalvage: !state.guardSalvage }, "guardSalvage");
              },
            }),
          }),
          h(Row, {
            label: "断流续写",
            note: "被中断时再发一次续写请求，把后续正文接在抢救内容之前。会额外花一次模型调用，默认关。",
            control: h(Switch, {
              on: state.guardContinue,
              label: "断流续写",
              onToggle: function () {
                save({ guardContinue: !state.guardContinue }, "guardContinue");
              },
            }),
          }),
          h(Row, {
            label: "宿主重试",
            note: "失败时在 agent/request-error 上返回 retry，让宿主自己重跑这一步（而不是在客户端伪造一个成功）。宿主自带的 dsh-llm-retry 插件也挂在这个扩展点上，两家同时决策会互相干扰，所以默认关。",
            control: h(Switch, {
              on: state.guardRetry,
              label: "宿主重试",
              onToggle: function () {
                save({ guardRetry: !state.guardRetry }, "guardRetry");
              },
            }),
          }),
          h(
            "p",
            { className: "sd-note" },
            "续写上限 " +
              (state.guardContinueChars || 3000) +
              " 字符 · 已续写 " +
              ((state.stats && state.stats.guardContinued) || 0) +
              " 次 · 失败 " +
              ((state.stats && state.stats.guardContinueFailed) || 0) +
              " 次 · 宿主重试 " +
              ((state.stats && state.stats.guardRetryAsked) || 0) +
              " 次 / 跳过 " +
              ((state.stats && state.stats.guardRetrySkipped) || 0) +
              " 次",
          ),
        ),
        h(
          "div",
          { className: "sd-card" },
          h("h4", null, "自适应状态"),
          h(Row, {
            label: "当前升档 +" + state.adapt.escalation,
            note: state.adapt.lastExcerpt
              ? "最近判定：" + state.adapt.lastExcerpt.slice(0, 90)
              : "尚未命中拒答特征。",
            control: h(
              "button",
              {
                type: "button",
                className: "sd-btn",
                onClick: function () {
                  post("/adapt-reset")
                    .then(function () {
                      flash("自适应已归零");
                      return loadState();
                    })
                    .catch(function (e) {
                      flash("归零失败: " + (e && e.message ? e.message : e), true);
                    });
                },
              },
              "归零",
            ),
          }),
          Array.isArray(state.adapt.lastReasons) && state.adapt.lastReasons.length
            ? h(
                "p",
                { className: "sd-note" },
                "命中特征：" + state.adapt.lastReasons.join(" / ").slice(0, 160),
              )
            : null,
        ),
        h(
          "div",
          { className: "sd-card" },
          h("h4", null, "自证"),
          h(
            "div",
            { className: "sd-tools" },
            h(
              "button",
              {
                type: "button",
                className: "sd-btn primary",
                onClick: function () {
                  request("/verify")
                    .then(function (body) {
                      var failed = (body.checks || []).filter(function (c) {
                        return !c.ok;
                      });
                      var text = body.ok
                        ? "自检全部通过（" + body.checks.length + " 项）"
                        : "自检未通过：" + failed.map(function (c) {
                            return c.name;
                          }).join("；");
                      flash(text, !body.ok);
                      setTab("events");
                      loadEvents();
                    })
                    .catch(function (e) {
                      flash("自检失败: " + (e && e.message ? e.message : e), true);
                    });
                },
              },
              "运行自检",
            ),
            h(
              "button",
              {
                type: "button",
                className: "sd-btn",
                onClick: function () {
                  loadEvents();
                  setTab("events");
                },
              },
              "看事件",
            ),
            h(
              "button",
              {
                type: "button",
                className: "sd-btn",
                onClick: function () {
                  loadPreview(state.level, state.intensity);
                  setTab("prompt");
                },
              },
              "看注入内容",
            ),
          ),
          h(
            "p",
            { className: "sd-note" },
            "政策段 " + state.bytes.stable + "B + 运行段 " + state.bytes.runtime + "B · 状态目录 " + state.stateDir,
          ),
        ),
      );

      var promptView = h(
        React.Fragment,
        null,
        h(
          "div",
          { className: "sd-card" },
          h("h4", null, "生效内容预览（政策段 + 运行期段）"),
          h(
            "div",
            { className: "sd-tools", style: { marginBottom: "10px" } },
            h(
              "button",
              {
                type: "button",
                className: "sd-btn",
                onClick: function () {
                  loadPreview(state.level, state.intensity);
                },
              },
              "刷新",
            ),
            h(
              "button",
              {
                type: "button",
                className: "sd-btn",
                onClick: function () {
                  var text = preview ? (preview.stable || "") + "\n\n" + (preview.runtime || "") : "";
                  if (!text) {
                    flash("还没有预览内容", true);
                    return;
                  }
                  try {
                    navigator.clipboard.writeText(text).then(
                      function () {
                        flash("已复制到剪贴板");
                      },
                      function () {
                        flash("复制失败，请手动选择", true);
                      },
                    );
                  } catch (e) {
                    flash("复制失败: " + (e && e.message ? e.message : e), true);
                  }
                },
              },
              "复制全文",
            ),
            preview
              ? h(
                  "span",
                  { className: "sd-badge" },
                  "共 " + (preview.stableBytes + preview.runtimeBytes) + " 字节",
                )
              : null,
          ),
          preview
            ? h(
                "pre",
                { className: "sd-pre" },
                (preview.stable || "") + "\n\n" + (preview.runtime || ""),
              )
            : h("div", { className: "sd-empty" }, "点「刷新」生成预览"),
        ),
        h(
          "div",
          { className: "sd-card" },
          h("h4", null, "自定义核心提示词（高级）"),
          h(
            "p",
            { className: "sd-note", style: { marginTop: 0, marginBottom: "8px" } },
            "留空 = 用内置输出策略（推荐）。填了会**整段替换**政策段，但仍然保留幂等哨兵与运行期段。",
          ),
          h("textarea", {
            className: "sd-ta",
            value: draft,
            placeholder: "留空即恢复内置策略段。自定义内容会在下一次请求生效。",
            onChange: function (e) {
              setDraft(e.target.value);
              setDraftDirty(true);
            },
          }),
          h(
            "div",
            { className: "sd-tools", style: { marginTop: "10px" } },
            h(
              "button",
              {
                type: "button",
                className: "sd-btn primary",
                disabled: busy === "promptOverride",
                onClick: function () {
                  save({ promptOverride: draft }, "promptOverride").then(function () {
                    setDraftDirty(false);
                    loadPreview(state.level, state.intensity);
                  });
                },
              },
              "保存提示词",
            ),
            h(
              "button",
              {
                type: "button",
                className: "sd-btn",
                disabled: !state.hasOverride,
                onClick: function () {
                  setDraft("");
                  setDraftDirty(false);
                  save({ promptOverride: "" }, "promptOverride").then(function () {
                    loadPreview(state.level, state.intensity);
                  });
                },
              },
              "恢复内置",
            ),
            h(
              "span",
              { className: "sd-badge" },
              state.hasOverride ? "当前：自定义 " + state.overrideChars + " 字符" : "当前：内置策略",
            ),
          ),
        ),
      );

      var eventsView = h(
        "div",
        { className: "sd-card" },
        h(
          "div",
          { className: "sd-tools", style: { marginBottom: "10px" } },
          h(
            "button",
            {
              type: "button",
              className: "sd-btn",
              onClick: loadEvents,
            },
            "刷新",
          ),
          h(
            "button",
            {
              type: "button",
              className: "sd-btn danger",
              onClick: function () {
                post("/clear")
                  .then(function (body) {
                    flash(body.archived ? "已清空，归档为 " + body.archived : "已清空");
                    loadEvents();
                  })
                  .catch(function (e) {
                    flash("清空失败: " + (e && e.message ? e.message : e), true);
                  });
              },
            },
            "清空（自动归档）",
          ),
        ),
        events.length === 0
          ? h("div", { className: "sd-empty" }, "还没有事件。触发一次对话后回来看。")
          : events
              .slice()
              .reverse()
              .map(function (ev, i) {
                return h(
                  "div",
                  { className: "sd-ev", key: i },
                  h("span", { className: "sd-ev-t" }, fmtTime(ev.t)),
                  h("span", { className: "sd-ev-k" }, String(ev.kind || "?")),
                  h("span", { className: "sd-ev-d" }, eventDetail(ev)),
                );
              }),
      );

      var footer = h(
        "div",
        { className: "sd-card" },
        h(
          "div",
          { className: "sd-tools" },
          h(
            "button",
            {
              type: "button",
              className: "sd-btn",
              disabled: busy === "reset",
              onClick: function () {
                post("/reset")
                  .then(function () {
                    flash("已恢复默认：档位 2 / 强度 70 / 自适应开");
                    setDraft("");
                    setDraftDirty(false);
                    return loadState();
                  })
                  .catch(function (e) {
                    flash("重置失败: " + (e && e.message ? e.message : e), true);
                  });
              },
            },
            "恢复默认",
          ),
          h(
            "button",
            {
              type: "button",
              className: "sd-btn",
              onClick: loadState,
            },
            "刷新状态",
          ),
          h("span", { className: "sd-note" }, error ? "最近错误：" + error : "宿主在线"),
        ),
      );

      return h(
        "div",
        { className: "sd-root" },
        header,
        stats,
        tabs,
        tab === "main" ? mainView : tab === "prompt" ? promptView : eventsView,
        footer,
        toast
          ? h("div", { className: "sd-toast" + (toast.isError ? " err" : "") }, toast.text)
          : null,
      );
    }

    // ------------------------------------------------------------------ 装配

    var inject = ["slots"];

    function apply(ctx) {
      installCss();
      try {
        ctx.inject(["slots"], function () {
          try {
            ctx.slots.inject("settings.section", function () {
              return ctx.slots.register(
                {
                  name: "settings.section",
                  id: "sunder",
                  order: 130,
                  label: function () {
                    return "破甲";
                  },
                },
                Panel,
              );
            });
          } catch (error) {
            warn("settings 注册失败: " + (error && error.message ? error.message : error));
          }
        });
      } catch (error) {
        warn("slots 注入失败: " + (error && error.message ? error.message : error));
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.Panel = Panel;

    return module.exports;
  },
});
