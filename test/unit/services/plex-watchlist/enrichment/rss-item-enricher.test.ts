import { PlexRateLimiter } from '@services/plex-watchlist/api/rate-limiter.js'
import { lookupByGuid } from '@services/plex-watchlist/enrichment/rss-item-enricher.js'
import { HttpResponse, type HttpResponseResolver, http } from 'msw'
import { afterEach, describe, expect, it } from 'vitest'
import { createMockLogger } from '../../../../mocks/logger.js'
import { server } from '../../../../setup/msw-setup.js'

const MATCHES_URL = 'https://discover.provider.plex.tv/library/metadata/matches'

function lookup(respond: HttpResponseResolver) {
  server.use(http.get(MATCHES_URL, respond))
  return lookupByGuid(
    { token: 'token' },
    createMockLogger(),
    'tmdb://1',
    'movie',
    0,
    0,
  )
}

describe('lookupByGuid', () => {
  afterEach(() => {
    PlexRateLimiter.getInstance().reset()
  })

  it('returns the metadata of a match', async () => {
    const result = await lookup(() =>
      HttpResponse.json({
        MediaContainer: {
          Metadata: [
            {
              ratingKey: 'rk-1',
              title: 'Movie',
              Guid: [{ id: 'tmdb://1' }],
              Genre: [{ tag: 'Action' }],
            },
          ],
        },
      }),
    )

    expect(result).toMatchObject({
      status: 'found',
      metadata: { ratingKey: 'rk-1', title: 'Movie', genres: ['Action'] },
    })
  })

  it.each([
    ['a 404', () => new HttpResponse(null, { status: 404 })],
    [
      'an empty match list',
      () => HttpResponse.json({ MediaContainer: { Metadata: [] } }),
    ],
    [
      'a container without metadata',
      () => HttpResponse.json({ MediaContainer: { size: 0 } }),
    ],
  ])('returns none for %s', async (_name, respond) => {
    expect(await lookup(respond)).toEqual({ status: 'none' })
  })

  it.each([
    ['a server error', () => new HttpResponse(null, { status: 500 })],
    ['a network error', () => HttpResponse.error()],
    ['exhausted rate limits', () => new HttpResponse(null, { status: 429 })],
    ['a reply without a container', () => HttpResponse.json({})],
    ['a reply that is not JSON', () => new HttpResponse('<html>')],
  ])('returns failed for %s', async (_name, respond) => {
    expect(await lookup(respond)).toEqual({ status: 'failed' })
  })
})
