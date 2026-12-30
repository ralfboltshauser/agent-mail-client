import { useState } from 'react'
import { runOrganise } from '@/components/organise'
import { replicaStoreFor } from '@/data/replica-store'
import { useReplicaSelector } from '@/hooks/use-amc'
import { getAmc } from '@/lib/amc'
import type { MailboxThreadQuery } from './mailbox-queries'

interface Removal {
  id: string
  // Keep the row hidden until a list read has caught up with enqueue, even
  // when Undo or a provider rejection has already put it back in the Inbox.
  acceptedAt?: object
}

export function useInboxTrash(query: MailboxThreadQuery | null) {
  const [pending, setPending] = useState<Removal[]>([])
  const [scope, setScope] = useState(query?.key)
  if (scope !== query?.key) {
    setScope(query?.key)
    setPending([])
  }
  const snapshot = useReplicaSelector(pending.length ? query : null, (value) => value)
  const remaining = pending.filter(
    ({ id, acceptedAt }) =>
      !acceptedAt ||
      (snapshot.data?.summaries.has(id) &&
        (snapshot === acceptedAt ||
          snapshot.state === 'cached+refreshing' ||
          snapshot.state === 'cached+error')),
  )
  if (remaining.length !== pending.length) setPending(remaining)

  const trash = async (id: string) => {
    if (!query) return
    const item = { id }
    setPending((items) => [...items, item])
    const store = replicaStoreFor(getAmc())
    const accepted = await runOrganise(
      { kind: 'trash', threadId: id, value: true },
      'Moved to Trash',
    )
    const acceptedAt = store.getQuery(query)
    setPending((items) =>
      accepted
        ? items.map((entry) => (entry === item ? { id, acceptedAt } : entry))
        : items.filter((entry) => entry !== item),
    )
  }
  return { pending, trash }
}
