import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { resolveClaudeConfigDir } from './scanner'

const REQUEST_TIMEOUT_MS = 5_000
export const PROXY_BUDGET_TTL_MS = 60_000

export interface ProxyBudget {
  spend: number
  maxBudget: number | null
  resetsAt: string | null
  budgetDuration: string | null
}

export interface ProxyCredentials {
  baseUrl: string
  token: string
}

type Env = Record<string, string | undefined>

const settingsEnv = z.object({ env: z.record(z.string(), z.unknown()).optional() })

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** The BB server does not run with Claude Code's `env` block, so `settings.json` is the usual source. */
export function parseProxyCredentials(env: Env, settingsJson: string | null): ProxyCredentials | null {
  let fromSettings: Record<string, unknown> = {}
  if (settingsJson) {
    try {
      fromSettings = settingsEnv.parse(JSON.parse(settingsJson)).env ?? {}
    } catch {
      fromSettings = {}
    }
  }
  const baseUrl = nonEmpty(env.ANTHROPIC_BASE_URL) ?? nonEmpty(fromSettings.ANTHROPIC_BASE_URL)
  const token = nonEmpty(env.ANTHROPIC_AUTH_TOKEN) ?? nonEmpty(fromSettings.ANTHROPIC_AUTH_TOKEN)
  if (!baseUrl || !token || !URL.canParse(baseUrl)) return null
  if (new URL(baseUrl).hostname === 'api.anthropic.com') return null
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token }
}

const keyInfo = z.object({
  info: z.object({
    spend: z.number().nullish(),
    max_budget: z.number().nullish(),
    budget_reset_at: z.string().nullish(),
    budget_duration: z.string().nullish(),
    team_id: z.string().nullish(),
    metadata: z.object({ email: z.string().nullish() }).nullish(),
  }),
})

const teamInfo = z.object({
  team_info: z.object({
    budget_reset_at: z.string().nullish(),
    budget_duration: z.string().nullish(),
    members_with_roles: z.array(z.object({ user_id: z.string().nullish(), user_email: z.string().nullish() })).nullish(),
  }),
  team_memberships: z
    .array(
      z.object({
        user_id: z.string().nullish(),
        litellm_budget_table: z.object({ max_budget: z.number().nullish() }).nullish(),
      }),
    )
    .nullish(),
})

type FetchJson = (url: string, token: string) => Promise<unknown>

async function fetchJson(url: string, token: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`LLM proxy answered ${response.status} for ${new URL(url).pathname}`)
  return response.json()
}

/**
 * A key in a LiteLLM team has a null `max_budget`. Its real cap is the
 * member's `max_budget_in_team`, which only `/team/info` carries, keyed by
 * user id. Per-member spend there stays at 0, so the key's own spend is paired
 * with that cap.
 */
async function teamMemberCap(
  credentials: ProxyCredentials,
  teamId: string,
  email: string | null | undefined,
  get: FetchJson,
): Promise<Omit<ProxyBudget, 'spend'> | null> {
  if (!email) return null
  const team = teamInfo.parse(
    await get(`${credentials.baseUrl}/team/info?team_id=${encodeURIComponent(teamId)}`, credentials.token),
  )
  const userId = team.team_info.members_with_roles?.find((member) => member.user_email === email)?.user_id
  if (!userId) return null
  const maxBudget = team.team_memberships?.find((entry) => entry.user_id === userId)?.litellm_budget_table?.max_budget
  if (maxBudget == null) return null
  return {
    maxBudget,
    resetsAt: team.team_info.budget_reset_at ?? null,
    budgetDuration: team.team_info.budget_duration ?? null,
  }
}

export async function readProxyBudget(credentials: ProxyCredentials, get: FetchJson = fetchJson): Promise<ProxyBudget> {
  const { info } = keyInfo.parse(await get(`${credentials.baseUrl}/key/info`, credentials.token))
  const ownBudget: ProxyBudget = {
    spend: info.spend ?? 0,
    maxBudget: info.max_budget ?? null,
    resetsAt: info.budget_reset_at ?? null,
    budgetDuration: info.budget_duration ?? null,
  }
  if (!info.team_id) return ownBudget
  const cap = await teamMemberCap(credentials, info.team_id, info.metadata?.email, get).catch(() => null)
  return cap ? { spend: ownBudget.spend, ...cap } : { ...ownBudget, maxBudget: null }
}

export function createProxyBudgetLoader(env: Env = process.env, get: FetchJson = fetchJson) {
  const settingsPath = join(resolveClaudeConfigDir(env), 'settings.json')
  return async (): Promise<ProxyBudget | null> => {
    const settingsJson = await readFile(settingsPath, 'utf8').catch(() => null)
    const credentials = parseProxyCredentials(env, settingsJson)
    return credentials ? readProxyBudget(credentials, get) : null
  }
}

export interface ProxyBudgetCacheDependencies {
  load(): Promise<ProxyBudget | null>
  now(): number
  onError?(message: string, error: unknown): void
}

/** A dashboard read never waits on the proxy, so a slow or down proxy cannot stall the page. */
export function createProxyBudgetCache(dependencies: ProxyBudgetCacheDependencies) {
  let cached: { budget: ProxyBudget | null; loadedAt: number } | null = null
  let inFlight: Promise<void> | null = null

  function reload(): void {
    inFlight ??= dependencies
      .load()
      .then(
        (budget) => {
          cached = { budget, loadedAt: dependencies.now() }
        },
        (error) => {
          dependencies.onError?.('failed to read the LLM proxy budget', error)
          cached = { budget: cached?.budget ?? null, loadedAt: dependencies.now() }
        },
      )
      .finally(() => {
        inFlight = null
      })
  }

  return {
    current(): ProxyBudget | null {
      if (!cached || dependencies.now() - cached.loadedAt >= PROXY_BUDGET_TTL_MS) reload()
      return cached?.budget ?? null
    },
  }
}
