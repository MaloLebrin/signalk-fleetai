import type { PairingClient, PairingFailure, PairingRequest } from './pairing_client'
import type { PairingState, PairingStateFile, PairingStep } from './pairing_state'
import type { RuntimeLogger, RuntimeStatus } from './runtime'

/**
 * Pairing by code (#1053), driven by timers: ask FleetAi for a code, show it
 * in the plugin status, poll at the interval FleetAi asks for (never faster),
 * hand the token over once approved.
 *
 * - `expired` → a new code is requested at once (with a back-off when codes
 *   die unusually fast, so a misbehaving server never gets a tight loop);
 * - network failure / 5xx / 429 → exponential back-off from 5 s, capped at
 *   5 min (`Retry-After` honoured), the current code kept while it is valid;
 * - a refused answer (an older FleetAi without the route, 422…) → the error is
 *   shown and the request is retried every 5 min, so a FleetAi upgrade is
 *   picked up without touching the box.
 *
 * `deviceCode` and the token never reach the logger, the status or the state
 * file: they live in this closure and in the `onPaired` callback only.
 */

export const PAIRING_INITIAL_BACKOFF_MS = 5_000
export const PAIRING_MAX_BACKOFF_MS = 5 * 60_000
/** A poll interval below this is not honoured: the API throttles by IP. */
export const PAIRING_MIN_POLL_INTERVAL_MS = 1_000
/** A code that expires sooner than this after being issued is suspicious: back off before the next one. */
const SHORT_LIVED_CODE_MS = 30_000

export interface PairingFlowOptions {
  client: PairingClient
  request: PairingRequest
  stateFile: PairingStateFile
  log: RuntimeLogger
  status: RuntimeStatus
  /**
   * Receives the token exactly once; the flow is over when it resolves. Also
   * called when `stop()` came while the approving poll was in flight: FleetAi
   * has already consumed the pairing, so the token would otherwise be lost.
   */
  onPaired: (token: string) => Promise<void> | void
  now?: () => number
  initialBackoffMs?: number
  maxBackoffMs?: number
}

export interface PairingFlowState {
  step: PairingStep | 'idle' | 'done'
  userCode: string | null
  backoffMs: number
  nextAttemptAtMs: number | null
}

export function pairingStatusText(userCode: string): string {
  return `Pairing code: ${userCode} — enter it in FleetAi (boat → Instruments → Signal K plugin)`
}

export function createPairingFlow(options: PairingFlowOptions) {
  const now = options.now ?? (() => Date.now())
  const { client, stateFile, log, status } = options
  const initialBackoffMs = options.initialBackoffMs ?? PAIRING_INITIAL_BACKOFF_MS
  const maxBackoffMs = options.maxBackoffMs ?? PAIRING_MAX_BACKOFF_MS

  let step: PairingFlowState['step'] = 'idle'
  let stopped = false
  let timer: NodeJS.Timeout | null = null
  let nextAttemptAtMs: number | null = null
  let backoffMs = initialBackoffMs
  // The only copy of the device code; it is never interpolated into a message.
  let deviceCode: string | null = null
  let userCode: string | null = null
  let codeIssuedAtMs: number | null = null
  let codeExpiresAtMs: number | null = null
  let pollIntervalMs: number = PAIRING_MIN_POLL_INTERVAL_MS
  let lastError: string | null = null
  let pairedAtMs: number | null = null

  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())

  function persist(current: PairingStep) {
    const state: PairingState = {
      step: current,
      userCode: current === 'paired' ? null : userCode,
      codeIssuedAt: current === 'paired' ? null : iso(codeIssuedAtMs),
      codeExpiresAt: current === 'paired' ? null : iso(codeExpiresAtMs),
      pairedAt: iso(pairedAtMs),
      error: current === 'paired' ? null : lastError,
      nextAttemptAt: current === 'paired' ? null : iso(nextAttemptAtMs),
      updatedAt: iso(now()) as string,
    }
    stateFile.write(state)
  }

  function schedule(action: () => Promise<void>, delayMs: number) {
    if (stopped) return
    if (timer !== null) clearTimeout(timer)
    nextAttemptAtMs = now() + delayMs
    timer = setTimeout(() => {
      timer = null
      nextAttemptAtMs = null
      void action().catch((error: unknown) => {
        // Only the message: nothing downstream of the token must be stringified whole.
        log.error(`pairing step failed: ${errorText(error)}`)
        if (!stopped) schedule(step === 'pairing' && deviceCode !== null ? poll : create, backoff())
      })
    }, delayMs)
  }

  /**
   * Current back-off delay, then doubles it (capped). A `Retry-After` is
   * honoured within the same bounds: never under the initial back-off (a
   * `Retry-After: 0` is not a licence to loop), never over the cap.
   */
  function backoff(retryAfterMs: number | null = null): number {
    const delay = Math.min(maxBackoffMs, Math.max(initialBackoffMs, retryAfterMs ?? backoffMs))
    backoffMs = Math.min(backoffMs * 2, maxBackoffMs)
    return delay
  }

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : 'unknown error'
  }

  function codeStillValid(): boolean {
    return deviceCode !== null && codeExpiresAtMs !== null && now() < codeExpiresAtMs
  }

  function handleFailure(failure: PairingFailure, during: 'create' | 'poll') {
    lastError = failure.message
    if (failure.kind === 'refused' && during === 'poll') {
      // FleetAi may already have consumed this code (an `approved` answer we could
      // not read): drop it and ask for a new one soon, with a back-off against loops.
      const delay = backoff()
      deviceCode = null
      userCode = null
      step = 'error'
      status.setStatus(`Pairing answer not understood (${failure.message}) — requesting a new code`)
      log.error(
        `pairing poll refused (${failure.message}); new code in ${Math.round(delay / 1000)} s`
      )
      schedule(create, delay)
      persist('error')
      return
    }
    if (failure.kind === 'refused') {
      // Not transient: show it, retry slowly.
      backoffMs = maxBackoffMs
      deviceCode = null
      userCode = null
      step = 'error'
      status.setError(
        `Pairing refused by FleetAi (${failure.message}). Check the endpoint and the FleetAi version; retrying in ${Math.round(maxBackoffMs / 60_000)} min.`
      )
      log.error(
        `pairing create refused (${failure.message}); next attempt in ${maxBackoffMs / 1000} s`
      )
      schedule(create, maxBackoffMs)
      persist('error')
      return
    }
    const retryDelay = backoff(failure.retryAfterMs)
    if (during === 'poll' && codeStillValid() && userCode !== null) {
      // Never poll faster than FleetAi asked, even when retrying.
      const delay = Math.max(retryDelay, pollIntervalMs)
      const retryInS = Math.round(delay / 1000)
      step = 'pairing'
      status.setStatus(`${pairingStatusText(userCode)} — waiting for network (${failure.message})`)
      log.debug(`pairing poll failed (${failure.message}), retry in ${retryInS} s`)
      schedule(poll, delay)
      persist('pairing')
      return
    }
    const retryInS = Math.round(retryDelay / 1000)
    deviceCode = null
    userCode = null
    step = 'error'
    status.setStatus(`Waiting for network to request a pairing code (${failure.message})`)
    log.debug(`pairing ${during} failed (${failure.message}), retry in ${retryInS} s`)
    schedule(create, retryDelay)
    persist('error')
  }

  async function create(): Promise<void> {
    if (stopped) return
    const outcome = await client.create(options.request)
    if (stopped) return
    if (outcome.kind !== 'created') {
      handleFailure(outcome, 'create')
      return
    }
    const atMs = now()
    deviceCode = outcome.deviceCode
    userCode = outcome.userCode
    codeIssuedAtMs = atMs
    codeExpiresAtMs = atMs + outcome.expiresIn * 1000
    pollIntervalMs = Math.max(PAIRING_MIN_POLL_INTERVAL_MS, outcome.interval * 1000)
    backoffMs = initialBackoffMs
    lastError = null
    step = 'pairing'
    status.setStatus(pairingStatusText(outcome.userCode))
    log.debug(
      `pairing code issued, valid ${outcome.expiresIn} s, polling every ${pollIntervalMs / 1000} s`
    )
    schedule(poll, pollIntervalMs)
    persist('pairing')
  }

  async function poll(): Promise<void> {
    if (stopped) return
    if (deviceCode === null) {
      await create()
      return
    }
    if (!codeStillValid()) {
      log.debug('pairing code expired locally, requesting a new one')
      deviceCode = null
      await create()
      return
    }
    const outcome = await client.poll(deviceCode)
    if (outcome.kind === 'approved') {
      // FleetAi delivers the token once and marks the pairing consumed: it must
      // be handed over even if `stop()` came while the answer was in flight.
      pairedAtMs = now()
      deviceCode = null
      userCode = null
      step = 'done'
      const wasStopped = stopped
      stopped = true
      if (!wasStopped) status.setStatus('Paired with FleetAi — starting to send readings')
      log.debug('pairing approved, token received and handed over')
      // Written once the token is really in the hands of the plugin (saved or in use).
      await options.onPaired(outcome.token)
      persist('paired')
      return
    }
    if (stopped) return
    switch (outcome.kind) {
      case 'pending': {
        if (outcome.interval !== null) {
          pollIntervalMs = Math.max(PAIRING_MIN_POLL_INTERVAL_MS, outcome.interval * 1000)
        }
        backoffMs = initialBackoffMs
        schedule(poll, pollIntervalMs)
        return
      }
      case 'expired': {
        const lifetimeMs = codeIssuedAtMs === null ? Infinity : now() - codeIssuedAtMs
        deviceCode = null
        userCode = null
        if (lifetimeMs < SHORT_LIVED_CODE_MS) {
          const delay = backoff()
          log.debug(
            `pairing code expired after ${Math.round(lifetimeMs / 1000)} s, new one in ${Math.round(delay / 1000)} s`
          )
          step = 'error'
          lastError = 'pairing code expired early'
          status.setStatus('Pairing code expired — requesting a new one')
          schedule(create, delay)
          persist('error')
          return
        }
        log.debug('pairing code expired, requesting a new one')
        status.setStatus('Pairing code expired — requesting a new one')
        await create()
        return
      }
      default:
        handleFailure(outcome, 'poll')
    }
  }

  function start() {
    if (stopped || step !== 'idle') return
    status.setStatus('Requesting a pairing code from FleetAi')
    schedule(create, 0)
  }

  function stop() {
    stopped = true
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  function state(): PairingFlowState {
    return { step, userCode, backoffMs, nextAttemptAtMs }
  }

  return { start, stop, state }
}

export type PairingFlow = ReturnType<typeof createPairingFlow>
