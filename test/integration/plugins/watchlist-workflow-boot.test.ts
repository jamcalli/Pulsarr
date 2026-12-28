import type { RssWatchlistItem } from '@root/types/plex.types.js'
import { WatchlistWorkflowService } from '@services/watchlist-workflow.service.js'
import type { FastifyInstance } from 'fastify'
import { HttpResponse, http } from 'msw'
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { build } from '../../helpers/app.js'
import { patchConfigSettings } from '../../helpers/config-settings.js'
import {
  getTestDatabase,
  initializeTestDatabase,
  resetDatabase,
} from '../../helpers/database.js'
import { seedConfig } from '../../helpers/seeds/config.js'
import {
  seedAll,
  useArrHandlers,
  workflowState,
} from '../../helpers/watchlist-workflow.js'
import { server } from '../../setup/msw-setup.js'

// A full app boot takes 7-10s on loaded CI runners, past the global 10s timeout
describe('watchlist workflow boot auto-start', { timeout: 30_000 }, () => {
  let app: FastifyInstance | undefined

  beforeAll(async () => {
    await initializeTestDatabase()
  })

  beforeEach(async () => {
    await resetDatabase()
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  async function seedWithReady(isReady: boolean) {
    const knex = getTestDatabase()
    await seedConfig(knex)
    await patchConfigSettings(knex, { _isReady: isReady })
  }

  it('starts the workflow at boot when _isReady was persisted true', async () => {
    await seedWithReady(true)
    app = await build()
    await app.ready()

    const workflow = app.watchlistWorkflow
    await vi.waitFor(
      () => expect(['starting', 'running']).toContain(workflow.getStatus()),
      { timeout: 15_000 },
    )

    app.config.authenticationMethod = 'disabled'
    const stopRes = await app.inject({
      method: 'POST',
      url: '/v1/watchlist-workflow/stop',
    })
    expect(stopRes.statusCode).toBe(200)
    await vi.waitFor(() => expect(workflow.getStatus()).toBe('stopped'), {
      timeout: 15_000,
    })
  })

  it('does not start the workflow at boot when _isReady was persisted false', async () => {
    await seedWithReady(false)
    app = await build()
    await app.ready()

    // the auto-start callback was queued during boot; queue behind it
    await new Promise((resolve) => setImmediate(resolve))
    expect(app.watchlistWorkflow.getStatus()).toBe('stopped')
  })

  it('does not start the workflow at boot when no config row exists', async () => {
    app = await build()
    await app.ready()

    await new Promise((resolve) => setImmediate(resolve))
    expect(app.watchlistWorkflow.getStatus()).toBe('stopped')
  })
})

describe('watchlist workflow full reconcile', { timeout: 30_000 }, () => {
  let app: FastifyInstance | undefined

  beforeAll(async () => {
    await initializeTestDatabase()
  })

  beforeEach(async () => {
    await resetDatabase()
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  it('advances the last successful sync time', async () => {
    const knex = getTestDatabase()
    await seedAll(knex)
    await patchConfigSettings(knex, { _isReady: false })

    useArrHandlers()

    app = await build()
    await app.ready()

    const checkFriendChanges = vi
      .spyOn(app.plexWatchlist, 'checkFriendChanges')
      .mockResolvedValue({
        added: [],
        removed: [],
        userMap: new Map(),
        complete: true,
      })

    const before = app.watchlistWorkflow.getLastSuccessfulSyncTime()

    // reconcile only runs inside an open run; a fresh state is aborted
    const state = workflowState(app.watchlistWorkflow)
    state.beginRun()
    try {
      await app.watchlistWorkflow.reconcile()
    } finally {
      state.endRun()
    }

    expect(app.watchlistWorkflow.getLastSuccessfulSyncTime()).toBeGreaterThan(
      before,
    )
    expect(checkFriendChanges).toHaveBeenCalledTimes(1)
  })

  async function bootWithoutAutoStart(): Promise<FastifyInstance> {
    const knex = getTestDatabase()
    await seedAll(knex)
    await patchConfigSettings(knex, { _isReady: false })
    useArrHandlers()
    app = await build()
    await app.ready()
    vi.spyOn(app.plexWatchlist, 'checkFriendChanges').mockResolvedValue({
      added: [],
      removed: [],
      userMap: new Map(),
      complete: true,
    })
    return app
  }

  it('arms the next periodic reconciliation after a full sync requested while running', async () => {
    const booted = await bootWithoutAutoStart()
    const state = workflowState(booted.watchlistWorkflow)
    const status = state.status
    state.beginRun()
    state.status = 'running'
    try {
      await booted.watchlistWorkflow.reconcile()

      expect(state.reconciliationTimer).not.toBeNull()
    } finally {
      state.clearReconciliationTimer()
      state.status = status
      state.endRun()
    }
  })

  it('arms nothing after a full sync requested while the workflow is stopped', async () => {
    const booted = await bootWithoutAutoStart()
    const state = workflowState(booted.watchlistWorkflow)
    state.beginRun()
    try {
      await booted.watchlistWorkflow.reconcile()

      expect(state.reconciliationTimer).toBeNull()
    } finally {
      state.endRun()
    }
  })
})

describe('watchlist workflow rss mode', { timeout: 30_000 }, () => {
  let app: FastifyInstance | undefined
  let service: WatchlistWorkflowService | undefined

  beforeAll(async () => {
    await initializeTestDatabase()
  })

  beforeEach(async () => {
    await resetDatabase()
  })

  afterEach(async () => {
    await service?.stop()
    service = undefined
    await app?.close()
    app = undefined
  })

  it('primes the feed, then persists and routes an item the interval finds', async () => {
    const knex = getTestDatabase()
    await seedAll(knex)
    await patchConfigSettings(knex, {
      _isReady: false,
      selfRss: 'https://rss.test/self',
      friendsRss: 'https://rss.test/friends',
    })

    useArrHandlers()

    const selfItems: RssWatchlistItem[] = []
    let selfFetchCount = 0

    server.use(
      http.get('https://rss.test/self', () => {
        selfFetchCount += 1
        return HttpResponse.json({ items: selfItems })
      }),
      http.get('https://rss.test/friends', () =>
        HttpResponse.json({ items: [] }),
      ),
      http.get(
        'https://discover.provider.plex.tv/library/metadata/matches',
        () =>
          HttpResponse.json({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'rss-movie-key',
                  title: 'Rss Movie',
                  Guid: [{ id: 'tmdb://424242' }],
                  Genre: [{ tag: 'Action' }],
                },
              ],
            },
          }),
      ),
      http.get(
        'https://discover.provider.plex.tv/library/metadata/rss-movie-key',
        () =>
          HttpResponse.json({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'rss-movie-key',
                  title: 'Rss Movie',
                  Guid: [{ id: 'tmdb://424242' }],
                  Genre: [{ tag: 'Action' }],
                },
              ],
            },
          }),
      ),
      http.get('http://test-radarr:7878/api/v3/movie', () =>
        HttpResponse.json([]),
      ),
    )

    app = await build()
    await app.ready()

    vi.spyOn(app.plexWatchlist, 'generateAndSaveRssFeeds').mockResolvedValue({
      self: 'https://rss.test/self',
      friends: 'https://rss.test/friends',
    })
    vi.spyOn(app.plexWatchlist, 'checkFriendChanges').mockResolvedValue({
      added: [],
      removed: [],
      userMap: new Map(),
      complete: true,
    })
    const routeContent = vi
      .spyOn(app.contentRouter, 'routeContent')
      .mockResolvedValue({ routedInstances: [], routingDetails: [] })

    service = new WatchlistWorkflowService(app.log, app, 50)
    await service.startWorkflow()

    expect(service.isRssMode()).toBe(true)
    expect(service.getIsUsingRssFallback()).toBe(false)
    expect(selfFetchCount).toBeGreaterThanOrEqual(1)

    selfItems.push({
      title: 'Rss Movie',
      pubDate: '2026-01-01T00:00:00Z',
      link: 'https://watch.plex.tv/movie/rss-movie',
      guids: ['tmdb://424242'],
      description: 'Added to the self watchlist',
      category: 'movie',
      credits: [],
      keywords: ['Action'],
    })

    await vi.waitFor(
      async () => {
        const rows = await knex('watchlist_items').where({
          key: 'rss-movie-key',
        })
        expect(rows).toHaveLength(1)
        expect(rows[0].user_id).toBe(1)
        expect(routeContent).toHaveBeenCalledTimes(1)
      },
      { timeout: 10_000 },
    )

    expect(routeContent).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Rss Movie', type: 'movie' }),
      'rss-movie-key',
      expect.objectContaining({ userId: 1 }),
    )

    await service.stop()
    expect(service.getStatus()).toBe('stopped')
  })

  it('saves and routes the whole watchlist of a new friend the feed reveals', async () => {
    const knex = getTestDatabase()
    await seedAll(knex)
    await patchConfigSettings(knex, {
      _isReady: false,
      selfRss: 'https://rss.test/self',
      friendsRss: 'https://rss.test/friends',
    })

    useArrHandlers()

    const friendUuid = 'new-friend-uuid'
    const metadataResponse = (key: string, title: string, guid: string) =>
      HttpResponse.json({
        MediaContainer: {
          Metadata: [
            {
              ratingKey: key,
              title,
              Guid: [{ id: guid }],
              Genre: [{ tag: 'Action' }],
            },
          ],
        },
      })
    const feedMetadata = () =>
      metadataResponse('feed-key', 'Feed Movie', 'tmdb://424242')

    const friendsItems: RssWatchlistItem[] = []
    let friendsFetchCount = 0
    let feedLookupAt = 0

    server.use(
      http.get('https://rss.test/self', () => HttpResponse.json({ items: [] })),
      http.get('https://rss.test/friends', () => {
        friendsFetchCount += 1
        return HttpResponse.json({ items: friendsItems })
      }),
      http.get(
        'https://discover.provider.plex.tv/library/metadata/matches',
        () => {
          feedLookupAt = friendsFetchCount
          return feedMetadata()
        },
      ),
      http.get(
        'https://discover.provider.plex.tv/library/metadata/feed-key',
        feedMetadata,
      ),
      http.get(
        'https://discover.provider.plex.tv/library/metadata/older-key',
        () => metadataResponse('older-key', 'Older Movie', 'tmdb://515151'),
      ),
      http.post('https://community.plex.tv/api', async ({ request }) => {
        const body = (await request.clone().json()) as {
          query: string
          variables?: { user?: { id: string } }
        }
        if (
          !body.query.includes('query GetWatchlistHub') ||
          body.variables?.user?.id !== friendUuid
        ) {
          return
        }
        return HttpResponse.json({
          data: {
            userV2: {
              watchlist: {
                nodes: [
                  { id: 'feed-key', title: 'Feed Movie', type: 'MOVIE' },
                  { id: 'older-key', title: 'Older Movie', type: 'MOVIE' },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        })
      }),
      http.get('http://test-radarr:7878/api/v3/movie', () =>
        HttpResponse.json([]),
      ),
    )

    app = await build()
    await app.ready()
    const { db } = app

    vi.spyOn(app.plexWatchlist, 'generateAndSaveRssFeeds').mockResolvedValue({
      self: 'https://rss.test/self',
      friends: 'https://rss.test/friends',
    })
    const checkFriendChanges = vi
      .spyOn(app.plexWatchlist, 'checkFriendChanges')
      .mockResolvedValue({
        added: [],
        removed: [],
        userMap: new Map(),
        complete: true,
      })
    const routeContent = vi
      .spyOn(app.contentRouter, 'routeContent')
      .mockResolvedValue({ routedInstances: [], routingDetails: [] })

    service = new WatchlistWorkflowService(app.log, app, 50)
    await service.startWorkflow()
    expect(service.isRssMode()).toBe(true)

    checkFriendChanges.mockImplementation(async () => {
      const { user, created } = await db.getOrCreateUser({
        name: 'new-friend',
        apprise: null,
        alias: null,
        discord_id: null,
        notify_apprise: false,
        notify_discord: false,
        notify_discord_mention: true,
        notify_plex_mobile: false,
        can_sync: true,
        requires_approval: false,
        is_primary_token: false,
        plex_uuid: friendUuid,
      })
      const entry = { userId: user.id, username: user.name }
      return {
        added: created
          ? [{ ...entry, watchlistId: friendUuid, isPrimary: false }]
          : [],
        removed: [],
        userMap: new Map([[friendUuid, entry]]),
        complete: true,
      }
    })
    friendsItems.push({
      title: 'Feed Movie',
      pubDate: '2026-01-01T00:00:00Z',
      link: 'https://watch.plex.tv/movie/feed-movie',
      guids: ['tmdb://424242'],
      description: 'Added to a friend watchlist',
      category: 'movie',
      credits: [],
      keywords: ['Action'],
      author: friendUuid,
    })

    // Checks run one at a time, so a later fetch means the feed item is fully processed
    await vi.waitFor(
      () => {
        expect(feedLookupAt).toBeGreaterThan(0)
        expect(friendsFetchCount).toBeGreaterThan(feedLookupAt)
      },
      { timeout: 10_000 },
    )

    const friend = await knex('users').where({ plex_uuid: friendUuid }).first()
    const saved = await knex('watchlist_items')
      .where({ user_id: friend.id })
      .orderBy('key')
      .pluck('key')
    expect(saved).toEqual(['feed-key', 'older-key'])
    expect(
      routeContent.mock.calls
        .map(([, key, options]) => [key, options?.userId])
        .sort(),
    ).toEqual([
      ['feed-key', friend.id],
      ['older-key', friend.id],
    ])
  })
})
