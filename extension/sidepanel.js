'use strict';

const NATIVE_HOST = 'com.pi.browser_bridge';
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const $ = (id) => document.getElementById(id);
const messagesEl = $('messages');
const emptyEl = $('empty');
const tabCard = $('tabCard');
const activityEl = $('activity');
const activityText = $('activityText');
const inputEl = $('input');
const sendBtn = $('sendBtn');
const stopBtn = $('stopBtn');
const connEl = $('conn');
const connText = $('connText');
const contextBar = $('contextBar');
const selectionChip = $('selectionChip');
const selectionChipText = $('selectionChipText');
const selectionChipRemove = $('selectionChipRemove');
const domChip = $('domChip');
const domChipText = $('domChipText');
const domChipRemove = $('domChipRemove');
const imageChips = $('imageChips');
const pickBtn = $('pickBtn');
const modelPicker = $('modelPicker');
const modelBtn = $('modelBtn');
const modelBtnLabel = $('modelBtnLabel');
const modelMenu = $('modelMenu');
const modelSearch = $('modelSearch');
const modelList = $('modelList');
const thinkingPicker = $('thinkingPicker');
const thinkingBtn = $('thinkingBtn');
const thinkingBtnLabel = $('thinkingBtnLabel');
const thinkingMenu = $('thinkingMenu');
const thinkingList = $('thinkingList');
const composerBox = $('composerBox');
const lightbox = $('lightbox');
const lightboxImg = $('lightboxImg');

let windowId = null;
let bgPort = null;
let bgReconnectTimer = null;
let wantAttach = true;
let attachState = { enabled: false, status: 'detached', error: null, targetId: null, tab: null };

let nativePort = null;
let piState = 'connecting';
let piError = '';
let lastShownError = '';

let running = false;
let aborting = false;
let promptSeq = 0;
let activePromptId = null;
let currentAssistant = null;

let selectionText = '';
let domContext = null;
let pickerActive = false;
let images = [];
let imageSeq = 0;

let availableModels = [];
let currentModel = null;
let thinkingLevel = 'off';
let availableLevels = ['off'];

let modelMenuOpen = false;
let thinkingMenuOpen = false;
let modelQuery = '';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function hasMessages() {
  return !!messagesEl.querySelector('.msg');
}
function syncEmpty() {
  emptyEl.classList.toggle('hidden', hasMessages());
}

function appendUser(text, imgs, attachments) {
  const node = el('div', 'msg msg-user');
  if (text) node.appendChild(el('div', 'msg-user-text', text));
  if (imgs && imgs.length) {
    const row = el('div', 'msg-user-images');
    for (const im of imgs) {
      const img = document.createElement('img');
      img.src = im.dataUrl;
      img.alt = im.name || '图片';
      img.title = im.name || '';
      img.addEventListener('click', () => openLightbox(im.dataUrl));
      row.appendChild(img);
    }
    node.appendChild(row);
  }
  const sel = attachments && attachments.selection ? String(attachments.selection).trim() : '';
  const dom = attachments && attachments.dom && Array.isArray(attachments.dom.elements) ? attachments.dom : null;
  if (sel || dom) {
    const wrap = el('div', 'msg-user-attachments');
    if (sel) {
      const row = el('div', 'msg-user-attachment');
      row.appendChild(el('span', 'user-attachment-label', '选中文字'));
      const snippet = sel.length > 160 ? sel.slice(0, 160) + '…' : sel;
      const textNode = el('span', 'user-attachment-text', snippet);
      textNode.title = sel;
      row.appendChild(textNode);
      wrap.appendChild(row);
    }
    if (dom) {
      const row = el('div', 'msg-user-attachment');
      row.appendChild(el('span', 'user-attachment-label', 'DOM'));
      const selectors = dom.elements.map((e) => e && (e.selector || e.tag || '')).filter(Boolean);
      let summary = '已选 ' + dom.elements.length + ' 个元素';
      if (selectors.length) {
        summary += ' · ' + selectors.slice(0, 3).join('、') + (selectors.length > 3 ? ' …' : '');
      }
      const textNode = el('span', 'user-attachment-text', summary);
      textNode.title = selectors.join('\n');
      row.appendChild(textNode);
      wrap.appendChild(row);
    }
    node.appendChild(wrap);
  }
  messagesEl.appendChild(node);
  syncEmpty();
  scrollToBottom();
}
function appendError(text) {
  messagesEl.appendChild(el('div', 'msg msg-error', '出错：' + text));
  syncEmpty();
  scrollToBottom();
}
function startAssistant() {
  if (currentAssistant) {
    if (currentAssistant.text) {
      currentAssistant.committed += (currentAssistant.committed ? '\n\n' : '') + currentAssistant.text;
      currentAssistant.text = '';
    }
    return;
  }
  const node = el('div', 'msg msg-assistant');
  messagesEl.appendChild(node);
  currentAssistant = { el: node, text: '', committed: '', images: [] };
  syncEmpty();
  scrollToBottom();
}
function openLightbox(src) {
  if (!src) return;
  lightboxImg.src = src;
  lightbox.classList.remove('hidden');
}
function closeLightbox() {
  lightbox.classList.add('hidden');
  lightboxImg.src = '';
}
function renderAssistant() {
  if (!currentAssistant) return;
  const parts = [];
  if (currentAssistant.committed) parts.push(currentAssistant.committed);
  if (currentAssistant.text) parts.push(currentAssistant.text);
  const text = parts.join('\n\n');
  if (typeof renderMarkdown === 'function') {
    currentAssistant.el.innerHTML = renderMarkdown(text);
  } else {
    currentAssistant.el.textContent = text;
  }
  if (currentAssistant.images.length) {
    const wrap = el('div', 'assistant-images');
    for (const im of currentAssistant.images) {
      const img = document.createElement('img');
      img.src = im.dataUrl;
      img.alt = 'Pi 图片';
      img.title = '点击放大';
      img.addEventListener('click', () => openLightbox(im.dataUrl));
      wrap.appendChild(img);
    }
    currentAssistant.el.appendChild(wrap);
  }
  scrollToBottom();
}

function showActivity(text, isError) {
  activityEl.classList.remove('hidden');
  activityEl.classList.toggle('activity-error', !!isError);
  activityText.textContent = text;
}
function hideActivity() {
  activityEl.classList.add('hidden');
  activityEl.classList.remove('activity-error');
  activityText.textContent = '';
  aborting = false;
  stopBtn.disabled = false;
}

function toolLabel(tool) {
  switch (tool) {
    case 'bash': return '运行命令';
    case 'read': return '读取文件';
    case 'edit':
    case 'write': return '修改文件';
    default: return '调用 ' + (tool || '工具');
  }
}
function handleActivity(msg) {
  if (!running) return;
  if (msg.state === 'running') {
    const detail = msg.tool === 'bash' && msg.text ? ' · ' + msg.text : '';
    showActivity('Pi 正在' + toolLabel(msg.tool) + detail, false);
  } else if (msg.state === 'error') {
    showActivity('工具返回错误 · ' + (msg.tool || '工具'), true);
  } else {
    hideActivity();
  }
}

function nativeContext() {
  const tab = attachState.tab || {};
  return {
    targetId: attachState.enabled && attachState.status === 'attached' ? attachState.targetId : null,
    tabId: tab.id != null ? tab.id : null,
    title: tab.title || '',
    url: tab.url || '',
    status: attachState.status,
    selection: selectionText || '',
    dom: domContext || null
  };
}

function sendNative(msg) {
  if (!nativePort) return false;
  try { nativePort.postMessage(msg); return true; } catch (e) { return false; }
}

function renderConn() {
  connEl.classList.remove('conn-connecting', 'conn-connected', 'conn-error');
  if (piState === 'connected') {
    connEl.classList.add('conn-connected');
    connText.textContent = '已连接';
    connEl.title = 'Pi 已连接';
  } else if (piState === 'connecting') {
    connEl.classList.add('conn-connecting');
    connText.textContent = '连接中…';
    connEl.title = 'Pi 连接中';
  } else {
    connEl.classList.add('conn-error');
    connText.textContent = '未连接 · 重试';
    connEl.title = piError || 'Pi 连接失败，点击重试';
  }
}
function setPiState(state, error) {
  piState = state;
  piError = error || '';
  renderConn();
  updateComposer();
  if (state === 'error' && piError && piError !== lastShownError) {
    lastShownError = piError;
    appendError(piError);
  }
}

function isAttached() {
  return !!(attachState.enabled && attachState.status === 'attached');
}
function isEditable() {
  return !running && isAttached() && piState === 'connected';
}

function modelKey(m) {
  if (!m) return '';
  return String(m.provider || '') + '/' + String(m.id || '');
}
function modelLabel(m) {
  if (!m) return '模型';
  return m.name || m.id || '模型';
}
function formatTokens(n) {
  if (!n || typeof n !== 'number') return '';
  if (n >= 1000000) return (Math.round(n / 100000) / 10) + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}
function modelMetaTags(m) {
  const tags = [];
  if (Array.isArray(m.input) && m.input.indexOf('image') >= 0) tags.push({ text: '图像', cls: '' });
  const cw = formatTokens(m.contextWindow);
  if (cw) tags.push({ text: '上下文 ' + cw, cls: '' });
  return tags;
}
function renderModelButton() {
  modelBtnLabel.textContent = currentModel ? modelLabel(currentModel) : '模型';
  if (currentModel) {
    const sub = (currentModel.provider ? currentModel.provider + ' · ' : '') + (currentModel.id || '');
    modelBtn.title = '模型：' + modelLabel(currentModel) + (sub ? '（' + sub + '）' : '');
  } else {
    modelBtn.title = '模型';
  }
}
function renderModelList() {
  const q = modelQuery.trim().toLowerCase();
  const list = availableModels.filter((m) => {
    if (!q) return true;
    return [m.name, m.id, m.provider].filter(Boolean).join(' ').toLowerCase().indexOf(q) >= 0;
  });
  modelList.replaceChildren();
  if (!list.length) {
    modelList.appendChild(el('div', 'picker-empty', q ? '没有匹配的模型' : '暂无可用模型'));
    return;
  }
  const currentKey = currentModel ? modelKey(currentModel) : '';
  for (const m of list) {
    const key = modelKey(m);
    const selected = key === currentKey;
    const btn = el('button', 'picker-item' + (selected ? ' selected' : ''));
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    btn.dataset.key = key;
    const main = el('span', 'picker-item-main');
    const name = el('span', 'picker-item-name');
    name.appendChild(document.createTextNode(modelLabel(m)));
    for (const tag of modelMetaTags(m)) {
      name.appendChild(el('span', 'meta-tag' + (tag.cls ? ' ' + tag.cls : ''), tag.text));
    }
    main.appendChild(name);
    const sub = (m.provider ? m.provider + ' · ' : '') + (m.id || '');
    main.appendChild(el('span', 'picker-item-sub', sub));
    btn.appendChild(main);
    btn.appendChild(el('span', 'picker-check', '✓'));
    btn.addEventListener('click', () => selectModel(m));
    modelList.appendChild(btn);
  }
}
function renderModelSelect() {
  renderModelButton();
  if (modelMenuOpen) renderModelList();
}
function selectModel(m) {
  closePickers();
  if (currentModel && modelKey(currentModel) === modelKey(m)) return;
  currentModel = m;
  renderModelButton();
  if (!sendNative({ type: 'set_model', provider: m.provider, modelId: m.id })) {
    appendError('无法切换模型：Pi 未连接');
  }
}

const THINKING_LABELS = {
  off: '关闭',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高'
};
const THINKING_DESCRIPTIONS = {
  off: '不启用思考，响应最快',
  minimal: '最少思考步骤',
  low: '快速思考',
  medium: '平衡速度与深度',
  high: '更深入思考，适合复杂任务',
  xhigh: '长时间思考',
  max: '最大思考预算'
};
function thinkingLabel(level) {
  return THINKING_LABELS[level] || level || '—';
}
function renderThinkingButton() {
  thinkingBtnLabel.textContent = thinkingLabel(thinkingLevel);
  thinkingBtn.title = '思考强度：' + thinkingLabel(thinkingLevel);
}
function renderThinkingList() {
  const levels = availableLevels.length ? availableLevels.slice() : ['off'];
  if (thinkingLevel && levels.indexOf(thinkingLevel) < 0) levels.push(thinkingLevel);
  thinkingList.replaceChildren();
  for (const level of levels) {
    const selected = level === thinkingLevel;
    const btn = el('button', 'picker-item' + (selected ? ' selected' : ''));
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    const main = el('span', 'picker-item-main');
    main.appendChild(el('span', 'picker-item-name', thinkingLabel(level)));
    main.appendChild(el('span', 'thinking-desc', THINKING_DESCRIPTIONS[level] || ''));
    btn.appendChild(main);
    btn.appendChild(el('span', 'picker-check', '✓'));
    btn.addEventListener('click', () => selectThinking(level));
    thinkingList.appendChild(btn);
  }
}
function renderThinkingSelect() {
  renderThinkingButton();
  if (thinkingMenuOpen) renderThinkingList();
}
function selectThinking(level) {
  closePickers();
  if (!level || level === thinkingLevel) return;
  thinkingLevel = level;
  renderThinkingButton();
  if (!sendNative({ type: 'set_thinking', level })) {
    appendError('无法切换思考强度：Pi 未连接');
  }
}

function closePickers() {
  if (modelMenuOpen) {
    modelMenuOpen = false;
    modelMenu.classList.add('hidden');
    modelBtn.setAttribute('aria-expanded', 'false');
  }
  if (thinkingMenuOpen) {
    thinkingMenuOpen = false;
    thinkingMenu.classList.add('hidden');
    thinkingBtn.setAttribute('aria-expanded', 'false');
  }
  const focused = document.querySelectorAll('.picker-item.kb-focus');
  for (const node of focused) node.classList.remove('kb-focus');
}
function toggleModelMenu() {
  if (modelBtn.disabled) return;
  const willOpen = !modelMenuOpen;
  closePickers();
  if (!willOpen) return;
  modelMenuOpen = true;
  modelMenu.classList.remove('hidden');
  modelBtn.setAttribute('aria-expanded', 'true');
  modelQuery = '';
  modelSearch.value = '';
  renderModelList();
  const selected = modelList.querySelector('.picker-item.selected') || modelList.querySelector('.picker-item');
  if (selected) selected.classList.add('kb-focus');
  setTimeout(() => { try { modelSearch.focus(); } catch (e) {} }, 0);
}
function toggleThinkingMenu() {
  if (thinkingBtn.disabled) return;
  const willOpen = !thinkingMenuOpen;
  closePickers();
  if (!willOpen) return;
  thinkingMenuOpen = true;
  thinkingMenu.classList.remove('hidden');
  thinkingBtn.setAttribute('aria-expanded', 'true');
  renderThinkingList();
  const selected = thinkingList.querySelector('.picker-item.selected') || thinkingList.querySelector('.picker-item');
  if (selected) selected.classList.add('kb-focus');
}

function renderContext() {
  const hasSelection = selectionText.trim().length > 0;
  const hasDom = !!(domContext && Array.isArray(domContext.elements) && domContext.elements.length);
  const hasImages = images.length > 0;
  contextBar.classList.toggle('hidden', !(hasSelection || hasDom || hasImages));
  selectionChip.classList.toggle('hidden', !hasSelection);
  if (hasSelection) {
    const oneLine = selectionText.replace(/\s+/g, ' ').trim();
    selectionChipText.textContent = oneLine.length > 120 ? oneLine.slice(0, 120) + '…' : oneLine;
    selectionChip.title = selectionText;
  }
  domChip.classList.toggle('hidden', !hasDom);
  if (hasDom) {
    domChipText.textContent = '已选 ' + domContext.elements.length + ' 个元素';
    domChip.title = domContext.elements.map((e) => e.selector || e.tag || '').join('\n');
  }
  imageChips.replaceChildren();
  for (const im of images) {
    const wrap = el('div', 'image-chip');
    const img = document.createElement('img');
    img.src = im.dataUrl;
    img.alt = im.name || '图片';
    img.title = im.name || '';
    wrap.appendChild(img);
    const x = el('button', 'image-remove', '×');
    x.type = 'button';
    x.title = '移除图片';
    x.setAttribute('aria-label', '移除图片');
    x.addEventListener('click', () => removeImage(im.id));
    wrap.appendChild(x);
    imageChips.appendChild(wrap);
  }
}

function updateComposer() {
  const attached = isAttached();
  const connected = piState === 'connected';
  const editable = isEditable();
  inputEl.disabled = !editable;
  sendBtn.disabled = !editable || (inputEl.value.trim().length === 0 && images.length === 0);
  sendBtn.classList.toggle('hidden', running);
  stopBtn.classList.toggle('hidden', !running);
  const pickerDisabled = !connected || running;
  modelBtn.disabled = pickerDisabled || availableModels.length === 0;
  thinkingBtn.disabled = pickerDisabled || availableLevels.length === 0;
  pickBtn.disabled = !attached || !connected || running;
  pickBtn.classList.toggle('active', pickerActive);
  pickBtn.title = pickerActive ? '取消选择页面元素' : '选择页面 DOM 元素';
  pickBtn.setAttribute('aria-label', pickBtn.title);
  if (pickerDisabled && (modelMenuOpen || thinkingMenuOpen)) closePickers();

  let placeholder = '告诉 Pi 要读取或修改什么…';
  if (!attached) {
    if (attachState.enabled && attachState.status === 'attaching') placeholder = '正在 attach 当前标签页…';
    else if (attachState.enabled && (attachState.status === 'unsupported' || attachState.status === 'error')) placeholder = '当前标签页未 attach';
    else placeholder = '先 attach 当前标签页';
  } else if (!connected) {
    placeholder = piState === 'connecting' ? 'Pi 连接中…' : 'Pi 未连接，点击右上角重试';
  } else if (running) {
    placeholder = aborting ? '正在停止…' : 'Pi 正在处理…';
  }
  inputEl.placeholder = placeholder;
}

function hostLetter(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return (host[0] || '·').toUpperCase();
  } catch (e) { return '·'; }
}
function makeFavicon(tab, fallbackChar) {
  const box = el('span', 'favicon', '');
  const char = fallbackChar || hostLetter(tab && tab.url);
  if (tab && tab.favIconUrl) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = tab.favIconUrl;
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.remove();
      box.textContent = char;
    });
    box.appendChild(img);
  } else {
    box.textContent = char;
  }
  return box;
}

function requestAttach() {
  wantAttach = true;
  sendBg({ type: 'panel-attach', windowId });
}
function requestDetach() {
  wantAttach = false;
  sendBg({ type: 'panel-detach', windowId });
}

function statusText(state) {
  switch (state.status) {
    case 'attaching': return '正在 attach…';
    case 'attached': return '已 attach · 跟随当前标签页切换';
    case 'unsupported': return state.error || '当前页面不支持 attach';
    case 'error': return state.error || 'attach 失败';
    default: return state.enabled ? '未 attach' : '未 attach 标签页';
  }
}

function renderTabCard() {
  const state = attachState || {};
  if (!state.enabled) {
    const row = el('div', 'tab-empty-row');
    const left = el('div', 'tab-empty');
    const text = el('div', 'tab-text');
    text.appendChild(el('div', 'tab-title', '未 attach 标签页'));
    text.appendChild(el('div', 'tab-url', 'Attach 当前页面后，Pi 才能读写它'));
    left.appendChild(makeFavicon(null, '✦'));
    left.appendChild(text);
    const btn = el('button', 'btn btn-primary', 'Attach 当前标签页');
    btn.type = 'button';
    btn.addEventListener('click', requestAttach);
    row.appendChild(left);
    row.appendChild(btn);
    tabCard.className = 'tab-card';
    tabCard.replaceChildren(row);
    return;
  }

  const tab = state.tab || {};
  const main = el('div', 'tab-main');
  main.appendChild(makeFavicon(tab, state.status === 'attaching' ? '…' : hostLetter(tab.url)));
  const text = el('div', 'tab-text');
  text.appendChild(el('div', 'tab-title', tab.title || (state.status === 'attaching' ? '当前标签页' : '（无标题）')));
  text.appendChild(el('div', 'tab-url', tab.url || ''));
  main.appendChild(text);

  const foot = el('div', 'tab-foot');
  const status = el('div', 'tab-status');
  status.appendChild(el('span', 'status-dot'));
  status.appendChild(el('span', '', statusText(state)));
  foot.appendChild(status);

  const actions = el('div', 'tab-actions');
  if (state.status === 'error') {
    const retry = el('button', 'btn btn-primary', '重试');
    retry.type = 'button';
    retry.addEventListener('click', requestAttach);
    actions.appendChild(retry);
  }
  const detach = el('button', 'btn btn-ghost', '断开');
  detach.type = 'button';
  detach.addEventListener('click', requestDetach);
  actions.appendChild(detach);
  foot.appendChild(actions);

  tabCard.className = 'tab-card status-' + state.status;
  tabCard.replaceChildren(main, foot);
}

function onAttachState(state) {
  if (!state) return;
  const prevTarget = attachState && attachState.targetId;
  attachState = state;
  if (state.enabled) wantAttach = true;
  if (state.targetId !== prevTarget) {
    selectionText = '';
    domContext = null;
    pickerActive = false;
    renderContext();
  }
  renderTabCard();
  updateComposer();
  sendNative({ type: 'context', context: nativeContext() });
}

function onDomPicked(elements) {
  const list = Array.isArray(elements) ? elements : [];
  if (!list.length) {
    domContext = null;
  } else {
    const tab = attachState.tab || {};
    domContext = {
      page: { title: tab.title || '', url: tab.url || '' },
      elements: list
    };
  }
  pickerActive = false;
  renderContext();
  updateComposer();
  sendNative({ type: 'context', context: nativeContext() });
}

function sendBg(msg) {
  if (!bgPort) return false;
  try { bgPort.postMessage(msg); return true; } catch (e) { return false; }
}

function connectBackground() {
  if (!windowId) return;
  if (bgReconnectTimer) { clearTimeout(bgReconnectTimer); bgReconnectTimer = null; }
  let port;
  try { port = chrome.runtime.connect({ name: 'sidepanel' }); }
  catch (e) { bgReconnectTimer = setTimeout(connectBackground, 350); return; }
  bgPort = port;
  port.onMessage.addListener((msg) => {
    if (bgPort !== port) return;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'attach-state') {
      onAttachState(msg.state);
    } else if (msg.type === 'page-selection') {
      selectionText = typeof msg.text === 'string' ? msg.text : '';
      renderContext();
      sendNative({ type: 'context', context: nativeContext() });
    } else if (msg.type === 'dom-picked') {
      onDomPicked(msg.elements);
    } else if (msg.type === 'picker-state') {
      pickerActive = !!msg.active;
      if (msg.error) appendError(msg.error);
      renderContext();
      updateComposer();
    }
  });
  port.onDisconnect.addListener(() => {
    if (bgPort === port) bgPort = null;
    bgReconnectTimer = setTimeout(connectBackground, 250);
  });
  try {
    port.postMessage({ type: 'panel-init', windowId });
    if (wantAttach) port.postMessage({ type: 'panel-attach', windowId });
  } catch (e) {}
}

function onNativeMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'ready':
      lastShownError = '';
      if (msg.model) currentModel = msg.model;
      if (typeof msg.thinkingLevel === 'string') thinkingLevel = msg.thinkingLevel;
      renderModelSelect();
      renderThinkingSelect();
      setPiState('connected');
      sendNative({ type: 'context', context: nativeContext() });
      break;
    case 'state':
      if (msg.model) currentModel = msg.model;
      if (typeof msg.thinkingLevel === 'string') thinkingLevel = msg.thinkingLevel;
      renderModelSelect();
      renderThinkingSelect();
      updateComposer();
      break;
    case 'models':
      availableModels = Array.isArray(msg.models) ? msg.models : [];
      renderModelSelect();
      updateComposer();
      break;
    case 'thinking_levels':
      availableLevels = Array.isArray(msg.levels) && msg.levels.length ? msg.levels : ['off'];
      if (typeof msg.current === 'string') thinkingLevel = msg.current;
      if (availableLevels.indexOf(thinkingLevel) < 0) thinkingLevel = availableLevels[0];
      renderThinkingSelect();
      renderModelSelect();
      updateComposer();
      break;
    case 'host_error':
      setPiState('error', msg.error || 'Pi host 出错');
      if (running) endRunning();
      break;
    case 'assistant_start':
      startAssistant();
      break;
    case 'assistant_delta':
      if (!currentAssistant) startAssistant();
      currentAssistant.text += msg.delta || '';
      renderAssistant();
      break;
    case 'assistant_text':
      if (!currentAssistant) startAssistant();
      currentAssistant.text = msg.text || '';
      renderAssistant();
      break;
    case 'assistant_image':
      if (!msg.data || !msg.mimeType) break;
      if (!currentAssistant) startAssistant();
      if (currentAssistant.images.length < 6) {
        currentAssistant.images.push({ dataUrl: 'data:' + msg.mimeType + ';base64,' + msg.data, mimeType: msg.mimeType });
        renderAssistant();
      }
      break;
    case 'activity':
      handleActivity(msg);
      break;
    case 'done':
      if (msg.id && activePromptId && msg.id !== activePromptId) break;
      endRunning();
      break;
    case 'error':
      if (msg.error) appendError(msg.error);
      if (running) endRunning();
      break;
    default:
      break;
  }
}

function endRunning() {
  running = false;
  aborting = false;
  activePromptId = null;
  currentAssistant = null;
  hideActivity();
  updateComposer();
}

function connectNative() {
  if (nativePort) {
    const old = nativePort;
    nativePort = null;
    try { old.disconnect(); } catch (e) {}
  }
  availableModels = [];
  currentModel = null;
  availableLevels = ['off'];
  thinkingLevel = 'off';
  renderModelSelect();
  renderThinkingSelect();
  setPiState('connecting');
  let port;
  try { port = chrome.runtime.connectNative(NATIVE_HOST); }
  catch (e) { setPiState('error', (e && e.message) || String(e)); return; }
  nativePort = port;
  port.onMessage.addListener((msg) => {
    if (nativePort === port) onNativeMessage(msg);
  });
  port.onDisconnect.addListener(() => {
    if (nativePort !== port) return;
    nativePort = null;
    const err = chrome.runtime.lastError && chrome.runtime.lastError.message;
    if (running) endRunning();
    if (piState !== 'error') {
      setPiState('error', 'Pi 连接已断开' + (err ? '：' + err : ''));
    } else {
      updateComposer();
    }
  });
  try { port.postMessage({ type: 'hello', context: nativeContext() }); } catch (e) {}
}

function sendPrompt() {
  if (running) return;
  if (!isAttached() || piState !== 'connected') return;
  const rawText = inputEl.value.trim();
  if (!rawText && images.length === 0) return;
  if (!nativePort) {
    appendError('Pi 未连接');
    return;
  }
  const id = 'p' + (++promptSeq);
  const imgs = images.map((im) => ({ type: 'image', data: im.data, mimeType: im.mimeType }));
  const shownImgs = images.map((im) => ({ dataUrl: im.dataUrl, name: im.name }));
  const sel = selectionText.trim();
  const dom = domContext || null;
  const text = rawText || (imgs.length ? '请查看附加图片。' : '');
  const context = {
    ...nativeContext(),
    selection: sel,
    dom
  };
  appendUser(rawText, shownImgs, { selection: sel, dom });
  inputEl.value = '';
  inputEl.style.height = 'auto';
  selectionText = '';
  domContext = null;
  images = [];
  renderContext();
  currentAssistant = null;
  running = true;
  aborting = false;
  activePromptId = id;
  showActivity('Pi 正在思考…', false);
  updateComposer();
  if (!sendNative({ type: 'prompt', id, text, context, images: imgs })) {
    appendError('无法发送给 Pi');
    endRunning();
  }
}

function stopPrompt() {
  if (!running || aborting) return;
  aborting = true;
  stopBtn.disabled = true;
  showActivity('正在停止…', false);
  updateComposer();
  if (!sendNative({ type: 'abort' })) {
    aborting = false;
    stopBtn.disabled = false;
    updateComposer();
  }
}

function removeImage(id) {
  images = images.filter((im) => im.id !== id);
  renderContext();
  updateComposer();
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

async function addImageFiles(fileList) {
  if (!isEditable()) return;
  const files = Array.from(fileList || []).filter((f) => f && /^image\//i.test(f.type || ''));
  if (!files.length) return;
  for (const file of files) {
    if (images.length >= MAX_IMAGES) {
      appendError('最多添加 ' + MAX_IMAGES + ' 张图片');
      break;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      appendError('图片过大（上限 4MB）：' + (file.name || 'image'));
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const comma = dataUrl.indexOf(',');
      if (comma < 0) continue;
      const mimeType = (dataUrl.slice(5, comma).split(';')[0] || file.type || 'image/png');
      const data = dataUrl.slice(comma + 1);
      if (!data) continue;
      images.push({
        id: ++imageSeq,
        dataUrl,
        data,
        mimeType,
        name: file.name || 'image',
        size: file.size
      });
    } catch (e) {
      appendError('读取图片失败');
    }
  }
  renderContext();
  updateComposer();
}

function autoGrow() {
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 160) + 'px';
}

connEl.addEventListener('click', () => {
  if (piState === 'error') {
    lastShownError = '';
    connectNative();
  }
});
sendBtn.addEventListener('click', sendPrompt);
stopBtn.addEventListener('click', stopPrompt);
inputEl.addEventListener('input', () => { autoGrow(); updateComposer(); });
inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    if (!sendBtn.disabled) sendPrompt();
  }
});
inputEl.addEventListener('paste', (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  const files = [];
  for (const item of items) {
    if (item.kind === 'file' && item.type && item.type.indexOf('image/') === 0) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    e.preventDefault();
    addImageFiles(files);
  }
});
selectionChipRemove.addEventListener('click', () => {
  selectionText = '';
  renderContext();
  updateComposer();
  sendNative({ type: 'context', context: nativeContext() });
});
domChipRemove.addEventListener('click', () => {
  domContext = null;
  renderContext();
  updateComposer();
  sendNative({ type: 'context', context: nativeContext() });
});
pickBtn.addEventListener('click', () => {
  if (!isAttached() || piState !== 'connected' || running) return;
  pickerActive = !pickerActive;
  updateComposer();
  sendBg({ type: 'panel-pick-toggle', windowId });
});
modelBtn.addEventListener('click', toggleModelMenu);
thinkingBtn.addEventListener('click', toggleThinkingMenu);
modelSearch.addEventListener('input', () => {
  modelQuery = modelSearch.value || '';
  renderModelList();
  const first = modelList.querySelector('.picker-item');
  if (first) first.classList.add('kb-focus');
});
document.addEventListener('pointerdown', (e) => {
  if (e.target && e.target.closest && e.target.closest('.picker')) return;
  closePickers();
}, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!lightbox.classList.contains('hidden')) {
      closeLightbox();
      return;
    }
    if (modelMenuOpen || thinkingMenuOpen) {
      e.preventDefault();
      closePickers();
    }
    return;
  }
  const openMenu = modelMenuOpen ? modelMenu : thinkingMenuOpen ? thinkingMenu : null;
  if (!openMenu) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const items = Array.from(openMenu.querySelectorAll('.picker-item'));
    if (!items.length) return;
    e.preventDefault();
    let idx = items.findIndex((it) => it.classList.contains('kb-focus'));
    idx = (idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items.forEach((it, i) => it.classList.toggle('kb-focus', i === idx));
    items[idx].scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && e.target === modelSearch) {
    const target = modelList.querySelector('.picker-item.kb-focus') || modelList.querySelector('.picker-item');
    if (target) {
      e.preventDefault();
      target.click();
    }
  }
});
lightbox.addEventListener('click', closeLightbox);
composerBox.addEventListener('dragover', (e) => {
  if (!isEditable()) return;
  if (e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0) {
    e.preventDefault();
    composerBox.classList.add('drag-over');
  }
});
composerBox.addEventListener('dragleave', () => {
  composerBox.classList.remove('drag-over');
});
composerBox.addEventListener('drop', (e) => {
  composerBox.classList.remove('drag-over');
  if (!isEditable()) return;
  const files = e.dataTransfer && e.dataTransfer.files;
  if (files && files.length) {
    e.preventDefault();
    addImageFiles(files);
  }
});
window.addEventListener('pagehide', () => {
  try { if (bgPort) bgPort.disconnect(); } catch (e) {}
  try { if (nativePort) nativePort.disconnect(); } catch (e) {}
});

async function init() {
  try {
    const win = await chrome.windows.getCurrent();
    windowId = win.id;
  } catch (e) {
    windowId = null;
  }
  renderTabCard();
  renderConn();
  renderContext();
  renderModelSelect();
  renderThinkingSelect();
  updateComposer();
  connectBackground();
  connectNative();
}
init();
