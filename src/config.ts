import type { PluginConfig, ResolvedConfig } from './types'

export const DEFAULT_ENDPOINT = 'https://fleetai.app/api/instruments/ingest'
export const DEFAULT_PERIOD_SECONDS = 60
export const MIN_PERIOD_SECONDS = 10
export const MAX_PERIOD_SECONDS = 3600
/**
 * The inventory lives next to the ingestion route: `…/instruments/ingest` →
 * `…/instruments/inventory`. Any other path gets `/inventory` appended.
 */
export function inventoryEndpointFor(endpoint: string): string {
  const url = new URL(endpoint)
  url.pathname = url.pathname.replace(/\/ingest\/?$/, '').replace(/\/$/, '') + '/inventory'
  return url.toString()
}

/**
 * The pairing routes live next to the ingestion route too: `…/instruments/ingest`
 * → `…/instruments/pairing` and `…/instruments/pairing/poll`.
 */
export function pairingEndpointFor(endpoint: string): string {
  const url = new URL(endpoint)
  url.pathname = url.pathname.replace(/\/ingest\/?$/, '').replace(/\/$/, '') + '/pairing'
  // The poll URL is derived by path: a query or a fragment would end up in the middle of it.
  url.search = ''
  url.hash = ''
  return url.toString()
}

export const TOKEN_PREFIX = 'fai_ing_'

/** JSON schema rendered by the Signal K admin UI (Plugin Config → FleetAi). */
export const CONFIG_SCHEMA = {
  type: 'object',
  required: ['endpoint'],
  properties: {
    endpoint: {
      type: 'string',
      title: 'FleetAi ingestion endpoint',
      description:
        'Shown in the Instruments tab of your boat (Signal K plugin card). Leave the default for fleetai.app.',
      default: DEFAULT_ENDPOINT,
    },
    token: {
      type: 'string',
      title: 'Ingestion token (optional)',
      description:
        'Leave empty to pair by code: the plugin status shows a code such as ABCD-1234 to enter in FleetAi (boat → Instruments → Signal K plugin), and the token is written here automatically. Or paste a token generated in FleetAi (starts with fai_ing_); regenerating it in FleetAi revokes this one.',
    },
    periodSeconds: {
      type: 'integer',
      title: 'Send period (seconds)',
      description: 'One value per path and per period; minimum 10 s.',
      default: DEFAULT_PERIOD_SECONDS,
      minimum: MIN_PERIOD_SECONDS,
      maximum: MAX_PERIOD_SECONDS,
    },
    paths: {
      type: 'array',
      title: 'Additional paths',
      description:
        'Extra numeric Signal K paths (or wildcards such as electrical.ac.*.voltage) to send on top of the FleetAi catalog. A path FleetAi refuses is dropped for the session.',
      default: [],
      items: { type: 'string' },
    },
    hideSerialNumbers: {
      type: 'boolean',
      title: 'Hide device serial numbers',
      description:
        'The device inventory sent to FleetAi lists your NMEA 2000 devices. When ticked, serial numbers are replaced by a short hash and never leave the boat in clear.',
      default: false,
    },
  },
} as const

export const CONFIG_UI_SCHEMA = {
  token: { 'ui:widget': 'password' },
} as const

export type ConfigResult = { ok: true; config: ResolvedConfig } | { ok: false; error: string }

/** Reads the stored configuration defensively: the admin UI can save partial objects. */
export function resolveConfig(raw: unknown): ConfigResult {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<PluginConfig>

  const endpoint =
    typeof input.endpoint === 'string' && input.endpoint.trim() !== ''
      ? input.endpoint.trim()
      : DEFAULT_ENDPOINT
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return { ok: false, error: `Endpoint is not a valid URL: ${endpoint}` }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, error: `Endpoint must be http(s): ${endpoint}` }
  }

  // No token: the plugin pairs by code and writes the token itself (#1053).
  const trimmed = typeof input.token === 'string' ? input.token.trim() : ''
  const token = trimmed === '' ? null : trimmed
  if (token !== null && !token.startsWith(TOKEN_PREFIX))
    return { ok: false, error: `The token must start with ${TOKEN_PREFIX}.` }

  let periodSeconds = DEFAULT_PERIOD_SECONDS
  if (typeof input.periodSeconds === 'number' && Number.isFinite(input.periodSeconds)) {
    periodSeconds = Math.round(input.periodSeconds)
  }
  periodSeconds = Math.min(MAX_PERIOD_SECONDS, Math.max(MIN_PERIOD_SECONDS, periodSeconds))

  const paths = Array.isArray(input.paths)
    ? input.paths
        .filter((path): path is string => typeof path === 'string' && path.trim() !== '')
        .map((path) => path.trim())
    : []

  return {
    ok: true,
    config: {
      endpoint: url.toString(),
      token,
      periodSeconds,
      paths,
      hideSerialNumbers: input.hideSerialNumbers === true,
      inventoryEndpoint: inventoryEndpointFor(url.toString()),
      pairingEndpoint: pairingEndpointFor(url.toString()),
    },
  }
}
