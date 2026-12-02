import {
  type AccountSummary,
  type ComposeDraft,
  type ComposeStart,
  DRAFT_RECOVERY_PENDING,
  type OutboxItem,
  THREAD_DRAFT_UNAVAILABLE,
  type ThreadSummary,
} from '@amc/protocol'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { ComposerFocus } from '@/components/composer'
import { DRAFT_POLL_INTERVAL, isMissingDraft } from '@/features/composer/draft-availability'
import { getAmc } from '@/lib/amc'
import { failureText } from '@/lib/failure'
import type { MailLinkDraft } from '../../../../shared/api'
import { showQueuedSend } from './send-undo'

export function useMailCompose(
  thread: ThreadSummary | null,
  selectedId: string | null,
  composeAccountId: string | undefined,
  accounts: readonly Pick<AccountSummary, 'id' | 'kind'>[],
  onQueued?: (item: OutboxItem, elapsed: number) => (() => void) | undefined,
) {
  const [draft, setDraft] = useState<ComposeDraft | null>(null)
  const [inlineDraftId, setInlineDraftId] = useState<string>()
  const inlineThreadId = draft && draft.id === inlineDraftId ? draft.threadId : null
  const [parkedReplies, setParkedReplies] = useState<ReadonlyMap<string, string>>(() => new Map())
  const resumeAttempt = useRef<string | null>(null)
  const composerFocus = useRef<ComposerFocus>(null)
  const [handoffThread, setHandoffThread] = useState<string | null>(null)
  const [openingComposer, setOpeningComposer] = useState(false)
  const opening = useRef(false)
  const [minimised, setMinimised] = useState<{ id: string; subject: string } | null>(null)
  const minimisedId = minimised?.id
  const selection = useRef(selectedId)
  useLayoutEffect(() => {
    selection.current = selectedId
  }, [selectedId])

  useEffect(() => {
    if (!minimisedId || draft || openingComposer) return
    let active = true
    let pending = false
    const timer = setInterval(async () => {
      if (pending || opening.current) return
      pending = true
      try {
        await getAmc().composeDraft(minimisedId)
      } catch (cause) {
        if (active && !opening.current && isMissingDraft(cause)) {
          setMinimised((current) => (current?.id === minimisedId ? null : current))
        }
      } finally {
        pending = false
      }
    }, DRAFT_POLL_INTERVAL)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [minimisedId, draft, openingComposer])

  const rememberReply = useCallback((threadId: string, id: string) => {
    setParkedReplies((current) => new Map(current).set(threadId, id))
  }, [])
  const forgetReply = useCallback((threadId: string, id: string) => {
    setParkedReplies((current) => {
      if (current.get(threadId) !== id) return current
      const next = new Map(current)
      next.delete(threadId)
      return next
    })
  }, [])
  const loadDraft = useCallback(
    async (
      load: () => Promise<ComposeDraft>,
      {
        id,
        replyThreadId,
        inline = false,
        preserveMinimised = false,
      }: {
        id?: string
        replyThreadId?: string
        inline?: boolean
        preserveMinimised?: boolean
      } = {},
    ) => {
      if (opening.current || (draft && !inlineThreadId)) return
      opening.current = true
      setOpeningComposer(true)
      try {
        if (draft && inlineThreadId) {
          if (!(await composerFocus.current?.saveBeforeSwitching())) {
            toast.info('Finish editing the current reply before opening another draft.')
            return
          }
        }
        const next = await load()
        if (inline && next.threadId && next.threadId !== selection.current) {
          rememberReply(next.threadId, next.id)
          return next
        }
        if (
          draft &&
          inlineThreadId &&
          next.id !== draft.id &&
          (!inline || next.threadId !== inlineThreadId)
        )
          rememberReply(inlineThreadId, draft.id)
        if (next.threadId) forgetReply(next.threadId, next.id)
        if (replyThreadId && id) forgetReply(replyThreadId, id)
        setInlineDraftId(inline ? next.id : undefined)
        setDraft(next)
        if (!preserveMinimised) setMinimised(null)
        return next
      } catch (cause) {
        if (id && isMissingDraft(cause)) {
          if (replyThreadId) forgetReply(replyThreadId, id)
          setMinimised((current) => (current?.id === id ? null : current))
        }
        const hint = [THREAD_DRAFT_UNAVAILABLE, DRAFT_RECOVERY_PENDING].find(
          (message) => cause instanceof Error && cause.message.includes(message),
        )
        const failure = failureText(cause)
        toast.error('Could not open draft', { description: hint ? `${hint} ${failure}` : failure })
      } finally {
        opening.current = false
        setOpeningComposer(false)
      }
    },
    [draft, inlineThreadId, rememberReply, forgetReply],
  )

  const openDraft = (id: string) => loadDraft(() => getAmc().composeDraft(id), { id })
  const openLinkedDraft = ({ draftId, engineOrigin }: MailLinkDraft) => {
    if (draft?.id === draftId && (!inlineThreadId || selectedId === inlineThreadId)) {
      composerFocus.current?.focus()
      return
    }
    if ((draft && !inlineThreadId) || opening.current || handoffThread) {
      toast.info('Finish or minimise the current composer, then open the draft link again.')
      return
    }
    return loadDraft(() => getAmc().composeDraft(draftId, engineOrigin), { id: draftId })
  }
  const openDraftByMessage = useCallback(
    (messageId: string, imapRevision?: string) =>
      void loadDraft(() => getAmc().composeDraftByMessage(messageId, imapRevision)),
    [loadDraft],
  )
  const openEngineDraft = useCallback(
    (id: string) => {
      if (draft?.id === id) {
        composerFocus.current?.focus()
        return
      }
      void loadDraft(() => getAmc().composeDraft(id, undefined, true), {
        id,
        inline: true,
        preserveMinimised: true,
      })
    },
    [draft, loadDraft],
  )

  useEffect(() => {
    const id = selectedId ? parkedReplies.get(selectedId) : undefined
    if (!id) resumeAttempt.current = null
    if (
      !id ||
      !selectedId ||
      openingComposer ||
      inlineThreadId === selectedId ||
      (draft && !inlineThreadId) ||
      resumeAttempt.current === id
    )
      return
    resumeAttempt.current = id
    void loadDraft(() => getAmc().composeDraft(id), {
      id,
      replyThreadId: selectedId,
      inline: true,
      preserveMinimised: true,
    })
  }, [selectedId, parkedReplies, draft, inlineThreadId, openingComposer, loadDraft])

  const startCompose = async (mode: ComposeStart['mode'], explicitTarget?: ThreadSummary) => {
    const target = explicitTarget ?? thread
    const replying = mode === 'reply' || mode === 'reply-all'
    const inline = !explicitTarget && replying
    const resume =
      replying && accounts.some(({ id, kind }) => id === target?.accountId && kind === 'imap')
    if (
      inline &&
      inlineThreadId &&
      inlineThreadId === target?.id &&
      (!resume || !draft?.replyMode || draft.replyMode === mode)
    ) {
      composerFocus.current?.focus()
      return
    }
    if (opening.current || (draft && !inlineThreadId) || (mode !== 'new' && !target)) return
    if (mode === 'new' && minimised) return openDraft(minimised.id)
    const from = mode !== 'new' ? target?.accountId : composeAccountId
    if (!from) {
      toast.error('Add an Account before composing.')
      return
    }
    if (inline && target && !resume) {
      const id = parkedReplies.get(target.id)
      if (id)
        return loadDraft(() => getAmc().composeDraft(id), {
          id,
          replyThreadId: target.id,
          inline: true,
        })
    }
    return loadDraft(
      () =>
        getAmc().startCompose({
          mode,
          accountId: from,
          threadId: mode === 'new' ? undefined : target?.id,
          ...(resume && { resume: true }),
        }),
      { inline, preserveMinimised: true },
    )
  }

  const queued = (item: OutboxItem, requestElapsedMs: number) => {
    const onCancelled = onQueued?.(item, requestElapsedMs)
    setDraft(null)
    showQueuedSend(item, requestElapsedMs, () => {
      if (inlineThreadId) rememberReply(inlineThreadId, item.draftId)
      else setMinimised({ id: item.draftId, subject: item.subject })
      onCancelled?.()
    })
  }

  return {
    draft,
    inlineThreadId,
    parkedReplies,
    composerFocus,
    setDraft,
    handoffThread,
    setHandoffThread,
    openingComposer,
    minimised,
    setMinimised,
    openDraft,
    openLinkedDraft,
    openDraftByMessage,
    openEngineDraft,
    startCompose,
    queued,
  }
}
