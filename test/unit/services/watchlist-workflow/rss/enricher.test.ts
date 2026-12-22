import type { Config } from '@root/types/config.types.js'
import type { CachedRssItem } from '@root/types/plex.types.js'
import {
  enrichRssItems,
  rssItemsToRetry,
} from '@services/watchlist-workflow/rss/enricher.js'
import { HttpResponse, http } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'
import { createMockLogger } from '../../../../mocks/logger.js'
import { server } from '../../../../setup/msw-setup.js'

function rssItem(name: string, guids = [`tmdb:${name}`]): CachedRssItem {
  return {
    stableKey: name,
    title: name,
    type: 'movie',
    guids,
    genres: [],
    author: 'uuid',
  }
}

function enrich(items: CachedRssItem[], plexTokens = ['token']) {
  return enrichRssItems(items, 1, {
    logger: createMockLogger(),
    config: { plexTokens } as Config,
  })
}

describe('enrichRssItems', () => {
  beforeEach(() => {
    server.use(
      http.get(
        'https://discover.provider.plex.tv/library/metadata/matches',
        ({ request }) => {
          const guid = new URL(request.url).searchParams.get('guid')
          if (guid === 'tmdb://500') return HttpResponse.error()
          if (guid === 'tmdb://404') {
            return new HttpResponse(null, { status: 404 })
          }
          return HttpResponse.json({
            MediaContainer: { Metadata: [{ ratingKey: `rk-${guid}` }] },
          })
        },
      ),
    )
  })

  it('separates failed lookups from items Plex does not know', async () => {
    const good = rssItem('1')
    const failing = rssItem('500')

    const result = await enrich([
      failing,
      rssItem('404'),
      rssItem('no-guid', []),
      good,
    ])

    expect(result.failed).toEqual([failing])
    expect(result.enriched).toEqual([
      { source: good, item: expect.objectContaining({ key: 'rk-tmdb://1' }) },
    ])
  })

  it('fails every item when no token is configured', async () => {
    const items = [rssItem('1'), rssItem('2')]

    expect(await enrich(items, [])).toEqual({ enriched: [], failed: items })
  })

  it('maps failed keys back to their feed items', async () => {
    const items = [rssItem('1'), rssItem('2'), rssItem('500')]
    const result = await enrich(items)

    expect(rssItemsToRetry(result, ['rk-tmdb://2'])).toEqual([
      items[2],
      items[1],
    ])
  })
})
