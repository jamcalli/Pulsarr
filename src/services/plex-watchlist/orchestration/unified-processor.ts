import type { Config } from '@root/types/config.types.js'
import type {
  Friend,
  TokenWatchlistItem,
  Item as WatchlistItem,
} from '@root/types/plex.types.js'
import type { DatabaseService } from '@services/database.service.js'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import type { PlexLabelSyncService } from '../../plex-label-sync.service.js'
import { categorizeItems } from '../sync/item-categorizer.js'
import {
  type ItemProcessorDeps,
  linkExistingItemsOrCollect,
  processAndSaveNewItems,
} from './item-processor.js'

export interface ProcessItemsInput {
  user: Friend
  items: TokenWatchlistItem[]
}

export interface ProcessItemsResult {
  brandNewCount: number
  linkedCount: number
  processedItems: WatchlistItem[]
  linkedItems: WatchlistItem[]
  /** Items neither saved nor routable yet, because the lookup or the link failed */
  failedKeys: string[]
}

export interface UnifiedProcessorDeps {
  db: DatabaseService
  logger: FastifyBaseLogger
  config: Config
  fastify: FastifyInstance
  plexLabelSyncService?: PlexLabelSyncService
  handleLinkedItemsForLabelSync: (linkItems: WatchlistItem[]) => Promise<void>
}

function buildItemProcessorDeps(deps: UnifiedProcessorDeps): ItemProcessorDeps {
  return {
    db: deps.db,
    logger: deps.logger,
    config: deps.config,
    fastify: deps.fastify,
    plexLabelSyncService: deps.plexLabelSyncService,
    handleLinkedItemsForLabelSync: deps.handleLinkedItemsForLabelSync,
  }
}

/** Never routes, so the caller must route both new and linked items because router rules differ per user. */
export async function processItemsForUser(
  input: ProcessItemsInput,
  deps: UnifiedProcessorDeps,
): Promise<ProcessItemsResult> {
  const { user, items } = input
  const { db, logger } = deps

  if (items.length === 0) {
    return {
      brandNewCount: 0,
      linkedCount: 0,
      processedItems: [],
      linkedItems: [],
      failedKeys: [],
    }
  }

  logger.debug(
    { userId: user.userId, username: user.username, itemCount: items.length },
    'Processing items for user',
  )

  const allKeys = items.map((item) => item.key ?? item.id).filter(Boolean)

  if (allKeys.length === 0) {
    logger.warn(
      { userId: user.userId },
      'No valid keys found in items, skipping',
    )
    return {
      brandNewCount: 0,
      linkedCount: 0,
      processedItems: [],
      linkedItems: [],
      failedKeys: [],
    }
  }

  const existingItems = await db.getWatchlistItemsByKeys(allKeys)

  const userWatchlistMap = new Map<Friend, Set<TokenWatchlistItem>>()
  userWatchlistMap.set(user, new Set(items))

  const { brandNewItems, existingItemsToLink } = categorizeItems(
    userWatchlistMap,
    existingItems,
    { logger },
    false,
  )

  const processedItems: WatchlistItem[] = []
  const failedKeys: string[] = []
  const brandNewCount = brandNewItems.get(user)?.size ?? 0

  if (brandNewCount > 0) {
    logger.debug(
      { userId: user.userId, count: brandNewCount },
      'Processing brand new items',
    )

    const processedMap = await processAndSaveNewItems(
      brandNewItems,
      false,
      buildItemProcessorDeps(deps),
      undefined,
      failedKeys,
    )

    for (const itemSet of processedMap.values()) {
      processedItems.push(...itemSet)
    }
  }

  let linkedItems: WatchlistItem[] = []
  const itemsToLinkCount = existingItemsToLink.get(user)?.size ?? 0

  if (itemsToLinkCount > 0) {
    logger.debug(
      { userId: user.userId, count: itemsToLinkCount },
      'Linking existing items to user',
    )

    const linked = await linkExistingItemsOrCollect(existingItemsToLink, {
      db,
      logger,
      handleLinkedItemsForLabelSync: deps.handleLinkedItemsForLabelSync,
    })

    linkedItems = linked.linkedItems
    failedKeys.push(...linked.failedKeys)
  }

  logger.debug(
    {
      userId: user.userId,
      username: user.username,
      brandNew: brandNewCount,
      linked: linkedItems.length,
      failed: failedKeys.length,
    },
    'Items processed for user',
  )

  return {
    brandNewCount,
    linkedCount: linkedItems.length,
    processedItems,
    linkedItems,
    failedKeys,
  }
}
