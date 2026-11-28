import { describe, expect, it } from 'vitest'
import { describeHardware, deviceLabelFrom, hardwareKindFrom } from '../src/hardware'

describe('hardware — what the box declares when pairing (#1053)', () => {
  it('uses the hostname as label, printable and at most 80 characters', () => {
    expect(deviceLabelFrom('fleetai-3f2a')).toBe('fleetai-3f2a')
    expect(deviceLabelFrom('  bateau\u0000​  ')).toBe('bateau')
    expect(deviceLabelFrom('x'.repeat(100))).toHaveLength(80)
    // Never cut an emoji (two UTF-16 units) in two at the limit.
    expect(deviceLabelFrom('x'.repeat(79) + '🚤')).toBe('x'.repeat(79))
    expect(deviceLabelFrom('x'.repeat(78) + '🚤')).toBe('x'.repeat(78) + '🚤')
    expect(deviceLabelFrom('\u0001')).toBe('signalk-server')
  })

  it('names a Raspberry Pi from the device tree, else the platform as a slug', () => {
    expect(hardwareKindFrom('Raspberry Pi 4 Model B Rev 1.4', 'linux')).toBe('raspberry_pi')
    expect(hardwareKindFrom(null, 'linux')).toBe('linux')
    expect(hardwareKindFrom('Some board', 'darwin')).toBe('darwin')
    expect(hardwareKindFrom(null, 'win32')).toBe('win32')
    for (const kind of [
      hardwareKindFrom(null, 'linux'),
      hardwareKindFrom('Raspberry Pi 5', 'linux'),
    ]) {
      expect(kind).toMatch(/^[a-z0-9][a-z0-9_-]*$/)
      expect(kind.length).toBeLessThanOrEqual(40)
    }
  })

  it('probes the real machine without throwing, and reads an injected probe', () => {
    const real = describeHardware()
    expect(real.deviceLabel).not.toBe('')
    expect(real.hardwareKind).toMatch(/^[a-z0-9][a-z0-9_-]*$/)

    const pi = describeHardware({
      hostname: () => 'fleetai-3f2a',
      readFile: () => 'Raspberry Pi 4 Model B Rev 1.4\u0000',
      platform: 'linux',
    })
    expect(pi).toEqual({ deviceLabel: 'fleetai-3f2a', hardwareKind: 'raspberry_pi' })
    const noTree = describeHardware({
      hostname: () => 'nas',
      readFile: () => {
        throw new Error('ENOENT')
      },
      platform: 'linux',
    })
    expect(noTree).toEqual({ deviceLabel: 'nas', hardwareKind: 'linux' })
  })
})
