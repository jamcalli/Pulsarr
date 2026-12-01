import {
  HttpError,
  WebhookCallbackError,
} from '@root/types/arr-connection.types.js'
import type {
  SonarrEpisode,
  SonarrInstance,
  SonarrPost,
  SonarrSeries,
} from '@root/types/sonarr.types.js'
import { createArrCaches } from '@services/arr/arr-caches.js'
import { CacheRegistry } from '@services/cache-registry.service.js'
import { isDormantSeries, SonarrService } from '@services/sonarr.service.js'
import type { FastifyInstance } from 'fastify'
import { HttpResponse, http } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockLogger } from '../../mocks/logger.js'
import { server } from '../../setup/msw-setup.js'

const EXCLUSIONS_URL = 'http://sonarr.test/api/v3/importlistexclusion/paged'

const INSTANCE: SonarrInstance = {
  id: 1,
  name: 'Test Sonarr',
  baseUrl: 'http://sonarr.test',
  apiKey: 'placeholder',
  bypassIgnored: false,
  existingContentMode: 'off',
  seasonMonitoring: 'all',
  monitorNewItems: 'all',
  tags: [],
  isDefault: true,
}

function serveExclusions(
  tvdbIds: number[],
  gate?: Promise<void>,
): { calls: number } {
  const counter = { calls: 0 }
  server.use(
    http.get(EXCLUSIONS_URL, async () => {
      counter.calls++
      await gate
      return HttpResponse.json({
        page: 1,
        pageSize: 1000,
        totalRecords: tvdbIds.length,
        records: tvdbIds.map((tvdbId, index) => ({
          id: index + 1,
          tvdbId,
          title: `Excluded ${tvdbId}`,
        })),
      })
    }),
  )
  return counter
}

describe('SonarrService.isTvdbIdExcluded', () => {
  let service: SonarrService

  let now: number

  beforeEach(async () => {
    now = 1
    service = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      {} as FastifyInstance,
      createArrCaches(new CacheRegistry({ now: () => now })),
    )
    await service.initialize(INSTANCE)
  })

  it('resolves true when the exclusion list contains the id', async () => {
    serveExclusions([123])

    await expect(service.isTvdbIdExcluded(123)).resolves.toBe(true)
  })

  it('resolves false when the exclusion list does not contain the id', async () => {
    serveExclusions([123])

    await expect(service.isTvdbIdExcluded(456)).resolves.toBe(false)
  })

  it('shares one fetch between concurrent calls', async () => {
    const counter = serveExclusions([123])

    const results = await Promise.all([
      service.isTvdbIdExcluded(123),
      service.isTvdbIdExcluded(456),
    ])

    expect(results).toEqual([true, false])
    expect(counter.calls).toBe(1)
  })

  it('shares a pending fetch that outlives the TTL', async () => {
    const gate = Promise.withResolvers<void>()
    const counter = serveExclusions([123], gate.promise)
    const first = service.isTvdbIdExcluded(123)
    now += 31_000
    const second = service.isTvdbIdExcluded(123)
    gate.resolve()

    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    expect(counter.calls).toBe(1)
  })

  it('serves a second call within the TTL from cache', async () => {
    const counter = serveExclusions([123])

    await service.isTvdbIdExcluded(123)
    await service.isTvdbIdExcluded(456)

    expect(counter.calls).toBe(1)
  })

  it('re-reads the list once the TTL has passed', async () => {
    const counter = serveExclusions([123])

    await service.isTvdbIdExcluded(123)
    now += 30_001
    await service.isTvdbIdExcluded(123)

    expect(counter.calls).toBe(2)
  })

  it('recovers after a failed fetch', async () => {
    server.use(
      http.get(EXCLUSIONS_URL, () => new HttpResponse(null, { status: 500 })),
    )
    await expect(service.isTvdbIdExcluded(123)).rejects.toMatchObject({
      name: 'HttpError',
      status: 500,
    })

    serveExclusions([123])

    await expect(service.isTvdbIdExcluded(123)).resolves.toBe(true)
  })

  it('rejects when the exclusion endpoint fails', async () => {
    server.use(
      http.get(EXCLUSIONS_URL, () => new HttpResponse(null, { status: 500 })),
    )

    await expect(service.isTvdbIdExcluded(123)).rejects.toMatchObject({
      name: 'HttpError',
      status: 500,
    })
  })
})

describe('SonarrService.addToSonarr', () => {
  let service: SonarrService
  let posted: SonarrPost | undefined

  beforeEach(async () => {
    posted = undefined
    service = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      {} as FastifyInstance,
      createArrCaches(new CacheRegistry()),
    )
    await service.initialize({ ...INSTANCE, tags: ['5'] })
    server.use(
      http.get('http://sonarr.test/api/v3/rootfolder', () =>
        HttpResponse.json([{ id: 1, path: '/first' }]),
      ),
      http.get('http://sonarr.test/api/v3/qualityprofile', () =>
        HttpResponse.json([{ id: 3, name: 'HD' }]),
      ),
      http.get('http://sonarr.test/api/v3/tag', () =>
        HttpResponse.json([{ id: 5, label: 'kids' }]),
      ),
      http.post('http://sonarr.test/api/v3/series', async ({ request }) => {
        posted = (await request.json()) as SonarrPost
        return HttpResponse.json(
          {
            id: 9,
            rootFolderPath: '/arr-root',
            qualityProfileId: 8,
            tags: [5, 7],
          },
          { status: 201 },
        )
      }),
    )
  })

  it('sends the instance fallbacks and returns what the arr created', async () => {
    const added = await service.addToSonarr(
      { title: 'Show', type: 'show', guids: ['tvdb:1'] },
      undefined,
      undefined,
      [],
    )

    expect(added).toEqual({
      seriesId: 9,
      rootFolder: '/arr-root',
      qualityProfileId: 8,
      tags: ['kids', '7'],
    })
    expect(posted).toMatchObject({
      rootFolderPath: '/first',
      qualityProfileId: 3,
      tags: ['5'],
    })
  })
})

describe('isDormantSeries', () => {
  const NOW = Date.parse('2026-06-01T00:00:00Z')
  const AIRED = '2026-01-01T00:00:00Z'
  const UPCOMING = '2027-01-01T00:00:00Z'

  function episode(
    fields: Partial<
      Pick<SonarrEpisode, 'monitored' | 'hasFile' | 'seasonNumber'>
    > & { airDateUtc?: string },
  ) {
    return {
      monitored: false,
      hasFile: false,
      seasonNumber: 1,
      airDateUtc: AIRED,
      ...fields,
    }
  }

  it('is dormant when unmonitored with no files', () => {
    expect(
      isDormantSeries(
        { monitored: false },
        [episode({}), episode({})],
        'dormant',
        NOW,
      ),
    ).toBe(true)
  })

  it('is not dormant when a complete show is unmonitored', () => {
    expect(
      isDormantSeries(
        { monitored: false },
        [episode({ hasFile: true }), episode({ hasFile: true })],
        'dormant',
        NOW,
      ),
    ).toBe(false)
  })

  it('is not dormant when the series is monitored and has no episodes', () => {
    expect(isDormantSeries({ monitored: true }, [], 'dormant', NOW)).toBe(false)
  })

  it('is dormant when nothing is monitored and an aired episode is missing beside files', () => {
    expect(
      isDormantSeries(
        { monitored: true },
        [episode({ hasFile: true }), episode({})],
        'dormant',
        NOW,
      ),
    ).toBe(true)
  })

  it('ignores unaired missing episodes when the show has files', () => {
    expect(
      isDormantSeries(
        { monitored: false },
        [episode({ hasFile: true }), episode({ airDateUtc: UPCOMING })],
        'dormant',
        NOW,
      ),
    ).toBe(false)
  })

  it('ignores missing specials when the show has files', () => {
    expect(
      isDormantSeries(
        { monitored: false },
        [episode({ hasFile: true }), episode({ seasonNumber: 0 })],
        'dormant',
        NOW,
      ),
    ).toBe(false)
  })

  it('is not dormant while any episode is monitored', () => {
    expect(
      isDormantSeries(
        { monitored: true },
        [episode({ monitored: true }), episode({})],
        'dormant',
        NOW,
      ),
    ).toBe(false)
  })

  it('qualifies a complete unmonitored show only in unmonitored mode', () => {
    const complete = [episode({ hasFile: true }), episode({ hasFile: true })]
    expect(
      isDormantSeries({ monitored: false }, complete, 'dormant', NOW),
    ).toBe(false)
    expect(
      isDormantSeries({ monitored: false }, complete, 'unmonitored', NOW),
    ).toBe(true)
  })

  it('qualifies an unmonitored show with no files in unmonitored mode', () => {
    expect(
      isDormantSeries({ monitored: false }, [episode({})], 'unmonitored', NOW),
    ).toBe(true)
  })

  it('never qualifies a show with anything monitored in unmonitored mode', () => {
    expect(
      isDormantSeries(
        { monitored: true },
        [episode({ monitored: true, hasFile: true }), episode({})],
        'unmonitored',
        NOW,
      ),
    ).toBe(false)
    expect(isDormantSeries({ monitored: true }, [], 'unmonitored', NOW)).toBe(
      false,
    )
  })
})

describe('SonarrService.reactivateInSonarr', () => {
  const EXISTING: SonarrSeries = {
    id: 42,
    title: 'Show',
    tvdbId: 1,
    monitored: false,
    rootFolderPath: '/old',
    statistics: { episodeFileCount: 0 },
  }
  let service: SonarrService
  let requests: Array<{ path: string; body: Record<string, unknown> }>

  beforeEach(async () => {
    requests = []
    service = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      {} as FastifyInstance,
      createArrCaches(new CacheRegistry()),
    )
    await service.initialize({ ...INSTANCE, tags: ['5'] })
    const record = async (path: string, request: Request) => {
      requests.push({
        path,
        body: (await request.json()) as Record<string, unknown>,
      })
    }
    server.use(
      http.get('http://sonarr.test/api/v3/rootfolder', () =>
        HttpResponse.json([{ id: 1, path: '/first' }]),
      ),
      http.get('http://sonarr.test/api/v3/qualityprofile', () =>
        HttpResponse.json([{ id: 3, name: 'HD' }]),
      ),
      http.get('http://sonarr.test/api/v3/tag', () =>
        HttpResponse.json([{ id: 5, label: 'kids' }]),
      ),
      http.put(
        'http://sonarr.test/api/v3/series/editor',
        async ({ request }) => {
          await record('series/editor', request)
          return HttpResponse.json(
            [
              {
                ...EXISTING,
                monitored: true,
                rootFolderPath: '/stored',
                qualityProfileId: 3,
                tags: [5, 9],
              },
            ],
            { status: 202 },
          )
        },
      ),
      http.post('http://sonarr.test/api/v3/seasonpass', async ({ request }) => {
        await record('seasonpass', request)
        return HttpResponse.json({}, { status: 202 })
      }),
      http.post('http://sonarr.test/api/v3/command', async ({ request }) => {
        await record('command', request)
        return HttpResponse.json({ id: 1 }, { status: 201 })
      }),
    )
  })

  it('writes the add settings, applies the monitor preset, then searches the series', async () => {
    const applied = await service.reactivateInSonarr(
      EXISTING,
      { title: 'Show', type: 'show', guids: ['tvdb:1'] },
      'dormant',
      '/tv',
      3,
      undefined,
      true,
      'firstSeason',
      'anime',
    )

    expect(requests).toEqual([
      {
        path: 'series/editor',
        body: {
          seriesIds: [42],
          monitorNewItems: 'all',
          qualityProfileId: 3,
          seriesType: 'anime',
          moveFiles: false,
          tags: [5],
          applyTags: 'add',
          rootFolderPath: '/tv',
        },
      },
      {
        path: 'seasonpass',
        body: {
          series: [{ id: 42, monitored: true }],
          monitoringOptions: { monitor: 'firstSeason' },
        },
      },
      {
        path: 'command',
        body: { name: 'MissingEpisodeSearch', seriesId: 42, monitored: true },
      },
    ])
    expect(applied).toEqual({
      seriesId: 42,
      rootFolder: '/stored',
      qualityProfileId: 3,
      qualityProfileName: 'HD',
      tags: ['kids'],
    })
  })

  it('keeps the root folder of a show that has files', async () => {
    await service.reactivateInSonarr(
      { ...EXISTING, statistics: { episodeFileCount: 4 } },
      { title: 'Show', type: 'show', guids: ['tvdb:1'] },
      'dormant',
      '/tv',
    )

    expect(requests[0].body).not.toHaveProperty('rootFolderPath')
  })

  it('skips the search when search on add is off', async () => {
    await service.reactivateInSonarr(
      EXISTING,
      { title: 'Show', type: 'show', guids: ['tvdb:1'] },
      'dormant',
      undefined,
      undefined,
      undefined,
      false,
    )

    expect(requests.map((request) => request.path)).toEqual([
      'series/editor',
      'seasonpass',
    ])
  })

  it('resolves when the search fails after monitoring was written', async () => {
    server.use(
      http.post('http://sonarr.test/api/v3/command', () =>
        HttpResponse.json({ message: 'boom' }, { status: 500 }),
      ),
    )

    const applied = await service.reactivateInSonarr(
      EXISTING,
      { title: 'Show', type: 'show', guids: ['tvdb:1'] },
      'dormant',
      '/tv',
    )

    expect(applied.seriesId).toBe(42)
    expect(requests.map((request) => request.path)).toEqual([
      'series/editor',
      'seasonpass',
    ])
  })

  it('rejects when the season pass fails, with monitoring left out of the editor write', async () => {
    server.use(
      http.post('http://sonarr.test/api/v3/seasonpass', () =>
        HttpResponse.json({ message: 'boom' }, { status: 500 }),
      ),
    )

    await expect(
      service.reactivateInSonarr(
        EXISTING,
        { title: 'Show', type: 'show', guids: ['tvdb:1'] },
        'dormant',
        '/tv',
      ),
    ).rejects.toThrow()
    expect(requests.map((request) => request.path)).toEqual(['series/editor'])
    expect(requests[0].body).not.toHaveProperty('monitored')
  })

  it('searches the whole series in unmonitored mode', async () => {
    await service.reactivateInSonarr(
      { ...EXISTING, statistics: { episodeFileCount: 4 } },
      { title: 'Show', type: 'show', guids: ['tvdb:1'] },
      'unmonitored',
      '/tv',
      undefined,
      undefined,
      true,
    )

    expect(requests.at(-1)).toEqual({
      path: 'command',
      body: { name: 'SeriesSearch', seriesId: 42 },
    })
  })
})

describe('SonarrService.updateSeasonMonitoring', () => {
  const SERIES: SonarrSeries = {
    id: 42,
    title: 'Show',
    tvdbId: 1,
    seasons: [
      { seasonNumber: 1, monitored: true },
      { seasonNumber: 2, monitored: false },
    ],
  }
  let service: SonarrService
  let puts: Array<Record<string, unknown>>

  beforeEach(async () => {
    puts = []
    service = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      {} as FastifyInstance,
      createArrCaches(new CacheRegistry()),
    )
    await service.initialize(INSTANCE)
    server.use(
      http.get('http://sonarr.test/api/v3/series/42', () =>
        HttpResponse.json(SERIES),
      ),
      http.put('http://sonarr.test/api/v3/series/42', async ({ request }) => {
        puts.push((await request.json()) as Record<string, unknown>)
        return HttpResponse.json(SERIES, { status: 202 })
      }),
    )
  })

  it('returns false with no write when the season flag already matches', async () => {
    await expect(service.updateSeasonMonitoring(42, 2, false)).resolves.toBe(
      false,
    )

    expect(puts).toEqual([])
  })

  it('returns false with no write when unmonitoring a season Sonarr does not list', async () => {
    await expect(service.updateSeasonMonitoring(42, 3, false)).resolves.toBe(
      false,
    )

    expect(puts).toEqual([])
  })

  it('throws when monitoring a season Sonarr does not list', async () => {
    await expect(service.updateSeasonMonitoring(42, 3, true)).rejects.toThrow(
      'Season 3 not found',
    )

    expect(puts).toEqual([])
  })

  it('returns true after writing the season flag when it differs', async () => {
    await expect(service.updateSeasonMonitoring(42, 2, true)).resolves.toBe(
      true,
    )

    expect(puts).toEqual([
      {
        ...SERIES,
        seasons: [
          { seasonNumber: 1, monitored: true },
          { seasonNumber: 2, monitored: true },
        ],
      },
    ])
  })
})

describe('SonarrService webhook setup', () => {
  const NOTIFICATION_URL = 'http://sonarr.test/api/v3/notification'
  let service: SonarrService
  let requests: Array<{ method: string; id?: number }>
  let lastDefinition: Record<string, unknown> | null

  function serveHooks(
    hooks: Array<{ id: number; name: string; url: string }>,
    putStatus = 202,
    deleteStatus = 200,
  ) {
    server.use(
      http.get(NOTIFICATION_URL, () =>
        HttpResponse.json(
          hooks.map((hook) => ({
            id: hook.id,
            name: hook.name,
            fields: [{ name: 'url', value: hook.url }],
          })),
        ),
      ),
      http.put(`${NOTIFICATION_URL}/:id`, async ({ request, params }) => {
        const body = (await request.json()) as { id: number }
        lastDefinition = body
        requests.push({ method: 'PUT', id: Number(params.id) })
        expect(body.id).toBe(Number(params.id))
        return putStatus === 202
          ? HttpResponse.json(body.id, { status: 202 })
          : HttpResponse.json(
              [
                {
                  propertyName: 'Url',
                  errorMessage: 'Unable to send test message',
                },
              ],
              { status: putStatus },
            )
      }),
      http.post(NOTIFICATION_URL, () => {
        requests.push({ method: 'POST' })
        return HttpResponse.json({ id: 9 }, { status: 201 })
      }),
      http.delete(`${NOTIFICATION_URL}/:id`, ({ params }) => {
        requests.push({ method: 'DELETE', id: Number(params.id) })
        return HttpResponse.json({}, { status: deleteStatus })
      }),
    )
  }

  async function initialize() {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      await Promise.all([
        service.initialize({ ...INSTANCE, apiKey: 'real-key' }),
        vi.advanceTimersByTimeAsync(1000),
      ])
    } finally {
      vi.useRealTimers()
    }
  }

  beforeEach(() => {
    requests = []
    lastDefinition = null
    const fastify = {
      server: { listening: true },
      config: { basePath: '/', webhookSecret: 'secret' },
    }
    service = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify as unknown as FastifyInstance,
      createArrCaches(new CacheRegistry()),
    )
  })

  const expectedUrl =
    'http://localhost:3003/v1/notifications/webhook?instanceId=sonarrtest'

  it('subscribes to per-file downloads only, never upgrades or import complete', async () => {
    serveHooks([
      { id: 172, name: service.getWebhookName(), url: 'http://stale' },
    ])

    await initialize()

    expect(lastDefinition).toMatchObject({
      onDownload: true,
      onUpgrade: false,
      onImportComplete: false,
    })
  })

  it('updates the current hook by id', async () => {
    serveHooks([
      { id: 172, name: service.getWebhookName(), url: 'http://stale' },
      { id: 50, name: 'Pulsarr', url: expectedUrl },
    ])

    await initialize()

    expect(requests).toEqual([
      { method: 'PUT', id: 172 },
      { method: 'DELETE', id: 50 },
    ])
  })

  it('migrates a legacy hook by updating it in place', async () => {
    serveHooks([{ id: 50, name: 'Pulsarr', url: expectedUrl }])

    await initialize()

    expect(requests).toEqual([{ method: 'PUT', id: 50 }])
  })

  it('creates a hook when none exists', async () => {
    serveHooks([{ id: 50, name: 'Pulsarr', url: 'http://other-pulsarr' }])

    await initialize()

    expect(requests).toEqual([{ method: 'POST' }])
  })

  it('keeps the updated hook when the legacy cleanup fails', async () => {
    serveHooks(
      [
        { id: 172, name: service.getWebhookName(), url: 'http://stale' },
        { id: 50, name: 'Pulsarr', url: expectedUrl },
      ],
      202,
      500,
    )

    await initialize()

    expect(requests).toEqual([
      { method: 'PUT', id: 172 },
      { method: 'DELETE', id: 50 },
    ])
  })

  it('never deletes a hook when the update is rejected', async () => {
    serveHooks(
      [
        { id: 172, name: service.getWebhookName(), url: 'http://stale' },
        { id: 50, name: 'Pulsarr', url: expectedUrl },
      ],
      400,
    )

    const result = initialize()
    await expect(result).rejects.toBeInstanceOf(WebhookCallbackError)
    await expect(result).rejects.toThrow('Unable to send test message')
    expect(requests).toEqual([{ method: 'PUT', id: 172 }])
  })

  describe('testWebhookCallback', () => {
    function serveCallbackTest(status: number) {
      server.use(
        http.post(`${NOTIFICATION_URL}/test`, async ({ request }) => {
          const body = (await request.json()) as { id?: number }
          requests.push(
            'id' in body ? { method: 'TEST', id: body.id } : { method: 'TEST' },
          )
          if (status === 200) return HttpResponse.json({})
          return status === 400
            ? HttpResponse.json(
                [
                  {
                    propertyName: 'Url',
                    errorMessage: 'Unable to send test message',
                  },
                ],
                { status },
              )
            : HttpResponse.json(
                { message: 'Unable to send test message: Connection refused' },
                { status },
              )
        }),
      )
    }

    const testCallback = () =>
      service.testWebhookCallback({ ...INSTANCE, apiKey: 'real-key' })

    it('posts the test with the current hook id', async () => {
      serveHooks([
        { id: 172, name: service.getWebhookName(), url: 'http://stale' },
        { id: 50, name: 'Pulsarr', url: expectedUrl },
      ])
      serveCallbackTest(200)

      await testCallback()

      expect(requests).toStrictEqual([{ method: 'TEST', id: 172 }])
    })

    it('posts the test with the legacy hook id when only legacy exists', async () => {
      serveHooks([{ id: 50, name: 'Pulsarr', url: expectedUrl }])
      serveCallbackTest(200)

      await testCallback()

      expect(requests).toStrictEqual([{ method: 'TEST', id: 50 }])
    })

    it('posts the test without an id when no Pulsarr hook exists', async () => {
      serveHooks([{ id: 50, name: 'Pulsarr', url: 'http://other-pulsarr' }])
      serveCallbackTest(200)

      await testCallback()

      expect(requests).toStrictEqual([{ method: 'TEST' }])
    })

    it.each([400, 500])(
      'throws WebhookCallbackError on a %i',
      async (status) => {
        serveHooks([
          { id: 172, name: service.getWebhookName(), url: 'http://stale' },
        ])
        serveCallbackTest(status)

        const result = testCallback()
        await expect(result).rejects.toBeInstanceOf(WebhookCallbackError)
        await expect(result).rejects.toThrow('Unable to send test message')
        expect(requests).toStrictEqual([{ method: 'TEST', id: 172 }])
      },
    )

    it('rethrows a network error unchanged', async () => {
      serveHooks([])
      server.use(
        http.post(`${NOTIFICATION_URL}/test`, () => HttpResponse.error()),
      )

      const result = testCallback()
      await expect(result).rejects.toBeInstanceOf(Error)
      await expect(result).rejects.not.toBeInstanceOf(WebhookCallbackError)
      expect(requests).toEqual([])
    })

    it('rethrows a 400 Name failure as an HttpError', async () => {
      serveHooks([])
      server.use(
        http.post(`${NOTIFICATION_URL}/test`, () =>
          HttpResponse.json(
            [{ propertyName: 'Name', errorMessage: 'Name should be unique' }],
            { status: 400 },
          ),
        ),
      )

      const result = testCallback()
      await expect(result).rejects.toBeInstanceOf(HttpError)
      await expect(result).rejects.not.toBeInstanceOf(WebhookCallbackError)
      await expect(result).rejects.toThrow('Name should be unique')
    })
  })
})

describe('SonarrService webhook definition', () => {
  const fastify = {
    server: { listening: true },
    config: { basePath: '/', webhookSecret: 'secret' },
  } as unknown as FastifyInstance

  it('tests the same webhook definition that setupWebhook registers', async () => {
    const bodies: { test?: object; create?: object } = {}
    server.use(
      http.get('http://sonarr.test/api/v3/system/status', () =>
        HttpResponse.json({
          appName: 'Sonarr',
          version: '4.0.0',
          branch: 'main',
          authentication: 'forms',
        }),
      ),
      http.get('http://sonarr.test/api/v3/notification', () =>
        HttpResponse.json([]),
      ),
      http.post(
        'http://sonarr.test/api/v3/notification/test',
        async ({ request }) => {
          bodies.test = (await request.json()) as object
          return HttpResponse.json('{}')
        },
      ),
      http.post(
        'http://sonarr.test/api/v3/notification',
        async ({ request }) => {
          bodies.create = (await request.json()) as object
          return HttpResponse.json({ id: 1 }, { status: 201 })
        },
      ),
    )

    const tester = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify,
      createArrCaches(new CacheRegistry()),
    )
    const result = await tester.testConnection('http://sonarr.test', 'key')
    expect(result).toEqual({
      success: true,
      code: null,
      message: 'Connection successful and webhook API accessible',
    })

    const registrar = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify,
      createArrCaches(new CacheRegistry()),
    )
    await registrar.initialize({ ...INSTANCE, apiKey: 'key' })

    expect(bodies.test).toBeDefined()
    expect(bodies.test).toEqual(bodies.create)
  })

  it('succeeds when the notification test returns no content', async () => {
    server.use(
      http.get('http://sonarr.test/api/v3/system/status', () =>
        HttpResponse.json({
          appName: 'Sonarr',
          version: '4.0.0',
          branch: 'main',
          authentication: 'forms',
        }),
      ),
      http.get('http://sonarr.test/api/v3/notification', () =>
        HttpResponse.json([]),
      ),
      http.post(
        'http://sonarr.test/api/v3/notification/test',
        () => new HttpResponse(null, { status: 204 }),
      ),
    )
    const tester = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify,
      createArrCaches(new CacheRegistry()),
    )

    const result = await tester.testConnection('http://sonarr.test', 'key')

    expect(result).toEqual({
      success: true,
      code: null,
      message: 'Connection successful and webhook API accessible',
    })
  })

  it('reports a webhook callback failure when the callback test times out', async () => {
    const controllers: AbortController[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController()
      controllers.push(controller)
      return controller.signal
    })
    server.use(
      http.get('http://sonarr.test/api/v3/system/status', () =>
        HttpResponse.json({
          appName: 'Sonarr',
          version: '4.0.0',
          branch: 'main',
          authentication: 'forms',
        }),
      ),
      http.get('http://sonarr.test/api/v3/notification', () =>
        HttpResponse.json([]),
      ),
      http.post('http://sonarr.test/api/v3/notification/test', () => {
        controllers.at(-1)?.abort(new DOMException('timed out', 'TimeoutError'))
        return new Promise<never>(() => {})
      }),
    )
    const tester = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify,
      createArrCaches(new CacheRegistry()),
    )

    try {
      const result = await tester.testConnection('http://sonarr.test', 'key')

      expect(result).toEqual({
        success: false,
        code: 'webhook_callback_failed',
        message:
          'Sonarr did not finish calling Pulsarr back in time. Check the webhook address.',
      })
      expect(timeout.mock.calls).toEqual([[10000], [10000], [10000]])
    } finally {
      timeout.mockRestore()
    }
  })

  it('reports unreachable when the notification list times out', async () => {
    const controllers: AbortController[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController()
      controllers.push(controller)
      return controller.signal
    })
    server.use(
      http.get('http://sonarr.test/api/v3/system/status', () =>
        HttpResponse.json({
          appName: 'Sonarr',
          version: '4.0.0',
          branch: 'main',
          authentication: 'forms',
        }),
      ),
      http.get('http://sonarr.test/api/v3/notification', () => {
        controllers.at(-1)?.abort(new DOMException('timed out', 'TimeoutError'))
        return new Promise<never>(() => {})
      }),
    )
    const tester = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify,
      createArrCaches(new CacheRegistry()),
    )

    try {
      const result = await tester.testConnection('http://sonarr.test', 'key')

      expect(result).toMatchObject({ success: false, code: 'unreachable' })
    } finally {
      timeout.mockRestore()
    }
  })

  it('reports auth when the notification list is forbidden', async () => {
    server.use(
      http.get('http://sonarr.test/api/v3/system/status', () =>
        HttpResponse.json({
          appName: 'Sonarr',
          version: '4.0.0',
          branch: 'main',
          authentication: 'forms',
        }),
      ),
      http.get(
        'http://sonarr.test/api/v3/notification',
        () => new HttpResponse(null, { status: 403 }),
      ),
    )
    const tester = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify,
      createArrCaches(new CacheRegistry()),
    )

    const result = await tester.testConnection('http://sonarr.test', 'key')

    expect(result).toEqual({
      success: false,
      code: 'auth',
      message:
        'Connected to Sonarr but cannot access notification API. Check API key permissions.',
    })
  })

  it.each([
    {
      label: 'carries the existing hook id',
      hooks: [{ id: 172, name: 'Pulsarr (localhost:3003)', fields: [] }],
      id: 172,
    },
    {
      label: 'carries no id without an existing hook',
      hooks: [],
      id: undefined,
    },
  ])('$label in the notification test body', async ({ hooks, id }) => {
    let testBody: { id?: number } | undefined
    server.use(
      http.get('http://sonarr.test/api/v3/system/status', () =>
        HttpResponse.json({
          appName: 'Sonarr',
          version: '4.0.0',
          branch: 'main',
          authentication: 'forms',
        }),
      ),
      http.get('http://sonarr.test/api/v3/notification', () =>
        HttpResponse.json(hooks),
      ),
      http.post(
        'http://sonarr.test/api/v3/notification/test',
        async ({ request }) => {
          testBody = (await request.json()) as { id?: number }
          return HttpResponse.json('{}')
        },
      ),
    )
    const tester = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify,
      createArrCaches(new CacheRegistry()),
    )

    await tester.testConnection('http://sonarr.test', 'key')

    expect(testBody?.id).toBe(id)
  })
})

describe('SonarrService.probe', () => {
  it('reads the routing options with credentials and never initializes', async () => {
    server.use(
      http.get('http://sonarr.test/api/v3/qualityprofile', () =>
        HttpResponse.json([{ id: 3, name: 'HD' }]),
      ),
      http.get('http://sonarr.test/api/v3/rootfolder', () =>
        HttpResponse.json([{ id: 1, path: '/media' }]),
      ),
      http.get('http://sonarr.test/api/v3/tag', () =>
        HttpResponse.json([{ id: 5, label: 'kids' }]),
      ),
    )
    const service = new SonarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      {} as FastifyInstance,
      createArrCaches(new CacheRegistry()),
    )
    const initialize = vi.spyOn(service, 'initialize')

    await expect(service.probe('http://sonarr.test', 'key')).resolves.toEqual({
      qualityProfiles: [{ id: 3, name: 'HD' }],
      rootFolders: [{ id: 1, path: '/media' }],
      tags: [{ id: 5, label: 'kids' }],
    })
    expect(initialize).not.toHaveBeenCalled()
  })
})
