import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * `fleetai-pairing.json`, in the plugin's data directory: what the local page
 * of the FleetAi image (#1039) and the console show about the pairing. It
 * carries the **user code only** — never `deviceCode`, never the token.
 */

export const PAIRING_STATE_FILE = 'fleetai-pairing.json'

export type PairingStep = 'pairing' | 'paired' | 'error'
const STEPS: readonly PairingStep[] = ['pairing', 'paired', 'error']

export interface PairingState {
  /** `pairing`: a code is shown; `paired`: the token is saved; `error`: waiting to retry. */
  step: PairingStep
  /** The code to enter in FleetAi (`ABCD-1234`), while `step` is `pairing`. */
  userCode: string | null
  /** When the current code was issued / expires (ISO 8601), while `step` is `pairing`. */
  codeIssuedAt: string | null
  codeExpiresAt: string | null
  /** When the token was obtained (ISO 8601), once `step` is `paired`. */
  pairedAt: string | null
  /** Last failure (readable, no secret), with the time of the next attempt. */
  error: string | null
  nextAttemptAt: string | null
  updatedAt: string
}

export interface PairingStateFile {
  read: () => PairingState | null
  write: (state: PairingState) => void
}

export function createPairingStateFile(
  filePath: string,
  onError: (message: string) => void
): PairingStateFile {
  /** A file that is not ours (hand-edited, truncated…) is ignored rather than trusted. */
  function read(): PairingState | null {
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return null
      const candidate = parsed as Record<string, unknown>
      if (!STEPS.includes(candidate.step as PairingStep)) return null
      const text = (value: unknown) => (typeof value === 'string' ? value : null)
      return {
        step: candidate.step as PairingStep,
        userCode: text(candidate.userCode),
        codeIssuedAt: text(candidate.codeIssuedAt),
        codeExpiresAt: text(candidate.codeExpiresAt),
        pairedAt: text(candidate.pairedAt),
        error: text(candidate.error),
        nextAttemptAt: text(candidate.nextAttemptAt),
        updatedAt: text(candidate.updatedAt) ?? '',
      }
    } catch {
      return null
    }
  }

  function write(state: PairingState) {
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const tmp = `${filePath}.tmp`
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
      renameSync(tmp, filePath)
    } catch (error) {
      onError(`could not write ${filePath}: ${String(error)}`)
    }
  }

  return { read, write }
}
