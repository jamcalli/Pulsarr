import type { EtagUserInfo, UserMapEntry } from '@root/types/plex.types.js'
import {
  lookupUserByUuid,
  refreshPlexUuidCache,
  updatePlexUuidCache,
} from '@services/watchlist-workflow/cache/uuid-cache.js'
import { describe, expect, it, vi } from 'vitest'
import { createMockLogger } from '../../../../mocks/logger.js'
import { createWorkflowDeps } from '../../../../mocks/watchlist-workflow-deps.js'

function friendChanges(
  userMap: Map<string, UserMapEntry>,
  complete = true,
  added: EtagUserInfo[] = [],
) {
  return { added, removed: [], userMap, complete }
}

const NEW_FRIEND: EtagUserInfo = {
  userId: 9,
  username: 'friend-b',
  watchlistId: 'uuid-b',
  isPrimary: false,
}

const KNOWN_FRIENDS = new Map<string, UserMapEntry>([
  ['uuid-a', { userId: 7, username: 'friend-a' }],
])

describe('lookupUserByUuid', () => {
  it('returns the cached user id without reaching Plex', async () => {
    const checkFriendChanges = vi.fn()
    const deps = createWorkflowDeps({ plexService: { checkFriendChanges } })
    const cache = new Map<string, UserMapEntry>([
      ['uuid-a', { userId: 7, username: 'friend-a' }],
    ])

    const result = await lookupUserByUuid('uuid-a', cache, deps)

    expect(result.userId).toBe(7)
    expect(result.cache).toBe(cache)
    expect(result.added).toEqual([])
    expect(checkFriendChanges).not.toHaveBeenCalled()
  })

  it('refreshes once on a miss and returns the refreshed cache', async () => {
    const checkFriendChanges = vi.fn(async () =>
      friendChanges(
        new Map<string, UserMapEntry>([
          ['uuid-b', { userId: 9, username: 'friend-b' }],
        ]),
      ),
    )
    const deps = createWorkflowDeps({ plexService: { checkFriendChanges } })
    const cache = new Map<string, UserMapEntry>()

    const result = await lookupUserByUuid('uuid-b', cache, deps)

    expect(checkFriendChanges).toHaveBeenCalledTimes(1)
    expect(result.userId).toBe(9)
    expect(result.cache).not.toBe(cache)
    expect(result.cache.get('uuid-b')).toEqual({
      userId: 9,
      username: 'friend-b',
    })
  })

  it('returns null when the refreshed cache still lacks the author', async () => {
    const checkFriendChanges = vi.fn(async () =>
      friendChanges(
        new Map<string, UserMapEntry>([
          ['uuid-other', { userId: 4, username: 'friend-other' }],
        ]),
      ),
    )
    const deps = createWorkflowDeps({ plexService: { checkFriendChanges } })

    const result = await lookupUserByUuid(
      'uuid-missing',
      new Map<string, UserMapEntry>(),
      deps,
    )

    expect(result.userId).toBeNull()
    expect(result.complete).toBe(true)
    expect(result.cache.has('uuid-missing')).toBe(false)
  })

  it('reports a missing author as unconfirmed when the refresh fails', async () => {
    const checkFriendChanges = vi
      .fn()
      .mockRejectedValue(new Error('plex unreachable'))
    const deps = createWorkflowDeps({ plexService: { checkFriendChanges } })

    expect(await lookupUserByUuid('uuid-missing', KNOWN_FRIENDS, deps)).toEqual(
      {
        userId: null,
        cache: KNOWN_FRIENDS,
        added: [],
        complete: false,
      },
    )
  })

  it('reports a missing author as unconfirmed but keeps the friends an incomplete refresh added', async () => {
    const checkFriendChanges = vi.fn(async () =>
      friendChanges(
        new Map([['uuid-b', { userId: 9, username: 'friend-b' }]]),
        false,
        [NEW_FRIEND],
      ),
    )
    const deps = createWorkflowDeps({ plexService: { checkFriendChanges } })

    const result = await lookupUserByUuid('uuid-missing', KNOWN_FRIENDS, deps)

    expect(result).toMatchObject({
      userId: null,
      added: [NEW_FRIEND],
      complete: false,
    })
    expect([...result.cache.keys()]).toEqual(['uuid-a', 'uuid-b'])
  })

  it('returns an author that an incomplete refresh did find', async () => {
    const checkFriendChanges = vi.fn(async () =>
      friendChanges(
        new Map([['uuid-b', { userId: 9, username: 'friend-b' }]]),
        false,
      ),
    )
    const deps = createWorkflowDeps({ plexService: { checkFriendChanges } })

    const result = await lookupUserByUuid('uuid-b', KNOWN_FRIENDS, deps)

    expect(result.userId).toBe(9)
    expect([...result.cache.keys()]).toEqual(['uuid-a', 'uuid-b'])
  })
})

describe('refreshPlexUuidCache', () => {
  it('rebuilds the cache from the fetched user map', async () => {
    const checkFriendChanges = vi.fn(async () =>
      friendChanges(
        new Map<string, UserMapEntry>([
          ['uuid-b', { userId: 9, username: 'friend-b' }],
          ['uuid-c', { userId: 3, username: 'friend-c' }],
        ]),
      ),
    )
    const deps = createWorkflowDeps({ plexService: { checkFriendChanges } })
    const cache = new Map<string, UserMapEntry>([
      ['uuid-stale', { userId: 1, username: 'friend-stale' }],
    ])

    const refreshed = await refreshPlexUuidCache(cache, deps)

    expect(refreshed.complete).toBe(true)
    expect([...refreshed.cache.keys()]).toEqual(['uuid-b', 'uuid-c'])
  })

  it('returns the friends the check added', async () => {
    const checkFriendChanges = vi.fn(async () =>
      friendChanges(new Map(), true, [NEW_FRIEND]),
    )
    const deps = createWorkflowDeps({ plexService: { checkFriendChanges } })

    const refreshed = await refreshPlexUuidCache(new Map(), deps)

    expect(refreshed.added).toEqual([NEW_FRIEND])
  })

  it('returns the current cache as incomplete when the check throws', async () => {
    const checkFriendChanges = vi
      .fn()
      .mockRejectedValue(new Error('plex unreachable'))
    const deps = createWorkflowDeps({ plexService: { checkFriendChanges } })

    const refreshed = await refreshPlexUuidCache(KNOWN_FRIENDS, deps)

    expect(refreshed).toEqual({
      cache: KNOWN_FRIENDS,
      added: [],
      complete: false,
    })
  })
})

describe('updatePlexUuidCache', () => {
  it('returns a copy that survives mutation of the source map', () => {
    const source = new Map<string, UserMapEntry>([
      ['uuid-c', { userId: 3, username: 'friend-c' }],
    ])

    const copy = updatePlexUuidCache(
      new Map(),
      friendChanges(source),
      createMockLogger(),
    )

    expect(copy).not.toBe(source)
    source.delete('uuid-c')
    expect(copy.get('uuid-c')).toEqual({ userId: 3, username: 'friend-c' })
  })

  it('keeps known friends and merges the returned ones when incomplete', () => {
    const merged = updatePlexUuidCache(
      new Map([
        ['uuid-a', { userId: 7, username: 'friend-a' }],
        ['uuid-b', { userId: 9, username: 'old-name' }],
      ]),
      friendChanges(
        new Map([
          ['uuid-b', { userId: 9, username: 'new-name' }],
          ['uuid-c', { userId: 3, username: 'friend-c' }],
        ]),
        false,
      ),
      createMockLogger(),
    )

    expect([...merged.values()].map(({ username }) => username)).toEqual([
      'friend-a',
      'new-name',
      'friend-c',
    ])
  })
})
