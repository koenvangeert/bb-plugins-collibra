import { createFakePluginHost, type FakePluginHost } from '@get-bb/plugin-sdk/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPlugin } from '../server'
import { createFakeBetty } from './auth/fakeBetty'
import { createFakePesto } from './pesto/fakePesto'
import type { NodeStatus } from './pesto/types'

const THREAD = 'thread-1'
const RUN = 'run-1'

function createFakeThreads() {
  const sent: { threadId: string; text: string }[] = []
  const behavior: { sendFails: boolean; beforeNextSend?: () => Promise<unknown> } = { sendFails: false }
  const sdk = {
    threads: {
      getPluginMetadata: async () => ({}),
      updatePluginMetadata: async () => ({}),
      send: async ({ threadId, input }: { threadId: string; input: { type: string; text?: string }[] }) => {
        const hook = behavior.beforeNextSend
        behavior.beforeNextSend = undefined
        await hook?.()
        if (behavior.sendFails) throw new Error('thread is gone')
        sent.push({ threadId, text: input.map((part) => part.text ?? '').join('') })
        return {}
      },
    },
    plugins: { reload: async () => ({ ok: true }) },
  }
  return { sdk, sent, behavior }
}

async function start() {
  const betty = createFakeBetty()
  const runs = new Map<string, NodeStatus[]>()
  const beforeNextStatus = new Map<string, () => Promise<unknown>>()
  const pesto = createFakePesto({
    tools: {
      pesto_dag_status: async ({ run_id }) => {
        const hook = beforeNextStatus.get(String(run_id))
        beforeNextStatus.delete(String(run_id))
        await hook?.()
        const statuses = runs.get(String(run_id))
        if (!statuses) return { text: `run ${String(run_id)} not found`, isError: true }
        const nodes = statuses.map((status, index) => ({ task_id: `t${index}`, name: `n${index}`, executor: 'agent', status }))
        return { text: JSON.stringify({ run_id, total_cost_usd: 1, nodes }) }
      },
    },
  })
  const fetch: typeof globalThis.fetch = (input, init) =>
    new URL(String(input)).pathname === '/mcp' ? pesto.fetch(input, init) : betty.fetch(input, init)
  const threads = createFakeThreads()
  const first = createFakePluginHost({ pluginId: 'betty', settings: { baseUrl: betty.base }, sdk: threads.sdk })
  await createPlugin({ fetch })(first.bb)
  const { url } = (await first.harness.behavior.callRpc('startSignIn', null)) as { url: string }
  await first.harness.behavior.fetchHttp('GET', `/oauth/callback?${new URLSearchParams(betty.approve(url))}`)
  await vi.advanceTimersByTimeAsync(0)
  let host = first
  const restart = async () => (host = await host.harness.lifecycle.reload(createPlugin({ fetch })))
  await restart()
  const statusCalls = () => pesto.toolCalls().filter((call) => call.body?.params?.name === 'pesto_dag_status').length
  const onNextStatus = (runId: string, hook: () => Promise<unknown>) => beforeNextStatus.set(runId, hook)
  return { host: () => host, restart, runs, threads, betty, statusCalls, onNextStatus }
}

const link = (host: FakePluginHost, runId = RUN, threadId = THREAD) =>
  host.harness.behavior.callAgentTool('betty_link_run', { runId }, { threadId })

async function watch(host: FakePluginHost) {
  const service = host.harness.behavior.runService('run-watcher')
  await vi.advanceTimersByTimeAsync(0)
  return service
}

const nextTick = () => vi.advanceTimersByTimeAsync(30_000)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('run watcher', () => {
  it('tells the linked thread once when the run needs a decision', async () => {
    const { host, runs, threads } = await start()
    runs.set(RUN, ['succeeded', 'running'])
    await link(host())
    await watch(host())

    runs.set(RUN, ['succeeded', 'suspended'])
    await nextTick()
    await nextTick()

    expect(threads.sent).toEqual([{ threadId: THREAD, text: `BETTY run \`${RUN}\` needs a decision. Call betty_status for the details.` }])
  })

  it.each([
    [['succeeded', 'succeeded'], 'finished'],
    [['succeeded', 'failed'], 'failed'],
    [['succeeded', 'cancelled'], 'was cancelled'],
  ] as [NodeStatus[], string][])('tells the thread once when the run ends as %j and stops checking it', async (statuses, notice) => {
    const { host, runs, threads, statusCalls } = await start()
    runs.set(RUN, ['succeeded', 'running'])
    await link(host())
    await watch(host())

    runs.set(RUN, statuses)
    await nextTick()
    const callsAfterEnd = statusCalls()
    await nextTick()
    await nextTick()

    expect(threads.sent).toEqual([{ threadId: THREAD, text: `BETTY run \`${RUN}\` ${notice}. Call betty_status for the details.` }])
    expect(statusCalls()).toBe(callsAfterEnd)
  })

  it('remembers what it told the thread after a plugin reload', async () => {
    const { host, restart, runs, threads } = await start()
    runs.set(RUN, ['running'])
    await link(host())
    await watch(host())
    runs.set(RUN, ['suspended'])
    await nextTick()

    await restart()
    await watch(host())
    await nextTick()

    expect(threads.sent).toHaveLength(1)
  })

  it('says nothing when the linked run already finished', async () => {
    const { host, runs, threads, statusCalls } = await start()
    runs.set(RUN, ['succeeded'])
    await link(host())
    const callsAfterLink = statusCalls()

    await watch(host())
    await nextTick()

    expect(threads.sent).toEqual([])
    expect(statusCalls()).toBe(callsAfterLink)
  })

  it('tells the thread on the next check when sending fails', async () => {
    const { host, runs, threads } = await start()
    runs.set(RUN, ['running'])
    await link(host())
    await watch(host())
    threads.behavior.sendFails = true

    runs.set(RUN, ['failed'])
    await nextTick()
    expect(threads.sent).toEqual([])
    expect(host().harness.logEntries).toContainEqual({ level: 'warn', message: `Could not check BETTY run ${RUN}: thread is gone` })

    threads.behavior.sendFails = false
    await nextTick()
    expect(threads.sent).toEqual([{ threadId: THREAD, text: `BETTY run \`${RUN}\` failed. Call betty_status for the details.` }])
  })

  it('keeps checking the other runs when one run cannot be read', async () => {
    const { host, runs, threads } = await start()
    runs.set(RUN, ['running'])
    runs.set('run-2', ['running'])
    await link(host())
    await link(host(), 'run-2', 'thread-2')
    await watch(host())

    runs.delete(RUN)
    runs.set('run-2', ['failed'])
    await nextTick()

    expect(threads.sent).toEqual([{ threadId: 'thread-2', text: 'BETTY run `run-2` failed. Call betty_status for the details.' }])
  })

  it('tells the thread only about the run it linked last', async () => {
    const { host, runs, threads } = await start()
    runs.set(RUN, ['running'])
    runs.set('run-2', ['running'])
    await link(host())
    await link(host(), 'run-2')
    await watch(host())

    runs.set(RUN, ['failed'])
    runs.set('run-2', ['suspended'])
    await nextTick()

    expect(threads.sent).toEqual([{ threadId: THREAD, text: 'BETTY run `run-2` needs a decision. Call betty_status for the details.' }])
  })

  it('says nothing about the old run when the thread links a new run during a check', async () => {
    const { host, runs, threads, onNextStatus } = await start()
    runs.set(RUN, ['running'])
    runs.set('run-2', ['running'])
    await link(host())
    await watch(host())

    runs.set(RUN, ['failed'])
    onNextStatus(RUN, () => link(host(), 'run-2'))
    await nextTick()
    await nextTick()

    expect(threads.sent).toEqual([])
  })

  it('keeps the new run watched when the thread links it while the old run sends its message', async () => {
    const { host, runs, threads } = await start()
    runs.set(RUN, ['running'])
    runs.set('run-2', ['running'])
    await link(host())
    await watch(host())

    runs.set(RUN, ['failed'])
    threads.behavior.beforeNextSend = () => link(host(), 'run-2')
    await nextTick()
    runs.set('run-2', ['suspended'])
    await nextTick()

    expect(threads.sent).toEqual([
      { threadId: THREAD, text: `BETTY run \`${RUN}\` failed. Call betty_status for the details.` },
      { threadId: THREAD, text: 'BETTY run `run-2` needs a decision. Call betty_status for the details.' },
    ])
  })

  it('does not call BETTY when the user is not signed in', async () => {
    const { host, restart, runs, betty, statusCalls } = await start()
    runs.set(RUN, ['running'])
    await link(host())
    betty.behavior.token = 'reject-refresh'
    await vi.advanceTimersByTimeAsync(3600_000)
    await restart()
    const callsBefore = statusCalls()

    await watch(host())
    await nextTick()

    expect(statusCalls()).toBe(callsBefore)
  })

  it('stops when the host aborts it and leaves no timer behind', async () => {
    const { host, runs, statusCalls } = await start()
    runs.set(RUN, ['running'])
    await link(host())
    const timersBefore = vi.getTimerCount()
    const { controller, done } = await watch(host())

    controller.abort()
    await done
    expect(vi.getTimerCount()).toBe(timersBefore)
    const callsAfterStop = statusCalls()
    await nextTick()

    expect(statusCalls()).toBe(callsAfterStop)
  })

  it('stops on a plugin reload', async () => {
    const { host, restart, runs, statusCalls } = await start()
    runs.set(RUN, ['running'])
    await link(host())
    const { done } = await watch(host())

    await restart()
    await done
    const callsAfterReload = statusCalls()
    await nextTick()

    expect(statusCalls()).toBe(callsAfterReload)
  })
})

describe('active thread runs', () => {
  const activeThreadRuns = (host: FakePluginHost) => host.harness.behavior.callRpc('activeThreadRuns', null)
  const invalidations = (host: FakePluginHost) => host.harness.inspection.experimental_rpcInvalidations.length

  it('lists the linked runs that are still going and leaves out the finished ones', async () => {
    const { host, runs } = await start()
    runs.set(RUN, ['succeeded', 'running'])
    runs.set('run-2', ['suspended'])
    runs.set('run-3', ['succeeded'])
    await link(host())
    await link(host(), 'run-2', 'thread-2')
    await link(host(), 'run-3', 'thread-3')

    expect(await activeThreadRuns(host())).toEqual([
      { threadId: THREAD, runId: RUN, status: 'running' },
      { threadId: 'thread-2', runId: 'run-2', status: 'needs_decision' },
    ])
  })

  it('drops a run from the list once the watcher sees it finish', async () => {
    const { host, runs } = await start()
    runs.set(RUN, ['running'])
    await link(host())
    await watch(host())

    runs.set(RUN, ['succeeded'])
    await nextTick()

    expect(await activeThreadRuns(host())).toEqual([])
  })

  it('lists nothing when the user is not signed in', async () => {
    const { host, restart, runs, betty } = await start()
    runs.set(RUN, ['running'])
    await link(host())
    betty.behavior.token = 'reject-refresh'
    await vi.advanceTimersByTimeAsync(3600_000)
    await restart()

    expect(await activeThreadRuns(host())).toEqual([])
  })

  it('asks the app to read again only when a run changes status', async () => {
    const { host, runs } = await start()
    runs.set(RUN, ['running'])
    await link(host())
    await watch(host())
    const before = invalidations(host())

    await nextTick()
    expect(invalidations(host())).toBe(before)

    runs.set(RUN, ['suspended'])
    await nextTick()
    expect(invalidations(host())).toBe(before + 1)
  })
})
