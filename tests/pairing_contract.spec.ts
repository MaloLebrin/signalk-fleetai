import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describeHardware } from '../src/hardware'
import type { PairingRequest } from '../src/pairing_client'

/**
 * Contract with FleetAi (#1053). `signalk_plugin_pairing.json` is the fixture
 * of `boat-management` (`tests/fixtures/`): `create` is replayed there against
 * `POST /api/instruments/pairing` (`createInstrumentPairingValidator`) and
 * `poll` against `POST /api/instruments/pairing/poll` (whose fixed
 * `deviceCode` must answer `expired`, never `pending`). The rules below restate
 * `app/validators/instruments.ts` and `shared/constants/instruments.ts`; if
 * FleetAi changes the contract, change the fixture and these rules together.
 */

const DEVICE_LABEL_MAX = 80
const HARDWARE_KIND_MAX = 40
const PLUGIN_VERSION_MAX = 40
const DEVICE_CODE_MAX = 128
const DEVICE_CODE_PREFIX = 'fai_pair_'
const PLAIN_TEXT = /^[^\p{Cc}\p{Cf}]*$/u
const SLUG = /^[a-z0-9][a-z0-9_-]*$/
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/
/** The shape of the code the plugin shows: 31-symbol alphabet without 0/O/1/I/L, dash after four. */
export const USER_CODE = /^[A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}$/

/** Returns what `createInstrumentPairingValidator` would refuse (empty = accepted). */
function createViolations(payload: unknown): string[] {
  const problems: string[] = []
  const body = payload as Partial<PairingRequest>
  if (typeof body !== 'object' || body === null) return ['body must be an object']
  const { deviceLabel, hardwareKind, pluginVersion } = body
  if (deviceLabel !== undefined && deviceLabel !== null) {
    if (
      typeof deviceLabel !== 'string' ||
      deviceLabel.trim() === '' ||
      deviceLabel.length > DEVICE_LABEL_MAX ||
      !PLAIN_TEXT.test(deviceLabel)
    )
      problems.push('deviceLabel')
  }
  if (hardwareKind !== undefined && hardwareKind !== null) {
    if (
      typeof hardwareKind !== 'string' ||
      hardwareKind.length > HARDWARE_KIND_MAX ||
      !SLUG.test(hardwareKind)
    )
      problems.push('hardwareKind')
  }
  if (pluginVersion !== undefined && pluginVersion !== null) {
    if (
      typeof pluginVersion !== 'string' ||
      pluginVersion.length > PLUGIN_VERSION_MAX ||
      !VERSION.test(pluginVersion)
    )
      problems.push('pluginVersion')
  }
  return problems
}

/** Returns what `pollInstrumentPairingValidator` would refuse (empty = accepted). */
function pollViolations(payload: unknown): string[] {
  const body = payload as { deviceCode?: unknown }
  const code = body?.deviceCode
  if (typeof code !== 'string' || code.trim() === '' || code.length > DEVICE_CODE_MAX)
    return ['deviceCode']
  return []
}

const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'signalk_plugin_pairing.json'), 'utf8')
) as { create: PairingRequest; poll: { deviceCode: string } }

// eslint-disable-next-line @typescript-eslint/no-require-imports
const PACKAGE_VERSION: string = (require('../package.json') as { version: string }).version

describe('pairing contract — FleetAi fixture (#1053)', () => {
  it('the validator rules accept the fixture (and the rules are faithful)', () => {
    expect(createViolations(fixture.create)).toEqual([])
    expect(createViolations({ ...fixture.create, hardwareKind: 'Raspberry Pi!' })).toEqual([
      'hardwareKind',
    ])
    expect(createViolations({ ...fixture.create, deviceLabel: 'x'.repeat(81) })).toEqual([
      'deviceLabel',
    ])
    expect(createViolations({ ...fixture.create, deviceLabel: 'a\u0000b' })).toEqual([
      'deviceLabel',
    ])
    expect(createViolations({})).toEqual([])

    expect(pollViolations(fixture.poll)).toEqual([])
    // Replayed as is, the fixture's deviceCode is unknown to FleetAi: it must answer `expired`.
    expect(fixture.poll.deviceCode.startsWith(DEVICE_CODE_PREFIX)).toBe(true)
    expect(pollViolations({ deviceCode: 'x'.repeat(500) })).toEqual(['deviceCode'])
    expect(pollViolations({})).toEqual(['deviceCode'])
  })

  it('the request the plugin builds on this machine, and on a Raspberry Pi, is accepted as is', () => {
    const here: PairingRequest = { ...describeHardware(), pluginVersion: PACKAGE_VERSION }
    expect(createViolations(here)).toEqual([])
    expect(createViolations(JSON.parse(JSON.stringify(here)))).toEqual([])
    expect(Object.keys(here).sort()).toEqual(Object.keys(fixture.create).sort())

    const pi: PairingRequest = {
      ...describeHardware({
        hostname: () => 'fleetai-3f2a',
        readFile: () => 'Raspberry Pi 4 Model B Rev 1.4',
        platform: 'linux',
      }),
      pluginVersion: PACKAGE_VERSION,
    }
    expect(createViolations(pi)).toEqual([])
    expect(pi.hardwareKind).toBe(fixture.create.hardwareKind)
    expect(PACKAGE_VERSION).toMatch(VERSION)
  })

  it('the user code format the plugin shows matches what FleetAi issues', () => {
    expect('ABCD-2345').toMatch(USER_CODE)
    expect('ABC0-1234').not.toMatch(USER_CODE) // 0 and 1 are not in the alphabet
    expect('abcd-2345').not.toMatch(USER_CODE)
  })
})
