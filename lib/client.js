window.__ModuleLoader__.load({
  id: "dsh-pin-workspaces",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    "use strict";

    // dsh-pin-workspaces 客户端半侧：只负责界面。
    // 排序与持久化都在宿主半侧（/state 路由 + 注册表 insertBefore）。
    // 图钉不插进工作区行内部：那会和 React 的渲染抢 DOM。
    // 这里用固定定位的叠加层，按钮按行矩形自己摆位，完全不碰 DSH 的 DOM 树。

    var ROUTE = "/dsh-pin-workspaces";
    var ROW_SELECTOR = 'div[data-row-key^="workspace:"]';
    var SESSION_ROW_SELECTOR = 'div[data-row-key^="session:"][aria-selected="true"]';
    var ROW_KEY_PREFIX = "workspace:";
    var SESSION_KEY_PREFIX = "session:";
    var BTN_CLASS = "dsh-pinws-btn";
    var BTN_ON_CLASS = "dsh-pinws-btn--on";
    var BTN_HOT_CLASS = "dsh-pinws-btn--hot";
    var STYLE_ID = "dsh-pinws-style";
    var LAYER_CLASS = "dsh-pinws-layer";
    var ACCENT = "var(--dsw-alias-state-business-primary, #6b8cff)";
    var POLL_MS = 2500;
    // 同一个工作区的活跃上报在这段时间内只发一次，避免每按一次回车都打一次路由。
    var ACTIVE_REPORT_MS = 4000;
    var CLIENT_VERSION = "0.4.1";
    var PIN_SIZE = 20;
    var PIN_RIGHT_GAP = 86;

    var isZh = (function () {
      try {
        var langs = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || ""];
        return String(langs[0] || "").toLowerCase().indexOf("zh") === 0;
      } catch (e) {
        return true;
      }
    })();

    var TEXT = {
      pin: isZh ? "置顶工作区" : "Pin workspace",
      unpin: isZh ? "取消置顶工作区" : "Unpin workspace",
      pinFailed: isZh ? "置顶失败" : "Pin failed",
      unpinFailed: isZh ? "取消置顶失败" : "Unpin failed",
      section: isZh ? "工作区置顶" : "Pinned workspaces",
    };

    var PIN_SVG =
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M9.9 1.6l4.5 4.5-1.8.8-4 4-.5 2.3-1 .4-1.2-3.5-3.5-1.2.4-1 2.3-.5 4-4 .8-1.8Z" ' +
      'stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/>' +
      '<path d="M5.4 10.6 1.9 14.1" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>' +
      "</svg>";

    var CSS = [
      "." + LAYER_CLASS + "{position:fixed;inset:0;z-index:30;pointer-events:none}",
      // left/top 固定为 0，位置交给 transform：逐帧改写不会触发重排。
      "." + BTN_CLASS + "{position:absolute;left:0;top:0;display:inline-flex;align-items:center;justify-content:center;width:" + PIN_SIZE + "px;height:" + PIN_SIZE + "px;padding:0;margin:0;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8a8a);cursor:pointer;pointer-events:none;opacity:0;will-change:transform;transition:opacity .12s ease,background-color .12s ease,color .12s ease;z-index:1}",
      // 未悬停且未置顶的图钉不可见，必须放行点击，否则会挡住工作区行本身。
      "." + BTN_CLASS + "--hot{opacity:1;pointer-events:auto}",
      "." + BTN_CLASS + ":hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.09));color:var(--dsw-alias-label-primary,#fff)}",
      "." + BTN_CLASS + "--on{opacity:1;pointer-events:auto;color:" + ACCENT + "}",
      "." + BTN_CLASS + "--on:hover{color:" + ACCENT + "}",
      ".dsh-pinws-toast{position:fixed;left:50%;bottom:32px;transform:translateX(-50%);z-index:99999;padding:8px 14px;border-radius:8px;background:var(--dsw-alias-bg-overlay,#2a2a2a);color:var(--dsw-alias-label-primary,#fff);font-size:13px;line-height:18px;box-shadow:0 4px 16px rgba(0,0,0,.25)}",
    ].join("\n");

    var snapshot = { pinnedWorkspaceIds: [], workspaces: [] };
    var ownerBySession = Object.create(null);
    var subscribers = new Set();
    var buttons = new Map();
    var clipCache = new WeakMap();
    var pending = Object.create(null);
    var disposed = false;
    var styleEl = null;
    var rowStyleEl = null;
    var layerEl = null;
    var pollTimer = null;
    var reportTimer = null;
    var rafId = null;
    var ctxRef = null;
    var ctxKeys = [];
    var reported = false;
    var hoverId = null;
    var lastClickedId = null;
    var lastReportedId = null;
    var lastReportedAt = 0;
    var menuStatus = "none";
    var menuError = "";

    function noop() {}

    async function call(path, payload) {
      var init = payload === undefined
        ? { method: "GET" }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) };
      init.credentials = "same-origin";
      init.cache = "no-store";
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        init.signal = AbortSignal.timeout(12000);
      }
      var response = await fetch(ROUTE + path, init);
      if (!response.ok) throw new Error("dsh-pin-workspaces: HTTP " + response.status);
      return response.json();
    }

    function rebuildOwnerIndex() {
      var next = Object.create(null);
      for (var i = 0; i < snapshot.workspaces.length; i += 1) {
        var row = snapshot.workspaces[i];
        for (var j = 0; j < row.sessionIds.length; j += 1) next[row.sessionIds[j]] = row.id;
      }
      ownerBySession = next;
    }

    function absorb(data) {
      var ids = Array.isArray(data && data.pinnedWorkspaceIds) ? data.pinnedWorkspaceIds : [];
      var list = Array.isArray(data && data.workspaces) ? data.workspaces : [];
      snapshot = {
        pinnedWorkspaceIds: ids.filter(function (id) { return typeof id === "string" && id !== ""; }),
        workspaces: list
          .filter(function (row) { return row && typeof row.id === "string"; })
          .map(function (row) {
            return {
              id: row.id,
              title: typeof row.title === "string" ? row.title : "",
              sessionIds: Array.isArray(row.sessionIds)
                ? row.sessionIds.filter(function (sid) { return typeof sid === "string" && sid !== ""; })
                : [],
            };
          }),
      };
      rebuildOwnerIndex();
      paint();
      notify();
      return snapshot;
    }

    function notify() {
      for (var listener of Array.from(subscribers)) {
        try {
          listener(snapshot);
        } catch (error) {
          console.error("[dsh-pin-workspaces] refresh subscriber failed", error);
        }
      }
    }

    // 诊断信息走 query 参数：POST /report 在这套环境里没有回音，而 /state 已证明可靠。
    function diagQuery() {
      var parts = ["v=" + CLIENT_VERSION];
      try { parts.push("rows=" + rows().length); } catch (e) {}
      try { parts.push("cm=" + (ctxRef && ctxRef.contextMenus ? "1" : "0")); } catch (e) {}
      try { parts.push("sl=" + (ctxRef && ctxRef.slots ? "1" : "0")); } catch (e) {}
      try { parts.push("ms=" + encodeURIComponent(menuStatus)); } catch (e) {}
      try { if (menuError) parts.push("me=" + encodeURIComponent(String(menuError).slice(0, 160))); } catch (e) {}
      try { parts.push("ck=" + encodeURIComponent(ctxKeys.slice(0, 40).join(","))); } catch (e) {}
      return parts.join("&");
    }

    function refresh() {
      return call("/state?" + diagQuery()).then(absorb);
    }

    function pinnedSet() {
      var out = Object.create(null);
      for (var i = 0; i < snapshot.pinnedWorkspaceIds.length; i += 1) out[snapshot.pinnedWorkspaceIds[i]] = true;
      return out;
    }

    function ensureStyle() {
      if (styleEl && styleEl.parentNode) return styleEl;
      styleEl = document.createElement("style");
      styleEl.id = STYLE_ID;
      styleEl.textContent = CSS;
      (document.head || document.documentElement).appendChild(styleEl);
      return styleEl;
    }

    function ensureRowStyle() {
      if (rowStyleEl && rowStyleEl.parentNode) return rowStyleEl;
      rowStyleEl = document.createElement("style");
      rowStyleEl.id = STYLE_ID + "-rows";
      (document.head || document.documentElement).appendChild(rowStyleEl);
      return rowStyleEl;
    }

    function selectorValue(id) {
      return String(id).replace(/["\\]/g, function (character) { return "\\" + character; });
    }

    function paint() {
      var el = ensureRowStyle();
      var css = "";
      for (var i = 0; i < snapshot.pinnedWorkspaceIds.length; i += 1) {
        var selector = '[data-row-key="workspace:' + selectorValue(snapshot.pinnedWorkspaceIds[i]) + '"]';
        css += selector + " { color: " + ACCENT + "; }\n";
        css += selector + " > span:nth-child(-n + 2) { color: inherit; }\n";
      }
      // 置顶集合没变就不重写样式表：每 2.5 秒轮询都会走到这里。
      if (el.textContent !== css) el.textContent = css;
    }

    function rows() {
      try {
        return document.querySelectorAll(ROW_SELECTOR);
      } catch (e) {
        return [];
      }
    }

    function toast(message) {
      var node = document.createElement("div");
      node.className = "dsh-pinws-toast";
      node.textContent = message;
      node.setAttribute("role", "status");
      document.body.appendChild(node);
      setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 2400);
    }

    function closestButton(node) {
      try {
        return node && node.closest ? node.closest("." + BTN_CLASS) : null;
      } catch (e) {
        return null;
      }
    }

    function rowIdOf(node, prefix, selector) {
      var row = null;
      try { row = node && node.closest ? node.closest(selector) : null; } catch (e) { row = null; }
      if (!row) return null;
      var key = row.getAttribute("data-row-key") || "";
      if (key.indexOf(prefix) !== 0) return null;
      var id = key.slice(prefix.length);
      return id || null;
    }

    function workspaceIdOf(node) {
      return rowIdOf(node, ROW_KEY_PREFIX, ROW_SELECTOR);
    }

    function sessionIdOf(node) {
      return rowIdOf(node, SESSION_KEY_PREFIX, 'div[data-row-key^="session:"]');
    }

    // 当前打开的会话：侧栏用 aria-selected 标记选中行。
    function currentSessionId() {
      try {
        var node = document.querySelector(SESSION_ROW_SELECTOR);
        if (!node) return null;
        var key = node.getAttribute("data-row-key") || "";
        return key.indexOf(SESSION_KEY_PREFIX) === 0 ? key.slice(SESSION_KEY_PREFIX.length) || null : null;
      } catch (e) {
        return null;
      }
    }

    // 当前会话属于哪个工作区；找不到就退回「最后点过的工作区」。
    function activeWorkspaceId() {
      var session = currentSessionId();
      if (session !== null) {
        var owner = ownerBySession[session];
        if (owner) return owner;
      }
      return lastClickedId;
    }

    function applyHot() {
      buttons.forEach(function (btn, bid) {
        var hot = bid === hoverId;
        if (btn.classList.contains(BTN_HOT_CLASS) !== hot) btn.classList.toggle(BTN_HOT_CLASS, hot);
      });
    }

    function onPointerOver(event) {
      if (disposed) return;
      // 指针落在图钉上时保持当前行的悬停状态，否则从行挪到图钉的瞬间图钉会消失。
      var id = closestButton(event.target) ? hoverId : workspaceIdOf(event.target);
      if (id === hoverId) return;
      hoverId = id;
      applyHot();
    }

    function onPointerOut(event) {
      if (disposed || hoverId === null) return;
      var to = event && event.relatedTarget;
      // 移到另一行或图钉上：交给 pointerover 换目标。
      if (to && (closestButton(to) || workspaceIdOf(to))) return;
      hoverId = null;
      applyHot();
    }

    function stopOnButton(event) {
      if (!closestButton(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
    }

    function onLayerClick(event) {
      var btn = closestButton(event.target);
      if (!btn) return;
      event.preventDefault();
      event.stopPropagation();
      var id = btn.getAttribute("data-ws-id");
      if (id) toggle(id);
    }

    // 点工作区行只记录「当前在看哪个工作区」；点会话行则记下它所属的工作区。
    // 单纯切换工作区不算交流，不上报活跃。
    function onDocumentClick(event) {
      if (disposed) return;
      if (event && event.button !== undefined && event.button !== 0) return;
      if (closestButton(event.target)) return;
      var session = sessionIdOf(event.target);
      if (session !== null) {
        var owner = ownerBySession[session];
        if (owner) lastClickedId = owner;
      } else {
        var workspace = workspaceIdOf(event.target);
        if (workspace) lastClickedId = workspace;
      }
      if (isSendTarget(event.target)) reportActivity();
    }

    function isEditable(node) {
      var el = node && node.nodeType === 3 ? node.parentElement : node;
      if (!el || !el.closest) return false;
      try { return el.closest("textarea, [contenteditable='true'], [contenteditable='']") !== null; } catch (e) { return false; }
    }

    function isSendTarget(node) {
      var el = node && node.closest ? node.closest("button, [role='button']") : null;
      if (!el) return false;
      var label = "";
      try {
        label = (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "") + " " + (el.getAttribute("data-testid") || "");
      } catch (e) {}
      return /发送|send|submit/i.test(label);
    }

    // 编辑区里直接回车发送，也算产生了新交流。
    function onKeyDown(event) {
      if (disposed) return;
      if (event.key !== "Enter" || event.isComposing) return;
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      if (!isEditable(event.target)) return;
      reportActivity();
    }

    function reportActivity() {
      if (disposed) return;
      var id = activeWorkspaceId();
      if (!id) return;
      var now = Date.now();
      if (id === lastReportedId && now - lastReportedAt < ACTIVE_REPORT_MS) return;
      lastReportedId = id;
      lastReportedAt = now;
      call("/active", { workspaceId: id }).catch(noop);
    }

    function ensureLayer() {
      if (layerEl && layerEl.parentNode) return layerEl;
      layerEl = document.createElement("div");
      layerEl.className = LAYER_CLASS;
      layerEl.addEventListener("pointerdown", stopOnButton, true);
      layerEl.addEventListener("mousedown", stopOnButton, true);
      layerEl.addEventListener("click", onLayerClick);
      (document.body || document.documentElement).appendChild(layerEl);
      return layerEl;
    }

    function ensureButton(id) {
      var btn = buttons.get(id);
      if (btn && btn.parentNode) return btn;
      var layer = ensureLayer();
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = BTN_CLASS;
      btn.setAttribute("data-ws-id", id);
      btn.innerHTML = PIN_SVG;
      layer.appendChild(btn);
      buttons.set(id, btn);
      applyHot();
      return btn;
    }

    // 图钉水平锚点：从行右缘往左的固定距离，与行内按钮彻底解耦。
    // 行宽 264 时「加号」在 left=204 宽 24，「⋯」在 left=233；
    // 图钉宽 20，放在加号左缘外侧 6px：204 - 26 = 178 = 264 - 86。
    // 不再量行内按钮：它们只在 hover 时渲染，照着量会在鼠标进入的瞬间改变基准。
    // 工作区列表是滚动容器：行滚出列表后 getBoundingClientRect 仍可能落在
    // 视口内（例如顶部的「新会话」按钮区域），叠加层必须再按裁剪祖先判一次。
    function clipElementOf(row) {
      if (clipCache.has(row)) return clipCache.get(row);
      var node = row.parentElement || row.parentNode;
      var found = null;
      while (node && node !== document.body) {
        var style = null;
        try {
          style = typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
        } catch (e) {
          style = null;
        }
        if (style && /(auto|scroll|hidden|clip)/.test(String(style.overflowY || ""))) {
          found = node;
          break;
        }
        node = node.parentElement || node.parentNode;
      }
      clipCache.set(row, found);
      return found;
    }

    function reposition() {
      if (disposed) return;
      if (typeof document === "undefined" || !document.body) return;
      ensureLayer();
      var nodes = rows();
      var pinned = pinnedSet();
      var seen = Object.create(null);
      var vh = window.innerHeight || 0;
      var vw = window.innerWidth || 0;
      for (var i = 0; i < nodes.length; i += 1) {
        var row = nodes[i];
        var workspaceId = workspaceIdOf(row);
        if (!workspaceId) continue;
        var rect = row.getBoundingClientRect();
        if (!rect || rect.width === 0) continue;
        var btn = ensureButton(workspaceId);
        seen[workspaceId] = true;
        var clip = clipElementOf(row);
        var clipRect = clip ? clip.getBoundingClientRect() : null;
        if (clipRect && (
          rect.top < clipRect.top - 0.5 ||
          rect.bottom > clipRect.bottom + 0.5 ||
          rect.left < clipRect.left - 0.5 ||
          rect.right > clipRect.right + 0.5
        )) {
          if (btn.style.display !== "none") btn.style.display = "none";
          continue;
        }
        if (rect.bottom < -8 || rect.top > vh + 8) {
          if (btn.style.display !== "none") btn.style.display = "none";
          continue;
        }
        if (btn.style.display === "none") btn.style.display = "";
        // 水平位置只由行右缘决定：滚动、换行、悬停都不会让它左右动。
        var x = Math.max(2, Math.min(Math.round(rect.right - PIN_RIGHT_GAP), vw - PIN_SIZE - 6));
        var y = Math.round(rect.top + (rect.height - PIN_SIZE) / 2);
        var transform = "translate3d(" + x + "px," + y + "px,0)";
        if (btn.style.transform !== transform) btn.style.transform = transform;
        var on = pinned[workspaceId] === true;
        if (btn.classList.contains(BTN_ON_CLASS) !== on) btn.classList.toggle(BTN_ON_CLASS, on);
        var label = on ? TEXT.unpin : TEXT.pin;
        if (btn.title !== label) {
          btn.title = label;
          btn.setAttribute("aria-label", label);
          btn.setAttribute("aria-pressed", on ? "true" : "false");
        }
      }
      buttons.forEach(function (value, id) {
        if (seen[id]) return;
        if (value.parentNode) value.parentNode.removeChild(value);
        buttons.delete(id);
      });
    }

    // 逐帧同步：滚动、行展开动画、侧栏拖宽都靠同一帧的矩形自然跟上。
    // 600ms 轮询 + 90ms 防抖的离散采样会造成「图钉慢半拍」的观感。
    function startLoop() {
      if (rafId !== null || typeof requestAnimationFrame !== "function") return;
      var frame = function () {
        rafId = null;
        if (disposed) return;
        reposition();
        rafId = requestAnimationFrame(frame);
      };
      rafId = requestAnimationFrame(frame);
    }

    function toggle(id) {
      if (disposed || pending[id]) return;
      pending[id] = true;
      var wasPinned = pinnedSet()[id] === true;
      var previous = snapshot.pinnedWorkspaceIds;
      var optimistic = wasPinned
        ? previous.filter(function (item) { return item !== id; })
        : [id].concat(previous.filter(function (item) { return item !== id; }));
      snapshot = { pinnedWorkspaceIds: optimistic, workspaces: snapshot.workspaces };
      paint();
      call(wasPinned ? "/unpin" : "/pin", { workspaceId: id })
        .then(absorb)
        .catch(function (error) {
          console.error("[dsh-pin-workspaces] toggle failed", error);
          snapshot = { pinnedWorkspaceIds: previous, workspaces: snapshot.workspaces };
          paint();
          toast(wasPinned ? TEXT.unpinFailed : TEXT.pinFailed);
        })
        .then(function () {
          delete pending[id];
        });
    }

    function startPolling() {
      if (pollTimer !== null) return;
      pollTimer = setInterval(function () {
        if (disposed) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        refresh().catch(noop);
      }, POLL_MS);
    }

    // 一次性诊断上报：把「客户端看到什么」送回宿主，便于在浏览器外面定位问题。
    function reportDiagnostics(cause, force) {
      if (reported && !force) return;
      reported = true;
      try {
        var nodes = rows();
        var sample = nodes.length ? nodes[0] : null;
        var payload = {
          cause: cause,
          version: CLIENT_VERSION,
          rowCount: nodes.length,
          hasContextMenus: !!(ctxRef && ctxRef.contextMenus),
          hasSlots: !!(ctxRef && ctxRef.slots),
          ctxKeys: ctxKeys,
          rowSample: sample ? String(sample.outerHTML).slice(0, 2400) : "",
        };
        console.info("[dsh-pin-workspaces] diag", payload);
      } catch (error) {
        console.warn("[dsh-pin-workspaces] diagnostics failed", error);
      }
    }

    function SettingsSection(props) {
      var React = props.React;
      var h = React.createElement;
      var tick = React.useState(0);
      var setTick = tick[1];
      React.useEffect(function () {
        // 递增计数：setState 同值会被 React 跳过，设置页就再也不会刷新。
        var listener = function () { setTick(function (value) { return value + 1; }); };
        subscribers.add(listener);
        refresh().catch(noop);
        return function () { subscribers.delete(listener); };
      }, []);
      var rowsState = snapshot.pinnedWorkspaceIds.map(function (id) {
        var title = "";
        for (var i = 0; i < snapshot.workspaces.length; i += 1) {
          if (snapshot.workspaces[i].id === id && snapshot.workspaces[i].title) { title = snapshot.workspaces[i].title; break; }
        }
        return { id: id, title: title || id.slice(0, 8) };
      });
      return h("div", { style: { display: "flex", flexDirection: "column", gap: "12px" } },
        h("h2", { style: { margin: "0", fontSize: "16px", lineHeight: "24px", fontWeight: 600 } }, TEXT.section),
        rowsState.length === 0
          ? h("p", { style: { margin: "0", fontSize: "13px", lineHeight: "20px", color: "var(--dsw-alias-label-secondary)" } }, isZh ? "还没有置顶的工作区：把鼠标移到左侧工作区行上，点图钉即可。" : "No pinned workspace yet: hover a workspace row and click the pin.")
          : h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
            rowsState.map(function (row) {
              return h("div", { key: row.id, style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", padding: "6px 8px", borderRadius: "6px", border: "1px solid var(--dsw-alias-border-l4)" } },
                h("span", { style: { fontSize: "13px" } }, row.title),
                h("button", {
                  type: "button",
                  onClick: function () { toggle(row.id); },
                  style: { height: "24px", padding: "0 10px", fontSize: "12px", color: "var(--dsw-alias-label-primary)", background: "transparent", border: "1px solid var(--dsw-alias-border-l4)", borderRadius: "6px", cursor: "pointer" },
                }, isZh ? "取消置顶" : "Unpin"));
            })));
    }

    function apply(ctx) {
      var extraCleanups = [];
      ctxRef = ctx || null;
      try { ctxKeys = ctx ? Object.keys(ctx) : []; } catch (e) { ctxKeys = []; }
      ensureStyle();
      ensureRowStyle();
      ensureLayer();

      var onFocus = function () { if (!disposed) refresh().catch(noop); };
      var onVisibility = function () { if (!disposed && document.visibilityState !== "hidden") refresh().catch(noop); };
      var onPointer = function (event) { onPointerOver(event); };
      var onPointerOutEvent = function (event) { onPointerOut(event); };
      var onClickDoc = function (event) { onDocumentClick(event); };
      var onKeyDoc = function (event) { onKeyDown(event); };
      try { window.addEventListener("focus", onFocus); } catch (e) {}
      try { document.addEventListener("visibilitychange", onVisibility); } catch (e) {}
      try { document.addEventListener("pointerover", onPointer, true); } catch (e) {}
      try { document.addEventListener("pointerout", onPointerOutEvent, true); } catch (e) {}
      try { document.addEventListener("click", onClickDoc, true); } catch (e) {}
      try { document.addEventListener("keydown", onKeyDoc, true); } catch (e) {}
      extraCleanups.push(function () {
        try { window.removeEventListener("focus", onFocus); } catch (e) {}
        try { document.removeEventListener("visibilitychange", onVisibility); } catch (e) {}
        try { document.removeEventListener("pointerover", onPointer, true); } catch (e) {}
        try { document.removeEventListener("pointerout", onPointerOutEvent, true); } catch (e) {}
        try { document.removeEventListener("click", onClickDoc, true); } catch (e) {}
        try { document.removeEventListener("keydown", onKeyDoc, true); } catch (e) {}
      });

      reposition();
      refresh().catch(noop);
      startPolling();
      startLoop();
      reportTimer = setTimeout(function () { reportTimer = null; reportDiagnostics("startup"); }, 1200);
      extraCleanups.push(function () { try { reportDiagnostics("late", true); } catch (e) {} });

      // 右键菜单：模块级 inject 已声明 contextMenus，直接注册即可；
      // 之前用 ctx.inject 动态等待，菜单状态一直停在 waiting/err，菜单项从未真正出现。
      try {
        var offMenu = ctx.effect(function () {
          return ctx.contextMenus.register({
            id: "dsh-pin-workspaces.toggle",
            target: "workspace",
            order: 250,
            resolve: function (target) {
              var id = target && (target.workspaceId || target.id);
              if (!id) { refresh().catch(noop); return []; }
              var on = pinnedSet()[id] === true;
              refresh().catch(noop);
              return [{
                id: on ? "dsh-pin-workspaces.unpin" : "dsh-pin-workspaces.pin",
                label: on ? TEXT.unpin : TEXT.pin,
                order: 250,
                run: function () { toggle(id); },
              }];
            },
          });
        }, "dsh-pin-workspaces: 右键菜单");
        menuStatus = "ok";
        if (typeof offMenu === "function") {
          extraCleanups.push(function () { try { offMenu(); } catch (e) {} });
        }
      } catch (error) {
        menuStatus = "err";
        menuError = (error && error.message) || String(error);
        console.warn("[dsh-pin-workspaces] context menu unavailable:", error);
      }

      // 设置页：slots 也已在模块级 inject 里声明。
      try {
        var offSlot = ctx.effect(function () {
          var React = null;
          try { React = require("react"); } catch (e) { React = null; }
          if (!React) return undefined;
          function PinnedWorkspaceSettings(ownerProps) {
            return SettingsSection({ React: React, close: ownerProps && ownerProps.close });
          }
          var off = ctx.slots.inject("settings.section", function () {
            return ctx.slots.register({
              name: "settings.section",
              id: "dsh-pin-workspaces",
              order: 400,
              label: function () { return TEXT.section; },
            }, PinnedWorkspaceSettings);
          });
          return typeof off === "function" ? off : undefined;
        }, "dsh-pin-workspaces: 设置页");
        if (typeof offSlot === "function") {
          extraCleanups.push(function () { try { offSlot(); } catch (e) {} });
        }
      } catch (error) {
        console.warn("[dsh-pin-workspaces] settings section unavailable:", error);
      }

      return function cleanup() {
        disposed = true;
        if (rafId !== null && typeof cancelAnimationFrame === "function") { try { cancelAnimationFrame(rafId); } catch (e) {} }
        rafId = null;
        if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
        if (reportTimer !== null) { clearTimeout(reportTimer); reportTimer = null; }
        buttons.forEach(function (btn) { if (btn.parentNode) btn.parentNode.removeChild(btn); });
        buttons.clear();
        if (layerEl && layerEl.parentNode) layerEl.parentNode.removeChild(layerEl);
        layerEl = null;
        if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
        if (rowStyleEl && rowStyleEl.parentNode) rowStyleEl.parentNode.removeChild(rowStyleEl);
        styleEl = null;
        rowStyleEl = null;
        subscribers.clear();
        for (var i = 0; i < extraCleanups.length; i += 1) {
          try { extraCleanups[i](); } catch (e) {}
        }
        extraCleanups.length = 0;
      };
    }

    module.exports = {
      name: "dsh-pin-workspaces",
      inject: ["contextMenus", "slots"],
      apply: apply,
    };

    return module.exports;
  },
});
