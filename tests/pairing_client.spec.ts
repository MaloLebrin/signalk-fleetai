import { describe, expect, it } from 'vitest'
import { createPairingClient, pollEndpointFor } from '../src/pairing_client'
import { scriptedFetch } from './helpers/runtime'

const ENDPOINT = 'http://fleetai.test/api/instruments/pairing'
const REQUEST = {
  deviceLabel: 'fleetai-3f2a',
  hardwareKind: 'raspberry_pi',
  pluginVersion: '0.2.0',
}
const CREATED = {
  deviceCode: 'fai_pair_secret-device-code',
  userCode: 'ABCD-2345',
  expiresIn: 600,
  interval: 5,
}

function client(fetch: ReturnType<typeof scriptedFetch>['fetch']) {
  return createPairingClient({ endpoint: ENDPOINT, fetch, userAgent: 'signalk-fleetai/test' })
}

describe('pairing client — request shape (#1053)', () => {
  it('POST /pairing: JSON body with the three declared fields, no Authorization header', async () => {
    const { fetch, calls } = scriptedFetch([{ status: 201, body: CREATED }])
    const outcome = await client(fetch).create(REQUEST)
    expect(outcome).toEqual({ kind: 'created', ...CREATED })
    const call = calls[0]!
    expect(call.url).toBe(ENDPOINT)
    expect(call.init.method).toBe('POST')
    const headers = call.init.headers as Record<string, string>
    expect(headers.Authorization).toBeUndefined()
    expect(headers['Content-Type']).toBe('application/json')
    expect(headers['User-Agent']).toBe('signalk-fleetai/test')
    expect(call.body).toEqual(REQUEST)
    expect(call.init.redirect).toBe('manual')
  })

  it('POST /pairing/poll: { deviceCode } only', async () => {
    const { fetch, calls } = scriptedFetch([
      { status: 200, body: { status: 'pending', interval: 5 } },
    ])
    const outcome = await client(fetch).poll(CREATED.deviceCode)
    expect(outcome).toEqual({ kind: 'pending', interval: 5 })
    expect(calls[0]!.url).toBe(`${ENDPOINT}/poll`)
    expect(calls[0]!.body).toEqual({ deviceCode: CREATED.deviceCode })
    expect(pollEndpointFor('https://fleetai.app/api/instruments/pairing/')).toBe(
      'https://fleetai.app/api/instruments/pairing/poll'
    )
    expect(pollEndpointFor('https://proxy.example/fleetai/pairing?x=1')).toBe(
      'https://proxy.example/fleetai/pairing/poll?x=1'
    )
  })
})

describe('pairing client — one outcome per answer', () => {
  it.each([
    ['pending', { status: 'pending', interval: 7 }, { kind: 'pending', interval: 7 }],
    ['expired', { status: 'expired' }, { kind: 'expired' }],
    [
      'approved',
      { status: 'approved', token: 'fai_ing_x' },
      { kind: 'approved', token: 'fai_ing_x' },
    ],
  ])('poll %s', async (_name, body, expected) => {
    const { fetch } = scriptedFetch([{ status: 200, body }])
    expect(await client(fetch).poll(CREATED.deviceCode)).toEqual(expected)
  })

  it.each([
    [422, { error: 'validation_failed' }, 'refused'],
    [404, undefined, 'refused'],
    [429, { error: 'rate_limited', retryAfter: 3 }, 'retry'],
    [500, undefined, 'retry'],
    [503, 'not json', 'retry'],
    [302, undefined, 'retry'],
    [200, CREATED, 'refused'], // the create answers 201, anything else is not the contract
  ] as const)('create HTTP %s → %s', async (status, body, kind) => {
    const { fetch } = scriptedFetch([{ status, body }])
    const outcome = await client(fetch).create(REQUEST)
    expect(outcome.kind).toBe(kind)
    if (status === 429) expect(outcome).toMatchObject({ retryAfterMs: 3000 })
  })

  it('a network failure or a timeout is a retry', async () => {
    const { fetch } = scriptedFetch([new Error('ECONNREFUSED')])
    expect(await client(fetch).create(REQUEST)).toMatchObject({
      kind: 'retry',
      status: null,
      message: expect.stringMatching(/ECONNREFUSED/),
    })
    const slow = createPairingClient({
      endpoint: ENDPOINT,
      timeoutMs: 5,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    })
    expect(await slow.poll(CREATED.deviceCode)).toMatchObject({
      kind: 'retry',
      message: expect.stringMatching(/timeout/),
    })
  })

  it('a server that sends the headers then stalls the body is a timeout, not a hang', async () => {
    const stalled = createPairingClient({
      endpoint: ENDPOINT,
      timeoutMs: 5,
      fetch: async (_url, init) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    expect(await stalled.poll(CREATED.deviceCode)).toMatchObject({
      kind: 'retry',
      status: 200,
      message: expect.stringMatching(/timeout/),
    })
  })

  it('an answer without the contract fields is refused, never half-used', async () => {
    const missing = await client(
      scriptedFetch([{ status: 201, body: { userCode: 'ABCD-2345' } }]).fetch
    ).create(REQUEST)
    expect(missing).toMatchObject({ kind: 'refused', error: 'malformed_answer' })
    const noToken = await client(
      scriptedFetch([{ status: 200, body: { status: 'approved' } }]).fetch
    ).poll(CREATED.deviceCode)
    expect(noToken).toMatchObject({ kind: 'refused', error: 'malformed_answer' })
    const unknownStatus = await client(
      scriptedFetch([{ status: 200, body: { status: 'later' } }]).fetch
    ).poll(CREATED.deviceCode)
    expect(unknownStatus).toMatchObject({ kind: 'refused' })
  })
})
