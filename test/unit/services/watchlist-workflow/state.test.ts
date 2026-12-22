import type { EtagUserInfo, UserMapEntry } from '@root/types/plex.types.js'
import { WorkflowState } from '@services/watchlist-workflow/state.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkflowDeps } from '../../../mocks/watchlist-workflow-deps.js'

const DEBOUNCE_MS = 60 * 1000

function createStatusDeps(aborted: boolean) {
  const syncAllStatuses = vi.fn(async () => ({ shows: 1, movies: 2 }))
  const deps = createWorkflowDeps({
    aborted,
    statusService: { syncAllStatuses },
  })

  return { deps, state: deps.state, syncAllStatuses }
}

describe('WorkflowState run signal', () => {
  it('is aborted until a run begins', () => {
    const state = new WorkflowState()

    expect(state.signal.aborted).toBe(true)

    state.beginRun()

    expect(state.signal.aborted).toBe(false)
  })

  it('is aborted again once the run ends', () => {
    const state = new WorkflowState()
    state.beginRun()
    const signal = state.signal

    state.endRun()

    expect(signal.aborted).toBe(true)
    expect(state.signal.aborted).toBe(true)
  })

  it('aborts the previous signal when a second run begins', () => {
    const state = new WorkflowState()
    state.beginRun()
    const first = state.signal

    state.beginRun()

    expect(first.aborted).toBe(true)
    expect(state.signal.aborted).toBe(false)
    expect(state.signal).not.toBe(first)
  })
})

describe('lookupUserByUuid', () => {
  function addedFriend(userId: number, watchlistId?: string): EtagUserInfo {
    return {
      userId,
      username: `friend-${userId}`,
      watchlistId,
      isPrimary: false,
    }
  }

  function createLookupDeps(added: EtagUserInfo[], complete = true) {
    const userMap = new Map<string, UserMapEntry>(
      added.map(({ userId, username, watchlistId }) => [
        watchlistId ?? '',
        { userId, username },
      ]),
    )
    const checkFriendChanges = vi
      .fn()
      .mockResolvedValueOnce({ added, removed: [], userMap, complete })
      .mockResolvedValue({ added: [], removed: [], userMap, complete })
    return createWorkflowDeps({ plexService: { checkFriendChanges } })
  }

  it('remembers every friend the lookup added', async () => {
    const added = [addedFriend(10, 'uuid-a'), addedFriend(11, 'uuid-b')]
    const deps = createLookupDeps(added)

    expect(await deps.state.lookupUserByUuid('uuid-a', deps)).toBe(10)

    expect([...deps.state.newFriends]).toEqual([
      ['uuid-a', added[0]],
      ['uuid-b', added[1]],
    ])
  })

  it('remembers nobody on a cached lookup', async () => {
    const deps = createLookupDeps([addedFriend(10, 'uuid-a')])
    await deps.state.lookupUserByUuid('uuid-a', deps)
    deps.state.newFriends.clear()

    expect(await deps.state.lookupUserByUuid('uuid-a', deps)).toBe(10)

    expect(deps.state.newFriends.size).toBe(0)
  })

  it('skips an added friend with no watchlistId', async () => {
    const deps = createLookupDeps([addedFriend(10)])

    await deps.state.lookupUserByUuid('uuid-a', deps)

    expect(deps.state.newFriends.size).toBe(0)
  })

  it('throws for an unconfirmed author but still remembers the friends added', async () => {
    const added = addedFriend(11, 'uuid-b')
    const deps = createLookupDeps([added], false)

    await expect(
      deps.state.lookupUserByUuid('uuid-missing', deps),
    ).rejects.toThrow('uuid-missing')

    expect(deps.state.newFriends.get('uuid-b')).toBe(added)
    expect(deps.state.plexUuidCache.has('uuid-b')).toBe(true)
  })

  it('throws for a missing author when the friend check fails', async () => {
    const deps = createWorkflowDeps({
      plexService: {
        checkFriendChanges: vi.fn().mockRejectedValue(new Error('plex down')),
      },
    })

    await expect(
      deps.state.lookupUserByUuid('uuid-missing', deps),
    ).rejects.toThrow('uuid-missing')
  })
})

describe('scheduleDebouncedStatusSync', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not arm a timer when the run has ended', () => {
    const { deps, state } = createStatusDeps(true)

    state.scheduleDebouncedStatusSync(deps)

    expect(state.statusSyncDebounceTimer).toBeNull()
  })

  it('syncs when the run is still live at fire time', async () => {
    vi.useFakeTimers()
    const { deps, state, syncAllStatuses } = createStatusDeps(false)

    state.scheduleDebouncedStatusSync(deps)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)

    expect(syncAllStatuses).toHaveBeenCalledTimes(1)
  })

  it('does not sync when the run ends between arming and firing', async () => {
    vi.useFakeTimers()
    const { deps, state, syncAllStatuses } = createStatusDeps(false)

    state.scheduleDebouncedStatusSync(deps)
    state.endRun()
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)

    expect(syncAllStatuses).not.toHaveBeenCalled()
  })
})
