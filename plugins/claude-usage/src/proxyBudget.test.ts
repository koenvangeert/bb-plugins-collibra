import { describe, expect, it, vi } from 'vitest'
import { createProxyBudgetCache, parseProxyCredentials, PROXY_BUDGET_TTL_MS, readProxyBudget } from './proxyBudget'

const CREDENTIALS = { baseUrl: 'https://llm-proxy.example.dev', token: 'sk-virtual' }

const SOLO_KEY = {
  key: 'hashed',
  info: {
    spend: 329.40021555,
    max_budget: 10000.0,
    budget_reset_at: '2027-01-01T00:00:00+00:00',
    budget_duration: '30d',
    team_id: null,
    metadata: { email: 'dev@example.com' },
    user_id: 'user-1',
  },
}

const TEAM_KEY = {
  key: 'hashed',
  info: { ...SOLO_KEY.info, max_budget: null, team_id: 'team-1', budget_reset_at: null },
}

const TEAM_INFO = {
  team_info: {
    budget_reset_at: '2026-12-31T00:00:00+00:00',
    budget_duration: '1mo',
    members_with_roles: [
      { user_id: 'user-0', user_email: 'other@example.com', role: 'user' },
      { user_id: 'user-1', user_email: 'dev@example.com', role: 'user' },
    ],
  },
  team_memberships: [
    { user_id: 'user-0', team_id: 'team-1', spend: 0, litellm_budget_table: { max_budget: 50 } },
    { user_id: 'user-1', team_id: 'team-1', spend: 0, litellm_budget_table: { max_budget: 500 } },
  ],
}

function proxy(routes: Record<string, unknown>) {
  return vi.fn(async (url: string) => {
    const path = new URL(url).pathname
    if (!(path in routes)) throw new Error(`unexpected ${url}`)
    const answer = routes[path]
    if (answer instanceof Error) throw answer
    return answer
  })
}

describe('parseProxyCredentials', () => {
  const settings = JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'https://llm-proxy.example.dev/', ANTHROPIC_AUTH_TOKEN: 'sk-virtual' },
  })

  it('reads the proxy from settings.json when the server environment has none', () => {
    expect(parseProxyCredentials({}, settings)).toEqual(CREDENTIALS)
  })

  it('prefers the server environment over settings.json', () => {
    expect(
      parseProxyCredentials({ ANTHROPIC_BASE_URL: 'https://other.dev', ANTHROPIC_AUTH_TOKEN: 'sk-env' }, settings),
    ).toEqual({ baseUrl: 'https://other.dev', token: 'sk-env' })
  })

  it('finds no proxy for a direct Anthropic connection, a missing token, or unreadable settings', () => {
    expect(parseProxyCredentials({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: 'x' }, null)).toBeNull()
    expect(parseProxyCredentials({ ANTHROPIC_BASE_URL: 'https://llm-proxy.example.dev' }, null)).toBeNull()
    expect(parseProxyCredentials({}, '{not json')).toBeNull()
  })
})

describe('readProxyBudget', () => {
  it("reads a solo key's spend, budget, and reset date from /key/info", async () => {
    const get = proxy({ '/key/info': SOLO_KEY })

    expect(await readProxyBudget(CREDENTIALS, get)).toEqual({
      spend: 329.40021555,
      maxBudget: 10000,
      resetsAt: '2027-01-01T00:00:00+00:00',
      budgetDuration: '30d',
    })
    expect(get).toHaveBeenCalledWith('https://llm-proxy.example.dev/key/info', 'sk-virtual')
  })

  it("pairs a team key's own spend with its member cap from /team/info", async () => {
    const get = proxy({ '/key/info': TEAM_KEY, '/team/info': TEAM_INFO })

    expect(await readProxyBudget(CREDENTIALS, get)).toEqual({
      spend: 329.40021555,
      maxBudget: 500,
      resetsAt: '2026-12-31T00:00:00+00:00',
      budgetDuration: '1mo',
    })
  })

  it('shows a team key without a budget when its member cap cannot be read', async () => {
    const get = proxy({ '/key/info': TEAM_KEY, '/team/info': new Error('503') })

    expect(await readProxyBudget(CREDENTIALS, get)).toEqual({
      spend: 329.40021555,
      maxBudget: null,
      resetsAt: null,
      budgetDuration: '30d',
    })
  })
})

describe('createProxyBudgetCache', () => {
  it('reloads only after the cache is stale, and keeps the last budget when a reload fails', async () => {
    let now = 0
    const budget = { spend: 1, maxBudget: 10, resetsAt: null, budgetDuration: null }
    const load = vi.fn().mockResolvedValueOnce(budget).mockRejectedValueOnce(new Error('proxy down'))
    const onError = vi.fn()
    const cache = createProxyBudgetCache({ load, now: () => now, onError })

    expect(cache.current()).toBeNull()
    await vi.waitFor(() => expect(cache.current()).toEqual(budget))
    expect(load).toHaveBeenCalledTimes(1)

    now += PROXY_BUDGET_TTL_MS
    cache.current()
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('failed to read the LLM proxy budget', expect.any(Error)))

    expect(cache.current()).toEqual(budget)
    expect(load).toHaveBeenCalledTimes(2)
  })
})
