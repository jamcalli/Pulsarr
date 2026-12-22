import type {
  RssDiffResult,
  RssResponse,
  RssWatchlistItem,
} from '@root/types/plex.types.js'
import { RssFeedCacheManager } from '@services/plex-watchlist/cache/rss-feed-cache.js'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockLogger } from '../../../../mocks/logger.js'
import { server } from '../../../../setup/msw-setup.js'

const SELF_URL = 'https://rss.plex.tv/test-feed'
const FRIENDS_URL = 'https://rss.plex.tv/test-friends-feed'

function rssItem(title: string, guid: string): RssWatchlistItem {
  return {
    title,
    pubDate: '2024-01-01',
    link: `https://example.com/${guid}`,
    description: `${title} description`,
    category: 'movie',
    credits: [],
    thumbnail: { url: 'https://example.com/thumb.jpg' },
    guids: [guid],
    keywords: ['Action'],
  }
}

function rssBody(items: RssWatchlistItem[]): RssResponse {
  return {
    title: 'Watchlist',
    description: 'Test watchlist',
    links: { self: 'test' },
    items,
  }
}

interface FeedState {
  tag: string
  body: RssResponse
  seen: Array<string | null>
}

function serveFeed(url: string, state: FeedState) {
  return http.get(url, ({ request }) => {
    const ifNoneMatch = request.headers.get('if-none-match')
    state.seen.push(ifNoneMatch)
    if (ifNoneMatch === state.tag) {
      return new HttpResponse(null, {
        status: 304,
        headers: { ETag: state.tag },
      })
    }
    return HttpResponse.json(state.body, { headers: { ETag: state.tag } })
  })
}

describe('RssFeedCacheManager', () => {
  const mockLogger = createMockLogger()

  afterEach(() => {
    server.resetHandlers()
  })

  const baseItems = [
    rssItem('Movie One', 'tmdb://1'),
    rssItem('Movie Two', 'tmdb://2'),
  ]

  it('sends the primed ETag and reports no change on 304', async () => {
    const state: FeedState = {
      tag: '"etag-1"',
      body: rssBody(baseItems),
      seen: [],
    }
    server.use(serveFeed(SELF_URL, state))
    const manager = new RssFeedCacheManager(mockLogger)

    await manager.primeCaches(SELF_URL, undefined, 'token')
    const result = await manager.checkSelfFeed(SELF_URL, 'token')

    expect(state.seen).toEqual([null, '"etag-1"'])
    expect(result).toEqual({
      feed: 'self',
      changed: false,
      newItems: [],
      totalItems: 2,
    })
  })

  it('reports only the new item when the ETag changes, then sends the new ETag', async () => {
    const state: FeedState = {
      tag: '"etag-1"',
      body: rssBody(baseItems),
      seen: [],
    }
    server.use(serveFeed(SELF_URL, state))
    const manager = new RssFeedCacheManager(mockLogger)

    await manager.primeCaches(SELF_URL, undefined, 'token')

    state.tag = '"etag-2"'
    state.body = rssBody([...baseItems, rssItem('Movie Three', 'tmdb://3')])

    const changed = await manager.checkSelfFeed(SELF_URL, 'token')
    expect(changed.changed).toBe(true)
    expect(changed.newItems).toHaveLength(1)
    expect(changed.newItems[0]?.title).toBe('Movie Three')
    expect(changed.totalItems).toBe(3)

    const unchanged = await manager.checkSelfFeed(SELF_URL, 'token')
    expect(state.seen).toEqual([null, '"etag-1"', '"etag-2"'])
    expect(unchanged.changed).toBe(false)
    expect(unchanged.newItems).toEqual([])
    expect(unchanged.totalItems).toBe(3)
  })

  it('sends no If-None-Match after clearCaches', async () => {
    const state: FeedState = {
      tag: '"etag-1"',
      body: rssBody(baseItems),
      seen: [],
    }
    server.use(serveFeed(SELF_URL, state))
    const manager = new RssFeedCacheManager(mockLogger)

    await manager.primeCaches(SELF_URL, undefined, 'token')
    manager.clearCaches()
    await manager.checkSelfFeed(SELF_URL, 'token')

    expect(state.seen).toEqual([null, null])
  })

  it('sends no Plex token on the raw feed fetch', async () => {
    const tokens: Array<string | null> = []
    server.use(
      http.get(SELF_URL, ({ request }) => {
        tokens.push(request.headers.get('x-plex-token'))
        return HttpResponse.json(rssBody(baseItems))
      }),
    )
    const manager = new RssFeedCacheManager(mockLogger)

    await manager.primeCaches(SELF_URL, undefined, 'secret-token')
    await manager.checkSelfFeed(SELF_URL, 'secret-token')

    expect(tokens).toEqual([null, null])
  })

  it('keeps self and friends caches independent on a friends 304', async () => {
    const selfState: FeedState = {
      tag: '"self-1"',
      body: rssBody(baseItems),
      seen: [],
    }
    const friendsState: FeedState = {
      tag: '"friends-1"',
      body: rssBody([rssItem('Friend Movie', 'tmdb://9')]),
      seen: [],
    }
    server.use(
      serveFeed(SELF_URL, selfState),
      serveFeed(FRIENDS_URL, friendsState),
    )
    const manager = new RssFeedCacheManager(mockLogger)

    await manager.primeCaches(SELF_URL, FRIENDS_URL, 'token')
    const before = manager.getCacheStats()

    const result = await manager.checkFriendsFeed(FRIENDS_URL, 'token')
    const after = manager.getCacheStats()

    expect(friendsState.seen).toEqual([null, '"friends-1"'])
    expect(selfState.seen).toEqual([null])
    expect(result.changed).toBe(false)
    expect(result.totalItems).toBe(1)
    expect(after.self).toEqual(before.self)
    expect(after.friends.itemCount).toBe(1)
  })

  describe('retryItems', () => {
    const NOW = 1_000_000
    let state: FeedState
    let manager: RssFeedCacheManager

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: NOW })
      state = { tag: '"etag-1"', body: rssBody(baseItems), seen: [] }
      server.use(serveFeed(SELF_URL, state))
      manager = new RssFeedCacheManager(mockLogger)
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    const check = () => manager.checkSelfFeed(SELF_URL, 'token')
    const titles = (result: RssDiffResult) =>
      result.newItems.map((i) => i.title)

    async function failMovieTwo() {
      const { newItems } = await check()
      const failed = newItems.filter((i) => i.title === 'Movie Two')
      manager.retryItems('self', failed)
      return failed
    }

    it('reports the item again on a 304 once it is due, and only once', async () => {
      await failMovieTwo()

      vi.setSystemTime(NOW + 9_999)
      expect(await check()).toMatchObject({ changed: false, newItems: [] })

      vi.setSystemTime(NOW + 10_000)
      const due = await check()
      expect(due.changed).toBe(true)
      expect(titles(due)).toEqual(['Movie Two'])

      vi.setSystemTime(NOW + 10_000_000)
      expect(await check()).toMatchObject({ changed: false, newItems: [] })
      expect(state.seen).toEqual([null, ...Array(3).fill('"etag-1"')])
    })

    it('doubles the delay with each failure up to five minutes', async () => {
      const failed = await failMovieTwo()
      const delays: number[] = []

      for (let attempt = 0; attempt < 7; attempt++) {
        const failedAt = Date.now()
        for (let step = 0; step < 200; step++) {
          if ((await check()).newItems.length > 0) break
          vi.setSystemTime(Date.now() + 5_000)
        }
        delays.push((Date.now() - failedAt) / 1000)
        manager.retryItems('self', failed)
      }

      expect(delays).toEqual([10, 20, 40, 80, 160, 300, 300])
    })

    it('reports a due retry beside a new item, each once', async () => {
      await failMovieTwo()
      state.tag = '"etag-2"'
      state.body = rssBody([...baseItems, rssItem('Movie Three', 'tmdb://3')])
      vi.setSystemTime(NOW + 10_000)

      expect(titles(await check())).toEqual(['Movie Three', 'Movie Two'])
    })

    it('drops the retry of an item that left the feed, and starts over when it returns', async () => {
      await failMovieTwo()
      state.tag = '"etag-2"'
      state.body = rssBody([baseItems[0]])
      vi.setSystemTime(NOW + 10_000)
      expect((await check()).newItems).toEqual([])

      state.tag = '"etag-3"'
      state.body = rssBody(baseItems)
      expect(titles(await check())).toEqual(['Movie Two'])
    })

    it('ignores a retry for an item no longer in the feed', async () => {
      const failed = await failMovieTwo()
      state.tag = '"etag-2"'
      state.body = rssBody([baseItems[0]])
      await check()

      manager.retryItems('self', failed)
      vi.setSystemTime(NOW + 10_000)

      expect((await check()).newItems).toEqual([])
    })

    it('reports no retries from a failed fetch and keeps them for the next one', async () => {
      await failMovieTwo()
      vi.setSystemTime(NOW + 10_000)
      server.use(
        http.get(SELF_URL, () => new HttpResponse(null, { status: 503 }), {
          once: true,
        }),
      )

      expect((await check()).newItems).toEqual([])
      expect(titles(await check())).toEqual(['Movie Two'])
    })

    it('clears retries with the caches', async () => {
      await failMovieTwo()
      manager.clearCaches()
      await manager.primeCaches(SELF_URL, undefined, 'token')
      vi.setSystemTime(NOW + 10_000)

      expect((await check()).newItems).toEqual([])
    })

    it('leaves the other feed alone', async () => {
      server.use(
        serveFeed(FRIENDS_URL, {
          tag: '"friends-1"',
          body: rssBody(baseItems),
          seen: [],
        }),
      )
      await manager.primeCaches(undefined, FRIENDS_URL, 'token')
      await failMovieTwo()
      vi.setSystemTime(NOW + 10_000)

      const friends = await manager.checkFriendsFeed(FRIENDS_URL, 'token')

      expect(friends.newItems).toEqual([])
    })
  })

  it('reports a title again when a second friend adds it, but not in the self feed', async () => {
    const byAuthor = (author: string) => ({ ...baseItems[0], author })
    const body = rssBody([byAuthor('uuid-a')])
    const selfState: FeedState = { tag: '"1"', body, seen: [] }
    const friendsState: FeedState = { tag: '"1"', body, seen: [] }
    server.use(
      serveFeed(SELF_URL, selfState),
      serveFeed(FRIENDS_URL, friendsState),
    )
    const manager = new RssFeedCacheManager(mockLogger)
    await manager.primeCaches(SELF_URL, FRIENDS_URL, 'token')

    for (const state of [selfState, friendsState]) {
      state.tag = '"2"'
      state.body = rssBody([byAuthor('uuid-b'), byAuthor('uuid-a')])
    }
    const friends = await manager.checkFriendsFeed(FRIENDS_URL, 'token')
    const self = await manager.checkSelfFeed(SELF_URL, 'token')

    expect(friends.newItems.map((i) => i.author)).toEqual(['uuid-b'])
    expect(self.newItems).toEqual([])
  })

  it('reports an item listed twice in the feed once', async () => {
    server.use(
      serveFeed(SELF_URL, {
        tag: '"1"',
        body: rssBody([baseItems[0], baseItems[0]]),
        seen: [],
      }),
    )
    const manager = new RssFeedCacheManager(mockLogger)

    const result = await manager.checkSelfFeed(SELF_URL, 'token')

    expect(result.newItems).toHaveLength(1)
  })
})
