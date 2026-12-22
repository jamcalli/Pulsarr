import type {
  CachedRssItem,
  RssDiffResult,
  RssWatchlistItem,
} from '@root/types/plex.types.js'
import { normalizeGenre, parseGenres } from '@utils/guid-handler.js'
import { normalizePosterPath } from '@utils/poster-url.js'
import type { FastifyBaseLogger } from 'fastify'
import { fetchRawRssFeed, generateStableKey } from '../fetching/rss-fetcher.js'

const RETRY_BASE_DELAY_MS = 10 * 1000
const RETRY_MAX_DELAY_MS = 5 * 60 * 1000

interface FeedRetry {
  attempts: number
  /** Null while the item is out for processing */
  dueAt: number | null
}

interface FeedCache {
  lastFetch: number
  items: Map<string, CachedRssItem>
  retries: Map<string, FeedRetry>
  etag?: string
}

function emptyFeedCache(): FeedCache {
  return { lastFetch: 0, items: new Map(), retries: new Map() }
}

export class RssFeedCacheManager {
  private selfCache = emptyFeedCache()

  private friendsCache = emptyFeedCache()

  private readonly log: FastifyBaseLogger

  constructor(log: FastifyBaseLogger) {
    this.log = log
  }

  async checkSelfFeed(url: string, token: string): Promise<RssDiffResult> {
    return this.checkFeed('self', url, token, this.selfCache)
  }

  async checkFriendsFeed(url: string, token: string): Promise<RssDiffResult> {
    return this.checkFeed('friends', url, token, this.friendsCache)
  }

  async primeCaches(
    selfUrl: string | undefined,
    friendsUrl: string | undefined,
    token: string,
  ): Promise<void> {
    this.log.debug('Priming RSS feed caches (establishing baseline)')

    const primePromises: Promise<void>[] = []

    if (selfUrl) {
      primePromises.push(this.primeFeed('self', selfUrl, token, this.selfCache))
    }

    if (friendsUrl) {
      primePromises.push(
        this.primeFeed('friends', friendsUrl, token, this.friendsCache),
      )
    }

    await Promise.all(primePromises)

    this.log.debug(
      {
        selfItems: this.selfCache.items.size,
        friendsItems: this.friendsCache.items.size,
      },
      'RSS feed caches primed',
    )
  }

  private async primeFeed(
    feedType: 'self' | 'friends',
    url: string,
    token: string,
    cache: FeedCache,
  ): Promise<void> {
    const result = await fetchRawRssFeed(url, token, this.log, cache.etag)

    if (!result.success) {
      this.log.warn(
        { feed: feedType, success: result.success },
        'Failed to prime RSS cache',
      )
      return
    }

    if (result.notModified) {
      cache.lastFetch = Date.now()
      this.log.debug(
        { feed: feedType },
        'RSS feed cache primed, feed unchanged',
      )
      return
    }

    this.diffAndUpdateCache(feedType, result.items, result.etag, cache)

    this.log.debug(
      { feed: feedType, itemCount: cache.items.size },
      'RSS feed cache primed',
    )
  }

  /** Reports the items as new again after a delay that doubles with each call for the same item. */
  retryItems(feed: 'self' | 'friends', items: CachedRssItem[]): void {
    const cache = feed === 'self' ? this.selfCache : this.friendsCache
    for (const { stableKey } of items) {
      if (!cache.items.has(stableKey)) continue

      const attempts = (cache.retries.get(stableKey)?.attempts ?? 0) + 1
      const delay = Math.min(
        RETRY_BASE_DELAY_MS * 2 ** (attempts - 1),
        RETRY_MAX_DELAY_MS,
      )
      cache.retries.set(stableKey, { attempts, dueAt: Date.now() + delay })
    }
  }

  clearCaches(): void {
    this.selfCache = emptyFeedCache()
    this.friendsCache = emptyFeedCache()
    this.log.debug('RSS feed caches cleared')
  }

  getCacheStats(): {
    self: { itemCount: number; lastFetch: number }
    friends: { itemCount: number; lastFetch: number }
  } {
    return {
      self: {
        itemCount: this.selfCache.items.size,
        lastFetch: this.selfCache.lastFetch,
      },
      friends: {
        itemCount: this.friendsCache.items.size,
        lastFetch: this.friendsCache.lastFetch,
      },
    }
  }

  private async checkFeed(
    feedType: 'self' | 'friends',
    url: string,
    token: string,
    cache: FeedCache,
  ): Promise<RssDiffResult> {
    const result = await fetchRawRssFeed(url, token, this.log, cache.etag)

    if (!result.success) {
      return {
        feed: feedType,
        changed: false,
        newItems: [],
        totalItems: cache.items.size,
        authError: result.authError,
        notFound: result.notFound,
      }
    }

    if (result.notModified) {
      cache.lastFetch = Date.now()
      const retries = this.takeDueRetries(cache)
      return {
        feed: feedType,
        changed: retries.length > 0,
        newItems: retries,
        totalItems: cache.items.size,
      }
    }

    const addedItems = this.diffAndUpdateCache(
      feedType,
      result.items,
      result.etag,
      cache,
    )
    const newItems = [...addedItems, ...this.takeDueRetries(cache)]

    if (newItems.length > 0) {
      this.log.debug(
        {
          feed: feedType,
          totalItems: cache.items.size,
          newItems: newItems.length,
        },
        'RSS feed processed - new items detected',
      )
    } else {
      this.log.debug(
        { feed: feedType, totalItems: cache.items.size },
        'RSS feed processed - no new items',
      )
    }

    return {
      feed: feedType,
      changed: newItems.length > 0,
      newItems,
      totalItems: cache.items.size,
    }
  }

  private takeDueRetries(cache: FeedCache): CachedRssItem[] {
    const now = Date.now()
    const due: CachedRssItem[] = []
    for (const [key, retry] of cache.retries) {
      const item = cache.items.get(key)
      if (!item || retry.dueAt === null || retry.dueAt > now) continue

      retry.dueAt = null
      due.push(item)
    }
    return due
  }

  /** Returns the items that were not in the cache before. */
  private diffAndUpdateCache(
    feedType: 'self' | 'friends',
    items: RssWatchlistItem[],
    etag: string | undefined,
    cache: FeedCache,
  ): CachedRssItem[] {
    const newItems: CachedRssItem[] = []
    const newCache = new Map<string, CachedRssItem>()

    for (const item of items) {
      const contentType = this.parseCategory(item.category)

      if (!contentType) {
        this.log.debug(
          { title: item.title, category: item.category },
          'Skipping item with unknown category',
        )
        continue
      }

      const author = item.author ?? ''
      const guidKey = generateStableKey(item.guids)
      // Two friends can add the same title, and each of them needs it processed
      const stableKey =
        feedType === 'friends' ? `${author}|${guidKey}` : guidKey
      if (newCache.has(stableKey)) continue

      const cachedItem: CachedRssItem = {
        stableKey,
        title: item.title,
        type: contentType,
        guids: item.guids,
        thumb: normalizePosterPath(item.thumbnail?.url) ?? undefined,
        // Title case keeps RSS genres consistent with the genres the API sources store
        genres: parseGenres(item.keywords).map(normalizeGenre).filter(Boolean),
        author,
      }

      newCache.set(stableKey, cachedItem)

      if (!cache.items.has(stableKey)) {
        this.log.debug(
          { feed: feedType, title: item.title, author: cachedItem.author },
          'New RSS item detected',
        )
        newItems.push(cachedItem)
      }
    }

    cache.lastFetch = Date.now()
    cache.items = newCache
    cache.etag = etag
    for (const key of cache.retries.keys()) {
      if (!newCache.has(key)) cache.retries.delete(key)
    }

    return newItems
  }

  private parseCategory(category: string): 'movie' | 'show' | null {
    const normalized = category.toLowerCase().trim()
    if (normalized === 'movie' || normalized === 'movies') {
      return 'movie'
    }
    if (
      normalized === 'show' ||
      normalized === 'shows' ||
      normalized === 'tv'
    ) {
      return 'show'
    }
    return null
  }
}
