import { execFile as nodeExecFile } from 'node:child_process'
import { z } from 'zod'
import type { DailySpend } from './dashboard'
import { localDayOf } from './dashboard'
import type { SqlDatabase } from './database'
import type { ExecFile } from './openedPullRequests'

const BB_TIMEOUT_MS = 30_000
export const BETTY_SPEND_TTL_MS = 10 * 60_000

export interface BettyRunSpend {
  runId: string
  day: string
  costUsd: number
}

const myRuns = z.object({
  runs: z.array(z.object({ runId: z.string(), costUsd: z.number(), lastStatusChangeAt: z.string() })),
})

/** Same day as the BETTY page: a run's whole cost lands on the day its status last changed. */
export function parseBettyRuns(stdout: string): BettyRunSpend[] {
  return myRuns
    .parse(JSON.parse(stdout))
    .runs.map((run) => ({ runId: run.runId, timestamp: Date.parse(run.lastStatusChangeAt), costUsd: run.costUsd }))
    .filter((run) => !Number.isNaN(run.timestamp))
    .map(({ runId, timestamp, costUsd }) => ({ runId, day: localDayOf(timestamp), costUsd }))
}

/** Plugins have no server-side call into another plugin, so this goes through the bb CLI. */
export function createBettyRunLoader(
  execFile: ExecFile = nodeExecFile as unknown as ExecFile,
  bbCli: string = process.env.BB_CLI?.trim() || 'bb',
) {
  return (): Promise<BettyRunSpend[]> =>
    new Promise((resolve, reject) => {
      execFile(
        bbCli,
        ['plugin', 'rpc', 'call', 'betty', 'myRuns'],
        { timeout: BB_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) return reject(new Error(String(stderr).trim() || error.message))
          try {
            resolve(parseBettyRuns(String(stdout)))
          } catch (cause) {
            reject(cause)
          }
        },
      )
    })
}

export function saveBettyRuns(db: SqlDatabase, runs: readonly BettyRunSpend[]): void {
  const upsert = db.prepare(
    `INSERT INTO betty_runs (run_id, day, cost_usd) VALUES (?, ?, ?)
     ON CONFLICT (run_id) DO UPDATE SET day = excluded.day, cost_usd = excluded.cost_usd`,
  )
  for (const run of runs) upsert.run(run.runId, run.day, run.costUsd)
}

export function loadBettySpendPerDay(db: SqlDatabase): Map<string, number> {
  const rows = db.prepare('SELECT day, SUM(cost_usd) AS total FROM betty_runs GROUP BY day').all() as Array<{
    day: string
    total: number
  }>
  return new Map(rows.map((row) => [row.day, row.total]))
}

export function withBettySpend(series: DailySpend[], perDay: ReadonlyMap<string, number>): DailySpend[] {
  return series.map((day) => ({ ...day, bettyUsd: perDay.get(day.day) ?? 0 }))
}

export interface BettySpendStoreDependencies {
  db: SqlDatabase
  load(): Promise<BettyRunSpend[]>
  now(): number
  onError?(message: string, error: unknown): void
}

/**
 * BETTY lists only the last 14 days of runs, so every run read is stored and
 * older days keep their spend after BETTY stops listing them.
 */
export function createBettySpendStore(dependencies: BettySpendStoreDependencies) {
  let loadedAt: number | null = null
  let readOnce = false
  let inFlight: Promise<void> | null = null

  function reload(): void {
    inFlight ??= dependencies
      .load()
      .then(
        (runs) => {
          saveBettyRuns(dependencies.db, runs)
          readOnce = true
        },
        (error) => dependencies.onError?.('failed to read BETTY runs', error),
      )
      .finally(() => {
        loadedAt = dependencies.now()
        inFlight = null
      })
  }

  return {
    current(): { known: boolean; perDay: Map<string, number> } {
      if (loadedAt === null || dependencies.now() - loadedAt >= BETTY_SPEND_TTL_MS) reload()
      const perDay = loadBettySpendPerDay(dependencies.db)
      return { known: readOnce || perDay.size > 0, perDay }
    },
  }
}
