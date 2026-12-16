import { authStatusArgs, searchArgs, viewArgs, type AcliRunner } from './acli'
import { AcliError, classifyFailure } from './acliErrors'
import type { SqlDatabase } from './database'
import { errorMessage } from './errorMessage'
import type { Filter } from './filterFields'
import { effectiveJql } from './filterJql'
import {
  fieldValues,
  InvalidKeyError,
  isTicketKey,
  parseSearch,
  parseSiteUrl,
  parseView,
  TICKET_LIMIT,
  type SearchIssue,
  type Ticket,
  type TicketDetail,
} from './tickets'
import { TabNotFoundError, type Tab, type TabList, type TabStore, type TabValues } from './tabs'

export const VIEW_CACHE_MS = 5 * 60_000
const PARALLEL_VIEWS = 4

export type Health = 'ok' | 'missing' | 'loggedOut'

export interface TabSnapshot extends Tab, TabValues {
  tickets: Ticket[]
  refreshedAt: number | null
  error: string | null
  limitReached: boolean
}

interface SearchResult {
  issues: SearchIssue[]
  limitReached: boolean
}

export interface TicketSnapshot {
  tabs: TabSnapshot[]
  health: Health
  refreshing: boolean
}

export interface TabInput {
  id?: number
  name: string
  jql: string
}

export interface FiltersInput {
  id: number
  filters: Filter[]
}

export interface TicketService {
  snapshot(): TicketSnapshot
  refresh(signal?: AbortSignal): Promise<TicketSnapshot>
  saveTab(input: TabInput): Promise<TicketSnapshot>
  setFilters(input: FiltersInput): Promise<TicketSnapshot>
  deleteTab(id: number): TicketSnapshot
  allTickets(): Ticket[]
  ticket(key: string): Promise<TicketDetail>
}

export function createTicketService(options: {
  db: SqlDatabase
  tabs: TabStore
  acli: AcliRunner
  now(): number
  onHealth?(health: Health, message: string | null): void
}): TicketService {
  const { db, tabs, acli, now, onHealth } = options
  let running: Promise<TicketSnapshot> | null = null
  let siteUrl: Promise<string | undefined> | null = null
  let reportedHealth: Health = 'ok'
  const viewCache = new Map<string, { at: number; result: Promise<TicketDetail> }>()

  const readHealth = (): Health => {
    const [row] = db.prepare('SELECT health FROM refresh_state WHERE id = 1').all() as { health: Health }[]
    return row?.health ?? 'ok'
  }

  const writeHealth = (health: Health) => {
    db.prepare(
      `INSERT INTO refresh_state (id, refreshed_at, error, health, limit_reached) VALUES (1, NULL, NULL, ?, 0)
       ON CONFLICT (id) DO UPDATE SET health = excluded.health`,
    ).run(health)
  }

  const snapshot = (): TicketSnapshot => ({
    tabs: tabs.list().map((tab) => ({ ...tab, tickets: tabs.tickets(tab.id), ...tabs.state(tab.id) })),
    health: readHealth(),
    refreshing: running !== null,
  })

  const resolveSiteUrl = (signal?: AbortSignal): Promise<string | undefined> => {
    siteUrl ??= acli.run(authStatusArgs(), signal).then((result) => {
      const site = classifyFailure(result, 'auth') ? undefined : parseSiteUrl(result.stdout)
      if (!site) siteUrl = null
      return site
    })
    return siteUrl
  }

  const setHealth = (health: Health, message: string | null) => {
    if (health === 'loggedOut') siteUrl = null
    writeHealth(health)
    if (health !== reportedHealth) onHealth?.(health, message)
    reportedHealth = health
  }

  const searchAndTrackHealth = async (jql: string, signal?: AbortSignal): Promise<SearchResult> => {
    try {
      const result = await search(jql, signal)
      setHealth('ok', null)
      return result
    } catch (error) {
      const failedHealth = healthOf(error)
      if (failedHealth) setHealth(failedHealth, errorMessage(error))
      throw error
    }
  }

  const search = async (jql: string, signal?: AbortSignal): Promise<SearchResult> => {
    const result = await acli.run(searchArgs(jql, TICKET_LIMIT + 1), signal)
    signal?.throwIfAborted()
    const failure = classifyFailure(result, 'search')
    if (failure) throw failure
    const found = parseSearch(result.stdout, await resolveSiteUrl(signal))
    return { issues: found.slice(0, TICKET_LIMIT), limitReached: found.length > TICKET_LIMIT }
  }

  const listOf = (result: SearchResult, values: TabValues): TabList => ({
    tickets: result.issues.map((issue) => issue.ticket),
    limitReached: result.limitReached,
    refreshedAt: now(),
    values,
  })

  const valuesOf = (base: SearchResult): TabValues => ({ fieldValues: fieldValues(base.issues), valuesLimitReached: base.limitReached })

  const withFixVersions = (found: Ticket[], signal?: AbortSignal): Promise<Ticket[]> =>
    mapWithLimit(found, PARALLEL_VIEWS, async (entry) => {
      if (signal?.aborted) return entry
      try {
        return { ...entry, fixVersions: (await ticket(entry.key)).fixVersions }
      } catch {
        return entry
      }
    })

  const searchTab = async (
    { jql, filters }: Pick<Tab, 'jql' | 'filters'>,
    { knownValues, signal }: { knownValues?: TabValues; signal?: AbortSignal },
  ): Promise<TabList> => {
    if (filters.length === 0) {
      const base = await searchAndTrackHealth(jql, signal)
      return listOf(base, valuesOf(base))
    }
    const values = knownValues ?? valuesOf(await searchAndTrackHealth(jql, signal))
    return listOf(await searchAndTrackHealth(effectiveJql(jql, filters), signal), values)
  }

  const readTab = async (
    tab: Pick<Tab, 'jql' | 'filters'>,
    options: { knownValues?: TabValues; signal?: AbortSignal } = {},
  ): Promise<TabList> => {
    const list = await searchTab(tab, options)
    return { ...list, tickets: await withFixVersions(list.tickets, options.signal) }
  }

  const refreshNow = async (signal?: AbortSignal): Promise<TicketSnapshot> => {
    for (const tab of tabs.list()) {
      try {
        const list = await readTab(tab, { signal })
        signal?.throwIfAborted()
        tabs.recordList(tab, list)
      } catch (error) {
        if (signal?.aborted) break
        tabs.recordError(tab, errorMessage(error))
        if (healthOf(error)) break
      }
    }
    return snapshot()
  }

  const viewNow = async (key: string): Promise<TicketDetail> => {
    const result = await acli.run(viewArgs(key))
    const failure = classifyFailure(result, 'view')
    if (failure) throw failure
    return parseView(result.stdout, await resolveSiteUrl())
  }

  const ticket = (key: string): Promise<TicketDetail> => {
    if (!isTicketKey(key)) return Promise.reject(new InvalidKeyError(key))
    const cached = viewCache.get(key)
    if (cached && now() - cached.at < VIEW_CACHE_MS) return cached.result
    const result = viewNow(key)
    viewCache.set(key, { at: now(), result })
    result.catch(() => viewCache.delete(key))
    return result
  }

  return {
    snapshot,
    refresh(signal) {
      running ??= refreshNow(signal).finally(() => {
        running = null
      })
      return running
    },
    async saveTab({ id, name, jql }) {
      if (id === undefined) {
        tabs.insert(name, jql, await readTab({ jql, filters: [] }))
        return snapshot()
      }
      const existing = tabs.get(id)
      if (!existing) throw new TabNotFoundError(id)
      tabs.update(existing, name, jql, jql === existing.jql ? undefined : await readTab({ ...existing, jql }))
      return snapshot()
    },
    async setFilters({ id, filters }) {
      const existing = tabs.get(id)
      if (!existing) throw new TabNotFoundError(id)
      tabs.setFilters(existing, filters, await readTab({ jql: existing.jql, filters }, { knownValues: tabs.state(id) }))
      return snapshot()
    },
    deleteTab(id) {
      tabs.delete(id)
      return snapshot()
    },
    allTickets: () => tabs.allTickets(),
    ticket,
  }
}

async function mapWithLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

function healthOf(error: unknown): Health | null {
  if (error instanceof AcliError && (error.kind === 'missing' || error.kind === 'loggedOut')) return error.kind
  return null
}
