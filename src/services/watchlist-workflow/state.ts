import type { Config } from '@root/types/config.types.js'
import type {
  EtagUserInfo,
  FriendChangesResult,
  UserMapEntry,
} from '@root/types/plex.types.js'
import type { DeferredRoutingQueue } from '@services/deferred-routing-queue.service.js'
import type { RssFeedCacheManager } from '@services/plex-watchlist/cache/rss-feed-cache.js'
import { EtagPoller } from '@services/plex-watchlist/etag/etag-poller.js'
import type { FastifyBaseLogger } from 'fastify'
import {
  updatePlexUuidCache as buildPlexUuidCache,
  lookupUserByUuid as lookupUserByUuidInCache,
} from './cache/uuid-cache.js'
import type { WorkflowDeps } from './types.js'

const STATUS_SYNC_DEBOUNCE_MS = 60 * 1000

export type WorkflowStatus = 'stopped' | 'running' | 'starting' | 'stopping'

export class WorkflowState {
  status: WorkflowStatus = 'stopped'
  /** Why the latest start fell back to stopped, cleared when the next start begins. */
  lastError: string | null = null
  initialized = false
  rssMode = false
  isEtagFallbackActive = false
  isReconciling = false
  lastSuccessfulSyncTime = Date.now()
  etagPoller: EtagPoller | null = null
  rssFeedCache: RssFeedCacheManager | null = null
  deferredRoutingQueue: DeferredRoutingQueue | null = null
  plexUuidCache: Map<string, UserMapEntry> = new Map()
  /** Friends an author lookup added, by watchlistId, kept until their own sync or a full sync finishes. */
  newFriends: Map<string, EtagUserInfo> = new Map()
  rssCheckInterval: NodeJS.Timeout | null = null
  statusSyncDebounceTimer: NodeJS.Timeout | null = null
  reconciliationTimer: NodeJS.Timeout | null = null

  private runController: AbortController | null = null

  // a fresh state is aborted until beginRun opens a run
  get signal(): AbortSignal {
    return this.runController?.signal ?? AbortSignal.abort()
  }

  beginRun(): void {
    this.runController?.abort()
    this.runController = new AbortController()
  }

  endRun(): void {
    this.runController?.abort()
    this.runController = null
  }

  clearReconciliationTimer(): void {
    if (this.reconciliationTimer) {
      clearTimeout(this.reconciliationTimer)
      this.reconciliationTimer = null
    }
  }

  ensureEtagPoller(
    getConfig: () => Config,
    logger: FastifyBaseLogger,
  ): EtagPoller {
    if (!this.etagPoller) {
      this.etagPoller = new EtagPoller(getConfig, logger)
    }
    return this.etagPoller
  }

  updatePlexUuidCache(
    friendChanges: Pick<FriendChangesResult, 'userMap' | 'complete'>,
    logger: FastifyBaseLogger,
  ): void {
    this.plexUuidCache = buildPlexUuidCache(
      this.plexUuidCache,
      friendChanges,
      logger,
    )
  }

  /** Null means the author is not a friend, and it throws when Plex could not confirm that. */
  async lookupUserByUuid(
    uuid: string,
    deps: Pick<WorkflowDeps, 'logger' | 'plexService'>,
  ): Promise<number | null> {
    const result = await lookupUserByUuidInCache(uuid, this.plexUuidCache, deps)
    this.plexUuidCache = result.cache
    for (const friend of result.added) {
      if (friend.watchlistId) this.newFriends.set(friend.watchlistId, friend)
    }
    if (result.userId === null && !result.complete) {
      throw new Error(
        `Could not look up RSS author ${uuid}, the Plex friend check was incomplete`,
      )
    }
    return result.userId
  }

  scheduleDebouncedStatusSync(
    deps: Pick<WorkflowDeps, 'logger' | 'statusService'>,
  ): void {
    const { signal } = this
    if (signal.aborted) return

    if (this.statusSyncDebounceTimer) {
      clearTimeout(this.statusSyncDebounceTimer)
      deps.logger.debug('Reset status sync debounce timer')
    }

    this.statusSyncDebounceTimer = setTimeout(async () => {
      this.statusSyncDebounceTimer = null
      if (signal.aborted) return
      try {
        deps.logger.debug('Debounced status sync triggered')
        const { shows: showUpdates, movies: movieUpdates } =
          await deps.statusService.syncAllStatuses()
        deps.logger.info(
          `Status sync completed: ${showUpdates} show updates, ${movieUpdates} movie updates`,
        )
      } catch (error) {
        deps.logger.warn(
          { error },
          'Error in debounced status sync (non-fatal)',
        )
      }
    }, STATUS_SYNC_DEBOUNCE_MS)

    deps.logger.debug(
      { delayMs: STATUS_SYNC_DEBOUNCE_MS },
      'Scheduled debounced status sync',
    )
  }
}
