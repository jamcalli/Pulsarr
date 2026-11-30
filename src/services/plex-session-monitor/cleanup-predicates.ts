import type { RollingMonitoredShow } from '@root/types/plex-session.types.js'

/** True for the viewer's current and next season, ignoring current_monitored_season, which only advances near a season end. */
export function userNeedsSeason(
  show: RollingMonitoredShow,
  season: number,
): boolean {
  const last = show.last_watched_season ?? 0
  return season >= last && season <= last + 1
}

export function collectSeasonsEligibleForCleanup(
  startSeason: number,
  maxSeasonExclusive: number,
  activeUsers: RollingMonitoredShow[],
): number[] {
  const seasons: number[] = []
  for (let season = startSeason; season < maxSeasonExclusive; season++) {
    if (!activeUsers.some((show) => userNeedsSeason(show, season))) {
      seasons.push(season)
    }
  }
  return seasons
}

/** Exclusive upper bound of the seasons cleanup may touch for this viewer. */
export function cleanupReach(viewer: RollingMonitoredShow): number {
  return Math.min(
    viewer.last_watched_season ?? 0,
    viewer.current_monitored_season,
  )
}

type ShowIdentity = Pick<
  RollingMonitoredShow,
  'sonarr_instance_id' | 'sonarr_series_id'
>

export function isSameShow(a: ShowIdentity, b: ShowIdentity): boolean {
  return (
    a.sonarr_instance_id === b.sonarr_instance_id &&
    a.sonarr_series_id === b.sonarr_series_id
  )
}

/** Picks one anchor row per show (instance + series), choosing the active viewer furthest ahead within their monitored mark. */
export function pickCleanupAnchors(
  activeViewers: RollingMonitoredShow[],
): RollingMonitoredShow[] {
  const anchors = new Map<string, RollingMonitoredShow>()
  for (const viewer of activeViewers) {
    const key = `${viewer.sonarr_instance_id}:${viewer.sonarr_series_id}`
    const current = anchors.get(key)
    if (!current || cleanupReach(viewer) > cleanupReach(current)) {
      anchors.set(key, viewer)
    }
  }
  return [...anchors.values()]
}
