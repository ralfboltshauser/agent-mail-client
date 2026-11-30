import { TriangleAlert } from 'lucide-react'
import { useSyncField } from '@/hooks/use-amc'
import type { SyncStatus } from '../../../shared/api'

function syncInterrupted(status: SyncStatus | null) {
  if (!status || status.phase === 'paused') return false
  return status.phase === 'offline' || status.phase === 'error' || Boolean(status.failure)
}

export function SyncAlert() {
  const interrupted = useSyncField(syncInterrupted)
  if (!interrupted) return null
  return (
    <div
      role="alert"
      className="flex shrink-0 items-center gap-3 border-b bg-muted px-4 py-3 text-sm"
    >
      <TriangleAlert aria-hidden className="size-5 shrink-0 text-destructive" />
      <div>
        <p className="font-semibold">Mail sync interrupted</p>
        <p className="text-muted-foreground">New mail may be missing until AMC reconnects.</p>
      </div>
    </div>
  )
}
