import type { EtagUserInfo, Item } from '@root/types/plex.types.js'
import { updateAutoApprovalUserAttribution } from '../attribution/approval-attributor.js'
import { queueForDeferredRouting } from '../routing/health-checker.js'
import { routeEnrichedItemsForUser } from '../routing/item-router.js'
import type { HealthCheckResult, WorkflowDeps } from '../types.js'
import { syncSingleFriend } from './friend-handler.js'

/** Returns the keys to sync again, which mean nothing once the run has ended, and throws when the sync or the routing does. */
export async function syncAndRouteNewFriend(
  friend: EtagUserInfo,
  health: HealthCheckResult,
  queueContext: string,
  deps: WorkflowDeps,
): Promise<string[]> {
  const { signal } = deps.state
  const { userId, username } = friend

  const { brandNewItems, linkedItems, failedKeys } = await syncSingleFriend(
    friend,
    deps,
  )
  if (signal.aborted) return failedKeys

  const allItemsToRoute: Item[] = [...brandNewItems, ...linkedItems]
  if (allItemsToRoute.length === 0) return failedKeys

  if (!health.available) {
    deps.logger.warn(
      {
        userId,
        username,
        itemCount: allItemsToRoute.length,
        sonarrUnavailable: health.sonarrUnavailable,
        radarrUnavailable: health.radarrUnavailable,
        plexServerUnreachable: health.plexServerUnreachable,
      },
      'Some instances unavailable, queuing new friend items for deferred routing',
    )

    queueForDeferredRouting(
      {
        deferredRoutingQueue: deps.state.deferredRoutingQueue,
        logger: deps.logger,
      },
      { userId, items: allItemsToRoute },
      queueContext,
    )
    return failedKeys
  }

  deps.logger.debug(
    {
      userId,
      brandNew: brandNewItems.length,
      linked: linkedItems.length,
      total: allItemsToRoute.length,
    },
    'Routing new friend watchlist items (brand new + linked)',
  )

  await routeEnrichedItemsForUser(userId, allItemsToRoute, deps)
  if (signal.aborted) return failedKeys

  await updateAutoApprovalUserAttribution(deps)
  deps.state.scheduleDebouncedStatusSync(deps)
  return failedKeys
}
