import type {
  EtagUserInfo,
  Friend,
  FriendChangesResult,
  Item,
} from '@root/types/plex.types.js'
import { getOthersWatchlist } from '@services/plex-watchlist/fetching/watchlist-fetcher.js'
import {
  linkExistingItemsOrCollect,
  processAndSaveNewItems,
} from '@services/plex-watchlist/orchestration/item-processor.js'
import {
  handleLinkedItemsForLabelSync,
  type RemovalHandlerDeps,
} from '@services/plex-watchlist/orchestration/removal-handler.js'
import {
  extractKeysAndRelationships,
  getExistingItems,
  type WatchlistSyncDeps,
} from '@services/plex-watchlist/orchestration/watchlist-sync.js'
import {
  categorizeItems,
  type ItemCategorizerDeps,
} from '@services/plex-watchlist/sync/item-categorizer.js'
import { updateAutoApprovalUserAttribution } from '../attribution/approval-attributor.js'
import { checkHealthAndQueueIfUnavailable } from '../routing/health-checker.js'
import { routeEnrichedItemsForUser } from '../routing/item-router.js'
import type { WorkflowDeps } from '../types.js'

export interface NewFriendHandlerResult {
  success: boolean
  itemsRouted: number
  error?: Error
}

/** Never throws; a failed sync comes back as success false with the error. */
export async function handleNewFriendEtagMode(
  newFriend: EtagUserInfo,
  deps: WorkflowDeps,
): Promise<NewFriendHandlerResult> {
  deps.logger.debug(
    { userId: newFriend.userId, username: newFriend.username },
    'New friend detected',
  )
  const { signal } = deps.state

  try {
    const { brandNewItems, linkedItems } = await syncSingleFriend(
      newFriend,
      deps,
    )
    if (signal.aborted) return { success: false, itemsRouted: 0 }

    const allItemsToRoute = [...brandNewItems, ...linkedItems]

    if (allItemsToRoute.length > 0) {
      const { health, shouldRoute } = await checkHealthAndQueueIfUnavailable(
        {
          sonarrManager: deps.sonarrManager,
          radarrManager: deps.radarrManager,
          plexServerService: deps.fastify.plexServerService,
          skipIfExistsOnPlex: deps.config.skipIfExistsOnPlex,
          deferredRoutingQueue: deps.state.deferredRoutingQueue,
          logger: deps.logger,
        },
        {
          type: 'items',
          userId: newFriend.userId,
          items: allItemsToRoute,
        },
        'new-friend',
      )
      if (signal.aborted) return { success: false, itemsRouted: 0 }

      if (!shouldRoute) {
        deps.logger.warn(
          {
            userId: newFriend.userId,
            username: newFriend.username,
            itemCount: allItemsToRoute.length,
            sonarrUnavailable: health.sonarrUnavailable,
            radarrUnavailable: health.radarrUnavailable,
            plexServerUnreachable: health.plexServerUnreachable,
          },
          'Some instances unavailable, queued new friend items for deferred routing',
        )
      } else {
        deps.logger.debug(
          {
            userId: newFriend.userId,
            brandNew: brandNewItems.length,
            linked: linkedItems.length,
            total: allItemsToRoute.length,
          },
          'Routing new friend watchlist items (brand new + linked)',
        )

        await routeEnrichedItemsForUser(newFriend.userId, allItemsToRoute, deps)
        if (signal.aborted) return { success: false, itemsRouted: 0 }

        await updateAutoApprovalUserAttribution(deps)
        deps.state.scheduleDebouncedStatusSync(deps)
      }
    }

    if (signal.aborted) return { success: false, itemsRouted: 0 }
    // Baseline only after a successful sync, otherwise the failed items are never seen again
    if (deps.state.etagPoller) {
      await deps.state.etagPoller.establishBaseline(newFriend)
    }

    return { success: true, itemsRouted: allItemsToRoute.length }
  } catch (error) {
    deps.logger.error(
      { userId: newFriend.userId, username: newFriend.username, error },
      'Failed to sync new friend - will retry on next full reconciliation',
    )
    return {
      success: false,
      itemsRouted: 0,
      error: error instanceof Error ? error : new Error(String(error)),
    }
  }
}

export async function handleNewFriendFullMode(
  newFriend: EtagUserInfo,
  deps: Pick<WorkflowDeps, 'logger' | 'state'>,
): Promise<void> {
  deps.logger.debug(
    { userId: newFriend.userId, username: newFriend.username },
    'New friend detected',
  )

  if (deps.state.etagPoller && !deps.state.rssMode) {
    await deps.state.etagPoller.establishBaseline(newFriend)
  }
}

export function handleRemovedFriend(
  removedFriend: EtagUserInfo,
  deps: Pick<WorkflowDeps, 'logger' | 'state'>,
): void {
  deps.logger.info(
    { userId: removedFriend.userId, username: removedFriend.username },
    'Friend removed, clearing watchlist cache',
  )

  if (deps.state.etagPoller) {
    deps.state.etagPoller.invalidateUser(
      removedFriend.userId,
      removedFriend.watchlistId,
    )
  }
}

/** Updates the plexUuid cache before handling added and removed friends. */
export async function processFriendChanges(
  params: FriendChangesResult & { mode: 'full' | 'etag' },
  deps: WorkflowDeps,
): Promise<void> {
  const { added, removed, mode } = params

  deps.state.updatePlexUuidCache(params, deps.logger)

  for (const newFriend of added) {
    if (mode === 'etag') {
      await handleNewFriendEtagMode(newFriend, deps)
    } else {
      await handleNewFriendFullMode(newFriend, deps)
    }
  }

  for (const removedFriend of removed) {
    handleRemovedFriend(removedFriend, deps)
  }
}

export interface FriendSyncResult {
  brandNewItems: Item[]
  linkedItems: Item[]
  /** Items neither saved nor routable yet, because the lookup or the link failed */
  failedKeys: string[]
}

/** Throws when the watchlist cannot be read from Plex. Linked items need routing too, as router rules differ per user. */
export async function syncSingleFriend(
  friend: EtagUserInfo,
  deps: WorkflowDeps,
): Promise<FriendSyncResult> {
  const categorizerDeps: ItemCategorizerDeps = { logger: deps.logger }
  const watchlistSyncDeps: WatchlistSyncDeps = {
    db: deps.db,
    logger: deps.logger,
  }
  const removalHandlerDeps: RemovalHandlerDeps = {
    db: deps.db,
    logger: deps.logger,
    plexLabelSyncService: deps.plexLabelSyncService,
  }

  const token = deps.config.plexTokens?.[0]
  if (!token || !friend.watchlistId) {
    deps.logger.warn(
      { userId: friend.userId },
      'Cannot sync friend: missing token or watchlistId',
    )
    return { brandNewItems: [], linkedItems: [], failedKeys: [] }
  }

  const friendDataForMap: Friend = {
    watchlistId: friend.watchlistId,
    username: friend.username,
    userId: friend.userId,
  }
  const friendSet = new Set([[friendDataForMap, token]] as [Friend, string][])

  let usedDbFallback = false
  const userWatchlistMap = await getOthersWatchlist(
    deps.logger,
    friendSet,
    (userId: number) => deps.db.getAllWatchlistItemsForUser(userId),
    undefined,
    () => {
      usedDbFallback = true
    },
  )

  const watchlist = userWatchlistMap.values().next().value
  if (usedDbFallback || !watchlist) {
    throw new Error(`Unable to fetch the watchlist of ${friend.username}`)
  }

  if (watchlist.size === 0) {
    deps.logger.debug(
      { userId: friend.userId },
      'New friend has empty watchlist',
    )
    return { brandNewItems: [], linkedItems: [], failedKeys: [] }
  }

  const { allKeys, userKeyMap } = extractKeysAndRelationships(
    userWatchlistMap,
    watchlistSyncDeps,
  )

  const existingItems = await getExistingItems(
    userKeyMap,
    allKeys,
    watchlistSyncDeps,
  )

  const { brandNewItems, existingItemsToLink } = categorizeItems(
    userWatchlistMap,
    existingItems,
    categorizerDeps,
    false,
  )

  const failedKeys: string[] = []
  const processedItems = await processAndSaveNewItems(
    brandNewItems,
    false,
    deps.itemProcessorDeps,
    undefined,
    failedKeys,
  )

  const linked = await linkExistingItemsOrCollect(existingItemsToLink, {
    db: deps.db,
    logger: deps.logger,
    handleLinkedItemsForLabelSync: (linkItems) =>
      handleLinkedItemsForLabelSync(linkItems, removalHandlerDeps),
  })
  failedKeys.push(...linked.failedKeys)

  const brandNewItemsArray: Item[] = []
  for (const items of processedItems.values()) {
    brandNewItemsArray.push(...items)
  }

  deps.logger.info(
    {
      userId: friend.userId,
      username: friend.username,
      brandNewItems: brandNewItemsArray.length,
      linkedItems: linked.linkedItems.length,
      failedItems: failedKeys.length,
    },
    'New friend watchlist synced',
  )

  return {
    brandNewItems: brandNewItemsArray,
    linkedItems: linked.linkedItems,
    failedKeys,
  }
}
