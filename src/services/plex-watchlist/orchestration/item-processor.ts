import { PLEX_LABEL_CONCURRENCY } from '@root/schemas/plex/label-sync-config.schema.js'
import type { Config } from '@root/types/config.types.js'
import type {
  Friend,
  ItemRatings,
  TokenWatchlistItem,
  Item as WatchlistItem,
} from '@root/types/plex.types.js'
import type { DatabaseService } from '@services/database.service.js'
import { toError } from '@utils/error-message.js'
import { parseGenres, parseGuids } from '@utils/guid-handler.js'
import { emitWatchlistChange } from '@utils/watchlist-events.js'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import pLimit from 'p-limit'
import type { PlexLabelSyncService } from '../../plex-label-sync.service.js'
import { resolveTmdbPosters } from '../enrichment/poster-resolver.js'
import { processWatchlistItems } from '../enrichment/watchlist-processor.js'
import type { WatchlistSyncProgress } from '../progress/sync-progress.js'

export interface ItemProcessorDeps {
  db: DatabaseService
  logger: FastifyBaseLogger
  config: Config
  fastify: FastifyInstance
  plexLabelSyncService?: PlexLabelSyncService
  handleLinkedItemsForLabelSync: (linkItems: WatchlistItem[]) => Promise<void>
}

export interface PreparedItem {
  user_id: number
  title: string
  key: string
  thumb: string | undefined
  type: string
  guids: string[]
  genres: string[]
  ratings?: ItemRatings
  status: 'pending'
  created_at: string
  updated_at: string
}

/** Drops items for users with sync disabled, and a user missing from the DB counts as sync enabled. */
export async function prepareItemsForInsertion(
  processedItems: Map<Friend & { userId: number }, Set<WatchlistItem>>,
  deps: Pick<ItemProcessorDeps, 'db' | 'logger'>,
): Promise<PreparedItem[]> {
  const { db, logger } = deps

  const userIds = Array.from(processedItems.keys()).map((user) => user.userId)

  const users = await Promise.all(
    userIds.map((id) => {
      const numericId =
        typeof id === 'object' && id !== null
          ? 'id' in id
            ? (id as { id: number }).id
            : Number(id)
          : Number(id)
      return db.getUser(numericId)
    }),
  )

  const userSyncPermissions = new Map<number, boolean>()
  users.forEach((user, index) => {
    if (user) {
      userSyncPermissions.set(userIds[index], user.can_sync)
    }
  })

  return Array.from(processedItems.entries()).flatMap(([user, items]) => {
    const numericUserId =
      typeof user.userId === 'object' && user.userId !== null
        ? 'id' in user.userId
          ? (user.userId as { id: number }).id
          : Number(user.userId)
        : Number(user.userId)

    const canSync = userSyncPermissions.get(numericUserId) !== false

    if (!canSync) {
      logger.debug(
        `Skipping ${items.size} items for user ${user.username} (ID: ${numericUserId}) who has sync disabled`,
      )
      return []
    }

    const now = new Date().toISOString()
    return Array.from(items).map((item) => ({
      user_id: numericUserId,
      title: item.title,
      key: item.key,
      thumb: item.thumb,
      type: item.type,
      guids: parseGuids(item.guids),
      genres: parseGenres(item.genres),
      ratings: item.ratings,
      status: 'pending' as const,
      created_at: now,
      updated_at: now,
    }))
  })
}

/** Never throws, since the rows are already saved and a throw would keep them from being routed. */
async function syncGenres(
  items: Parameters<DatabaseService['syncGenresFromItems']>[0],
  { db, logger }: Pick<ItemProcessorDeps, 'db' | 'logger'>,
): Promise<void> {
  try {
    await db.syncGenresFromItems(items)
  } catch (error) {
    logger.warn({ error }, 'Failed to sync genres for saved watchlist items')
  }
}

/** Also inserts the items and triggers Plex label sync. Returns rows the insert ignored too, and adds failed lookups to failedKeys. */
export async function processAndSaveNewItems(
  brandNewItems: Map<Friend, Set<TokenWatchlistItem>>,
  isMetadataRefresh: boolean,
  deps: ItemProcessorDeps,
  progress?: WatchlistSyncProgress,
  failedKeys?: string[],
): Promise<Map<Friend, Set<WatchlistItem>>> {
  const { db, logger, config, fastify, plexLabelSyncService } = deps

  if (brandNewItems.size === 0) {
    return new Map<Friend, Set<WatchlistItem>>()
  }

  logger.debug(`Processing ${brandNewItems.size} new items`)

  const processedItems = await processWatchlistItems(
    config,
    logger,
    brandNewItems,
    progress,
    failedKeys,
  )

  if (processedItems instanceof Map) {
    await resolveTmdbPosters(processedItems, { tmdb: fastify.tmdb, logger })

    const itemsToInsert = await prepareItemsForInsertion(processedItems, {
      db,
      logger,
    })

    if (itemsToInsert.length > 0) {
      progress?.saving(itemsToInsert.length)

      const insertedResults = await db.createWatchlistItems(
        itemsToInsert,
        isMetadataRefresh ? { onConflict: 'merge' } : { onConflict: 'ignore' },
      )
      await syncGenres(itemsToInsert, deps)

      emitWatchlistChange(
        fastify.progress,
        'added',
        insertedResults.map(({ user_id }) => user_id),
      )

      if (
        !isMetadataRefresh &&
        plexLabelSyncService &&
        config.plexLabelSync?.enabled &&
        insertedResults &&
        insertedResults.length > 0
      ) {
        try {
          logger.debug(
            `Syncing immediate Plex labeling with tag fetching for ${insertedResults.length} newly added items`,
          )

          const itemMap = new Map(itemsToInsert.map((item) => [item.key, item]))

          const limit = pLimit(PLEX_LABEL_CONCURRENCY)

          const syncResults = await Promise.allSettled(
            insertedResults.map(({ id, key }) =>
              limit(async () => {
                const originalItem = itemMap.get(key)
                if (!originalItem || !plexLabelSyncService) {
                  return false
                }

                return await plexLabelSyncService.syncLabelForNewWatchlistItem(
                  id,
                  originalItem.title,
                  true,
                )
              }),
            ),
          )

          const failed = syncResults
            .filter((result) => result.status === 'rejected')
            .map((result) => (result as PromiseRejectedResult).reason)

          if (failed.length > 0) {
            logger.warn(
              {
                failures: failed,
              },
              `${failed.length} of ${insertedResults.length} Plex label sync operations failed`,
            )
          }
        } catch (error) {
          logger.warn(
            { error },
            'Failed to sync immediate Plex labeling for newly inserted items',
          )
        }
      }

      logger.debug(`Processed ${itemsToInsert.length} new items`)
    }

    return processedItems
  }

  throw new Error(
    'Expected Map<Friend, Set<WatchlistItem>> from processWatchlistItems',
  )
}

export async function linkExistingItems(
  existingItemsToLink: Map<Friend, Set<WatchlistItem>>,
  deps: Pick<
    ItemProcessorDeps,
    'db' | 'logger' | 'handleLinkedItemsForLabelSync'
  >,
): Promise<void> {
  const { db, logger, handleLinkedItemsForLabelSync } = deps

  if (existingItemsToLink.size === 0) {
    logger.debug('No existing items to link')
    return
  }

  const linkItems: WatchlistItem[] = []
  const userCounts: Record<string, number> = {}

  for (const [user, items] of existingItemsToLink.entries()) {
    const itemArray = Array.from(items)
    linkItems.push(...itemArray)
    userCounts[user.username] = itemArray.length
  }

  if (linkItems.length === 0) {
    logger.debug('No items to link after filtering')
    return
  }

  logger.debug(
    `Linking ${linkItems.length} existing items to ${existingItemsToLink.size} users`,
  )

  logger.debug(
    {
      userCounts,
      sample: linkItems.slice(0, 3).map((item) => ({
        title: item.title,
        key: item.key,
        userId: item.user_id,
      })),
    },
    'Linking details:',
  )

  try {
    await db.createWatchlistItems(linkItems, {
      onConflict: 'merge',
    })
  } catch (error) {
    const err = toError(error)
    logger.error({ error: err }, 'Error linking existing items')
    throw error
  }

  await syncGenres(linkItems, deps)

  logger.debug(
    `Successfully linked ${linkItems.length} existing items to new users`,
  )

  try {
    await handleLinkedItemsForLabelSync(linkItems)
  } catch (error) {
    logger.warn({ error }, 'Failed to sync Plex labels for linked items')
  }
}

/** Never throws. When linking fails, every item comes back as a failed key and none as linked. */
export async function linkExistingItemsOrCollect(
  existingItemsToLink: Map<Friend, Set<WatchlistItem>>,
  deps: Parameters<typeof linkExistingItems>[1],
): Promise<{ linkedItems: WatchlistItem[]; failedKeys: string[] }> {
  const items = Array.from(existingItemsToLink.values()).flatMap((set) => [
    ...set,
  ])
  try {
    await linkExistingItems(existingItemsToLink, deps)
    return { linkedItems: items, failedKeys: [] }
  } catch (error) {
    deps.logger.warn(
      { error, itemCount: items.length },
      'Linking failed, reporting the items for retry',
    )
    return { linkedItems: [], failedKeys: items.map((item) => item.key) }
  }
}
