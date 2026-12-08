import type { ProxyBudget } from './proxyBudget'

const DAY_MS = 86_400_000
const MIN_ELAPSED_MS = DAY_MS
const UNIT_MS: Readonly<Record<string, number>> = { s: 1_000, m: 60_000, h: 3_600_000, d: DAY_MS, mo: 30 * DAY_MS }

export interface BudgetProjection {
  dailyRate: number
  projectedSpend: number
  exhaustsAt: number | null
}

/** LiteLLM writes `budget_duration` as a count and a unit, such as `30d` or `1mo`. */
export function durationMs(duration: string): number | null {
  const match = /^(\d+)(mo|s|m|h|d)$/.exec(duration.trim())
  if (!match) return null
  return Number(match[1]) * UNIT_MS[match[2]!]!
}

/**
 * The transcripts also hold usage that never went through the proxy, so the
 * rate comes from the proxy's own spend over the elapsed part of the period.
 */
export function projectBudget(budget: ProxyBudget, now: number): BudgetProjection | null {
  if (!budget.resetsAt || !budget.budgetDuration) return null
  const resetsAt = Date.parse(budget.resetsAt)
  const period = durationMs(budget.budgetDuration)
  if (Number.isNaN(resetsAt) || period === null || now >= resetsAt) return null
  const elapsed = now - (resetsAt - period)
  if (elapsed < MIN_ELAPSED_MS) return null

  const dailyRate = budget.spend / (elapsed / DAY_MS)
  const projectedSpend = budget.spend + dailyRate * ((resetsAt - now) / DAY_MS)
  const exhaustsAt =
    budget.maxBudget !== null && projectedSpend > budget.maxBudget && dailyRate > 0
      ? now + (Math.max(0, budget.maxBudget - budget.spend) / dailyRate) * DAY_MS
      : null
  return { dailyRate, projectedSpend, exhaustsAt }
}
