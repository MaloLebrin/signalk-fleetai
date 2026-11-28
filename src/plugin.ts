import { join } from 'node:path'
import type { Context, Path, Plugin, ServerAPI, SubscriptionOptions } from '@signalk/server-api'
import { CONFIG_SCHEMA, CONFIG_UI_SCHEMA, resolveConfig } from './config'
import { describeHardware } from './hardware'
import { createInventoryTracker } from './inventory'
import { createInventorySync } from './inventory_sync'
import { createPairingClient } from './pairing_client'
import { createPairingFlow, type PairingFlow } from './pairing_flow'
import { createPairingStateFile, PAIRING_STATE_FILE } from './pairing_state'
import { createRuntime, type Runtime } from './runtime'
import { loadSalt } from './salt'
import { createInventorySender, createSender } from './sender'
import { aisSubscriptions, selfSubscriptions, type SubscriptionEntry } from './subscriptions'
import type { Delta, ResolvedConfig } from './types'

const PLUGIN_ID = 'signalk-fleetai'
const QUEUE_FILE = 'queue.json'
const SALT_FILE = 'inventory-salt'
/** How often the inventory is re-evaluated; the once-a-minute send limit lives in the sync. */
const INVENTORY_CHECK_MS = 15_000
/** Raw NMEA 2000 messages decoded by the server (canboat), used when `sources` lacks metadata. */
const N2K_EVENT = 'N2KAnalyzerOut'

interface EventSource {
  on: (event: string, listener: (message: unknown) => void) => unknown
  removeListener: (event: string, listener: (message: unknown) => void) => unknown
}

/** `ServerAPI` does not type the server's event emitter; use it only when it is really there. */
function eventSource(app: unknown): EventSource | null {
  const candidate = app as Partial<EventSource> | null
  return typeof candidate?.on === 'function' && typeof candidate.removeListener === 'function'
    ? (candidate as EventSource)
    : null
}

/** The server API brands `Path` and `Context`; the catalog works with plain strings. */
function asSubscriptions(entries: SubscriptionEntry[]): SubscriptionOptions[] {
  return entries.map((entry) => ({ ...entry, path: entry.path as Path }) as SubscriptionOptions)
}

// Read at runtime so the version in User-Agent follows package.json.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PACKAGE_VERSION: string = (require('../package.json') as { version: string }).version

type SendingConfig = ResolvedConfig & { token: string }

/**
 * Signal K plugin entry point. **Read-only**: the plugin subscribes to deltas
 * and never writes to the server (`handleMessage` is never called).
 *
 * Without a token in the configuration the plugin first pairs by code
 * (#1053): it shows a code in its status, and once the client enters it in
 * FleetAi the token is saved in the plugin configuration and the readings
 * start flowing, without a restart.
 */
export function createPlugin(app: ServerAPI): Plugin {
  let runtime: Runtime | null = null
  let pairing: PairingFlow | null = null
  let timer: NodeJS.Timeout | null = null
  let inventoryTimer: NodeJS.Timeout | null = null
  let removePgnListener: (() => void) | null = null
  let unsubscribes: Array<() => void> = []
  /** Bumped on every `start`/`stop`, so a late pairing answer never starts a stale run. */
  let generation = 0

  const userAgent = `signalk-fleetai/${PACKAGE_VERSION}`
  const log = {
    debug: (message: string) => app.debug(message),
    error: (message: string) => app.error(message),
  }
  const status = {
    setStatus: (message: string) => app.setPluginStatus(message),
    setError: (message: string) => app.setPluginError(message),
  }
  const pairingStateFile = () =>
    createPairingStateFile(join(app.getDataDirPath(), PAIRING_STATE_FILE), log.error)

  function teardown() {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    if (inventoryTimer !== null) {
      clearInterval(inventoryTimer)
      inventoryTimer = null
    }
    removePgnListener?.()
    removePgnListener = null
    for (const unsubscribe of unsubscribes) {
      try {
        unsubscribe()
      } catch (error) {
        app.debug(`unsubscribe failed: ${String(error)}`)
      }
    }
    unsubscribes = []
  }

  /** Writes the token into the plugin configuration; the server does not restart the plugin. */
  function saveToken(rawConfig: object, token: string): Promise<void> {
    return new Promise((resolve, reject) => {
      app.savePluginOptions({ ...rawConfig, token }, (error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  function startPairing(rawConfig: object, config: ResolvedConfig) {
    const startedIn = generation
    const stateFile = pairingStateFile()
    const previous = stateFile.read()
    if (previous?.step === 'paired') {
      // Typically a Plugin Config form loaded before the pairing and submitted after it.
      app.error(
        `a token had been saved (paired at ${previous.pairedAt ?? 'unknown time'}) but the configuration has none now — it was probably overwritten by a stale Plugin Config form; pairing again`
      )
    }
    const flow = createPairingFlow({
      client: createPairingClient({ endpoint: config.pairingEndpoint, userAgent }),
      request: { ...describeHardware(), pluginVersion: PACKAGE_VERSION },
      stateFile,
      log,
      status,
      onPaired: async (token) => {
        // Saved even after a stop(): FleetAi delivered it once and will not again.
        try {
          await saveToken(rawConfig, token)
          app.debug('token saved in the plugin configuration')
        } catch (error) {
          // The token stays in memory for this run; the box pairs again after a restart.
          app.error(`could not save the token in the plugin configuration: ${String(error)}`)
        }
        if (generation !== startedIn) {
          app.debug('pairing approved after the plugin was stopped: token saved, nothing started')
          return
        }
        pairing = null
        try {
          startSending({ ...config, token })
        } catch (error) {
          teardown()
          runtime = null
          const reason = error instanceof Error ? error.message : 'unknown error'
          app.setPluginError(`Paired, but the plugin could not start sending: ${reason}`)
          app.error(`start after pairing failed: ${reason}`)
        }
      },
    })
    pairing = flow
    app.debug(`started in pairing mode: endpoint=${config.pairingEndpoint}`)
    flow.start()
  }

  function startSending(config: SendingConfig) {
    const selfContext = typeof app.selfContext === 'string' ? app.selfContext : null

    // A token means "paired": keep the state file (read by the local page) in step with it.
    const stateFile = pairingStateFile()
    const previous = stateFile.read()
    if (previous === null || previous.step !== 'paired') {
      const nowIso = new Date().toISOString()
      stateFile.write({
        step: 'paired',
        userCode: null,
        codeIssuedAt: null,
        codeExpiresAt: null,
        pairedAt: previous?.pairedAt ?? nowIso,
        error: null,
        nextAttemptAt: null,
        updatedAt: nowIso,
      })
    }

    const tracker = createInventoryTracker({
      selfContext,
      hideSerialNumbers: config.hideSerialNumbers,
      salt: loadSalt(join(app.getDataDirPath(), SALT_FILE), (message) => app.error(message)),
      readSources: () => app.getPath('sources'),
    })
    const inventorySync = createInventorySync({
      tracker,
      log,
      sender: createInventorySender({
        endpoint: config.inventoryEndpoint,
        token: config.token,
        userAgent,
      }),
    })

    const active: Runtime = createRuntime({
      config,
      inventory: { tracker, sync: inventorySync },
      selfContext,
      queueFilePath: join(app.getDataDirPath(), QUEUE_FILE),
      sender: createSender({
        endpoint: config.endpoint,
        token: config.token,
        userAgent,
      }),
      log,
      status,
      // A late answer of a previous run must not tear down the one running now.
      onFatal: () => {
        if (runtime === active) teardown()
      },
    })
    runtime = active

    const onDelta = (delta: Delta) => active.handleDelta(delta)
    const onError = (error: unknown) => app.error(`subscription error: ${String(error)}`)
    app.subscriptionmanager.subscribe(
      {
        context: 'vessels.self' as Context,
        subscribe: asSubscriptions(selfSubscriptions(config.periodSeconds, config.paths)),
      },
      unsubscribes,
      onError,
      onDelta
    )
    app.subscriptionmanager.subscribe(
      { context: 'vessels.*' as Context, subscribe: asSubscriptions(aisSubscriptions()) },
      unsubscribes,
      onError,
      onDelta
    )

    timer = setInterval(() => {
      void active.tick().catch((error) => app.error(`tick failed: ${String(error)}`))
    }, config.periodSeconds * 1000)
    const events = eventSource(app)
    if (events !== null) {
      const onPgn = (message: unknown) => active.handlePgn(message)
      events.on(N2K_EVENT, onPgn)
      removePgnListener = () => void events.removeListener(N2K_EVENT, onPgn)
    }
    inventoryTimer = setInterval(() => {
      void active
        .syncInventory()
        .catch((error) => app.error(`inventory sync failed: ${String(error)}`))
    }, INVENTORY_CHECK_MS)
    active.refreshStatus()
    app.debug(
      `started: endpoint=${config.endpoint} period=${config.periodSeconds}s queued=${active.state().queued}`
    )
    // Batches left over from a previous run go out right away.
    void active.drain().catch((error) => app.error(`drain failed: ${String(error)}`))
  }

  return {
    id: PLUGIN_ID,
    name: 'FleetAi',
    description: 'Pushes onboard instrument readings and AIS targets to FleetAi.',
    schema: CONFIG_SCHEMA,
    uiSchema: CONFIG_UI_SCHEMA,

    start(rawConfig: object) {
      generation += 1
      const resolved = resolveConfig(rawConfig)
      if (!resolved.ok) {
        app.setPluginError(resolved.error)
        return
      }
      const { config } = resolved
      if (config.token === null) {
        startPairing(rawConfig, config)
        return
      }
      startSending({ ...config, token: config.token })
    },

    stop() {
      generation += 1
      teardown()
      pairing?.stop()
      pairing = null
      runtime?.stop()
      runtime = null
    },
  }
}

export default createPlugin
