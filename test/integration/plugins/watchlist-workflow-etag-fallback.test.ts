import { EtagPoller } from '@services/plex-watchlist/etag/etag-poller.js'
import { runPeriodicReconciliation } from '@services/watchlist-workflow/lifecycle/reconciliation-tick.js'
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
import { createDeferred } from '../../helpers/deferred.js'
import {
  seedAll,
  useArrHandlers,
  workflowDeps,
  workflowState,
} from '../../helpers/watchlist-workflow.js'
import { server } from '../../setup/msw-setup.js'

const WATCHLIST_URL =
  'https://discover.provider.plex.tv/library/sections/watchlist/all'

const POLL_CYCLE_MS = 5 * 60 * 1000

function watchlistReply(key: string, title: string) {
  return HttpResponse.json(
    {
      MediaContainer: {
        totalSize: 1,
        Metadata: [{ ratingKey: key, title, type: 'movie' }],
      },
    },
    { headers: { etag: `W/"${key}"` } },
  )
}

describe('watchlist workflow etag fallback', { timeout: 30_000 }, () => {
  let app: FastifyInstance | undefined
  let service: WatchlistWorkflowService | undefined

  beforeAll(async () => {
    await initializeTestDatabase()
  })

  beforeEach(async () => {
    await resetDatabase()
  })

  afterEach(async () => {
    vi.useRealTimers()
    await service?.stop()
    service = undefined
    await app?.close()
    app = undefined
  })

  it('falls back to the real poller and reconciles on the scheduled tick', async () => {
    const knex = getTestDatabase()
    await seedAll(knex)
    await patchConfigSettings(knex, { _isReady: false })

    useArrHandlers()

    app = await build()
    await app.ready()

    vi.spyOn(app.plexWatchlist, 'generateAndSaveRssFeeds').mockRejectedValue(
      new Error('rss unavailable'),
    )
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

    expect(service.getIsUsingRssFallback()).toBe(true)
    expect(service.isRssMode()).toBe(false)

    await vi.waitFor(
      () => expect(checkFriendChanges).toHaveBeenCalledTimes(4),
      {
        timeout: 10_000,
      },
    )

    const syncTimeBefore = service.getLastSuccessfulSyncTime()
    const callsBefore = checkFriendChanges.mock.calls.length

    await expect(
      runPeriodicReconciliation(workflowDeps(service)),
    ).resolves.toBeUndefined()

    expect(service.getLastSuccessfulSyncTime()).toBeGreaterThanOrEqual(
      syncTimeBefore,
    )
    expect(checkFriendChanges).toHaveBeenCalledTimes(callsBefore + 1)
    expect(routeContent).not.toHaveBeenCalled()
    expect(workflowState(service).reconciliationTimer).not.toBeNull()
  })

  it('releases the reconciliation timer and queue when startup fails, and can start again', async () => {
    const knex = getTestDatabase()
    await seedAll(knex)
    await patchConfigSettings(knex, { _isReady: false })

    useArrHandlers()

    app = await build()
    await app.ready()

    vi.spyOn(app.plexWatchlist, 'generateAndSaveRssFeeds').mockRejectedValue(
      new Error('rss unavailable'),
    )
    const checkFriendChanges = vi
      .spyOn(app.plexWatchlist, 'checkFriendChanges')
      .mockRejectedValue(new Error('plex down'))

    service = new WatchlistWorkflowService(app.log, app, 50)

    await expect(service.startWorkflow()).rejects.toThrow('plex down')

    expect(service.getStatus()).toBe('stopped')
    expect(workflowState(service).reconciliationTimer).toBeNull()

    checkFriendChanges.mockResolvedValue({
      added: [],
      removed: [],
      userMap: new Map(),
      complete: true,
    })

    await expect(service.startWorkflow()).resolves.toBe(true)
    expect(service.getStatus()).toBe('running')
    expect(workflowState(service).reconciliationTimer).not.toBeNull()
  })

  it('drops the result of a staggered poll when the service stops while it is in flight', async () => {
    const knex = getTestDatabase()
    await seedAll(knex)
    await patchConfigSettings(knex, { _isReady: false })

    useArrHandlers()
    server.use(
      http.get(
        'https://discover.provider.plex.tv/library/metadata/stopped-movie',
        () =>
          HttpResponse.json({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'stopped-movie',
                  title: 'Stopped Movie',
                  Guid: [{ id: 'tmdb://880088' }],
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

    vi.spyOn(app.plexWatchlist, 'generateAndSaveRssFeeds').mockRejectedValue(
      new Error('rss unavailable'),
    )
    vi.spyOn(app.plexWatchlist, 'checkFriendChanges').mockResolvedValue({
      added: [],
      removed: [],
      userMap: new Map(),
      complete: true,
    })
    const routeContent = vi
      .spyOn(app.contentRouter, 'routeContent')
      .mockResolvedValue({ routedInstances: [], routingDetails: [] })

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
      shouldAdvanceTime: true,
    })

    service = new WatchlistWorkflowService(app.log, app, 50)
    await service.startWorkflow()

    const pollStarted = createDeferred<void>()
    const pollReply = createDeferred<void>()
    server.use(
      http.get(WATCHLIST_URL, async () => {
        pollStarted.resolve()
        await pollReply.promise
        return watchlistReply('stopped-movie', 'Stopped Movie')
      }),
    )
    const checkUser = vi.spyOn(EtagPoller.prototype, 'checkUser')

    await vi.advanceTimersByTimeAsync(POLL_CYCLE_MS)
    await pollStarted.promise
    vi.useRealTimers()

    await service.stop()
    service = undefined
    pollReply.resolve()
    await checkUser.mock.results[0].value
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(routeContent).not.toHaveBeenCalled()
    const rows = await knex('watchlist_items').where({ key: 'stopped-movie' })
    expect(rows).toHaveLength(0)
  })

  it('routes items queued while Sonarr was down once it recovers, except removed ones', async () => {
    const knex = getTestDatabase()
    await seedAll(knex)
    await patchConfigSettings(knex, { _isReady: false })

    useArrHandlers()
    server.use(
      http.get(
        'https://discover.provider.plex.tv/library/metadata/deferred-movie',
        () =>
          HttpResponse.json({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'deferred-movie',
                  title: 'Deferred Movie',
                  Guid: [{ id: 'tmdb://990099' }],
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

    vi.spyOn(app.plexWatchlist, 'generateAndSaveRssFeeds').mockRejectedValue(
      new Error('rss unavailable'),
    )
    vi.spyOn(app.plexWatchlist, 'checkFriendChanges').mockResolvedValue({
      added: [],
      removed: [],
      userMap: new Map(),
      complete: true,
    })
    const routeContent = vi
      .spyOn(app.contentRouter, 'routeContent')
      .mockResolvedValue({ routedInstances: [], routingDetails: [] })

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      shouldAdvanceTime: true,
    })

    service = new WatchlistWorkflowService(app.log, app, 50)
    await service.startWorkflow()

    server.use(
      http.get('http://test-sonarr:8989/api/v3/system/status', () =>
        HttpResponse.json({}, { status: 503 }),
      ),
      http.get(WATCHLIST_URL, () =>
        watchlistReply('deferred-movie', 'Deferred Movie'),
      ),
    )
    const queue = workflowState(service).deferredRoutingQueue
    queue?.enqueue({
      userId: 1,
      items: [
        {
          title: 'Removed Movie',
          key: 'removed-movie',
          type: 'movie',
          guids: ['tmdb:770077'],
          genres: [],
          user_id: 1,
          status: 'pending',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    })

    await vi.advanceTimersByTimeAsync(POLL_CYCLE_MS)
    await vi.waitFor(() => expect(queue?.getQueueSize()).toBe(2), {
      timeout: 10_000,
    })

    expect(
      await knex('watchlist_items').where({ key: 'deferred-movie' }),
    ).toHaveLength(1)
    expect(routeContent).not.toHaveBeenCalled()

    server.use(
      http.get('http://test-sonarr:8989/api/v3/system/status', () =>
        HttpResponse.json({ version: '4.0.0' }),
      ),
    )

    // the deferred queue drains on its own two-minute health-check interval
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
    vi.useRealTimers()

    await vi.waitFor(() => expect(routeContent).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    })
    expect(routeContent).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Deferred Movie', type: 'movie' }),
      'deferred-movie',
      expect.objectContaining({ userId: 1 }),
    )
  })
})
