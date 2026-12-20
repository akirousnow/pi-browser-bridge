#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_NAME = 'com.pi.browser_bridge';
const DEFAULT_EXTENSION_ID = 'pfhpmcojjmnoflaifclhdehpbcpjfdlh';
const SERVICE_LABEL = 'com.pi.browser-bridge';

const BROWSERS = {
  helium: { name: 'Helium', darwin: 'Library/Application Support/net.imput.helium', linux: '.config/net.imput.helium' },
  chrome: { name: 'Google Chrome', darwin: 'Library/Application Support/Google/Chrome', linux: '.config/google-chrome' },
  chromium: { name: 'Chromium', darwin: 'Library/Application Support/Chromium', linux: '.config/chromium' },
  edge: { name: 'Microsoft Edge', darwin: 'Library/Application Support/Microsoft Edge', linux: '.config/microsoft-edge' },
  brave: { name: 'Brave', darwin: 'Library/Application Support/BraveSoftware/Brave-Browser', linux: '.config/BraveSoftware/Brave-Browser' },
  vivaldi: { name: 'Vivaldi', darwin: 'Library/Application Support/Vivaldi', linux: '.config/vivaldi' },
  opera: { name: 'Opera', darwin: 'Library/Application Support/com.operasoftware.Opera', linux: '.config/opera' },
  arc: { name: 'Arc', darwin: 'Library/Application Support/Arc/User Data', linux: null },
};

function usage() {
  const names = Object.keys(BROWSERS).join(', ');
  console.log(`Pi Browser Bridge installer

Usage:
  ./scripts/install.sh [options]

Options:
  -b, --browser <name>      Browser profile to install the native host for.
                            Repeatable or comma-separated: ${names}, all
                            Default: auto-detect installed browsers
      --native-dir <dir>    Install to a custom NativeMessagingHosts directory
      --port <port>         Local CDP bridge port (default: 9222)
      --pi-bin <path>       Path to the pi CLI (default: search PATH / ~/.pi/agent/bin/pi)
      --node-bin <path>     Node executable for the native host (default: current node)
      --extension-id <id>   Chrome extension ID (default: ${DEFAULT_EXTENSION_ID})
      --service             Install and start the bridge as a launchd (macOS) or systemd user (Linux) service
  -h, --help                Show this help

Examples:
  ./scripts/install.sh --browser helium --service
  ./scripts/install.sh --browser chrome --pi-bin "$(command -v pi)" --port 9222 --service
  ./scripts/install.sh --browser all --service`);
}

function fail(message) {
  console.error('Error: ' + message);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {
    browsers: [],
    nativeDir: '',
    port: 9222,
    piBin: process.env.PI_BIN || '',
    nodeBin: process.env.NODE_BIN || which('node') || process.execPath,
    extensionId: process.env.PI_BRIDGE_EXTENSION_ID || DEFAULT_EXTENSION_ID,
    service: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail('missing value for ' + arg);
      return argv[++i];
    };
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '-b' || arg === '--browser') opts.browsers.push(...next().split(',').map((s) => s.trim()).filter(Boolean));
    else if (arg === '--native-dir') opts.nativeDir = next();
    else if (arg === '--port') opts.port = Number(next());
    else if (arg === '--pi-bin') opts.piBin = next();
    else if (arg === '--node-bin') opts.nodeBin = next();
    else if (arg === '--extension-id') opts.extensionId = next();
    else if (arg === '--service') opts.service = true;
    else fail('unknown option: ' + arg);
  }
  if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535) fail('port must be an integer between 1024 and 65535');
  if (!/^[a-p]{32}$/.test(opts.extensionId)) fail('extension id must be 32 characters in a-p');
  if (opts.nodeBin.includes('/') && !isExecutable(opts.nodeBin)) fail('node executable not found: ' + opts.nodeBin);
  return opts;
}

function isExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (e) {
    return false;
  }
}

function which(cmd) {
  if (!cmd) return null;
  if (cmd.includes('/')) return isExecutable(cmd) ? path.resolve(cmd) : null;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, cmd);
    if (isExecutable(p)) return p;
  }
  return null;
}

function resolvePi(opts) {
  if (opts.piBin) {
    const found = which(opts.piBin);
    if (!found) fail('pi executable not found: ' + opts.piBin + ' (pass --pi-bin /path/to/pi)');
    return found;
  }
  const home = os.homedir();
  const candidates = [
    which('pi'),
    path.join(home, '.pi', 'agent', 'bin', 'pi'),
    '/opt/homebrew/bin/pi',
    '/usr/local/bin/pi',
  ].filter(Boolean);
  for (const p of candidates) if (isExecutable(p)) return path.resolve(p);
  fail('pi executable not found. Install Pi or pass --pi-bin /path/to/pi');
}

function resolveAgentBrowser() {
  const home = os.homedir();
  for (const p of [which('agent-browser'), path.join(home, '.local', 'bin', 'agent-browser'), '/opt/homebrew/bin/agent-browser', '/usr/local/bin/agent-browser']) {
    if (p && isExecutable(p)) return path.resolve(p);
  }
  return null;
}

function profileBase(id) {
  const b = BROWSERS[id];
  if (!b) return null;
  if (process.platform === 'darwin') return path.join(os.homedir(), b.darwin);
  if (process.platform === 'linux') return b.linux ? path.join(os.homedir(), b.linux) : null;
  return null;
}

function detectBrowsers() {
  const found = [];
  for (const id of Object.keys(BROWSERS)) {
    const base = profileBase(id);
    if (base && fs.existsSync(base)) found.push(id);
  }
  return found;
}

function resolveTargets(opts) {
  if (opts.nativeDir) {
    return [{ id: 'custom', name: 'Custom', dir: path.resolve(opts.nativeDir) }];
  }
  let ids = opts.browsers;
  if (ids.includes('all')) ids = Object.keys(BROWSERS).filter((id) => profileBase(id));
  if (!ids.length) ids = detectBrowsers();
  if (!ids.length) fail('no supported browser profile detected. Pass --browser ' + Object.keys(BROWSERS).join('|') + ' or --native-dir <dir>');
  const targets = [];
  for (const id of ids) {
    if (!BROWSERS[id]) fail('unknown browser: ' + id + ' (supported: ' + Object.keys(BROWSERS).join(', ') + ')');
    const base = profileBase(id);
    if (!base) fail('browser ' + id + ' is not supported on ' + process.platform + ' by this installer');
    targets.push({ id, name: BROWSERS[id].name, dir: path.join(base, 'NativeMessagingHosts') });
  }
  return targets;
}

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function writeHostEnv(opts, piBin, agentBrowser) {
  const hostSh = path.join(REPO, 'native-host', 'host.sh');
  const extra = [];
  if (agentBrowser) extra.push(path.dirname(agentBrowser));
  const lines = [
    '# Generated by scripts/install.mjs',
    'NODE_BIN=' + shQuote(opts.nodeBin),
    'PI_BIN=' + shQuote(piBin),
    'PI_BRIDGE_CWD=' + shQuote(REPO),
    'PI_BRIDGE_PORT=' + shQuote(String(opts.port)),
  ];
  if (extra.length) lines.push('PI_BRIDGE_EXTRA_PATH=' + shQuote(Array.from(new Set(extra)).join(':')));
  fs.writeFileSync(path.join(REPO, 'native-host', 'host.env'), lines.join('\n') + '\n');
  try { fs.chmodSync(hostSh, 0o755); } catch (e) {}
  return hostSh;
}

function writeExtensionConfig(opts) {
  const ports = opts.port === 9222 ? [9222, 9225] : [opts.port];
  const file = path.join(REPO, 'extension', 'config.local.js');
  fs.writeFileSync(file, '// Generated by scripts/install.mjs\nself.PI_BRIDGE_PORTS = ' + JSON.stringify(ports) + ';\n');
  return file;
}

function installNativeHost(target, opts, hostSh) {
  fs.mkdirSync(target.dir, { recursive: true });
  const template = fs.readFileSync(path.join(REPO, 'native-host', 'manifest.template.json'), 'utf8');
  const manifest = template
    .split('__HOST_SH__').join(hostSh.replace(/\\/g, '\\\\').replace(/"/g, '\\"'))
    .split('__EXTENSION_ID__').join(opts.extensionId);
  const file = path.join(target.dir, HOST_NAME + '.json');
  fs.writeFileSync(file, manifest);
  return file;
}

function run(cmd, args, opts) {
  const res = spawnSync(cmd, args, Object.assign({ stdio: 'pipe', encoding: 'utf8' }, opts || {}));
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error((res.stderr || res.stdout || '').trim() || (cmd + ' exited ' + res.status));
  return res.stdout || '';
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function installService(opts) {
  if (process.platform === 'darwin') {
    const dir = path.join(os.homedir(), 'Library', 'LaunchAgents');
    fs.mkdirSync(dir, { recursive: true });
    const plist = path.join(dir, SERVICE_LABEL + '.plist');
    const bridge = path.join(REPO, 'bridge.js');
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key><string>' + xmlEscape(SERVICE_LABEL) + '</string>',
      '  <key>ProgramArguments</key>',
      '  <array>',
      '    <string>' + xmlEscape(opts.nodeBin) + '</string>',
      '    <string>' + xmlEscape(bridge) + '</string>',
      '    <string>' + xmlEscape(String(opts.port)) + '</string>',
      '  </array>',
      '  <key>WorkingDirectory</key><string>' + xmlEscape(REPO) + '</string>',
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      '    <key>PI_BRIDGE_PORT</key><string>' + xmlEscape(String(opts.port)) + '</string>',
      '    <key>PI_BRIDGE_LOG</key><string>/tmp/pi-browser-bridge.log</string>',
      '  </dict>',
      '  <key>RunAtLoad</key><true/>',
      '  <key>KeepAlive</key><true/>',
      '  <key>StandardOutPath</key><string>/tmp/pi-browser-bridge.out</string>',
      '  <key>StandardErrorPath</key><string>/tmp/pi-browser-bridge.err</string>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
    fs.writeFileSync(plist, xml);
    const uid = process.getuid ? process.getuid() : 0;
    let bootedOut = false;
    try { run('launchctl', ['bootout', 'gui/' + uid + '/' + SERVICE_LABEL]); bootedOut = true; } catch (e) {}
    if (bootedOut) sleepSync(500);
    let started = false;
    let lastError = null;
    for (let attempt = 0; attempt < 2 && !started; attempt++) {
      try {
        run('launchctl', ['bootstrap', 'gui/' + uid, plist]);
        started = true;
      } catch (e) {
        lastError = e;
        sleepSync(500);
      }
    }
    if (!started) {
      try { run('launchctl', ['load', '-w', plist]); started = true; } catch (e2) {
        console.warn('Warning: could not start launchd service: ' + (lastError ? lastError.message : e2.message));
      }
    }
    return plist;
  }
  if (process.platform === 'linux') {
    const dir = path.join(os.homedir(), '.config', 'systemd', 'user');
    fs.mkdirSync(dir, { recursive: true });
    const unit = path.join(dir, SERVICE_LABEL + '.service');
    const bridge = path.join(REPO, 'bridge.js');
    const content = [
      '[Unit]',
      'Description=Pi Browser Bridge',
      'After=network.target',
      '',
      '[Service]',
      'Type=simple',
      'WorkingDirectory=' + REPO,
      'Environment=PI_BRIDGE_PORT=' + opts.port,
      'Environment=PI_BRIDGE_LOG=/tmp/pi-browser-bridge.log',
      'ExecStart=' + opts.nodeBin + ' ' + bridge + ' ' + opts.port,
      'Restart=always',
      'RestartSec=2',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');
    fs.writeFileSync(unit, content);
    try {
      run('systemctl', ['--user', 'daemon-reload']);
      run('systemctl', ['--user', 'enable', '--now', SERVICE_LABEL + '.service']);
    } catch (e) {
      console.warn('Warning: could not start systemd user service: ' + e.message);
    }
    return unit;
  }
  console.warn('Warning: --service is supported on macOS (launchd) and Linux (systemd --user) only');
  return null;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { usage(); return; }
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    fail('this installer supports macOS and Linux. On Windows, register the native host manifest manually.');
  }
  const targets = resolveTargets(opts);
  const piBin = resolvePi(opts);
  const agentBrowser = resolveAgentBrowser();
  if (!agentBrowser) console.warn('Warning: agent-browser not found in PATH; Pi will not be able to control the page until it is installed.');
  const hostSh = writeHostEnv(opts, piBin, agentBrowser);
  const configFile = writeExtensionConfig(opts);
  const installed = [];
  for (const target of targets) {
    installed.push({ target, manifest: installNativeHost(target, opts, hostSh) });
  }
  let serviceFile = null;
  if (opts.service) serviceFile = installService(opts);
  console.log('Pi Browser Bridge installed');
  console.log('');
  console.log('  Native host: ' + HOST_NAME);
  for (const item of installed) console.log('  ' + item.target.name + ': ' + item.manifest);
  console.log('  Host env: ' + path.join(REPO, 'native-host', 'host.env'));
  console.log('  Extension config: ' + configFile);
  console.log('  Pi: ' + piBin);
  if (agentBrowser) console.log('  agent-browser: ' + agentBrowser);
  if (serviceFile) console.log('  Bridge service: ' + serviceFile);
  console.log('');
  console.log('Next steps:');
  console.log('  1. Open chrome://extensions in your browser, enable Developer mode, and load unpacked:');
  console.log('     ' + path.join(REPO, 'extension'));
  console.log('     If the extension is already loaded, click Reload.');
  if (!opts.service) console.log('  2. Start the bridge: ' + opts.nodeBin + ' ' + path.join(REPO, 'bridge.js') + ' ' + opts.port);
  else console.log('  2. The bridge service is running on 127.0.0.1:' + opts.port + '.');
  console.log('  3. Open an http/https/file page and click the Pi Browser Bridge toolbar icon.');
}

try {
  main();
} catch (e) {
  fail((e && e.message) || String(e));
}
