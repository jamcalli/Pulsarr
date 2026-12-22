import type { Config } from '@root/types/config.types.js'
import type { CachedRssItem, Item } from '@root/types/plex.types.js'
import {
  lookupByGuid,
  selectPrimaryGuid,
} from '@services/plex-watchlist/enrichment/rss-item-enricher.js'
import type { FastifyBaseLogger } from 'fastify'

export interface RssEnricherDeps {
  logger: FastifyBaseLogger
  config: Config
}

export interface RssEnrichment {
  enriched: Array<{ item: Item; source: CachedRssItem }>
  /** Lookups worth retrying, never items Plex does not know */
  failed: CachedRssItem[]
}

/** The feed items to retry, given the keys of enriched items that failed later on. */
export function rssItemsToRetry(
  { enriched, failed }: RssEnrichment,
  failedKeys: string[],
): CachedRssItem[] {
  const keys = new Set(failedKeys)
  return [
    ...failed,
    ...enriched
      .filter(({ item }) => keys.has(item.key))
      .map(({ source }) => source),
  ]
}

/** Items with no usable guid or no Plex match are in neither list. */
export async function enrichRssItems(
  items: CachedRssItem[],
  userId: number,
  deps: RssEnricherDeps,
): Promise<RssEnrichment> {
  const token = deps.config.plexTokens?.[0]
  if (!token) {
    deps.logger.warn('No Plex token for RSS item enrichment')
    return { enriched: [], failed: items }
  }

  const enriched: RssEnrichment['enriched'] = []
  const failed: CachedRssItem[] = []

  for (const item of items) {
    try {
      const primaryGuid = selectPrimaryGuid(item.guids, item.type)
      if (!primaryGuid) {
        deps.logger.debug(
          { title: item.title, guids: item.guids },
          'No usable GUID for RSS item',
        )
        continue
      }

      // The Plex API wants tmdb://123, not the normalized tmdb:123
      const plexGuid = primaryGuid.replace(/^(tmdb|imdb|tvdb):/, '$1://')

      const lookup = await lookupByGuid(
        { token },
        deps.logger,
        plexGuid,
        item.type,
      )

      if (lookup.status === 'failed') {
        failed.push(item)
        continue
      }

      if (lookup.status === 'none') {
        deps.logger.debug(
          { title: item.title, guid: primaryGuid },
          'Could not enrich RSS item via GUID lookup',
        )
        continue
      }

      const { metadata } = lookup
      enriched.push({
        source: item,
        item: {
          title: metadata.title || item.title,
          key: metadata.ratingKey,
          type: item.type.toUpperCase(),
          thumb: metadata.thumb || item.thumb || '',
          guids: metadata.guids.length > 0 ? metadata.guids : item.guids,
          genres: metadata.genres.length > 0 ? metadata.genres : item.genres,
          ratings: metadata.ratings,
          user_id: userId,
          status: 'pending',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      })
    } catch (error) {
      deps.logger.warn({ error, title: item.title }, 'Error enriching RSS item')
      failed.push(item)
    }
  }

  deps.logger.debug(
    {
      enriched: enriched.length,
      failed: failed.length,
      total: items.length,
    },
    'RSS items enriched',
  )

  return { enriched, failed }
}
