import { SquarePen } from 'lucide-react'
import { createPortal } from 'react-dom'
import { Composer } from '@/components/composer'
import { HandoffDialog } from '@/components/handoff-dialog'
import { Button } from '@/components/ui/button'
import { useReplicaSelector } from '@/hooks/use-amc'
import { accountsQuery } from './mailbox-queries'
import type { useMailCompose } from './use-mail-compose'

export function ComposeOverlays({
  compose,
  inlineHost,
  inlineVisible,
}: {
  compose: ReturnType<typeof useMailCompose>
  inlineHost: HTMLElement
  inlineVisible: boolean
}) {
  const {
    draft,
    inlineThreadId,
    openingComposer,
    composerFocus,
    setDraft,
    handoffThread,
    setHandoffThread,
    minimised,
    setMinimised,
    openDraft,
    queued,
  } = compose
  const accounts = useReplicaSelector(
    draft ? accountsQuery() : null,
    ({ data }) => data,
    (left, right) =>
      left === right ||
      (left !== undefined &&
        right !== undefined &&
        left.length === right.length &&
        left.every(
          (account, index) =>
            account.id === right[index].id && account.address === right[index].address,
        )),
  )
  const editor = draft && (
    <Composer
      key={draft.id}
      ref={composerFocus}
      draft={draft}
      presentation={
        inlineThreadId ? { visible: inlineVisible, switching: openingComposer } : undefined
      }
      accounts={accounts ?? []}
      onQueued={queued}
      onDiscarded={() => setDraft(null)}
      onKept={setDraft}
      onMinimise={(subject) => {
        setMinimised({ id: draft.id, subject })
        setDraft(null)
      }}
    />
  )
  return (
    <>
      {minimised && !draft && (
        <Button
          className="fixed right-4 bottom-4 z-20 max-w-64 shadow-md"
          variant="secondary"
          onClick={() => void openDraft(minimised.id)}
        >
          <SquarePen /> <span className="truncate">{minimised.subject || 'Resume draft'}</span>
        </Button>
      )}
      {handoffThread && (
        <HandoffDialog
          threadId={handoffThread}
          onClose={() => setHandoffThread(null)}
          onDraft={(next) => {
            setHandoffThread(null)
            setMinimised(null)
            setDraft(next)
          }}
        />
      )}
      {inlineThreadId && editor ? createPortal(editor, inlineHost) : editor}
    </>
  )
}
