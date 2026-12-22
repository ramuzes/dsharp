/**
 * Upstream JSON client for the AirBoard agent tools.
 *
 * One small wrapper over fetch with the row's baseUrl and the SAME token
 * resolution the browser proxy uses (credential store first, legacy config
 * fallback) — the token never leaves the Host process and never rides a tool
 * result. Errors are normalized to AirboardError so tool executions can map
 * them to model-facing text without leaking upstream internals.
 *
 * The API contract follows the service's own published agent instructions
 * (GET /api/agents/instructions, contract 2026-12-22.1).
 */

/** Normalized upstream failure surfaced to tool executions. */
export class AirboardError extends Error {
  /**
   * @param {string} code - 'airboard/unreachable' | 'airboard/bad-response' | 'airboard/upstream-error' | 'airboard/not-configured'.
   * @param {string} message - human-readable cause, safe for the model.
   * @param {number} [status] - upstream HTTP status when one was received.
   */
  constructor(code, message, status) {
    super(message)
    this.name = 'AirboardError'
    this.code = code
    this.status = status
  }
}

/**
 * @param {{
 *   baseUrl: string,
 *   tokenProvider?: () => string,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} options
 * @returns {{ get, post, patch, del }} JSON-request helpers; each resolves the
 * parsed upstream JSON body (null for a bodiless 204), and rejects with
 * AirboardError on failure.
 */
export function createAirboardClient({ baseUrl, tokenProvider = () => '', timeoutMs = 15_000, fetchImpl = fetch }) {
  const origin = baseUrl.replace(/\/+$/, '')

  const request = async (method, path, { query, body, signal } = {}) => {
    // No silent third-party fallback: an unconfigured row fails every call
    // with the typed not-configured code (mirrors the browser half's 503
    // AIRBOARD_BASE_URL_MISSING) instead of sending traffic — including
    // create/update content — to a hardcoded remote host.
    if (origin === '') {
      throw new AirboardError('airboard/not-configured',
        'AirBoard baseUrl is not configured; set it on the Plugins page (or via the AIRBOARD_URL launch environment).')
    }
    const url = new URL(`${origin}${path}`)
    if (query !== undefined) {
      for (const [name, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, String(value))
      }
    }
    const token = tokenProvider()
    let response
    try {
      response = await fetchImpl(url, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ?? AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      // AbortSignal timeout/errors stay identifiable; anything else is a
      // network-layer fault normalized to airboard/unreachable.
      if (error instanceof AirboardError) throw error
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
      throw new AirboardError('airboard/unreachable', String(error?.message ?? error))
    }
    // DELETE answers 204 with no body: that is success, not a bad response.
    if (response.status === 204) return null
    let json
    try { json = await response.json() } catch {
      throw new AirboardError('airboard/bad-response', `AirBoard answered non-JSON (HTTP ${response.status})`, response.status)
    }
    if (!response.ok) {
      const detail = json?.error?.message ?? json?.message ?? JSON.stringify(json).slice(0, 200)
      throw new AirboardError('airboard/upstream-error', `AirBoard HTTP ${response.status}: ${detail}`, response.status)
    }
    return json
  }

  return {
    get: (path, query, signal) => request('GET', path, { query, signal }),
    post: (path, body, signal) => request('POST', path, { body, signal }),
    patch: (path, body, signal) => request('PATCH', path, { body, signal }),
    del: (path, signal) => request('DELETE', path, { signal }),
  }
}
