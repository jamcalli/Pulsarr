import type { User } from '@root/types/config.types.js'
import type {
  FriendChangesResult,
  UserMapEntry,
} from '@root/types/plex.types.js'
import type { WorkflowState } from '@services/watchlist-workflow/state.js'
import type { WorkflowDeps } from '@services/watchlist-workflow/types.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockUser } from '../../../../mocks/user.js'
import {
  createWorkflowDeps,
  type WorkflowDepsOverrides,
} from '../../../../mocks/watchlist-workflow-deps.js'

const etagPollerMock = vi.hoisted(() => {
  const methods = {
    establishAllBaselines: vi.fn(async () => {}),
    establishBaseline: vi.fn(async () => {}),
    invalidateUser: vi.fn(),
  }
  const EtagPollerCtor = vi.fn(
    class {
      establishAllBaselines = methods.establishAllBaselines
      establishBaseline = methods.establishBaseline
      invalidateUser = methods.invalidateUser
    },
  )
  return { methods, EtagPollerCtor }
})

vi.mock('@services/plex-watchlist/etag/etag-poller.js', () => ({
  EtagPoller: etagPollerMock.EtagPollerCtor,
}))

vi.mock('@services/watchlist-workflow/fetching/watchlist-fetcher.js', () => ({
  fetchWatchlists: vi.fn(async () => {}),
}))

vi.mock('@services/watchlist-workflow/orchestration/sync-engine.js', () => ({
  syncWatchlistItems: vi.fn(async () => {}),
}))

vi.mock('@services/watchlist-workflow/orchestration/friend-handler.js', () => ({
  handleNewFriend: vi.fn(async () => {}),
  handleRemovedFriend: vi.fn(),
}))

import { fetchWatchlists } from '@services/watchlist-workflow/fetching/watchlist-fetcher.js'
import {
  handleNewFriend,
  handleRemovedFriend,
} from '@services/watchlist-workflow/orchestration/friend-handler.js'
import { reconcile } from '@services/watchlist-workflow/orchestration/reconciler.js'
import { syncWatchlistItems } from '@services/watchlist-workflow/orchestration/sync-engine.js'

const PRIMARY_USER = createMockUser(1, 'primary')

function friendChanges(
  overrides: Partial<FriendChangesResult> = {},
): FriendChangesResult {
  return {
    added: [],
    removed: [],
    userMap: new Map<string, UserMapEntry>(),
    complete: true,
    ...overrides,
  }
}

function createDeps(stateOverrides: WorkflowDepsOverrides['state'] = {}) {
  const services = {
    db: {
      getPrimaryUser: vi.fn(
        async (): Promise<User | undefined> => PRIMARY_USER,
      ),
    },
    plexService: {
      checkFriendChanges: vi.fn(async () => friendChanges()),
    },
  }

  const deps = createWorkflowDeps({
    ...services,
    state: {
      lastSuccessfulSyncTime: 0,
      ...stateOverrides,
    },
  })
  return { deps, parts: services, state: deps.state }
}

describe('reconcile', () => {
  let deps: WorkflowDeps
  let parts: ReturnType<typeof createDeps>['parts']
  let state: WorkflowState

  beforeEach(() => {
    vi.clearAllMocks()
    const created = createDeps()
    deps = created.deps
    parts = created.parts
    state = created.state
  })

  it('establishes baselines, then fetches, then syncs', async () => {
    parts.plexService.checkFriendChanges.mockResolvedValue(
      friendChanges({
        userMap: new Map([['wl-2', { userId: 2, username: 'friend' }]]),
      }),
    )

    await reconcile(deps)

    expect(
      etagPollerMock.methods.establishAllBaselines.mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(fetchWatchlists).mock.invocationCallOrder[0])
    expect(vi.mocked(fetchWatchlists).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(syncWatchlistItems).mock.invocationCallOrder[0],
    )
    expect(etagPollerMock.methods.establishAllBaselines).toHaveBeenCalledWith(
      PRIMARY_USER.id,
      [
        {
          userId: 2,
          username: 'friend',
          watchlistId: 'wl-2',
          isPrimary: false,
        },
      ],
    )
    expect(state.lastSuccessfulSyncTime).toBeGreaterThan(0)
    expect(state.isReconciling).toBe(false)
  })

  it('keeps known friends after an incomplete check', async () => {
    state.plexUuidCache = new Map([['wl-2', { userId: 2, username: 'known' }]])
    parts.plexService.checkFriendChanges.mockResolvedValue(
      friendChanges({
        userMap: new Map([['wl-3', { userId: 3, username: 'returned' }]]),
        complete: false,
      }),
    )

    await reconcile(deps)

    expect(etagPollerMock.methods.establishAllBaselines).toHaveBeenCalledWith(
      PRIMARY_USER.id,
      [
        expect.objectContaining({ watchlistId: 'wl-2' }),
        expect.objectContaining({ watchlistId: 'wl-3' }),
      ],
    )
  })

  it('drops a former friend after a complete check', async () => {
    state.plexUuidCache = new Map([['wl-2', { userId: 2, username: 'gone' }]])

    await reconcile(deps)

    expect(etagPollerMock.methods.establishAllBaselines).toHaveBeenCalledWith(
      PRIMARY_USER.id,
      [],
    )
  })

  it('skips the baselines in RSS mode, where nothing polls against them', async () => {
    state.rssMode = true

    await reconcile(deps)

    expect(syncWatchlistItems).toHaveBeenCalledTimes(1)
    expect(etagPollerMock.methods.establishAllBaselines).not.toHaveBeenCalled()
    expect(state.lastSuccessfulSyncTime).toBeGreaterThan(0)
  })

  it('stops a full sync before routing when the run is aborted mid-fetch', async () => {
    vi.mocked(fetchWatchlists).mockImplementationOnce(async () => {
      state.endRun()
    })

    await reconcile(deps)

    expect(etagPollerMock.methods.establishAllBaselines).toHaveBeenCalledTimes(
      1,
    )
    expect(syncWatchlistItems).not.toHaveBeenCalled()
    expect(state.lastSuccessfulSyncTime).toBe(0)
    expect(state.isReconciling).toBe(false)
  })

  it('does not fetch watchlists when the run ends while baselines are established', async () => {
    etagPollerMock.methods.establishAllBaselines.mockImplementationOnce(
      async () => {
        state.endRun()
        state.beginRun()
      },
    )

    await reconcile(deps)

    expect(fetchWatchlists).not.toHaveBeenCalled()
    expect(syncWatchlistItems).not.toHaveBeenCalled()
    expect(state.lastSuccessfulSyncTime).toBe(0)
    expect(state.isReconciling).toBe(false)
  })

  it('waits for a reconciliation in progress, then runs', async () => {
    vi.useFakeTimers()
    try {
      state.isReconciling = true
      const waiting = reconcile(deps)

      await vi.advanceTimersByTimeAsync(1000)
      expect(parts.db.getPrimaryUser).not.toHaveBeenCalled()

      state.isReconciling = false
      await vi.advanceTimersByTimeAsync(1000)
      await waiting

      expect(syncWatchlistItems).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not sync when its run ended while it waited for another reconciliation', async () => {
    vi.useFakeTimers()
    try {
      state.isReconciling = true
      const waiting = reconcile(deps)

      state.endRun()
      state.beginRun()
      state.isReconciling = false
      await vi.advanceTimersByTimeAsync(1000)
      await waiting

      expect(parts.db.getPrimaryUser).not.toHaveBeenCalled()
      expect(fetchWatchlists).not.toHaveBeenCalled()
      expect(state.isReconciling).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays cancelled when a new run opens before the aborted sync resumes', async () => {
    vi.mocked(fetchWatchlists).mockImplementationOnce(async () => {
      state.endRun()
      state.beginRun()
    })

    await reconcile(deps)

    expect(syncWatchlistItems).not.toHaveBeenCalled()
    expect(state.lastSuccessfulSyncTime).toBe(0)
    expect(state.isReconciling).toBe(false)
  })

  it('returns early when there is no primary user', async () => {
    parts.db.getPrimaryUser.mockResolvedValue(undefined)

    await reconcile(deps)

    expect(parts.plexService.checkFriendChanges).not.toHaveBeenCalled()
    expect(fetchWatchlists).not.toHaveBeenCalled()
    expect(state.lastSuccessfulSyncTime).toBe(0)
    expect(state.isReconciling).toBe(false)
  })

  it('lazily creates the etag poller and hands it back to the service', async () => {
    await reconcile(deps)

    expect(etagPollerMock.EtagPollerCtor).toHaveBeenCalledTimes(1)
    expect(state.etagPoller).toBe(
      etagPollerMock.EtagPollerCtor.mock.instances[0],
    )
  })

  it('reuses an existing etag poller', async () => {
    const existing = createDeps({ etagPoller: etagPollerMock.methods })

    await reconcile(existing.deps)

    expect(etagPollerMock.EtagPollerCtor).not.toHaveBeenCalled()
    expect(existing.state.etagPoller).toBe(etagPollerMock.methods)
    expect(etagPollerMock.methods.establishAllBaselines).toHaveBeenCalledTimes(
      1,
    )
  })

  it('handles added friends and updates the uuid cache', async () => {
    const newFriend = {
      userId: 5,
      username: 'new-friend',
      watchlistId: 'wl-5',
      isPrimary: false,
    }
    const userMap = new Map([['wl-5', { userId: 5, username: 'new-friend' }]])
    parts.plexService.checkFriendChanges.mockResolvedValue(
      friendChanges({ added: [newFriend], userMap }),
    )

    await reconcile(deps)

    expect(state.plexUuidCache).toEqual(userMap)
    expect(handleNewFriend).toHaveBeenCalledTimes(1)
    expect(vi.mocked(handleNewFriend).mock.calls[0][0]).toEqual(newFriend)
  })

  it('stops handling added friends once the run ends', async () => {
    const friend = (userId: number) => ({
      userId,
      username: `friend-${userId}`,
      watchlistId: `wl-${userId}`,
      isPrimary: false,
    })
    parts.plexService.checkFriendChanges.mockResolvedValue(
      friendChanges({ added: [friend(5), friend(6)] }),
    )
    vi.mocked(handleNewFriend).mockImplementationOnce(async () => {
      state.endRun()
    })

    await reconcile(deps)

    expect(handleNewFriend).toHaveBeenCalledTimes(1)
    expect(etagPollerMock.methods.establishAllBaselines).not.toHaveBeenCalled()
  })

  it('does not fetch watchlists when the run ends while the last new friend is handled', async () => {
    parts.plexService.checkFriendChanges.mockResolvedValue(
      friendChanges({
        added: [
          {
            userId: 5,
            username: 'friend-5',
            watchlistId: 'wl-5',
            isPrimary: false,
          },
        ],
      }),
    )
    vi.mocked(handleNewFriend).mockImplementationOnce(async () => {
      state.endRun()
      state.beginRun()
    })

    await reconcile(deps)

    expect(handleNewFriend).toHaveBeenCalledTimes(1)
    expect(fetchWatchlists).not.toHaveBeenCalled()
  })

  it('passes removed friends to the removal handler', async () => {
    const removedFriend = {
      userId: 6,
      username: 'gone',
      watchlistId: 'wl-6',
      isPrimary: false,
    }
    parts.plexService.checkFriendChanges.mockResolvedValue(
      friendChanges({ removed: [removedFriend] }),
    )

    await reconcile(deps)

    expect(vi.mocked(handleRemovedFriend).mock.calls[0][0]).toEqual(
      removedFriend,
    )
  })

  describe('friends waiting for their first sync', () => {
    function waitForSync(userId: number) {
      state.newFriends.set(`wl-${userId}`, {
        userId,
        username: `friend-${userId}`,
        watchlistId: `wl-${userId}`,
        isPrimary: false,
      })
    }

    beforeEach(() => {
      waitForSync(2)
    })

    it('stop waiting after a full sync, except one added while it ran', async () => {
      vi.mocked(fetchWatchlists).mockImplementationOnce(async () => {
        waitForSync(3)
      })

      await reconcile(deps)

      expect([...state.newFriends.keys()]).toEqual(['wl-3'])
    })

    it('keep waiting when the full sync fails', async () => {
      vi.mocked(syncWatchlistItems).mockRejectedValueOnce(new Error('db down'))

      await expect(reconcile(deps)).rejects.toThrow('db down')

      expect([...state.newFriends.keys()]).toEqual(['wl-2'])
    })

    it('keep waiting when the run ends during the full sync', async () => {
      vi.mocked(fetchWatchlists).mockImplementationOnce(async () => {
        state.endRun()
      })

      await reconcile(deps)

      expect([...state.newFriends.keys()]).toEqual(['wl-2'])
    })
  })

  it('propagates friend check failures and still clears the running flag', async () => {
    parts.plexService.checkFriendChanges.mockRejectedValue(
      new Error('plex down'),
    )

    await expect(reconcile(deps)).rejects.toThrow('plex down')

    expect(state.isReconciling).toBe(false)
  })
})
