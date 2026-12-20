#!/usr/bin/env node
'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');

const PORT = Number(process.argv[2] || process.env.PI_BRIDGE_PORT || 9222);
const HOST = '127.0.0.1';
const GUID = crypto.randomBytes(16).toString('hex').toUpperCase();
const LOG_FILE = process.env.PI_BRIDGE_LOG || '/tmp/pi-browser-bridge.log';

function log(...args) {
  const line = new Date().toISOString() + ' ' + args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) {}
}

class WSConn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null;
    this.closed = false;
    this.closeFired = false;
    this.onmessage = null;
    this.onclose = null;
    socket.on('data', (c) => this._data(c));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
    socket.setNoDelay(true);
  }
  _data(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (true) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2)); off = 10;
      }
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      let payload = this.buf.subarray(off, off + len);
      if (masked) {
        const mask = this.buf.subarray(off - 4, off);
        const p = Buffer.alloc(len);
        for (let i = 0; i < len; i++) p[i] = payload[i] ^ mask[i % 4];
        payload = p;
      }
      this.buf = this.buf.subarray(off + len);
      if (opcode === 8) { this.close(); return; }
      if (opcode === 9) { this._sendFrame(10, payload); continue; }
      if (opcode === 10) continue;
      if (opcode === 1 || opcode === 2) {
        if (fin) this._emit(payload);
        else { this.frag = payload; }
      } else if (opcode === 0 && this.frag) {
        this.frag = Buffer.concat([this.frag, payload]);
        if (fin) { const p = this.frag; this.frag = null; this._emit(p); }
      }
    }
  }
  _emit(payload) {
    if (this.onmessage) {
      try { this.onmessage(payload.toString('utf8')); } catch (e) { log('onmessage err', String(e)); }
    }
  }
  _sendFrame(opcode, payload) {
    if (this.closed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2); header[0] = 0x80 | opcode; header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    try { this.socket.write(Buffer.concat([header, payload])); } catch (e) {}
  }
  send(text) { this._sendFrame(1, Buffer.from(text, 'utf8')); }
  sendJson(obj) { this.send(JSON.stringify(obj)); }
  close() {
    if (this.closed) return;
    try { this._sendFrame(8, Buffer.alloc(0)); } catch (e) {}
    this.closed = true;
    try { this.socket.end(); } catch (e) {}
    this._closed();
  }
  _closed() {
    if (this.closeFired) return;
    this.closeFired = true;
    this.closed = true;
    if (this.onclose) { try { this.onclose(); } catch (e) {} }
  }
}

function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  const conn = new WSConn(socket);
  if (head && head.length) conn._data(head);
  return conn;
}

// ---------- state ----------
function versionFromUserAgent(ua) {
  const m = /Chrome\/([\d.]+)/i.exec(ua || '');
  return m ? m[1] : '120.0.0.0';
}
const extInfo = {
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  version: '120.0.0.0'
};
let extWs = null;
let extSeq = 0;
const extPending = new Map();
let cachedTabs = [];
let lastTargets = new Map();
const clients = new Set();
const tabAttachCount = new Map();

const targetIdFor = (tabId) => 'TAB' + tabId;
function tabIdFor(targetId) {
  if (typeof targetId !== 'string' || !targetId.startsWith('TAB')) return null;
  const n = Number(targetId.slice(3));
  return Number.isFinite(n) ? n : null;
}
function isInternalUrl(url) {
  return /^(chrome|chrome-extension|chrome-search|chrome-untrusted|helium|edge|brave|arc|vivaldi|opera|devtools|about|view-source):/i.test(url || '');
}
function targetInfo(tab) {
  return {
    targetId: targetIdFor(tab.id),
    type: 'page',
    title: tab.title || '',
    url: tab.url || '',
    attached: false,
    canAccessOpener: false
  };
}

function callExt(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!extWs) { reject(new Error('Browser extension not connected')); return; }
    const id = ++extSeq;
    const timer = setTimeout(() => {
      extPending.delete(id);
      reject(new Error('extension timeout: ' + cmd));
    }, timeoutMs || 15000);
    extPending.set(id, { resolve, reject, timer });
    extWs.sendJson(Object.assign({ id, cmd }, args || {}));
  });
}

async function refreshTabs() {
  if (!extWs) throw new Error('Browser extension not connected');
  const tabs = await callExt('tabs.list', {}, 10000);
  const visible = (tabs || []).filter(t => !isInternalUrl(t.url));
  const rank = (t) => t.active ? 0 : ((t.status !== 'unloaded' && !t.discarded) ? 1 : 2);
  visible.sort((a, b) => (rank(a) - rank(b)) || (a.windowId - b.windowId) || (a.index - b.index));
  updateTargets(visible);
  return visible;
}

function broadcastBrowserEvent(method, params) {
  for (const c of clients) {
    if (c.mode === 'browser' && c.discover) c.send({ method, params });
  }
}

function updateTargets(tabs) {
  const next = new Map();
  for (const t of tabs) next.set(targetIdFor(t.id), targetInfo(t));
  for (const [id, info] of next) {
    const old = lastTargets.get(id);
    if (!old) broadcastBrowserEvent('Target.targetCreated', { targetInfo: info });
    else if (JSON.stringify(old) !== JSON.stringify(info)) broadcastBrowserEvent('Target.targetInfoChanged', { targetInfo: info });
  }
  for (const id of lastTargets.keys()) {
    if (!next.has(id)) broadcastBrowserEvent('Target.targetDestroyed', { targetId: id });
  }
  lastTargets = next;
  cachedTabs = tabs;
}

function onExtMessage(text) {
  let msg;
  try { msg = JSON.parse(text); } catch (e) { return; }
  if (process.env.PI_BRIDGE_DEBUG) log('ext msg', JSON.stringify(msg).slice(0, 220));
  if (msg.id != null && extPending.has(msg.id)) {
    const p = extPending.get(msg.id);
    extPending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.data);
    else p.reject(new Error(msg.error || 'extension error'));
    return;
  }
  if (msg.type === 'hello') {
    if (msg.userAgent) {
      extInfo.userAgent = msg.userAgent;
      extInfo.version = msg.version || versionFromUserAgent(msg.userAgent);
    }
    log('extension connected', extInfo.version);
    refreshTabs().catch(e => log('refresh after hello failed', String(e)));
    return;
  }
  if (msg.type === 'pong') return;
  if (msg.type === 'event') {
    if (msg.event === 'cdp') {
      for (const c of clients) c.onCdpEvent(msg.tabId, msg.method, msg.params || {});
    } else if (msg.event === 'detach') {
      const tabId = msg.tabId;
      if (tabAttachCount.has(tabId)) tabAttachCount.delete(tabId);
      for (const c of clients) c.attachedTabs.delete(tabId);
    } else if (msg.event === 'log') {
      log('ext log:', msg.msg || '');
    } else if (msg.event === 'tabsChanged') {
      refreshTabs().catch(() => {});
    }
  }
}

// ---------- browser clients ----------
class BrowserClient {
  constructor(ws, mode, pageTabId) {
    this.ws = ws;
    this.mode = mode || 'browser';
    this.pageTabId = pageTabId != null ? pageTabId : null;
    this.sessions = new Map();
    this.attachedTabs = new Set();
    this.discover = false;
    this.closed = false;
    ws.onmessage = (t) => this.onMessage(t);
    ws.onclose = () => this.onClose();
    clients.add(this);
  }
  send(obj) { if (!this.closed) this.ws.sendJson(obj); }
  onCdpEvent(tabId, method, params) {
    if (this.mode === 'page') {
      if (tabId === this.pageTabId) this.send({ method, params });
      return;
    }
    for (const [sessionId, s] of this.sessions) {
      if (s.tabId === tabId) this.send({ method, params, sessionId });
    }
  }
  async onMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch (e) { return; }
    if (msg.id == null || !msg.method) return;
    try {
      if (process.env.PI_BRIDGE_DEBUG) log('c2s', msg.method, msg.sessionId || '', JSON.stringify(msg.params || {}).slice(0, 160));
      const result = await this.handle(msg.method, msg.params || {}, msg.sessionId);
      if (result !== undefined) this.send({ id: msg.id, result: result == null ? {} : result });
    } catch (e) {
      log('cmd error', msg.method, (e && e.message) || String(e));
      this.send({ id: msg.id, error: { code: -32000, message: (e && e.message) || String(e) } });
    }
  }
  async handle(method, params, sessionId) {
    if (this.mode === 'page') return this.handleSessionCommand(this.pageTabId, method, params);
    if (method === 'Browser.getVersion') {
      return { protocolVersion: '1.3', product: 'Chrome/' + extInfo.version, revision: '@', userAgent: extInfo.userAgent, jsVersion: '15.9' };
    }
    if (method === 'Browser.close') return {};
    if (method === 'Target.setDiscoverTargets') {
      this.discover = !!params.discover;
      if (this.discover) {
        const tabs = await refreshTabs().catch(() => cachedTabs);
        for (const t of tabs) this.send({ method: 'Target.targetCreated', params: { targetInfo: targetInfo(t) } });
      }
      return {};
    }
    if (method === 'Target.getTargets') {
      const tabs = await refreshTabs().catch(() => cachedTabs);
      return { targetInfos: tabs.map(targetInfo) };
    }
    if (method === 'Target.attachToTarget') {
      const tabId = tabIdFor(params.targetId);
      if (tabId == null) throw new Error('No target with id ' + params.targetId);
      const sessionId = crypto.randomBytes(16).toString('hex').toUpperCase();
      const tab = cachedTabs.find(t => t.id === tabId) || { id: tabId, title: '', url: '' };
      this.sessions.set(sessionId, { tabId, targetId: params.targetId });
      this.send({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: targetInfo(tab), waitingForDebugger: false } });
      return { sessionId };
    }
    if (method === 'Target.detachFromTarget') {
      const sid = params.sessionId;
      if (sid && this.sessions.has(sid)) {
        const s = this.sessions.get(sid);
        this.sessions.delete(sid);
        await this.releaseTab(s.tabId);
      }
      return {};
    }
    if (method === 'Target.createTarget') {
      const tab = await callExt('tabs.create', { url: params.url || 'about:blank', active: true }, 15000);
      await refreshTabs().catch(() => {});
      return { targetId: targetIdFor(tab.id) };
    }
    if (method === 'Target.closeTarget') {
      const tabId = tabIdFor(params.targetId);
      if (tabId != null) await callExt('tabs.remove', { tabId }, 10000);
      return { success: true };
    }
    if (method === 'Target.activateTarget') {
      const tabId = tabIdFor(params.targetId);
      if (tabId != null) await callExt('tabs.activate', { tabId }, 10000);
      return {};
    }
    if (method === 'Target.getTargetInfo') {
      const tabId = tabIdFor(params.targetId);
      const tab = cachedTabs.find(t => t.id === tabId) || { id: tabId, title: '', url: '' };
      return { targetInfo: targetInfo(tab) };
    }
    if (method === 'Target.setAutoAttach') return {};
    if (method === 'Target.getBrowserContexts') return { browserContextIds: [] };
    if (method.startsWith('Target.')) return {};
    if (sessionId) {
      const s = this.sessions.get(sessionId);
      if (!s) throw new Error('No session with id ' + sessionId);
      return this.handleSessionCommand(s.tabId, method, params);
    }
    if (method === 'Storage.getCookies' || method === 'Network.getAllCookies') {
      const tabs = await refreshTabs().catch(() => cachedTabs);
      if (tabs.length) {
        const active = tabs.find(t => t.active) || tabs[0];
        return this.handleSessionCommand(active.id, method, params);
      }
      return {};
    }
    if (method.startsWith('Browser.')) return {};
    throw new Error('Method not found: ' + method);
  }
  async handleSessionCommand(tabId, method, params) {
    if (method === 'WebMCP.enable' || method === 'Target.setAutoAttach' || method === 'Runtime.runIfWaitingForDebugger' || method === 'Target.setDiscoverTargets') return {};
    if (method === 'Runtime.evaluate' && params && params.expression === '1' && params.returnByValue) {
      return { result: { type: 'number', value: 1 } };
    }
    await ensureAttached(this, tabId);
    try {
      if (process.env.PI_BRIDGE_DEBUG) log('send', tabId, method);
      const res = await callExt('debugger.send', { tabId, method, params }, 30000);
      if (process.env.PI_BRIDGE_DEBUG) log('send done', tabId, method);
      return res == null ? {} : res;
    } catch (e) {
      const m = (e && e.message) || String(e);
      if (/not found|not supported|unknown method/i.test(m) && /^(WebMCP|Target)\./.test(method)) return {};
      throw e;
    }
  }
  async releaseTab(tabId) {
    if (!this.attachedTabs.has(tabId)) return;
    this.attachedTabs.delete(tabId);
    const n = (tabAttachCount.get(tabId) || 1) - 1;
    if (n <= 0) {
      tabAttachCount.delete(tabId);
      try { await callExt('debugger.detach', { tabId }, 5000); } catch (e) {}
    } else {
      tabAttachCount.set(tabId, n);
    }
  }
  onClose() {
    if (this.closed) return;
    this.closed = true;
    clients.delete(this);
    for (const tabId of Array.from(this.attachedTabs)) this.releaseTab(tabId);
  }
}

async function ensureAttached(client, tabId) {
  if (client.attachedTabs.has(tabId)) return;
  if (process.env.PI_BRIDGE_DEBUG) log('ensureAttached start', tabId);
  if (!tabAttachCount.has(tabId)) {
    await callExt('debugger.attach', { tabId }, 15000);
    if (process.env.PI_BRIDGE_DEBUG) log('ensureAttached attached', tabId);
    tabAttachCount.set(tabId, 0);
  }
  tabAttachCount.set(tabId, (tabAttachCount.get(tabId) || 0) + 1);
  client.attachedTabs.add(tabId);
}

// ---------- HTTP + WS server ----------
function jsonResponse(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=UTF-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1:' + PORT);
  try {
    if (u.pathname === '/json/version' || u.pathname === '/json/version/') {
      jsonResponse(res, 200, {
        Browser: 'Chrome/' + extInfo.version,
        'Protocol-Version': '1.3',
        'User-Agent': extInfo.userAgent,
        'V8-Version': '15.9.128.73',
        'WebKit-Version': '537.36',
        webSocketDebuggerUrl: 'ws://127.0.0.1:' + PORT + '/devtools/browser/' + GUID
      });
      return;
    }
    if (u.pathname === '/json/list' || u.pathname === '/json' || u.pathname === '/json/list/') {
      let tabs = [];
      try { tabs = await refreshTabs(); } catch (e) { tabs = cachedTabs; }
      const list = tabs.map(t => ({
        description: '',
        devtoolsFrontendUrl: '',
        id: targetIdFor(t.id),
        title: t.title || '',
        type: 'page',
        url: t.url || '',
        webSocketDebuggerUrl: 'ws://127.0.0.1:' + PORT + '/devtools/page/' + targetIdFor(t.id)
      }));
      jsonResponse(res, 200, list);
      return;
    }
    if (u.pathname === '/json/new' && (req.method === 'PUT' || req.method === 'GET')) {
      const url = u.searchParams.get('url') || 'about:blank';
      const tab = await callExt('tabs.create', { url, active: true }, 15000);
      await refreshTabs().catch(() => {});
      jsonResponse(res, 200, {
        description: '', devtoolsFrontendUrl: '', id: targetIdFor(tab.id), title: tab.title || '', type: 'page', url: tab.url || url,
        webSocketDebuggerUrl: 'ws://127.0.0.1:' + PORT + '/devtools/page/' + targetIdFor(tab.id)
      });
      return;
    }
    if (u.pathname.startsWith('/json/close/')) {
      const tabId = tabIdFor(decodeURIComponent(u.pathname.slice('/json/close/'.length)));
      if (tabId != null) await callExt('tabs.remove', { tabId }, 10000);
      res.writeHead(200); res.end('Target is closing');
      return;
    }
    if (u.pathname.startsWith('/json/activate/')) {
      const tabId = tabIdFor(decodeURIComponent(u.pathname.slice('/json/activate/'.length)));
      if (tabId != null) await callExt('tabs.activate', { tabId }, 10000);
      res.writeHead(200); res.end('Target activated');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  } catch (e) {
    jsonResponse(res, 500, { error: (e && e.message) || String(e) });
  }
});

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://127.0.0.1:' + PORT);
  const conn = acceptWebSocket(req, socket, head);
  if (u.pathname === '/extension') {
    if (extWs) { try { extWs.close(); } catch (e) {} }
    extWs = conn;
    conn.onmessage = onExtMessage;
    conn.onclose = () => {
      if (extWs === conn) {
        extWs = null;
        log('extension disconnected');
        for (const [id, p] of extPending) { clearTimeout(p.timer); p.reject(new Error('Browser extension disconnected')); }
        extPending.clear();
        for (const c of Array.from(clients)) { try { c.ws.close(); } catch (e) {} }
        lastTargets = new Map();
      }
    };
    return;
  }
  if (u.pathname.startsWith('/devtools/browser/')) {
    new BrowserClient(conn, 'browser');
    return;
  }
  if (u.pathname.startsWith('/devtools/page/')) {
    const tabId = tabIdFor(decodeURIComponent(u.pathname.slice('/devtools/page/'.length)));
    if (tabId == null) { conn.close(); return; }
    new BrowserClient(conn, 'page', tabId);
    return;
  }
  conn.close();
});

server.on('clientError', (err, socket) => { try { socket.destroy(); } catch (e) {} });

setInterval(() => {
  if (extWs) extWs.sendJson({ type: 'ping' });
}, 15000).unref();

server.listen(PORT, HOST, () => {
  log('listening on ' + HOST + ':' + PORT + ' guid=' + GUID);
  console.log('Pi Browser Bridge listening on ws://' + HOST + ':' + PORT);
});
