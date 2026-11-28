import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CreateOutcome, PairingClient, PollOutcome } from '../src/pairing_client'
import {
  createPairingFlow,
  PAIRING_INITIAL_BACKOFF_MS,
  PAIRING_MAX_BACKOFF_MS,
} from '../src/pairing_flow'
import { createPairingStateFile, PAIRING_STATE_FILE, type PairingState } from '../src/pairing_state'

/**
 * The pairing state machine under fake timers: FleetAi is a scripted client,
 * `setTimeout` and `Date` are Vitest's.
 */

const T0 = Date.parse('2026-11-28T10:00:00.000Z')
const DEVICE_CODE = 'fai_pair_SECRET-device-code-never-logged'
const TOKEN = 'fai_ing_SECRET-token-never-logged'
const REQUEST = {
  deviceLabel: 'fleetai-3f2a',
  hardwareKind: 'raspberry_pi',
  pluginVersion: '0.2.0',
}

function created(
  overrides: Partial<Extract<CreateOutcome, { kind: 'created' }>> = {}
): CreateOutcome {
  return {
    kind: 'created',
    deviceCode: DEVICE_CODE,
    userCode: 'ABCD-2345',
    expiresIn: 600,
    interval: 5,
    ...overrides,
  }
}
const pending = (interval: number | null = 5): PollOutcome => ({ kind: 'pending', interval })
const approved = (): PollOutcome => ({ kind: 'approved', token: TOKEN })
const expired = (): PollOutcome => ({ kind: 'expired' })
const network = (): { kind: 'retry'; status: null; retryAfterMs: null; message: string } => ({
  kind: 'retry',
  status: null,
  retryAfterMs: null,
  message: 'fetch failed',
})

/** A scripted FleetAi: each call pops the next answer (the last one repeats). */
function scriptedClient(creates: CreateOutcome[], polls: PollOutcome[]) {
  const calls: Array<{ kind: 'create' | 'poll'; atMs: number; deviceCode?: string }> = []
  const next = <T>(script: T[]): T => (script.length > 1 ? script.shift()! : script[0]!)
  const client: PairingClient = {
    create: async () => {
      calls.push({ kind: 'create', atMs: Date.now() })
      return next(creates)
    },
    poll: async (deviceCode) => {
      calls.push({ kind: 'poll', atMs: Date.now(), deviceCode })
      return next(polls)
    },
  }
  return { client, calls }
}

function harness(
  creates: CreateOutcome[],
  polls: PollOutcome[],
  options: { maxBackoffMs?: number } = {}
) {
  const { client, calls } = scriptedClient(creates, polls)
  const dir = mkdtempSync(join(tmpdir(), 'fleetai-pairing-'))
  const stateFilePath = join(dir, PAIRING_STATE_FILE)
  const statuses: string[] = []
  const errors: string[] = []
  const logs: string[] = []
  const paired: string[] = []
  const flow = createPairingFlow({
    client,
    request: REQUEST,
    stateFile: createPairingStateFile(stateFilePath, (m) => void logs.push(`ERROR ${m}`)),
    log: { debug: (m) => void logs.push(m), error: (m) => void logs.push(`ERROR ${m}`) },
    status: { setStatus: (m) => void statuses.push(m), setError: (m) => void errors.push(m) },
    onPaired: (token) => void paired.push(token),
    maxBackoffMs: options.maxBackoffMs,
  })
  const state = (): PairingState => JSON.parse(readFileSync(stateFilePath, 'utf8'))
  const stateText = () => readFileSync(stateFilePath, 'utf8')
  return { flow, calls, statuses, errors, logs, paired, state, stateText }
}

const polls = (h: ReturnType<typeof harness>) => h.calls.filter((c) => c.kind === 'poll').length
const creates = (h: ReturnType<typeof harness>) => h.calls.filter((c) => c.kind === 'create').length

describe('pairing flow (#1053)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('pending → approved: shows the code, polls at the interval, hands the token over once', async () => {
    const h = harness([created()], [pending(), pending(), approved()])
    h.flow.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(creates(h)).toBe(1)
    expect(h.statuses.at(-1)).toBe(
      'Pairing code: ABCD-2345 — enter it in FleetAi (boat → Instruments → Signal K plugin)'
    )
    expect(h.state()).toMatchObject({
      step: 'pairing',
      userCode: 'ABCD-2345',
      codeIssuedAt: '2026-11-28T10:00:00.000Z',
      codeExpiresAt: '2026-11-28T10:10:00.000Z',
      pairedAt: null,
      error: null,
    })

    await vi.advanceTimersByTimeAsync(5_000)
    expect(polls(h)).toBe(1)
    expect(h.calls[1]).toMatchObject({ kind: 'poll', deviceCode: DEVICE_CODE })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(polls(h)).toBe(2)
    expect(h.paired).toEqual([])

    await vi.advanceTimersByTimeAsync(5_000)
    expect(polls(h)).toBe(3)
    expect(h.paired).toEqual([TOKEN])
    expect(h.flow.state().step).toBe('done')
    expect(h.statuses.at(-1)).toMatch(/^Paired with FleetAi/)
    expect(h.logs.filter((l) => /pairing approved/.test(l))).toHaveLength(1)
    expect(h.state()).toMatchObject({
      step: 'paired',
      userCode: null,
      codeIssuedAt: null,
      pairedAt: '2026-11-28T10:00:15.000Z',
    })

    // Over: no more polls, ever.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(polls(h)).toBe(3)
    expect(h.paired).toHaveLength(1)
  })

  it('never writes deviceCode or the token anywhere but the onPaired callback', async () => {
    const h = harness([created()], [network(), pending(), approved()])
    h.flow.start()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.paired).toEqual([TOKEN])

    const everything = JSON.stringify({
      statuses: h.statuses,
      errors: h.errors,
      logs: h.logs,
      state: h.stateText(),
    })
    expect(everything).not.toContain(DEVICE_CODE)
    expect(everything).not.toContain(TOKEN)
    expect(everything).not.toContain('fai_pair_')
    expect(everything).not.toContain('fai_ing_')
    // The user code is the one thing meant to be shown.
    expect(everything).toContain('ABCD-2345')
    expect(h.stateText()).not.toMatch(/deviceCode|token/)
  })

  it('polls at the interval FleetAi asks for, never faster, and follows a new interval', async () => {
    const h = harness([created({ interval: 5 })], [pending(12), pending(12), approved()])
    h.flow.start()
    await vi.advanceTimersByTimeAsync(4_999)
    expect(polls(h)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(polls(h)).toBe(1)
    // The pending answer asked for 12 s: nothing at +5 s, the next poll at +12 s.
    await vi.advanceTimersByTimeAsync(11_999)
    expect(polls(h)).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(polls(h)).toBe(2)
  })

  it('an interval under one second is not honoured (the API throttles by IP)', async () => {
    const h = harness([created({ interval: 0.05 })], [pending(0.05)])
    h.flow.start()
    await vi.advanceTimersByTimeAsync(999)
    expect(polls(h)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(polls(h)).toBe(1)
  })

  it('expired → a new code is requested at once and shown', async () => {
    const h = harness(
      [
        created({ userCode: 'AAAA-2222' }),
        created({ userCode: 'BBBB-3333', deviceCode: 'fai_pair_2' }),
      ],
      [pending(), expired(), approved()]
    )
    h.flow.start()
    await vi.advanceTimersByTimeAsync(5_000) // poll → pending
    // The code is a minute old when the next poll says `expired`: a regular expiry.
    vi.setSystemTime(T0 + 60_000)
    await vi.advanceTimersByTimeAsync(5_000)

    expect(creates(h)).toBe(2)
    expect(h.statuses.at(-1)).toMatch(/Pairing code: BBBB-3333/)
    expect(h.state()).toMatchObject({ step: 'pairing', userCode: 'BBBB-3333' })
    expect(h.logs.some((l) => /pairing code expired, requesting a new one/.test(l))).toBe(true)
    // Polling resumes with the new device code.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.calls.at(-1)).toMatchObject({ kind: 'poll', deviceCode: 'fai_pair_2' })
    expect(h.paired).toEqual([TOKEN])
  })

  it('a code reported expired right after being issued is retried with a back-off (no tight loop)', async () => {
    const h = harness([created()], [expired()])
    h.flow.start()
    await vi.advanceTimersByTimeAsync(5_000) // poll → expired after 5 s of life
    expect(creates(h)).toBe(1)
    expect(h.state()).toMatchObject({ step: 'error', userCode: null })
    await vi.advanceTimersByTimeAsync(4_999)
    expect(creates(h)).toBe(1)
    await vi.advanceTimersByTimeAsync(1) // +5 s back-off
    expect(creates(h)).toBe(2)
    await vi.advanceTimersByTimeAsync(5_000) // poll → expired again
    await vi.advanceTimersByTimeAsync(10_000) // +10 s back-off
    expect(creates(h)).toBe(3)
  })

  it('a code expired locally (no answer in time) is replaced without asking FleetAi', async () => {
    const h = harness([created({ expiresIn: 8 }), created({ userCode: 'CCCC-4444' })], [network()])
    h.flow.start()
    await vi.advanceTimersByTimeAsync(5_000) // poll fails → back-off 5 s, code still valid
    expect(polls(h)).toBe(1)
    await vi.advanceTimersByTimeAsync(5_000) // +10 s: code (8 s) is dead → create, not poll
    expect(polls(h)).toBe(1)
    expect(creates(h)).toBe(2)
    expect(h.statuses.at(-1)).toMatch(/CCCC-4444/)
  })

  it('network failure on create: exponential back-off from 5 s, capped', async () => {
    const h = harness([network(), network(), network(), network(), created()], [pending()], {
      maxBackoffMs: 15_000,
    })
    h.flow.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(creates(h)).toBe(1)
    expect(h.statuses.at(-1)).toMatch(/^Waiting for network to request a pairing code/)
    expect(h.state()).toMatchObject({
      step: 'error',
      userCode: null,
      error: 'fetch failed',
      nextAttemptAt: '2026-11-28T10:00:05.000Z',
    })
    const attempts = () => h.calls.filter((c) => c.kind === 'create').map((c) => c.atMs - T0)
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.advanceTimersByTimeAsync(15_000) // capped at 15 s, not 20 s
    await vi.advanceTimersByTimeAsync(15_000)
    expect(attempts()).toEqual([0, 5_000, 15_000, 30_000, 45_000])
    expect(PAIRING_INITIAL_BACKOFF_MS).toBe(5_000)
    expect(PAIRING_MAX_BACKOFF_MS).toBe(300_000)
    expect(h.statuses.at(-1)).toMatch(/Pairing code: ABCD-2345/)
  })

  it('network failure on poll keeps the current code and still shows it', async () => {
    const h = harness([created()], [network(), network(), pending(), approved()])
    h.flow.start()
    await vi.advanceTimersByTimeAsync(5_000) // poll 1 fails → retry in 5 s
    expect(h.statuses.at(-1)).toMatch(
      /^Pairing code: ABCD-2345 — .*waiting for network \(fetch failed\)/
    )
    // The local page can show both the code and why it is not being checked right now.
    expect(h.state()).toMatchObject({
      step: 'pairing',
      userCode: 'ABCD-2345',
      error: 'fetch failed',
      nextAttemptAt: '2026-11-28T10:00:10.000Z',
    })
    await vi.advanceTimersByTimeAsync(5_000) // poll 2 fails → retry in 10 s
    expect(polls(h)).toBe(2)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(polls(h)).toBe(2)
    await vi.advanceTimersByTimeAsync(1) // poll 3 pending → back to the 5 s interval
    expect(polls(h)).toBe(3)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.paired).toEqual([TOKEN])
    expect(creates(h)).toBe(1)
  })

  it('a poll retry never comes before the interval, even with a short back-off or Retry-After: 0', async () => {
    const rateLimited = (retryAfterMs: number | null): PollOutcome => ({
      kind: 'retry',
      status: 429,
      retryAfterMs,
      message: 'HTTP 429 rate_limited',
    })
    const h = harness(
      [created({ interval: 12 })],
      [rateLimited(0), network(), pending(), approved()]
    )
    h.flow.start()
    await vi.advanceTimersByTimeAsync(12_000) // poll 1 → 429 Retry-After: 0
    expect(polls(h)).toBe(1)
    await vi.advanceTimersByTimeAsync(11_999) // neither 0 ms nor the 5 s back-off: the 12 s interval
    expect(polls(h)).toBe(1)
    await vi.advanceTimersByTimeAsync(1) // poll 2 → network failure (back-off 10 s < 12 s)
    expect(polls(h)).toBe(2)
    await vi.advanceTimersByTimeAsync(11_999)
    expect(polls(h)).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(polls(h)).toBe(3)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(h.paired).toEqual([TOKEN])
  })

  it('Retry-After is honoured within the back-off bounds (never under 5 s, never over the cap)', async () => {
    const h = harness(
      [
        { kind: 'retry', status: 429, retryAfterMs: 0, message: 'HTTP 429' },
        { kind: 'retry', status: 429, retryAfterMs: 3_600_000, message: 'HTTP 429' },
        created(),
      ],
      [pending()],
      { maxBackoffMs: 60_000 }
    )
    h.flow.start()
    await vi.advanceTimersByTimeAsync(4_999)
    expect(creates(h)).toBe(1) // Retry-After: 0 did not loop
    await vi.advanceTimersByTimeAsync(1)
    expect(creates(h)).toBe(2)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(creates(h)).toBe(2) // an hour-long Retry-After is capped at 60 s here
    await vi.advanceTimersByTimeAsync(1)
    expect(creates(h)).toBe(3)
  })

  it('an unreadable poll answer drops the code and asks for a new one after a short back-off', async () => {
    const h = harness(
      [created({ userCode: 'AAAA-2222' }), created({ userCode: 'BBBB-3333' })],
      [
        {
          kind: 'refused',
          status: 200,
          error: 'malformed_answer',
          message: 'HTTP 200 malformed_answer',
        },
        pending(),
      ]
    )
    h.flow.start()
    await vi.advanceTimersByTimeAsync(5_000) // poll → refused
    expect(h.state()).toMatchObject({ step: 'error', userCode: null })
    expect(h.statuses.at(-1)).toMatch(/^Pairing answer not understood/)
    expect(h.errors).toEqual([]) // not the "FleetAi too old" error: a new code is coming
    await vi.advanceTimersByTimeAsync(4_999)
    expect(creates(h)).toBe(1)
    await vi.advanceTimersByTimeAsync(1) // 5 s, not 5 min
    expect(creates(h)).toBe(2)
    expect(h.statuses.at(-1)).toMatch(/Pairing code: BBBB-3333/)
  })

  it('429 waits for Retry-After', async () => {
    const h = harness(
      [
        { kind: 'retry', status: 429, retryAfterMs: 42_000, message: 'HTTP 429 rate_limited' },
        created(),
      ],
      [pending()]
    )
    h.flow.start()
    await vi.advanceTimersByTimeAsync(41_999)
    expect(creates(h)).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(creates(h)).toBe(2)
  })

  it('a refused answer (older FleetAi, 404) is shown as an error and retried slowly', async () => {
    const h = harness(
      [
        { kind: 'refused', status: 404, error: 'http_404', message: 'HTTP 404 http_404' },
        created(),
      ],
      [pending()],
      { maxBackoffMs: 60_000 }
    )
    h.flow.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.errors.at(-1)).toMatch(/^Pairing refused by FleetAi \(HTTP 404 http_404\)/)
    expect(h.state()).toMatchObject({ step: 'error', error: 'HTTP 404 http_404' })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(creates(h)).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(creates(h)).toBe(2)
    expect(h.statuses.at(-1)).toMatch(/Pairing code/)
  })

  function inFlightHarness(answer: PollOutcome) {
    let release: (() => void) | null = null
    const polls: number[] = []
    const client: PairingClient = {
      create: async () => created(),
      poll: () =>
        new Promise((resolve) => {
          polls.push(Date.now())
          release = () => resolve(answer)
        }),
    }
    const paired: string[] = []
    const statuses: string[] = []
    const dir = mkdtempSync(join(tmpdir(), 'fleetai-pairing-'))
    const stateFilePath = join(dir, PAIRING_STATE_FILE)
    const flow = createPairingFlow({
      client,
      request: REQUEST,
      stateFile: createPairingStateFile(stateFilePath, () => {}),
      log: { debug: () => {}, error: () => {} },
      status: { setStatus: (m) => void statuses.push(m), setError: () => {} },
      onPaired: (token) => void paired.push(token),
    })
    return { flow, release: () => release!(), polls, paired, statuses, stateFilePath }
  }

  it('stop() ends the polling: a late pending answer schedules nothing', async () => {
    const h = inFlightHarness(pending())
    h.flow.start()
    await vi.advanceTimersByTimeAsync(5_000) // poll in flight
    h.flow.stop()
    h.release()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.polls).toHaveLength(1)
    expect(h.paired).toEqual([])
  })

  it('an approval that lands after stop() still hands the token over (FleetAi delivers it once)', async () => {
    const h = inFlightHarness(approved())
    h.flow.start()
    await vi.advanceTimersByTimeAsync(5_000) // poll in flight
    h.flow.stop()
    const statusesBefore = h.statuses.length
    h.release()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.paired).toEqual([TOKEN])
    expect(h.statuses).toHaveLength(statusesBefore) // a stopped plugin does not change its status
    expect(JSON.parse(readFileSync(h.stateFilePath, 'utf8'))).toMatchObject({ step: 'paired' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.polls).toHaveLength(1)
  })
})

describe('pairing state file', () => {
  it('ignores a file that is not ours and reads back what it wrote', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleetai-pairing-'))
    const path = join(dir, PAIRING_STATE_FILE)
    const file = createPairingStateFile(path, () => {})
    expect(file.read()).toBeNull()
    writeFileSync(path, '{"step":"hacked","pairedAt":42}')
    expect(file.read()).toBeNull()
    writeFileSync(path, 'not json')
    expect(file.read()).toBeNull()
    writeFileSync(path, '{"step":"paired","pairedAt":42,"userCode":null}')
    expect(file.read()).toMatchObject({ step: 'paired', pairedAt: null, userCode: null })
    const state: PairingState = {
      step: 'pairing',
      userCode: 'ABCD-2345',
      codeIssuedAt: '2026-11-28T10:00:00.000Z',
      codeExpiresAt: '2026-11-28T10:10:00.000Z',
      pairedAt: null,
      error: null,
      nextAttemptAt: null,
      updatedAt: '2026-11-28T10:00:00.000Z',
    }
    file.write(state)
    expect(file.read()).toEqual(state)
  })
})
