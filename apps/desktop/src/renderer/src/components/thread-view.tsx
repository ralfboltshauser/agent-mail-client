import { Bucket, SNOOZED_LABEL } from '@amc/protocol'
import { CircleAlert, MailOpen, Star } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { threadBucketKey, useBucketName } from '@/data/buckets'
import { ThreadMessages } from '@/features/thread-reader/thread-messages'
import { TriageBadge } from '@/features/triage-colors/triage-badge'
import { fullDate } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { ThreadWithMessages } from '../../../shared/api'
import { MailLoading, MailState } from './mail-state'
import { Button } from './ui/button'
import { Kbd } from './ui/kbd'

interface Props {
  data: ThreadWithMessages | null
  loading?: boolean
  unavailable?: boolean
  onRetry?: () => void
  snoozeEnabled: boolean
  labelNames: Map<string, string>
  scrollRef?: React.RefObject<HTMLDivElement | null>
  expanded?: boolean
  onEditDraft?: (messageId: string, imapRevision?: string) => void
  onOpenEngineDraft?: (id: string) => void
  draftEditingDisabled?: boolean
}

const HIDDEN_LABELS = /:(INBOX|UNREAD|STARRED|IMPORTANT|SENT|DRAFT|CATEGORY_\w+)$/
const STRUCTURED_REASON = /^Context: ([^|\r\n]+)(?: \| Action: ([^|\r\n]+))?$/
const NEXT_STEP_LABEL: Record<Bucket, string | null> = {
  Reply: 'Action',
  Action: 'Action',
  'Follow-up': 'Next step',
  Update: null,
  Later: null,
  'When I have time': null,
  Newsletters: null,
}

function BucketCard({ bucket, reason }: { bucket: string; reason: string }) {
  const match = STRUCTURED_REASON.exec(reason)
  const context = match?.[1]?.trim()
  const action = match?.[2]?.trim()
  const structured = context && (match?.[2] === undefined || action)
  const builtin = Bucket.safeParse(bucket)
  const nextStepLabel = builtin.success ? NEXT_STEP_LABEL[builtin.data] : null

  return (
    <div className="mb-5 space-y-3 rounded-md bg-muted/65 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-semibold text-muted-foreground">Triage</span>
        <TriageBadge bucket={bucket} className="text-accent-foreground">
          {bucket}
        </TriageBadge>
      </div>
      {structured && nextStepLabel ? (
        <dl className="space-y-3 select-text wrap-anywhere text-sm leading-relaxed">
          <div>
            <dt className="text-xs font-semibold text-muted-foreground">Context</dt>
            <dd className="mt-0.5">{context}</dd>
          </div>
          {action ? (
            <div>
              <dt className="text-xs font-semibold text-muted-foreground">{nextStepLabel}</dt>
              <dd className="mt-0.5 font-medium">{action}</dd>
            </div>
          ) : null}
        </dl>
      ) : (
        <p className="select-text wrap-anywhere text-sm leading-relaxed">
          {structured ? context : reason}
        </p>
      )}
    </div>
  )
}

export function ThreadView({
  data,
  loading,
  unavailable,
  onRetry,
  snoozeEnabled,
  labelNames,
  scrollRef,
  expanded = false,
  onEditDraft,
  onOpenEngineDraft,
  draftEditingDisabled,
}: Props) {
  const bucketName = useBucketName(threadBucketKey(data?.thread))
  if (!data && unavailable) {
    return (
      <MailState icon={CircleAlert} title="Could not open this thread" error>
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </MailState>
    )
  }
  if (!data) {
    return loading ? (
      <MailLoading label="Loading thread" />
    ) : (
      <MailState icon={MailOpen} title="No thread selected">
        Use <Kbd>J</Kbd> and <Kbd>K</Kbd> to move through mail.
      </MailState>
    )
  }
  const { thread, messages } = data
  const snoozedUntil = snoozeEnabled ? thread.snoozedUntil : null
  const labels = thread.labelIds
    .filter((id) => !HIDDEN_LABELS.test(id) && id !== `${thread.accountId}:${SNOOZED_LABEL}`)
    .map((id) => labelNames.get(id) ?? id.split(':').pop() ?? id)

  return (
    <div
      ref={scrollRef}
      tabIndex={expanded ? -1 : undefined}
      className="h-full overflow-y-auto outline-none"
    >
      <div className={cn('mx-auto max-w-[48rem] px-6 pb-16 xl:px-8', expanded ? 'pt-12' : 'pt-7')}>
        <div className={cn('flex items-start gap-3', expanded ? 'mb-5' : 'mb-3')}>
          <h1
            className={cn(
              'min-w-0 flex-1 select-text wrap-anywhere font-semibold leading-tight tracking-[-0.035em]',
              expanded ? 'text-[32px]' : 'text-[24px]',
            )}
          >
            {thread.subject || '(no subject)'}
          </h1>
          {thread.starred && <Star className="mt-1.5 size-4 shrink-0 fill-current text-star" />}
        </div>
        {(labels.length > 0 || thread.muted || snoozedUntil) && (
          <div className="mb-4 flex flex-wrap gap-1.5">
            {thread.muted && <Badge variant="secondary">Muted</Badge>}
            {snoozedUntil && (
              <Badge variant="secondary">Snoozed until {fullDate(snoozedUntil)}</Badge>
            )}
            {labels.map((l) => (
              <Badge key={l} variant="secondary" className="font-normal">
                {l}
              </Badge>
            ))}
          </div>
        )}
        {bucketName && (
          <BucketCard
            bucket={bucketName}
            reason={(thread.bucketAssignment ?? thread.bucket)?.reason ?? ''}
          />
        )}
        <div className="space-y-2.5">
          <ThreadMessages
            key={JSON.stringify([thread.accountId, thread.id])}
            messages={messages}
            onEditDraft={onEditDraft}
            draftEditingDisabled={draftEditingDisabled}
          />
          {onOpenEngineDraft &&
            data.drafts
              .filter((draft) => draft.engineOnly)
              .map((draft) => (
                <div
                  key={draft.id}
                  className="flex items-center gap-3 rounded-lg border border-dashed px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <span className="text-sm font-medium">{draft.subject || 'Draft reply'}</span>
                    <p className="truncate text-xs text-muted-foreground">
                      {fullDate(draft.updatedAt)}
                      {draft.body.trim() && ` · ${draft.body.trim()}`}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-disabled={draftEditingDisabled || undefined}
                    onClick={() => {
                      if (!draftEditingDisabled) onOpenEngineDraft(draft.id)
                    }}
                  >
                    Edit saved draft
                  </Button>
                </div>
              ))}
        </div>
      </div>
    </div>
  )
}
