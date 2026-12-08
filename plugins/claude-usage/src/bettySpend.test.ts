import { describe, expect, it, vi } from 'vitest'
import {
  BETTY_SPEND_TTL_MS,
  createBettyRunLoader,
  createBettySpendStore,
  parseBettyRuns,
  type BettyRunSpend,
} from './bettySpend'
import { localDayOf } from './dashboard'
import { migratedDatabase } from './testDatabase'

const MY_RUNS = JSON.stringify({
  refreshedAt: 1796739574646,
  runs: [
    {
      runId: 'central-frontend-team-browser-validated-9e2fb1',
      title: '[Artifact Distribution] Show the Artifact access page only to users with Manage artifact pull tokens',
      outcome: 'running',
      ownerDev: 'dev@example.com',
      progress: { nodesDone: 3, nodesTotal: 9 },
      costUsd: 1.93,
      lastStatusChangeAt: '2026-12-08T14:11:14Z',
      pullRequests: [],
    },
    {
      runId: 'central-frontend-team-browser-validated-41ac07',
      title: 'Second run',
      outcome: 'shipped',
      ownerDev: 'dev@example.com',
      progress: { nodesDone: 9, nodesTotal: 9 },
      costUsd: 2.22,
      lastStatusChangeAt: '2026-12-06T08:51:00Z',
      finishedAt: '2026-12-06T08:51:00Z',
      pullRequests: [],
    },
  ],
  cutOff: false,
  unreadable: 0,
})

const run = (runId: string, day: string, costUsd: number): BettyRunSpend => ({ runId, day, costUsd })

describe('parseBettyRuns', () => {
  it("puts each run's cost on the local day its status last changed", () => {
    expect(parseBettyRuns(MY_RUNS)).toEqual([
      run('central-frontend-team-browser-validated-9e2fb1', localDayOf(Date.parse('2026-12-08T14:11:14Z')), 1.93),
      run('central-frontend-team-browser-validated-41ac07', localDayOf(Date.parse('2026-12-06T08:51:00Z')), 2.22),
    ])
  })
})

describe('createBettyRunLoader', () => {
  it('asks the betty plugin through the bb CLI', async () => {
    const execFile = vi.fn((_file: string, _args: readonly string[], _options: unknown, callback: (e: Error | null, out: string, err: string) => void) =>
      callback(null, MY_RUNS, ''),
    )

    const runs = await createBettyRunLoader(execFile, '/opt/bb')()

    expect(execFile).toHaveBeenCalledWith('/opt/bb', ['plugin', 'rpc', 'call', 'betty', 'myRuns'], expect.anything(), expect.any(Function))
    expect(runs).toHaveLength(2)
  })

  it('reports why the CLI failed', async () => {
    const execFile = vi.fn((_file: string, _args: readonly string[], _options: unknown, callback: (e: Error | null, out: string, err: string) => void) =>
      callback(new Error('exit 1'), '', 'Error: HTTP 404: unknown plugin "betty"'),
    )

    await expect(createBettyRunLoader(execFile, 'bb')()).rejects.toThrow('unknown plugin "betty"')
  })
})

describe('createBettySpendStore', () => {
  it('keeps the spend of runs BETTY no longer lists, and moves a run to the day it last changed', async () => {
    let now = 0
    const load = vi
      .fn()
      .mockResolvedValueOnce([run('old', '2026-11-01', 5), run('live', '2026-12-07', 1)])
      .mockResolvedValueOnce([run('live', '2026-12-08', 3)])
    const store = createBettySpendStore({ db: migratedDatabase(), load, now: () => now })

    expect(store.current().known).toBe(false)
    await vi.waitFor(() => expect(store.current().perDay.get('2026-11-01')).toBe(5))

    now += BETTY_SPEND_TTL_MS
    store.current()
    await vi.waitFor(() => expect(store.current().perDay.get('2026-12-08')).toBe(3))

    expect(Object.fromEntries(store.current().perDay)).toEqual({ '2026-11-01': 5, '2026-12-08': 3 })
    expect(store.current().known).toBe(true)
  })

  it('stays unknown and reports the failure when BETTY cannot be read', async () => {
    const onError = vi.fn()
    const store = createBettySpendStore({
      db: migratedDatabase(),
      load: async () => Promise.reject(new Error('signed out')),
      now: () => 0,
      onError,
    })

    store.current()
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('failed to read BETTY runs', expect.any(Error)))

    expect(store.current()).toEqual({ known: false, perDay: new Map() })
  })
})
