#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const HOST_NAME = 'com.pi.browser_bridge';
const LOG_FILE = process.env.PI_BRIDGE_HOST_LOG || '/tmp/pi-browser-bridge-host.log';
const PI_BIN = process.env.PI_BIN || 'pi';
const PI_CWD = process.env.PI_BRIDGE_CWD || path.resolve(__dirname, '..');
const BRIDGE_PORT = String(process.env.PI_BRIDGE_PORT || 9222);
const BROWSER_SESSION = 'pi_bridge_' + process.pid;
const MAX_FRAME = 900 * 1024;

function log(...args) {
  const line = new Date().toISOString() + ' [' + process.pid + '] ' + args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) {}
}

function send(msg) {
  let buf;
  try { buf = Buffer.from(JSON.stringify(msg), 'utf8'); } catch (e) { return; }
  if (buf.length > MAX_FRAME) {
    const copy = { ...msg };
    if (typeof copy.text === 'string') copy.text = copy.text.slice(0, 300000) + '\n…(输出过长，已截断)';
    if (typeof copy.delta === 'string') copy.delta = copy.delta.slice(0, 200000);
    buf = Buffer.from(JSON.stringify(copy), 'utf8');
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(buf.length, 0);
  try { process.stdout.write(Buffer.concat([header, buf])); } catch (e) { log('send error', String(e)); }
}

function panelLog(...args) { log('[panel]', ...args); }

// Native messaging stdin reader: 4-byte little-endian length + UTF-8 JSON.
let inBuf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  while (inBuf.length >= 4) {
    const len = inBuf.readUInt32LE(0);
    if (len > 32 * 1024 * 1024) { log('frame too large', len); process.exit(1); }
    if (inBuf.length < 4 + len) return;
    const jsonText = inBuf.subarray(4, 4 + len).toString('utf8');
    inBuf = inBuf.subarray(4 + len);
    let msg;
    try { msg = JSON.parse(jsonText); } catch (e) { log('bad panel json', String(e)); continue; }
    try { onPanelMessage(msg); } catch (e) { log('panel handler error', String(e)); }
  }
});
process.stdin.on('end', () => shutdown('stdin end'));
process.stdin.on('error', () => shutdown('stdin error'));

let pi = null;
let piBuf = '';
let shuttingDown = false;
let piReady = false;
let availableModels = [];
let currentModel = null;
let thinkingLevel = 'off';
let availableLevels = ['off'];
let activeRun = null; // { panelId, piId, assistantStarted, startedAt }
let pendingResponses = new Map();
let seq = 0;

const SYSTEM_PROMPT = [
  'You are Pi embedded in the side panel of the user\'s browser.',
  'You control the attached browser tab exclusively through the agent-browser CLI from your bash tool.',
  'Use this exact session and CDP endpoint for every agent-browser command:',
  '  agent-browser --session ' + BROWSER_SESSION + ' --cdp ' + BRIDGE_PORT + ' <command>',
  'Each user message includes an [Attached browser tab] context block with target_id, title and url.',
  'Before any page operation, select the attached tab:',
  '  agent-browser --session ' + BROWSER_SESSION + ' --cdp ' + BRIDGE_PORT + ' tab <target_id>',
  'Only read or write the attached tab. Do not create, close, or switch to other tabs unless the user explicitly asks.',
  'Writes to the page are always allowed and need no confirmation.',
  'The user message may include a [Selected text from page] block, a [Selected DOM elements] JSON block, and attached images. Treat them as context for the request.',
  'The user may switch browser tabs at any time; always use the target_id from the latest user message.',
  'Reply concisely, in the user\'s language.'
].join('\n');

function spawnPi() {
  const env = { ...process.env };
  const pathParts = [];
  if (path.isAbsolute(PI_BIN)) pathParts.push(path.dirname(PI_BIN));
  if (process.env.PI_BRIDGE_EXTRA_PATH) pathParts.push(...process.env.PI_BRIDGE_EXTRA_PATH.split(':'));
  const home = process.env.HOME || '';
  if (home) pathParts.push(path.join(home, '.pi', 'agent', 'bin'), path.join(home, '.local', 'bin'));
  pathParts.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin');
  if (env.PATH) pathParts.push(env.PATH);
  env.PATH = Array.from(new Set(pathParts.filter(Boolean))).join(':');
  log('spawning pi', PI_BIN, 'cwd', PI_CWD, 'session', BROWSER_SESSION);
  pi = spawn(PI_BIN, ['--mode', 'rpc', '--no-session', '--no-mcp', '--append-system-prompt', SYSTEM_PROMPT], {
    cwd: PI_CWD,
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  pi.on('error', (err) => {
    log('pi spawn error', String(err));
    send({ type: 'host_error', error: '无法启动 pi: ' + String(err && err.message || err) });
  });
  pi.on('exit', (code, signal) => {
    log('pi exit', code, signal);
    if (activeRun) {
      send({ type: 'error', id: activeRun.panelId, error: 'pi 进程已退出' });
      activeRun = null;
    }
    send({ type: 'host_error', error: 'pi 进程已退出 (' + (signal || code) + ')' });
    setTimeout(() => process.exit(0), 80);
  });
  pi.stderr.on('data', (d) => {
    const s = d.toString('utf8').trim();
    if (s) log('[pi stderr]', s.slice(0, 1000));
  });
  pi.stdout.on('data', (d) => {
    piBuf += d.toString('utf8');
    let idx;
    while ((idx = piBuf.indexOf('\n')) >= 0) {
      let line = piBuf.slice(0, idx);
      piBuf = piBuf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); } catch (e) { log('bad pi json', line.slice(0, 200)); continue; }
      try { onPiRecord(rec); } catch (e) { log('pi handler error', String(e)); }
    }
  });
  pi.stdin.on('error', () => {});
  // readiness handshake
  piWrite({ id: '__ready', type: 'get_state' });
}

function piWrite(cmd) {
  if (!pi || !pi.stdin || pi.stdin.destroyed) return false;
  try {
    pi.stdin.write(JSON.stringify(cmd) + '\n');
    return true;
  } catch (e) {
    log('pi write error', String(e));
    return false;
  }
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
  }
  return '';
}

function shortArgs(toolName, args) {
  if (!args || typeof args !== 'object') return '';
  if (typeof args.command === 'string') return args.command.replace(/\s+/g, ' ').slice(0, 90);
  if (typeof args.path === 'string') return args.path;
  if (typeof args.file_path === 'string') return args.file_path;
  try { return JSON.stringify(args).slice(0, 90); } catch (e) { return ''; }
}

function sendState() {
  send({ type: 'state', model: currentModel, thinkingLevel, session: BROWSER_SESSION });
}
function sendModels() {
  send({
    type: 'models',
    models: availableModels.map((m) => ({
      provider: m.provider,
      id: m.id,
      name: m.name || m.id,
      reasoning: !!m.reasoning,
      input: Array.isArray(m.input) ? m.input : [],
      contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : 0,
      maxTokens: typeof m.maxTokens === 'number' ? m.maxTokens : 0,
      cost: m.cost && typeof m.cost === 'object'
        ? { input: m.cost.input || 0, output: m.cost.output || 0 }
        : null
    }))
  });
}
function sendLevels() {
  send({ type: 'thinking_levels', levels: availableLevels, current: thinkingLevel });
}
function sendReadySnapshot() {
  send({ type: 'ready', session: BROWSER_SESSION, cwd: PI_CWD, model: currentModel, thinkingLevel });
  sendState();
  sendModels();
  sendLevels();
}
function requestModels() {
  if (!piReady) return;
  const id = 'models_' + (++seq);
  pendingResponses.set(id, { kind: 'models' });
  piWrite({ id, type: 'get_available_models' });
}
function requestLevels() {
  if (!piReady) return;
  const id = 'levels_' + (++seq);
  pendingResponses.set(id, { kind: 'levels' });
  piWrite({ id, type: 'get_available_thinking_levels' });
}
function requestState() {
  if (!piReady) return;
  const id = 'state_' + (++seq);
  pendingResponses.set(id, { kind: 'state' });
  piWrite({ id, type: 'get_state' });
}

function extractImages(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((b) => b && b.type === 'image' && typeof b.data === 'string' && typeof b.mimeType === 'string')
    .map((b) => ({ data: b.data, mimeType: b.mimeType }));
}

function shrinkImage(img) {
  if (img.data.length <= 600 * 1024) return img;
  if (!fs.existsSync('/usr/bin/sips')) return img;
  let tmpIn = null;
  let tmpOut = null;
  try {
    const base = path.join(require('os').tmpdir(), 'pi-browser-bridge-img-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
    tmpIn = base + '.img';
    tmpOut = base + '.jpg';
    fs.writeFileSync(tmpIn, Buffer.from(img.data, 'base64'));
    execFileSync('/usr/bin/sips', ['-Z', '1400', '-s', 'format', 'jpeg', '-s', 'formatOptions', '72', tmpIn, '--out', tmpOut], { stdio: 'ignore' });
    const out = fs.readFileSync(tmpOut).toString('base64');
    if (out && out.length < img.data.length) return { data: out, mimeType: 'image/jpeg' };
  } catch (e) {
    log('shrink image failed', String(e));
  } finally {
    try { if (tmpIn) fs.unlinkSync(tmpIn); } catch (e) {}
    try { if (tmpOut) fs.unlinkSync(tmpOut); } catch (e) {}
  }
  return img;
}

function forwardImages(pid, content) {
  if (!activeRun) return;
  const images = extractImages(content);
  if (!images.length) return;
  activeRun.imageCount = activeRun.imageCount || 0;
  activeRun.seenImages = activeRun.seenImages || new Set();
  for (const raw of images) {
    if (activeRun.imageCount >= 4) break;
    const sig = raw.mimeType + ':' + raw.data.length + ':' + raw.data.slice(0, 96) + ':' + raw.data.slice(-96);
    if (activeRun.seenImages.has(sig)) continue;
    const img = shrinkImage(raw);
    if (!img.data || img.data.length > 800 * 1024) {
      log('image skipped (too large)', img.mimeType, img.data ? img.data.length : 0);
      continue;
    }
    activeRun.seenImages.add(sig);
    activeRun.imageCount++;
    log('assistant_image', pid, img.mimeType, img.data.length);
    send({ type: 'assistant_image', id: pid, data: img.data, mimeType: img.mimeType });
  }
}

function onPiRecord(rec) {
  const t = rec.type;
  if (t === 'response') {
    if (rec.id === '__ready') {
      if (rec.success) {
        const data = rec.data || {};
        currentModel = data.model || null;
        thinkingLevel = data.thinkingLevel || 'off';
        piReady = true;
        log('pi ready', JSON.stringify(data).slice(0, 300));
        sendReadySnapshot();
        requestModels();
        requestLevels();
      } else {
        send({ type: 'host_error', error: 'pi 初始化失败: ' + (rec.error || 'unknown') });
      }
      return;
    }
    const pending = pendingResponses.get(rec.id);
    if (pending) {
      pendingResponses.delete(rec.id);
      if (pending.kind === 'prompt') {
        if (!rec.success) {
          const run = activeRun && activeRun.piId === rec.id ? activeRun : null;
          if (run) activeRun = null;
          send({ type: 'error', id: run ? run.panelId : pending.panelId, error: rec.error || 'prompt 被拒绝' });
          if (run) send({ type: 'done', id: run.panelId, aborted: false, error: true });
        }
      } else if (pending.kind === 'abort') {
        log('abort response', rec.success);
      } else if (pending.kind === 'models') {
        if (rec.success && rec.data && Array.isArray(rec.data.models)) {
          availableModels = rec.data.models;
          sendModels();
        }
      } else if (pending.kind === 'levels') {
        if (rec.success && rec.data && Array.isArray(rec.data.levels)) {
          availableLevels = rec.data.levels.length ? rec.data.levels : ['off'];
          if (!availableLevels.includes(thinkingLevel)) thinkingLevel = availableLevels[0];
          sendLevels();
        }
      } else if (pending.kind === 'state') {
        if (rec.success && rec.data) {
          if (rec.data.model) currentModel = rec.data.model;
          if (typeof rec.data.thinkingLevel === 'string') thinkingLevel = rec.data.thinkingLevel;
          sendState();
          requestLevels();
        }
      } else if (pending.kind === 'set_model') {
        if (rec.success) {
          if (rec.data) currentModel = rec.data;
          sendState();
          requestState();
        } else {
          send({ type: 'error', error: '切换模型失败：' + (rec.error || '未知错误') });
          sendState();
        }
      } else if (pending.kind === 'set_thinking') {
        if (rec.success) {
          if (pending.level) thinkingLevel = pending.level;
          sendState();
          requestState();
        } else {
          send({ type: 'error', error: '切换思考强度失败：' + (rec.error || '未知错误') });
          sendState();
        }
      }
    }
    return;
  }
  if (t === 'extension_ui_request') {
    if (['select', 'confirm', 'input', 'editor'].includes(rec.method)) {
      piWrite({ type: 'extension_ui_response', id: rec.id, cancelled: true });
    }
    return;
  }
  if (!activeRun) return;
  const pid = activeRun.panelId;
  if (t === 'message_start') {
    if (rec.message && rec.message.role === 'assistant') {
      activeRun.assistantStarted = false;
    }
    return;
  }
  if (t === 'message_update') {
    const ev = rec.assistantMessageEvent;
    if (!ev) return;
    if (ev.type === 'text_start') {
      if (!activeRun.assistantStarted) {
        activeRun.assistantStarted = true;
        send({ type: 'assistant_start', id: pid });
      }
    } else if (ev.type === 'text_delta') {
      if (!activeRun.assistantStarted) {
        activeRun.assistantStarted = true;
        send({ type: 'assistant_start', id: pid });
      }
      if (ev.delta) send({ type: 'assistant_delta', id: pid, delta: ev.delta });
    }
    return;
  }
  if (t === 'message_end') {
    const msg = rec.message || {};
    if (msg.role !== 'assistant') return;
    const text = extractText(msg.content);
    if (text) {
      if (!activeRun.assistantStarted) {
        activeRun.assistantStarted = true;
        send({ type: 'assistant_start', id: pid });
      }
      send({ type: 'assistant_text', id: pid, text });
    }
    return;
  }
  if (t === 'tool_execution_start') {
    const detail = shortArgs(rec.toolName, rec.args);
    send({ type: 'activity', id: pid, state: 'running', toolCallId: rec.toolCallId, tool: rec.toolName, text: detail });
    return;
  }
  if (t === 'tool_execution_end') {
    const detail = shortArgs(rec.toolName, rec.args);
    if (rec.result && rec.result.content) forwardImages(pid, rec.result.content);
    send({ type: 'activity', id: pid, state: rec.isError ? 'error' : 'done', toolCallId: rec.toolCallId, tool: rec.toolName, text: detail });
    return;
  }
  if (t === 'agent_settled') {
    const run = activeRun;
    activeRun = null;
    send({ type: 'done', id: run.panelId, aborted: rec.aborted === true });
    return;
  }
}

function buildPrompt(msg) {
  const c = msg.context || {};
  const lines = ['[Attached browser tab]'];
  if (c.targetId) {
    lines.push('target_id: ' + c.targetId);
    lines.push('title: ' + (c.title || ''));
    lines.push('url: ' + (c.url || ''));
  } else {
    lines.push('target_id: (none)');
  }
  lines.push('[/Attached browser tab]');
  const selection = typeof c.selection === 'string' ? c.selection.trim() : '';
  if (selection) {
    lines.push('');
    lines.push('[Selected text from page]');
    lines.push(selection.slice(0, 8000));
    lines.push('[/Selected text from page]');
  }
  const domEls = c.dom && Array.isArray(c.dom.elements) ? c.dom.elements : [];
  if (domEls.length) {
    let domJson;
    try {
      domJson = JSON.stringify({
        page: c.dom.page || { title: c.title || '', url: c.url || '' },
        count: domEls.length,
        elements: domEls
      });
    } catch (e) { domJson = ''; }
    if (domJson) {
      if (domJson.length > 16000) domJson = domJson.slice(0, 16000) + '\n…(已截断)';
      lines.push('');
      lines.push('[Selected DOM elements]');
      lines.push(domJson);
      lines.push('[/Selected DOM elements]');
    }
  }
  lines.push('');
  lines.push('用户请求：');
  lines.push(msg.text || '');
  return lines.join('\n');
}

function onPanelMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const type = msg.type;
  panelLog('recv', type, msg.id || '');
  if (type === 'hello') {
    if (!pi) spawnPi();
    if (piReady) {
      sendReadySnapshot();
      if (!availableModels.length) requestModels();
      requestLevels();
    }
    return;
  }
  if (type === 'set_model') {
    if (!pi || !piReady) { send({ type: 'error', error: 'pi 尚未就绪' }); return; }
    const id = 'set_model_' + (++seq);
    pendingResponses.set(id, { kind: 'set_model' });
    log('set_model', msg.provider || '', msg.modelId || '');
    piWrite({ id, type: 'set_model', provider: msg.provider, modelId: msg.modelId });
    return;
  }
  if (type === 'set_thinking') {
    if (!pi || !piReady) { send({ type: 'error', error: 'pi 尚未就绪' }); return; }
    const id = 'set_thinking_' + (++seq);
    pendingResponses.set(id, { kind: 'set_thinking', level: msg.level });
    log('set_thinking', msg.level || '');
    piWrite({ id, type: 'set_thinking_level', level: msg.level });
    return;
  }
  if (type === 'context') {
    log('context', JSON.stringify(msg.context || {}).slice(0, 300));
    return;
  }
  if (type === 'prompt') {
    if (!pi || !piReady) { send({ type: 'error', id: msg.id, error: 'pi 尚未就绪' }); return; }
    if (activeRun) { send({ type: 'error', id: msg.id, error: '已有任务正在运行，请先停止' }); return; }
    const piId = 'prompt_' + (++seq);
    activeRun = { panelId: msg.id, piId, assistantStarted: false, startedAt: Date.now(), imageCount: 0, seenImages: new Set() };
    pendingResponses.set(piId, { kind: 'prompt', panelId: msg.id });
    const images = Array.isArray(msg.images) ? msg.images.filter((im) =>
      im && im.type === 'image' && typeof im.data === 'string' && typeof im.mimeType === 'string'
    ).map((im) => ({ type: 'image', data: im.data, mimeType: im.mimeType })) : [];
    const context = msg.context || {};
    const domCount = context.dom && Array.isArray(context.dom.elements) ? context.dom.elements.length : 0;
    log('prompt', piId, msg.id, 'target', context.targetId || '-', 'images', images.length,
      'sel', typeof context.selection === 'string' ? context.selection.length : 0, 'dom', domCount);
    const cmd = { id: piId, type: 'prompt', message: buildPrompt(msg) };
    if (images.length) cmd.images = images;
    const ok = piWrite(cmd);
    if (!ok) {
      pendingResponses.delete(piId);
      activeRun = null;
      send({ type: 'error', id: msg.id, error: '无法写入 pi 进程' });
      send({ type: 'done', id: msg.id, aborted: false, error: true });
    }
    return;
  }
  if (type === 'abort') {
    if (!pi || !piReady) return;
    const abortId = 'abort_' + (++seq);
    pendingResponses.set(abortId, { kind: 'abort' });
    piWrite({ id: abortId, type: 'abort' });
    return;
  }
  if (type === 'ping') { send({ type: 'pong' }); return; }
}

function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutdown', reason);
  if (pi) {
    try { pi.stdin.end(); } catch (e) {}
    try { pi.kill('SIGTERM'); } catch (e) {}
    setTimeout(() => { try { pi.kill('SIGKILL'); } catch (e) {} process.exit(0); }, 900);
    setTimeout(() => process.exit(0), 1200);
  } else {
    process.exit(0);
  }
}

process.stdout.on('error', () => shutdown('stdout error'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => {
  log('uncaught', String(e && e.stack || e));
  if (e && e.code === 'EPIPE') shutdown('EPIPE');
});
process.on('unhandledRejection', (e) => { log('unhandledRejection', String(e && e.stack || e)); });

log('native host started, session', BROWSER_SESSION);
