import type { User } from '@root/types/config.types.js'
import type { CachedRssItem, Item } from '@root/types/plex.types.js'
import type { WorkflowDeps } from '@services/watchlist-workflow/types.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockUser } from '../../../../mocks/user.js'
import { createWorkflowDeps } from '../../../../mocks/watchlist-workflow-deps.js'

vi.mock('@services/plex-watchlist/orchestration/unified-processor.js', () => ({
  processItemsForUser: vi.fn(async () => ({
    processedItems: [],
    linkedItems: [],
    failedKeys: [],
  })),
}))

vi.mock('@services/watchlist-workflow/routing/health-checker.js', () => ({
  checkInstanceHealth: vi.fn(async () => ({
    available: true,
    sonarrUnavailable: [],
    radarrUnavailable: [],
    plexServerUnreachable: false,
  })),
  queueForDeferredRouting: vi.fn(() => true),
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

vi.mock('@services/watchlist-workflow/orchestration/friend-handler.js', () => ({
  syncSingleFriend: vi.fn(),
}))

vi.mock(
  '@services/watchlist-workflow/rss/enricher.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@services/watchlist-workflow/rss/enricher.js')
    >()),
    enrichRssItems: vi.fn(),
  }),
)

import { processItemsForUser } from '@services/plex-watchlist/orchestration/unified-processor.js'
import { updateAutoApprovalUserAttribution } from '@services/watchlist-workflow/attribution/approval-attributor.js'
import { syncSingleFriend } from '@services/watchlist-workflow/orchestration/friend-handler.js'
import {
  checkInstanceHealth,
  queueForDeferredRouting,
} from '@services/watchlist-workflow/routing/health-checker.js'
import { routeEnrichedItemsForUser } from '@services/watchlist-workflow/routing/item-router.js'
import { enrichRssItems } from '@services/watchlist-workflow/rss/enricher.js'
import { processRssFriendsItems } from '@services/watchlist-workflow/rss/friends-processor.js'

const USERS = new Map([
  ['uuid-a', createMockUser(10, 'friend-a')],
  ['uuid-b', createMockUser(11, 'friend-b')],
  ['uuid-c', createMockUser(12, 'friend-c')],
])

function rssItem(stableKey: string, author: string): CachedRssItem {
  return {
    stableKey,
    title: stableKey,
    type: 'movie',
    guids: ['tmdb:1'],
    genres: ['Drama'],
    author,
  }
}

function enriched(key: string, userId: number): Item {
  return {
    title: key,
    key,
    type: 'MOVIE',
    thumb: 'thumb.jpg',
    guids: ['tmdb:1'],
    genres: ['Drama'],
    user_id: userId,
    status: 'pending',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }
}

function processedResult(
  processed: Item[],
  linked: Item[],
  failedKeys: string[] = [],
) {
  return {
    processedItems: processed,
    linkedItems: linked,
    failedKeys,
  }
}

function createDeps() {
  const services = {
    db: {
      getUser: vi.fn(
        async (identifier: number | string): Promise<User | undefined> =>
          [...USERS.values()].find((user) => user.id === identifier),
      ),
    },
  }

  const deps = createWorkflowDeps({
    ...services,
    config: { skipIfExistsOnPlex: false },
    state: { deferredRoutingQueue: { enqueue: vi.fn() } },
  })
  const state = deps.state

  const parts = {
    ...services,
    lookupUserByUuid: vi
      .spyOn(state, 'lookupUserByUuid')
      .mockImplementation(async (uuid: string) => USERS.get(uuid)?.id ?? null),
    scheduleDebouncedStatusSync: vi
      .spyOn(state, 'scheduleDebouncedStatusSync')
      .mockImplementation(() => {}),
  }

  return { deps, parts }
}

describe('processRssFriendsItems', () => {
  let deps: WorkflowDeps
  let parts: ReturnType<typeof createDeps>['parts']

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(checkInstanceHealth).mockResolvedValue({
      available: true,
      sonarrUnavailable: [],
      radarrUnavailable: [],
      plexServerUnreachable: false,
    })
    vi.mocked(enrichRssItems).mockImplementation(async (items, userId) => ({
      enriched: items.map((source) => ({
        source,
        item: enriched(source.stableKey, userId),
      })),
      failed: [],
    }))
    vi.mocked(processItemsForUser).mockImplementation(async (input) =>
      processedResult(input.items as Item[], []),
    )

    const created = createDeps()
    deps = created.deps
    parts = created.parts
  })

  it('processes each author separately and runs post-routing tasks once', async () => {
    await processRssFriendsItems(
      [rssItem('a1', 'uuid-a'), rssItem('b1', 'uuid-b')],
      deps,
    )

    expect(processItemsForUser).toHaveBeenCalledTimes(2)
    expect(vi.mocked(processItemsForUser).mock.calls[0][0]).toMatchObject({
      user: { userId: 10, username: 'friend-a', watchlistId: '' },
    })
    expect(vi.mocked(processItemsForUser).mock.calls[1][0]).toMatchObject({
      user: { userId: 11, username: 'friend-b', watchlistId: '' },
    })
    expect(routeEnrichedItemsForUser).toHaveBeenCalledTimes(2)
    expect(routeEnrichedItemsForUser).toHaveBeenNthCalledWith(
      1,
      10,
      [expect.objectContaining({ key: 'a1', user_id: 10 })],
      deps,
    )
    expect(routeEnrichedItemsForUser).toHaveBeenNthCalledWith(
      2,
      11,
      [expect.objectContaining({ key: 'b1', user_id: 11 })],
      deps,
    )
    expect(updateAutoApprovalUserAttribution).toHaveBeenCalledTimes(1)
    expect(parts.scheduleDebouncedStatusSync).toHaveBeenCalledTimes(1)
  })

  it('skips an author that maps to no user', async () => {
    await processRssFriendsItems(
      [rssItem('x1', 'uuid-unknown'), rssItem('a1', 'uuid-a')],
      deps,
    )

    expect(processItemsForUser).toHaveBeenCalledTimes(1)
    expect(vi.mocked(processItemsForUser).mock.calls[0][0]).toMatchObject({
      user: { userId: 10 },
    })
  })

  it('skips an author whose user row is missing', async () => {
    parts.db.getUser.mockResolvedValue(undefined)

    await processRssFriendsItems([rssItem('a1', 'uuid-a')], deps)

    expect(processItemsForUser).not.toHaveBeenCalled()
    expect(routeEnrichedItemsForUser).not.toHaveBeenCalled()
  })

  it('ignores items with no author but still finishes', async () => {
    await processRssFriendsItems([rssItem('orphan', '')], deps)

    expect(processItemsForUser).not.toHaveBeenCalled()
    expect(updateAutoApprovalUserAttribution).toHaveBeenCalledTimes(1)
  })

  it('queues each author when instances are unavailable', async () => {
    vi.mocked(checkInstanceHealth).mockResolvedValue({
      available: false,
      sonarrUnavailable: [1],
      radarrUnavailable: [],
      plexServerUnreachable: false,
    })

    await processRssFriendsItems(
      [rssItem('a1', 'uuid-a'), rssItem('b1', 'uuid-b')],
      deps,
    )

    expect(queueForDeferredRouting).toHaveBeenCalledTimes(2)
    expect(vi.mocked(queueForDeferredRouting).mock.calls[0][1]).toMatchObject({
      userId: 10,
    })
    expect(vi.mocked(queueForDeferredRouting).mock.calls[0][2]).toBe(
      'rss-friends',
    )
    expect(vi.mocked(queueForDeferredRouting).mock.calls[1][1]).toMatchObject({
      userId: 11,
    })
    expect(routeEnrichedItemsForUser).not.toHaveBeenCalled()
  })

  it('stays cancelled when a new run opens during processing', async () => {
    vi.mocked(processItemsForUser).mockImplementationOnce(async (input) => {
      deps.state.endRun()
      deps.state.beginRun()
      return processedResult(input.items as Item[], [])
    })

    await processRssFriendsItems(
      [rssItem('a1', 'uuid-a'), rssItem('b1', 'uuid-b')],
      deps,
    )

    expect(processItemsForUser).toHaveBeenCalledTimes(1)
    expect(routeEnrichedItemsForUser).not.toHaveBeenCalled()
    expect(queueForDeferredRouting).not.toHaveBeenCalled()
    expect(updateAutoApprovalUserAttribution).not.toHaveBeenCalled()
  })

  it('skips post-routing tasks when the run ends during routing', async () => {
    vi.mocked(routeEnrichedItemsForUser).mockImplementationOnce(async () => {
      deps.state.endRun()
    })

    await processRssFriendsItems(
      [rssItem('a1', 'uuid-a'), rssItem('b1', 'uuid-b')],
      deps,
    )

    expect(parts.lookupUserByUuid).toHaveBeenCalledTimes(1)
    expect(processItemsForUser).toHaveBeenCalledTimes(1)
    expect(updateAutoApprovalUserAttribution).not.toHaveBeenCalled()
    expect(parts.scheduleDebouncedStatusSync).not.toHaveBeenCalled()
  })

  it('runs the post-routing tasks on an empty feed', async () => {
    await processRssFriendsItems([], deps)

    expect(updateAutoApprovalUserAttribution).toHaveBeenCalledTimes(1)
    expect(parts.scheduleDebouncedStatusSync).toHaveBeenCalledTimes(1)
  })

  it('returns failed items and still routes the good one', async () => {
    const [good, unlinked, failing] = ['good', 'unlinked', 'failing'].map(
      (key) => rssItem(key, 'uuid-a'),
    )
    vi.mocked(enrichRssItems).mockResolvedValue({
      enriched: [good, unlinked].map((source) => ({
        source,
        item: enriched(source.stableKey, 10),
      })),
      failed: [failing],
    })
    vi.mocked(processItemsForUser).mockResolvedValue(
      processedResult([enriched('good', 10)], [], ['unlinked']),
    )

    const retries = await processRssFriendsItems(
      [good, unlinked, failing],
      deps,
    )

    expect(retries).toEqual([failing, unlinked])
    expect(routeEnrichedItemsForUser).toHaveBeenCalledWith(
      10,
      [expect.objectContaining({ key: 'good' })],
      deps,
    )
  })

  it('returns the items of an author that throws and still handles the next one', async () => {
    const failing = [rssItem('a1', 'uuid-a'), rssItem('a2', 'uuid-a')]
    vi.mocked(processItemsForUser).mockRejectedValueOnce(new Error('db down'))

    const retries = await processRssFriendsItems(
      [...failing, rssItem('b1', 'uuid-b')],
      deps,
    )

    expect(retries).toEqual(failing)
    expect(routeEnrichedItemsForUser).toHaveBeenCalledExactlyOnceWith(
      11,
      [expect.objectContaining({ key: 'b1' })],
      deps,
    )
    expect(updateAutoApprovalUserAttribution).toHaveBeenCalledTimes(1)
  })

  it('returns the items of an author whose lookup fails and still handles the next one', async () => {
    const unconfirmed = rssItem('x1', 'uuid-unconfirmed')
    parts.lookupUserByUuid.mockRejectedValueOnce(new Error('plex down'))

    const retries = await processRssFriendsItems(
      [unconfirmed, rssItem('a1', 'uuid-a')],
      deps,
    )

    expect(retries).toEqual([unconfirmed])
    expect(routeEnrichedItemsForUser).toHaveBeenCalledExactlyOnceWith(
      10,
      [expect.objectContaining({ key: 'a1' })],
      deps,
    )
  })

  it('does not retry items without a known user', async () => {
    const retries = await processRssFriendsItems(
      [rssItem('x1', 'uuid-unknown'), rssItem('orphan', '')],
      deps,
    )

    expect(retries).toEqual([])
  })

  it('returns nothing when the run ends while an author fails', async () => {
    vi.mocked(processItemsForUser).mockImplementationOnce(async () => {
      deps.state.endRun()
      throw new Error('db down')
    })

    expect(
      await processRssFriendsItems([rssItem('a1', 'uuid-a')], deps),
    ).toEqual([])
  })

  describe('new friends', () => {
    const feedItem = rssItem('a1', 'uuid-a')

    function remember(...uuids: string[]) {
      for (const uuid of uuids) {
        const user = USERS.get(uuid)
        if (!user) throw new Error(`No test user for ${uuid}`)
        const entry = { userId: user.id, username: user.name }
        deps.state.plexUuidCache.set(uuid, entry)
        deps.state.newFriends.set(uuid, {
          ...entry,
          watchlistId: uuid,
          isPrimary: false,
        })
      }
    }

    function routedKeys() {
      return vi
        .mocked(routeEnrichedItemsForUser)
        .mock.calls.map(([userId, items]) => [
          userId,
          items.map((item) => item.key),
        ])
    }

    beforeEach(() => {
      vi.mocked(syncSingleFriend)
        .mockReset()
        .mockImplementation(async ({ userId }) => ({
          brandNewItems: [enriched(`old-${userId}`, userId)],
          linkedItems: [enriched(`shared-${userId}`, userId)],
          failedKeys: [],
        }))
    })

    it('syncs and routes the older titles before the feed item', async () => {
      remember('uuid-a')

      expect(await processRssFriendsItems([feedItem], deps)).toEqual([])

      expect(syncSingleFriend).toHaveBeenCalledExactlyOnceWith(
        {
          userId: 10,
          username: 'friend-a',
          watchlistId: 'uuid-a',
          isPrimary: false,
        },
        deps,
      )
      expect(routedKeys()).toEqual([
        [10, ['old-10', 'shared-10']],
        [10, ['a1']],
      ])
      expect(checkInstanceHealth).toHaveBeenCalledTimes(1)
      expect(deps.state.newFriends.size).toBe(0)
    })

    it('never syncs a known friend', async () => {
      await processRssFriendsItems([feedItem], deps)

      expect(syncSingleFriend).not.toHaveBeenCalled()
      expect(routedKeys()).toEqual([[10, ['a1']]])
    })

    it('routes the feed item and retries a sync that throws', async () => {
      remember('uuid-a')
      vi.mocked(syncSingleFriend).mockRejectedValueOnce(new Error('plex down'))

      expect(await processRssFriendsItems([feedItem], deps)).toEqual([feedItem])
      expect(syncSingleFriend).toHaveBeenCalledTimes(1)
      expect(routedKeys()).toEqual([[10, ['a1']]])
      expect(deps.state.newFriends.has('uuid-a')).toBe(true)

      vi.mocked(processItemsForUser).mockResolvedValue(processedResult([], []))
      expect(await processRssFriendsItems([feedItem], deps)).toEqual([])
      expect(routedKeys()).toEqual([
        [10, ['a1']],
        [10, ['old-10', 'shared-10']],
      ])
      expect(deps.state.newFriends.size).toBe(0)
    })

    it('routes the feed items and returns them all when some older keys fail', async () => {
      remember('uuid-a')
      vi.mocked(syncSingleFriend).mockResolvedValueOnce({
        brandNewItems: [enriched('old-10', 10)],
        linkedItems: [],
        failedKeys: ['broken'],
      })
      const items = [feedItem, rssItem('a2', 'uuid-a')]

      expect(await processRssFriendsItems(items, deps)).toEqual(items)

      expect(routedKeys()).toEqual([
        [10, ['old-10']],
        [10, ['a1', 'a2']],
      ])
      expect(deps.state.newFriends.has('uuid-a')).toBe(true)
    })

    it('queues the older titles when instances are unavailable', async () => {
      remember('uuid-a')
      vi.mocked(checkInstanceHealth).mockResolvedValue({
        available: false,
        sonarrUnavailable: [1],
        radarrUnavailable: [],
        plexServerUnreachable: false,
      })

      expect(await processRssFriendsItems([feedItem], deps)).toEqual([])

      expect(
        vi
          .mocked(queueForDeferredRouting)
          .mock.calls.map(([, entry, context]) => [
            context,
            entry.items.map((item) => item.key),
          ]),
      ).toEqual([
        ['rss-new-friend', ['old-10', 'shared-10']],
        ['rss-friends', ['a1']],
      ])
      expect(routeEnrichedItemsForUser).not.toHaveBeenCalled()
      expect(deps.state.newFriends.size).toBe(0)
    })

    it('syncs new friends outside the batch, and one failing does not affect the rest', async () => {
      remember('uuid-b', 'uuid-c', 'uuid-a')
      vi.mocked(syncSingleFriend).mockImplementation(async ({ userId }) => {
        if (userId === 11) throw new Error('plex down')
        return {
          brandNewItems: [enriched(`old-${userId}`, userId)],
          linkedItems: [],
          failedKeys: [],
        }
      })

      expect(await processRssFriendsItems([feedItem], deps)).toEqual([])

      expect(routedKeys()).toEqual([
        [10, ['old-10']],
        [10, ['a1']],
        [12, ['old-12']],
      ])
      expect([...deps.state.newFriends.keys()]).toEqual(['uuid-b'])
    })

    it('does not sync a failed author twice in one batch', async () => {
      remember('uuid-a')
      vi.mocked(syncSingleFriend).mockRejectedValue(new Error('plex down'))

      await processRssFriendsItems([feedItem], deps)

      expect(syncSingleFriend).toHaveBeenCalledTimes(1)
    })

    it('routes the feed item but leaves the older titles while a full sync runs', async () => {
      remember('uuid-a', 'uuid-b')
      deps.state.isReconciling = true

      expect(await processRssFriendsItems([feedItem], deps)).toEqual([feedItem])

      expect(syncSingleFriend).not.toHaveBeenCalled()
      expect(routedKeys()).toEqual([[10, ['a1']]])
      expect([...deps.state.newFriends.keys()]).toEqual(['uuid-a', 'uuid-b'])
    })

    it('drops a friend who was unfriended without syncing them', async () => {
      remember('uuid-b')
      deps.state.plexUuidCache.delete('uuid-b')

      await processRssFriendsItems([feedItem], deps)

      expect(syncSingleFriend).not.toHaveBeenCalled()
      expect(deps.state.newFriends.size).toBe(0)
    })

    it.each([
      ['an author', 'uuid-a'],
      ['another new friend', 'uuid-b'],
    ])(
      'routes nothing more when the run ends while syncing %s',
      async (_label, uuid) => {
        remember(uuid)
        vi.mocked(syncSingleFriend).mockImplementationOnce(
          async ({ userId }) => {
            deps.state.endRun()
            deps.state.beginRun()
            return {
              brandNewItems: [enriched('old', userId)],
              linkedItems: [],
              failedKeys: [],
            }
          },
        )

        expect(await processRssFriendsItems([feedItem], deps)).toEqual([])

        expect(routedKeys()).toEqual(uuid === 'uuid-a' ? [] : [[10, ['a1']]])
        expect(queueForDeferredRouting).not.toHaveBeenCalled()
        expect(updateAutoApprovalUserAttribution).not.toHaveBeenCalled()
        expect(deps.state.newFriends.has(uuid)).toBe(true)
      },
    )

    it('does not start a sync when the run ends during the lookup', async () => {
      remember('uuid-a')
      parts.lookupUserByUuid.mockImplementationOnce(async () => {
        deps.state.endRun()
        deps.state.beginRun()
        return 10
      })

      expect(await processRssFriendsItems([feedItem], deps)).toEqual([])

      expect(syncSingleFriend).not.toHaveBeenCalled()
      expect(deps.state.newFriends.has('uuid-a')).toBe(true)
    })
  })
})
