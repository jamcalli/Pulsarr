import type {
  EtagUserInfo,
  Friend,
  Item,
  TokenWatchlistItem,
} from '@root/types/plex.types.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkflowDeps } from '../../../../mocks/watchlist-workflow-deps.js'

vi.mock('@services/plex-watchlist/fetching/watchlist-fetcher.js', () => ({
  getOthersWatchlist: vi.fn(async () => new Map()),
}))

vi.mock('@services/plex-watchlist/orchestration/watchlist-sync.js', () => ({
  extractKeysAndRelationships: vi.fn(() => ({
    allKeys: new Set<string>(),
    userKeyMap: new Map(),
  })),
  getExistingItems: vi.fn(async () => []),
}))

vi.mock('@services/plex-watchlist/sync/item-categorizer.js', () => ({
  categorizeItems: vi.fn(() => ({
    brandNewItems: new Map(),
    existingItemsToLink: new Map(),
  })),
}))

vi.mock('@services/plex-watchlist/orchestration/item-processor.js', () => ({
  processAndSaveNewItems: vi.fn(async () => new Map()),
  linkExistingItemsOrCollect: vi.fn(async (toLink: Map<Friend, Set<Item>>) => ({
    linkedItems: [...toLink.values()].flatMap((items) => [...items]),
    failedKeys: [],
  })),
}))

vi.mock('@services/plex-watchlist/orchestration/removal-handler.js', () => ({
  handleLinkedItemsForLabelSync: vi.fn(async () => {}),
}))

import { getOthersWatchlist } from '@services/plex-watchlist/fetching/watchlist-fetcher.js'
import {
  linkExistingItemsOrCollect,
  processAndSaveNewItems,
} from '@services/plex-watchlist/orchestration/item-processor.js'
import { categorizeItems } from '@services/plex-watchlist/sync/item-categorizer.js'
import {
  handleNewFriend,
  handleRemovedFriend,
  syncSingleFriend,
} from '@services/watchlist-workflow/orchestration/friend-handler.js'

const NEW_FRIEND: EtagUserInfo = {
  userId: 42,
  username: 'friend',
  watchlistId: 'wl-42',
  isPrimary: false,
}

const FRIEND_KEY: Friend = {
  watchlistId: 'wl-42',
  username: 'friend',
  userId: 42,
}

function friendItem(key: string): Item {
  return {
    title: key,
    key,
    type: 'movie',
    guids: ['tmdb:1'],
    genres: [],
    user_id: NEW_FRIEND.userId,
    status: 'pending',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }
}

function tokenItem(key: string): TokenWatchlistItem {
  return { ...friendItem(key), id: key }
}

function stubFriendWatchlist() {
  vi.mocked(getOthersWatchlist).mockResolvedValue(
    new Map([[FRIEND_KEY, new Set([tokenItem('brand-new')])]]),
  )
  vi.mocked(categorizeItems).mockReturnValue({
    brandNewItems: new Map(),
    existingItemsToLink: new Map([
      [FRIEND_KEY, new Set([friendItem('linked')])],
    ]),
  })
  vi.mocked(processAndSaveNewItems).mockResolvedValue(
    new Map([[FRIEND_KEY, new Set([friendItem('brand-new')])]]),
  )
}

function createDeps() {
  const etagPoller = {
    establishBaseline: vi.fn(async () => {}),
    invalidateUser: vi.fn(),
  }

  const deps = createWorkflowDeps({
    config: { plexTokens: ['token'] },
    state: { etagPoller },
  })

  return { deps, etagPoller }
}

describe('syncSingleFriend', () => {
  it('returns brand new and linked items', async () => {
    const { deps } = createDeps()
    stubFriendWatchlist()

    expect(await syncSingleFriend(NEW_FRIEND, deps)).toEqual({
      brandNewItems: [friendItem('brand-new')],
      linkedItems: [friendItem('linked')],
      failedKeys: [],
    })
  })

  it('returns failed lookups and failed links beside the saved items', async () => {
    const { deps } = createDeps()
    stubFriendWatchlist()
    vi.mocked(processAndSaveNewItems).mockImplementationOnce(
      async (_items, _refresh, _deps, _progress, failedKeys) => {
        failedKeys?.push('lookup-failed')
        return new Map([[FRIEND_KEY, new Set([friendItem('brand-new')])]])
      },
    )
    vi.mocked(linkExistingItemsOrCollect).mockResolvedValueOnce({
      linkedItems: [],
      failedKeys: ['linked'],
    })

    expect(await syncSingleFriend(NEW_FRIEND, deps)).toEqual({
      brandNewItems: [friendItem('brand-new')],
      linkedItems: [],
      failedKeys: ['lookup-failed', 'linked'],
    })
  })
})

describe('syncSingleFriend watchlist fetch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stubFriendWatchlist()
  })

  it('throws when the fetch falls back to database rows', async () => {
    const { deps } = createDeps()
    vi.mocked(getOthersWatchlist).mockImplementationOnce(
      async (_log, _friends, _getItems, _progress, onFallback) => {
        onFallback?.(NEW_FRIEND.userId)
        return new Map([[FRIEND_KEY, new Set([tokenItem('stored')])]])
      },
    )

    await expect(syncSingleFriend(NEW_FRIEND, deps)).rejects.toThrow('friend')
    expect(processAndSaveNewItems).not.toHaveBeenCalled()
  })

  it('throws when neither Plex nor the database returned a watchlist', async () => {
    const { deps } = createDeps()
    vi.mocked(getOthersWatchlist).mockResolvedValueOnce(new Map())

    await expect(syncSingleFriend(NEW_FRIEND, deps)).rejects.toThrow('friend')
  })

  it('accepts an empty watchlist', async () => {
    const { deps } = createDeps()
    vi.mocked(getOthersWatchlist).mockResolvedValueOnce(
      new Map([[FRIEND_KEY, new Set<TokenWatchlistItem>()]]),
    )

    expect(await syncSingleFriend(NEW_FRIEND, deps)).toEqual({
      brandNewItems: [],
      linkedItems: [],
      failedKeys: [],
    })
  })
})

describe('handleNewFriend', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('establishes the baseline', async () => {
    const { deps, etagPoller } = createDeps()

    await handleNewFriend(NEW_FRIEND, deps)

    expect(etagPoller.establishBaseline).toHaveBeenCalledWith(NEW_FRIEND)
  })

  it('skips the baseline in RSS mode', async () => {
    const { deps, etagPoller } = createDeps()
    deps.state.rssMode = true

    await handleNewFriend(NEW_FRIEND, deps)

    expect(etagPoller.establishBaseline).not.toHaveBeenCalled()
  })

  it('does nothing without an etag poller', async () => {
    const { deps } = createDeps()
    deps.state.etagPoller = null

    await expect(handleNewFriend(NEW_FRIEND, deps)).resolves.toBeUndefined()
  })
})

describe('handleRemovedFriend', () => {
  it('invalidates the removed friend watchlist', () => {
    const { deps, etagPoller } = createDeps()

    handleRemovedFriend(NEW_FRIEND, deps)

    expect(etagPoller.invalidateUser).toHaveBeenCalledWith(
      NEW_FRIEND.userId,
      NEW_FRIEND.watchlistId,
    )
  })
})
