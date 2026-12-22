import type { RssDiffResult } from '@root/types/plex.types.js'
import type { RssFeedCacheManager } from '@services/plex-watchlist/cache/rss-feed-cache.js'
import type { WorkflowDeps } from '../types.js'
import { processRssFriendsItems } from './friends-processor.js'
import { processRssSelfItems } from './self-processor.js'

/** Never throws. Items that failed are handed back to the cache, and a throw counts as all of them failing. */
async function processFeedResult(
  result: RssDiffResult,
  processItems: typeof processRssSelfItems,
  feedCache: RssFeedCacheManager,
  deps: WorkflowDeps,
): Promise<void> {
  if (!result.changed || result.newItems.length === 0) return

  deps.logger.debug(
    { newItems: result.newItems.length },
    `New items detected in ${result.feed} RSS feed`,
  )
  let retries = result.newItems
  try {
    retries = await processItems(result.newItems, deps)
  } catch (error) {
    deps.logger.error(
      { error, feed: result.feed, itemCount: result.newItems.length },
      'Error processing new RSS items, retrying them later',
    )
  }
  feedCache.retryItems(result.feed, retries)
}

export async function checkRssFeeds(deps: WorkflowDeps): Promise<void> {
  const { signal } = deps.state
  try {
    const feedCache = deps.state.rssFeedCache
    if (!feedCache) {
      deps.logger.warn('RSS feed cache not initialized, skipping check')
      return
    }

    const token = deps.config.plexTokens?.[0]
    if (!token) {
      deps.logger.warn('No Plex token available for RSS check')
      return
    }

    const selfUrl = deps.config.selfRss
    const friendsUrl = deps.config.friendsRss

    if (selfUrl) {
      const selfResult = await feedCache.checkSelfFeed(selfUrl, token)
      if (signal.aborted) return
      await processFeedResult(selfResult, processRssSelfItems, feedCache, deps)
    }

    if (friendsUrl) {
      const friendsResult = await feedCache.checkFriendsFeed(friendsUrl, token)
      if (signal.aborted) return
      await processFeedResult(
        friendsResult,
        processRssFriendsItems,
        feedCache,
        deps,
      )
    }
  } catch (error) {
    deps.logger.error(
      {
        error,
        errorMessage: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
      },
      'Error checking RSS feeds',
    )
  }
}

/** Stores the pending timer in state.rssCheckInterval, and stops rescheduling once the run ends or that handle is cleared. */
export function scheduleRssCheck(deps: WorkflowDeps, intervalMs: number): void {
  const { state } = deps
  const { signal } = state
  state.rssCheckInterval = setTimeout(async () => {
    await checkRssFeeds(deps)
    if (signal.aborted || !state.rssCheckInterval) return
    scheduleRssCheck(deps, intervalMs)
  }, intervalMs)
}
