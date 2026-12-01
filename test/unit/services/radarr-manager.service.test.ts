import { ARR_API_KEY_PLACEHOLDER } from '@root/schemas/common/arr-placeholder.js'
import { WebhookCallbackError } from '@root/types/arr-connection.types.js'
import type {
  RadarrInstance,
  Item as RadarrItem,
  RadarrMovie,
} from '@root/types/radarr.types.js'
import { createArrCaches } from '@services/arr/arr-caches.js'
import { CacheRegistry } from '@services/cache-registry.service.js'
import type { DatabaseService } from '@services/database.service.js'
import { RadarrService } from '@services/radarr.service.js'
import { RadarrManagerService } from '@services/radarr-manager.service.js'
import type { FastifyInstance } from 'fastify'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from 'vitest'
import { createMockLogger } from '../../mocks/logger.js'

const INSTANCE: RadarrInstance = {
  id: 1,
  name: 'Test Radarr',
  baseUrl: 'http://radarr.test',
  apiKey: 'test-api-key',
  bypassIgnored: false,
  existingContentMode: 'off',
  tags: [],
  isDefault: true,
}

const ADDED = {
  rootFolder: '/sent',
  qualityProfileId: 6,
  tags: ['3'],
}

describe('RadarrManagerService.movieExistsByTmdbId', () => {
  let getRadarrInstance: Mock<DatabaseService['getRadarrInstance']>
  let service: RadarrService
  let manager: RadarrManagerService

  beforeEach(() => {
    getRadarrInstance = vi.fn<DatabaseService['getRadarrInstance']>(
      async () => INSTANCE,
    )
    const db: Partial<DatabaseService> = { getRadarrInstance }
    const fastify: Partial<FastifyInstance> = {
      db: db as DatabaseService,
      caches: new CacheRegistry(),
    }
    service = new RadarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify as FastifyInstance,
      createArrCaches(new CacheRegistry()),
    )
    manager = new RadarrManagerService(
      createMockLogger(),
      fastify as FastifyInstance,
    )
    // biome-ignore lint/complexity/useLiteralKeys: dot access to a private member does not compile
    manager['services'].set(1, service)
  })

  function lookupReturns(found: boolean, checked = true) {
    vi.spyOn(service, 'existsInLibrary').mockResolvedValue({
      found,
      checked,
      serviceName: 'Radarr',
    })
  }

  it('returns a lookup hit without consulting exclusions', async () => {
    lookupReturns(true)
    const isExcluded = vi.spyOn(service, 'isTmdbIdExcluded')

    const result = await manager.movieExistsByTmdbId(1, 123)

    expect(result.found).toBe(true)
    expect(getRadarrInstance).not.toHaveBeenCalled()
    expect(isExcluded).not.toHaveBeenCalled()
  })

  it('skips exclusions when the instance bypasses them', async () => {
    lookupReturns(false)
    getRadarrInstance.mockResolvedValue({ ...INSTANCE, bypassIgnored: true })
    const isExcluded = vi.spyOn(service, 'isTmdbIdExcluded')

    const result = await manager.movieExistsByTmdbId(1, 123)

    expect(result.found).toBe(false)
    expect(isExcluded).not.toHaveBeenCalled()
  })

  it('reports an excluded miss as found', async () => {
    lookupReturns(false)
    vi.spyOn(service, 'isTmdbIdExcluded').mockResolvedValue(true)

    const result = await manager.movieExistsByTmdbId(1, 123)

    expect(result).toMatchObject({
      found: true,
      checked: true,
      excluded: true,
      instanceId: 1,
    })
  })

  it('reports a miss that is not excluded as not found', async () => {
    lookupReturns(false)
    vi.spyOn(service, 'isTmdbIdExcluded').mockResolvedValue(false)

    const result = await manager.movieExistsByTmdbId(1, 123)

    expect(result).toMatchObject({ found: false, checked: true })
  })

  it('reports a miss as unchecked when the exclusion lookup fails', async () => {
    lookupReturns(false)
    vi.spyOn(service, 'isTmdbIdExcluded').mockRejectedValue(
      new Error('Radarr API error'),
    )

    const result = await manager.movieExistsByTmdbId(1, 123)

    expect(result).toMatchObject({ found: false, checked: false })
  })

  it('passes an unchecked lookup through without an instance lookup', async () => {
    lookupReturns(false, false)

    const result = await manager.movieExistsByTmdbId(1, 123)

    expect(result).toMatchObject({ found: false, checked: false })
    expect(getRadarrInstance).not.toHaveBeenCalled()
  })
})

describe('RadarrManagerService.routeItemToRadarr', () => {
  const item: RadarrItem = { title: 'Movie', type: 'movie', guids: ['tmdb:1'] }
  let service: RadarrService
  let manager: RadarrManagerService
  let addToRadarr: Mock<RadarrService['addToRadarr']>
  let db: Partial<DatabaseService>
  let emit: Mock<FastifyInstance['progress']['emit']>

  beforeEach(() => {
    emit = vi.fn()
    db = {
      getRadarrInstance: vi.fn<DatabaseService['getRadarrInstance']>(
        async () => ({
          ...INSTANCE,
          qualityProfile: '4',
          rootFolder: '/movies',
          tags: ['a', 'a'],
          searchOnAdd: false,
          minimumAvailability: 'announced',
          monitor: 'none',
        }),
      ),
      updateWatchlistItem: vi.fn<DatabaseService['updateWatchlistItem']>(
        async () => true,
      ),
    }
    const fastify: Partial<FastifyInstance> = {
      caches: new CacheRegistry(),
      db: db as DatabaseService,
      progress: { emit } as unknown as FastifyInstance['progress'],
    }
    service = new RadarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify as FastifyInstance,
      createArrCaches(new CacheRegistry()),
    )
    addToRadarr = vi.spyOn(service, 'addToRadarr').mockResolvedValue(ADDED)
    manager = new RadarrManagerService(
      createMockLogger(),
      fastify as FastifyInstance,
    )
    // biome-ignore lint/complexity/useLiteralKeys: dot access to a private member does not compile
    manager['services'].set(1, service)
  })

  it('emits a watchlist status event for the routed user', async () => {
    await manager.routeItemToRadarr(item, 'key', 2, 1)

    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'watchlist',
        metadata: { action: 'status', userIds: [2] },
      }),
    )
  })

  it('sends the instance values when the settings inherit', async () => {
    const applied = await manager.routeItemToRadarr(item, 'key', 2, 1, false, {
      rootFolder: null,
      qualityProfile: null,
      searchOnAdd: null,
      minimumAvailability: null,
      monitor: null,
    })

    expect(applied).toEqual({
      instanceId: 1,
      instanceType: 'radarr',
      qualityProfile: 6,
      rootFolder: '/sent',
      tags: ['3'],
      searchOnAdd: false,
      minimumAvailability: 'announced',
      monitor: 'none',
    })
    expect(addToRadarr).toHaveBeenCalledWith(
      expect.anything(),
      '/movies',
      4,
      ['a'],
      false,
      'announced',
      'none',
    )
  })

  it('reports what the add service resolved for an instance with no folder, profile or tags', async () => {
    db.getRadarrInstance = vi.fn<DatabaseService['getRadarrInstance']>(
      async () => ({ ...INSTANCE, qualityProfile: null, rootFolder: null }),
    )

    const applied = await manager.routeItemToRadarr(item, 'key', 2, 1, false, {
      tags: [],
    })

    expect(addToRadarr).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      undefined,
      [],
      true,
      'released',
      'movieOnly',
    )
    expect(applied).toMatchObject({
      qualityProfile: 6,
      rootFolder: '/sent',
      tags: ['3'],
    })
  })

  it('sends the settings it was given in place of the instance values', async () => {
    const applied = await manager.routeItemToRadarr(item, 'key', 2, 1, false, {
      rootFolder: '/rule',
      qualityProfile: 9,
      tags: ['b'],
      searchOnAdd: true,
      minimumAvailability: 'released',
      monitor: 'movieOnly',
    })

    expect(applied).toEqual({
      instanceId: 1,
      instanceType: 'radarr',
      qualityProfile: 6,
      rootFolder: '/sent',
      tags: ['3'],
      searchOnAdd: true,
      minimumAvailability: 'released',
      monitor: 'movieOnly',
    })
    expect(addToRadarr).toHaveBeenCalledWith(
      expect.anything(),
      '/rule',
      9,
      ['b'],
      true,
      'released',
      'movieOnly',
    )
  })

  it('refuses an instance that is not set up without calling it', async () => {
    db.getRadarrInstance = vi.fn<DatabaseService['getRadarrInstance']>(
      async () => ({ ...INSTANCE, apiKey: ARR_API_KEY_PLACEHOLDER }),
    )

    await expect(manager.routeItemToRadarr(item, 'key', 2, 1)).rejects.toThrow(
      'is not set up',
    )
    expect(addToRadarr).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
  })
})

describe('RadarrManagerService dormant reactivation', () => {
  const item: RadarrItem = { title: 'Movie', type: 'movie', guids: ['tmdb:1'] }
  const ALREADY_ADDED = new Error('This movie has already been added')
  const DORMANT: RadarrMovie = {
    id: 42,
    title: 'Movie',
    tmdbId: 1,
    monitored: false,
    hasFile: false,
  }
  let service: RadarrService
  let manager: RadarrManagerService
  let instance: RadarrInstance
  let addToRadarr: Mock<RadarrService['addToRadarr']>
  let reactivateInRadarr: Mock<RadarrService['reactivateInRadarr']>
  let findInLibrary: Mock<RadarrService['findInLibrary']>
  let updateWatchlistItem: Mock<DatabaseService['updateWatchlistItem']>

  beforeEach(() => {
    instance = { ...INSTANCE, existingContentMode: 'dormant' }
    updateWatchlistItem = vi.fn<DatabaseService['updateWatchlistItem']>(
      async () => true,
    )
    const db: Partial<DatabaseService> = {
      getRadarrInstance: vi.fn<DatabaseService['getRadarrInstance']>(
        async () => instance,
      ),
      updateWatchlistItem,
    }
    const fastify: Partial<FastifyInstance> = {
      caches: new CacheRegistry(),
      db: db as DatabaseService,
      progress: { emit: vi.fn() } as unknown as FastifyInstance['progress'],
    }
    service = new RadarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify as FastifyInstance,
      createArrCaches(new CacheRegistry()),
    )
    addToRadarr = vi
      .spyOn(service, 'addToRadarr')
      .mockRejectedValue(ALREADY_ADDED)
    reactivateInRadarr = vi
      .spyOn(service, 'reactivateInRadarr')
      .mockResolvedValue(ADDED)
    findInLibrary = vi
      .spyOn(service, 'findInLibrary')
      .mockResolvedValue(DORMANT)
    manager = new RadarrManagerService(
      createMockLogger(),
      fastify as FastifyInstance,
    )
    // biome-ignore lint/complexity/useLiteralKeys: dot access to a private member does not compile
    manager['services'].set(1, service)
  })

  it('reactivates a dormant movie when the add reports it already added', async () => {
    const applied = await manager.routeItemToRadarr(item, 'key', 2, 1)

    expect(findInLibrary).toHaveBeenCalledWith(1)
    expect(reactivateInRadarr).toHaveBeenCalledWith(
      DORMANT,
      expect.objectContaining({ title: 'Movie' }),
      undefined,
      undefined,
      [],
      true,
      'released',
      'movieOnly',
    )
    expect(applied).toMatchObject({ instanceId: 1, rootFolder: '/sent' })
    expect(updateWatchlistItem).toHaveBeenCalledWith(
      2,
      'key',
      expect.objectContaining({ status: 'requested', radarr_instance_id: 1 }),
    )
  })

  it('makes no lookup when the add succeeds', async () => {
    addToRadarr.mockResolvedValue(ADDED)

    await manager.routeItemToRadarr(item, 'key', 2, 1)

    expect(findInLibrary).not.toHaveBeenCalled()
    expect(reactivateInRadarr).not.toHaveBeenCalled()
  })

  it('rethrows when the instance leaves existing content as is', async () => {
    instance = { ...INSTANCE, existingContentMode: 'off' }

    await expect(manager.routeItemToRadarr(item, 'key', 2, 1)).rejects.toBe(
      ALREADY_ADDED,
    )
    expect(findInLibrary).not.toHaveBeenCalled()
  })

  it('rethrows for a syncing route', async () => {
    await expect(
      manager.routeItemToRadarr(item, 'key', 2, 1, true),
    ).rejects.toBe(ALREADY_ADDED)
    expect(findInLibrary).not.toHaveBeenCalled()
  })

  it('rethrows when the stored movie is not dormant', async () => {
    findInLibrary.mockResolvedValue({ ...DORMANT, hasFile: true })

    await expect(manager.routeItemToRadarr(item, 'key', 2, 1)).rejects.toBe(
      ALREADY_ADDED,
    )
    expect(reactivateInRadarr).not.toHaveBeenCalled()
  })

  it('checks the stored movie under the instance mode', async () => {
    const isDormant = vi.spyOn(service, 'isDormant')

    await manager.routeItemToRadarr(item, 'key', 2, 1)

    expect(isDormant).toHaveBeenCalledWith(DORMANT, 'dormant')
  })

  it('reactivates an unmonitored movie with a file in unmonitored mode', async () => {
    instance = { ...INSTANCE, existingContentMode: 'unmonitored' }
    const withFile = { ...DORMANT, hasFile: true }
    findInLibrary.mockResolvedValue(withFile)
    const isDormant = vi.spyOn(service, 'isDormant')

    await manager.routeItemToRadarr(item, 'key', 2, 1)

    expect(isDormant).toHaveBeenCalledWith(withFile, 'unmonitored')
    expect(reactivateInRadarr).toHaveBeenCalledWith(
      withFile,
      expect.objectContaining({ title: 'Movie' }),
      undefined,
      undefined,
      [],
      true,
      'released',
      'movieOnly',
    )
  })

  it('rethrows for a monitored movie in unmonitored mode', async () => {
    instance = { ...INSTANCE, existingContentMode: 'unmonitored' }
    findInLibrary.mockResolvedValue({ ...DORMANT, monitored: true })

    await expect(manager.routeItemToRadarr(item, 'key', 2, 1)).rejects.toBe(
      ALREADY_ADDED,
    )
    expect(reactivateInRadarr).not.toHaveBeenCalled()
  })

  it('rethrows for a syncing route in unmonitored mode', async () => {
    instance = { ...INSTANCE, existingContentMode: 'unmonitored' }

    await expect(
      manager.routeItemToRadarr(item, 'key', 2, 1, true),
    ).rejects.toBe(ALREADY_ADDED)
    expect(findInLibrary).not.toHaveBeenCalled()
  })

  it('rethrows any other add error without a lookup', async () => {
    const failure = new Error('Radarr is down')
    addToRadarr.mockRejectedValue(failure)

    await expect(manager.routeItemToRadarr(item, 'key', 2, 1)).rejects.toBe(
      failure,
    )
    expect(findInLibrary).not.toHaveBeenCalled()
  })

  describe('hasDormantCopy', () => {
    it('is true for a dormant movie on a reactivating instance', async () => {
      await expect(manager.hasDormantCopy(1, 1)).resolves.toBe(true)
    })

    it('is false without a lookup when the instance leaves content as is', async () => {
      instance = { ...INSTANCE, existingContentMode: 'off' }

      await expect(manager.hasDormantCopy(1, 1)).resolves.toBe(false)
      expect(findInLibrary).not.toHaveBeenCalled()
    })

    it('is false for a movie with a file in dormant mode', async () => {
      findInLibrary.mockResolvedValue({ ...DORMANT, hasFile: true })

      await expect(manager.hasDormantCopy(1, 1)).resolves.toBe(false)
    })

    it('is true for an unmonitored movie with a file in unmonitored mode', async () => {
      instance = { ...INSTANCE, existingContentMode: 'unmonitored' }
      findInLibrary.mockResolvedValue({ ...DORMANT, hasFile: true })

      await expect(manager.hasDormantCopy(1, 1)).resolves.toBe(true)
    })

    it('is false for a monitored movie in unmonitored mode', async () => {
      instance = { ...INSTANCE, existingContentMode: 'unmonitored' }
      findInLibrary.mockResolvedValue({ ...DORMANT, monitored: true })

      await expect(manager.hasDormantCopy(1, 1)).resolves.toBe(false)
    })

    it('is false when the movie is not in the library', async () => {
      findInLibrary.mockResolvedValue(undefined)

      await expect(manager.hasDormantCopy(1, 1)).resolves.toBe(false)
    })

    it('is false when the movie is monitored', async () => {
      findInLibrary.mockResolvedValue({ ...DORMANT, monitored: true })

      await expect(manager.hasDormantCopy(1, 1)).resolves.toBe(false)
    })

    it('rejects when the lookup fails', async () => {
      findInLibrary.mockRejectedValue(new Error('Radarr is down'))

      await expect(manager.hasDormantCopy(1, 1)).rejects.toThrow(
        'Radarr is down',
      )
    })
  })
})

describe('RadarrManagerService.resyncWebhooks', () => {
  let manager: RadarrManagerService
  let fastify: Partial<FastifyInstance>
  let initialize: Mock<RadarrService['initialize']>

  function seedOldService(appBaseUrl: string) {
    const oldService = new RadarrService(
      createMockLogger(),
      appBaseUrl,
      3003,
      fastify as FastifyInstance,
      createArrCaches(new CacheRegistry()),
    )
    // biome-ignore lint/complexity/useLiteralKeys: dot access to a private member does not compile
    manager['services'].set(1, oldService)
    return vi.spyOn(oldService, 'removeWebhook').mockResolvedValue()
  }

  beforeEach(() => {
    const db: Partial<DatabaseService> = {
      getAllRadarrInstances: vi.fn<DatabaseService['getAllRadarrInstances']>(
        async () => [INSTANCE],
      ),
    }
    fastify = {
      caches: new CacheRegistry(),
      db: db as DatabaseService,
      config: {
        baseUrl: 'http://localhost',
        port: 3003,
      } as FastifyInstance['config'],
    }
    manager = new RadarrManagerService(
      createMockLogger(),
      fastify as FastifyInstance,
    )
    initialize = vi
      .spyOn(RadarrService.prototype, 'initialize')
      .mockResolvedValue()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('removes the old hook only after the new one is stored', async () => {
    const removeWebhook = seedOldService('http://old-host')

    const results = await manager.resyncWebhooks()

    expect(results).toEqual([
      expect.objectContaining({ success: true, code: null }),
    ])
    expect(removeWebhook).toHaveBeenCalledOnce()
    expect(initialize.mock.invocationCallOrder[0]).toBeLessThan(
      removeWebhook.mock.invocationCallOrder[0],
    )
  })

  it('keeps the old hook and service when the new one is rejected', async () => {
    const removeWebhook = seedOldService('http://old-host')
    // biome-ignore lint/complexity/useLiteralKeys: dot access to a private member does not compile
    const oldService = manager['services'].get(1)
    initialize.mockRejectedValue(
      new WebhookCallbackError(
        'Failed to create webhook: Unable to send test message',
      ),
    )

    const results = await manager.resyncWebhooks()

    expect(results).toEqual([
      expect.objectContaining({
        success: false,
        code: 'callback_failed',
        message: 'Failed to create webhook: Unable to send test message',
      }),
    ])
    expect(removeWebhook).not.toHaveBeenCalled()
    expect(manager.getRadarrService(1)).toBe(oldService)
  })

  it('never removes the hook when the name is unchanged', async () => {
    const removeWebhook = seedOldService('http://localhost')

    const results = await manager.resyncWebhooks()

    expect(results).toEqual([expect.objectContaining({ success: true })])
    expect(removeWebhook).not.toHaveBeenCalled()
  })

  it('codes any other failure as unreachable', async () => {
    initialize.mockRejectedValue(new Error('fetch failed'))

    const results = await manager.resyncWebhooks()

    expect(results).toEqual([
      expect.objectContaining({
        success: false,
        code: 'unreachable',
        message: 'fetch failed',
      }),
    ])
  })
})

describe('RadarrManagerService.testWebhookAddress', () => {
  let manager: RadarrManagerService
  let fastify: Partial<FastifyInstance>
  let testWebhookCallback: Mock<RadarrService['testWebhookCallback']>

  beforeEach(() => {
    const db: Partial<DatabaseService> = {
      getAllRadarrInstances: vi.fn<DatabaseService['getAllRadarrInstances']>(
        async () => [
          INSTANCE,
          { ...INSTANCE, id: 2, name: 'Down' },
          { ...INSTANCE, id: 3, apiKey: ARR_API_KEY_PLACEHOLDER },
        ],
      ),
    }
    fastify = {
      caches: new CacheRegistry(),
      db: db as DatabaseService,
      config: {
        baseUrl: 'http://localhost',
        port: 3003,
      } as FastifyInstance['config'],
    }
    manager = new RadarrManagerService(
      createMockLogger(),
      fastify as FastifyInstance,
    )
    testWebhookCallback = vi
      .spyOn(RadarrService.prototype, 'testWebhookCallback')
      .mockResolvedValue()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('tests every real instance and skips placeholders', async () => {
    const results = await manager.testWebhookAddress('http://new-host', 4004)

    expect(results).toEqual([
      expect.objectContaining({ instanceId: 1, success: true, code: null }),
      expect.objectContaining({ instanceId: 2, success: true, code: null }),
    ])
    expect(
      testWebhookCallback.mock.calls.map(([instance]) => instance.id),
    ).toEqual([1, 2])
  })

  it('codes a rejected callback apart from an unreachable arr', async () => {
    testWebhookCallback.mockImplementation(async (instance) => {
      throw instance.id === 1
        ? new WebhookCallbackError('Unable to send test message')
        : new Error('fetch failed')
    })

    const results = await manager.testWebhookAddress('http://new-host', 4004)

    expect(results).toEqual([
      expect.objectContaining({
        instanceId: 1,
        success: false,
        code: 'callback_failed',
        message: 'Unable to send test message',
      }),
      expect.objectContaining({
        instanceId: 2,
        success: false,
        code: 'unreachable',
        message: 'fetch failed',
      }),
    ])
  })

  it('leaves the service map untouched', async () => {
    const existing = new RadarrService(
      createMockLogger(),
      'http://localhost',
      3003,
      fastify as FastifyInstance,
      createArrCaches(new CacheRegistry()),
    )
    // biome-ignore lint/complexity/useLiteralKeys: dot access to a private member does not compile
    manager['services'].set(1, existing)

    await manager.testWebhookAddress('http://new-host', 4004)

    expect(manager.getRadarrService(1)).toBe(existing)
    expect(manager.getRadarrService(2)).toBeUndefined()
  })
})
