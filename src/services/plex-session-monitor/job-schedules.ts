import { PLEX_SESSION_MONITORING_DEFAULTS } from '@root/schemas/session-monitoring/session-monitoring-config.schema.js'
import type { Config } from '@root/types/config.types.js'
import type { IntervalConfig } from '@root/types/scheduler.types.js'

export const SESSION_MONITOR_JOBS = [
  'plex-session-monitor',
  'plex-rolling-auto-reset',
  'plex-rolling-pilot-sync',
  'plex-rolling-progressive-cleanup',
] as const

export type SessionMonitorJob = (typeof SESSION_MONITOR_JOBS)[number]

export interface SessionMonitorJobSchedule {
  config: IntervalConfig
  enabled: boolean
}

function isFeatureEnabled(
  settings: Config['plexSessionMonitoring'],
  key: 'enableAutoReset' | 'enableProgressiveCleanup',
): boolean {
  const monitoring =
    settings?.enabled ?? PLEX_SESSION_MONITORING_DEFAULTS.enabled
  const feature = settings?.[key] ?? PLEX_SESSION_MONITORING_DEFAULTS[key]
  return monitoring && feature
}

/** A setting that was never saved counts as its default, which is on for auto reset. */
export function isAutoResetEnabled(
  settings: Config['plexSessionMonitoring'],
): boolean {
  return isFeatureEnabled(settings, 'enableAutoReset')
}

/** A setting that was never saved counts as its default, which is off for progressive cleanup. */
export function isProgressiveCleanupEnabled(
  settings: Config['plexSessionMonitoring'],
): boolean {
  return isFeatureEnabled(settings, 'enableProgressiveCleanup')
}

/** Each job runs only while its feature is on, so the schedule rows follow the settings. */
export function sessionMonitorJobSchedules(
  settings: Config['plexSessionMonitoring'],
): Record<SessionMonitorJob, SessionMonitorJobSchedule> {
  const minutes =
    settings?.pollingIntervalMinutes ||
    PLEX_SESSION_MONITORING_DEFAULTS.pollingIntervalMinutes
  const hours =
    settings?.autoResetIntervalHours ||
    PLEX_SESSION_MONITORING_DEFAULTS.autoResetIntervalHours
  const monitoring =
    settings?.enabled ?? PLEX_SESSION_MONITORING_DEFAULTS.enabled
  return {
    'plex-session-monitor': { config: { minutes }, enabled: monitoring },
    'plex-rolling-auto-reset': {
      config: { hours },
      enabled: isAutoResetEnabled(settings),
    },
    'plex-rolling-pilot-sync': { config: { hours }, enabled: monitoring },
    'plex-rolling-progressive-cleanup': {
      config: { hours },
      enabled: isProgressiveCleanupEnabled(settings),
    },
  }
}
