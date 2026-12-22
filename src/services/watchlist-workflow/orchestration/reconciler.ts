import { buildEtagUserInfoFromMap } from '../etag/helpers.js'
import { fetchWatchlists } from '../fetching/watchlist-fetcher.js'
import type { WorkflowState } from '../state.js'
import type { WorkflowDeps } from '../types.js'
import { handleNewFriend, handleRemovedFriend } from './friend-handler.js'
import { syncWatchlistItems } from './sync-engine.js'

async function waitForInProgressReconciliation(
  state: WorkflowState,
  logger: WorkflowDeps['logger'],
  maxWaitMs = 5 * 60 * 1000,
): Promise<boolean> {
  const startWait = Date.now()

  while (state.isReconciling) {
    if (Date.now() - startWait > maxWaitMs) {
      logger.warn(
        'Timeout waiting for in-progress reconciliation, proceeding with full sync',
      )
      return true
    }
    logger.debug('Waiting for in-progress reconciliation before full sync')
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }

  return true
}

export async function reconcile(deps: WorkflowDeps): Promise<void> {
  // a restart mid-sync opens a new signal, and this sync answers only to the one it started under
  const { signal } = deps.state
  await waitForInProgressReconciliation(deps.state, deps.logger)
  if (signal.aborted) return

  deps.state.isReconciling = true
  const startTime = Date.now()

  try {
    const etagPoller = deps.state.ensureEtagPoller(
      () => deps.config,
      deps.logger,
    )

    const primaryUser = await deps.db.getPrimaryUser()
    if (!primaryUser) {
      deps.logger.warn('No primary user found, cannot reconcile')
      return
    }

    const friendChanges = await deps.plexService.checkFriendChanges()
    if (signal.aborted) return

    deps.state.updatePlexUuidCache(friendChanges, deps.logger)

    for (const newFriend of friendChanges.added) {
      if (signal.aborted) return
      await handleNewFriend(newFriend, deps)
    }
    if (signal.aborted) return

    for (const removedFriend of friendChanges.removed) {
      handleRemovedFriend(removedFriend, deps)
    }

    const waitingFriends = [...deps.state.newFriends.keys()]
    deps.logger.info('Starting full reconciliation')
    if (!deps.state.rssMode) {
      await etagPoller.establishAllBaselines(
        primaryUser.id,
        buildEtagUserInfoFromMap(deps.state.plexUuidCache),
      )
      if (signal.aborted) return
    }

    await fetchWatchlists(deps)
    if (signal.aborted) return
    await syncWatchlistItems(deps)
    if (signal.aborted) return

    for (const watchlistId of waitingFriends) {
      deps.state.newFriends.delete(watchlistId)
    }
    deps.state.lastSuccessfulSyncTime = Date.now()
    deps.logger.info('Full reconciliation completed')
  } finally {
    deps.logger.debug(
      { durationMs: Date.now() - startTime },
      'Reconciliation completed',
    )
    deps.state.isReconciling = false
  }
}
