import type {
  CachedRssItem,
  Item,
  TokenWatchlistItem,
} from '@root/types/plex.types.js'
import { processItemsForUser } from '@services/plex-watchlist/orchestration/unified-processor.js'
import { pluralize } from '@utils/pluralize.js'
import { recipientLabel } from '@utils/recipient-label.js'
import { updateAutoApprovalUserAttribution } from '../attribution/approval-attributor.js'
import {
  checkInstanceHealth,
  queueForDeferredRouting,
} from '../routing/health-checker.js'
import { routeEnrichedItemsForUser } from '../routing/item-router.js'
import type { WorkflowDeps } from '../types.js'
import { enrichRssItems, rssItemsToRetry } from './enricher.js'

/** Returns the items to retry. */
export async function processRssSelfItems(
  items: CachedRssItem[],
  deps: WorkflowDeps,
): Promise<CachedRssItem[]> {
  const { signal } = deps.state
  const primaryUser = await deps.db.getPrimaryUser()
  if (!primaryUser) {
    deps.logger.warn('No primary user found, skipping self RSS processing')
    return []
  }
  deps.logger.info(
    { userId: primaryUser.id, newItems: items.length },
    `${items.length} new ${pluralize(items.length, 'item')} in the self RSS feed for ${recipientLabel(primaryUser)}`,
  )

  const health = await checkInstanceHealth({
    sonarrManager: deps.sonarrManager,
    radarrManager: deps.radarrManager,
    plexServerService: deps.fastify.plexServerService,
    skipIfExistsOnPlex: deps.config.skipIfExistsOnPlex,
    deferredRoutingQueue: deps.state.deferredRoutingQueue,
    logger: deps.logger,
  })

  const enrichment = await enrichRssItems(items, primaryUser.id, {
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
        userId: primaryUser.id,
        username: primaryUser.name,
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
        sonarrUnavailable: health.sonarrUnavailable,
        radarrUnavailable: health.radarrUnavailable,
        plexServerUnreachable: health.plexServerUnreachable,
        itemCount: allItems.length,
      },
      'Some instances unavailable, queuing self RSS items for deferred routing',
    )

    queueForDeferredRouting(
      {
        deferredRoutingQueue: deps.state.deferredRoutingQueue,
        logger: deps.logger,
      },
      {
        type: 'items',
        userId: primaryUser.id,
        items: allItems,
      },
      'rss-self',
    )
    return retries
  }

  await routeEnrichedItemsForUser(primaryUser.id, allItems, deps)
  if (signal.aborted) return []
  await updateAutoApprovalUserAttribution(deps)
  deps.state.scheduleDebouncedStatusSync(deps)
  return retries
}
