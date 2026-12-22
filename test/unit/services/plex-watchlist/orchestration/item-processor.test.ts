import type { Friend, TokenWatchlistItem } from '@root/types/plex.types.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockLogger } from '../../../../mocks/logger.js'

vi.mock('@services/plex-watchlist/enrichment/watchlist-processor.js', () => ({
  processWatchlistItems: vi.fn(
    async (_config: unknown, _log: unknown, items: unknown) => items,
  ),
}))

import {
  type ItemProcessorDeps,
  linkExistingItems,
  processAndSaveNewItems,
} from '@services/plex-watchlist/orchestration/item-processor.js'

function friend(userId: number): Friend {
  return { watchlistId: `w${userId}`, username: `user${userId}`, userId }
}

function item(userId: number, key: string): TokenWatchlistItem {
  return {
    id: key,
    title: key,
    key,
    type: 'movie',
    user_id: userId,
    status: 'pending',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }
}

function createDeps(inserted: { id: number; user_id: number; key: string }[]) {
  const emit = vi.fn()
  const syncLabelForNewWatchlistItem = vi.fn(async () => true)
  const deps = {
    db: {
      getUser: vi.fn(async (id: number) => ({ id, can_sync: true })),
      createWatchlistItems: vi.fn(async () => inserted),
      syncGenresFromItems: vi.fn(async () => undefined),
    },
    logger: createMockLogger(),
    config: { plexLabelSync: { enabled: true } },
    plexLabelSyncService: { syncLabelForNewWatchlistItem },
    fastify: {
      progress: { emit, hasActiveConnections: () => false },
      tmdb: { isConfigured: () => false },
    },
    handleLinkedItemsForLabelSync: vi.fn(),
  } as unknown as ItemProcessorDeps
  return { deps, emit, syncLabelForNewWatchlistItem }
}

const NEW_ITEMS = new Map([
  [friend(3), new Set([item(3, 'a')])],
  [friend(4), new Set([item(4, 'b')])],
])

describe('processAndSaveNewItems', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('emits one watchlist added event for the users whose rows were inserted', async () => {
    const { deps, emit } = createDeps([{ id: 1, user_id: 3, key: 'a' }])

    await processAndSaveNewItems(NEW_ITEMS, false, deps)

    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'watchlist',
        metadata: { action: 'added', userIds: [3] },
      }),
    )
  })

  it('emits nothing when the insert ignored every row', async () => {
    const { deps, emit } = createDeps([])

    await processAndSaveNewItems(NEW_ITEMS, false, deps)

    expect(emit).not.toHaveBeenCalled()
  })

  it('emits only the user whose row was inserted when two users share a key', async () => {
    const { deps, emit } = createDeps([{ id: 2, user_id: 4, key: 'shared' }])
    const sharedKey = new Map([
      [friend(3), new Set([item(3, 'shared')])],
      [friend(4), new Set([item(4, 'shared')])],
    ])

    await processAndSaveNewItems(sharedKey, false, deps)

    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { action: 'added', userIds: [4] },
      }),
    )
  })

  it('syncs Plex labels for each inserted row', async () => {
    const { deps, syncLabelForNewWatchlistItem } = createDeps([
      { id: 1, user_id: 3, key: 'a' },
      { id: 2, user_id: 4, key: 'b' },
    ])

    await processAndSaveNewItems(NEW_ITEMS, false, deps)

    expect(syncLabelForNewWatchlistItem).toHaveBeenCalledTimes(2)
    expect(syncLabelForNewWatchlistItem).toHaveBeenCalledWith(1, 'a', true)
  })

  it('skips the per-item Plex label sync on a metadata refresh', async () => {
    const { deps, syncLabelForNewWatchlistItem } = createDeps([
      { id: 1, user_id: 3, key: 'a' },
      { id: 2, user_id: 4, key: 'b' },
    ])

    await processAndSaveNewItems(NEW_ITEMS, true, deps)

    expect(deps.db.createWatchlistItems).toHaveBeenCalledWith(
      expect.any(Array),
      { onConflict: 'merge' },
    )
    expect(syncLabelForNewWatchlistItem).not.toHaveBeenCalled()
  })
})

describe('linkExistingItems', () => {
  it('throws when the links cannot be saved', async () => {
    const { deps } = createDeps([])
    vi.mocked(deps.db.createWatchlistItems).mockRejectedValue(
      new Error('database is locked'),
    )
    const link = new Map([
      [friend(3), new Set([{ ...item(3, 'a'), guids: [], genres: [] }])],
    ])

    await expect(linkExistingItems(link, deps)).rejects.toThrow(
      'database is locked',
    )
    expect(deps.handleLinkedItemsForLabelSync).not.toHaveBeenCalled()
  })
})
