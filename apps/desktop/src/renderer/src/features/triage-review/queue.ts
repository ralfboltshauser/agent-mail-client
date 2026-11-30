import type { SmartInboxApi } from '../../../../shared/api'
import { type Candidate, cardKey, type ReviewAction, reviewError } from './model'
import { lookupCandidate } from './preview'

export async function loadQueue(smart: SmartInboxApi, accountId: string | undefined) {
  // A change between pages invalidates the cursor and the entire partial snapshot.
  for (let attempt = 0; ; attempt++) {
    const cards: Candidate[] = []
    let cursor: string | null = null
    try {
      do {
        const page = await smart.triageQueue({
          accountId,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        })
        if (!page.reviewLookup) throw new Error('Update the Engine to use desktop triage review.')
        cards.push(...page.cards)
        cursor = page.cursor
      } while (cursor)
      return cards
    } catch (error) {
      if (attempt === 2 || !reviewError(error).includes('Triage queue changed.')) throw error
    }
  }
}

export async function partitionQueue(
  smart: SmartInboxApi,
  cards: Candidate[],
  skips: ReviewAction[],
  history: ReviewAction[],
  entryHistory: ReviewAction[],
  queued: Set<string>,
) {
  const skippedKeys = new Set(skips.map(({ card }) => cardKey(card)))
  const pendingMessages = new Set(
    history.filter(({ status }) => status === 'pending').map(({ messageId }) => messageId),
  )
  const ready: Candidate['id'][] = []
  const skipped: Candidate['id'][] = []
  let pending = 0
  const appliedMessages = new Set(
    entryHistory
      .filter(
        ({ decision, status }) =>
          decision.kind !== 'skip' && decision.kind !== 'sender' && status === 'applied',
      )
      .map(({ messageId }) => messageId),
  )
  const reviewedSenderThreads = new Set(
    entryHistory
      .filter(
        ({ card, decision, status }) =>
          card.kind === 'sender' &&
          decision.kind !== 'skip' &&
          decision.kind !== 'sender' &&
          (status === 'pending' || status === 'applied'),
      )
      .map(({ threadId }) => threadId),
  )
  for (const { id, messageId, threadId } of cards) {
    if (queued.has(cardKey(id))) continue
    if (pendingMessages.has(messageId)) pending++
    else if (skippedKeys.has(cardKey(id))) skipped.push(id)
    else if (id.kind === 'thread' && appliedMessages.has(messageId)) continue
    else if (id.kind === 'sender' && reviewedSenderThreads.has(threadId)) {
      // The global queue still groups every eligible Thread from a new Sender.
      // Confirm that the group has work left using the same lookup as the card.
      const candidate = await lookupCandidate(smart, id, entryHistory)
      if (candidate) ready.push(id)
    } else ready.push(id)
  }
  return { ready, skipped, pending }
}
