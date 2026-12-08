import { useEffect, useMemo, useRef, useState } from 'react'
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  useBbNavigate,
  type ExperimentalThreadActionTabProps,
  type PluginThreadHeaderActionProps,
} from '@get-bb/plugin-sdk/app'
import { rpcContract } from './src/rpc'
import { rowStatuses } from './src/rowStatus'
import { createRowStatusBridge, type RowStatusBridge } from './src/rowStatusBridge'
import { chipLabel, chipProgress } from './src/runChip'
import { OUTCOME_STYLE } from './src/runs/board'
import { RunDetail } from './src/ui/RunDetail'
import { RunsPage } from './src/ui/RunsPage'
import { SignInGate } from './src/ui/SignInGate'

const RUN_TAB = 'betty-run'
const POLL_MS = 30_000

function usePoll(refetch: () => unknown) {
  const latest = useRef(refetch)
  latest.current = refetch
  useEffect(() => {
    const poll = setInterval(() => void latest.current(), POLL_MS)
    return () => clearInterval(poll)
  }, [])
}

function useThreadRun(threadId: string) {
  const query = experimental_useRpcQuery({ contract: rpcContract, method: 'threadRun', input: { threadId } })
  usePoll(query.refetch)
  return query
}

function ThreadRowStatusObserver({ bridge }: { bridge: RowStatusBridge }) {
  const { data, refetch } = experimental_useRpcQuery({ contract: rpcContract, method: 'activeThreadRuns', input: null })
  usePoll(refetch)
  const statuses = useMemo(() => rowStatuses(data ?? []), [data])
  useEffect(() => bridge.update(statuses), [bridge, statuses])
  useEffect(() => () => bridge.update(new Map()), [bridge])
  return null
}

function ThreadRunHeader({ threadId, isCompactViewport }: PluginThreadHeaderActionProps) {
  const { data: run } = useThreadRun(threadId)
  const start = experimental_useRpcMutation({ contract: rpcContract, method: 'startRun' })
  const [sent, setSent] = useState(false)
  const navigate = useBbNavigate()
  if (!run) return null

  if (run.kind === 'linked') {
    return (
      <button
        type="button"
        title={chipLabel(run.chip)}
        aria-label={chipLabel(run.chip)}
        className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs tabular-nums hover:bg-accent"
        onClick={() => navigate.openThreadPanel({ actionId: RUN_TAB })}
      >
        <Icon name="Workflow" className="size-3.5" aria-hidden />
        <span className={`size-2 rounded-full ${OUTCOME_STYLE[run.chip?.status ?? 'unknown'].fill}`} />
        {run.chip && !isCompactViewport && chipProgress(run.chip)}
      </button>
    )
  }

  return (
    <button
      type="button"
      className={`h-7 rounded-md px-2 text-xs hover:bg-accent disabled:opacity-50 ${start.error ? 'text-destructive' : ''}`}
      title={start.error?.message}
      disabled={start.isPending || sent}
      onClick={() => start.mutate({ threadId }).then(() => setSent(true), () => {})}
    >
      {run.ticketKey && !isCompactViewport ? `Run with BETTY · ${run.ticketKey}` : 'Run with BETTY'}
    </button>
  )
}

function ThreadRunPanel({ threadId }: ExperimentalThreadActionTabProps) {
  const { data: run } = useThreadRun(threadId)
  return (
    <SignInGate>
      {run?.kind === 'none' && <p className="text-sm text-muted-foreground">No BETTY run for this thread yet.</p>}
      {run?.kind === 'linked' && <RunDetail runId={run.runId} compact />}
    </SignInGate>
  )
}

export default definePluginApp((app) => {
  const bridge = createRowStatusBridge()
  app.contentScripts.register({
    id: 'thread-row-status',
    mount({ experimental_setThreadRowStatus, signal }) {
      if (signal.aborted || !experimental_setThreadRowStatus) return
      const dispose = bridge.attachSetter(experimental_setThreadRowStatus)
      signal.addEventListener('abort', dispose, { once: true })
      return () => {
        signal.removeEventListener('abort', dispose)
        dispose()
      }
    },
  })
  app.slots.experimental_appOverlay({ id: 'thread-row-status', component: () => <ThreadRowStatusObserver bridge={bridge} /> })
  app.slots.navPanel({ id: 'runs', title: 'BETTY', icon: 'Workflow', path: 'runs', component: RunsPage })
  app.slots.experimental_tab({
    context: { kind: 'thread' },
    availability: 'action',
    id: RUN_TAB,
    title: 'BETTY run',
    icon: 'Workflow',
    layout: 'padded',
    component: ThreadRunPanel,
    run: ({ openPanel }) => {
      openPanel()
    },
  })
  app.slots.experimental_threadHeaderAction({
    id: 'betty-run-chip',
    title: 'BETTY run',
    component: ThreadRunHeader,
  })
})
