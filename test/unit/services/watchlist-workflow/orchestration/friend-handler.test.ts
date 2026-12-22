import type {
  EtagUserInfo,
  Friend,
  Item,
  TokenWatchlistItem,
  UserMapEntry,
} from '@root/types/plex.types.js'
import type { WorkflowDeps } from '@services/watchlist-workflow/types.js'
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

vi.mock('@services/watchlist-workflow/routing/health-checker.js', () => ({
  checkHealthAndQueueIfUnavailable: vi.fn(async () => ({
    health: {
      available: true,
      sonarrUnavailable: [],
      radarrUnavailable: [],
      plexServerUnreachable: false,
    },
    shouldRoute: true,
  })),
}))

vi.mock('@services/watchlist-workflow/routing/item-router.js', () => ({
  routeEnrichedItemsForUser: vi.fn(async () => {}),
}))

vi.mock(
  '@services/watchlist-workflow/attribution/approval-attributor.js',
  () => ({
    updateAutoApprovalUserAttribution: vi.fn(async () => {}),
  }),
)

import { getOthersWatchlist } from '@services/plex-watchlist/fetching/watchlist-fetcher.js'
import {
  linkExistingItemsOrCollect,
  processAndSaveNewItems,
} from '@services/plex-watchlist/orchestration/item-processor.js'
import { categorizeItems } from '@services/plex-watchlist/sync/item-categorizer.js'
import { updateAutoApprovalUserAttribution } from '@services/watchlist-workflow/attribution/approval-attributor.js'
import {
  handleNewFriendEtagMode,
  handleNewFriendFullMode,
  handleRemovedFriend,
  processFriendChanges,
  syncSingleFriend,
} from '@services/watchlist-workflow/orchestration/friend-handler.js'
import { checkHealthAndQueueIfUnavailable } from '@services/watchlist-workflow/routing/health-checker.js'
import { routeEnrichedItemsForUser } from '@services/watchlist-workflow/routing/item-router.js'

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
    config: { skipIfExistsOnPlex: false, plexTokens: ['token'] },
    state: { etagPoller, deferredRoutingQueue: { enqueue: vi.fn() } },
  })
  const state = deps.state

  const parts = {
    etagPoller,
    scheduleDebouncedStatusSync: vi
      .spyOn(state, 'scheduleDebouncedStatusSync')
      .mockImplementation(() => {}),
  }

  return { deps, parts, state }
}

describe('handleNewFriendEtagMode', () => {
  let deps: WorkflowDeps
  let parts: ReturnType<typeof createDeps>['parts']

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(checkHealthAndQueueIfUnavailable).mockResolvedValue({
      health: {
        available: true,
        sonarrUnavailable: [],
        radarrUnavailable: [],
        plexServerUnreachable: false,
      },
      shouldRoute: true,
    })
    stubFriendWatchlist()

    const created = createDeps()
    deps = created.deps
    parts = created.parts
  })

  it('routes brand new and linked items, then establishes the baseline', async () => {
    const result = await handleNewFriendEtagMode(NEW_FRIEND, deps)

    expect(routeEnrichedItemsForUser).toHaveBeenCalledWith(
      NEW_FRIEND.userId,
      [friendItem('brand-new'), friendItem('linked')],
      deps,
    )
    expect(updateAutoApprovalUserAttribution).toHaveBeenCalledTimes(1)
    expect(parts.scheduleDebouncedStatusSync).toHaveBeenCalledTimes(1)
    expect(parts.etagPoller.establishBaseline).toHaveBeenCalledWith(NEW_FRIEND)
    expect(result).toEqual({ success: true, itemsRouted: 2 })
  })

  it('skips routing but still establishes the baseline when queued instead', async () => {
    vi.mocked(checkHealthAndQueueIfUnavailable).mockResolvedValue({
      health: {
        available: false,
        sonarrUnavailable: [1],
        radarrUnavailable: [],
        plexServerUnreachable: false,
      },
      shouldRoute: false,
    })

    const result = await handleNewFriendEtagMode(NEW_FRIEND, deps)

    expect(routeEnrichedItemsForUser).not.toHaveBeenCalled()
    expect(updateAutoApprovalUserAttribution).not.toHaveBeenCalled()
    expect(parts.etagPoller.establishBaseline).toHaveBeenCalledWith(NEW_FRIEND)
    expect(result).toEqual({ success: true, itemsRouted: 2 })
  })

  it('does not check health when the friend watchlist is empty', async () => {
    vi.mocked(getOthersWatchlist).mockResolvedValue(
      new Map([[FRIEND_KEY, new Set<TokenWatchlistItem>()]]),
    )

    const result = await handleNewFriendEtagMode(NEW_FRIEND, deps)

    expect(checkHealthAndQueueIfUnavailable).not.toHaveBeenCalled()
    expect(routeEnrichedItemsForUser).not.toHaveBeenCalled()
    expect(parts.etagPoller.establishBaseline).toHaveBeenCalledWith(NEW_FRIEND)
    expect(result).toEqual({ success: true, itemsRouted: 0 })
  })

  it('leaves the baseline unset when the friend sync fails', async () => {
    vi.mocked(getOthersWatchlist).mockRejectedValue(new Error('sync failed'))

    const result = await handleNewFriendEtagMode(NEW_FRIEND, deps)

    expect(parts.etagPoller.establishBaseline).not.toHaveBeenCalled()
    expect(result.success).toBe(false)
    expect(result.itemsRouted).toBe(0)
    expect(result.error?.message).toBe('sync failed')
  })

  it('stays cancelled when a new run opens during the friend sync', async () => {
    vi.mocked(processAndSaveNewItems).mockImplementationOnce(async () => {
      deps.state.endRun()
      deps.state.beginRun()
      return new Map([[FRIEND_KEY, new Set([friendItem('brand-new')])]])
    })

    const result = await handleNewFriendEtagMode(NEW_FRIEND, deps)

    expect(checkHealthAndQueueIfUnavailable).not.toHaveBeenCalled()
    expect(routeEnrichedItemsForUser).not.toHaveBeenCalled()
    expect(parts.etagPoller.establishBaseline).not.toHaveBeenCalled()
    expect(result).toEqual({ success: false, itemsRouted: 0 })
  })

  it('does not route when the run ends during the health check', async () => {
    vi.mocked(checkHealthAndQueueIfUnavailable).mockImplementationOnce(
      async () => {
        deps.state.endRun()
        return {
          health: {
            available: true,
            sonarrUnavailable: [],
            radarrUnavailable: [],
            plexServerUnreachable: false,
          },
          shouldRoute: true,
        }
      },
    )

    const result = await handleNewFriendEtagMode(NEW_FRIEND, deps)

    expect(routeEnrichedItemsForUser).not.toHaveBeenCalled()
    expect(parts.etagPoller.establishBaseline).not.toHaveBeenCalled()
    expect(result).toEqual({ success: false, itemsRouted: 0 })
  })

  it('leaves the baseline unset when the run ends during routing', async () => {
    vi.mocked(routeEnrichedItemsForUser).mockImplementationOnce(async () => {
      deps.state.endRun()
    })

    const result = await handleNewFriendEtagMode(NEW_FRIEND, deps)

    expect(updateAutoApprovalUserAttribution).not.toHaveBeenCalled()
    expect(parts.scheduleDebouncedStatusSync).not.toHaveBeenCalled()
    expect(parts.etagPoller.establishBaseline).not.toHaveBeenCalled()
    expect(result).toEqual({ success: false, itemsRouted: 0 })
  })

  it('succeeds without an etag poller', async () => {
    deps.state.etagPoller = null

    const result = await handleNewFriendEtagMode(NEW_FRIEND, deps)

    expect(result).toEqual({ success: true, itemsRouted: 2 })
  })
})

describe('syncSingleFriend', () => {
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

describe('handleNewFriendFullMode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('establishes the baseline', async () => {
    const { deps, parts } = createDeps()

    await handleNewFriendFullMode(NEW_FRIEND, deps)

    expect(parts.etagPoller.establishBaseline).toHaveBeenCalledWith(NEW_FRIEND)
  })

  it('skips the baseline in RSS mode', async () => {
    const { deps, parts } = createDeps()
    deps.state.rssMode = true

    await handleNewFriendFullMode(NEW_FRIEND, deps)

    expect(parts.etagPoller.establishBaseline).not.toHaveBeenCalled()
  })

  it('does nothing without an etag poller', async () => {
    const { deps } = createDeps()
    deps.state.etagPoller = null

    await expect(
      handleNewFriendFullMode(NEW_FRIEND, deps),
    ).resolves.toBeUndefined()
  })
})

describe('handleRemovedFriend', () => {
  it('invalidates the removed friend watchlist', () => {
    const { deps, parts } = createDeps()

    handleRemovedFriend(NEW_FRIEND, deps)

    expect(parts.etagPoller.invalidateUser).toHaveBeenCalledWith(
      NEW_FRIEND.userId,
      NEW_FRIEND.watchlistId,
    )
  })
})

describe('processFriendChanges', () => {
  let deps: WorkflowDeps
  let parts: ReturnType<typeof createDeps>['parts']

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(checkHealthAndQueueIfUnavailable).mockResolvedValue({
      health: {
        available: true,
        sonarrUnavailable: [],
        radarrUnavailable: [],
        plexServerUnreachable: false,
      },
      shouldRoute: true,
    })
    stubFriendWatchlist()

    const created = createDeps()
    deps = created.deps
    parts = created.parts
  })

  it('syncs added friends in etag mode and refreshes the uuid cache', async () => {
    const userMap = new Map<string, UserMapEntry>([
      ['wl-42', { userId: 42, username: 'friend' }],
    ])

    await processFriendChanges(
      {
        added: [NEW_FRIEND],
        removed: [],
        userMap,
        complete: true,
        mode: 'etag',
      },
      deps,
    )

    expect(deps.state.plexUuidCache).toEqual(userMap)
    expect(getOthersWatchlist).toHaveBeenCalledTimes(1)
    expect(routeEnrichedItemsForUser).toHaveBeenCalledTimes(1)
    expect(vi.mocked(routeEnrichedItemsForUser).mock.calls[0][0]).toBe(
      NEW_FRIEND.userId,
    )
  })

  it('only establishes baselines for added friends in full mode', async () => {
    await processFriendChanges(
      {
        added: [NEW_FRIEND],
        removed: [],
        userMap: new Map<string, UserMapEntry>(),
        complete: true,
        mode: 'full',
      },
      deps,
    )

    expect(getOthersWatchlist).not.toHaveBeenCalled()
    expect(parts.etagPoller.establishBaseline).toHaveBeenCalledWith(NEW_FRIEND)
  })

  it('invalidates removed friends', async () => {
    await processFriendChanges(
      {
        added: [],
        removed: [NEW_FRIEND],
        userMap: new Map<string, UserMapEntry>(),
        complete: true,
        mode: 'etag',
      },
      deps,
    )

    expect(parts.etagPoller.invalidateUser).toHaveBeenCalledWith(
      NEW_FRIEND.userId,
      NEW_FRIEND.watchlistId,
    )
  })
})
