import type { User } from '@root/types/config.types.js'
import type {
  EtagPollResult,
  Item,
  TemptRssWatchlistItem,
  TokenWatchlistItem,
} from '@root/types/plex.types.js'
import type { Item as RadarrItem } from '@root/types/radarr.types.js'
import type { Item as SonarrItem } from '@root/types/sonarr.types.js'
import { SYSTEM_USER_ID } from '@services/database/methods/watchlist-exclusion.js'
import { processItemsForUser } from '@services/plex-watchlist/orchestration/unified-processor.js'
import {
  extractTmdbId,
  extractTvdbId,
  parseGenres,
  parseGuids,
} from '@utils/guid-handler.js'
import type { ContentRoutingDeps, WorkflowDeps } from '../types.js'
import {
  type RouteContentResult,
  routeMovie,
  routeShow,
} from './content-router.js'
import { queueForDeferredRouting } from './health-checker.js'

export interface RouteSingleItemParams {
  item: Item
  userId: number
  userName: string
  userAlias?: string | null
  primaryUser: { id: number } | null
}

export async function routeSingleItem(
  params: RouteSingleItemParams,
  deps: ContentRoutingDeps,
): Promise<RouteContentResult> {
  const { item, userId, userName, userAlias, primaryUser } = params

  const parsedGuids = parseGuids(item.guids)
  const parsedGenres = parseGenres(item.genres)
  const normalizedType = item.type.toLowerCase()

  if (parsedGuids.length === 0) {
    deps.logger.warn(
      { userId, title: item.title },
      'Item has no GUIDs - skipping routing',
    )
    return { routed: false, skippedReason: 'no-valid-id' }
  }

  const tempItem: TemptRssWatchlistItem = {
    title: item.title,
    key: item.key,
    type: normalizedType,
    thumb: item.thumb ?? '',
    guids: parsedGuids,
    genres: parsedGenres,
  }

  if (normalizedType === 'show') {
    const tvdbId = extractTvdbId(parsedGuids)
    if (tvdbId === 0) {
      deps.logger.warn(
        { userId, title: item.title, guids: parsedGuids },
        'Show has no valid TVDB ID - skipping routing',
      )
      return { routed: false, skippedReason: 'no-valid-id' }
    }

    const sonarrItem: SonarrItem = {
      title: item.title,
      guids: parsedGuids,
      thumb: tempItem.thumb,
      type: 'show',
      ended: false,
      genres: parsedGenres,
      status: 'pending',
      series_status: 'continuing',
      imdb: item.ratings?.imdb,
      rtCritic: item.ratings?.rtCritic,
      rtAudience: item.ratings?.rtAudience,
      tmdb: item.ratings?.tmdb,
    }

    return routeShow(
      {
        tempItem,
        userId,
        userName,
        userAlias,
        sonarrItem,
        primaryUser,
        newRequest: true,
      },
      deps,
    )
  }

  if (normalizedType === 'movie') {
    const tmdbId = extractTmdbId(parsedGuids)
    if (tmdbId === 0) {
      deps.logger.warn(
        { userId, title: item.title, guids: parsedGuids },
        'Movie has no valid TMDB ID - skipping routing',
      )
      return { routed: false, skippedReason: 'no-valid-id' }
    }

    const radarrItem: RadarrItem = {
      title: item.title,
      guids: parsedGuids,
      thumb: tempItem.thumb,
      type: 'movie',
      genres: parsedGenres,
      imdb: item.ratings?.imdb,
      rtCritic: item.ratings?.rtCritic,
      rtAudience: item.ratings?.rtAudience,
      tmdb: item.ratings?.tmdb,
    }

    return routeMovie(
      {
        tempItem,
        userId,
        userName,
        userAlias,
        radarrItem,
        primaryUser,
        newRequest: true,
      },
      deps,
    )
  }

  deps.logger.warn(
    { userId, title: item.title, type: normalizedType },
    'Unknown content type - skipping routing',
  )
  return { routed: false }
}

interface RoutingContext {
  user: User
  primaryUser: User | undefined
  exclusionMap: Map<string, Set<number>>
}

/** Null means there is nothing to route, because the run ended or the user is missing or has sync disabled. */
async function loadRoutingContext(
  userId: number,
  itemCount: number,
  signal: AbortSignal,
  deps: ContentRoutingDeps,
): Promise<RoutingContext | null> {
  const user = await deps.db.getUser(userId)
  if (signal.aborted) return null
  if (!user) {
    deps.logger.warn({ userId }, 'User not found for routing enriched items')
    return null
  }

  if (!user.can_sync) {
    deps.logger.debug(
      { userId, username: user.name, itemCount },
      'Skipping enriched items for user with sync disabled',
    )
    return null
  }

  const primaryUser = await deps.db.getPrimaryUser()
  const exclusionMap = await deps.db.getExclusionMap()
  if (signal.aborted) return null

  return { user, primaryUser, exclusionMap }
}

export async function routeEnrichedItemsForUser(
  userId: number,
  items: Item[],
  deps: ContentRoutingDeps,
): Promise<void> {
  const { signal } = deps.state
  if (signal.aborted) return
  if (items.length === 0) return

  let context: RoutingContext | null
  try {
    context = await loadRoutingContext(userId, items.length, signal, deps)
  } catch (error) {
    if (signal.aborted) return
    deps.logger.error(
      { error, userId, itemCount: items.length },
      'Error loading routing context, deferring items',
    )
    const queued = queueForDeferredRouting(
      {
        deferredRoutingQueue: deps.state.deferredRoutingQueue,
        logger: deps.logger,
      },
      { type: 'items', userId, items },
      'routing-context-failed',
    )
    if (!queued) throw error
    return
  }
  if (!context) return
  const { user, primaryUser, exclusionMap } = context

  deps.logger.debug(
    { userId, username: user.name, itemCount: items.length },
    'Routing enriched items for user',
  )

  const deferred: Item[] = []
  for (const item of items) {
    if (signal.aborted) return
    // SYSTEM_USER_ID in the exclusion set is a global veto, not a per-user one
    const excludedUsers = exclusionMap.get(item.key)
    if (excludedUsers?.has(userId) || excludedUsers?.has(SYSTEM_USER_ID)) {
      deps.logger.debug(
        { userId, title: item.title },
        'Skipping enriched item due to exclusion',
      )
      continue
    }

    try {
      const result = await routeSingleItem(
        {
          item,
          userId,
          userName: user.name,
          userAlias: user.alias,
          primaryUser: primaryUser ?? null,
        },
        deps,
      )
      if (result.skippedReason === 'plex-unreachable') deferred.push(item)
    } catch (error) {
      deps.logger.error(
        { error, userId, title: item.title },
        'Error routing enriched item',
      )
    }
  }

  if (deferred.length > 0 && !signal.aborted) {
    queueForDeferredRouting(
      {
        deferredRoutingQueue: deps.state.deferredRoutingQueue,
        logger: deps.logger,
      },
      { type: 'items', userId, items: deferred },
      'plex-unreachable',
    )
  }
}

export async function routeNewItemsForUser(
  change: EtagPollResult,
  deps: WorkflowDeps,
): Promise<void> {
  const { signal } = deps.state
  if (signal.aborted) return

  const { userId, newItems } = change

  if (newItems.length === 0) return

  const user = await deps.db.getUser(userId)
  if (signal.aborted) return
  if (!user) {
    deps.logger.warn({ userId }, 'User not found for routing new items')
    return
  }

  if (!user.can_sync) {
    deps.logger.debug(
      { userId, username: user.name, itemCount: newItems.length },
      'Skipping items for user with sync disabled',
    )
    return
  }

  deps.logger.debug(
    { userId, username: user.name, itemCount: newItems.length },
    'Processing new items for user',
  )

  const tokenItems: TokenWatchlistItem[] = newItems.map((etagItem) => ({
    id: etagItem.id,
    title: etagItem.title,
    type: etagItem.type.toLowerCase(),
    user_id: userId,
    status: 'pending' as const,
    key: etagItem.id,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }))

  const { brandNewCount, linkedCount, processedItems, linkedItems } =
    await processItemsForUser(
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
  if (signal.aborted) return

  const allItemsToRoute = [...processedItems, ...linkedItems]

  if (allItemsToRoute.length > 0) {
    deps.logger.debug(
      {
        username: user.name,
        newItems: brandNewCount,
        linkedItems: linkedCount,
      },
      'Routing items for user',
    )

    await routeEnrichedItemsForUser(userId, allItemsToRoute, deps)
  }
}
