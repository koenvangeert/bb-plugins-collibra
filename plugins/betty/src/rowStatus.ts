import type { PluginComposerThreadRowStatus } from '@get-bb/plugin-sdk/app'
import type { RunStatus } from './runChip'
import type { WatchedRun } from './runWatcher'

const ROW_STATUS: Record<RunStatus, PluginComposerThreadRowStatus | null> = {
  running: { icon: 'Workflow', label: 'BETTY run in progress', tone: 'running' },
  needs_decision: { icon: 'Hand', label: 'BETTY run needs a decision', tone: 'error' },
  succeeded: null,
  failed: null,
  cancelled: null,
  unknown: null,
}

export function rowStatuses(runs: readonly WatchedRun[]): Map<string, PluginComposerThreadRowStatus> {
  return new Map(
    runs.flatMap(({ threadId, status }) => {
      const rowStatus = ROW_STATUS[status]
      return rowStatus ? [[threadId, rowStatus] as const] : []
    }),
  )
}
