# ADR 0017 — Bridge dsh-chrome-cdp from WSL to the Windows host Chrome with the Playwright Extension relay

- Date: 2026-12-19
- Status: accepted

## Context

The dsh host runs inside WSL; the browser the user wants driven is the daily
Chrome on the Windows host. Two upstream paths exist and neither works as is:

- `chrome-devtools-mcp --auto-connect` and every `url`/`ws` mode attach to a
  CDP debug port, which means a separate Chrome started with
  `--remote-debugging-port` on Windows (recent Chrome refuses it on the
  default profile) - not the user's real browser.
- `@playwright/mcp --extension` needs no debug port, but it is a
  **same-machine** protocol. Its relay (`CDPRelayServer`) binds `127.0.0.1`
  and then spawns a **local** browser executable with the extension's connect
  page (`_openConnectPageInBrowser`). With no such browser in WSL the mount
  fails before the relay starts: `Playwright Extension not found in
  "~/.config/google-chrome"`.

That error was twice misread (2026-12-07 and 2026-12-10) as "the extension
did not dial back". The 2026-12-07 "success" was a false positive from a
surviving `url`-mode mount; the error text is produced by the local-profile
check in `extensionContextFactory.ts`, which runs before any relay exists.

## Decision

- Add one connection mode, `extension-wsl` (playwright only). Upstream keeps
  its `--extension` flag, relay and protocol untouched.
- Use upstream's supported hook: the plugin sets
  `PLAYWRIGHT_MCP_EXECUTABLE_PATH` in the MCP child's env to its bundled
  `lib/wsl-bridge.sh`. Upstream then skips its local-extension check and
  spawns that path with the connect page as the only argument
  (`configFromEnv: options.executablePath`).
- The shim opens the connect page in the Windows host's `chrome.exe` through
  WSL interop. The Windows extension dials the relay back over Windows'
  `127.0.0.1`, which WSL's localhost forwarding routes into the distro; the
  extension itself requires a loopback relay host (`lib/ui/connect.js`).
- The shim **waits for a condition, not a delay**: it polls the relay port
  from the Windows side (a .NET `TcpClient` through `powershell.exe`) and
  opens the page only once it answers, within a bounded budget. Measured on
  2026-12-19: a freshly bound loopback port becomes reachable from Windows
  after 0.7-1.2 s (5 samples), while the extension dials exactly once with a
  5 s timeout and no retry. Without the wait, 1 of 6 attempts connected; with
  it, 2 of 2.
- Bad configuration fails the load with a precise error: the mode is rejected
  for `chrome-devtools`, with an `endpoint`, or with a user-supplied
  `env.PLAYWRIGHT_MCP_EXECUTABLE_PATH`; a shim that lost its executable bit
  is reported at wiring rather than as an opaque upstream timeout.

## Alternatives rejected

- **A CDP debug port on Windows** - drives a second browser, not the daily
  one; the thing the user set out to avoid.
- **Forking or patching `@playwright/mcp`** - re-implements a hook upstream
  already supports and pins the plugin to a private build of a pinned package.
- **Mirrored networking or a fixed relay address** - the connect URL (host and
  port) is built by upstream and the extension accepts loopback only, so the
  relay address is not ours to choose; default NAT networking already forwards
  it.
- **A fixed `sleep` in the shim** - hides a race behind a guess; the readiness
  latency is variable and the condition is directly observable.

## Consequences

- Each new Session opens one connect page in the host Chrome, which becomes
  that Session's first tab in a client-named tab group.
  *Revised 2026-12-23 (0.5.0):* the pinned server requests no cleanup, so
  those groups accumulated - four collapsed identically named groups were
  found on the reference machine. The shim now supplies the extension's own
  `closeTabsOnDisconnect=true`, `resumeSession=true` and `tabGroupTitle`
  parameters: a Session's tabs close when it ends, the empty group
  disappears, and a leftover group of the same title is adopted rather than
  duplicated. `CHROME_CDP_WIN_KEEP_TABS=1` keeps pages for "open this for
  me" work. Verified live: a kept tab survived its Session and was adopted
  and finally closed by the next one, with no tab or group left behind.
- Without the extension token the connect page waits for a click in the
  browser and the relay never times out (upstream behavior), so the token is
  the expected configuration for this mode.
- Diagnostics live in `CHROME_CDP_WIN_BRIDGE_LOG` because upstream spawns the
  shim with stdio ignored.
- Verified live on 2026-12-19 against the real Windows extension 0.7.0: relay
  start, Windows-side wait, extension handshake and `browser_tabs` through
  WSL, twice in a row.
