# Pi Browser Bridge

在 Chrome 系列浏览器侧边栏里使用 **Pi**，让 Pi 读取/操作当前标签页；同时为 [`agent-browser`](https://github.com/vercel-labs/agent-browser) 提供本地 CDP 桥接。

不需要给浏览器加调试启动参数，不需要 Playwright，不需要每轮确认。

## 功能

- **侧边栏 Pi**：自动 attach 当前标签页，切换标签页自动跟随
- **Pi 读写页面**：通过 `agent-browser --session <session> --cdp <port> tab <target_id>` 操作当前标签页
- **选择 DOM**：点击输入框左侧 icon，在页面上点选元素；支持 Shift 多选、Shadow DOM、同源 iframe
- **页面选中文字**：选中网页文字后自动作为上下文附加
- **图片**：直接粘贴/拖入图片；Pi 工具返回的截图会自动显示在回复中
- **Markdown 回复**：标题、列表、表格、代码块、链接等
- **模型 / 思考强度**：侧边栏内切换模型和思考强度
- **本地 CDP bridge**：`agent-browser --cdp 9222 ...` 可直接驱动真实浏览器标签页

## 环境要求

- macOS 或 Linux（Windows 需手动注册 native host，未包含在安装脚本中）
- Node.js 18+
- [Pi](https://github.com/earendil-works/pi-coding-agent) CLI（支持 `pi --mode rpc`）
- `agent-browser` CLI 在 PATH 中
- 支持 Manifest V3 `sidePanel` 的 Chromium 浏览器：
  Chrome / Chromium / Helium / Edge / Brave / Vivaldi / Opera / Arc

## 快速开始

### 1. 安装 native host 与 bridge 服务

```bash
git clone https://github.com/akirousnow/pi-browser-bridge.git
cd pi-browser-bridge

# 自动检测已安装的浏览器；也可以显式指定 --browser helium / chrome / ...
./scripts/install.sh --browser helium --service
```

安装脚本会：

1. 生成 `native-host/host.env`（Node、Pi、`agent-browser` 路径和端口）
2. 生成 `extension/config.local.js`（bridge 端口）
3. 把 native messaging host `com.pi.browser_bridge` 写入对应浏览器的 `NativeMessagingHosts` 目录
4. 使用 `--service` 时安装并启动 bridge 服务：
   - macOS：`~/Library/LaunchAgents/com.pi.browser-bridge.plist`
   - Linux：`~/.config/systemd/user/com.pi.browser-bridge.service`

常用参数：

```bash
./scripts/install.sh --browser helium,chrome --service
./scripts/install.sh --browser chrome --pi-bin "$(command -v pi)" --port 9222
./scripts/install.sh --browser all --service
./scripts/install.sh --help
```

> 如果不想安装后台服务，去掉 `--service`，手动运行 `node bridge.js 9222` 即可。

### 2. 加载扩展

在浏览器打开 `chrome://extensions`：

1. 打开右上角 **开发者模式**
2. 点击 **加载已解压的扩展程序**
3. 选择本仓库的 `extension/` 目录
4. 把 **Pi Browser Bridge** 固定到工具栏

如果已经加载过旧版本：点击扩展卡片上的 **重新加载**，然后关闭并重新打开侧边栏。

### 3. 使用

1. 打开任意 `http://`、`https://` 或 `file://` 页面
2. 点击工具栏的 **Pi Browser Bridge** 图标，打开右侧边栏
3. 侧边栏会自动 attach 当前标签页并启动 Pi
4. 输入请求后按 Enter（Shift+Enter 换行）

侧边栏操作：

| 操作 | 说明 |
| --- | --- |
| 输入框左侧 icon | 选择页面 DOM 元素（Shift 多选，Enter 完成，Esc 取消） |
| 选中网页文字 | 自动附加到输入框上方，可点 × 移除 |
| 粘贴 / 拖入图片 | 最多 4 张，单张 ≤ 4MB |
| 模型 / 思考强度 | 点击输入框上方按钮切换 |
| 发送 / 停止 | 运行中可点击停止中止当前任务 |
| 右上角状态 | 未连接时点击重连；断开可解除当前标签页 attach |

### 4. 可选：本地测试页

```bash
npm run test-page
# 或
python3 -m http.server 8765 --bind 127.0.0.1 --directory test-page
```

打开 `http://127.0.0.1:8765/` 即可测试读写、DOM 选择、选中文字、图片粘贴等。

## 直接使用 agent-browser

Bridge 运行后，`agent-browser` 可以直接连接本地 CDP 端口：

```bash
agent-browser --cdp 9222 tab list
agent-browser --cdp 9222 eval "document.title"
```

Bridge 只监听 `127.0.0.1`。内部页面（`chrome://`、`helium://`、`edge://`、扩展页、DevTools 等）不会出现在 CDP targets 中。

## 工作原理

```
浏览器侧边栏 (Pi)
   │  native messaging (4-byte length + JSON)
   ▼
native-host/host.js ── spawn ──▶ pi --mode rpc
                                      │
                                      │ bash: agent-browser --cdp 9222
                                      ▼
                                bridge.js (127.0.0.1:9222)
                                      │ WebSocket /extension
                                      ▼
浏览器扩展 (chrome.debugger / chrome.tabs)
                                      │
                                      ▼
                                当前标签页
```

- 扩展用 `chrome.debugger` attach 标签页，bridge 通过 WebSocket 复用同一个 attach
- 扩展 ID 由 `extension/manifest.json` 里的 `key` 固定，安装脚本会把该 ID 写入 native host 的 `allowed_origins`
- 侧边栏打开时启动 native host 和 `pi --mode rpc`；关闭侧边栏时结束 Pi 进程

## 仓库结构

```text
bridge.js                    本地 CDP bridge（agent-browser ↔ 扩展）
extension/                   MV3 扩展（侧边栏、DOM 选择器、内容脚本）
native-host/
  host.js                    native messaging host：面板 ↔ Pi RPC
  host.sh                    启动脚本（读取 host.env）
  manifest.template.json     native host 清单模板
scripts/
  install.mjs / install.sh   跨浏览器安装脚本
test-page/                   本地测试页面
docs/                        验证记录与截图
```

## 配置

安装脚本生成的文件（已在 `.gitignore` 中忽略）：

- `native-host/host.env`
  - `NODE_BIN`、`PI_BIN`、`PI_BRIDGE_CWD`、`PI_BRIDGE_PORT`、`PI_BRIDGE_EXTRA_PATH`
- `extension/config.local.js`
  - `self.PI_BRIDGE_PORTS = [9222, 9225]`

可用环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PI_BRIDGE_PORT` | `9222` | bridge 监听端口 |
| `PI_BRIDGE_LOG` | `/tmp/pi-browser-bridge.log` | bridge 日志 |
| `PI_BRIDGE_HOST_LOG` | `/tmp/pi-browser-bridge-host.log` | native host / Pi 日志 |
| `PI_BIN` | `pi` | Pi 可执行文件 |
| `PI_BRIDGE_CWD` | 仓库根目录 | Pi 工作目录 |
| `PI_BRIDGE_EXTRA_PATH` | 空 | 追加给 Pi 的 PATH |

### 多浏览器 / 自定义端口

同一时间建议只运行一个浏览器实例。若需同时使用多个浏览器，请复制扩展目录（或在各自浏览器中加载不同的扩展副本），分别用不同的 `--port` 运行独立 bridge，并让各自安装脚本写入对应的 `extension/config.local.js`。

## 日志与排查

```bash
tail -f /tmp/pi-browser-bridge.log
tail -f /tmp/pi-browser-bridge-host.log
```

常见问题：

- **侧边栏显示「未连接 · 重试」**：确认 bridge 在运行（`lsof -iTCP:9222 -sTCP:LISTEN`），并确认 native host 已安装到当前浏览器的 `NativeMessagingHosts` 目录
- **「该标签页已被其他调试器占用」**：关闭该标签页的 DevTools 或其他 debugger 连接后重试
- **「当前是浏览器内部页面，无法 attach」**：只支持 `http/https/file` 页面
- **找不到 Pi / agent-browser**：重新运行安装脚本并传 `--pi-bin /path/to/pi`，或把 `agent-browser` 所在目录写入 `native-host/host.env` 的 `PI_BRIDGE_EXTRA_PATH`
- **修改扩展代码后不生效**：在 `chrome://extensions` 点击重新加载，并关闭/重新打开侧边栏

## 安全说明

- bridge 与 native messaging 均为本机回环/本地进程通信
- native host 仅允许固定扩展 ID 连接
- 侧边栏会让本机 Pi 以你的用户权限运行（包括 bash 工具）；系统提示只是行为约束，不是沙箱
- 页面写操作默认直接执行，无二次确认

## License

MIT
