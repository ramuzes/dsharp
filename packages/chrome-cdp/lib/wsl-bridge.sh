#!/bin/sh
# dsh-chrome-cdp WSL bridge shim (connection mode "extension-wsl").
#
# WHY THIS EXISTS
# @playwright/mcp --extension is a same-machine protocol. Its CDP relay
# (playwright-core/lib/coreBundle.js, CDPRelayServer) binds 127.0.0.1 and then
# spawns a LOCAL browser executable with the extension's connect page as the
# only argument:
#   chrome-extension://<id>/connect.html?mcpRelayUrl=ws%3A%2F%2F127.0.0.1%3A<port>%2F…&token=…
# (CDPRelayServer._openConnectPageInBrowser). A WSL distro has no such
# browser, so the mount fails with "Playwright Extension not found".
#
# Upstream's supported hook PLAYWRIGHT_MCP_EXECUTABLE_PATH replaces that
# executable (extensionContextFactory.ts skips its local-profile check when it
# is set), so this script stands in for "the browser" and opens the very same
# connect page in the Windows host's Chrome through WSL interop. The Windows
# extension then dials the relay back over Windows' own 127.0.0.1, which WSL's
# localhost forwarding routes into this WSL instance.
#
# WHY IT WAITS
# WSL publishes a freshly bound loopback port on the Windows side about a
# second late, and the extension dials the relay exactly once (lib/ui/
# connect.js -> Channel.open, 5s timeout, no retry). Opening the page too
# early leaves a stuck "trying to connect" tab and an upstream "did not
# connect within 30s". So the shim first polls the port FROM the Windows side
# and opens the page only once it answers.
#
# Upstream spawn()s it with stdio ignored: diagnostics go to stderr and to the
# log file below.
#
# Environment (all optional; set through the plugin's `env` config dict):
#   CHROME_CDP_WIN_CHROME           /mnt/c path of the host's chrome.exe
#   CHROME_CDP_WIN_POWERSHELL       path of powershell.exe
#   CHROME_CDP_WIN_READY_TIMEOUT_S  readiness budget in seconds (default 20)
#   CHROME_CDP_WIN_BRIDGE_LOG       log file; '' disables it
#   CHROME_CDP_WIN_TAB_GROUP_TITLE  tab-group title the extension files the
#                                    Session's tabs under (default DSH)
#   CHROME_CDP_WIN_KEEP_TABS        '1' keeps the Session's tabs open after the
#                                    disconnect; by default they are closed
#
# Exit codes: 2 not a connect page / no relay port, 3 no Windows interop,
#             4 relay never reachable from the Windows side, 5 no chrome.exe.

EXTENSION_ID=mmlmfjhmonkocbjadbfplnigmagldckm
: "${CHROME_CDP_WIN_READY_TIMEOUT_S:=20}"
LOG_FILE="${CHROME_CDP_WIN_BRIDGE_LOG-${TMPDIR:-/tmp}/chrome-cdp-wsl-bridge.log}"

log() {
  printf 'chrome-cdp wsl-bridge: %s\n' "$*" >&2
  if [ -n "$LOG_FILE" ]; then
    printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" >> "$LOG_FILE" 2>/dev/null
  fi
}

# Upstream argv: [--user-data-dir=…] [--profile-directory=…] [--open-in-background] <href>.
href=
profile_dir=
profile_arg=0
for arg in "$@"; do
  case "$arg" in
    --profile-directory=*) profile_dir="${arg#--profile-directory=}"; profile_arg=1 ;;
    -*) ;; # a WSL --user-data-dir and the background flag mean nothing to the host's running Chrome
    *) href="$arg" ;;
  esac
done

case "$href" in
  "chrome-extension://${EXTENSION_ID}/connect.html?"*) ;;
  *)
    log "refusing to open an unexpected URL (want chrome-extension://${EXTENSION_ID}/connect.html?…): ${href:-<none>}"
    exit 2
    ;;
esac

# URLSearchParams encoding as upstream builds it: ':' -> %3A, '/' -> %2F, '[' -> %5B, ']' -> %5D.
port=$(printf '%s' "$href" | sed -n 's/.*[?&]mcpRelayUrl=ws\{0,1\}%3A%2F%2F[A-Za-z0-9.:%[]*%3A\([0-9][0-9]*\)%2F.*/\1/p')
case "$port" in
  ''|*[!0-9]*)
    log "no loopback relay port in the connect page URL (mcpRelayUrl=ws%3A%2F%2F<host>%3A<port>%2F…)"
    exit 2
    ;;
esac
case "$href" in
  *"%5B::1%5D%3A${port}%2F"*) probe_host='::1' ;;
  *) probe_host='127.0.0.1' ;;
esac
case "$CHROME_CDP_WIN_READY_TIMEOUT_S" in
  ''|*[!0-9]*)
    log "CHROME_CDP_WIN_READY_TIMEOUT_S must be a whole number of seconds (got '$CHROME_CDP_WIN_READY_TIMEOUT_S')"
    exit 2
    ;;
esac

# Connect-page parameters the pinned @playwright/mcp 0.0.86 does not set
# (extension 0.7.0, lib/ui/connect.js). Without them the extension keeps the
# Session's blank tab after the disconnect and leaves its group as a grey
# orphan the next connection does not recognise, so identically named groups
# pile up. With them: the Session's tabs close when the relay goes away (an
# empty group disappears by itself), and a leftover grey group of the same
# title is adopted instead of duplicated. A parameter already present - set by
# upstream or spelled out in the URL - is never duplicated or overridden.
has_param() {
  case "$href" in *[?\&]"$1="*) return 0 ;; esac
  return 1
}
add_param() {
  href="$href&$1=$2"
}
urlencode() {
  encoded=
  rest=$1
  while [ -n "$rest" ]; do
    first=${rest%"${rest#?}"}
    rest=${rest#?}
    case "$first" in
      [A-Za-z0-9._~-]) encoded="$encoded$first" ;;
      *) encoded="$encoded$(printf '%s' "$first" | od -An -tx1 | tr -d ' \n' | tr 'abcdef' 'ABCDEF' | sed 's/../%&/g')" ;;
    esac
  done
  printf '%s' "$encoded"
}
if ! has_param tabGroupTitle; then
  add_param tabGroupTitle "$(urlencode "${CHROME_CDP_WIN_TAB_GROUP_TITLE:-DSH}")"
fi
has_param resumeSession || add_param resumeSession true
if [ "${CHROME_CDP_WIN_KEEP_TABS:-0}" != "1" ]; then
  has_param closeTabsOnDisconnect || add_param closeTabsOnDisconnect true
fi

powershell="${CHROME_CDP_WIN_POWERSHELL:-}"
if [ -z "$powershell" ]; then
  powershell=$(command -v powershell.exe 2>/dev/null)
  [ -n "$powershell" ] || powershell=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
fi
if [ ! -x "$powershell" ]; then
  log "powershell.exe not found at '${powershell}': mode extension-wsl needs WSL with Windows interop"
  exit 3
fi

# One Windows-side TCP connect attempt to the relay port; answers ok or no.
# A .NET socket keeps the probe off PowerShell's HTTP stack and proxy settings.
win_reachable() {
  attempts=$("$powershell" -NoProfile -NonInteractive -Command "try { \$c = New-Object Net.Sockets.TcpClient; \$iar = \$c.BeginConnect('$probe_host', $port, \$null, \$null); if (\$iar.AsyncWaitHandle.WaitOne(400)) { \$c.EndConnect(\$iar); \$c.Close(); 'ok' } else { \$c.Close(); 'no' } } catch { 'no' }" 2>/dev/null | tr -d '\r' | grep -c '^ok$')
  [ "${attempts:-0}" -gt 0 ]
}

deadline=$(( $(date +%s) + CHROME_CDP_WIN_READY_TIMEOUT_S ))
until win_reachable; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    log "relay $probe_host:$port is not reachable from the Windows side after ${CHROME_CDP_WIN_READY_TIMEOUT_S}s; not opening the connect page"
    exit 4
  fi
  sleep 0.2
done

chrome="${CHROME_CDP_WIN_CHROME:-}"
if [ -z "$chrome" ]; then
  for candidate in "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe" \
                   "/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe" \
                   /mnt/c/Users/*/AppData/Local/Google/Chrome/Application/chrome.exe; do
    if [ -f "$candidate" ]; then
      chrome=$candidate
      break
    fi
  done
fi
if [ -z "$chrome" ] || [ ! -f "$chrome" ]; then
  log "chrome.exe not found (looked under /mnt/c); set CHROME_CDP_WIN_CHROME to its /mnt/c path"
  exit 5
fi

log "relay $probe_host:$port is reachable from the Windows side; opening the connect page in $chrome"
cd /mnt/c 2>/dev/null || cd /
if [ "$profile_arg" = 1 ]; then
  exec "$chrome" "--profile-directory=$profile_dir" "$href"
fi
exec "$chrome" "$href"
