import { describe, expect, it } from 'vitest'
import {
  CONFIG_SCHEMA,
  DEFAULT_ENDPOINT,
  inventoryEndpointFor,
  pairingEndpointFor,
  resolveConfig,
} from '../src/config'

describe('config — what the install script and the admin UI write', () => {
  it('reads the install-script file shape and applies defaults', () => {
    const result = resolveConfig({
      endpoint: 'https://fleetai.app/api/instruments/ingest',
      token: 'fai_ing_abc',
      periodSeconds: 60,
    })
    expect(result).toEqual({
      ok: true,
      config: {
        endpoint: 'https://fleetai.app/api/instruments/ingest',
        token: 'fai_ing_abc',
        periodSeconds: 60,
        paths: [],
        hideSerialNumbers: false,
        inventoryEndpoint: 'https://fleetai.app/api/instruments/inventory',
        pairingEndpoint: 'https://fleetai.app/api/instruments/pairing',
      },
    })
    expect(resolveConfig({ token: 'fai_ing_abc' })).toMatchObject({
      ok: true,
      config: { endpoint: DEFAULT_ENDPOINT, periodSeconds: 60 },
    })
    expect(CONFIG_SCHEMA.properties.endpoint.default).toBe(DEFAULT_ENDPOINT)
    expect(CONFIG_SCHEMA.properties.periodSeconds.minimum).toBe(10)
  })

  it('derives the inventory endpoint from the ingestion endpoint', () => {
    expect(inventoryEndpointFor('https://fleetai.app/api/instruments/ingest')).toBe(
      'https://fleetai.app/api/instruments/inventory'
    )
    expect(inventoryEndpointFor('https://self.example/api/instruments/ingest/')).toBe(
      'https://self.example/api/instruments/inventory'
    )
    expect(inventoryEndpointFor('http://10.0.0.5:3333/api/instruments/ingest')).toBe(
      'http://10.0.0.5:3333/api/instruments/inventory'
    )
    expect(inventoryEndpointFor('https://proxy.example/fleetai')).toBe(
      'https://proxy.example/fleetai/inventory'
    )
  })

  it('reads the "hide serial numbers" option (off unless explicitly true)', () => {
    expect(resolveConfig({ token: 'fai_ing_abc', hideSerialNumbers: true })).toMatchObject({
      config: { hideSerialNumbers: true },
    })
    expect(resolveConfig({ token: 'fai_ing_abc', hideSerialNumbers: 'yes' })).toMatchObject({
      config: { hideSerialNumbers: false },
    })
    expect(CONFIG_SCHEMA.properties.hideSerialNumbers.default).toBe(false)
  })

  it('clamps the period and trims the extra paths', () => {
    expect(resolveConfig({ token: 'fai_ing_abc', periodSeconds: 3 })).toMatchObject({
      ok: true,
      config: { periodSeconds: 10 },
    })
    expect(resolveConfig({ token: 'fai_ing_abc', periodSeconds: 99999 })).toMatchObject({
      ok: true,
      config: { periodSeconds: 3600 },
    })
    expect(
      resolveConfig({ token: 'fai_ing_abc', paths: [' steering.rudderAngle ', '', 3] })
    ).toMatchObject({ ok: true, config: { paths: ['steering.rudderAngle'] } })
  })

  it('without a token the plugin pairs by code: token null, pairing endpoint derived (#1053)', () => {
    expect(resolveConfig({})).toMatchObject({
      ok: true,
      config: { token: null, pairingEndpoint: 'https://fleetai.app/api/instruments/pairing' },
    })
    expect(resolveConfig({ token: '   ' })).toMatchObject({ ok: true, config: { token: null } })
    expect(pairingEndpointFor('http://10.0.0.5:3333/api/instruments/ingest')).toBe(
      'http://10.0.0.5:3333/api/instruments/pairing'
    )
    expect(pairingEndpointFor('https://proxy.example/fleetai/')).toBe(
      'https://proxy.example/fleetai/pairing'
    )
    // A query or fragment would land in the middle of the poll URL: dropped.
    expect(pairingEndpointFor('https://proxy.example/fleetai/ingest?x=1#y')).toBe(
      'https://proxy.example/fleetai/pairing'
    )
    // The admin UI no longer requires the token, and says what an empty field means.
    expect(CONFIG_SCHEMA.required).toEqual(['endpoint'])
    expect(CONFIG_SCHEMA.properties.token.description).toMatch(/pair by code/)
  })

  it('refuses a malformed token and a bad endpoint, with a readable reason', () => {
    expect(resolveConfig({ token: 'abc' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/fai_ing_/),
    })
    expect(resolveConfig({ token: 'fai_ing_abc', endpoint: 'not a url' })).toMatchObject({
      ok: false,
    })
    expect(resolveConfig({ token: 'fai_ing_abc', endpoint: 'ftp://x' })).toMatchObject({
      ok: false,
    })
    // An empty or absent configuration is the fresh-install case: pairing mode with the defaults.
    expect(resolveConfig(null)).toMatchObject({ ok: true, config: { token: null } })
  })
})
