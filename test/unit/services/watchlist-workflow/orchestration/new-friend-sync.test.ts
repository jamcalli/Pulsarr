import type { Item } from '@root/types/plex.types.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkflowDeps } from '../../../../mocks/watchlist-workflow-deps.js'

vi.mock('@services/watchlist-workflow/routing/health-checker.js', () => ({
  queueForDeferredRouting: vi.fn(() => true),
}))

vi.mock('@services/watchlist-workflow/routing/item-router.js', () => ({
  routeEnrichedItemsForUser: vi.fn(async () => {}),
}))

vi.mock(
  '@services/watchlist-workflow/attribution/approval-attributor.js',
  () => ({
    updateAutoApprovalUserAttribution: vi.fn(async () => {}),
  }),
)

vi.mock('@services/watchlist-workflow/orchestration/friend-handler.js', () => ({
  syncSingleFriend: vi.fn(),
}))

import { updateAutoApprovalUserAttribution } from '@services/watchlist-workflow/attribution/approval-attributor.js'
import { syncSingleFriend } from '@services/watchlist-workflow/orchestration/friend-handler.js'
import { syncAndRouteNewFriend } from '@services/watchlist-workflow/orchestration/new-friend-sync.js'
import { queueForDeferredRouting } from '@services/watchlist-workflow/routing/health-checker.js'
import { routeEnrichedItemsForUser } from '@services/watchlist-workflow/routing/item-router.js'

const FRIEND = {
  userId: 11,
  username: 'new-friend',
  watchlistId: 'wl-11',
  isPrimary: false,
}

const ITEM: Item = {
  title: 'Old Movie',
  key: 'old',
  type: 'movie',
  guids: ['tmdb:1'],
  genres: [],
  user_id: FRIEND.userId,
  status: 'pending',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
}

function health(available: boolean) {
  return {
    available,
    sonarrUnavailable: available ? [] : [1],
    radarrUnavailable: [],
  }
}

function createDeps() {
  const deps = createWorkflowDeps()
  const scheduleStatusSync = vi
    .spyOn(deps.state, 'scheduleDebouncedStatusSync')
    .mockImplementation(() => {})
  return { deps, scheduleStatusSync }
}

describe('syncAndRouteNewFriend', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(syncSingleFriend).mockResolvedValue({
      brandNewItems: [ITEM],
      linkedItems: [],
      failedKeys: ['broken'],
    })
  })

  it.each([
    ['routing', true],
    ['queuing', false],
  ])(
    'returns the failed keys after %s and runs the follow-ups only after routing',
    async (_label, available) => {
      const { deps, scheduleStatusSync } = createDeps()

      expect(
        await syncAndRouteNewFriend(FRIEND, health(available), 'test', deps),
      ).toEqual(['broken'])

      const routed = available ? 1 : 0
      expect(routeEnrichedItemsForUser).toHaveBeenCalledTimes(routed)
      expect(updateAutoApprovalUserAttribution).toHaveBeenCalledTimes(routed)
      expect(scheduleStatusSync).toHaveBeenCalledTimes(routed)
      expect(queueForDeferredRouting).toHaveBeenCalledTimes(1 - routed)
    },
  )

  it('returns the failed keys when there is nothing to route', async () => {
    const { deps, scheduleStatusSync } = createDeps()
    vi.mocked(syncSingleFriend).mockResolvedValue({
      brandNewItems: [],
      linkedItems: [],
      failedKeys: ['broken'],
    })

    expect(
      await syncAndRouteNewFriend(FRIEND, health(true), 'test', deps),
    ).toEqual(['broken'])

    expect(routeEnrichedItemsForUser).not.toHaveBeenCalled()
    expect(updateAutoApprovalUserAttribution).not.toHaveBeenCalled()
    expect(scheduleStatusSync).not.toHaveBeenCalled()
  })
})
