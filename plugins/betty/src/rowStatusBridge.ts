import type { PluginComposerThreadRowStatus, PluginContentScriptContext } from '@get-bb/plugin-sdk/app'

export type ThreadRowStatusSetter = NonNullable<PluginContentScriptContext['experimental_setThreadRowStatus']>

export type RowStatusBridge = {
  attachSetter: (setter: ThreadRowStatusSetter) => () => void
  update: (next: ReadonlyMap<string, PluginComposerThreadRowStatus>) => void
}

const sameStatus = (left: PluginComposerThreadRowStatus | undefined, right: PluginComposerThreadRowStatus) =>
  left !== undefined && left.icon === right.icon && left.label === right.label && left.tone === right.tone

export function createRowStatusBridge(): RowStatusBridge {
  let setter: ThreadRowStatusSetter | undefined
  let desired: ReadonlyMap<string, PluginComposerThreadRowStatus> = new Map()
  const applied = new Map<string, PluginComposerThreadRowStatus>()

  const clearOn = (target: ThreadRowStatusSetter) => {
    for (const threadId of applied.keys()) target(threadId, null)
    applied.clear()
  }

  const sync = () => {
    if (!setter) return
    for (const threadId of applied.keys()) {
      if (desired.has(threadId)) continue
      setter(threadId, null)
      applied.delete(threadId)
    }
    for (const [threadId, status] of desired) {
      if (sameStatus(applied.get(threadId), status)) continue
      setter(threadId, status)
      applied.set(threadId, status)
    }
  }

  return {
    attachSetter(next) {
      if (setter && setter !== next) clearOn(setter)
      setter = next
      sync()
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        if (setter !== next) return
        clearOn(next)
        setter = undefined
      }
    },
    update(next) {
      desired = new Map(next)
      sync()
    },
  }
}
