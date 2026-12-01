import type { InboxSender } from '@amc/protocol'
import { recordCaughtFailure } from '@/lib/failure'
import type { AmcApi, SmartInboxApi } from '../../../../shared/api'
import {
  type Candidate,
  cardKey,
  type PreparedPreview,
  type Preview,
  type ReviewAction,
} from './model'

export async function lookupCandidate(
  smart: SmartInboxApi,
  id: Candidate['id'],
  history: ReviewAction[],
) {
  const omit =
    id.kind === 'sender'
      ? history
          .filter(
            (entry) =>
              cardKey(entry.card) === cardKey(id) &&
              ['organise', 'bucket', 'reply', 'filter'].includes(entry.decision.kind) &&
              ['pending', 'applied'].includes(entry.status) &&
              entry.undo?.status !== 'applied',
          )
          .map(({ threadId }) => threadId)
      : []
  const page = await smart.triageQueue({
    ...(id.kind === 'sender'
      ? { accountId: id.accountId, senderAddress: id.address }
      : { threadId: id.threadId }),
    limit: 1,
    ...(omit.length ? { omitThreads: JSON.stringify([...new Set(omit)].slice(-100)) } : {}),
  })
  if (!page.reviewLookup) throw new Error('Update the Engine to use desktop triage review.')
  return page.cards.find(
    (item) => cardKey(item.id) === cardKey(id) && !omit.includes(item.threadId),
  )
}

export async function loadPreview(
  api: AmcApi,
  smart: SmartInboxApi,
  id: Candidate['id'],
  history: ReviewAction[],
) {
  const candidate = await lookupCandidate(smart, id, history)
  if (!candidate) return null
  const detail = await api.thread(candidate.threadId)
  const message = detail?.messages.find(({ id }) => id === candidate.messageId)
  if (!detail || detail.thread.accountId !== candidate.accountId || !message) {
    throw new Error('This review card is waiting for the local mail replica. Retry after sync.')
  }
  const latest = detail.messages
    .filter((item) => !item.labelIds.includes(`${candidate.accountId}:DRAFT`))
    .at(-1)
  return {
    ...candidate,
    detail,
    sender: reviewSender(candidate, detail.thread.inboxSender),
    replyTargetId: latest && (latest.from?.address || latest.replyTo.length) ? latest.id : null,
  } satisfies Preview
}

export async function loadPreparedPreview(
  api: AmcApi,
  smart: SmartInboxApi,
  id: Candidate['id'],
  history: ReviewAction[],
): Promise<PreparedPreview | null> {
  const preview = await loadPreview(api, smart, id, history)
  if (!preview) return null
  const message = preview.detail.messages.find((item) => item.id === preview.messageId)
  if (!message) return null

  const unavailable = (error: unknown) => {
    recordCaughtFailure(error)
    return null
  }
  const html = message.hasHtml ? await api.messageHtml(message.id).catch(unavailable) : null
  const text =
    message.bodyText ?? (html ? null : await api.messageText(message.id).catch(unavailable))
  return { ...preview, preparedBody: { html, text } }
}

export function reviewSender(card: Candidate, sender: InboxSender | undefined) {
  if (
    sender?.accountId !== card.accountId ||
    sender.messageId !== card.messageId ||
    sender.status === 'unresolved' ||
    (card.id.kind === 'sender' && sender.address !== card.id.address)
  )
    return null
  return sender
}
