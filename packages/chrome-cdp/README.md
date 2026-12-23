# dsh-chrome-cdp

Operate the user's **real Chrome** over the Chrome DevTools Protocol: one
exclusive per-Session mount, a per-action approval gate, and a Plugins-page
config card. Tools appear in Sessions as `mcp__chrome-cdp__<tool>`.

Two MCP engines are selectable via `server`:

| server | npm package (pinned) | modes | notes |
|---|---|---|---|
| playwright *(default)* | `@playwright/mcp` 0.0.86 | launch / url / ws / extension / extension-wsl | extension attaches to the **running daily browser** (Chrome/Edge) via the "Playwright Extension" - no debug port, works on any Chrome version; extension-wsl is the same thing for a host **inside WSL**, attaching to the **Windows host's** Chrome |
| chrome-devtools | `chrome-devtools-mcp` 1.9.0 | auto / url / ws | auto attaches to the same-OS **default profile** (Chrome >=144, enable once via chrome://inspect#remote-debugging; every connection asks in-browser) |

No `browserUse` service or other dsh subsystem is required - the per-Session
mount is self-contained, so the plugin works identically on CLI, web, and
desktop distributions.

## Config

| Field | Default | Notes |
|---|---|---|
| `server` | playwright | MCP engine; see table above. |
| `mode` | extension | Per engine, see table. url/ws need `endpoint`; launch uses Playwright's own browser (`headless`, `browser` apply); extension attaches to a browser on this machine via the Playwright Extension; extension-wsl attaches to the Windows host's browser when the host runs inside WSL (see below). |
| `endpoint` | - | http(s) or ws(s) debug address; must not be set for auto/launch/extension/extension-wsl. |
| `channel` | stable | chrome-devtools + auto only: canary/dev/beta/stable. |
| `headless` | false | playwright + launch only. |
| `browser` | chrome | playwright + launch only: chrome/chromium/firefox/webkit/msedge. |
| extension token | - | Not a config field. The Plugins card stores `PLAYWRIGHT_MCP_EXTENSION_TOKEN` (copied from the Playwright Extension status page) in the dsh credential store. Each Session mount resolves it into the MCP child's env — the host scrub drops that name from the ambient environment, so exporting it in the shell does not reach the child. Blank keeps the stored value. Takes effect on the next Session, no plugin reload. Without it the extension asks for approval in the browser. |
| `approvalPolicy` | sensitive | sensitive (read-only and auto-approved tools pass, everything else asks per call) / all (everything asks) / none (nothing asks). |
| `readOnlyTools` | *(engine list)* | Never mutates browser state; passes under `sensitive`. Empty = the engine's defaults; a non-empty list replaces them wholesale. |
| `autoApproveTools` | *(engine list)* | Routine page interaction that passes under `sensitive` (see below). Same contract: empty = the engine's defaults; a non-empty list replaces them wholesale. |
| `tabGroupTitle` | DSH | extension-wsl only: name of the tab group the Windows Chrome files the Session's tabs under. Empty uses the default. Live: applies to the next Session. |
| `keepTabs` | false | extension-wsl only: keep the Session's tabs after it ends instead of closing them. Live: applies to the next Session. |
| `toolCallTimeoutMs` | - | Per-call timeout. |

Playwright read-only defaults: browser_snapshot, browser_console_messages,
browser_network_requests, browser_find, browser_take_screenshot,
browser_wait_for. chrome-devtools read-only defaults: the 27-name list in
lib/servers.js (matched against chrome-devtools-mcp 1.9.0).

Playwright auto-approve defaults: browser_click, browser_hover, browser_type,
browser_press_key, browser_fill_form, browser_select_option, browser_drag,
browser_tabs. chrome-devtools auto-approve defaults: click, click_at, hover,
type_text, press_key, fill, fill_form, drag, new_page, select_page,
close_page. Both default lists are checked against the installed engines'
real tool names by test/servers.test.js: a name that is not a tool fails
the suite (a stale `browser_console` once turned console reads back into
approval prompts). Upgrading an engine requires refreshing the lists.

## Approval granularity (ADR 0018)

Under `sensitive`, **navigation is the consent point**: `browser_navigate`
and `browser_navigate_back` (chrome-devtools: `navigate_page`) ask once per
call, and the approval dialog names the action. Once the user has approved
driving this browser, routine page interaction - clicking, hovering, typing,
key presses, filling forms, selecting options, dragging, and managing the
Session's own tabs - no longer interrupts automation. Three kinds of action
still ask every time because they are not "basic operations":

- arbitrary code: `browser_evaluate`, `browser_run_code_unsafe`
  (`evaluate_script`),
- local files leaving the machine: `browser_file_upload`, `browser_drop`
  (`upload_file`),
- decisions on the user's behalf: `browser_handle_dialog` (`handle_dialog`).

Both lists are live: edit them on the Plugins card and the next tool call
uses the new values. To disable auto-approval entirely, put a name that never
asks anyway (for example `browser_wait_for`) in `autoApproveTools`: a
non-empty list replaces the default rather than adding to it.

server/mode/endpoint/channel/headless/browser/toolCallTimeoutMs bind at
activation (plugin reload - a Plugins-page toggle - to apply);
approvalPolicy/readOnlyTools/autoApproveTools apply live. `/cdc` reports the mounted status
as JSON. The status section on the card shows the **mounted** state and a
"pending reload" badge when staged structural values differ.

## Running inside WSL (mode `extension-wsl`)

`@playwright/mcp --extension` is a same-machine protocol: its relay binds
`127.0.0.1` and then **launches a local browser** with the extension's connect
page. A WSL distro has no such browser, so plain `extension` mode fails there
with `Playwright Extension not found`. `extension-wsl` keeps the upstream relay
and protocol and swaps only that launch: the bundled `lib/wsl-bridge.sh` opens
the connect page in the **Windows host's Chrome** through WSL interop, and the
extension dials the relay back over Windows' own `127.0.0.1` (WSL localhost
forwarding). No Chrome with a debug port is needed on Windows.

Requirements: the Playwright Extension installed in the Windows Chrome
profile, the extension token saved on the Plugins card (without it the connect
page waits for a click in the browser), default WSL networking, and Windows
interop enabled. The shim first waits until the relay port answers **from the
Windows side** (WSL publishes a fresh loopback port there about a second
late, and the extension dials once), then starts `chrome.exe`.

`env` reaches the shim: `CHROME_CDP_WIN_CHROME` (`/mnt/c` path of a
non-standard `chrome.exe`), `CHROME_CDP_WIN_POWERSHELL`,
`CHROME_CDP_WIN_READY_TIMEOUT_S` (readiness budget, default 20),
`CHROME_CDP_WIN_BRIDGE_LOG` (diagnostics file; default
`<tempdir>/chrome-cdp-wsl-bridge.log`), `CHROME_CDP_WIN_TAB_GROUP_TITLE`
(tab-group title, default `DSH`) and `CHROME_CDP_WIN_KEEP_TABS` (see below).
`env.PLAYWRIGHT_MCP_EXECUTABLE_PATH`
must not be set in this mode: the plugin supplies that hook itself, and a
load that tries to fails with a precise error. Each new Session opens one
connect page in the host Chrome, which becomes that Session's first tab.

**Tabs and tab groups.** The extension files a Session's tabs under one named,
coloured tab group. By default the pinned `@playwright/mcp` asks for none of
the cleanup, so every Session left its blank tab behind in a grey group, and
identically named groups piled up. The shim adds the extension's own
parameters: when a Session ends (its MCP child exits: the Session is closed or
the host stops - not merely when a turn finishes) the extension closes that
Session's tabs and the empty group disappears, and a leftover grey group of
the same title is adopted by the next Session instead of duplicated. Both
settings are on the Plugins card (`tabGroupTitle`, `keepTabs`, shown in
extension-wsl mode) and take effect for the next Session; for "open this page
for me" work switch `keepTabs` on so the pages outlive the Session. The
`env` names below still work when the matching card field is left empty or
off; a card value wins over a same-named `env` entry. Groups left by earlier
versions keep their old title and are not recognised; close them once by
hand.

## Security

A CDP debug endpoint is **unauthenticated**: any process that reaches it
controls the browser fully. The gate is consent, not a sandbox. Run debug
ports on loopback only, prefer a dedicated --user-data-dir, never forward
the port to a network. Headless hosts compose no approval channel - asks fail
closed.

## Development

node --test test/servers.test.js test/mount.test.js test/gate.test.js
test/wire.test.js test/client.test.js test/wsl-bridge.test.js; live-host
verification per the root AGENTS.md loop (2026-11-20: playwright attach over
CDP verified against a real chromium; 2026-12-19: extension-wsl verified
against the real Windows extension 0.7.0 - see ADR 0017).
