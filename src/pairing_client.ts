import { DEFAULT_TIMEOUT_MS, readJson, retryAfterMs, type FetchLike } from './sender'

/**
 * HTTP side of the pairing by code (#1053): two unauthenticated JSON POSTs.
 *
 * - `POST {pairing endpoint}` `{ deviceLabel, hardwareKind, pluginVersion }`
 *   → `201 { deviceCode, userCode, expiresIn, interval }`.
 * - `POST {pairing endpoint}/poll` `{ deviceCode }`
 *   → `200 { status: 'pending', interval } | { status: 'expired' } | { status: 'approved', token }`.
 *
 * Answers are classified so the flow never looks at HTTP: `retry` for network
 * failures, 5xx, 408, 429 (`Retry-After` honoured) and redirects; `refused`
 * for any other non-success code (a FleetAi without the route, a payload it
 * does not accept…). Nothing here logs: `deviceCode` and the token only ever
 * live in the returned values.
 */

export interface PairingRequest {
  deviceLabel: string | null
  hardwareKind: string | null
  pluginVersion: string | null
}

export interface PairingCreated {
  deviceCode: string
  userCode: string
  /** Seconds the code stays valid. */
  expiresIn: number
  /** Seconds between two polls, as requested by FleetAi. */
  interval: number
}

export type PairingFailure =
  | { kind: 'retry'; status: number | null; retryAfterMs: number | null; message: string }
  | { kind: 'refused'; status: number; error: string; message: string }

export type CreateOutcome = ({ kind: 'created' } & PairingCreated) | PairingFailure

export type PollOutcome =
  | { kind: 'pending'; interval: number | null }
  | { kind: 'expired' }
  | { kind: 'approved'; token: string }
  | PairingFailure

export interface PairingClientOptions {
  /** `POST` target of the pairing creation; the poll goes to `${endpoint}/poll`. */
  endpoint: string
  fetch?: FetchLike
  timeoutMs?: number
  userAgent?: string
}

export function pollEndpointFor(endpoint: string): string {
  const url = new URL(endpoint)
  url.pathname = url.pathname.replace(/\/$/, '') + '/poll'
  return url.toString()
}

type PostResult = { kind: 'ok'; body: Record<string, unknown> | null } | PairingFailure

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

export function createPairingClient(options: PairingClientOptions) {
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init))
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pollEndpoint = pollEndpointFor(options.endpoint)

  async function post(url: string, payload: unknown, successStatus: number): Promise<PostResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': options.userAgent ?? 'signalk-fleetai',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: 'manual',
      })
    } catch (error) {
      clearTimeout(timer)
      const message = controller.signal.aborted ? `timeout after ${timeoutMs} ms` : String(error)
      return { kind: 'retry', status: null, retryAfterMs: null, message }
    }

    // The body is read under the same timeout: a server that stalls after the headers must not hang the flow.
    const status = response.status
    const body = await readJson(response)
    clearTimeout(timer)
    if (controller.signal.aborted) {
      return {
        kind: 'retry',
        status,
        retryAfterMs: null,
        message: `timeout after ${timeoutMs} ms`,
      }
    }
    const error = typeof body?.error === 'string' ? body.error : `http_${status}`
    if (status === successStatus) return { kind: 'ok', body }
    if (status === 429 || status === 408 || status >= 500 || (status >= 300 && status < 400)) {
      return {
        kind: 'retry',
        status,
        retryAfterMs: status === 429 ? retryAfterMs(response, body) : null,
        message: `HTTP ${status} ${error}`,
      }
    }
    return { kind: 'refused', status, error, message: `HTTP ${status} ${error}` }
  }

  async function create(request: PairingRequest): Promise<CreateOutcome> {
    const result = await post(options.endpoint, request, 201)
    if (result.kind !== 'ok') return result
    const body = result.body
    const deviceCode = nonEmptyString(body?.deviceCode)
    const userCode = nonEmptyString(body?.userCode)
    const expiresIn = positiveNumber(body?.expiresIn)
    const interval = positiveNumber(body?.interval)
    if (deviceCode === null || userCode === null || expiresIn === null || interval === null) {
      return {
        kind: 'refused',
        status: 201,
        error: 'malformed_answer',
        message: 'FleetAi answered 201 without the expected pairing fields.',
      }
    }
    return { kind: 'created', deviceCode, userCode, expiresIn, interval }
  }

  async function poll(deviceCode: string): Promise<PollOutcome> {
    const result = await post(pollEndpoint, { deviceCode }, 200)
    if (result.kind !== 'ok') return result
    const body = result.body
    switch (body?.status) {
      case 'pending':
        return { kind: 'pending', interval: positiveNumber(body.interval) }
      case 'expired':
        return { kind: 'expired' }
      case 'approved': {
        const token = nonEmptyString(body.token)
        if (token !== null) return { kind: 'approved', token }
        break
      }
    }
    return {
      kind: 'refused',
      status: 200,
      error: 'malformed_answer',
      message: 'FleetAi answered 200 without a known pairing status.',
    }
  }

  return { create, poll }
}

export type PairingClient = ReturnType<typeof createPairingClient>
