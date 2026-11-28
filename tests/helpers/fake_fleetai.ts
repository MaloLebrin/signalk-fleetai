import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface ReceivedBatch {
  path: string
  authorization: string | null
  contentType: string | null
  userAgent: string | null
  body: { batchId?: string; sourceId?: unknown; samples?: Array<Record<string, unknown>> }
}

/** A request to `/api/instruments/pairing` or `/api/instruments/pairing/poll`. */
export interface ReceivedPairingRequest {
  path: string
  authorization: string | null
  contentType: string | null
  userAgent: string | null
  body: Record<string, unknown>
}

export type Responder = (
  batch: ReceivedBatch,
  res: ServerResponse
) => { status: number; body?: unknown; headers?: Record<string, string> } | void

/** Server-side state of one pairing, as `instrument_pairings` holds it (codes in clear only here). */
interface FakePairing {
  deviceCode: string
  userCode: string
  approvedToken: string | null
  consumed: boolean
  expired: boolean
}

const USER_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const PAIRING_PATH = '/api/instruments/pairing'
const POLL_PATH = '/api/instruments/pairing/poll'
export const FAKE_PAIRING_INTERVAL = 5
export const FAKE_PAIRING_EXPIRES_IN = 600

function userCode(): string {
  const bytes = randomBytes(8)
  let code = ''
  for (let i = 0; i < 8; i++) {
    code += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length]
    if (i === 3) code += '-'
  }
  return code
}

/**
 * An HTTP endpoint that behaves like FleetAi's instruments API: `POST
 * /api/instruments/ingest` and `/inventory` are scriptable per request; the
 * pairing routes (#1053) follow `InstrumentPairingService` — `pending` until
 * `approve(userCode)` is called, `approved` + token delivered **once**, then
 * `expired`.
 */
export async function startFakeFleetAi(
  responder?: Responder,
  options: { pairingInterval?: number } = {}
) {
  const pairingInterval = options.pairingInterval ?? FAKE_PAIRING_INTERVAL
  const received: ReceivedBatch[] = []
  const pairingRequests: ReceivedPairingRequest[] = []
  const pairings: FakePairing[] = []
  const seen = new Set<string>()
  let respond: Responder = responder ?? (() => ({ status: 200 }))
  let pairingDown: { status: number; body?: unknown; headers?: Record<string, string> } | null =
    null
  let issuedTokens = 0

  function handlePairing(req: IncomingMessage, res: ServerResponse, raw: string) {
    const request: ReceivedPairingRequest = {
      path: req.url ?? '',
      authorization: req.headers.authorization ?? null,
      contentType: req.headers['content-type'] ?? null,
      userAgent: req.headers['user-agent'] ?? null,
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    }
    pairingRequests.push(request)
    const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        ...headers,
      })
      res.end(JSON.stringify(body))
    }
    if (pairingDown !== null) {
      answer(
        pairingDown.status,
        pairingDown.body ?? { error: `http_${pairingDown.status}` },
        pairingDown.headers
      )
      return
    }
    if (request.path === PAIRING_PATH) {
      const pairing: FakePairing = {
        deviceCode: `fai_pair_${randomBytes(32).toString('base64url')}`,
        userCode: userCode(),
        approvedToken: null,
        consumed: false,
        expired: false,
      }
      pairings.push(pairing)
      answer(201, {
        deviceCode: pairing.deviceCode,
        userCode: pairing.userCode,
        expiresIn: FAKE_PAIRING_EXPIRES_IN,
        interval: pairingInterval,
      })
      return
    }
    const deviceCode = request.body.deviceCode
    if (typeof deviceCode !== 'string' || deviceCode === '' || deviceCode.length > 128) {
      answer(422, { error: 'validation_failed' })
      return
    }
    const pairing = pairings.find((p) => p.deviceCode === deviceCode)
    if (!pairing || pairing.consumed || pairing.expired) {
      answer(200, { status: 'expired' })
      return
    }
    if (pairing.approvedToken === null) {
      answer(200, { status: 'pending', interval: pairingInterval })
      return
    }
    pairing.consumed = true
    answer(200, { status: 'approved', token: pairing.approvedToken })
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()))
    req.on('end', () => {
      if (req.url === PAIRING_PATH || req.url === POLL_PATH) {
        handlePairing(req, res, raw)
        return
      }
      const batch: ReceivedBatch = {
        path: req.url ?? '',
        authorization: req.headers.authorization ?? null,
        contentType: req.headers['content-type'] ?? null,
        userAgent: req.headers['user-agent'] ?? null,
        body: raw ? JSON.parse(raw) : {},
      }
      received.push(batch)
      const scripted = respond(batch, res)
      if (scripted === undefined) return
      const headers = { 'content-type': 'application/json', ...(scripted.headers ?? {}) }
      res.writeHead(scripted.status, headers)
      let body = scripted.body
      if (body === undefined && scripted.status === 200) {
        // Idempotent like the real server: a replayed (path, recordedAt) is `ignored`.
        let accepted = 0
        let ignored = 0
        for (const sample of batch.body.samples ?? []) {
          const key = `${sample.path}@${sample.recordedAt}`
          if (seen.has(key)) ignored += 1
          else {
            seen.add(key)
            accepted += 1
          }
        }
        body = { accepted, ignored }
      }
      res.end(body === undefined ? '' : JSON.stringify(body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  return {
    url: `http://127.0.0.1:${port}/api/instruments/ingest`,
    inventoryUrl: `http://127.0.0.1:${port}/api/instruments/inventory`,
    pairingUrl: `http://127.0.0.1:${port}${PAIRING_PATH}`,
    received,
    pairingRequests,
    /** The codes FleetAi issued, newest last (what the admin would read on the box and type in). */
    issuedUserCodes: () => pairings.map((p) => p.userCode),
    /** The admin enters the code in FleetAi: the next poll delivers a fresh token. Returns it. */
    approve(code: string): string {
      const pairing = pairings.find((p) => p.userCode === code && !p.consumed && !p.expired)
      if (!pairing) throw new Error('unknown or used pairing code')
      issuedTokens += 1
      pairing.approvedToken = `fai_ing_paired_${issuedTokens}_${randomBytes(16).toString('hex')}`
      return pairing.approvedToken
    },
    /** The TTL elapsed server-side for that code. */
    expire(code: string) {
      const pairing = pairings.find((p) => p.userCode === code)
      if (pairing) pairing.expired = true
    },
    /** Every pairing route answers this until `pairingDown(null)`. */
    setPairingDown(answer: typeof pairingDown) {
      pairingDown = answer
    },
    setResponder(next: Responder) {
      respond = next
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
