# Verification

> Historical verification from the pre-generic build (v1.1.2). The project was generalized in v1.3.0: extension name is now **Pi Browser Bridge**, native host name is `com.pi.browser_bridge`, and log paths are `/tmp/pi-browser-bridge*.log`.

Run date: 2026-12-20 (local macOS, Helium 0.23.4.1 / Chromium 159.0.8154.112)
Extension: Pi Browser Bridge (previously Helium CDP Bridge 1.1.2; ID `pfhpmcojjmnoflaifclhdehpbcpjfdlh`)
Bridge: `ws://127.0.0.1:9222`, native host `com.pi.browser_bridge`
Test page: `http://127.0.0.1:8765/` served from `test-page/`

## End-to-end read/write through the side panel (final build)

Active tab: `Pi Panel Test Page` (tab id `719468141`, target `TAB719468141`).
Host process: `31560`, Pi session `pi_bridge_31560`.

1. Panel auto-attached on open and host log recorded:

```
2026-12-20T03:26:54.348Z [31560] [panel] recv context
2026-12-20T03:26:54.348Z [31560] context {"targetId":"TAB719468141","tabId":719468141,"title":"Pi Panel Test Page","url":"http://127.0.0.1:8765/","status":"attached"}
```

2. Prompt sent from the panel:

```
2026-12-20T03:27:17.922Z [31560] [panel] recv prompt p1
2026-12-20T03:27:17.922Z [31560] prompt prompt_1 p1 target TAB719468141
```

Text: `读取当前 #counter 和 #greet-result，然后点击 #increment 一次，把 #name 改成 Final 并点击 #greet，最后简短汇报。`

3. Pi replied in the panel (rendered message):

- `#counter`: 2 → 3
- `#greet-result`: Hello, Pi! → Hello, Final!
- `#name`: Pi → Final

4. Independent DOM assertion via `agent-browser --session verify --cdp 9222 eval` against the same tab:

```json
{
  "counter": "3",
  "greet": "Hello, Final!",
  "name": "Final",
  "events": [
    {"type": "loaded", "detail": "Pi Panel Test Page"},
    {"type": "increment", "detail": "1"},
    {"type": "increment", "detail": "2"},
    {"type": "input", "detail": ""},
    {"type": "input", "detail": "Pi"},
    {"type": "greet", "detail": "Hello, Pi!"},
    {"type": "increment", "detail": "3"},
    {"type": "input", "detail": ""},
    {"type": "input", "detail": "Final"},
    {"type": "greet", "detail": "Hello, Final!"}
  ]
}
```

Screenshot after the run: `screenshots/panel-e2e.png` (test page state + side panel with attached tab, conversation, composer).

## Other checks on the same build / session

- **Auto-follow tab switch**: switched to `jp-bot - Pi Web` tab and back; host log recorded contexts with connecting status for each target and panel card/title updated to the new tab each time, then back to `TAB719468141`.
- **Detach button**: click **断开** produced `{"targetId":null,"tabId":null,"title":"","url":"","status":"detached"}` in host log; panel showed **未 attach 标签页** with **Attach 当前标签页**.
- **Attach button**: click **Attach 当前标签页** produced `status: attaching` then `{"targetId":"TAB719468141",...,"status":"attached"}`.
- **Unsupported page**: active `chrome://extensions/` tab gave `status: "unsupported"`; panel card showed `当前是浏览器内部页面（chrome://），无法 attach` and composer was disabled.
- **Tab close**: opened duplicate `http://127.0.0.1:8765/?copy=1` in new tab (auto-follow attached `TAB719468150`), closed it with Cmd+W; panel automatically moved to the new active tab (extensions page, marked unsupported). Later selected the test page tab again and it auto-reattached `TAB719468141`.
- **Native host disconnect/reconnect**: sent SIGTERM to host process `30981`; host log recorded `shutdown SIGTERM` and `pi exit 143 null`. Panel showed **未连接 · 重试**, error `pi 进程已退出 (143)`, composer disabled. Clicking the status pill spawned host `31560`, Pi became ready in ~0.29s, panel returned to **已连接** with the tab still attached.
- **Abort**: sent prompt asking Pi to run `sleep 30`; panel showed `Pi 正在运行命令 · sleep 30`, composer disabled, **停止** visible. Clicked **停止**: host log recorded `recv abort` / `abort response true`; panel returned to idle and a follow-up prompt `只回复 OK` returned `OK`.
- **DevTools**: opening DevTools with Cmd+Opt+I while the panel was attached did not break the extension attach on Helium 0.23.4.1; closing DevTools left the panel attached. Screenshot `screenshots/panel-with-devtools.png` shows the docked DevTools and the side panel. (External-detach error handling remains in background.js for builds that detach on DevTools.)
- **Extension reload**: reloaded 1.1.2 through `chrome://extensions`; bridge log recorded `extension disconnected` / `extension connected 159.0.8154.112`. Reopening the panel auto-attached the active test tab again.

## Logs referenced

- `/tmp/pi-browser-bridge-host.log` — raw host/panel JSON-ish log with timestamps and pids.
- `/tmp/pi-browser-bridge.log` — extension connect/disconnect and CDP errors.
- Manual UI actions were driven with `cua-driver` (accessibility snapshots + screenshots) and DOM assertions with `agent-browser`.

## v1.3.0 generic refactor verification

Run date: 2026-12-20 (local macOS, Helium 0.23.4.1)

- Installed native host via `./scripts/install.sh --browser helium --pi-bin "$(command -v pi)" --service`.
- `launchctl` service `com.pi.browser-bridge` running `bridge.js 9222`; extension connected to `ws://127.0.0.1:9222/extension`.
- Reloaded extension in `chrome://extensions`: card shows **Pi Browser Bridge 1.3.0**, same extension ID `pfhpmcojjmnoflaifclhdehpbcpjfdlh`.
- Opened the test page and side panel: panel auto-attached `TAB719468141` and started native host `com.pi.browser_bridge` / Pi session `pi_bridge_60401`.
- Prompt `把 #counter 的数字加 1，然后用一句话告诉我结果。` changed `#counter` from `3` to `4`; panel reply confirmed the change.
- Independent assertion: `agent-browser --session verify --cdp 9222 eval` returned `{"counter":"4","greet":"Hello, Final!","title":"Pi Panel Test Page"}`.
- Model picker shows only `图像` and `上下文` tags (v1.3.0 UI state).
