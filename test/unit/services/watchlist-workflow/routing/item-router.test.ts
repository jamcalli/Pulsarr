import type { Item } from '@root/types/plex.types.js'
import { SYSTEM_USER_ID } from '@services/database/methods/watchlist-exclusion.js'
import type { ContentRoutingDeps } from '@services/watchlist-workflow/types.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockUser } from '../../../../mocks/user.js'
import { createWorkflowDeps } from '../../../../mocks/watchlist-workflow-deps.js'

vi.mock('@services/watchlist-workflow/routing/content-router.js', () => ({
  routeMovie: vi.fn(async () => ({ routed: true })),
  routeShow: vi.fn(async () => ({ routed: true })),
}))

import {
  routeMovie,
  routeShow,
} from '@services/watchlist-workflow/routing/content-router.js'
import {
  routeEnrichedItemsForUser,
  routeQueuedItemsForUser,
} from '@services/watchlist-workflow/routing/item-router.js'

const USER_ID = 7
const USER = createMockUser(USER_ID, 'Tester')
const PRIMARY_USER = createMockUser(1)

function movieItem(key: string, title: string): Item {
  return {
    title,
    key,
    type: 'movie',
    guids: ['tmdb:12345'],
    genres: [],
    user_id: USER_ID,
    status: 'pending',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }
}

describe('routeEnrichedItemsForUser exclusion gate', () => {
  let exclusionMap: Map<string, Set<number>>
  let deps: ContentRoutingDeps

  beforeEach(() => {
    exclusionMap = new Map()

    deps = createWorkflowDeps({
      db: {
        getUser: vi.fn(async () => USER),
        getPrimaryUser: vi.fn(async () => PRIMARY_USER),
        getExclusionMap: vi.fn(async () => exclusionMap),
      },
    })
  })

  it('routes items when there are no exclusions', async () => {
    await routeEnrichedItemsForUser(USER_ID, [movieItem('a', 'A')], deps)

    expect(routeMovie).toHaveBeenCalledTimes(1)
  })

  it('skips items the user has excluded but routes the rest', async () => {
    exclusionMap.set('excluded', new Set([USER_ID]))

    await routeEnrichedItemsForUser(
      USER_ID,
      [movieItem('allowed', 'Allowed'), movieItem('excluded', 'Excluded')],
      deps,
    )

    expect(routeMovie).toHaveBeenCalledTimes(1)
    expect(vi.mocked(routeMovie).mock.calls[0][0].tempItem.key).toBe('allowed')
  })

  it('skips items with a global exclusion regardless of user', async () => {
    exclusionMap.set('global', new Set([SYSTEM_USER_ID]))

    await routeEnrichedItemsForUser(
      USER_ID,
      [movieItem('global', 'Global')],
      deps,
    )

    expect(routeMovie).not.toHaveBeenCalled()
    expect(routeShow).not.toHaveBeenCalled()
  })

  it('does not skip when only a different user has the exclusion', async () => {
    exclusionMap.set('other', new Set([USER_ID + 1]))

    await routeEnrichedItemsForUser(
      USER_ID,
      [movieItem('other', 'Other')],
      deps,
    )

    expect(routeMovie).toHaveBeenCalledTimes(1)
  })
})

describe('routeEnrichedItemsForUser when Plex cannot be checked', () => {
  it('queues only the items Plex could not answer for', async () => {
    const enqueue = vi.fn()
    const deps = createWorkflowDeps({
      db: {
        getUser: vi.fn(async () => USER),
        getPrimaryUser: vi.fn(async () => PRIMARY_USER),
        getExclusionMap: vi.fn(async () => new Map()),
      },
      state: { deferredRoutingQueue: { enqueue } },
    })
    const unknown = movieItem('unknown', 'Unknown')
    vi.mocked(routeMovie).mockImplementation(async ({ tempItem }) =>
      tempItem.key === 'unknown'
        ? { routed: false, skippedReason: 'plex-unreachable' }
        : { routed: true },
    )

    await routeEnrichedItemsForUser(
      USER_ID,
      [movieItem('routed', 'Routed'), unknown],
      deps,
    )

    expect(enqueue).toHaveBeenCalledExactlyOnceWith({
      userId: USER_ID,
      items: [unknown],
    })
  })
})

describe('routeEnrichedItemsForUser when a lookup fails', () => {
  const items = [movieItem('a', 'A'), movieItem('b', 'B')]
  const lookupError = new Error('database is locked')
  const lookups = () => ({
    getUser: vi.fn(async () => USER),
    getPrimaryUser: vi.fn(async () => PRIMARY_USER),
    getExclusionMap: vi.fn(async () => new Map<string, Set<number>>()),
  })

  beforeEach(() => {
    vi.mocked(routeMovie).mockClear()
  })

  it.each(['getUser', 'getPrimaryUser', 'getExclusionMap'] as const)(
    'queues every item once and routes none when %s fails',
    async (lookup) => {
      const enqueue = vi.fn()
      const db = lookups()
      db[lookup].mockRejectedValue(lookupError)
      const deps = createWorkflowDeps({
        db,
        state: { deferredRoutingQueue: { enqueue } },
      })

      await routeEnrichedItemsForUser(USER_ID, items, deps)

      expect(enqueue).toHaveBeenCalledExactlyOnceWith({
        userId: USER_ID,
        items,
      })
      expect(routeMovie).not.toHaveBeenCalled()
    },
  )

  it('rethrows the lookup error when there is no queue', async () => {
    const db = lookups()
    db.getUser.mockRejectedValue(lookupError)
    const deps = createWorkflowDeps({
      db,
      state: { deferredRoutingQueue: null },
    })

    await expect(routeEnrichedItemsForUser(USER_ID, items, deps)).rejects.toBe(
      lookupError,
    )
    expect(routeMovie).not.toHaveBeenCalled()
  })

  it('neither queues nor throws when a new run opened during the failed lookup', async () => {
    const enqueue = vi.fn()
    const db = lookups()
    const deps = createWorkflowDeps({
      db,
      state: { deferredRoutingQueue: { enqueue } },
    })
    db.getExclusionMap.mockImplementation(async () => {
      deps.state.endRun()
      deps.state.beginRun()
      throw lookupError
    })

    await expect(
      routeEnrichedItemsForUser(USER_ID, items, deps),
    ).resolves.toBeUndefined()

    expect(enqueue).not.toHaveBeenCalled()
    expect(routeMovie).not.toHaveBeenCalled()
  })
})

describe('routing after the run has ended', () => {
  it('routeEnrichedItemsForUser touches neither the database nor routing', async () => {
    const getUser = vi.fn(async () => USER)
    const deps = createWorkflowDeps({ aborted: true, db: { getUser } })

    await routeEnrichedItemsForUser(USER_ID, [movieItem('a', 'A')], deps)

    expect(getUser).not.toHaveBeenCalled()
    expect(routeMovie).not.toHaveBeenCalled()
    expect(routeShow).not.toHaveBeenCalled()
  })

  it('routeEnrichedItemsForUser stays cancelled when a new run opens during the user lookup', async () => {
    const getPrimaryUser = vi.fn(async () => PRIMARY_USER)
    const deps = createWorkflowDeps({
      db: {
        getUser: vi.fn(async () => {
          deps.state.endRun()
          deps.state.beginRun()
          return USER
        }),
        getPrimaryUser,
      },
    })

    await routeEnrichedItemsForUser(USER_ID, [movieItem('a', 'A')], deps)

    expect(getPrimaryUser).not.toHaveBeenCalled()
    expect(routeMovie).not.toHaveBeenCalled()
  })

  it('routeEnrichedItemsForUser stops mid-batch when the run ends', async () => {
    const deps = createWorkflowDeps({
      db: {
        getUser: vi.fn(async () => USER),
        getPrimaryUser: vi.fn(async () => PRIMARY_USER),
        getExclusionMap: vi.fn(async () => new Map()),
      },
    })
    vi.mocked(routeMovie).mockImplementationOnce(async () => {
      deps.state.endRun()
      return { routed: true }
    })

    await routeEnrichedItemsForUser(
      USER_ID,
      [movieItem('a', 'A'), movieItem('b', 'B')],
      deps,
    )

    expect(routeMovie).toHaveBeenCalledTimes(1)
  })
})

describe('routeQueuedItemsForUser', () => {
  const kept = movieItem('kept', 'Kept')
  const removed = movieItem('removed', 'Removed')

  function createDeps() {
    const db = {
      getUser: vi.fn(async () => USER),
      getPrimaryUser: vi.fn(async () => PRIMARY_USER),
      getExclusionMap: vi.fn(async () => new Map()),
      getBulkWatchlistItems: vi.fn(async () => [kept]),
    }
    return { db, deps: createWorkflowDeps({ db }) }
  }

  beforeEach(() => {
    vi.mocked(routeMovie).mockReset().mockResolvedValue({ routed: true })
  })

  it('routes only the items still on the watchlist of that user', async () => {
    const { db, deps } = createDeps()

    await routeQueuedItemsForUser(USER_ID, [removed, kept], deps)

    expect(db.getBulkWatchlistItems).toHaveBeenCalledExactlyOnceWith(
      [USER_ID],
      ['removed', 'kept'],
    )
    expect(
      vi.mocked(routeMovie).mock.calls.map(([params]) => params.tempItem.key),
    ).toEqual(['kept'])
  })

  it('throws and routes nothing when the watchlist cannot be read', async () => {
    const { db, deps } = createDeps()
    db.getBulkWatchlistItems.mockRejectedValue(new Error('database is locked'))

    await expect(
      routeQueuedItemsForUser(USER_ID, [kept], deps),
    ).rejects.toThrow('database is locked')
    expect(routeMovie).not.toHaveBeenCalled()
  })

  it('routes nothing when a new run opens during the watchlist read', async () => {
    const { db, deps } = createDeps()
    db.getBulkWatchlistItems.mockImplementation(async () => {
      deps.state.endRun()
      deps.state.beginRun()
      return [kept]
    })

    await routeQueuedItemsForUser(USER_ID, [kept], deps)

    expect(routeMovie).not.toHaveBeenCalled()
  })
})
