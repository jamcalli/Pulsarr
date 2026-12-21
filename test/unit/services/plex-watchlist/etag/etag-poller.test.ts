import type { Config } from '@root/types/config.types.js'
import type { EtagPollResult, EtagUserInfo } from '@root/types/plex.types.js'
import { EtagPoller } from '@services/plex-watchlist/etag/etag-poller.js'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockLogger } from '../../../../mocks/logger.js'
import { server } from '../../../../setup/msw-setup.js'

const WATCHLIST_URL =
  'https://discover.provider.plex.tv/library/sections/watchlist/all'
const COMMUNITY_API_URL = 'https://community.plex.tv/api'

function captureTokens(conditional: boolean[] = []): string[] {
  const tokens: string[] = []
  server.use(
    http.get(WATCHLIST_URL, ({ request }) => {
      tokens.push(request.headers.get('X-Plex-Token') ?? '')
      conditional.push(request.headers.has('If-None-Match'))
      return HttpResponse.json(
        { MediaContainer: { Metadata: [] } },
        { headers: { etag: 'W/"1"' } },
      )
    }),
  )
  return tokens
}

describe('EtagPoller config access', () => {
  it('reads the token from the current config on every call', async () => {
    let config = { plexTokens: ['token-old'] } as Config
    const poller = new EtagPoller(() => config, createMockLogger())
    const tokens = captureTokens()

    await poller.establishBaseline({
      userId: 1,
      username: 'primary',
      isPrimary: true,
    })
    config = { plexTokens: ['token-new'] } as Config
    poller.clearCache()
    await poller.establishBaseline({
      userId: 1,
      username: 'primary',
      isPrimary: true,
    })

    expect(tokens).toEqual(['token-old', 'token-new'])
  })

  it('discards baselines when the token changes so the new account is re-baselined', async () => {
    let config = { plexTokens: ['token-old'] } as Config
    const poller = new EtagPoller(() => config, createMockLogger())
    const conditional: boolean[] = []
    const tokens = captureTokens(conditional)
    const primary = { userId: 1, username: 'primary', isPrimary: true }

    await poller.establishBaseline(primary)
    expect(poller.getCache().has('primary:1')).toBe(true)

    config = { plexTokens: ['token-new'] } as Config
    const result = await poller.checkUser(primary)

    expect(result.changed).toBe(false)
    expect(tokens).toEqual(['token-old', 'token-new'])
    expect(conditional).toEqual([false, false])
  })

  it('discards bulk baselines when the token changes before the first bulk check', async () => {
    let config = { plexTokens: ['token-old'] } as Config
    const poller = new EtagPoller(() => config, createMockLogger())
    const conditional: boolean[] = []
    const tokens = captureTokens(conditional)

    await poller.establishAllBaselines(1, [])
    expect(poller.getCache().has('primary:1')).toBe(true)

    config = { plexTokens: ['token-new'] } as Config
    const results = await poller.checkAllEtags(1, [])

    expect(results).toEqual([])
    expect(tokens).toEqual(['token-old', 'token-new'])
    expect(conditional).toEqual([false, false])
  })

  it('skips the baseline while no token is configured, then proceeds once one is set', async () => {
    let config = { plexTokens: [] as string[] } as Config
    const poller = new EtagPoller(() => config, createMockLogger())
    const tokens = captureTokens()

    await poller.establishBaseline({
      userId: 1,
      username: 'primary',
      isPrimary: true,
    })
    expect(tokens).toEqual([])

    config = { plexTokens: ['token-new'] } as Config
    await poller.establishBaseline({
      userId: 1,
      username: 'primary',
      isPrimary: true,
    })
    expect(tokens).toEqual(['token-new'])
  })
})

describe('EtagPoller staggered loop restart', () => {
  const SLOT_MS = (5 * 60 * 1000) / 2

  function unchanged(user: EtagUserInfo): EtagPollResult {
    return {
      changed: false,
      userId: user.userId,
      isPrimary: user.isPrimary,
      newItems: [],
    }
  }

  function createPoller() {
    const poller = new EtagPoller(
      () => ({ plexTokens: ['token'] }) as Config,
      createMockLogger(),
    )
    const checkedAt: number[] = []
    const checkUser = vi
      .spyOn(poller, 'checkUser')
      .mockImplementation(async (user) => {
        checkedAt.push(Date.now())
        return unchanged(user)
      })
    return { poller, checkedAt, checkUser }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('runs a single loop when restarted while the old loop has a check in flight', async () => {
    const { poller, checkedAt, checkUser } = createPoller()
    let release: () => void = () => {}
    checkUser.mockImplementationOnce(
      (user) =>
        new Promise((resolve) => {
          checkedAt.push(Date.now())
          release = () => resolve(unchanged(user))
        }),
    )
    const onCycleStart = vi.fn(async () => [])

    poller.startStaggeredPolling(1, [], vi.fn(), onCycleStart)
    await vi.advanceTimersByTimeAsync(SLOT_MS)
    expect(checkUser).toHaveBeenCalledTimes(1)

    poller.stopStaggeredPolling()
    poller.startStaggeredPolling(1, [], vi.fn(), onCycleStart)
    await vi.advanceTimersByTimeAsync(0)
    const cycleStartsBeforeRelease = onCycleStart.mock.calls.length
    release()
    await vi.advanceTimersByTimeAsync(0)

    expect(onCycleStart).toHaveBeenCalledTimes(cycleStartsBeforeRelease)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(2 * SLOT_MS)
    expect(checkedAt).toEqual([SLOT_MS, 2 * SLOT_MS, 3 * SLOT_MS])
    expect(vi.getTimerCount()).toBe(1)

    poller.stopStaggeredPolling()
  })

  it('does not let a check that finishes after a restart overwrite the cache', async () => {
    const poller = new EtagPoller(
      () => ({ plexTokens: ['token'] }) as Config,
      createMockLogger(),
    )
    const primary = { userId: 1, username: 'primary', isPrimary: true }
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    server.use(
      http.get(WATCHLIST_URL, async () => {
        calls++
        if (calls === 1) {
          return HttpResponse.json(
            { MediaContainer: { Metadata: [] } },
            { headers: { etag: 'W/"1"' } },
          )
        }
        await held
        return HttpResponse.json(
          {
            MediaContainer: {
              Metadata: [{ ratingKey: 'stale', title: 'Stale', type: 'movie' }],
            },
          },
          { headers: { etag: 'W/"stale"' } },
        )
      }),
    )

    await poller.establishBaseline(primary)
    poller.startStaggeredPolling(
      1,
      [],
      vi.fn(),
      vi.fn(async () => []),
    )
    await vi.advanceTimersByTimeAsync(SLOT_MS)
    expect(calls).toBe(2)

    poller.stopStaggeredPolling()
    poller.startStaggeredPolling(
      1,
      [],
      vi.fn(),
      vi.fn(async () => []),
    )
    release()
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0)

    expect(poller.getCache().get('primary:1')?.etag).toBe('W/"1"')
    poller.stopStaggeredPolling()
  })

  it('skips the baseline cache write for a stale generation', async () => {
    const poller = new EtagPoller(
      () => ({ plexTokens: ['token'] }) as Config,
      createMockLogger(),
    )
    const primary = { userId: 1, username: 'primary', isPrimary: true }
    captureTokens()
    poller.startStaggeredPolling(
      1,
      [],
      vi.fn(),
      vi.fn(async () => []),
    )

    await poller.checkUser(primary, -1)
    expect(poller.getCache().has('primary:1')).toBe(false)

    await poller.checkUser(primary)
    expect(poller.getCache().has('primary:1')).toBe(true)
    poller.stopStaggeredPolling()
  })

  it('skips the friend cache write for a stale generation', async () => {
    const poller = new EtagPoller(
      () => ({ plexTokens: ['token'] }) as Config,
      createMockLogger(),
    )
    const friend = {
      userId: 2,
      username: 'friend',
      isPrimary: false,
      watchlistId: 'friend-1',
    }
    const nodes = [{ id: 'a', title: 'A', type: 'movie' }]
    const cachedIds = () => poller.getCachedItems(friend).map((i) => i.id)
    server.use(
      http.post(COMMUNITY_API_URL, () =>
        HttpResponse.json({ data: { userV2: { watchlist: { nodes } } } }),
      ),
    )
    await poller.establishBaseline(friend)
    expect(cachedIds()).toEqual(['a'])
    poller.startStaggeredPolling(
      1,
      [friend],
      vi.fn(),
      vi.fn(async () => []),
    )

    nodes.unshift({ id: 'b', title: 'B', type: 'show' })
    await poller.checkUser(friend, -1)
    expect(cachedIds()).toEqual(['a'])

    await poller.checkUser(friend)
    expect(cachedIds()).toEqual(['b', 'a'])
    poller.stopStaggeredPolling()
  })

  it('drops the result of a check that finishes after a restart', async () => {
    const { poller, checkUser } = createPoller()
    let release: () => void = () => {}
    checkUser.mockImplementationOnce(
      (user) =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              changed: true,
              userId: user.userId,
              isPrimary: user.isPrimary,
              newItems: [{ id: 'new', title: 'New', type: 'movie' }],
            })
        }),
    )
    const staleOnUserChanged = vi.fn().mockResolvedValue(undefined)
    const onUserChanged = vi.fn().mockResolvedValue(undefined)

    poller.startStaggeredPolling(1, [], staleOnUserChanged, async () => [])
    await vi.advanceTimersByTimeAsync(SLOT_MS)
    expect(checkUser).toHaveBeenCalledTimes(1)

    poller.stopStaggeredPolling()
    poller.startStaggeredPolling(1, [], onUserChanged, async () => [])
    release()
    await vi.advanceTimersByTimeAsync(0)

    expect(staleOnUserChanged).not.toHaveBeenCalled()
    expect(onUserChanged).not.toHaveBeenCalled()

    poller.stopStaggeredPolling()
  })
})

describe('EtagPoller friend GraphQL requests', () => {
  const hostileId = 'friend-1"}) { id } } query Injected { me'

  it('sends the watchlist id as a variable, never inside the query text', async () => {
    const poller = new EtagPoller(
      () => ({ plexTokens: ['token'] }) as Config,
      createMockLogger(),
    )
    const friend = {
      userId: 2,
      username: 'friend',
      isPrimary: false,
      watchlistId: hostileId,
    }
    const bodies: {
      query: string
      variables?: { user?: { id?: string } }
    }[] = []
    server.use(
      http.post(COMMUNITY_API_URL, async ({ request }) => {
        bodies.push((await request.json()) as (typeof bodies)[number])
        return HttpResponse.json({
          data: { userV2: { watchlist: { nodes: [] } } },
        })
      }),
    )

    await poller.establishBaseline(friend)
    await poller.checkUser(friend)

    expect(bodies.map((body) => body.query.match(/query (\w+)/)?.[1])).toEqual([
      'GetFriendWatchlistItems',
      'GetFriendWatchlistItems',
    ])
    for (const body of bodies) {
      expect(body.query).not.toContain('friend-1')
      expect(body.query).toContain('userV2(user: $user)')
      expect(body.variables).toEqual({ user: { id: hostileId } })
    }
  })

  describe('change detection', () => {
    const friend = {
      userId: 2,
      username: 'friend',
      isPrimary: false,
      watchlistId: 'friend-1',
    }
    const item = (id: string) => ({ id, title: id, type: 'movie' })
    let nodes: ReturnType<typeof item>[]
    let requests: number
    let poller: EtagPoller

    beforeEach(async () => {
      nodes = [item('a')]
      requests = 0
      poller = new EtagPoller(
        () => ({ plexTokens: ['token'] }) as Config,
        createMockLogger(),
      )
      server.use(
        http.post(COMMUNITY_API_URL, () => {
          requests++
          return HttpResponse.json({
            data: { userV2: { watchlist: { nodes } } },
          })
        }),
      )
      await poller.establishBaseline(friend)
    })

    it('reports a new item once, with one request per check', async () => {
      nodes = [item('b'), item('a')]

      const first = await poller.checkUser(friend)
      const second = await poller.checkUser(friend)

      expect(first).toMatchObject({ changed: true, newItems: [item('b')] })
      expect(second).toMatchObject({ changed: false, newItems: [] })
      expect(requests).toBe(3)
    })

    it('reports nothing when an item is only removed', async () => {
      nodes = []

      expect(await poller.checkUser(friend)).toMatchObject({
        changed: false,
        newItems: [],
      })
    })

    it.each([
      ['an HTTP error', () => new HttpResponse(null, { status: 503 })],
      [
        'a GraphQL error',
        () => HttpResponse.json({ errors: [{ message: 'nope' }] }),
      ],
      ['a network failure', () => HttpResponse.error()],
    ])(
      'keeps the baseline after %s so the item is found later',
      async (_name, respond) => {
        nodes = [item('b'), item('a')]
        server.use(http.post(COMMUNITY_API_URL, respond, { once: true }))

        const failed = await poller.checkUser(friend)
        const retried = await poller.checkUser(friend)

        expect(failed.changed).toBe(false)
        expect(failed.error).toBeTruthy()
        expect(retried.newItems).toEqual([item('b')])
      },
    )
  })
})
