import type { Item, TokenWatchlistItem } from '@root/types/plex.types.js'
import {
  processItemsForUser,
  type UnifiedProcessorDeps,
} from '@services/plex-watchlist/orchestration/unified-processor.js'
import { HttpResponse, http } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockLogger } from '../../../../mocks/logger.js'
import { server } from '../../../../setup/msw-setup.js'

const USER = { watchlistId: '', username: 'user3', userId: 3 }

function item(key: string): TokenWatchlistItem {
  return {
    id: key,
    title: key,
    key,
    type: 'movie',
    user_id: USER.userId,
    status: 'pending',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }
}

function createDeps() {
  const db = {
    getUser: vi.fn(async (id: number) => ({ id, can_sync: true })),
    getWatchlistItemsByKeys: vi.fn(async (): Promise<Item[]> => []),
    createWatchlistItems: vi.fn(
      async (): Promise<{ id: number; user_id: number; key: string }[]> => [],
    ),
    syncGenresFromItems: vi.fn(async () => undefined),
  }
  const deps = {
    db,
    logger: createMockLogger(),
    config: { plexTokens: ['token'] },
    fastify: {
      progress: { emit: vi.fn(), hasActiveConnections: () => false },
      tmdb: { isConfigured: () => false },
    },
    handleLinkedItemsForLabelSync: vi.fn(async () => undefined),
  } as unknown as UnifiedProcessorDeps
  return { deps, db }
}

const keysOf = (items: Item[]) => items.map((i) => i.key)

describe('processItemsForUser', () => {
  let deps: UnifiedProcessorDeps
  let db: ReturnType<typeof createDeps>['db']

  beforeEach(() => {
    const created = createDeps()
    deps = created.deps
    db = created.db
    server.use(
      http.get(
        'https://discover.provider.plex.tv/library/metadata/:id',
        ({ params }) => {
          if (params.id === 'failing') return HttpResponse.error()
          if (params.id === 'gone') {
            return new HttpResponse(null, { status: 404 })
          }
          return HttpResponse.json({
            MediaContainer: { Metadata: [{ Guid: [{ id: 'tmdb://1' }] }] },
          })
        },
      ),
    )
  })

  function stubExistingItem() {
    db.getWatchlistItemsByKeys.mockResolvedValue([
      { ...item('linked'), user_id: 99, guids: ['tmdb:2'], genres: [] },
    ])
  }

  it('returns a failed lookup beside the good item it was processed with', async () => {
    const result = await processItemsForUser(
      { user: USER, items: [item('failing'), item('gone'), item('good')] },
      deps,
    )

    expect(keysOf(result.processedItems)).toEqual(['good'])
    expect(result.failedKeys).toEqual(['failing'])
  })

  it('returns the saved items when linking fails afterwards', async () => {
    stubExistingItem()
    db.createWatchlistItems
      .mockResolvedValueOnce([{ id: 1, user_id: USER.userId, key: 'good' }])
      .mockRejectedValueOnce(new Error('database is locked'))

    const result = await processItemsForUser(
      { user: USER, items: [item('good'), item('linked')] },
      deps,
    )

    expect(keysOf(result.processedItems)).toEqual(['good'])
    expect(result.linkedItems).toEqual([])
    expect(result.failedKeys).toEqual(['linked'])
  })

  it('returns new and linked items when the genre sync fails', async () => {
    stubExistingItem()
    db.syncGenresFromItems.mockRejectedValue(new Error('genres failed'))

    const result = await processItemsForUser(
      { user: USER, items: [item('good'), item('linked')] },
      deps,
    )

    expect(keysOf(result.processedItems)).toEqual(['good'])
    expect(keysOf(result.linkedItems)).toEqual(['linked'])
    expect(result.failedKeys).toEqual([])
  })

  it('returns linked items when their label sync fails', async () => {
    stubExistingItem()
    vi.mocked(deps.handleLinkedItemsForLabelSync).mockRejectedValue(
      new Error('labels failed'),
    )

    const result = await processItemsForUser(
      { user: USER, items: [item('linked')] },
      deps,
    )

    expect(keysOf(result.linkedItems)).toEqual(['linked'])
    expect(result.failedKeys).toEqual([])
  })

  it('throws when new items cannot be saved', async () => {
    db.createWatchlistItems.mockRejectedValue(new Error('database is locked'))

    await expect(
      processItemsForUser({ user: USER, items: [item('good')] }, deps),
    ).rejects.toThrow('database is locked')
  })
})
