import { describe, expect, it } from 'vitest'
import { durationMs, projectBudget } from './budgetProjection'

const DAY = 86_400_000
const RESETS = '2027-01-01T00:00:00Z'
const NOW = Date.parse(RESETS) - 20 * DAY

describe('durationMs', () => {
  it('reads the LiteLLM budget duration units', () => {
    expect(durationMs('30d')).toBe(30 * DAY)
    expect(durationMs('1mo')).toBe(30 * DAY)
    expect(durationMs('12h')).toBe(12 * 3_600_000)
    expect(durationMs('weekly')).toBeNull()
  })
})

describe('projectBudget', () => {
  it("projects the period's spend from the proxy's own rate so far", () => {
    const projection = projectBudget({ spend: 500, maxBudget: 10_000, resetsAt: RESETS, budgetDuration: '30d' }, NOW)

    expect(projection).toEqual({ dailyRate: 50, projectedSpend: 1_500, exhaustsAt: null })
  })

  it('names when the budget runs out when the rate passes it before the reset', () => {
    const projection = projectBudget({ spend: 500, maxBudget: 1_000, resetsAt: RESETS, budgetDuration: '30d' }, NOW)

    expect(projection!.exhaustsAt).toBe(NOW + 10 * DAY)
  })

  it('projects nothing in the first day of a period, or without a reset date or duration', () => {
    const fresh = Date.parse(RESETS) - 29.5 * DAY
    expect(projectBudget({ spend: 5, maxBudget: 100, resetsAt: RESETS, budgetDuration: '30d' }, fresh)).toBeNull()
    expect(projectBudget({ spend: 5, maxBudget: 100, resetsAt: null, budgetDuration: '30d' }, NOW)).toBeNull()
    expect(projectBudget({ spend: 5, maxBudget: 100, resetsAt: RESETS, budgetDuration: null }, NOW)).toBeNull()
  })
})
