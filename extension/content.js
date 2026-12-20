(() => {
  if (window.__piBrowserBridgeInstalled) return;
  window.__piBrowserBridgeInstalled = true;

  const isTop = window === window.top;
  const MAX_SELECTION = 8000;
  const MAX_TEXT = 200;
  const UI_ATTR = 'data-pi-browser-bridge-ui';

  let active = false;
  let hovered = null;
  let selected = [];
  let ui = null;
  let toastHost = null;
  let selTimer = null;
  let lastSelection = '';

  function currentSelection() {
    if (!isTop) return '';
    try {
      const sel = window.getSelection();
      return sel ? String(sel.toString()).trim().slice(0, MAX_SELECTION) : '';
    } catch (e) { return ''; }
  }

  function sendRuntime(msg) {
    try {
      chrome.runtime.sendMessage(msg, () => { void chrome.runtime.lastError; });
    } catch (e) {}
  }

  function reportSelection(force) {
    if (!isTop) return;
    const text = currentSelection();
    if (!force && text === lastSelection) return;
    lastSelection = text;
    sendRuntime({ type: 'PI_BRIDGE_PAGE_SELECTION', text });
  }

  document.addEventListener('selectionchange', () => {
    if (!isTop || active) return;
    if (selTimer) clearTimeout(selTimer);
    selTimer = setTimeout(() => reportSelection(false), 140);
  }, true);

  const CSS_TEXT = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .hp-highlight { position: fixed; pointer-events: none; background: rgba(110,143,134,0.18); border: 2px solid #6e8f86; border-radius: 3px; }
    .hp-tip { position: fixed; pointer-events: none; background: #2f3a37; color: #f9faf8; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 3px 7px; border-radius: 5px; white-space: nowrap; max-width: 70vw; overflow: hidden; text-overflow: ellipsis; box-shadow: 0 2px 8px rgba(0,0,0,.25); }
    .hp-badges { position: fixed; inset: 0; pointer-events: none; }
    .hp-badge { position: fixed; pointer-events: none; background: #6e8f86; color: #fff; font: 700 11px/1 system-ui, -apple-system, sans-serif; min-width: 18px; height: 18px; border-radius: 9px; display: flex; align-items: center; justify-content: center; padding: 0 4px; box-shadow: 0 1px 4px rgba(0,0,0,.3); transform: translate(-50%, -50%); }
    .hp-bar { position: fixed; right: 16px; bottom: 16px; display: flex; align-items: center; gap: 8px; background: #2f3a37; color: #f9faf8; padding: 8px 10px 8px 14px; border-radius: 10px; font: 13px/1.2 system-ui, -apple-system, sans-serif; box-shadow: 0 6px 24px rgba(0,0,0,.3); pointer-events: auto; }
    .hp-done-btn { pointer-events: auto; cursor: pointer; background: #6e8f86; color: #fff; border: 0; border-radius: 6px; padding: 6px 10px; font: 600 13px/1 system-ui, -apple-system, sans-serif; }
    .hp-done-btn:hover { background: #5f7f76; }
    .hp-bar-hint { color: #c9d2ce; font-size: 12px; }
    [hidden] { display: none !important; }
  `;

  function createUI() {
    if (ui) return ui;
    const host = document.createElement('div');
    host.setAttribute(UI_ATTR, '');
    host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = '<style>' + CSS_TEXT + '</style>' +
      '<div class="hp-highlight" hidden></div>' +
      '<div class="hp-tip" hidden></div>' +
      '<div class="hp-badges"></div>' +
      '<div class="hp-bar" hidden>' +
        '<span class="hp-bar-text"></span>' +
        '<button class="hp-done-btn" type="button"></button>' +
        '<span class="hp-bar-hint">Shift+点击多选 · Enter 完成 · Esc 取消</span>' +
      '</div>';
    (document.documentElement || document.body).appendChild(host);
    ui = {
      host,
      highlight: shadow.querySelector('.hp-highlight'),
      tip: shadow.querySelector('.hp-tip'),
      badges: shadow.querySelector('.hp-badges'),
      bar: shadow.querySelector('.hp-bar'),
      barText: shadow.querySelector('.hp-bar-text'),
      barBtn: shadow.querySelector('.hp-done-btn')
    };
    ui.barBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      finishSelection();
    });
    return ui;
  }

  function showToast(message) {
    if (toastHost) {
      toastHost.remove();
      toastHost = null;
    }
    const host = document.createElement('div');
    host.setAttribute(UI_ATTR, '');
    host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; pointer-events: none;';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = '<style>:host{all:initial} .hp-toast{position:fixed;right:16px;bottom:16px;background:#5f7f76;color:#f4faf7;padding:8px 12px;border-radius:8px;font:13px/1.2 system-ui,-apple-system,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.25);pointer-events:none;}</style><div class="hp-toast"></div>';
    shadow.querySelector('.hp-toast').textContent = message;
    (document.documentElement || document.body).appendChild(host);
    toastHost = host;
    setTimeout(() => {
      if (toastHost === host) {
        host.remove();
        toastHost = null;
      }
    }, 1600);
  }

  function isOurUI(e) {
    if (!ui && !toastHost) return false;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (ui && path.includes(ui.host)) return true;
    if (toastHost && path.includes(toastHost)) return true;
    return false;
  }

  function elementFromEvent(e) {
    let el = null;
    if (typeof e.composedPath === 'function') {
      for (const n of e.composedPath()) {
        if (n instanceof Element) {
          if ((ui && n === ui.host) || (toastHost && n === toastHost)) return null;
          el = n;
          break;
        }
      }
    }
    if (!el) el = e.target instanceof Element ? e.target : null;
    if (!el) return null;
    if (el.closest && el.closest('[' + UI_ATTR + ']')) return null;
    return el;
  }

  function describe(el) {
    let s = el.tagName.toLowerCase();
    const id = el.getAttribute('id');
    if (id) s += '#' + id;
    const classes = Array.from(el.classList).slice(0, 2);
    if (classes.length) s += '.' + classes.join('.');
    return s;
  }

  function hideHover() {
    hovered = null;
    if (ui) {
      ui.highlight.hidden = true;
      ui.tip.hidden = true;
    }
  }

  function renderHover() {
    if (!active || !ui) return;
    if (!hovered || !hovered.isConnected) {
      hideHover();
      return;
    }
    const rect = hovered.getBoundingClientRect();
    ui.highlight.hidden = false;
    ui.highlight.style.left = rect.left + 'px';
    ui.highlight.style.top = rect.top + 'px';
    ui.highlight.style.width = Math.max(0, rect.width) + 'px';
    ui.highlight.style.height = Math.max(0, rect.height) + 'px';

    ui.tip.textContent = describe(hovered);
    ui.tip.hidden = false;
    const tw = ui.tip.offsetWidth;
    const th = ui.tip.offsetHeight;
    let top = rect.top - th - 6;
    if (top < 4) top = Math.min(window.innerHeight - th - 4, rect.bottom + 6);
    const left = Math.max(4, Math.min(rect.left, window.innerWidth - tw - 4));
    ui.tip.style.left = left + 'px';
    ui.tip.style.top = Math.max(4, top) + 'px';
  }

  function onMove(e) {
    if (!active) return;
    if (isOurUI(e)) {
      hideHover();
      return;
    }
    const el = elementFromEvent(e);
    if (!el) {
      hideHover();
      return;
    }
    hovered = el;
    renderHover();
  }

  function onMouseOut(e) {
    if (!active) return;
    if (!e.relatedTarget) hideHover();
  }

  function blockEvent(e) {
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  }

  function onMouseDown(e) {
    if (!active || isOurUI(e)) return;
    blockEvent(e);
  }

  function onClick(e) {
    if (!active || isOurUI(e)) return;
    blockEvent(e);
    const el = hovered && hovered.isConnected ? hovered : elementFromEvent(e);
    if (!el) return;
    if (e.shiftKey) {
      toggleSelect(el);
    } else {
      finishPick([el]);
    }
  }

  function onKeyDown(e) {
    if (!active) return;
    if (e.key === 'Escape') {
      blockEvent(e);
      cancelPick();
    } else if (e.key === 'Enter' && selected.length > 0) {
      blockEvent(e);
      finishSelection();
    }
  }

  function onScroll() {
    if (!active) return;
    renderHover();
    positionBadges();
  }

  function toggleSelect(el) {
    const idx = selected.findIndex((s) => s.el === el);
    if (idx >= 0) {
      selected.splice(idx, 1);
    } else {
      selected.push({ el, badge: null });
    }
    renderBadges();
    updateBar();
  }

  function renderBadges() {
    if (!ui) return;
    ui.badges.innerHTML = '';
    selected.forEach((item, i) => {
      const badge = document.createElement('span');
      badge.className = 'hp-badge';
      badge.textContent = String(i + 1);
      ui.badges.appendChild(badge);
      item.badge = badge;
    });
    positionBadges();
  }

  function positionBadges() {
    if (!ui) return;
    selected.forEach((item) => {
      if (!item.badge) return;
      if (!item.el.isConnected) {
        item.badge.style.display = 'none';
        return;
      }
      const rect = item.el.getBoundingClientRect();
      item.badge.style.display = '';
      item.badge.style.left = rect.left + 'px';
      item.badge.style.top = rect.top + 'px';
    });
  }

  function updateBar() {
    if (!ui) return;
    if (selected.length === 0) {
      ui.bar.hidden = true;
      return;
    }
    ui.bar.hidden = false;
    ui.barText.textContent = '已选 ' + selected.length + ' 个';
    ui.barBtn.textContent = '完成选择';
  }

  function pathInRoot(el, root) {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur === root) break;
      let part = cur.tagName.toLowerCase();
      const id = cur.getAttribute('id');
      if (id) {
        const idSel = '#' + CSS.escape(id);
        try {
          if (root.querySelectorAll(idSel).length === 1) {
            parts.unshift(idSel);
            break;
          }
        } catch (err) {}
      }
      const cls = Array.from(cur.classList).slice(0, 2).map((c) => '.' + CSS.escape(c)).join('');
      part += cls;
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sameTag.length > 1) {
          part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
        }
      }
      parts.unshift(part);
      const candidate = parts.join(' > ');
      try {
        if (root.querySelectorAll(candidate).length === 1) break;
      } catch (err) {}
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  function selectorFor(el) {
    const segs = [];
    let cur = el;
    while (cur) {
      const root = cur.getRootNode();
      segs.unshift(pathInRoot(cur, root));
      if (root instanceof ShadowRoot) {
        cur = root.host;
      } else {
        break;
      }
    }
    return segs.join(' >>> ');
  }

  function isInShadowDOM(el) {
    return el.getRootNode() instanceof ShadowRoot;
  }

  function collectInfo(el, index) {
    const rect = el.getBoundingClientRect();
    const tabindexRaw = el.getAttribute('tabindex');
    let tabindex = null;
    if (tabindexRaw !== null) {
      const trimmed = tabindexRaw.trim();
      tabindex = /^-?\d+$/.test(trimmed) ? Number(trimmed) : tabindexRaw;
    }
    const attributes = {};
    for (const attr of Array.from(el.attributes)) attributes[attr.name] = attr.value;
    let text = '';
    try {
      text = String(el.innerText != null ? el.innerText : el.textContent || '').trim();
    } catch (err) {
      text = '';
    }
    if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
    return {
      index,
      selector: selectorFor(el),
      tag: el.tagName.toLowerCase(),
      tabindex,
      text,
      attributes,
      bbox: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      },
      inShadowDOM: isInShadowDOM(el),
      frame: isTop ? 'top' : location.href
    };
  }

  function finishSelection() {
    if (selected.length === 0) return;
    finishPick(selected.map((s) => s.el));
  }

  function finishPick(els) {
    if (!els.length) return;
    let elements;
    try {
      elements = els.map((el, i) => collectInfo(el, i + 1));
    } catch (err) {
      showToast('收集元素信息失败');
      return;
    }
    deactivateLocal();
    sendRuntime({ type: 'PI_BRIDGE_DOM_PICKED', elements });
    sendRuntime({ type: 'PI_BRIDGE_PICKER_STATE', active: false });
    showToast('已选择 ' + elements.length + ' 个元素');
  }

  function cancelPick() {
    deactivateLocal();
    sendRuntime({ type: 'PI_BRIDGE_PICKER_STATE', active: false });
  }

  const EVENTS = [
    ['mousemove', onMove, true],
    ['mouseout', onMouseOut, true],
    ['mousedown', onMouseDown, true],
    ['click', onClick, true],
    ['keydown', onKeyDown, true],
    ['scroll', onScroll, true],
    ['resize', onScroll, true]
  ];

  function activate() {
    if (active) return;
    active = true;
    createUI();
    for (const [type, fn, cap] of EVENTS) window.addEventListener(type, fn, cap);
    updateBar();
  }

  function deactivateLocal() {
    if (active) {
      active = false;
      for (const [type, fn, cap] of EVENTS) window.removeEventListener(type, fn, cap);
    }
    selected = [];
    hovered = null;
    if (ui) {
      ui.host.remove();
      ui = null;
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'PI_BRIDGE_GET_SELECTION') {
      sendResponse({ text: currentSelection() });
      return;
    }
    if (msg.type === 'PI_BRIDGE_PICKER_TOGGLE') {
      if (active) deactivateLocal();
      else activate();
      sendResponse({ active });
      return;
    }
    if (msg.type === 'PI_BRIDGE_PICKER_STOP') {
      deactivateLocal();
      sendResponse({ active: false });
      return;
    }
  });
})();
