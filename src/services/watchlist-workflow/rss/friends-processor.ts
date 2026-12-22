import type {
  CachedRssItem,
  EtagUserInfo,
  Item,
  TokenWatchlistItem,
} from '@root/types/plex.types.js'
import { processItemsForUser } from '@services/plex-watchlist/orchestration/unified-processor.js'
import { pluralize } from '@utils/pluralize.js'
import { recipientLabel } from '@utils/recipient-label.js'
import { updateAutoApprovalUserAttribution } from '../attribution/approval-attributor.js'
import { syncAndRouteNewFriend } from '../orchestration/new-friend-sync.js'
import {
  checkInstanceHealth,
  queueForDeferredRouting,
} from '../routing/health-checker.js'
import { routeEnrichedItemsForUser } from '../routing/item-router.js'
import type { HealthCheckResult, WorkflowDeps } from '../types.js'
import { enrichRssItems, rssItemsToRetry } from './enricher.js'

/** Never throws. A friend whose sync fails or meets a running full sync stays remembered. */
async function syncNewFriend(
  watchlistId: string,
  friend: EtagUserInfo,
  health: HealthCheckResult,
  deps: WorkflowDeps,
): Promise<void> {
  const { signal } = deps.state
  // A full sync running alongside would route the same titles a second time
  if (deps.state.isReconciling) return

  try {
    const failedKeys = await syncAndRouteNewFriend(
      friend,
      health,
      'rss-new-friend',
      deps,
    )
    if (signal.aborted || failedKeys.length > 0) return
    deps.state.newFriends.delete(watchlistId)
  } catch (error) {
    deps.logger.error(
      { error, userId: friend.userId, username: friend.username },
      'Failed to sync new friend, retrying later',
    )
  }
}

async function syncOtherNewFriends(
  batchAuthors: ReadonlyMap<string, CachedRssItem[]>,
  health: HealthCheckResult,
  deps: WorkflowDeps,
): Promise<void> {
  const { signal } = deps.state
  for (const [watchlistId, friend] of deps.state.newFriends) {
    if (signal.aborted) return
    if (!deps.state.plexUuidCache.has(watchlistId)) {
      deps.state.newFriends.delete(watchlistId)
      continue
    }
    if (batchAuthors.has(watchlistId)) continue

    await syncNewFriend(watchlistId, friend, health, deps)
  }
}

/** Returns the items to retry. */
async function processAuthorItems(
  authorUuid: string,
  authorItems: CachedRssItem[],
  health: HealthCheckResult,
  deps: WorkflowDeps,
): Promise<CachedRssItem[]> {
  const { signal } = deps.state
  const userId = await deps.state.lookupUserByUuid(authorUuid, deps)
  if (!userId) {
    deps.logger.debug(
      { authorUuid, itemCount: authorItems.length },
      'Skipping items for unknown author',
    )
    return []
  }

  const user = await deps.db.getUser(userId)
  if (!user) {
    deps.logger.warn({ userId, authorUuid }, 'User not found for author UUID')
    return []
  }
  deps.logger.info(
    { userId, newItems: authorItems.length },
    `${authorItems.length} new ${pluralize(authorItems.length, 'item')} in the friends RSS feed for ${recipientLabel(user)}`,
  )

  const newFriend = deps.state.newFriends.get(authorUuid)
  if (newFriend) {
    if (signal.aborted) return []
    await syncNewFriend(authorUuid, newFriend, health, deps)
    if (signal.aborted) return []
  }

  const enrichment = await enrichRssItems(authorItems, userId, {
    logger: deps.logger,
    config: deps.config,
  })

  if (enrichment.enriched.length === 0) {
    return enrichment.failed
  }

  const tokenItems: TokenWatchlistItem[] = enrichment.enriched.map(
    ({ item }) => ({
      id: item.key,
      title: item.title,
      type: item.type.toLowerCase(),
      user_id: item.user_id,
      status: 'pending' as const,
      key: item.key,
      thumb: item.thumb,
      guids: item.guids,
      genres: item.genres,
      ratings: item.ratings,
      created_at: item.created_at,
      updated_at: item.updated_at,
    }),
  )

  // Items are persisted before the routing decision so an unhealthy instance cannot lose them
  const { processedItems, linkedItems, failedKeys } = await processItemsForUser(
    {
      user: {
        userId,
        username: user.name,
        watchlistId: '',
      },
      items: tokenItems,
    },
    deps.itemProcessorDeps,
  )
  if (signal.aborted) return []

  const retries = rssItemsToRetry(enrichment, failedKeys)
  const allItems: Item[] = [...processedItems, ...linkedItems]
  if (allItems.length === 0) {
    return retries
  }

  if (!health.available) {
    deps.logger.warn(
      {
        userId,
        itemCount: allItems.length,
        sonarrUnavailable: health.sonarrUnavailable,
        radarrUnavailable: health.radarrUnavailable,
        plexServerUnreachable: health.plexServerUnreachable,
      },
      'Some instances unavailable, queuing friend RSS items for deferred routing',
    )

    queueForDeferredRouting(
      {
        deferredRoutingQueue: deps.state.deferredRoutingQueue,
        logger: deps.logger,
      },
      {
        userId,
        items: allItems,
      },
      'rss-friends',
    )
    return retries
  }

  await routeEnrichedItemsForUser(userId, allItems, deps)
  return retries
}

/** Returns the items to retry. Items without an author are skipped for good. */
export async function processRssFriendsItems(
  items: CachedRssItem[],
  deps: WorkflowDeps,
): Promise<CachedRssItem[]> {
  const { signal } = deps.state
  const itemsByAuthor = new Map<string, CachedRssItem[]>()
  const itemsWithoutAuthor: CachedRssItem[] = []

  for (const item of items) {
    if (item.author) {
      const authorItems = itemsByAuthor.get(item.author) ?? []
      authorItems.push(item)
      itemsByAuthor.set(item.author, authorItems)
    } else {
      itemsWithoutAuthor.push(item)
    }
  }

  if (itemsWithoutAuthor.length > 0) {
    deps.logger.warn(
      { count: itemsWithoutAuthor.length },
      'RSS items without author field - skipping (Plex may not support author yet)',
    )
  }

  const health = await checkInstanceHealth({
    sonarrManager: deps.sonarrManager,
    radarrManager: deps.radarrManager,
    plexServerService: deps.fastify.plexServerService,
    skipIfExistsOnPlex: deps.config.skipIfExistsOnPlex,
    logger: deps.logger,
  })

  const retries: CachedRssItem[] = []
  for (const [authorUuid, authorItems] of itemsByAuthor) {
    if (signal.aborted) return []
    try {
      const failedItems = await processAuthorItems(
        authorUuid,
        authorItems,
        health,
        deps,
      )
      // Retrying the items is what reruns the sync of a friend still remembered
      const needsSync = deps.state.newFriends.has(authorUuid)
      retries.push(...(needsSync ? authorItems : failedItems))
    } catch (error) {
      deps.logger.error(
        { error, authorUuid, itemCount: authorItems.length },
        'Error processing friend RSS items, retrying them later',
      )
      retries.push(...authorItems)
    }
  }

  await syncOtherNewFriends(itemsByAuthor, health, deps)
  if (signal.aborted) return []
  await updateAutoApprovalUserAttribution(deps)
  deps.state.scheduleDebouncedStatusSync(deps)
  return retries
}
