import {
  isAutoResetEnabled,
  isProgressiveCleanupEnabled,
  sessionMonitorJobSchedules,
} from '@services/plex-session-monitor/job-schedules.js'
import { describe, expect, it } from 'vitest'

const settings = (overrides: {
  enabled: boolean
  enableAutoReset?: boolean
  enableProgressiveCleanup?: boolean
  pollingIntervalMinutes?: number
  autoResetIntervalHours?: number
}) => ({
  pollingIntervalMinutes: 15,
  remainingEpisodes: 2,
  ...overrides,
})

const enabledJobs = (
  schedules: ReturnType<typeof sessionMonitorJobSchedules>,
) =>
  Object.entries(schedules)
    .filter(([, schedule]) => schedule.enabled)
    .map(([name]) => name)

describe('isAutoResetEnabled', () => {
  it('is on when monitoring is on and the auto reset setting was never saved', () => {
    expect(isAutoResetEnabled(settings({ enabled: true }))).toBe(true)
  })

  it('is off when auto reset is explicitly off', () => {
    expect(
      isAutoResetEnabled(settings({ enabled: true, enableAutoReset: false })),
    ).toBe(false)
  })

  it('is off while monitoring is off', () => {
    expect(
      isAutoResetEnabled(settings({ enabled: false, enableAutoReset: true })),
    ).toBe(false)
  })
})

describe('isProgressiveCleanupEnabled', () => {
  it('is off when monitoring is on and the progressive cleanup setting was never saved', () => {
    expect(isProgressiveCleanupEnabled(settings({ enabled: true }))).toBe(false)
  })

  it('is on when monitoring and progressive cleanup are on', () => {
    expect(
      isProgressiveCleanupEnabled(
        settings({ enabled: true, enableProgressiveCleanup: true }),
      ),
    ).toBe(true)
  })

  it('is off when progressive cleanup is explicitly off', () => {
    expect(
      isProgressiveCleanupEnabled(
        settings({ enabled: true, enableProgressiveCleanup: false }),
      ),
    ).toBe(false)
  })

  it('is off while monitoring is off', () => {
    expect(
      isProgressiveCleanupEnabled(
        settings({ enabled: false, enableProgressiveCleanup: true }),
      ),
    ).toBe(false)
  })
})

describe('sessionMonitorJobSchedules', () => {
  it('turns every job off while session monitoring is off', () => {
    expect(
      enabledJobs(
        sessionMonitorJobSchedules(
          settings({
            enabled: false,
            enableAutoReset: true,
            enableProgressiveCleanup: true,
          }),
        ),
      ),
    ).toEqual([])
  })

  it('turns every job off when nothing is configured', () => {
    expect(enabledJobs(sessionMonitorJobSchedules(undefined))).toEqual([])
  })

  it('turns every job on when monitoring, auto reset and progressive cleanup are on', () => {
    expect(
      enabledJobs(
        sessionMonitorJobSchedules(
          settings({
            enabled: true,
            enableAutoReset: true,
            enableProgressiveCleanup: true,
          }),
        ),
      ),
    ).toEqual([
      'plex-session-monitor',
      'plex-rolling-auto-reset',
      'plex-rolling-pilot-sync',
      'plex-rolling-progressive-cleanup',
    ])
  })

  it('treats auto reset as on when the setting is missing', () => {
    expect(
      sessionMonitorJobSchedules(settings({ enabled: true }))[
        'plex-rolling-auto-reset'
      ].enabled,
    ).toBe(true)
  })

  it('leaves the other jobs on when auto reset is off', () => {
    expect(
      enabledJobs(
        sessionMonitorJobSchedules(
          settings({
            enabled: true,
            enableAutoReset: false,
            enableProgressiveCleanup: true,
          }),
        ),
      ),
    ).toEqual([
      'plex-session-monitor',
      'plex-rolling-pilot-sync',
      'plex-rolling-progressive-cleanup',
    ])
  })

  it('keeps the cleanup job off while progressive cleanup is off', () => {
    expect(
      sessionMonitorJobSchedules(
        settings({ enabled: true, enableAutoReset: true }),
      )['plex-rolling-progressive-cleanup'].enabled,
    ).toBe(false)
  })

  it('keeps the cleanup job off while monitoring is off', () => {
    expect(
      sessionMonitorJobSchedules(
        settings({ enabled: false, enableProgressiveCleanup: true }),
      )['plex-rolling-progressive-cleanup'].enabled,
    ).toBe(false)
  })

  it('takes each interval from the settings', () => {
    const schedules = sessionMonitorJobSchedules(
      settings({
        enabled: true,
        pollingIntervalMinutes: 5,
        autoResetIntervalHours: 6,
      }),
    )

    expect(schedules['plex-session-monitor'].config).toEqual({ minutes: 5 })
    expect(schedules['plex-rolling-auto-reset'].config).toEqual({ hours: 6 })
    expect(schedules['plex-rolling-pilot-sync'].config).toEqual({ hours: 6 })
    expect(schedules['plex-rolling-progressive-cleanup'].config).toEqual({
      hours: 6,
    })
  })
})
