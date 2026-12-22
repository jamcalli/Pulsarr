import type {
  FriendChangesResult,
  UserMapEntry,
} from '@root/types/plex.types.js'
import type { FastifyBaseLogger } from 'fastify'
import type { WorkflowDeps } from '../types.js'

/** Null means the author is not a friend, and it throws when Plex could not confirm that. */
export async function lookupUserByUuid(
  uuid: string,
  cache: Map<string, UserMapEntry>,
  deps: Pick<WorkflowDeps, 'logger' | 'plexService'>,
): Promise<{ userId: number | null; cache: Map<string, UserMapEntry> }> {
  const cachedEntry = cache.get(uuid)
  if (cachedEntry !== undefined) {
    return { userId: cachedEntry.userId, cache }
  }

  deps.logger.debug({ uuid }, 'Unknown UUID in friends RSS, refreshing cache')
  const { cache: updatedCache, complete } = await refreshPlexUuidCache(
    cache,
    deps,
  )

  const entryAfterRefresh = updatedCache.get(uuid)
  if (!entryAfterRefresh) {
    if (!complete) {
      throw new Error(
        `Could not look up RSS author ${uuid}, the Plex friend check was incomplete`,
      )
    }
    deps.logger.debug(
      { uuid },
      'RSS author not found in friends list - skipping',
    )
  }

  return { userId: entryAfterRefresh?.userId ?? null, cache: updatedCache }
}

/** Never throws, a failed check returns the current cache as incomplete. */
export async function refreshPlexUuidCache(
  currentCache: Map<string, UserMapEntry>,
  deps: Pick<WorkflowDeps, 'logger' | 'plexService'>,
): Promise<{ cache: Map<string, UserMapEntry>; complete: boolean }> {
  try {
    const friendChanges = await deps.plexService.checkFriendChanges()
    const cache = updatePlexUuidCache(currentCache, friendChanges, deps.logger)
    return { cache, complete: friendChanges.complete }
  } catch (error) {
    deps.logger.error({ error }, 'Failed to refresh Plex UUID cache')
    return { cache: currentCache, complete: false }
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
