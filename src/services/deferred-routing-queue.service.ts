import type { Item } from '@root/types/plex.types.js'
import type { FastifyBaseLogger } from 'fastify'
import type { RadarrManagerService } from './radarr-manager.service.js'
import type { SonarrManagerService } from './sonarr-manager.service.js'

export interface DeferredEntry {
  userId: number
  items: Item[]
}

export interface DeferredRoutingCallbacks {
  routeItemsForUser: (userId: number, items: Item[]) => Promise<void>
  onDrained: () => void
}

export interface DeferredRoutingQueueDeps {
  sonarrManager: SonarrManagerService
  radarrManager: RadarrManagerService
  callbacks: DeferredRoutingCallbacks
  signal: AbortSignal
  log: FastifyBaseLogger
}

const HEALTH_CHECK_INTERVAL_MS = 2 * 60 * 1000

/** In memory only, so stop() drops whatever is still queued. */
export class DeferredRoutingQueue {
  private queue: DeferredEntry[] = []
  private healthCheckTimer: NodeJS.Timeout | null = null
  private readonly sonarrManager: SonarrManagerService
  private readonly radarrManager: RadarrManagerService
  private readonly callbacks: DeferredRoutingCallbacks
  private readonly signal: AbortSignal
  private readonly log: FastifyBaseLogger

  constructor(deps: DeferredRoutingQueueDeps) {
    this.sonarrManager = deps.sonarrManager
    this.radarrManager = deps.radarrManager
    this.callbacks = deps.callbacks
    this.signal = deps.signal
    this.log = deps.log
  }

  start(): void {
    if (this.healthCheckTimer || this.signal.aborted) {
      return
    }

    this.healthCheckTimer = setInterval(
      () => this.checkHealthAndDrain(),
      HEALTH_CHECK_INTERVAL_MS,
    )

    this.log.debug('Deferred routing queue started')
  }

  stop(): void {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer)
      this.healthCheckTimer = null
    }

    const queueSize = this.queue.length
    this.queue = []

    if (queueSize > 0) {
      this.log.info(
        { droppedItems: queueSize },
        'Deferred routing queue stopped, items dropped',
      )
    } else {
      this.log.debug('Deferred routing queue stopped')
    }
  }

  enqueue(entry: DeferredEntry): void {
    this.queue.push(entry)
    this.log.info(
      {
        userId: entry.userId,
        itemCount: entry.items.length,
        queueSize: this.queue.length,
      },
      'Queued items for deferred routing',
    )
  }

  getQueueSize(): number {
    return this.queue.length
  }

  private async checkHealthAndDrain(): Promise<void> {
    try {
      if (this.signal.aborted) {
        this.stop()
        return
      }
      if (this.queue.length === 0) {
        return
      }

      this.log.debug(
        { queueSize: this.queue.length },
        'Checking instance health for queue drain',
      )

      const [sonarrHealth, radarrHealth] = await Promise.all([
        this.sonarrManager.checkInstancesHealth(),
        this.radarrManager.checkInstancesHealth(),
      ])

      // An item can route to several instances, so a single unavailable one holds the whole queue
      if (
        sonarrHealth.unavailable.length > 0 ||
        radarrHealth.unavailable.length > 0
      ) {
        this.log.debug(
          {
            queueSize: this.queue.length,
            sonarrUnavailable: sonarrHealth.unavailable,
            radarrUnavailable: radarrHealth.unavailable,
          },
          'Instances still unavailable, keeping queue',
        )
        return
      }

      this.log.debug(
        { queueSize: this.queue.length },
        'All instances healthy, draining deferred queue',
      )

      const toProcess = [...this.queue]
      this.queue = []

      for (const entry of toProcess) {
        // a drain started before stop must not route into the next workflow run
        if (this.signal.aborted) {
          return
        }

        try {
          await this.callbacks.routeItemsForUser(entry.userId, entry.items)
        } catch (error) {
          this.log.warn(
            { userId: entry.userId, error },
            'Deferred routing failed, re-queuing',
          )
          this.queue.push(entry)
        }
      }

      if (this.queue.length === 0) {
        this.log.info('Deferred queue fully drained')
        if (!this.signal.aborted) {
          this.callbacks.onDrained()
        }
      } else {
        this.log.info(
          { remaining: this.queue.length },
          'Deferred queue partially drained, some items re-queued',
        )
      }
    } catch (error) {
      // setInterval ignores the returned promise, so a rejection here would be unhandled
      this.log.error(
        { error, queueSize: this.queue.length },
        'Deferred routing queue health check failed',
      )
    }
  }
}
