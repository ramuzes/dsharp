// lib/outbound-log.js
/**
 * Best-effort JSONL log of the OUTBOUND (agent-result) path. The host log is
 * not observable from every environment (sandboxed shells, pid isolation), and
 * the inbound event log only records receive_v1 — so a silent outbound drop
 * (listener miss, binding miss, empty text, send failure) was undiagnosable
 * without it (2026-12-10 outbound investigation).
 *
 * Path: env FEISHU_GATEWAY_OUTBOUND_LOG, else ~/.dsh/feishu-gateway-outbound.json.
 * NEVER throws: logging must not destabilize the host or alter behavior.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { appendFile, mkdir } from 'node:fs/promises'

export function outboundLogPath() {
  return process.env.FEISHU_GATEWAY_OUTBOUND_LOG || join(homedir(), '.dsh', 'feishu-gateway-outbound.json')
}

/** Optional failure sink (set by the host wiring so write errors surface in the status file). */
let onError = undefined

/** Install the failure sink; returns the previous one. */
export function setOutboundLogErrorSink(fn) { const prev = onError; onError = fn; return prev }

/** Append one record. Fire-and-forget; failures go to the sink, never to the caller. */
export function logOutbound(entry) {
  const record = { at: new Date().toISOString(), ...entry }
  const path = outboundLogPath()
  const startedAt = Date.now()
  mkdir(join(path, '..'), { recursive: true })
    .then(() => appendFile(path, `${JSON.stringify(record)}\n`, 'utf8'))
    .catch(error => {
      try { onError?.({ path, startedAt, boundary: entry?.boundary, error: String(error?.code ?? error).slice(0, 200) }) } catch { /* never break the gateway */ }
    })
}
