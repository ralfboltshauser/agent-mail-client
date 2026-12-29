import { getAmc } from '@/lib/amc'
import type { SmartInboxApi } from '../../../../shared/api'
import { type Candidate, inboxMessageIds, type ReviewAction } from './model'
import { loadQueue } from './queue'

export async function suggestions(smart: SmartInboxApi, accountId: string | null) {
  const cards = await loadQueue(smart, accountId ?? undefined)
  return cards.filter((card) => card.suggestFilter && (!accountId || card.accountId === accountId))
}

export async function prepareBatch(smart: SmartInboxApi, accountId: string | null) {
  const api = getAmc()
  const [cards, accounts] = await Promise.all([suggestions(smart, accountId), api.accounts()])
  const batch = crypto.randomUUID()
  const prepare = async (card: Candidate, index: number) => {
    const detail = await api.thread(card.threadId)
    const message = detail?.messages.find((item) => item.id === card.messageId)
    const account = accounts.find((item) => item.id === card.accountId)
    if (
      !account ||
      !detail ||
      !message ||
      detail.thread.id !== card.threadId ||
      detail.thread.accountId !== card.accountId
    )
      throw new Error('Wait for Inbox sync and retry.')
    const expectedInboxMessageIds = inboxMessageIds({ accountId: card.accountId, detail }, 'filter')
    const id = crypto.randomUUID()
    const action: ReviewAction = {
      batch,
      index,
      id,
      card: { kind: 'thread', threadId: card.threadId },
      accountId: card.accountId,
      threadId: card.threadId,
      messageId: card.messageId,
      label: 'Filter out',
      status: 'unconfirmed',
      error: null,
      decision: {
        kind: 'filter',
        input: {
          threadId: card.threadId,
          decision: 'filter.filtered',
          expectedInboxMessageIds,
          expectedRevision: card.threadRevision,
          predictionId: card.predictionId,
          clientActionId: id,
          source: 'thread-action',
        },
      },
    }
    return {
      action,
      card,
      account: account.address,
      sender: message.from?.address ?? 'Unknown sender',
      subject: detail.thread.subject || '(no subject)',
      snippet: detail.thread.snippet,
      disabled: account.imapMoves === false || !expectedInboxMessageIds.includes(card.messageId),
    }
  }
  const rows = []
  for (let offset = 0; offset < cards.length; offset += 8) {
    rows.push(
      ...(await Promise.all(
        cards.slice(offset, offset + 8).map((card, i) => prepare(card, offset + i)),
      )),
    )
  }
  return rows
}

export type Suggestion = Awaited<ReturnType<typeof prepareBatch>>[number]

export function unchanged({ card }: Suggestion, current: Candidate | undefined) {
  return (
    current?.suggestFilter &&
    current.threadId === card.threadId &&
    current.accountId === card.accountId &&
    current.messageId === card.messageId &&
    current.threadRevision === card.threadRevision &&
    current.predictionId === card.predictionId
  )
}
