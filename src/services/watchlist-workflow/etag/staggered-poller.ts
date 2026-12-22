import type {
  EtagPollItem,
  EtagPollResult,
  EtagUserInfo,
  Item,
  TokenWatchlistItem,
} from '@root/types/plex.types.js'
import { processItemsForUser } from '@services/plex-watchlist/orchestration/unified-processor.js'
import { updateAutoApprovalUserAttribution } from '../attribution/approval-attributor.js'
import { syncSingleFriend } from '../orchestration/friend-handler.js'
import {
  checkInstanceHealth,
  queueForDeferredRouting,
} from '../routing/health-checker.js'
import { routeEnrichedItemsForUser } from '../routing/item-router.js'
import type { WorkflowDeps } from '../types.js'
import { buildEtagUserInfoFromMap } from './helpers.js'

/** Returns the new items whose lookup or link failed, so the next poll can report them again. */
export async function handleStaggeredPollResult(
  result: EtagPollResult,
  deps: WorkflowDeps,
): Promise<EtagPollItem[]> {
  if (!result.changed || result.newItems.length === 0) return []
  const { signal } = deps.state

  const user = await deps.db.getUser(result.userId)
  if (!user) {
    deps.logger.warn(
      { userId: result.userId },
      'User not found for staggered poll result',
    )
    return []
  }

  deps.logger.info(
    {
      userId: result.userId,
      username: user.name,
      newItems: result.newItems.length,
    },
    'Staggered poll detected new items',
  )

  const health = await checkInstanceHealth({
    sonarrManager: deps.sonarrManager,
    radarrManager: deps.radarrManager,
    plexServerService: deps.fastify.plexServerService,
    skipIfExistsOnPlex: deps.config.skipIfExistsOnPlex,
    deferredRoutingQueue: deps.state.deferredRoutingQueue,
    logger: deps.logger,
  })

  const now = new Date().toISOString()
  const tokenItems: TokenWatchlistItem[] = result.newItems.map((item) => ({
    id: item.id,
    title: item.title,
    type: item.type,
    user_id: result.userId,
    status: 'pending' as const,
    key: item.id,
    created_at: now,
    updated_at: now,
  }))

  const { processedItems, linkedItems, failedKeys } = await processItemsForUser(
    {
      user: {
        userId: result.userId,
        username: user.name,
        watchlistId: '',
      },
      items: tokenItems,
    },
    deps.itemProcessorDeps,
  )

  if (signal.aborted) return []

  const unprocessed = result.newItems.filter((item) =>
    failedKeys.includes(item.id),
  )
  // Linked items need routing too: this user may have different router rules than the owner
  const allItems: Item[] = [...processedItems, ...linkedItems]

  if (!health.available && deps.state.deferredRoutingQueue) {
    deps.logger.warn(
      {
        userId: result.userId,
        itemCount: tokenItems.length,
        sonarrUnavailable: health.sonarrUnavailable,
        radarrUnavailable: health.radarrUnavailable,
        plexServerUnreachable: health.plexServerUnreachable,
      },
      'Instances unavailable, queuing items for deferred routing',
    )

    if (allItems.length > 0) {
      deps.state.deferredRoutingQueue.enqueue({
        type: 'items',
        userId: result.userId,
        items: allItems,
      })
    }
    return unprocessed
  }

  if (allItems.length > 0) {
    await routeEnrichedItemsForUser(result.userId, allItems, deps)
    if (signal.aborted) return []
    await updateAutoApprovalUserAttribution(deps)
    deps.state.scheduleDebouncedStatusSync(deps)
  }
  return unprocessed
}

/** Never throws; on abort or error it returns the friends already in the plexUuid cache. */
export async function refreshFriendsForStaggeredPolling(
  deps: WorkflowDeps,
): Promise<EtagUserInfo[]> {
  const { signal } = deps.state
  try {
    const friendChanges = await deps.plexService.checkFriendChanges()

    if (signal.aborted) {
      return buildEtagUserInfoFromMap(deps.state.plexUuidCache)
    }

    deps.state.updatePlexUuidCache(friendChanges, deps.logger)

    // Health is checked once per cycle: it will not change mid-refresh
    const health =
      friendChanges.added.length > 0
        ? await checkInstanceHealth({
            sonarrManager: deps.sonarrManager,
            radarrManager: deps.radarrManager,
            plexServerService: deps.fastify.plexServerService,
            skipIfExistsOnPlex: deps.config.skipIfExistsOnPlex,
            deferredRoutingQueue: deps.state.deferredRoutingQueue,
            logger: deps.logger,
          })
        : null

    for (const newFriend of friendChanges.added) {
      deps.logger.debug(
        { username: newFriend.username, userId: newFriend.userId },
        'New friend detected in staggered polling cycle',
      )

      const { etagPoller } = deps.state
      const friend: EtagUserInfo = {
        userId: newFriend.userId,
        username: newFriend.username,
        isPrimary: false,
        watchlistId: newFriend.watchlistId,
      }

      try {
        // Saved before the sync so items added during it are reported by the next poll
        await etagPoller?.establishBaseline(friend)
        if (signal.aborted) {
          return buildEtagUserInfoFromMap(deps.state.plexUuidCache)
        }

        const { brandNewItems, linkedItems, failedKeys } =
          await syncSingleFriend(friend, deps)

        if (signal.aborted) {
          return buildEtagUserInfoFromMap(deps.state.plexUuidCache)
        }

        const allItemsToRoute: Item[] = [...brandNewItems, ...linkedItems]

        if (allItemsToRoute.length > 0) {
          if (!health?.available) {
            deps.logger.warn(
              {
                userId: newFriend.userId,
                username: newFriend.username,
                itemCount: allItemsToRoute.length,
                sonarrUnavailable: health?.sonarrUnavailable,
                radarrUnavailable: health?.radarrUnavailable,
                plexServerUnreachable: health?.plexServerUnreachable,
              },
              'Some instances unavailable, queuing new friend items for deferred routing',
            )

            queueForDeferredRouting(
              {
                deferredRoutingQueue: deps.state.deferredRoutingQueue,
                logger: deps.logger,
              },
              {
                type: 'items',
                userId: newFriend.userId,
                items: allItemsToRoute,
              },
              'staggered-new-friend',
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

            await routeEnrichedItemsForUser(
              newFriend.userId,
              allItemsToRoute,
              deps,
            )
            if (signal.aborted) {
              return buildEtagUserInfoFromMap(deps.state.plexUuidCache)
            }

            await updateAutoApprovalUserAttribution(deps)
            deps.state.scheduleDebouncedStatusSync(deps)
          }
        }

        etagPoller?.forgetItems(
          friend,
          etagPoller
            .getCachedItems(friend)
            .filter((item) => failedKeys.includes(item.id)),
        )
      } catch (error) {
        etagPoller?.forgetItems(friend, etagPoller.getCachedItems(friend))
        deps.logger.error(
          { error, username: newFriend.username },
          'Failed to sync new friend in staggered polling',
        )
      }
    }

    for (const removed of friendChanges.removed) {
      deps.logger.info(
        { userId: removed.userId, username: removed.username },
        'Friend removed, cleaning up from staggered polling',
      )

      if (deps.state.etagPoller) {
        deps.state.etagPoller.invalidateUser(
          removed.userId,
          removed.watchlistId,
        )
      }

      for (const [uuid, entry] of deps.state.plexUuidCache.entries()) {
        if (entry.userId === removed.userId) {
          deps.state.plexUuidCache.delete(uuid)
          break
        }
      }
    }

    return buildEtagUserInfoFromMap(deps.state.plexUuidCache)
  } catch (error) {
    deps.logger.error(
      { error },
      'Failed to refresh friends for staggered polling',
    )
    return buildEtagUserInfoFromMap(deps.state.plexUuidCache)
  }
}

// checkFriendChanges also creates DB users for Plex friends added since the last call
export async function getEtagFriendsList(
  deps: Pick<WorkflowDeps, 'plexService'>,
): Promise<EtagUserInfo[]> {
  const friendChanges = await deps.plexService.checkFriendChanges()
  return buildEtagUserInfoFromMap(friendChanges.userMap)
}

export async function startStaggeredPolling(deps: WorkflowDeps): Promise<void> {
  // stop() aborts this signal mid-start; the poller must not arm after that
  const { signal } = deps.state
  const etagPoller = deps.state.ensureEtagPoller(() => deps.config, deps.logger)

  const primaryUser = await deps.db.getPrimaryUser()
  if (signal.aborted) return
  if (!primaryUser) {
    deps.logger.warn('No primary user found, cannot start staggered polling')
    return
  }

  const friends = await getEtagFriendsList(deps)
  if (signal.aborted) return

  etagPoller.startStaggeredPolling(
    primaryUser.id,
    friends,
    (result) => handleStaggeredPollResult(result, deps),
    () => refreshFriendsForStaggeredPolling(deps),
  )
}
