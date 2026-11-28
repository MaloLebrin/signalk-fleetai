import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPlugin as plugin } from '../src/plugin'
import { createFakeApp } from './helpers/fake_app'
import { startFakeFleetAi } from './helpers/fake_fleetai'
import { BOAT_DELTAS, sourcesTree } from './helpers/inventory'
import { aisDelta, selfDelta } from './helpers/runtime'
import type { Plugin, ServerAPI } from '@signalk/server-api'

/**
 * End to end: the real plugin entry point, a fake Signal K `app`, and a real
 * HTTP endpoint that mimics `POST /api/instruments/ingest`. Timers are driven
 * by the plugin itself (`periodSeconds` is clamped to 10 s, so we flush by
 * stopping the plugin and starting it again).
 */

const SELF = 'vessels.urn:mrn:imo:mmsi:227000001'

async function flushPromises() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('integration — plugin against a fake FleetAi endpoint', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!()
  })

  it('subscribes read-only, queues on stop, and pushes the batch with the token on the next start', async () => {
    const fleetai = await startFakeFleetAi()
    cleanups.push(fleetai.close)
    const fake = createFakeApp(SELF)
    const instance: Plugin = plugin(fake.app as unknown as ServerAPI)
    expect(instance.id).toBe('signalk-fleetai')
    expect(instance.schema).toMatchObject({
      properties: { endpoint: {}, token: {}, periodSeconds: {}, paths: {} },
    })

    instance.start(
      { endpoint: fleetai.url, token: 'fai_ing_integration', periodSeconds: 60 },
      () => {}
    )
    cleanups.push(() => void instance.stop())
    expect(fake.subscriptions.map((s) => s.command.context)).toEqual(['vessels.self', 'vessels.*'])
    expect(fake.errors).toEqual([])
    expect(fake.statuses.at(-1)).toBe('Collecting readings')

    fake.emit(selfDelta('navigation.speedOverGround', 3.25, SELF))
    fake.emit(selfDelta('propulsion.port.revolutions', 41.6667, SELF))
    fake.emit(selfDelta('navigation.position', { latitude: 43.29, longitude: 5.37 }, SELF))
    fake.emit(selfDelta('design.length', 12, SELF))
    fake.emit(
      aisDelta('244630000', [
        { path: 'navigation.position', value: { latitude: 43.3, longitude: 5.4 } },
        { path: 'navigation.speedOverGround', value: 3.5 },
      ])
    )
    // The vessel itself also shows up under `vessels.*`: it must not become an AIS target.
    fake.emit({
      context: SELF,
      updates: [
        { values: [{ path: 'navigation.position', value: { latitude: 43.29, longitude: 5.37 } }] },
      ],
    })

    // Stop: windows are force-closed and persisted, nothing is sent.
    await instance.stop()
    expect(fleetai.received).toHaveLength(0)
    expect(existsSync(join(fake.dataDir, 'queue.json'))).toBe(true)
    expect(fake.unsubscribedCount()).toBe(2)

    // Next start drains the queue right away.
    instance.start(
      { endpoint: fleetai.url, token: 'fai_ing_integration', periodSeconds: 60 },
      () => {}
    )
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(fleetai.received).toHaveLength(1)
    const request = fleetai.received[0]!
    expect(request.authorization).toBe('Bearer fai_ing_integration')
    expect(request.contentType).toBe('application/json')
    expect(request.userAgent).toMatch(/^signalk-fleetai\/\d+\.\d+\.\d+/)
    expect(request.body.batchId).toMatch(/^[0-9a-f-]{36}$/)
    expect(request.body.sourceId).toBeUndefined()
    const paths = request.body.samples!.map((s) => s.path).sort()
    expect(paths).toEqual([
      'ais.244630000',
      'navigation.position',
      'navigation.speedOverGround',
      'propulsion.port.revolutions',
    ])
    expect(request.body.samples!.find((s) => s.path === 'ais.244630000')!.valueJson).toMatchObject({
      latitude: 43.3,
      longitude: 5.4,
      sogMs: 3.5,
    })
    expect(
      request.body.samples!.every((s) =>
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(String(s.recordedAt))
      )
    ).toBe(true)
    expect(fake.statuses.at(-1)).toBe('Last batch accepted just now')
  })

  it('a revoked token puts the plugin in error without looping', async () => {
    const fleetai = await startFakeFleetAi(() => ({
      status: 401,
      body: { error: 'unauthorized' },
      headers: { 'www-authenticate': 'Bearer' },
    }))
    cleanups.push(fleetai.close)
    const fake = createFakeApp(SELF)
    const instance = plugin(fake.app as unknown as ServerAPI)
    instance.start({ endpoint: fleetai.url, token: 'fai_ing_revoked' }, () => {})
    cleanups.push(() => void instance.stop())
    fake.emit(selfDelta('navigation.log', 1000, SELF))
    await instance.stop()

    instance.start({ endpoint: fleetai.url, token: 'fai_ing_revoked' }, () => {})
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(fleetai.received).toHaveLength(1)
    expect(fake.errors.at(-1)).toMatch(/^Token rejected/)
    expect(fake.unsubscribedCount()).toBe(4) // the fatal answer unsubscribed the second run too

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(fleetai.received).toHaveLength(1)
  })

  describe('device inventory', () => {
    afterEach(() => vi.useRealTimers())

    it('posts the inventory to /inventory with the token, then only on change', async () => {
      const fleetai = await startFakeFleetAi((batch) =>
        batch.path.endsWith('/inventory')
          ? { status: 201, body: { created: 4, updated: 0, gone: 0 } }
          : { status: 200 }
      )
      cleanups.push(fleetai.close)
      const fake = createFakeApp(SELF, sourcesTree())
      const instance = plugin(fake.app as unknown as ServerAPI)
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
      instance.start(
        { endpoint: fleetai.url, token: 'fai_ing_inv', hideSerialNumbers: true },
        () => {}
      )
      cleanups.push(() => void instance.stop())
      for (const delta of BOAT_DELTAS) fake.emit(delta)

      await vi.advanceTimersByTimeAsync(15_000)
      await vi.waitFor(() => expect(fleetai.received).toHaveLength(1))
      const request = fleetai.received[0]!
      expect(request.path).toBe('/api/instruments/inventory')
      expect(request.authorization).toBe('Bearer fai_ing_inv')
      expect(request.userAgent).toMatch(/^signalk-fleetai\//)
      const devices = (request.body as unknown as { devices: Array<Record<string, unknown>> })
        .devices
      expect(devices).toHaveLength(4)
      expect(JSON.stringify(devices)).not.toContain('SN-0042') // "hide" is on
      expect(devices.find((d) => d.address === 12)!.serialNumber).toMatch(/^h:[0-9a-f]{8}$/)

      // Nothing changed: the next checks stay silent.
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(fleetai.received.filter((r) => r.path.endsWith('/inventory'))).toHaveLength(1)

      // A new path on a known device: re-announced.
      fake.emit({
        context: SELF,
        updates: [
          {
            $source: 'can0.34',
            values: [{ path: 'electrical.batteries.house.current', value: 4 }],
          },
        ],
      })
      await vi.advanceTimersByTimeAsync(15_000)
      await vi.waitFor(() =>
        expect(fleetai.received.filter((r) => r.path.endsWith('/inventory'))).toHaveLength(2)
      )
    })

    it('falls back on PGN 126996 / 60928 when sources has no metadata, and stops listening on stop', async () => {
      const fleetai = await startFakeFleetAi(() => ({ status: 201, body: {} }))
      cleanups.push(fleetai.close)
      const fake = createFakeApp(SELF, { can0: { type: 'NMEA2000' } })
      const instance = plugin(fake.app as unknown as ServerAPI)
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
      instance.start({ endpoint: fleetai.url, token: 'fai_ing_inv' }, () => {})
      expect(fake.pgnListenerCount()).toBe(1)

      fake.emit({
        context: SELF,
        updates: [
          { $source: 'can0.41', values: [{ path: 'tanks.fuel.0.currentLevel', value: 0.5 }] },
        ],
      })
      fake.emitPgn({ pgn: 126996, src: 41, fields: { 'Model ID': 'TLM100' } })
      fake.emitPgn({ pgn: 60928, src: 41, fields: { 'Manufacturer Code': 'Maretron' } })
      await vi.advanceTimersByTimeAsync(15_000)
      await vi.waitFor(() => expect(fleetai.received).toHaveLength(1))
      expect(fleetai.received[0]!.body).toMatchObject({
        devices: [
          {
            label: 'Maretron TLM100',
            model: 'TLM100',
            address: 41,
            paths: ['tanks.fuel.0.currentLevel'],
          },
        ],
      })

      await instance.stop()
      expect(fake.pgnListenerCount()).toBe(0)
    })

    it('an inventory refused by FleetAi (404, 403, 409…) switches only the inventory off: readings keep flowing', async () => {
      const fleetai = await startFakeFleetAi((batch) =>
        batch.path.endsWith('/inventory')
          ? { status: 404, body: { error: 'source_not_found' } }
          : { status: 200 }
      )
      cleanups.push(fleetai.close)
      const fake = createFakeApp(SELF, sourcesTree())
      const instance = plugin(fake.app as unknown as ServerAPI)
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
      instance.start({ endpoint: fleetai.url, token: 'fai_ing_x', periodSeconds: 60 }, () => {})
      cleanups.push(() => void instance.stop())
      fake.emit(BOAT_DELTAS[0]!)

      await vi.advanceTimersByTimeAsync(15_000)
      await vi.waitFor(() =>
        expect(fake.logs.some((line) => line.includes('Device inventory disabled'))).toBe(true)
      )
      expect(fake.errors).toEqual([]) // not a plugin error: the readings are fine
      expect(fake.unsubscribedCount()).toBe(0) // still subscribed

      fake.emit(selfDelta('navigation.log', 1000, SELF))
      await vi.advanceTimersByTimeAsync(120_000)
      await vi.waitFor(() =>
        expect(fleetai.received.filter((r) => r.path.endsWith('/ingest')).length).toBeGreaterThan(0)
      )
      // One inventory request, then silence for the rest of the session.
      await vi.advanceTimersByTimeAsync(20 * 60_000)
      expect(fleetai.received.filter((r) => r.path.endsWith('/inventory'))).toHaveLength(1)
      expect(fake.errors).toEqual([])
    })
  })

  it('refuses a malformed token and says so', () => {
    const fake = createFakeApp(SELF)
    const instance = plugin(fake.app as unknown as ServerAPI)
    instance.start(
      { endpoint: 'https://fleetai.app/api/instruments/ingest', token: 'nope' },
      () => {}
    )
    expect(fake.errors[0]).toMatch(/fai_ing_/)
    expect(fake.subscriptions).toHaveLength(0)
  })

  describe('pairing by code (#1053)', () => {
    const PAIRING_CODE =
      /^Pairing code: ([A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}) — enter it in FleetAi/
    const stateFileOf = (fake: ReturnType<typeof createFakeApp>) =>
      readFileSync(join(fake.dataDir, 'fleetai-pairing.json'), 'utf8')
    type FakeFleetAi = Awaited<ReturnType<typeof startFakeFleetAi>>
    const polls = (fleetai: FakeFleetAi) =>
      fleetai.pairingRequests.filter((r) => r.path.endsWith('/poll'))
    const creations = (fleetai: FakeFleetAi) =>
      fleetai.pairingRequests.filter((r) => !r.path.endsWith('/poll'))
    /** Real timers (a real HTTP server is involved): wait for a condition instead of sleeping a fixed time. */
    async function waitFor(condition: () => boolean, what: string, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs
      while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

    it('without a token: asks for a code, shows it, saves the token once approved and starts sending — no restart', async () => {
      const fleetai = await startFakeFleetAi(undefined, { pairingInterval: 1 })
      cleanups.push(fleetai.close)
      const fake = createFakeApp(SELF)
      const instance = plugin(fake.app as unknown as ServerAPI)
      const rawConfig = { endpoint: fleetai.url, periodSeconds: 60, hideSerialNumbers: true }
      instance.start(rawConfig, () => {})
      cleanups.push(() => void instance.stop())
      await waitFor(() => fake.statuses.some((s) => PAIRING_CODE.test(s)), 'the pairing code')

      // The creation request: declared fields, no Authorization, version from package.json.
      expect(creations(fleetai)).toHaveLength(1)
      const creation = creations(fleetai)[0]!
      expect(creation.path).toBe('/api/instruments/pairing')
      expect(creation.authorization).toBeNull()
      expect(creation.userAgent).toMatch(/^signalk-fleetai\/\d+\.\d+\.\d+/)
      expect(creation.body).toEqual({
        deviceLabel: expect.any(String),
        hardwareKind: expect.stringMatching(/^[a-z0-9][a-z0-9_-]*$/),
        pluginVersion: expect.stringMatching(/^\d+\.\d+\.\d+/),
      })
      expect(fake.subscriptions).toHaveLength(0)
      expect(fleetai.received).toHaveLength(0)

      // The code is shown in the status and in the state file; the device code is in neither.
      const [, userCode] = fake.statuses.at(-1)!.match(PAIRING_CODE) ?? []
      expect(userCode).toBe(fleetai.issuedUserCodes()[0])
      const pairingState = JSON.parse(stateFileOf(fake))
      expect(pairingState).toMatchObject({ step: 'pairing', userCode, pairedAt: null })
      expect(stateFileOf(fake)).not.toContain('fai_pair_')

      // Pending until the admin enters the code in FleetAi; then the next poll delivers the token.
      await waitFor(() => polls(fleetai).length >= 1, 'a first poll')
      expect(fake.subscriptions).toHaveLength(0)
      const token = fleetai.approve(userCode!)
      await waitFor(() => fake.subscriptions.length === 2, 'the sending run to start')

      expect(fake.pluginOptions.configuration).toEqual({ ...rawConfig, token })
      expect(fake.subscriptions.map((s) => s.command.context)).toEqual([
        'vessels.self',
        'vessels.*',
      ])
      expect(fake.statuses.at(-1)).toBe('Collecting readings')
      expect(JSON.parse(stateFileOf(fake))).toMatchObject({
        step: 'paired',
        userCode: null,
        pairedAt: expect.any(String),
      })

      // The readings now go out with the token FleetAi delivered (stop flushes, the next start drains).
      fake.emit(selfDelta('navigation.speedOverGround', 3.25, SELF))
      await instance.stop()
      instance.start(fake.pluginOptions.configuration, () => {})
      await waitFor(() => fleetai.received.length === 1, 'the first batch')
      expect(fleetai.received[0]!.authorization).toBe(`Bearer ${token}`)
      // A configured token means no pairing at all on that start.
      expect(creations(fleetai)).toHaveLength(1)

      // No secret anywhere the server or the local page can read.
      const deviceCode = polls(fleetai)[0]!.body.deviceCode as string
      expect(deviceCode).toMatch(/^fai_pair_/)
      const visible = JSON.stringify({
        statuses: fake.statuses,
        errors: fake.errors,
        logs: fake.logs,
        state: stateFileOf(fake),
      })
      expect(visible).not.toContain(deviceCode)
      expect(visible).not.toContain(token)
      expect(visible).not.toContain('fai_ing_')
      expect(visible).not.toContain('fai_pair_')
    })

    it('an expired code is replaced by a new one, and a stop ends the polling', async () => {
      const fleetai = await startFakeFleetAi(undefined, { pairingInterval: 1 })
      cleanups.push(fleetai.close)
      const fake = createFakeApp(SELF)
      const instance = plugin(fake.app as unknown as ServerAPI)
      instance.start({ endpoint: fleetai.url }, () => {})
      cleanups.push(() => void instance.stop())
      await waitFor(() => fleetai.issuedUserCodes().length === 1, 'the first code')
      const first = fleetai.issuedUserCodes()[0]!
      // Server-side TTL elapsed (the plugin's 30 s "early expiry" guard looks at its own clock: back-off).
      fleetai.expire(first)
      await waitFor(
        () => fake.statuses.at(-1) === 'Pairing code expired — requesting a new one',
        'the expiry to be noticed'
      )
      expect(polls(fleetai)).toHaveLength(1)
      expect(JSON.parse(stateFileOf(fake))).toMatchObject({ step: 'error', userCode: null })

      await instance.stop()
      const requests = fleetai.pairingRequests.length
      await sleep(1_200)
      expect(fleetai.pairingRequests).toHaveLength(requests)
    })

    it('a token in the configuration disables pairing and marks the state file paired', async () => {
      const fleetai = await startFakeFleetAi()
      cleanups.push(fleetai.close)
      const fake = createFakeApp(SELF)
      const instance = plugin(fake.app as unknown as ServerAPI)
      instance.start({ endpoint: fleetai.url, token: 'fai_ing_manual' }, () => {})
      cleanups.push(() => void instance.stop())
      await sleep(100)
      expect(fleetai.pairingRequests).toHaveLength(0)
      expect(fake.subscriptions).toHaveLength(2)
      expect(JSON.parse(stateFileOf(fake))).toMatchObject({ step: 'paired', userCode: null })
      expect(stateFileOf(fake)).not.toContain('fai_ing_manual')
    })

    it('a paired state file but no token in the configuration: pairs again and says why', async () => {
      const fleetai = await startFakeFleetAi(undefined, { pairingInterval: 1 })
      cleanups.push(fleetai.close)
      const fake = createFakeApp(SELF)
      const instance = plugin(fake.app as unknown as ServerAPI)
      instance.start({ endpoint: fleetai.url, token: 'fai_ing_manual' }, () => {})
      await instance.stop()
      expect(JSON.parse(stateFileOf(fake))).toMatchObject({ step: 'paired' })

      // A stale Plugin Config form saved an empty token over the paired one.
      instance.start({ endpoint: fleetai.url, token: '' }, () => {})
      cleanups.push(() => void instance.stop())
      await waitFor(() => fake.statuses.some((s) => PAIRING_CODE.test(s)), 'a new pairing code')
      expect(fake.logs.some((l) => /stale Plugin Config form/.test(l))).toBe(true)
      expect(JSON.parse(stateFileOf(fake))).toMatchObject({ step: 'pairing' })
    })

    it('when the configuration cannot be saved, the run still sends with the token in memory', async () => {
      const fleetai = await startFakeFleetAi(undefined, { pairingInterval: 1 })
      cleanups.push(fleetai.close)
      const fake = createFakeApp(SELF)
      fake.failSaves(new Error('EACCES: read-only plugin-config-data'))
      const instance = plugin(fake.app as unknown as ServerAPI)
      instance.start({ endpoint: fleetai.url }, () => {})
      cleanups.push(() => void instance.stop())
      await waitFor(() => fleetai.issuedUserCodes().length === 1, 'the code')
      const token = fleetai.approve(fleetai.issuedUserCodes()[0]!)
      await waitFor(() => fake.subscriptions.length === 2, 'the sending run to start')

      expect(fake.pluginOptions.configuration).toEqual({})
      const saveError = fake.logs.find((l) => /could not save the token/.test(l))
      expect(saveError).toMatch(/EACCES/)
      expect(saveError).not.toContain(token)
    })

    it('stopped while the token is being saved: the token is kept, the stale run never starts', async () => {
      const fleetai = await startFakeFleetAi(undefined, { pairingInterval: 1 })
      cleanups.push(fleetai.close)
      const fake = createFakeApp(SELF)
      fake.delaySaves(300)
      const instance = plugin(fake.app as unknown as ServerAPI)
      instance.start({ endpoint: fleetai.url, periodSeconds: 60 }, () => {})
      cleanups.push(() => void instance.stop())
      await waitFor(() => fleetai.issuedUserCodes().length === 1, 'the code')
      const token = fleetai.approve(fleetai.issuedUserCodes()[0]!)
      await waitFor(() => fake.logs.some((l) => /pairing approved/.test(l)), 'the approval')

      // The admin disables the plugin, then enables it with a token pasted by hand.
      await instance.stop()
      instance.start({ endpoint: fleetai.url, token: 'fai_ing_manual' }, () => {})
      await waitFor(
        () => fake.logs.some((l) => /approved after the plugin was stopped/.test(l)),
        'the late save'
      )
      // FleetAi delivered that token once: it is written, but only the manual run is running.
      expect(fake.pluginOptions.configuration).toMatchObject({ token })
      expect(fake.subscriptions).toHaveLength(2)
      expect(fake.statuses.at(-1)).toBe('Collecting readings')
    })

    it('paired but the sending run cannot start: explicit error, nothing left running', async () => {
      const fleetai = await startFakeFleetAi(undefined, { pairingInterval: 1 })
      cleanups.push(fleetai.close)
      const fake = createFakeApp(SELF)
      fake.failSubscribe(new Error('subscription manager unavailable'))
      const instance = plugin(fake.app as unknown as ServerAPI)
      instance.start({ endpoint: fleetai.url }, () => {})
      cleanups.push(() => void instance.stop())
      await waitFor(() => fleetai.issuedUserCodes().length === 1, 'the code')
      const token = fleetai.approve(fleetai.issuedUserCodes()[0]!)
      await waitFor(() => fake.errors.length > 0, 'the error')

      expect(fake.errors.at(-1)).toBe(
        'Paired, but the plugin could not start sending: subscription manager unavailable'
      )
      expect(fake.pluginOptions.configuration).toMatchObject({ token })
      expect(JSON.stringify(fake.logs)).not.toContain(token)
      // The state file still says paired: the token is in the configuration for the next start.
      expect(JSON.parse(stateFileOf(fake))).toMatchObject({ step: 'paired' })
    })
  })
})
