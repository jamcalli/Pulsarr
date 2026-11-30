/**
 * Integration tests for progressive cleanup multi-user safety
 *
 * Exercises monitorSessions end-to-end with real Fastify and real database.
 * Plex and Sonarr boundaries are stubbed so the test asserts on the actual
 * cleanup decisions the orchestration emits (which seasons get unmonitored,
 * which files get deleted) for each monitoring type.
 */

import type { PlexPlaySessionNotification } from '@root/types/plex-session.types.js'
import type { SonarrEpisode } from '@root/types/sonarr.types.js'
import {
  SESSION_RETRY_INTERVAL_MS,
  SessionTracker,
} from '@services/plex-server/sse/session-tracker.js'
import type { FastifyInstance } from 'fastify'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { build } from '../../../helpers/app.js'
import { getTestDatabase, resetDatabase } from '../../../helpers/database.js'
import { insertRollingShow } from '../../../helpers/rolling-shows.js'
import { seedAll } from '../../../helpers/seeds/index.js'
import {
  makeEpisodeSession,
  makeEpisodesSeason2Unmonitored,
  makeEpisodesWithFiles,
  makeFakeSonarr,
  makeShowMetadata,
  makeSonarrSeries,
  sessionMonitoringConfig,
} from '../../../helpers/session-monitor-fixtures.js'

describe('Progressive Cleanup → Multi-User Safety Integration', () => {
  let app: FastifyInstance

  beforeAll(async () => {
    app = await build()
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
  })

  beforeEach(async () => {
    await resetDatabase()
    await seedAll(getTestDatabase())
  })

  describe('Multi-user safety (firstSeasonRolling)', () => {
    it('should leave seasons protected by other active users (Stella bug scenario)', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        current_monitored_season: 1,
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 3,
        last_watched_episode: 7,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_storm',
        plex_username: 'stormshaker',
        last_watched_season: 1,
        last_watched_episode: 3,
        current_monitored_season: 1,
        last_session_date: yesterday,
      })

      const mockGetActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      const mockGetShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      app.plexServerService.getActiveSessions = mockGetActiveSessions
      app.plexServerService.getShowMetadata = mockGetShowMetadata

      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      const mockGetEpisodes = vi
        .fn()
        .mockResolvedValue(makeEpisodesWithFiles([2, 3], 1566))

      const fakeSonarr = makeFakeSonarr({
        getEpisodes: mockGetEpisodes,
        updateSeasonMonitoring: mockUpdateSeasonMonitoring,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      const unmonitoredSeasons = mockUpdateSeasonMonitoring.mock.calls
        .filter((call) => call[2] === false)
        .map((call) => call[1])

      expect([...unmonitoredSeasons].sort((a, b) => a - b)).toEqual([3])
    })

    it('should clean seasons when other user is past inactivity cutoff', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
      const longAgo = new Date(
        Date.now() - 30 * 24 * 60 * 60 * 1000,
      ).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 3,
        last_watched_episode: 7,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_storm',
        plex_username: 'stormshaker',
        last_watched_season: 1,
        last_watched_episode: 3,
        current_monitored_season: 1,
        last_session_date: longAgo,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([2, 3], 1566)),
        updateSeasonMonitoring: mockUpdateSeasonMonitoring,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      const unmonitoredSeasons = mockUpdateSeasonMonitoring.mock.calls
        .filter((call) => call[2] === false)
        .map((call) => call[1])

      expect([...unmonitoredSeasons].sort((a, b) => a - b)).toEqual([2, 3])
    })

    it('should record progress for triggering user even when cleanup yields no seasons', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      const nicoleId = await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 3,
        last_watched_episode: 5,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_storm',
        plex_username: 'stormshaker',
        last_watched_season: 2,
        last_watched_episode: 9,
        current_monitored_season: 2,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([2, 3], 1566)),
        updateSeasonMonitoring: mockUpdateSeasonMonitoring,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      const nicoleRow = await knex('rolling_monitored_shows')
        .where({ id: nicoleId })
        .first()
      expect(nicoleRow.last_watched_season).toBe(4)
      expect(nicoleRow.last_watched_episode).toBe(7)

      const unmonitorCalls = mockUpdateSeasonMonitoring.mock.calls.filter(
        (call) => call[2] === false,
      )
      expect(unmonitorCalls).toEqual([])
    })

    it('should clean middle seasons left unprotected by a gap between two active users', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 5,
        last_watched_episode: 3,
        current_monitored_season: 7,
        last_session_date: yesterday,
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_storm',
        plex_username: 'stormshaker',
        last_watched_season: 2,
        last_watched_episode: 4,
        current_monitored_season: 2,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 6, episode: 3 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getSeriesById: vi.fn().mockResolvedValue(makeSonarrSeries(1566, 7)),
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([2, 3, 4, 5], 1566)),
        updateSeasonMonitoring: mockUpdateSeasonMonitoring,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      const unmonitoredSeasons = mockUpdateSeasonMonitoring.mock.calls
        .filter((call) => call[2] === false)
        .map((call) => call[1])

      expect([...unmonitoredSeasons].sort((a, b) => a - b)).toEqual([4, 5])
    })

    it.each([
      { otherSeason: 1, otherActive: true, cleaned: [] },
      { otherSeason: 2, otherActive: true, cleaned: [] },
      { otherSeason: 2, otherActive: false, cleaned: [2] },
    ])(
      'should raise a late viewer mark past seasons another viewer grabbed and clean only unprotected ones (other on S$otherSeason, active $otherActive)',
      async ({ otherSeason, otherActive, cleaned }) => {
        const knex = getTestDatabase()

        await app.updateConfig({
          plexSessionMonitoring: sessionMonitoringConfig(),
        })

        const yesterday = new Date(
          Date.now() - 24 * 60 * 60 * 1000,
        ).toISOString()
        const longAgo = new Date(
          Date.now() - 30 * 24 * 60 * 60 * 1000,
        ).toISOString()

        await insertRollingShow(knex, {
          show_title: 'Stella',
          monitoring_type: 'firstSeasonRolling',
          sonarr_series_id: 1566,
          sonarr_instance_id: 1,
          tvdb_id: '90210',
          current_monitored_season: 2,
        })
        await insertRollingShow(knex, {
          show_title: 'Stella',
          monitoring_type: 'firstSeasonRolling',
          sonarr_series_id: 1566,
          sonarr_instance_id: 1,
          tvdb_id: '90210',
          plex_user_id: 'u_storm',
          plex_username: 'stormshaker',
          last_watched_season: otherSeason,
          last_watched_episode: 3,
          current_monitored_season: 2,
          last_session_date: otherActive ? yesterday : longAgo,
        })
        const nicoleId = await insertRollingShow(knex, {
          show_title: 'Stella',
          monitoring_type: 'firstSeasonRolling',
          sonarr_series_id: 1566,
          sonarr_instance_id: 1,
          tvdb_id: '90210',
          plex_user_id: 'u_nicole',
          plex_username: 'nicole3876',
          last_watched_season: 1,
          last_watched_episode: 1,
          current_monitored_season: 1,
          last_session_date: yesterday,
        })

        app.plexServerService.getShowMetadata = vi
          .fn()
          .mockResolvedValue(makeShowMetadata('90210'))

        const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
        const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
        const mockSearchSeason = vi.fn().mockResolvedValue(true)
        const fakeSonarr = makeFakeSonarr({
          getSeriesById: vi.fn().mockResolvedValue(makeSonarrSeries(1566, 3)),
          getEpisodes: vi
            .fn()
            .mockResolvedValue(makeEpisodesWithFiles([1, 2, 3], 1566)),
          updateSeasonMonitoring: mockUpdateSeasonMonitoring,
          deleteEpisodeFiles: mockDeleteEpisodeFiles,
          searchSeason: mockSearchSeason,
        })

        app.sonarrManager.getAllInstances = vi
          .fn()
          .mockResolvedValue([
            { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
          ])
        app.sonarrManager.getSonarrService = vi
          .fn()
          .mockReturnValue(
            fakeSonarr as unknown as ReturnType<
              typeof app.sonarrManager.getSonarrService
            >,
          )

        const watch = async (season: number, episode: number) => {
          app.plexServerService.getActiveSessions = vi
            .fn()
            .mockResolvedValue([makeEpisodeSession({ season, episode })])
          await app.plexSessionMonitor.monitorSessions()
        }
        const nicoleMark = async () =>
          (
            await knex('rolling_monitored_shows')
              .where({ id: nicoleId })
              .first()
          ).current_monitored_season

        await watch(1, 14)
        expect(await nicoleMark()).toBe(2)
        await watch(2, 1)
        await watch(2, 14)
        expect(await nicoleMark()).toBe(3)
        await watch(3, 1)

        const unmonitoredSeasons = mockUpdateSeasonMonitoring.mock.calls
          .filter((call) => call[2] === false)
          .map((call) => call[1])
        expect(unmonitoredSeasons).toEqual(cleaned)
        expect(mockDeleteEpisodeFiles).toHaveBeenCalledTimes(cleaned.length)
        expect(mockSearchSeason).not.toHaveBeenCalled()
      },
    )

    it('should not protect seasons when only the master record exists for other users', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        last_watched_season: 1,
        current_monitored_season: 1,
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 3,
        last_watched_episode: 7,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([2, 3], 1566)),
        updateSeasonMonitoring: mockUpdateSeasonMonitoring,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      const unmonitoredSeasons = mockUpdateSeasonMonitoring.mock.calls
        .filter((call) => call[2] === false)
        .map((call) => call[1])

      expect([...unmonitoredSeasons].sort((a, b) => a - b)).toEqual([2, 3])
    })
  })

  describe('pilotRolling Season 1 reset', () => {
    it('should not reset Season 1 to pilot when another user is still on Season 1', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'pilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'pilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 3,
        last_watched_episode: 7,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'pilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_storm',
        plex_username: 'stormshaker',
        last_watched_season: 1,
        last_watched_episode: 3,
        current_monitored_season: 1,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockUpdateEpisodesMonitoring = vi.fn().mockResolvedValue(true)
      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([1, 2, 3], 1566)),
        updateEpisodesMonitoring: mockUpdateEpisodesMonitoring,
        deleteEpisodeFiles: mockDeleteEpisodeFiles,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      const deletedFileIds = mockDeleteEpisodeFiles.mock.calls.flatMap(
        (call) => call[0] as number[],
      )
      const season1FileIds = deletedFileIds.filter(
        (id) => id >= 1000 && id < 2000,
      )
      expect(season1FileIds).toEqual([])

      const unmonitoredEpisodeIds = mockUpdateEpisodesMonitoring.mock.calls
        .flatMap((call) => call[0] as Array<{ id: number; monitored: boolean }>)
        .filter((ep) => ep.monitored === false && ep.id >= 100 && ep.id < 200)
        .map((ep) => ep.id)
      expect(unmonitoredEpisodeIds).toEqual([])
    })

    it('should reset Season 1 to pilot when no active user is on Season 1', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'pilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'pilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 3,
        last_watched_episode: 7,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockUpdateEpisodesMonitoring = vi.fn().mockResolvedValue(true)
      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([1, 2, 3], 1566)),
        updateEpisodesMonitoring: mockUpdateEpisodesMonitoring,
        deleteEpisodeFiles: mockDeleteEpisodeFiles,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      const deletedFileIds = mockDeleteEpisodeFiles.mock.calls.flatMap(
        (call) => call[0] as number[],
      )
      const season1FilesDeleted = deletedFileIds
        .filter((id) => id >= 1000 && id < 2000)
        .sort((a, b) => a - b)
      expect(season1FilesDeleted).toEqual([
        1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010,
      ])

      const unmonitoredS1 = mockUpdateEpisodesMonitoring.mock.calls
        .flatMap((call) => call[0] as Array<{ id: number; monitored: boolean }>)
        .filter((ep) => ep.monitored === false && ep.id >= 100 && ep.id < 200)
        .map((ep) => ep.id)
        .sort((a, b) => a - b)
      expect(unmonitoredS1).toEqual([
        102, 103, 104, 105, 106, 107, 108, 109, 110,
      ])
    })
  })

  describe('allSeasonPilotRolling', () => {
    it('should preserve pilot episodes while cleaning earlier seasons', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'allSeasonPilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'allSeasonPilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 3,
        last_watched_episode: 7,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      const mockUpdateEpisodesMonitoring = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([1, 2, 3], 1566)),
        updateEpisodesMonitoring: mockUpdateEpisodesMonitoring,
        deleteEpisodeFiles: mockDeleteEpisodeFiles,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      const deletedFileIds = [
        ...mockDeleteEpisodeFiles.mock.calls.flatMap(
          (call) => call[0] as number[],
        ),
      ].sort((a, b) => a - b)

      // E02-E10 of S1, S2, S3 - pilots (1001, 2001, 3001) preserved.
      expect(deletedFileIds).toEqual([
        1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010, 2002, 2003, 2004,
        2005, 2006, 2007, 2008, 2009, 2010, 3002, 3003, 3004, 3005, 3006, 3007,
        3008, 3009, 3010,
      ])

      const unmonitoredPilots = mockUpdateEpisodesMonitoring.mock.calls
        .flatMap((call) => call[0] as Array<{ id: number; monitored: boolean }>)
        .filter(
          (ep) =>
            ep.monitored === false &&
            (ep.id === 101 || ep.id === 201 || ep.id === 301),
        )
      expect(unmonitoredPilots).toEqual([])
    })

    it('should leave a season intact when another user still needs it', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'allSeasonPilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'allSeasonPilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 3,
        last_watched_episode: 7,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'allSeasonPilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_storm',
        plex_username: 'stormshaker',
        last_watched_season: 2,
        last_watched_episode: 4,
        current_monitored_season: 2,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([1, 2, 3], 1566)),
        deleteEpisodeFiles: mockDeleteEpisodeFiles,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      const deletedFileIds = [
        ...mockDeleteEpisodeFiles.mock.calls.flatMap(
          (call) => call[0] as number[],
        ),
      ].sort((a, b) => a - b)

      // stormshaker on S2 protects S2-S3; only S1 non-pilots are cleanable.
      expect(deletedFileIds).toEqual([
        1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010,
      ])
    })
  })

  describe('Cleanup trigger gating', () => {
    it('should not call Sonarr cleanup when the user has not advanced into a new season', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 4,
        last_watched_episode: 7,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      const mockGetEpisodes = vi
        .fn()
        .mockResolvedValue(makeEpisodesWithFiles([2, 3], 1566))

      const mockGetSeriesById = vi
        .fn()
        .mockResolvedValue(makeSonarrSeries(1566, 5))
      const fakeSonarr = makeFakeSonarr({
        getSeriesById: mockGetSeriesById,
        getEpisodes: mockGetEpisodes,
        updateSeasonMonitoring: mockUpdateSeasonMonitoring,
        deleteEpisodeFiles: mockDeleteEpisodeFiles,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      expect(mockUpdateSeasonMonitoring).not.toHaveBeenCalled()
      expect(mockDeleteEpisodeFiles).not.toHaveBeenCalled()
      expect(mockGetSeriesById).not.toHaveBeenCalled()
      expect(mockGetEpisodes).not.toHaveBeenCalled()
    })

    it('should still run the expansion check when the user advances to a new episode within the same season', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 4,
        last_watched_episode: 6,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockGetSeriesById = vi
        .fn()
        .mockResolvedValue(makeSonarrSeries(1566, 5))
      const fakeSonarr = makeFakeSonarr({
        getSeriesById: mockGetSeriesById,
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([2, 3], 1566)),
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()

      // Without this the end-of-season expansion would never trigger.
      expect(mockGetSeriesById).toHaveBeenCalled()
    })

    it('should fire cleanup exactly once when the same session is processed twice without progress', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 3,
        last_watched_episode: 7,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([2, 3], 1566)),
        updateSeasonMonitoring: mockUpdateSeasonMonitoring,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      await app.plexSessionMonitor.monitorSessions()
      const callsAfterFirst = mockUpdateSeasonMonitoring.mock.calls.length
      await app.plexSessionMonitor.monitorSessions()
      const callsAfterSecond = mockUpdateSeasonMonitoring.mock.calls.length

      // First run crosses 3 to 4 and cleans; second run sees prior at 4 and no-ops.
      expect(callsAfterFirst).toBeGreaterThan(0)
      expect(callsAfterSecond).toBe(callsAfterFirst)

      const unmonitoredSeasons = mockUpdateSeasonMonitoring.mock.calls
        .filter((call) => call[2] === false)
        .map((call) => call[1])
        .sort((a, b) => a - b)
      expect(unmonitoredSeasons).toEqual([2, 3])
    })

    it('should still attempt pilot expansion on repeated E01 events so transient failures retry', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'pilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'pilotRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 1,
        last_watched_episode: 1,
        current_monitored_season: 1,
        last_session_date: yesterday,
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 1, episode: 1 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      // Episodes for S1 with E02-E10 unmonitored so the expand path runs each call.
      const s1Episodes: SonarrEpisode[] = []
      for (let n = 1; n <= 10; n++) {
        s1Episodes.push({
          id: 100 + n,
          seriesId: 1566,
          episodeFileId: 1000 + n,
          seasonNumber: 1,
          episodeNumber: n,
          title: `S01E${n}`,
          hasFile: n === 1,
          monitored: n === 1,
          unverifiedSceneNumbering: false,
          grabbed: false,
        })
      }
      const mockGetEpisodes = vi.fn().mockResolvedValue(s1Episodes)
      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getEpisodes: mockGetEpisodes,
        updateSeasonMonitoring: mockUpdateSeasonMonitoring,
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      // Prior position already matches the session - positionUnchanged is true.
      // Pilot expansion must still fire so a previously-failed expansion retries.
      await app.plexSessionMonitor.monitorSessions()

      expect(mockGetEpisodes).toHaveBeenCalled()
      expect(mockUpdateSeasonMonitoring).toHaveBeenCalledWith(1566, 1, true)
    })
  })

  describe('Multi-instance fan-out (synced 1080p + 4K)', () => {
    it('expands and searches every enrolled instance, not just the first', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig({
          enableProgressiveCleanup: false,
        }),
      })

      // Second Sonarr instance (the 4K one) to satisfy the FK on the rolling row.
      await knex('sonarr_instances').insert({
        id: 2,
        name: '4K Sonarr',
        base_url: 'http://test-sonarr-4k:8989',
        api_key: 'test_sonarr_4k_api_key_1234567890abcdef',
        quality_profile: '1',
        root_folder: '/data/shows-4k',
        bypass_ignored: false,
        season_monitoring: 'firstSeasonRolling',
        monitor_new_items: 'all',
        search_on_add: true,
        tags: JSON.stringify([]),
        is_default: false,
        is_enabled: true,
        synced_instances: JSON.stringify([]),
        series_type: 'standard',
        create_season_folders: false,
      })

      // Same show synced to two Sonarr instances: one master row per instance,
      // sharing the TVDB ID but with a distinct series ID.
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 9999,
        sonarr_instance_id: 2,
        tvdb_id: '90210',
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 1, episode: 15 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const makeFakeSonarr = (seriesId: number) => ({
        getSeriesById: vi.fn().mockResolvedValue(makeSonarrSeries(seriesId, 2)),
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesSeason2Unmonitored(seriesId)),
        updateSeasonMonitoring: vi.fn().mockResolvedValue(true),
        updateEpisodesMonitoring: vi.fn().mockResolvedValue(true),
        deleteEpisodeFiles: vi.fn().mockResolvedValue(true),
        searchSeason: vi.fn().mockResolvedValue(true),
      })

      const sonarrByInstance = new Map([
        [1, makeFakeSonarr(1566)],
        [2, makeFakeSonarr(9999)],
      ])

      app.sonarrManager.getAllInstances = vi.fn().mockResolvedValue([
        { id: 1, name: '1080p', baseUrl: 'http://x', apiKey: 'k' },
        { id: 2, name: '4K', baseUrl: 'http://y', apiKey: 'k' },
      ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockImplementation(
          (id: number) =>
            sonarrByInstance.get(id) as unknown as ReturnType<
              typeof app.sonarrManager.getSonarrService
            >,
        )

      const result = await app.plexSessionMonitor.monitorSessions()

      expect(result.triggeredSearches).toBe(2)
      expect(sonarrByInstance.get(1)?.searchSeason).toHaveBeenCalledWith(
        1566,
        2,
      )
      expect(sonarrByInstance.get(2)?.searchSeason).toHaveBeenCalledWith(
        9999,
        2,
      )
    })

    it('keeps processing other instances when one instance fails', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig({
          enableProgressiveCleanup: false,
        }),
      })

      await knex('sonarr_instances').insert({
        id: 2,
        name: '4K Sonarr',
        base_url: 'http://test-sonarr-4k:8989',
        api_key: 'test_sonarr_4k_api_key_1234567890abcdef',
        quality_profile: '1',
        root_folder: '/data/shows-4k',
        bypass_ignored: false,
        season_monitoring: 'firstSeasonRolling',
        monitor_new_items: 'all',
        search_on_add: true,
        tags: JSON.stringify([]),
        is_default: false,
        is_enabled: true,
        synced_instances: JSON.stringify([]),
        series_type: 'standard',
        create_season_folders: false,
      })

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 9999,
        sonarr_instance_id: 2,
        tvdb_id: '90210',
      })

      app.plexServerService.getActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 1, episode: 15 })])
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const healthySonarr = {
        getSeriesById: vi.fn().mockResolvedValue(makeSonarrSeries(9999, 2)),
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesSeason2Unmonitored(9999)),
        updateSeasonMonitoring: vi.fn().mockResolvedValue(true),
        updateEpisodesMonitoring: vi.fn().mockResolvedValue(true),
        deleteEpisodeFiles: vi.fn().mockResolvedValue(true),
        searchSeason: vi.fn().mockResolvedValue(true),
      }
      const failingSonarr = {
        ...healthySonarr,
        getSeriesById: vi
          .fn()
          .mockRejectedValue(new Error('instance 1 unreachable')),
        searchSeason: vi.fn().mockResolvedValue(true),
      }

      const sonarrByInstance = new Map([
        [1, failingSonarr],
        [2, healthySonarr],
      ])

      app.sonarrManager.getAllInstances = vi.fn().mockResolvedValue([
        { id: 1, name: '1080p', baseUrl: 'http://x', apiKey: 'k' },
        { id: 2, name: '4K', baseUrl: 'http://y', apiKey: 'k' },
      ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockImplementation(
          (id: number) =>
            sonarrByInstance.get(id) as unknown as ReturnType<
              typeof app.sonarrManager.getSonarrService
            >,
        )

      const result = await app.plexSessionMonitor.monitorSessions()

      expect(result.triggeredSearches).toBe(1)
      expect(result.errors).toHaveLength(1)
      expect(failingSonarr.searchSeason).not.toHaveBeenCalled()
      expect(healthySonarr.searchSeason).toHaveBeenCalledWith(9999, 2)

      // The failed instance's progress must be rolled back so the next poll
      // retries the expansion check instead of hitting the no-progress gate.
      const failedRow = await knex('rolling_monitored_shows')
        .where({ sonarr_series_id: 1566, sonarr_instance_id: 1 })
        .whereNotNull('plex_user_id')
        .first()
      expect(failedRow.last_watched_season).toBe(0)
      expect(failedRow.last_watched_episode).toBe(0)

      const healthyRow = await knex('rolling_monitored_shows')
        .where({ sonarr_series_id: 9999, sonarr_instance_id: 2 })
        .whereNotNull('plex_user_id')
        .first()
      expect(healthyRow.last_watched_season).toBe(1)
      expect(healthyRow.last_watched_episode).toBe(15)
    })
  })

  describe('SSE first-sight gating', () => {
    async function seedStellaAtS4E6() {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
      })
      await insertRollingShow(knex, {
        show_title: 'Stella',
        monitoring_type: 'firstSeasonRolling',
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 4,
        last_watched_episode: 6,
        current_monitored_season: 5,
        last_session_date: yesterday,
      })
    }

    function stubSonarr() {
      app.plexServerService.getShowMetadata = vi
        .fn()
        .mockResolvedValue(makeShowMetadata('90210'))

      const mockGetSeriesById = vi
        .fn()
        .mockResolvedValue(makeSonarrSeries(1566, 5))
      const fakeSonarr = makeFakeSonarr({
        getSeriesById: mockGetSeriesById,
        getEpisodes: vi
          .fn()
          .mockResolvedValue(makeEpisodesWithFiles([2, 3], 1566)),
      })

      app.sonarrManager.getAllInstances = vi
        .fn()
        .mockResolvedValue([
          { id: 1, name: 'Test Sonarr', baseUrl: 'http://x', apiKey: 'k' },
        ])
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )

      return mockGetSeriesById
    }

    function makePlayingNotification(
      overrides: Partial<PlexPlaySessionNotification> = {},
    ): PlexPlaySessionNotification {
      return {
        sessionKey: 'sess-nicole',
        clientIdentifier: 'client-nicole',
        guid: 'plex://episode/abc',
        ratingKey: '106942',
        url: '',
        key: '/library/metadata/106942',
        viewOffset: 0,
        playQueueItemID: 1,
        state: 'playing',
        ...overrides,
      }
    }

    it('fetches sessions once across pause, resume, and stop of the same item', async () => {
      await seedStellaAtS4E6()
      stubSonarr()

      app.plexServerService.getSessionTracker = vi
        .fn()
        .mockReturnValue(new SessionTracker(app.log))
      const mockGetActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 6 })])
      app.plexServerService.getActiveSessions = mockGetActiveSessions

      const states = [
        'playing',
        'paused',
        'playing',
        'stopped',
        'playing',
      ] as const
      for (const state of states) {
        await app.plexSessionMonitor.handlePlayingEvent([
          makePlayingNotification({ state }),
        ])
      }

      expect(mockGetActiveSessions).toHaveBeenCalledTimes(1)
    })

    it('processes the next episode when autoplay keeps the sessionKey', async () => {
      await seedStellaAtS4E6()
      const mockGetSeriesById = stubSonarr()

      app.plexServerService.getSessionTracker = vi
        .fn()
        .mockReturnValue(new SessionTracker(app.log))
      const mockGetActiveSessions = vi
        .fn()
        .mockResolvedValueOnce([makeEpisodeSession({ season: 4, episode: 6 })])
        .mockResolvedValueOnce([
          {
            ...makeEpisodeSession({ season: 4, episode: 7 }),
            ratingKey: '106943',
          },
        ])
      app.plexServerService.getActiveSessions = mockGetActiveSessions

      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification({ ratingKey: '106942' }),
      ])
      expect(mockGetSeriesById).not.toHaveBeenCalled()

      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification({ ratingKey: '106943' }),
      ])

      expect(mockGetActiveSessions).toHaveBeenCalledTimes(2)
      expect(mockGetSeriesById).toHaveBeenCalled()
    })

    it('retries on the next event when the session fetch fails', async () => {
      await seedStellaAtS4E6()
      const mockGetSeriesById = stubSonarr()

      app.plexServerService.getSessionTracker = vi
        .fn()
        .mockReturnValue(new SessionTracker(app.log))
      const mockGetActiveSessions = vi
        .fn()
        .mockRejectedValueOnce(new Error('Plex unreachable'))
        .mockResolvedValueOnce([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getActiveSessions = mockGetActiveSessions

      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification(),
      ])
      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification(),
      ])

      expect(mockGetActiveSessions).toHaveBeenCalledTimes(2)
      expect(mockGetSeriesById).toHaveBeenCalled()
    })

    it('retries on the next event when Plex has not listed the session yet', async () => {
      await seedStellaAtS4E6()
      const mockGetSeriesById = stubSonarr()

      app.plexServerService.getSessionTracker = vi
        .fn()
        .mockReturnValue(new SessionTracker(app.log))
      const mockGetActiveSessions = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getActiveSessions = mockGetActiveSessions

      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification({ state: 'buffering' }),
      ])
      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification(),
      ])

      expect(mockGetActiveSessions).toHaveBeenCalledTimes(2)
      expect(mockGetSeriesById).toHaveBeenCalled()
    })

    it('retries on the next event when the REST list still shows the previous episode', async () => {
      await seedStellaAtS4E6()
      const mockGetSeriesById = stubSonarr()

      app.plexServerService.getSessionTracker = vi
        .fn()
        .mockReturnValue(new SessionTracker(app.log))
      const stale = makeEpisodeSession({ season: 4, episode: 6 })
      const current = {
        ...makeEpisodeSession({ season: 4, episode: 7 }),
        ratingKey: '106943',
      }
      const mockGetActiveSessions = vi
        .fn()
        .mockResolvedValueOnce([stale])
        .mockResolvedValueOnce([current])
      app.plexServerService.getActiveSessions = mockGetActiveSessions

      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification({ ratingKey: '106943' }),
      ])
      expect(mockGetSeriesById).not.toHaveBeenCalled()

      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification({ ratingKey: '106943' }),
      ])

      expect(mockGetActiveSessions).toHaveBeenCalledTimes(2)
      expect(mockGetSeriesById).toHaveBeenCalled()
    })

    it('retries on the next event when the rolling lookup fails', async () => {
      await seedStellaAtS4E6()
      const mockGetSeriesById = stubSonarr()

      app.plexServerService.getSessionTracker = vi
        .fn()
        .mockReturnValue(new SessionTracker(app.log))
      const mockGetActiveSessions = vi
        .fn()
        .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
      app.plexServerService.getActiveSessions = mockGetActiveSessions
      const realMatches = app.db.getRollingMonitoredShowMatches.bind(app.db)
      app.db.getRollingMonitoredShowMatches = vi
        .fn()
        .mockRejectedValueOnce(new Error('db unavailable'))
        .mockImplementation(realMatches)

      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification(),
      ])
      expect(mockGetSeriesById).not.toHaveBeenCalled()

      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification(),
      ])

      expect(mockGetActiveSessions).toHaveBeenCalledTimes(2)
      expect(mockGetSeriesById).toHaveBeenCalled()
    })

    describe('retry after a failed check', () => {
      afterEach(() => {
        vi.useRealTimers()
      })

      function playS4E7() {
        app.plexServerService.getSessionTracker = vi
          .fn()
          .mockReturnValue(new SessionTracker(app.log))
        app.plexServerService.getActiveSessions = vi
          .fn()
          .mockResolvedValue([makeEpisodeSession({ season: 4, episode: 7 })])
        return () =>
          app.plexSessionMonitor.handlePlayingEvent([makePlayingNotification()])
      }

      it('retries the same item on the next event after the interval and not before', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        await seedStellaAtS4E6()
        const mockGetSeriesById = stubSonarr()
        mockGetSeriesById.mockRejectedValueOnce(new Error('Sonarr down'))
        const play = playS4E7()

        await play()
        await play()
        vi.setSystemTime(Date.now() + SESSION_RETRY_INTERVAL_MS - 1000)
        await play()
        expect(mockGetSeriesById).toHaveBeenCalledTimes(1)

        vi.setSystemTime(Date.now() + 1000)
        await play()
        expect(mockGetSeriesById).toHaveBeenCalledTimes(2)

        vi.setSystemTime(Date.now() + SESSION_RETRY_INTERVAL_MS)
        await play()
        expect(mockGetSeriesById).toHaveBeenCalledTimes(2)
      })

      it('retries after Sonarr has no statistics for the season', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        await seedStellaAtS4E6()
        const mockGetSeriesById = stubSonarr()
        mockGetSeriesById.mockResolvedValueOnce({
          ...makeSonarrSeries(1566, 5),
          seasons: [],
        })
        const play = playS4E7()

        await play()
        vi.setSystemTime(Date.now() + SESSION_RETRY_INTERVAL_MS)
        await play()

        expect(mockGetSeriesById).toHaveBeenCalledTimes(2)
      })

      it('does not retry after a successful check', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        await seedStellaAtS4E6()
        const mockGetSeriesById = stubSonarr()
        const play = playS4E7()

        await play()
        vi.setSystemTime(Date.now() + SESSION_RETRY_INTERVAL_MS * 2)
        await play()

        expect(mockGetSeriesById).toHaveBeenCalledTimes(1)
      })
    })

    it('keeps a movie session seen after the first fetch', async () => {
      await seedStellaAtS4E6()
      stubSonarr()

      app.plexServerService.getSessionTracker = vi
        .fn()
        .mockReturnValue(new SessionTracker(app.log))
      const mockGetActiveSessions = vi.fn().mockResolvedValue([
        {
          ...makeEpisodeSession({ season: 4, episode: 7 }),
          type: 'movie',
        },
      ])
      app.plexServerService.getActiveSessions = mockGetActiveSessions

      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification(),
      ])
      await app.plexSessionMonitor.handlePlayingEvent([
        makePlayingNotification(),
      ])

      expect(mockGetActiveSessions).toHaveBeenCalledTimes(1)
    })
  })

  describe('Scheduled progressive cleanup', () => {
    const yesterday = () =>
      new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

    const seedShow = async (
      monitoringType:
        | 'pilotRolling'
        | 'firstSeasonRolling'
        | 'allSeasonPilotRolling',
      viewers: Array<{
        plex_user_id: string
        plex_username: string
        last_watched_season: number
        last_watched_episode: number
        current_monitored_season: number
        last_session_date?: string
      }>,
      show: {
        show_title?: string
        sonarr_series_id?: number
        sonarr_instance_id?: number
        tvdb_id?: string
      } = {},
    ) => {
      const knex = getTestDatabase()
      const base = {
        show_title: 'Stella',
        monitoring_type: monitoringType,
        sonarr_series_id: 1566,
        sonarr_instance_id: 1,
        tvdb_id: '90210',
        ...show,
      }
      await insertRollingShow(knex, base)
      const defaultDate = yesterday()
      for (const viewer of viewers) {
        await insertRollingShow(knex, {
          ...base,
          last_session_date: defaultDate,
          ...viewer,
        })
      }
    }

    const stubSonarr = (fakeSonarr: ReturnType<typeof makeFakeSonarr>) => {
      app.sonarrManager.getSonarrService = vi
        .fn()
        .mockReturnValue(
          fakeSonarr as unknown as ReturnType<
            typeof app.sonarrManager.getSonarrService
          >,
        )
    }

    const withUnmonitoredS1NonPilots = (seasons: number[], seriesId: number) =>
      makeEpisodesWithFiles(seasons, seriesId).map((ep) =>
        ep.seasonNumber === 1 && ep.episodeNumber > 1
          ? { ...ep, monitored: false }
          : ep,
      )

    it('deletes files imported after the cleanup (allSeasonPilotRolling)', async () => {
      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      await seedShow('allSeasonPilotRolling', [
        {
          plex_user_id: 'u_nicole',
          plex_username: 'nicole3876',
          last_watched_season: 2,
          last_watched_episode: 3,
          current_monitored_season: 2,
        },
      ])

      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      const mockUpdateEpisodesMonitoring = vi.fn().mockResolvedValue(true)
      stubSonarr(
        makeFakeSonarr({
          getEpisodes: vi
            .fn()
            .mockResolvedValue(withUnmonitoredS1NonPilots([1, 2], 1566)),
          deleteEpisodeFiles: mockDeleteEpisodeFiles,
          updateEpisodesMonitoring: mockUpdateEpisodesMonitoring,
        }),
      )

      await app.plexSessionMonitor.runScheduledProgressiveCleanup()

      const deletedFileIds = mockDeleteEpisodeFiles.mock.calls
        .flatMap((call) => call[0] as number[])
        .sort((a, b) => a - b)
      expect(deletedFileIds).toEqual([
        1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010,
      ])

      const unmonitoredPilots = mockUpdateEpisodesMonitoring.mock.calls
        .flatMap((call) => call[0] as Array<{ id: number; monitored: boolean }>)
        .filter((ep) => ep.id === 101 && ep.monitored === false)
      expect(unmonitoredPilots).toEqual([])
    })

    it('never removes a season an active viewer behind still needs', async () => {
      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      await seedShow('firstSeasonRolling', [
        {
          plex_user_id: 'u_storm',
          plex_username: 'stormshaker',
          last_watched_season: 1,
          last_watched_episode: 3,
          current_monitored_season: 1,
        },
        {
          plex_user_id: 'u_nicole',
          plex_username: 'nicole3876',
          last_watched_season: 4,
          last_watched_episode: 7,
          current_monitored_season: 5,
        },
      ])

      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      stubSonarr(
        makeFakeSonarr({
          getEpisodes: vi
            .fn()
            .mockResolvedValue(makeEpisodesWithFiles([2, 3, 4], 1566)),
          updateSeasonMonitoring: mockUpdateSeasonMonitoring,
          deleteEpisodeFiles: mockDeleteEpisodeFiles,
        }),
      )

      await app.plexSessionMonitor.runScheduledProgressiveCleanup()

      const unmonitoredSeasons = mockUpdateSeasonMonitoring.mock.calls
        .filter((call) => call[2] === false)
        .map((call) => call[1])
      expect(unmonitoredSeasons).toEqual([3])

      const deletedFileIds = mockDeleteEpisodeFiles.mock.calls
        .flatMap((call) => call[0] as number[])
        .sort((a, b) => a - b)
      expect(deletedFileIds).toEqual([
        3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009, 3010,
      ])
    })

    it('leaves shows without an active viewer alone', async () => {
      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const longAgo = new Date(
        Date.now() - 30 * 24 * 60 * 60 * 1000,
      ).toISOString()

      await seedShow('firstSeasonRolling', [
        {
          plex_user_id: 'u_nicole',
          plex_username: 'nicole3876',
          last_watched_season: 4,
          last_watched_episode: 7,
          current_monitored_season: 5,
          last_session_date: longAgo,
        },
      ])

      const mockGetEpisodes = vi.fn().mockResolvedValue([])
      stubSonarr(makeFakeSonarr({ getEpisodes: mockGetEpisodes }))

      await app.plexSessionMonitor.runScheduledProgressiveCleanup()

      expect(mockGetEpisodes).not.toHaveBeenCalled()
    })

    it('does not let a filtered-out viewer protect a season', async () => {
      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig({
          filterUsers: ['nicole3876'],
        }),
      })

      await seedShow('firstSeasonRolling', [
        {
          plex_user_id: 'u_nicole',
          plex_username: 'nicole3876',
          last_watched_season: 4,
          last_watched_episode: 7,
          current_monitored_season: 5,
        },
        {
          plex_user_id: 'u_storm',
          plex_username: 'stormshaker',
          last_watched_season: 2,
          last_watched_episode: 4,
          current_monitored_season: 2,
        },
      ])

      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      stubSonarr(
        makeFakeSonarr({
          getEpisodes: vi
            .fn()
            .mockResolvedValue(makeEpisodesWithFiles([2, 3], 1566)),
          updateSeasonMonitoring: mockUpdateSeasonMonitoring,
        }),
      )

      await app.plexSessionMonitor.runScheduledProgressiveCleanup()

      const unmonitoredSeasons = mockUpdateSeasonMonitoring.mock.calls
        .filter((call) => call[2] === false)
        .map((call) => call[1])
        .sort((a, b) => a - b)
      expect(unmonitoredSeasons).toEqual([2, 3])
    })

    it('keeps going when one show fails', async () => {
      const knex = getTestDatabase()

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      await knex('sonarr_instances').insert({
        id: 2,
        name: '4K Sonarr',
        base_url: 'http://test-sonarr-4k:8989',
        api_key: 'test_sonarr_4k_api_key_1234567890abcdef',
        quality_profile: '1',
        root_folder: '/data/shows-4k',
        bypass_ignored: false,
        season_monitoring: 'firstSeasonRolling',
        monitor_new_items: 'all',
        search_on_add: true,
        tags: JSON.stringify([]),
        is_default: false,
        is_enabled: true,
        synced_instances: JSON.stringify([]),
        series_type: 'standard',
        create_season_folders: false,
      })

      // Failing show inserted first (and alphabetically first) to prove the loop continues after a failure.
      await seedShow(
        'allSeasonPilotRolling',
        [
          {
            plex_user_id: 'u_nicole',
            plex_username: 'nicole3876',
            last_watched_season: 2,
            last_watched_episode: 3,
            current_monitored_season: 2,
          },
        ],
        {
          show_title: 'Alpha',
          sonarr_series_id: 1567,
          sonarr_instance_id: 2,
          tvdb_id: '90211',
        },
      )
      await seedShow('allSeasonPilotRolling', [
        {
          plex_user_id: 'u_nicole',
          plex_username: 'nicole3876',
          last_watched_season: 2,
          last_watched_episode: 3,
          current_monitored_season: 2,
        },
      ])

      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      const fakeSonarr = makeFakeSonarr({
        getEpisodes: vi
          .fn()
          .mockResolvedValue(withUnmonitoredS1NonPilots([1, 2], 1566)),
        deleteEpisodeFiles: mockDeleteEpisodeFiles,
      })

      const mockGetSonarrService = vi
        .fn()
        .mockImplementation((instanceId: number) =>
          instanceId === 1
            ? (fakeSonarr as unknown as ReturnType<
                typeof app.sonarrManager.getSonarrService
              >)
            : undefined,
        )
      app.sonarrManager.getSonarrService = mockGetSonarrService

      await app.plexSessionMonitor.runScheduledProgressiveCleanup()

      expect(mockGetSonarrService.mock.calls.map((call) => call[0])).toEqual([
        2, 1,
      ])

      const deletedFileIds = mockDeleteEpisodeFiles.mock.calls
        .flatMap((call) => call[0] as number[])
        .sort((a, b) => a - b)
      expect(deletedFileIds).toEqual([
        1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010,
      ])
    })

    it('deletes Season 1 files imported after a pilotRolling reset', async () => {
      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      await seedShow('pilotRolling', [
        {
          plex_user_id: 'u_nicole',
          plex_username: 'nicole3876',
          last_watched_season: 3,
          last_watched_episode: 7,
          current_monitored_season: 3,
        },
      ])

      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      const mockUpdateEpisodesMonitoring = vi.fn().mockResolvedValue(true)
      stubSonarr(
        makeFakeSonarr({
          getEpisodes: vi
            .fn()
            .mockResolvedValue(withUnmonitoredS1NonPilots([1, 2, 3], 1566)),
          deleteEpisodeFiles: mockDeleteEpisodeFiles,
          updateEpisodesMonitoring: mockUpdateEpisodesMonitoring,
        }),
      )

      await app.plexSessionMonitor.runScheduledProgressiveCleanup()

      const deletedS1FileIds = mockDeleteEpisodeFiles.mock.calls
        .flatMap((call) => call[0] as number[])
        .filter((id) => id >= 1000 && id < 2000)
        .sort((a, b) => a - b)
      expect(deletedS1FileIds).toEqual([
        1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010,
      ])

      const updatedS1Ids = mockUpdateEpisodesMonitoring.mock.calls
        .flatMap((call) => call[0] as Array<{ id: number; monitored: boolean }>)
        .filter((ep) => ep.id >= 102 && ep.id <= 110)
      expect(updatedS1Ids).toEqual([])
    })

    it('leaves an already pilot-only Season 1 without files alone', async () => {
      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      await seedShow('pilotRolling', [
        {
          plex_user_id: 'u_nicole',
          plex_username: 'nicole3876',
          last_watched_season: 2,
          last_watched_episode: 3,
          current_monitored_season: 2,
        },
      ])

      const episodes = withUnmonitoredS1NonPilots([1], 1566).map((ep) =>
        ep.seasonNumber === 1 && ep.episodeNumber > 1
          ? { ...ep, hasFile: false, episodeFileId: 0 }
          : ep,
      )

      const mockGetEpisodes = vi.fn().mockResolvedValue(episodes)
      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      const mockUpdateEpisodesMonitoring = vi.fn().mockResolvedValue(true)
      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      stubSonarr(
        makeFakeSonarr({
          getEpisodes: mockGetEpisodes,
          deleteEpisodeFiles: mockDeleteEpisodeFiles,
          updateEpisodesMonitoring: mockUpdateEpisodesMonitoring,
          updateSeasonMonitoring: mockUpdateSeasonMonitoring,
        }),
      )

      await app.plexSessionMonitor.runScheduledProgressiveCleanup()

      expect(mockGetEpisodes).toHaveBeenCalledTimes(1)
      expect(mockDeleteEpisodeFiles).not.toHaveBeenCalled()
      expect(mockUpdateEpisodesMonitoring).not.toHaveBeenCalled()
      expect(mockUpdateSeasonMonitoring).not.toHaveBeenCalled()
    })

    it('fetches episodes once per pilotRolling show in a pass', async () => {
      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const viewer = {
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 3,
        last_watched_episode: 7,
        current_monitored_season: 3,
      }
      await seedShow('pilotRolling', [viewer], {
        show_title: 'Alpha',
        sonarr_series_id: 1567,
        tvdb_id: '90211',
      })
      await seedShow('pilotRolling', [viewer])

      const mockGetEpisodes = vi
        .fn()
        .mockImplementation(async (seriesId: number) =>
          withUnmonitoredS1NonPilots([1, 2, 3], seriesId),
        )
      const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
      stubSonarr(
        makeFakeSonarr({
          getEpisodes: mockGetEpisodes,
          deleteEpisodeFiles: mockDeleteEpisodeFiles,
        }),
      )

      await app.plexSessionMonitor.runScheduledProgressiveCleanup()

      expect(mockGetEpisodes.mock.calls.map((call) => call[0])).toEqual([
        1567, 1566,
      ])
      const deletedFileIds = mockDeleteEpisodeFiles.mock.calls.flatMap(
        (call) => call[0] as number[],
      )
      expect(deletedFileIds).toContain(1002)
      expect(deletedFileIds).toContain(2001)
    })

    it('leaves the next show alone when progressive cleanup is turned off mid-pass', async () => {
      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig(),
      })

      const nicoleAhead = {
        plex_user_id: 'u_nicole',
        plex_username: 'nicole3876',
        last_watched_season: 4,
        last_watched_episode: 7,
        current_monitored_season: 5,
      }
      await seedShow('firstSeasonRolling', [nicoleAhead], {
        show_title: 'Alpha',
        sonarr_series_id: 1567,
        tvdb_id: '90211',
      })
      await seedShow('firstSeasonRolling', [nicoleAhead])

      const alphaHeld = Promise.withResolvers<SonarrEpisode[]>()
      const mockGetEpisodes = vi
        .fn()
        .mockImplementation((seriesId: number) =>
          seriesId === 1567
            ? alphaHeld.promise
            : Promise.resolve(makeEpisodesWithFiles([2, 3], 1566)),
        )
      const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
      stubSonarr(
        makeFakeSonarr({
          getEpisodes: mockGetEpisodes,
          updateSeasonMonitoring: mockUpdateSeasonMonitoring,
        }),
      )

      const pass = app.plexSessionMonitor.runScheduledProgressiveCleanup()
      await vi.waitFor(() => expect(mockGetEpisodes).toHaveBeenCalledWith(1567))

      await app.updateConfig({
        plexSessionMonitoring: sessionMonitoringConfig({
          enableProgressiveCleanup: false,
        }),
      })
      alphaHeld.resolve(makeEpisodesWithFiles([2, 3], 1567))
      await pass

      expect(mockGetEpisodes.mock.calls.map((call) => call[0])).toEqual([1567])
      expect(
        mockUpdateSeasonMonitoring.mock.calls.map((call) => call[0]),
      ).not.toContain(1566)
    })

    describe('episodes that share a file', () => {
      const withSharedPilotFile = (
        episodes: SonarrEpisode[],
        overrides: Partial<SonarrEpisode> = {},
      ) =>
        episodes.map((ep) =>
          ep.seasonNumber === 1 && ep.episodeNumber === 2
            ? { ...ep, episodeFileId: 1001, ...overrides }
            : ep,
        )

      const recordWrites = () => {
        const mocks = {
          deleteEpisodeFiles: vi.fn().mockResolvedValue(true),
          updateEpisodesMonitoring: vi.fn().mockResolvedValue(true),
          updateSeasonMonitoring: vi.fn().mockResolvedValue(true),
        }
        const deletedFileIds = () =>
          mocks.deleteEpisodeFiles.mock.calls.flatMap(
            (call) => call[0] as number[],
          )
        const episodeUpdates = () =>
          mocks.updateEpisodesMonitoring.mock.calls.flatMap(
            (call) => call[0] as Array<{ id: number; monitored: boolean }>,
          )
        return { mocks, deletedFileIds, episodeUpdates }
      }

      it('keeps a pilot file that E02 shares when resetting Season 1 of a pilotRolling show', async () => {
        await app.updateConfig({
          plexSessionMonitoring: sessionMonitoringConfig(),
        })
        await seedShow('pilotRolling', [
          {
            plex_user_id: 'u_nicole',
            plex_username: 'nicole3876',
            last_watched_season: 3,
            last_watched_episode: 7,
            current_monitored_season: 3,
          },
        ])

        const { mocks, deletedFileIds, episodeUpdates } = recordWrites()
        stubSonarr(
          makeFakeSonarr({
            getEpisodes: vi
              .fn()
              .mockResolvedValue(
                withSharedPilotFile(makeEpisodesWithFiles([1, 2, 3], 1566)),
              ),
            ...mocks,
          }),
        )

        await app.plexSessionMonitor.runScheduledProgressiveCleanup()

        expect(deletedFileIds()).not.toContain(1001)
        expect(deletedFileIds()).toContain(1003)
        expect(episodeUpdates()).toContainEqual({ id: 102, monitored: false })
      })

      it('keeps a pilot file that E02 shares when cleaning a season of an allSeasonPilotRolling show', async () => {
        await app.updateConfig({
          plexSessionMonitoring: sessionMonitoringConfig(),
        })
        await seedShow('allSeasonPilotRolling', [
          {
            plex_user_id: 'u_nicole',
            plex_username: 'nicole3876',
            last_watched_season: 2,
            last_watched_episode: 3,
            current_monitored_season: 2,
          },
        ])

        const { mocks, deletedFileIds, episodeUpdates } = recordWrites()
        stubSonarr(
          makeFakeSonarr({
            getEpisodes: vi
              .fn()
              .mockResolvedValue(
                withSharedPilotFile(makeEpisodesWithFiles([1, 2], 1566)),
              ),
            ...mocks,
          }),
        )

        await app.plexSessionMonitor.runScheduledProgressiveCleanup()

        expect(deletedFileIds()).not.toContain(1001)
        expect(deletedFileIds()).toContain(1003)
        expect(episodeUpdates()).toContainEqual({ id: 102, monitored: false })
        expect(episodeUpdates()).not.toContainEqual({
          id: 101,
          monitored: false,
        })
      })

      it('keeps a pilot file that E02 shares when resetting a show to its baseline', async () => {
        const { mocks, deletedFileIds, episodeUpdates } = recordWrites()
        stubSonarr(
          makeFakeSonarr({
            getEpisodes: vi
              .fn()
              .mockResolvedValue(
                withSharedPilotFile(makeEpisodesWithFiles([1, 2], 1566)),
              ),
            ...mocks,
          }),
        )

        await app.plexSessionMonitor.resetShowToBaseline({
          monitoring_type: 'pilotRolling',
          sonarr_series_id: 1566,
          sonarr_instance_id: 1,
          show_title: 'Stella',
        })

        expect(deletedFileIds()).not.toContain(1001)
        expect(deletedFileIds()).toContain(1003)
        expect(deletedFileIds()).toContain(2001)
        expect(episodeUpdates()).toContainEqual({ id: 102, monitored: false })
      })

      it('makes no Sonarr writes on a second pass over a shared pilot file', async () => {
        await app.updateConfig({
          plexSessionMonitoring: sessionMonitoringConfig(),
        })
        await seedShow('allSeasonPilotRolling', [
          {
            plex_user_id: 'u_nicole',
            plex_username: 'nicole3876',
            last_watched_season: 2,
            last_watched_episode: 3,
            current_monitored_season: 2,
          },
        ])

        const before = withSharedPilotFile(makeEpisodesWithFiles([1, 2], 1566))
        const after = before.map((ep) =>
          ep.seasonNumber === 1 && ep.episodeNumber > 1
            ? {
                ...ep,
                monitored: false,
                ...(ep.episodeNumber > 2
                  ? { hasFile: false, episodeFileId: 0 }
                  : {}),
              }
            : ep,
        )

        const { mocks } = recordWrites()
        const mockGetEpisodes = vi
          .fn()
          .mockResolvedValueOnce(before)
          .mockResolvedValue(after)
        stubSonarr(makeFakeSonarr({ getEpisodes: mockGetEpisodes, ...mocks }))

        await app.plexSessionMonitor.runScheduledProgressiveCleanup()
        expect(mocks.deleteEpisodeFiles).toHaveBeenCalled()
        for (const mock of Object.values(mocks)) mock.mockClear()

        await app.plexSessionMonitor.runScheduledProgressiveCleanup()

        expect(mockGetEpisodes).toHaveBeenCalledTimes(2)
        expect(mocks.deleteEpisodeFiles).not.toHaveBeenCalled()
        expect(mocks.updateEpisodesMonitoring).not.toHaveBeenCalled()
        expect(mocks.updateSeasonMonitoring).not.toHaveBeenCalled()
      })
    })

    describe('runs that overlap a playback', () => {
      const playingNotification = (): PlexPlaySessionNotification => ({
        sessionKey: 'sess-storm',
        clientIdentifier: 'client-storm',
        guid: 'plex://episode/abc',
        ratingKey: '106942',
        url: '',
        key: '/library/metadata/106942',
        viewOffset: 0,
        playQueueItemID: 1,
        state: 'playing',
      })

      const stubPlayback = (season: number) => {
        app.plexServerService.getSessionTracker = vi
          .fn()
          .mockReturnValue(new SessionTracker(app.log))
        app.plexServerService.getShowMetadata = vi
          .fn()
          .mockResolvedValue(makeShowMetadata('90210'))
        const mockGetActiveSessions = vi.fn().mockResolvedValue([
          {
            ...makeEpisodeSession({
              season,
              episode: 1,
              userId: 'u_storm',
              username: 'stormshaker',
            }),
            sessionKey: 'sess-storm',
          },
        ])
        app.plexServerService.getActiveSessions = mockGetActiveSessions
        return mockGetActiveSessions
      }

      const flush = () => new Promise((resolve) => setImmediate(resolve))

      const alphaEpisodes = (seasons: number[]) =>
        makeEpisodesWithFiles(seasons, 1567).map((ep) => ({
          ...ep,
          episodeFileId: ep.episodeFileId + 100_000,
        }))

      it('lets a playback during the pass protect a later show', async () => {
        await app.updateConfig({
          plexSessionMonitoring: sessionMonitoringConfig(),
        })

        const nicoleAhead = {
          plex_user_id: 'u_nicole',
          plex_username: 'nicole3876',
          last_watched_season: 4,
          last_watched_episode: 7,
          current_monitored_season: 5,
        }
        await seedShow('firstSeasonRolling', [nicoleAhead], {
          show_title: 'Alpha',
          sonarr_series_id: 1567,
          tvdb_id: '90211',
        })
        await seedShow('firstSeasonRolling', [nicoleAhead])

        const alphaHeld = Promise.withResolvers<SonarrEpisode[]>()
        const mockGetEpisodes = vi
          .fn()
          .mockImplementation((seriesId: number) =>
            seriesId === 1567
              ? alphaHeld.promise
              : Promise.resolve(makeEpisodesWithFiles([2, 3], 1566)),
          )
        const mockUpdateSeasonMonitoring = vi.fn().mockResolvedValue(true)
        const mockDeleteEpisodeFiles = vi.fn().mockResolvedValue(true)
        stubSonarr(
          makeFakeSonarr({
            getEpisodes: mockGetEpisodes,
            updateSeasonMonitoring: mockUpdateSeasonMonitoring,
            deleteEpisodeFiles: mockDeleteEpisodeFiles,
          }),
        )
        const mockGetActiveSessions = stubPlayback(2)

        const pass = app.plexSessionMonitor.runScheduledProgressiveCleanup()
        await vi.waitFor(() =>
          expect(mockGetEpisodes).toHaveBeenCalledWith(1567),
        )

        const playback = app.plexSessionMonitor.handlePlayingEvent([
          playingNotification(),
        ])
        await flush()
        expect(mockGetActiveSessions).not.toHaveBeenCalled()

        alphaHeld.resolve(alphaEpisodes([2, 3]))
        await Promise.all([pass, playback])

        expect(mockGetActiveSessions).toHaveBeenCalledTimes(1)
        const unmonitoredBySeries = mockUpdateSeasonMonitoring.mock.calls
          .filter((call) => call[2] === false)
          .map((call) => [call[0], call[1]])
        expect(unmonitoredBySeries).toEqual([
          [1567, 2],
          [1567, 3],
        ])
        const deletedFileIds = mockDeleteEpisodeFiles.mock.calls.flatMap(
          (call) => call[0] as number[],
        )
        expect(deletedFileIds.length).toBeGreaterThan(0)
        expect(deletedFileIds.every((id) => id > 100_000)).toBe(true)
      })

      it('skips the auto reset of a show that got a playback before its turn', async () => {
        const knex = getTestDatabase()
        await app.updateConfig({
          plexSessionMonitoring: sessionMonitoringConfig(),
        })

        const daysAgo = (days: number) =>
          new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
        const stale = (days: number) => ({
          monitoring_type: 'firstSeasonRolling' as const,
          sonarr_instance_id: 1,
          created_at: daysAgo(days),
          updated_at: daysAgo(days),
          last_updated_at: daysAgo(days),
          last_session_date: daysAgo(days),
        })
        await insertRollingShow(knex, {
          ...stale(31),
          show_title: 'Alpha',
          sonarr_series_id: 1567,
          tvdb_id: '90211',
        })
        await insertRollingShow(knex, {
          ...stale(30),
          show_title: 'Stella',
          sonarr_series_id: 1566,
          tvdb_id: '90210',
        })

        const alphaHeld = Promise.withResolvers<SonarrEpisode[]>()
        const mockGetEpisodes = vi
          .fn()
          .mockImplementation((seriesId: number) =>
            seriesId === 1567
              ? alphaHeld.promise
              : Promise.resolve(makeEpisodesWithFiles([1, 2], 1566)),
          )
        stubSonarr(makeFakeSonarr({ getEpisodes: mockGetEpisodes }))
        const mockGetActiveSessions = stubPlayback(2)

        const reset = app.plexSessionMonitor.resetInactiveRollingShows(7)
        await vi.waitFor(() =>
          expect(mockGetEpisodes).toHaveBeenCalledWith(1567),
        )

        const playback = app.plexSessionMonitor.handlePlayingEvent([
          playingNotification(),
        ])
        await flush()
        expect(mockGetActiveSessions).not.toHaveBeenCalled()

        alphaHeld.resolve(alphaEpisodes([1, 2]))
        await Promise.all([reset, playback])

        expect(mockGetActiveSessions).toHaveBeenCalledTimes(1)
        expect(mockGetEpisodes.mock.calls.map((call) => call[0])).toEqual([
          1567,
        ])
        const stellaRows = await knex('rolling_monitored_shows').where({
          sonarr_series_id: 1566,
        })
        expect(stellaRows.map((row) => row.plex_username).sort()).toEqual([
          null,
          'stormshaker',
        ])
      })

      it('stops a scheduled auto reset once auto reset is turned off', async () => {
        const knex = getTestDatabase()
        await app.updateConfig({
          plexSessionMonitoring: sessionMonitoringConfig({
            enableAutoReset: true,
          }),
        })

        const daysAgo = (days: number) =>
          new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
        const stale = (days: number) => ({
          monitoring_type: 'firstSeasonRolling' as const,
          sonarr_instance_id: 1,
          created_at: daysAgo(days),
          updated_at: daysAgo(days),
          last_updated_at: daysAgo(days),
          last_session_date: daysAgo(days),
        })
        await insertRollingShow(knex, {
          ...stale(31),
          show_title: 'Alpha',
          sonarr_series_id: 1567,
          tvdb_id: '90211',
        })
        await insertRollingShow(knex, {
          ...stale(30),
          show_title: 'Stella',
          sonarr_series_id: 1566,
          tvdb_id: '90210',
        })

        const alphaHeld = Promise.withResolvers<SonarrEpisode[]>()
        const mockGetEpisodes = vi
          .fn()
          .mockImplementation((seriesId: number) =>
            seriesId === 1567
              ? alphaHeld.promise
              : Promise.resolve(makeEpisodesWithFiles([1, 2], 1566)),
          )
        stubSonarr(makeFakeSonarr({ getEpisodes: mockGetEpisodes }))

        const reset = app.plexSessionMonitor.resetInactiveRollingShows(7, {
          scheduled: true,
        })
        await vi.waitFor(() =>
          expect(mockGetEpisodes).toHaveBeenCalledWith(1567),
        )

        await app.updateConfig({
          plexSessionMonitoring: sessionMonitoringConfig({
            enableAutoReset: false,
          }),
        })
        alphaHeld.resolve(alphaEpisodes([1, 2]))
        await reset

        expect(mockGetEpisodes.mock.calls.map((call) => call[0])).toEqual([
          1567,
        ])
      })

      it('runs calls in order and keeps going after a rejected run', async () => {
        await app.updateConfig({
          plexSessionMonitoring: sessionMonitoringConfig(),
        })

        const calls: string[] = []
        const stellaHeld = Promise.withResolvers<SonarrEpisode[]>()
        stubSonarr(
          makeFakeSonarr({
            getEpisodes: vi.fn().mockImplementation((seriesId: number) => {
              calls.push(`getEpisodes ${seriesId}`)
              return seriesId === 1566
                ? stellaHeld.promise
                : Promise.resolve(makeEpisodesWithFiles([1], seriesId))
            }),
          }),
        )
        app.plexServerService.getActiveSessions = vi
          .fn()
          .mockImplementation(async () => {
            calls.push('getActiveSessions')
            return []
          })

        const target = {
          monitoring_type: 'firstSeasonRolling' as const,
          sonarr_instance_id: 1,
        }
        const failingReset = app.plexSessionMonitor.resetShowToBaseline({
          ...target,
          sonarr_series_id: 1566,
          show_title: 'Stella',
        })
        const poll = app.plexSessionMonitor.monitorSessions()
        const laterReset = app.plexSessionMonitor.resetShowToBaseline({
          ...target,
          sonarr_series_id: 1567,
          show_title: 'Alpha',
        })

        await vi.waitFor(() => expect(calls).toEqual(['getEpisodes 1566']))
        await flush()
        expect(calls).toEqual(['getEpisodes 1566'])

        stellaHeld.reject(new Error('Sonarr unavailable'))

        await expect(failingReset).rejects.toThrow('Sonarr unavailable')
        await expect(poll).resolves.toMatchObject({ errors: [] })
        await expect(laterReset).resolves.toBeUndefined()
        expect(calls).toEqual([
          'getEpisodes 1566',
          'getActiveSessions',
          'getEpisodes 1567',
        ])
      })
    })
  })
})
