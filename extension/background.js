let configuredPorts = null;
try {
  importScripts('config.local.js');
  if (Array.isArray(self.PI_BRIDGE_PORTS) && self.PI_BRIDGE_PORTS.length) {
    configuredPorts = self.PI_BRIDGE_PORTS.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
  }
} catch (e) {}
const PORTS = configuredPorts && configuredPorts.length ? configuredPorts : [9222, 9225];
const NATIVE_HOST = 'com.pi.browser_bridge';
let ws = null;
let portIndex = 0;
let connecting = false;
let reconnectTimer = null;
const attachedTabs = new Set();
const recentOwnDetach = new Map();

function sendRaw(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); return true; } catch (e) {}
  }
  return false;
}
function sendEvent(event, data) {
  sendRaw(Object.assign({ type: 'event', event }, data));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wakeTab(tabId) {
  await new Promise((resolve) => {
    chrome.tabs.reload(tabId, {}, () => { void chrome.runtime.lastError; resolve(); });
  });
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    try {
      const t = await chrome.tabs.get(tabId);
      if (!t.discarded && t.status !== 'unloaded') break;
    } catch (e) { break; }
  }
}

async function attachTab(tabId, opts) {
  const wake = !!(opts && opts.wake);
  if (attachedTabs.has(tabId)) return;
  if (wake) {
    try {
      const t = await chrome.tabs.get(tabId);
      if (t.discarded || t.status === 'unloaded') await wakeTab(tabId);
    } catch (e) {}
  }
  await new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, '1.3', () => {
      const err = chrome.runtime.lastError;
      if (err) {
        const m = err.message || String(err);
        sendEvent('log', { msg: 'attach failed tab ' + tabId + ': ' + m });
        reject(new Error(m));
      } else {
        attachedTabs.add(tabId);
        resolve();
      }
    });
  });
}

async function detachTab(tabId) {
  if (tabId == null) return;
  recentOwnDetach.set(tabId, Date.now());
  if (!attachedTabs.has(tabId)) return;
  await new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; resolve(); });
  });
  attachedTabs.delete(tabId);
}

function sendCommand(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (res) => {
      const err = chrome.runtime.lastError;
      if (err) {
        const m = err.message || String(err);
        sendEvent('log', { msg: 'send failed tab ' + tabId + ' ' + method + ': ' + m });
        reject(new Error(m));
      } else resolve(res);
    });
  });
}

function handleBridgeMessage(msg) {
  const { id, cmd } = msg;
  (async () => {
    try {
      let data = {};
      switch (cmd) {
        case 'tabs.list': {
          const tabs = await chrome.tabs.query({});
          tabs.sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index));
          data = tabs.map(t => ({
            id: t.id, windowId: t.windowId, index: t.index, active: t.active,
            title: t.title || '', url: t.url || '', status: t.status,
            pinned: t.pinned, groupId: t.groupId
          }));
          break;
        }
        case 'tabs.create': {
          const tab = await chrome.tabs.create({ url: msg.url || 'about:blank', active: msg.active !== false });
          data = { id: tab.id, windowId: tab.windowId, index: tab.index, title: tab.title || '', url: tab.url || '' };
          break;
        }
        case 'tabs.remove': {
          await chrome.tabs.remove(msg.tabId);
          break;
        }
        case 'tabs.activate': {
          const tab = await chrome.tabs.get(msg.tabId);
          await chrome.tabs.update(msg.tabId, { active: true });
          await chrome.windows.update(tab.windowId, { focused: true });
          break;
        }
        case 'debugger.attach': {
          await attachTab(msg.tabId, { wake: true });
          break;
        }
        case 'debugger.detach': {
          await detachTab(msg.tabId);
          break;
        }
        case 'debugger.send': {
          let tab = null;
          try { tab = await chrome.tabs.get(msg.tabId); } catch (e) {}
          if (tab && (tab.discarded || tab.status === 'unloaded')) await wakeTab(msg.tabId);
          if (!attachedTabs.has(msg.tabId)) await attachTab(msg.tabId, { wake: false });
          data = await sendCommand(msg.tabId, msg.method, msg.params);
          if (data == null) data = {};
          break;
        }
        default:
          throw new Error('unknown cmd: ' + cmd);
      }
      sendRaw({ id, ok: true, data });
    } catch (e) {
      sendRaw({ id, ok: false, error: (e && e.message) || String(e) });
    }
  })();
}

function onSocketMessage(ev) {
  let msg;
  try { msg = JSON.parse(ev.data); } catch (e) { return; }
  if (msg.type === 'ping') { sendRaw({ type: 'pong' }); return; }
  if (msg.id != null && msg.cmd) handleBridgeMessage(msg);
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 800);
}

function connect() {
  if (connecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  connecting = true;
  const port = PORTS[portIndex % PORTS.length];
  let socket;
  try { socket = new WebSocket('ws://127.0.0.1:' + port + '/extension'); }
  catch (e) { connecting = false; portIndex++; scheduleReconnect(); return; }
  ws = socket;
  socket.onopen = () => {
    connecting = false;
    const ua = navigator.userAgent;
    const sendHello = (version) => {
      const msg = { type: 'hello', userAgent: ua };
      if (version) msg.version = version;
      sendRaw(msg);
    };
    try {
      if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
        navigator.userAgentData.getHighEntropyValues(['uaFullVersion']).then((h) => {
          sendHello((h && h.uaFullVersion) || '');
        }).catch(() => sendHello(''));
      } else {
        sendHello('');
      }
    } catch (e) {
      sendHello('');
    }
  };
  socket.onmessage = onSocketMessage;
  socket.onerror = () => {};
  socket.onclose = () => {
    connecting = false;
    if (ws === socket) ws = null;
    portIndex++;
    scheduleReconnect();
  };
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null) return;
  sendEvent('cdp', { tabId: source.tabId, method, params: params || {} });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (tabId != null) attachedTabs.delete(tabId);
  sendEvent('detach', { tabId, reason: reason || '' });
  if (tabId == null) return;
  const own = recentOwnDetach.has(tabId) && (Date.now() - recentOwnDetach.get(tabId) < 1500);
  if (own) return;
  for (const c of panelControllers.values()) {
    if (!c.enabled || c.tabId !== tabId || c.status !== 'attached') continue;
    c.seq++;
    c.status = 'error';
    c.error = '调试器已断开（可能打开了 DevTools 或页面已关闭）';
    c.targetId = null;
    resetPanelContext(c);
    sendPanelState(c);
  }
});

let tabsChangedTimer = null;
function notifyTabsChanged() {
  if (tabsChangedTimer) return;
  tabsChangedTimer = setTimeout(() => { tabsChangedTimer = null; sendEvent('tabsChanged', {}); }, 60);
}

// ---------- side panel attach controller ----------
const panelControllers = new Map();

function isAttachableUrl(url) {
  return /^(https?|file):/i.test(url || '');
}
function unsupportedReason(url) {
  const u = url || '';
  if (/^(chrome|helium|edge|brave|arc|vivaldi|opera):/i.test(u)) return '当前是浏览器内部页面，无法 attach';
  if (/^(chrome-extension|extension):/i.test(u)) return '当前是扩展页面，无法 attach';
  if (/^devtools:/i.test(u)) return 'DevTools 页面无法 attach';
  return '当前页面不支持 attach（仅 http / https / file）';
}
function friendlyAttachError(message) {
  const m = message || 'attach 失败';
  if (/Another debugger is already attached/i.test(m)) return '该标签页已被其他调试器占用（例如已打开 DevTools）';
  if (/Cannot access|Cannot attach/i.test(m)) return '无法 attach 当前页面';
  if (/No tab with id/i.test(m)) return '标签页已关闭';
  return m;
}
function stateOf(c) {
  return {
    enabled: !!c.enabled,
    status: c.status,
    error: c.error || null,
    targetId: c.status === 'attached' && c.tabId != null ? 'TAB' + c.tabId : null,
    tab: c.tabId != null ? {
      id: c.tabId,
      windowId: c.windowId,
      title: c.tabTitle || '',
      url: c.tabUrl || '',
      favIconUrl: c.favIconUrl || ''
    } : null
  };
}
function sendPanelState(c) {
  try { c.port.postMessage({ type: 'attach-state', state: stateOf(c) }); } catch (e) {}
}
function sendPanelMessage(c, msg) {
  try { c.port.postMessage(msg); } catch (e) {}
}
function resetPanelContext(c) {
  c.pickerActive = false;
  sendPanelMessage(c, { type: 'page-selection', text: '' });
  sendPanelMessage(c, { type: 'picker-state', active: false });
}
async function ensureContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return true;
  } catch (e) {
    return false;
  }
}
async function stopPickerOnTab(tabId) {
  if (tabId == null) return;
  try { await chrome.tabs.sendMessage(tabId, { type: 'PI_BRIDGE_PICKER_STOP' }); } catch (e) {}
}
async function requestSelection(c, tabId) {
  try {
    await ensureContentScript(tabId);
    if (!c.enabled || c.tabId !== tabId || c.status !== 'attached') return;
    const res = await chrome.tabs.sendMessage(tabId, { type: 'PI_BRIDGE_GET_SELECTION' });
    if (!c.enabled || c.tabId !== tabId || c.status !== 'attached') return;
    sendPanelMessage(c, { type: 'page-selection', text: (res && res.text) || '' });
  } catch (e) {
    if (c.enabled && c.tabId === tabId && c.status === 'attached') {
      sendPanelMessage(c, { type: 'page-selection', text: '' });
    }
  }
}
async function togglePanelPicker(c) {
  if (!c.enabled || c.status !== 'attached' || c.tabId == null) {
    sendPanelMessage(c, { type: 'picker-state', active: false });
    return;
  }
  const tabId = c.tabId;
  const seq = c.seq;
  await ensureContentScript(tabId);
  if (!c.enabled || c.tabId !== tabId || c.seq !== seq || c.status !== 'attached') return;
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'PI_BRIDGE_PICKER_TOGGLE' });
    sendPanelMessage(c, { type: 'picker-state', active: !!(res && res.active) });
  } catch (e) {
    sendPanelMessage(c, { type: 'picker-state', active: false, error: '无法在当前页面选择元素' });
  }
}
function applyTabInfo(c, tab) {
  c.tabId = tab.id;
  c.tabTitle = tab.title || '';
  c.tabUrl = tab.url || '';
  c.favIconUrl = tab.favIconUrl || '';
}
function setPanelStatus(c, status, error) {
  c.status = status;
  c.error = error || null;
  c.targetId = status === 'attached' ? 'TAB' + c.tabId : null;
  sendPanelState(c);
}

async function switchPanelTab(c, tab, opts) {
  const force = !!(opts && opts.force);
  if (!c.enabled) return;
  const seq = ++c.seq;
  const prevTabId = c.tabId;
  const prevStatus = c.status;
  const tabChanged = prevTabId !== (tab ? tab.id : null);
  if (tabChanged || force) {
    if (prevTabId != null) stopPickerOnTab(prevTabId);
    resetPanelContext(c);
  }
  if (!tab) {
    c.tabId = null; c.targetId = null; c.tabTitle = ''; c.tabUrl = ''; c.favIconUrl = '';
    c.status = 'detached'; c.error = null;
    sendPanelState(c);
    if (prevTabId != null) await detachTab(prevTabId);
    return;
  }
  applyTabInfo(c, tab);
  if (!isAttachableUrl(tab.url)) {
    c.targetId = null;
    if (prevTabId != null && prevTabId !== tab.id) {
      await detachTab(prevTabId);
      if (seq !== c.seq) return;
    } else if (prevStatus === 'attached' && attachedTabs.has(tab.id)) {
      await detachTab(tab.id);
      if (seq !== c.seq) return;
    }
    setPanelStatus(c, 'unsupported', unsupportedReason(tab.url));
    return;
  }
  if (!force && prevTabId === tab.id && prevStatus === 'attached' && attachedTabs.has(tab.id)) {
    setPanelStatus(c, 'attached', null);
    return;
  }
  if (!force && prevTabId === tab.id && prevStatus === 'error') {
    sendPanelState(c);
    return;
  }
  if (prevTabId != null && prevTabId !== tab.id) {
    await detachTab(prevTabId);
    if (seq !== c.seq) return;
  }
  c.status = 'attaching';
  c.error = null;
  c.targetId = null;
  sendPanelState(c);
  try {
    await attachTab(tab.id, { wake: false });
    if (seq !== c.seq) return;
    let latest = tab;
    try { latest = await chrome.tabs.get(tab.id); } catch (e) {}
    applyTabInfo(c, latest || tab);
    setPanelStatus(c, 'attached', null);
    requestSelection(c, tab.id);
  } catch (e) {
    if (seq !== c.seq) return;
    c.tabId = tab.id;
    setPanelStatus(c, 'error', friendlyAttachError((e && e.message) || String(e)));
  }
}

async function panelAttach(c) {
  c.enabled = true;
  c.error = null;
  c.status = 'attaching';
  sendPanelState(c);
  let tab = null;
  try { [tab] = await chrome.tabs.query({ active: true, windowId: c.windowId }); } catch (e) {}
  await switchPanelTab(c, tab, { force: true });
}

async function panelDetach(c) {
  c.enabled = false;
  c.seq++;
  const oldTabId = c.tabId;
  c.tabId = null; c.targetId = null; c.tabTitle = ''; c.tabUrl = ''; c.favIconUrl = '';
  c.status = 'detached'; c.error = null;
  resetPanelContext(c);
  sendPanelState(c);
  if (oldTabId != null) {
    stopPickerOnTab(oldTabId);
    await detachTab(oldTabId);
  }
}

function initPanelController(port, windowId) {
  const old = panelControllers.get(windowId);
  if (old && old.port !== port) {
    old.enabled = false;
    old.seq++;
    if (old.tabId != null) detachTab(old.tabId);
  }
  const c = {
    windowId, port,
    enabled: false, status: 'detached', error: null,
    tabId: null, targetId: null, tabTitle: '', tabUrl: '', favIconUrl: '',
    seq: 0
  };
  panelControllers.set(windowId, c);
  port.onDisconnect.addListener(() => {
    if (panelControllers.get(windowId) === c) panelControllers.delete(windowId);
    if (c.enabled) {
      c.enabled = false;
      c.seq++;
      const oldTabId = c.tabId;
      c.tabId = null;
      if (oldTabId != null) {
        stopPickerOnTab(oldTabId);
        detachTab(oldTabId);
      }
    }
  });
  sendPanelState(c);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sidepanel') return;
  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'panel-init') {
      let existing = panelControllers.get(msg.windowId);
      if (existing && existing.port === port) {
        existing.enabled = false;
        existing.status = 'detached';
        sendPanelState(existing);
      } else {
        initPanelController(port, msg.windowId);
      }
      return;
    }
    const c = panelControllers.get(msg.windowId);
    if (!c || c.port !== port) return;
    if (msg.type === 'panel-attach') {
      panelAttach(c);
    } else if (msg.type === 'panel-detach') {
      panelDetach(c);
    } else if (msg.type === 'panel-get-state') {
      sendPanelState(c);
    } else if (msg.type === 'panel-pick-toggle') {
      togglePanelPicker(c);
    }
  });
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const c = panelControllers.get(windowId);
  if (!c || !c.enabled) return;
  chrome.tabs.get(tabId).then((tab) => {
    if (c.enabled) switchPanelTab(c, tab, { force: false });
  }).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete') {
    for (const c of panelControllers.values()) {
      if (c.enabled && c.tabId === tabId && c.status === 'attached') requestSelection(c, tabId);
    }
  }
  if (changeInfo.title == null && changeInfo.favIconUrl == null && changeInfo.url == null) return;
  for (const c of panelControllers.values()) {
    if (!c.enabled || c.tabId !== tabId) continue;
    if (changeInfo.url != null) {
      switchPanelTab(c, tab, { force: true });
    } else {
      applyTabInfo(c, tab);
      if (c.status === 'attached' && !attachedTabs.has(tabId)) {
        switchPanelTab(c, tab, { force: true });
      } else {
        sendPanelState(c);
      }
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const c of panelControllers.values()) {
    if (!c.enabled || c.tabId !== tabId) continue;
    resetPanelContext(c);
    c.tabId = null; c.targetId = null;
    c.tabTitle = ''; c.tabUrl = ''; c.favIconUrl = '';
    c.status = 'attached' === c.status ? 'attaching' : c.status;
    chrome.tabs.query({ active: true, windowId: c.windowId }).then((tabs) => {
      if (!c.enabled) return;
      switchPanelTab(c, tabs[0], { force: true });
    }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg !== 'object' || !sender || !sender.tab || sender.tab.id == null) return;
  const tabId = sender.tab.id;
  for (const c of panelControllers.values()) {
    if (!c.enabled || c.tabId !== tabId || c.status !== 'attached') continue;
    if (msg.type === 'PI_BRIDGE_PAGE_SELECTION') {
      sendPanelMessage(c, { type: 'page-selection', text: String(msg.text || '') });
    } else if (msg.type === 'PI_BRIDGE_DOM_PICKED') {
      sendPanelMessage(c, { type: 'dom-picked', elements: Array.isArray(msg.elements) ? msg.elements : [] });
    } else if (msg.type === 'PI_BRIDGE_PICKER_STATE') {
      sendPanelMessage(c, { type: 'picker-state', active: !!msg.active });
    }
  }
});

chrome.windows.onRemoved.addListener((windowId) => {
  const c = panelControllers.get(windowId);
  if (!c) return;
  panelControllers.delete(windowId);
  c.enabled = false;
  c.seq++;
});

for (const name of ['onCreated', 'onRemoved', 'onActivated', 'onMoved', 'onAttached', 'onDetached', 'onReplaced', 'onHighlighted']) {
  try { chrome.tabs[name].addListener(notifyTabsChanged); } catch (e) {}
}
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.title != null || changeInfo.url != null || changeInfo.status != null) notifyTabsChanged();
});
chrome.windows.onFocusChanged.addListener(notifyTabsChanged);

function setupSidePanel() {
  try {
    if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
      chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
    }
  } catch (e) {}
}
setupSidePanel();
chrome.runtime.onStartup.addListener(() => { connect(); setupSidePanel(); });
chrome.runtime.onInstalled.addListener(() => { connect(); setupSidePanel(); });
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'keepalive') connect(); });
connect();
