window.__ModuleLoader__.load({
  id: "dsh-pin-workspaces",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    "use strict";

    // dsh-pin-workspaces 客户端半侧：只负责界面。
    // 排序与持久化都在宿主半侧（/state 路由 + 注册表 insertBefore）。
    // 图钉不再插进工作区行内部：那会和 React 的渲染抢 DOM，导致按钮重复或错位。
    // 这里改成固定定位的叠加层，按钮按行矩形自己摆位，完全不碰 DSH 的 DOM 树。

    var ROUTE = "/dsh-pin-workspaces";
    var ROW_SELECTOR = 'div[data-row-key^="workspace:"]';
    var ROW_KEY_PREFIX = "workspace:";
    var BTN_CLASS = "dsh-pinws-btn";
    var BTN_ON_CLASS = "dsh-pinws-btn--on";
    var STYLE_ID = "dsh-pinws-style";
    var LAYER_CLASS = "dsh-pinws-layer";
    var ACCENT = "var(--dsw-alias-state-business-primary, #6b8cff)";
    var POLL_MS = 2500;
    var REPOSITION_MS = 600;
    var CLIENT_VERSION = "0.3.3";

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
    };

    var PIN_SVG =
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M9.9 1.6l4.5 4.5-1.8.8-4 4-.5 2.3-1 .4-1.2-3.5-3.5-1.2.4-1 2.3-.5 4-4 .8-1.8Z" ' +
      'stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/>' +
      '<path d="M5.4 10.6 1.9 14.1" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>' +
      "</svg>";

    var CSS = [
      "." + LAYER_CLASS + "{position:fixed;inset:0;z-index:30;pointer-events:none}",
      "." + BTN_CLASS + "{position:absolute;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;margin:0;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8a8a);cursor:pointer;pointer-events:auto;opacity:0;transition:opacity .12s ease,background-color .12s ease,color .12s ease;z-index:1}",
      "." + BTN_CLASS + "--hot{opacity:1}",
      "." + BTN_CLASS + ":hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.09));color:var(--dsw-alias-label-primary,#fff)}",
      "." + BTN_CLASS + "--on{opacity:1;color:" + ACCENT + "}",
      "." + BTN_CLASS + "--on:hover{color:" + ACCENT + "}",
      ".dsh-pinws-toast{position:fixed;left:50%;bottom:32px;transform:translateX(-50%);z-index:99999;padding:8px 14px;border-radius:8px;background:var(--dsw-alias-bg-overlay,#2a2a2a);color:var(--dsw-alias-label-primary,#fff);font-size:13px;line-height:18px;box-shadow:0 4px 16px rgba(0,0,0,.25)}",
    ].join("\n");

    var snapshot = { pinnedWorkspaceIds: [], workspaces: [] };
    var subscribers = new Set();
    var buttons = new Map();
    var pending = Object.create(null);
    var disposed = false;
    var styleEl = null;
    var rowStyleEl = null;
    var layerEl = null;
    var observer = null;
    var syncTimer = null;
    var pollTimer = null;
    var sweepTimer = null;
    var reportTimer = null;
    var ctxRef = null;
    var ctxKeys = [];
    var reported = false;
    var hoverId = null;
    var lastActiveId = null;

    function noop() {}

    async function call(path, payload) {
      var init = payload === undefined
        ? { method: "GET" }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) };
      init.credentials = "same-origin";
      init.cache = "no-store";
      var response = await fetch(ROUTE + path, init);
      if (!response.ok) throw new Error("dsh-pin-workspaces: HTTP " + response.status);
      return response.json();
    }

    function absorb(data) {
      var ids = Array.isArray(data && data.pinnedWorkspaceIds) ? data.pinnedWorkspaceIds : [];
      var list = Array.isArray(data && data.workspaces) ? data.workspaces : [];
      snapshot = {
        pinnedWorkspaceIds: ids.filter(function (id) { return typeof id === "string" && id !== ""; }),
        workspaces: list
          .filter(function (row) { return row && typeof row.id === "string"; })
          .map(function (row) { return { id: row.id, title: typeof row.title === "string" ? row.title : "" }; }),
      };
      paint();
      reposition();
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
    var posCache = Object.create(null);
    var menuStatus = "none";
    var menuError = "";
    var lastClickedId = null;

    function diagQuery() {
      var parts = ["v=" + CLIENT_VERSION];
      try { parts.push("rows=" + rows().length); } catch (e) {}
      try { parts.push("cm=" + (ctxRef && ctxRef.contextMenus ? "1" : "0")); } catch (e) {}
      try { parts.push("sl=" + (ctxRef && ctxRef.slots ? "1" : "0")); } catch (e) {}
      try { parts.push("lc=" + (ctxRef && ctxRef.locale ? "1" : "0")); } catch (e) {}
      try { parts.push("ms=" + encodeURIComponent(menuStatus)); } catch (e) {}
      try { if (menuError) parts.push("me=" + encodeURIComponent(String(menuError).slice(0, 160))); } catch (e) {}
      try { parts.push("ck=" + encodeURIComponent(ctxKeys.slice(0, 40).join(","))); } catch (e) {}
      try { parts.push("mr=" + menuResolveCount + "_" + menuActionCount + "_" + encodeURIComponent(menuTargetSeen)); } catch (e) {}
      try {
        var first = rows()[0];
        if (first) {
          var frect = first.getBoundingClientRect();
          var segs = [];
          var bs = first.querySelectorAll("button, [role='button']");
          for (var i = 0; i < bs.length; i += 1) {
            var bx = bs[i].getBoundingClientRect();
            if (bx && bx.width) segs.push(Math.round(bx.left - frect.left) + "x" + Math.round(bx.width));
          }
          parts.push("rw=" + Math.round(frect.width));
          if (segs.length) parts.push("bt=" + encodeURIComponent(segs.join(",")));
        }
      } catch (e) {}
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
      el.textContent = css;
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

    function rowIdOf(node) {
      var row = null;
      try { row = node && node.closest ? node.closest(ROW_SELECTOR) : null; } catch (e) { row = null; }
      if (!row) return null;
      var key = row.getAttribute("data-row-key") || "";
      if (key.indexOf(ROW_KEY_PREFIX) !== 0) return null;
      var id = key.slice(ROW_KEY_PREFIX.length);
      return id || null;
    }

    function onPointerOver(event) {
      if (disposed) return;
      var id = closestButton(event.target) ? hoverId : rowIdOf(event.target);
      if (id === hoverId) return;
      hoverId = id;
      // 悬停时行内按钮一定已渲染：立刻重量一次，把图钉放准。
      scheduleSync();
      buttons.forEach(function (btn, bid) {
        var hot = bid === hoverId;
        if (btn.classList.contains("dsh-pinws-btn--hot") !== hot) btn.classList.toggle("dsh-pinws-btn--hot", hot);
      });
    }

    // 点工作区只记录「当前在看哪个工作区」，不上报活跃：
    // 用户要的是「工作区里的会话产生新交流」才把它提前，单纯切换工作区不算交流。
    function onDocumentClick(event) {
      if (disposed) return;
      if (event && event.button !== undefined && event.button !== 0) return;
      if (closestButton(event.target)) return;
      var id = rowIdOf(event.target);
      if (id) lastClickedId = id;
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
      var id = lastClickedId || selectedWorkspaceId();
      if (!id || disposed) return;
      call("/active", { workspaceId: id }).catch(noop);
    }

    // 没点过任何工作区时（刷新后直接在当前会话里说话），退回侧栏里被选中的那一行。
    function selectedWorkspaceId() {
      var nodes = rows();
      for (var i = 0; i < nodes.length; i += 1) {
        var node = nodes[i];
        var flag = node.getAttribute("aria-current") || node.getAttribute("aria-selected") || node.getAttribute("data-selected") || "";
        if (flag && flag !== "false") {
          var key = node.getAttribute("data-row-key") || "";
          if (key.indexOf(ROW_KEY_PREFIX) === 0) {
            var id = key.slice(ROW_KEY_PREFIX.length);
            if (id) return id;
          }
        }
      }
      return null;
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
      return btn;
    }

    // 图钉水平锚点：从行右缘往左的固定距离，与行内按钮彻底解耦。
    // 实测该行布局（行宽 264）：「加号」在 left=204 宽 24，「⋯」在 left=233。
    // 图钉宽 20，放在加号左缘外侧 6px：204 - 26 = 178 = 264 - 86。
    // 为什么不再量按钮：行内按钮只在 hover 时渲染，任何"照着按钮量"的做法
    // 都会在鼠标进入的瞬间改变基准，图钉就会从左边跳到按钮上——这正是缺陷来源。
    var PIN_RIGHT_GAP = 86;

    // 按当前行位置摆放图钉：只读几何信息，不插入、不包裹、不移动任何 DSH 节点。
    function reposition() {
      if (disposed) return;
      var layer = ensureLayer();
      var nodes = rows();
      var pinned = pinnedSet();
      var seen = Object.create(null);
      var vh = window.innerHeight;
      var vw = window.innerWidth;
      for (var i = 0; i < nodes.length; i += 1) {
        var row = nodes[i];
        var key = row.getAttribute("data-row-key") || "";
        if (key.indexOf(ROW_KEY_PREFIX) !== 0) continue;
        var workspaceId = key.slice(ROW_KEY_PREFIX.length);
        if (!workspaceId) continue;
        var rect = row.getBoundingClientRect();
        if (!rect || rect.width === 0) continue;
        var btn = ensureButton(workspaceId);
        seen[workspaceId] = true;
        if (rect.bottom < -8 || rect.top > vh + 8) {
          btn.style.display = "none";
          continue;
        }
        btn.style.display = "";
        // 水平位置只由行右缘决定：滚动、换行、悬停都不会让它左右动。
        var left = Math.min(Math.round(rect.right - PIN_RIGHT_GAP), vw - 26);
        btn.style.left = Math.max(2, left) + "px";
        btn.style.top = Math.round(rect.top + (rect.height - 20) / 2) + "px";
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
      if (layer.childNodes.length === 0 && buttons.size === 0) {
        // 工作区列表还没渲染：图层留着，等下一轮。
      }
    }

    function scheduleSync() {
      if (disposed || syncTimer !== null) return;
      syncTimer = setTimeout(function () {
        syncTimer = null;
        reposition();
      }, 90);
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
      reposition();
      call(wasPinned ? "/unpin" : "/pin", { workspaceId: id })
        .then(absorb)
        .catch(function (error) {
          console.error("[dsh-pin-workspaces] toggle failed", error);
          snapshot = { pinnedWorkspaceIds: previous, workspaces: snapshot.workspaces };
          paint();
          reposition();
          toast(wasPinned ? TEXT.unpinFailed : TEXT.pinFailed);
        })
        .then(function () {
          delete pending[id];
          scheduleSync();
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

    function startSweeping() {
      if (sweepTimer !== null) return;
      sweepTimer = setInterval(function () {
        if (disposed) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        reposition();
      }, REPOSITION_MS);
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
          triggerCount: document.querySelectorAll("[data-context-menu-trigger]").length,
          hasContextMenus: !!(ctxRef && ctxRef.contextMenus),
          hasSlots: !!(ctxRef && ctxRef.slots),
          hasLocale: !!(ctxRef && ctxRef.locale),
          ctxKeys: ctxKeys,
          rowSample: sample ? String(sample.outerHTML).slice(0, 2400) : "",
        };
        // POST /report 在这套环境里没有回音，诊断改走 /state 的 query（见 diagQuery）。
        console.info("[dsh-pin-workspaces] diag", payload);
      } catch (error) {
        console.warn("[dsh-pin-workspaces] diagnostics failed", error);
      }
    }

    function SettingsSection(props) {
      var React = props.React;
      var h = React.createElement;
      var tick = React.useState(0);
      var bump = tick[1];
      React.useEffect(function () {
        subscribers.add(bump);
        refresh().catch(noop);
        return function () { subscribers.delete(bump); };
      }, []);
      var rowsState = snapshot.pinnedWorkspaceIds.map(function (id) {
        var title = "";
        for (var i = 0; i < snapshot.workspaces.length; i += 1) {
          if (snapshot.workspaces[i].id === id && snapshot.workspaces[i].title) { title = snapshot.workspaces[i].title; break; }
        }
        return { id: id, title: title || id.slice(0, 8) };
      });
      return h("div", { style: { display: "flex", flexDirection: "column", gap: "12px" } },
        h("h2", { style: { margin: "0", fontSize: "16px", lineHeight: "24px", fontWeight: 600 } }, isZh ? "工作区置顶" : "Pinned workspaces"),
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

      try {
        observer = new MutationObserver(scheduleSync);
        observer.observe(document.body, { childList: true, subtree: true });
      } catch (e) {
        observer = null;
      }

      var onScroll = function () { scheduleSync(); };
      var onResize = function () { scheduleSync(); };
      var onFocus = function () { if (!disposed) refresh().catch(noop); };
      try { window.addEventListener("scroll", onScroll, true); } catch (e) {}
      try { window.addEventListener("resize", onResize); } catch (e) {}
      try { window.addEventListener("focus", onFocus); } catch (e) {}
      var onPointer = function (event) { onPointerOver(event); };
      var onClickDoc = function (event) { onDocumentClick(event); };
      var onKeyDoc = function (event) { onKeyDown(event); };
      try { document.addEventListener("pointerover", onPointer, true); } catch (e) {}
      try { document.addEventListener("click", onClickDoc, true); } catch (e) {}
      try { document.addEventListener("keydown", onKeyDoc, true); } catch (e) {}
      extraCleanups.push(function () {
        try { window.removeEventListener("scroll", onScroll, true); } catch (e) {}
        try { window.removeEventListener("resize", onResize); } catch (e) {}
        try { window.removeEventListener("focus", onFocus); } catch (e) {}
        try { document.removeEventListener("pointerover", onPointer, true); } catch (e) {}
        try { document.removeEventListener("click", onClickDoc, true); } catch (e) {}
        try { document.removeEventListener("keydown", onKeyDoc, true); } catch (e) {}
      });

      reposition();
      refresh().catch(noop);
      startPolling();
      startSweeping();
      reportTimer = setTimeout(function () { reportTimer = null; reportDiagnostics("startup"); }, 1200);
      extraCleanups.push(function () { try { reportDiagnostics("late", true); } catch (e) {} });

      // 可选增强：右键菜单。用 ctx.inject 动态等 contextMenus 服务就绪：
      // 模块级 inject 保持空数组，图钉不依赖任何服务；
      // 而直接访问 ctx.contextMenus 会被 cordis 守卫拒绝——
      // 「cannot get property "contextMenus" without inject」，这就是之前菜单一直不出现的原因。
      var menuResolveCount = 0;
      var menuTargetSeen = "";
      var menuActionCount = 0;
      menuStatus = "waiting";
      try {
        ctx.inject(["contextMenus"], function (child) {
          try {
            var offMenu = child.effect(function () {
              return child.contextMenus.register({
                id: "dsh-pin-workspaces.toggle",
                target: "workspace",
                order: 250,
                // 关键：observe 必须返回一个可迭代（订阅源数组），宿主会 for...of 遍历它；
                // 返回布尔值或干脆不写都会抛 TypeError，宿主随即把整个 provider 标记失败并移除，
                // 菜单里就永远看不到这一项——这才是之前菜单一直不出现的真正原因。
                observe: function () { return []; },
                resolve: function (target) {
                  menuResolveCount += 1;
                  try { menuTargetSeen = JSON.stringify(target).slice(0, 180); } catch (e) { menuTargetSeen = String(target).slice(0, 180); }
                  var id = target && (target.workspaceId || target.id);
                  if (!id) { refresh().catch(noop); return []; }
                  var on = pinnedSet()[id] === true;
                  menuActionCount = 1;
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
            if (typeof offMenu === "function") {
              extraCleanups.push(function () { try { offMenu(); } catch (e) {} });
            }
            menuStatus = "ok";
          } catch (error) {
            menuStatus = "err";
            menuError = (error && error.message) || String(error);
            console.warn("[dsh-pin-workspaces] context menu register failed:", error);
          }
          if (!disposed) refresh().catch(noop);
        });
      } catch (error) {
        menuStatus = "err";
        menuError = (error && error.message) || String(error);
        console.warn("[dsh-pin-workspaces] context menu unavailable:", error);
      }

      // 可选增强：设置页（slots 服务存在时注册）。
      try {
        if (ctx && ctx.slots && typeof ctx.slots.inject === "function") {
          var React = null;
          try { React = require("react"); } catch (e) { React = null; }
          if (React) {
            var offSlot = ctx.slots.inject("settings.section", function () {
              return ctx.slots.register({
                name: "settings.section",
                id: "dsh-pin-workspaces",
                order: 400,
                label: function () { return isZh ? "工作区置顶" : "Pinned workspaces"; },
              }, function (ownerProps) {
                return SettingsSection({ React: React, close: ownerProps && ownerProps.close });
              });
            });
            if (typeof offSlot === "function") {
              extraCleanups.push(function () { try { offSlot(); } catch (e) {} });
            }
          }
        }
      } catch (error) {
        console.warn("[dsh-pin-workspaces] settings section unavailable:", error);
      }

      return function cleanup() {
        disposed = true;
        if (syncTimer !== null) { clearTimeout(syncTimer); syncTimer = null; }
        if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
        if (sweepTimer !== null) { clearInterval(sweepTimer); sweepTimer = null; }
        if (reportTimer !== null) { clearTimeout(reportTimer); reportTimer = null; }
        if (observer) { try { observer.disconnect(); } catch (e) {} observer = null; }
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
      inject: [],
      apply: apply,
    };

    return module.exports;
  },
});
