import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'

/**
 * What the box declares when it asks FleetAi for a pairing code: a label the
 * client recognises in the Instruments tab and the kind of hardware. Both are
 * bounded the way FleetAi validates them (`deviceLabel` ≤ 80 printable
 * characters, `hardwareKind` a slug ≤ 40).
 */

export const DEVICE_LABEL_MAX_LENGTH = 80
export const HARDWARE_KIND_MAX_LENGTH = 40
const DEFAULT_LABEL = 'signalk-server'
/** Where Linux exposes the board name (`Raspberry Pi 4 Model B Rev 1.4`). */
const DEVICE_TREE_MODEL = '/proc/device-tree/model'

export interface HardwareProbe {
  hostname?: () => string
  readFile?: (path: string) => string
  platform?: NodeJS.Platform
}

/** Printable, trimmed, at most 80 characters; `signalk-server` when nothing usable is left. */
export function deviceLabelFrom(raw: string): string {
  let cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .slice(0, DEVICE_LABEL_MAX_LENGTH)
  // FleetAi counts UTF-16 units like `.length`; just never cut an emoji in two.
  const last = cleaned.charCodeAt(cleaned.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cleaned = cleaned.slice(0, -1)
  return cleaned === '' ? DEFAULT_LABEL : cleaned
}

export function hardwareKindFrom(model: string | null, platform: NodeJS.Platform): string {
  if (model !== null && /raspberry pi/i.test(model)) return 'raspberry_pi'
  const slug = platform.toLowerCase().replace(/[^a-z0-9_-]/g, '_')
  return (/^[a-z0-9]/.test(slug) ? slug : `os_${slug}`).slice(0, HARDWARE_KIND_MAX_LENGTH)
}

export function describeHardware(probe: HardwareProbe = {}) {
  const readFile = probe.readFile ?? ((path: string) => readFileSync(path, 'utf8'))
  let model: string | null = null
  try {
    model = readFile(DEVICE_TREE_MODEL).replace(/\0/g, '').trim() || null
  } catch {
    model = null
  }
  return {
    deviceLabel: deviceLabelFrom((probe.hostname ?? hostname)()),
    hardwareKind: hardwareKindFrom(model, probe.platform ?? process.platform),
  }
}
