import type { Config } from '@root/types/config.types.js'
import type {
  DiscoverWatchlistResponse,
  EtagPollItem,
  EtagPollResult,
  EtagUserInfo,
  Friend,
  GraphQLWatchlistPollResponse,
  WatchlistEtagCache,
} from '@root/types/plex.types.js'
import { errorMessage } from '@utils/error-message.js'
import type { FastifyBaseLogger } from 'fastify'
import pLimit from 'p-limit'
import {
  communityHeaders,
  discoverHeaders,
  discoverItemKey,
  PLEX_API_TIMEOUT_MS,
} from '../api/helpers.js'

const ETAG_CACHE_SIZE = 50

const FRIEND_ITEMS_QUERY = `query GetFriendWatchlistItems($user: UserInput!) {
  userV2(user: $user) {
    ... on User {
      watchlist(first: ${ETAG_CACHE_SIZE}) {
        nodes { id title type }
      }
    }
  }
}`

const STAGGERED_CYCLE_MS = 5 * 60 * 1000

const STAGGERED_JITTER_PERCENT = 0.1

export class EtagPoller {
  /** ETag cache keyed by 'primary:{userId}' or 'friend:{watchlistId}' */
  private cache = new Map<string, WatchlistEtagCache>()

  /** Baselines belong to one account, so a token change invalidates them */
  private cacheToken: string | null = null

  private staggeredTimer: NodeJS.Timeout | null = null

  private isStaggeredPollingActive = false

  private staggeredPrimaryUser: EtagUserInfo | null = null

  private staggeredUserQueue: EtagUserInfo[] = []

  private staggeredCurrentIndex = 0

  private onUserChangedCallback:
    | ((result: EtagPollResult) => Promise<EtagPollItem[]>)
    | null = null

  private onCycleStartCallback: (() => Promise<EtagUserInfo[]>) | null = null

  /** Bumped on every start and stop so callbacks of a previous loop cannot re-arm the timer */
  private staggeredGeneration = 0

  // Read through the getter because the poller outlives config updates, which reassign fastify.config
  constructor(
    private readonly getConfig: () => Config,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** For newly added friends. A failed fetch saves an empty list, so the next poll reports every item. */
  async establishBaseline(user: EtagUserInfo): Promise<void> {
    const token = this.getConfig().plexTokens?.[0]
    if (!token) {
      this.log.warn('Cannot establish baseline: no Plex token configured')
      return
    }
    this.adoptToken(token)

    if (user.isPrimary) {
      await this.establishPrimaryBaseline(token, user.userId)
    } else if (user.watchlistId) {
      const friend: Friend = {
        watchlistId: user.watchlistId,
        username: user.username,
        userId: user.userId,
      }
      const fetched = await this.fetchFriendItems(token, friend, user.userId)
      this.cacheFriendItems(friend, 'error' in fetched ? [] : fetched.items)
    }

    this.log.debug(
      { userId: user.userId, username: user.username },
      'Watchlist baseline established',
    )
  }

  /** Users with a saved list keep it, since a refresh would hide items added since the last poll. */
  async establishAllBaselines(
    primaryUserId: number,
    friends: EtagUserInfo[],
  ): Promise<void> {
    const token = this.getConfig().plexTokens?.[0]
    if (!token) {
      this.log.warn('Cannot establish baselines: no Plex token configured')
      return
    }
    this.adoptToken(token)

    if (!this.cache.has(`primary:${primaryUserId}`)) {
      await this.establishPrimaryBaseline(token, primaryUserId)
      this.log.debug(
        { userId: primaryUserId },
        'Primary user watchlist baseline established',
      )
    }

    const limit = pLimit(2)
    const friendsWithoutBaseline = friends.filter(
      (user): user is EtagUserInfo & { watchlistId: string } =>
        typeof user.watchlistId === 'string' &&
        !this.cache.has(this.cacheKey(user)),
    )
    await Promise.all(
      friendsWithoutBaseline.map((user) =>
        limit(async () => {
          const friend: Friend = {
            watchlistId: user.watchlistId,
            username: user.username,
            userId: user.userId,
          }
          await this.establishFriendBaseline(token, friend, user.userId)
        }),
      ),
    )

    this.log.debug(
      { friendCount: friends.length },
      'Watchlist baselines established for all users',
    )
  }

  async checkAllEtags(
    primaryUserId: number,
    friends: EtagUserInfo[],
  ): Promise<EtagPollResult[]> {
    const token = this.getConfig().plexTokens?.[0]
    if (!token) {
      this.log.warn('Cannot check watchlists: no Plex token configured')
      return []
    }
    this.adoptToken(token)

    const results: EtagPollResult[] = []

    const primaryResult = await this.checkPrimary(token, primaryUserId)
    if (primaryResult.changed || primaryResult.error) {
      results.push(primaryResult)
    }

    const limit = pLimit(2)
    const friendsWithWatchlist = friends.filter(
      (user): user is EtagUserInfo & { watchlistId: string } =>
        typeof user.watchlistId === 'string',
    )
    const friendResults = await Promise.all(
      friendsWithWatchlist.map((user) =>
        limit(async () => {
          const friend: Friend = {
            watchlistId: user.watchlistId,
            username: user.username,
            userId: user.userId,
          }
          return this.checkFriend(token, friend, user.userId)
        }),
      ),
    )

    for (const result of friendResults) {
      if (result.changed || result.error) {
        results.push(result)
      }
    }

    const changedCount = results.filter((r) => r.changed).length
    const errorCount = results.filter((r) => r.error).length
    this.log.debug(
      { changedCount, errorCount, totalChecked: 1 + friends.length },
      'Watchlist change check completed',
    )

    return results
  }

  getCachedItems(user: EtagUserInfo): EtagPollItem[] {
    return this.cache.get(this.cacheKey(user))?.items ?? []
  }

  private cacheKey(user: EtagUserInfo): string {
    return user.isPrimary
      ? `primary:${user.userId}`
      : `friend:${user.watchlistId}`
  }

  /** The next check of that user reports these items as new again. */
  forgetItems(user: EtagUserInfo, items: EtagPollItem[]): void {
    if (items.length === 0) return
    const cached = this.cache.get(this.cacheKey(user))
    if (!cached) return

    cached.items = this.diffItems(cached.items, items)
    // A kept ETag would answer the next check with a 304 and hide these items
    cached.etag = null
  }

  invalidateUser(userId: number, watchlistId?: string): void {
    const primaryKey = `primary:${userId}`
    const friendKey = watchlistId ? `friend:${watchlistId}` : null

    if (this.cache.has(primaryKey)) {
      this.cache.delete(primaryKey)
      this.log.debug({ userId }, 'Cleared primary user watchlist cache')
    }

    if (friendKey && this.cache.has(friendKey)) {
      this.cache.delete(friendKey)
      this.log.debug({ userId, watchlistId }, 'Cleared friend watchlist cache')
    }
  }

  clearCache(): void {
    this.cache.clear()
    this.log.debug('Watchlist cache cleared')
  }

  private adoptToken(token: string): void {
    if (this.cacheToken !== null && this.cacheToken !== token) {
      this.log.info('Plex token changed, discarding ETag baselines')
      this.cache.clear()
    }
    this.cacheToken = token
  }

  getCache(): Map<string, WatchlistEtagCache> {
    return new Map(this.cache)
  }

  /** onUserChanged returns the items to report again on the next poll, and a throw means all of them. */
  startStaggeredPolling(
    primaryUserId: number,
    friends: EtagUserInfo[],
    onUserChanged: (result: EtagPollResult) => Promise<EtagPollItem[]>,
    onCycleStart: () => Promise<EtagUserInfo[]>,
  ): void {
    if (this.isStaggeredPollingActive) {
      this.log.warn('Staggered polling already active')
      return
    }

    this.isStaggeredPollingActive = true
    this.staggeredGeneration++
    this.onUserChangedCallback = onUserChanged
    this.onCycleStartCallback = onCycleStart

    this.staggeredPrimaryUser = {
      userId: primaryUserId,
      username: 'Primary',
      isPrimary: true,
    }

    this.staggeredUserQueue = [this.staggeredPrimaryUser, ...friends]
    this.staggeredCurrentIndex = 0

    this.log.debug(
      { userCount: this.staggeredUserQueue.length },
      'Starting staggered ETag polling (5-minute cycles)',
    )

    this.startNextCycle(this.staggeredGeneration)
  }

  stopStaggeredPolling(): void {
    if (this.staggeredTimer) {
      clearTimeout(this.staggeredTimer)
      this.staggeredTimer = null
    }

    this.isStaggeredPollingActive = false
    this.staggeredGeneration++
    this.staggeredPrimaryUser = null
    this.staggeredUserQueue = []
    this.staggeredCurrentIndex = 0
    this.onUserChangedCallback = null
    this.onCycleStartCallback = null

    this.log.debug('Staggered polling stopped')
  }

  isStaggeredPolling(): boolean {
    return this.isStaggeredPollingActive
  }

  /** A generation makes the cache write conditional on that staggered loop still being current */
  async checkUser(
    user: EtagUserInfo,
    generation?: number,
  ): Promise<EtagPollResult> {
    const token = this.getConfig().plexTokens?.[0]
    if (!token) {
      return {
        changed: false,
        userId: user.userId,
        isPrimary: user.isPrimary,
        newItems: [],
        error: 'No Plex token configured',
      }
    }
    this.adoptToken(token)

    if (user.isPrimary) {
      return this.checkPrimary(token, user.userId, generation)
    }

    if (!user.watchlistId) {
      return {
        changed: false,
        userId: user.userId,
        isPrimary: false,
        newItems: [],
        error: 'Friend missing watchlistId',
      }
    }

    const friend: Friend = {
      watchlistId: user.watchlistId,
      username: user.username,
      userId: user.userId,
    }
    return this.checkFriend(token, friend, user.userId, generation)
  }

  private async startNextCycle(generation: number): Promise<void> {
    if (!this.isLoopCurrent(generation)) return

    if (this.onCycleStartCallback) {
      try {
        const updatedFriends = await this.onCycleStartCallback()
        if (!this.isLoopCurrent(generation)) return

        if (this.staggeredPrimaryUser) {
          this.staggeredUserQueue = [
            this.staggeredPrimaryUser,
            ...updatedFriends,
          ]
        } else {
          this.staggeredUserQueue = updatedFriends
        }

        this.log.debug(
          { userCount: this.staggeredUserQueue.length },
          'Staggered polling cycle started with refreshed friend list',
        )
      } catch (error) {
        this.log.error({ error }, 'Failed to refresh friends at cycle start')
      }
    }

    if (!this.isLoopCurrent(generation)) return

    this.staggeredCurrentIndex = 0

    this.scheduleNextUserCheck(generation)
  }

  private isLoopCurrent(generation: number): boolean {
    return (
      this.isStaggeredPollingActive && generation === this.staggeredGeneration
    )
  }

  private isStaleLoop(generation: number | undefined): boolean {
    return generation !== undefined && !this.isLoopCurrent(generation)
  }

  private scheduleNextUserCheck(generation: number): void {
    if (!this.isLoopCurrent(generation)) return

    const userCount = this.staggeredUserQueue.length
    if (userCount === 0) {
      this.staggeredTimer = setTimeout(
        () => this.startNextCycle(generation),
        STAGGERED_CYCLE_MS,
      )
      return
    }

    const baseInterval = STAGGERED_CYCLE_MS / (userCount + 1)

    const jitterRange = baseInterval * STAGGERED_JITTER_PERCENT
    const jitter = (Math.random() * 2 - 1) * jitterRange
    const interval = Math.max(1000, baseInterval + jitter)

    this.staggeredTimer = setTimeout(
      () => this.pollNextUser(generation),
      interval,
    )
  }

  private async pollNextUser(generation: number): Promise<void> {
    if (!this.isLoopCurrent(generation)) return

    const user = this.staggeredUserQueue[this.staggeredCurrentIndex]

    if (user) {
      try {
        const result = await this.checkUser(user, generation)
        if (!this.isLoopCurrent(generation)) return

        if (result.changed && result.newItems.length > 0) {
          if (this.onUserChangedCallback) {
            let unprocessed = result.newItems
            try {
              unprocessed = await this.onUserChangedCallback(result)
            } finally {
              if (this.isLoopCurrent(generation)) {
                this.forgetItems(user, unprocessed)
              }
            }
          }
        }
      } catch (error) {
        this.log.error(
          { error, userId: user.userId, username: user.username },
          'Error during staggered poll',
        )
      }

      if (!this.isLoopCurrent(generation)) return
      this.staggeredCurrentIndex++
    }

    if (this.staggeredCurrentIndex >= this.staggeredUserQueue.length) {
      this.startNextCycle(generation).catch((error) => {
        this.log.error({ error }, 'Error starting next polling cycle')
      })
    } else {
      this.scheduleNextUserCheck(generation)
    }
  }

  private async establishPrimaryBaseline(
    token: string,
    userId: number,
    generation?: number,
  ): Promise<void> {
    const cacheKey = `primary:${userId}`

    const url = new URL(
      'https://discover.provider.plex.tv/library/sections/watchlist/all',
    )
    url.searchParams.append('X-Plex-Container-Start', '0')
    url.searchParams.append('X-Plex-Container-Size', String(ETAG_CACHE_SIZE))

    try {
      const response = await fetch(url.toString(), {
        headers: discoverHeaders(token),
        signal: AbortSignal.timeout(PLEX_API_TIMEOUT_MS),
      })

      if (!response.ok) {
        this.log.warn(
          { userId, status: response.status },
          'Failed to establish primary baseline',
        )
        return
      }

      const etag = response.headers.get('etag')
      const data = (await response.json()) as DiscoverWatchlistResponse
      if (!data.MediaContainer) {
        this.log.warn({ userId }, 'Primary baseline response has no watchlist')
        return
      }
      const items = this.parseDiscoverItems(data.MediaContainer)
      if (this.isStaleLoop(generation)) return

      if (!etag) {
        this.log.warn(
          { userId },
          'Primary baseline response missing ETag header - caching items without ETag',
        )
      }
      this.cache.set(cacheKey, {
        etag,
        lastCheck: Date.now(),
        items,
      })
    } catch (error) {
      this.log.error({ error, userId }, 'Error establishing primary baseline')
    }
  }

  private async establishFriendBaseline(
    token: string,
    friend: Friend,
    userId: number,
    generation?: number,
  ): Promise<void> {
    const fetched = await this.fetchFriendItems(token, friend, userId)
    if ('error' in fetched || this.isStaleLoop(generation)) return

    this.cacheFriendItems(friend, fetched.items)
  }

  /** Never throws, a failed request is logged and comes back as an error. */
  private async fetchFriendItems(
    token: string,
    friend: Friend,
    userId: number,
  ): Promise<{ items: EtagPollItem[] } | { error: string }> {
    try {
      const response = await fetch('https://community.plex.tv/api', {
        method: 'POST',
        headers: communityHeaders(token),
        body: JSON.stringify({
          query: FRIEND_ITEMS_QUERY,
          variables: { user: { id: friend.watchlistId } },
        }),
        signal: AbortSignal.timeout(PLEX_API_TIMEOUT_MS),
      })

      if (!response.ok) {
        const error = `GraphQL fetch error: ${response.status}`
        this.log.warn(
          { userId, username: friend.username, status: response.status },
          error,
        )
        return { error }
      }

      const data = (await response.json()) as GraphQLWatchlistPollResponse

      if (data.errors?.length) {
        const error = `GraphQL errors: ${data.errors.map((e) => e.message).join(', ')}`
        this.log.warn(
          { userId, username: friend.username, errors: data.errors },
          error,
        )
        return { error }
      }

      const nodes = data.data?.userV2?.watchlist?.nodes
      if (!nodes) {
        const error = 'GraphQL response has no watchlist'
        this.log.debug({ userId, username: friend.username }, error)
        return { error }
      }

      return {
        items: nodes.map(({ id, title, type }) => ({ id, title, type })),
      }
    } catch (error) {
      this.log.error(
        { error, userId, username: friend.username },
        'Error fetching friend watchlist',
      )
      return { error: errorMessage(error) }
    }
  }

  private cacheFriendItems(friend: Friend, items: EtagPollItem[]): void {
    this.cache.set(`friend:${friend.watchlistId}`, {
      etag: null,
      lastCheck: Date.now(),
      items,
    })
  }

  private async checkPrimary(
    token: string,
    userId: number,
    generation?: number,
  ): Promise<EtagPollResult> {
    const cacheKey = `primary:${userId}`
    const cached = this.cache.get(cacheKey)

    if (!cached) {
      await this.establishPrimaryBaseline(token, userId, generation)
      return { changed: false, userId, isPrimary: true, newItems: [] }
    }

    const url = new URL(
      'https://discover.provider.plex.tv/library/sections/watchlist/all',
    )
    url.searchParams.append('X-Plex-Container-Start', '0')
    url.searchParams.append('X-Plex-Container-Size', String(ETAG_CACHE_SIZE))

    try {
      const headers = discoverHeaders(token)
      if (cached.etag) {
        headers['If-None-Match'] = cached.etag
      }

      const response = await fetch(url.toString(), {
        headers,
        signal: AbortSignal.timeout(PLEX_API_TIMEOUT_MS),
      })

      if (response.status === 304) {
        return { changed: false, userId, isPrimary: true, newItems: [] }
      }

      if (!response.ok) {
        const errorMsg = `Primary API error: ${response.status}`
        this.log.warn({ userId, status: response.status }, errorMsg)
        return {
          changed: false,
          userId,
          isPrimary: true,
          newItems: [],
          error: errorMsg,
        }
      }

      const newEtag = response.headers.get('etag')
      const data = (await response.json()) as DiscoverWatchlistResponse
      if (!data.MediaContainer) {
        const errorMsg = 'Primary API response has no watchlist'
        this.log.warn({ userId }, errorMsg)
        return {
          changed: false,
          userId,
          isPrimary: true,
          newItems: [],
          error: errorMsg,
        }
      }
      const freshItems = this.parseDiscoverItems(data.MediaContainer)

      if (this.isStaleLoop(generation)) {
        return { changed: false, userId, isPrimary: true, newItems: [] }
      }

      const newItems = this.diffItems(freshItems, cached.items)

      if (!newEtag) {
        this.log.warn(
          { userId },
          'Primary API response missing ETag header - caching items without ETag',
        )
      }
      this.cache.set(cacheKey, {
        etag: newEtag,
        lastCheck: Date.now(),
        items: freshItems,
      })

      if (newItems.length > 0) {
        this.log.debug(
          { userId, newItemCount: newItems.length },
          'Primary watchlist has new items',
        )
      }

      return { changed: newItems.length > 0, userId, isPrimary: true, newItems }
    } catch (error) {
      const errorMsg = errorMessage(error)
      this.log.error({ error, userId }, 'Error checking primary watchlist')
      return {
        changed: false,
        userId,
        isPrimary: true,
        newItems: [],
        error: errorMsg,
      }
    }
  }

  private async checkFriend(
    token: string,
    friend: Friend,
    userId: number,
    generation?: number,
  ): Promise<EtagPollResult> {
    const unchanged = { changed: false, userId, isPrimary: false, newItems: [] }
    const cached = this.cache.get(`friend:${friend.watchlistId}`)

    if (!cached) {
      await this.establishFriendBaseline(token, friend, userId, generation)
      return unchanged
    }

    const fetched = await this.fetchFriendItems(token, friend, userId)
    if ('error' in fetched) return { ...unchanged, error: fetched.error }
    if (this.isStaleLoop(generation)) return unchanged

    const newItems = this.diffItems(fetched.items, cached.items)
    this.cacheFriendItems(friend, fetched.items)

    if (newItems.length > 0) {
      this.log.debug(
        { userId, username: friend.username, newItemCount: newItems.length },
        'Friend watchlist has new items',
      )
    }

    return {
      changed: newItems.length > 0,
      userId,
      isPrimary: false,
      newItems,
    }
  }

  private parseDiscoverItems(
    container: NonNullable<DiscoverWatchlistResponse['MediaContainer']>,
  ): EtagPollItem[] {
    return (container.Metadata ?? [])
      .filter((m) => m.key || m.ratingKey)
      .map((m) => {
        const key = discoverItemKey(m.key)
        return {
          id: key ?? m.ratingKey ?? '',
          title: m.title ?? 'Unknown',
          type: m.type ?? 'unknown',
        }
      })
  }

  private diffItems(
    freshItems: EtagPollItem[],
    cachedItems: EtagPollItem[],
  ): EtagPollItem[] {
    const cachedIds = new Set(cachedItems.map((item) => item.id))
    return freshItems.filter((item) => !cachedIds.has(item.id))
  }
}
