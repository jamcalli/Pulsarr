import type {
  EtagUserInfo,
  FriendChangesResult,
  UserMapEntry,
} from '@root/types/plex.types.js'
import type { FastifyBaseLogger } from 'fastify'
import type { WorkflowDeps } from '../types.js'

export interface UuidCacheRefresh {
  cache: Map<string, UserMapEntry>
  /** Friends whose DB user this refresh created, which no later refresh reports again */
  added: EtagUserInfo[]
  /** False when Plex failed, so an author missing from the cache may still be a friend */
  complete: boolean
}

/** Null means the author is not a friend, but only when the lookup is complete. */
export async function lookupUserByUuid(
  uuid: string,
  cache: Map<string, UserMapEntry>,
  deps: Pick<WorkflowDeps, 'logger' | 'plexService'>,
): Promise<UuidCacheRefresh & { userId: number | null }> {
  const cachedEntry = cache.get(uuid)
  if (cachedEntry !== undefined) {
    return { userId: cachedEntry.userId, cache, added: [], complete: true }
  }

  deps.logger.debug({ uuid }, 'Unknown UUID in friends RSS, refreshing cache')
  const refresh = await refreshPlexUuidCache(cache, deps)

  const entryAfterRefresh = refresh.cache.get(uuid)
  if (!entryAfterRefresh && refresh.complete) {
    deps.logger.debug(
      { uuid },
      'RSS author not found in friends list - skipping',
    )
  }

  return { ...refresh, userId: entryAfterRefresh?.userId ?? null }
}

/** Never throws, a failed check returns the current cache as incomplete. */
export async function refreshPlexUuidCache(
  currentCache: Map<string, UserMapEntry>,
  deps: Pick<WorkflowDeps, 'logger' | 'plexService'>,
): Promise<UuidCacheRefresh> {
  try {
    const friendChanges = await deps.plexService.checkFriendChanges()
    const cache = updatePlexUuidCache(currentCache, friendChanges, deps.logger)
    const { added, complete } = friendChanges
    return { cache, added, complete }
  } catch (error) {
    deps.logger.error({ error }, 'Failed to refresh Plex UUID cache')
    return { cache: currentCache, added: [], complete: false }
  }
}

/** An incomplete check only adds and updates entries, so known friends survive a Plex failure. */
export function updatePlexUuidCache(
  currentCache: Map<string, UserMapEntry>,
  { userMap, complete }: Pick<FriendChangesResult, 'userMap' | 'complete'>,
  logger: FastifyBaseLogger,
): Map<string, UserMapEntry> {
  const newCache = new Map(complete ? userMap : [...currentCache, ...userMap])
  logger.debug(
    { cacheSize: newCache.size, complete },
    'Updated Plex UUID cache',
  )
  return newCache
}
