import type { AccountSummary, ComposeAttachment, ComposeDraft, OutboxItem } from '@amc/protocol'
import { Minus } from 'lucide-react'
import {
  type ComponentProps,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'
import { DRAFT_DISCARDED_ELSEWHERE } from '@/features/composer/draft-availability'
import { DraftDetails, DraftStatus, SignatureEditor } from '@/features/composer/draft-details'
import { ComposerEditor, ComposerToolbar, useComposerEditor } from '@/features/composer/editor'
import { ComposerFooter } from '@/features/composer/footer'
import {
  ComposerRecipients,
  FromField,
  type RecipientFocus,
  SubjectField,
} from '@/features/composer/header-fields'
import { TemplatePicker } from '@/features/composer/template-picker'
import { useComposerSession } from '@/features/composer/use-composer-session'
import { useDraftValue } from '@/features/composer/use-draft-value'
import { getAmc } from '@/lib/amc'
import { composeFieldShortcuts } from '@/lib/mail-shortcuts'
import { DiscardDraftDialog } from './discard-draft-dialog'
import { parseRecipientInput } from './recipient-field'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'

export type ComposerFocus = {
  focus(): void
  saveBeforeSwitching(): Promise<boolean>
}

export function Composer({
  ref,
  draft,
  accounts,
  presentation,
  onMinimise,
  onQueued,
  onDiscarded,
  onKept,
}: {
  ref?: Ref<ComposerFocus>
  draft: ComposeDraft
  accounts: AccountSummary[]
  presentation?: { visible: boolean; switching: boolean }
  onMinimise: (subject: string) => void
  onQueued: (item: OutboxItem, requestElapsedMs: number) => void
  onDiscarded: () => void
  onKept: (draft: ComposeDraft) => void
}) {
  const surface = useRef<HTMLDivElement>(null)
  const addressing = useRef<HTMLDetailsElement>(null)
  const recipients = useRef<RecipientFocus>(null)
  const discardInvoker = useRef<HTMLElement | null>(null)
  const [discardedElsewhere, setDiscardedElsewhere] = useState(false)
  const recipientInputs = () =>
    Array.from(surface.current?.querySelectorAll<HTMLInputElement>('[data-recipient-input]') ?? [])
  const pendingRecipient = () => recipientInputs().find((input) => input.value.trim())
  const {
    session,
    busy,
    confirmSend,
    uploading,
    confirmDiscard,
    error,
    conflict,
    reportError,
    showValidationError,
    reviewDiscard,
    closeDiscard,
    discard,
    minimise,
    saveBeforeSwitching,
    keepAsNew,
    reload,
    send: submit,
    upload,
    removeAttachment,
  } = useComposerSession(draft, (dirty) => {
    if (dirty || pendingRecipient()) {
      setDiscardedElsewhere(true)
    } else {
      toast.info(DRAFT_DISCARDED_ELSEWHERE)
      onDiscarded()
    }
  })
  const inline = presentation !== undefined
  const editor = useComposerEditor(session, inline)
  const replyTo = useDraftValue(session, (draft) => (inline ? draft.fields.to : undefined))
  const [schedule, setSchedule] = useState(false)
  const [sendAt, setSendAt] = useState('')
  const [signature, setSignature] = useState<string | null>(null)
  const locked = busy || confirmSend || (presentation?.switching ?? false)
  const focusEditor = useCallback(() => {
    if (
      editor &&
      (session.fields.to.length || session.fields.cc.length || session.fields.bcc.length)
    ) {
      editor.view.focus()
    } else {
      if (addressing.current) addressing.current.open = true
      recipients.current?.focus('to')
    }
  }, [editor, session])
  useImperativeHandle(ref, () => ({
    focus() {
      if (!locked && !confirmDiscard) focusEditor()
    },
    async saveBeforeSwitching() {
      return !discardedElsewhere && !pendingRecipient() && (await saveBeforeSwitching())
    },
  }))
  const inlineVisible = presentation?.visible
  const initiallyFocused = useRef(false)
  useEffect(() => {
    if (!inlineVisible || !editor || initiallyFocused.current) return
    let visible = true
    // EditorContent attaches the editor view during the same commit.
    queueMicrotask(() => {
      if (!visible || !surface.current?.isConnected) return
      focusEditor()
      initiallyFocused.current = true
    })
    return () => {
      visible = false
    }
  }, [inlineVisible, editor, focusEditor])

  const openDiscard = useCallback(() => {
    const focused = document.activeElement
    discardInvoker.current = focused instanceof HTMLElement ? focused : null
    reviewDiscard()
  }, [reviewDiscard])

  const changeAccount = useCallback(
    (accountId: string) => {
      session.updateField('accountId', accountId)
      setSignature(null)
    },
    [session],
  )
  const addAttachments = useCallback(
    (files: File[], paste = false) => {
      void upload(editor, files, paste)
    },
    [editor, upload],
  )
  const remove = useCallback(
    (part: ComposeAttachment) => {
      removeAttachment(editor, part)
    },
    [editor, removeAttachment],
  )
  const send = useCallback(() => {
    void submit({ editor, surface: surface.current, schedule, sendAt, onQueued })
  }, [submit, editor, schedule, sendAt, onQueued])
  const toggleSignature = useCallback(() => {
    if (signature !== null) setSignature(null)
    else
      void getAmc()
        .signature(session.fields.accountId)
        .then(({ signature }) => setSignature(signature))
        .catch(reportError)
  }, [signature, session, reportError])
  const saveSignature = useCallback(
    (value: string) => {
      void getAmc()
        .saveSignature(session.fields.accountId, value)
        .then(() => setSignature(null))
        .catch(reportError)
    },
    [session, reportError],
  )

  const minimiseDraft = () => {
    const invalid = recipientInputs().find(
      (input) => input.value.trim() && !parseRecipientInput(input.value),
    )
    if (invalid) {
      showValidationError('Finish adding the address or clear the field before saving.')
      invalid.focus()
      return
    }
    const focused = document.activeElement
    if (
      focused instanceof HTMLInputElement &&
      focused.hasAttribute('data-recipient-input') &&
      surface.current?.contains(focused)
    ) {
      // Dismissal can leave the field focused. Let it commit a valid address.
      focused.blur()
    }
    void minimise(onMinimise)
  }

  const recoverDraft = () => {
    const input = pendingRecipient()
    if (input) {
      showValidationError('Finish adding the address or clear the field before saving.')
      input.focus()
      return
    }
    void keepAsNew(onKept)
  }

  const keyboard: Pick<ComponentProps<'div'>, 'onKeyDownCapture' | 'onKeyDown'> = {
    onKeyDownCapture: (event) => {
      if (event.nativeEvent.isComposing || !event.currentTarget.contains(event.target as Node))
        return
      if (event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey) {
        const binding = `mod+shift+${event.key.toLowerCase()}`
        const field = (
          Object.keys(composeFieldShortcuts) as (keyof typeof composeFieldShortcuts)[]
        ).find((name) => composeFieldShortcuts[name] === binding)
        if (field) {
          event.preventDefault()
          event.stopPropagation()
          if (locked || confirmDiscard) return
          if (field === 'body') editor?.view.focus()
          else {
            if (addressing.current) addressing.current.open = true
            if (field === 'from' || field === 'subject')
              surface.current?.querySelector<HTMLElement>(`[name="${field}"]`)?.focus()
            else recipients.current?.focus(field)
          }
          return
        }
      }
      const target = event.target
      if (target instanceof Element) {
        const editingHost = target.closest('[contenteditable]')
        if (
          target.closest('input, textarea') ||
          (editingHost && editingHost.getAttribute('contenteditable') !== 'false')
        )
          return
      }
      if (
        event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        event.key === 'Backspace'
      ) {
        event.preventDefault()
        event.stopPropagation()
        if (!event.repeat && !locked && !uploading && !confirmDiscard && !discardedElsewhere)
          openDiscard()
      }
    },
    onKeyDown: (event) => {
      if (
        !event.nativeEvent.isComposing &&
        event.currentTarget.contains(event.target as Node) &&
        event.metaKey &&
        event.key === 'Enter'
      ) {
        event.preventDefault()
        event.stopPropagation()
        if (!discardedElsewhere && !presentation?.switching) send()
      }
    },
  }
  const headerFields = (
    <>
      <FromField session={session} accounts={accounts} onAccountChange={changeAccount} />
      <ComposerRecipients ref={recipients} session={session} />
      <SubjectField session={session} />
    </>
  )
  const content = (
    <>
      {!inline && (
        <header className="flex shrink-0 items-center justify-between gap-3 border-b bg-muted/35 px-5 py-3">
          <DialogTitle className="text-[15px] tracking-tight">Compose</DialogTitle>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Minimise and save draft"
            disabled={busy || uploading || discardedElsewhere}
            onClick={minimiseDraft}
          >
            <Minus />
          </Button>
        </header>
      )}
      <section
        aria-label="Message"
        className="min-h-0 overflow-auto"
        onDragOver={(event) => {
          if (event.currentTarget.contains(event.target as Node)) event.preventDefault()
        }}
        onDrop={(event) => {
          if (!event.currentTarget.contains(event.target as Node)) return
          event.preventDefault()
          if (!discardedElsewhere) addAttachments(Array.from(event.dataTransfer.files))
        }}
        onPasteCapture={(event) => {
          if (!event.currentTarget.contains(event.target as Node)) return
          const files = Array.from(event.clipboardData.files)
          if (files.length) {
            event.preventDefault()
            if (!discardedElsewhere) addAttachments(files, true)
          }
        }}
      >
        <fieldset disabled={locked} className="min-w-0">
          {inline ? (
            <details ref={addressing}>
              <summary className="cursor-pointer border-b px-4 py-2 text-xs text-muted-foreground">
                <span className="ml-1 font-medium text-foreground">Reply</span>
                {replyTo?.length
                  ? ` to ${replyTo.map(({ name, address }) => name || address).join(', ')}`
                  : null}
              </summary>
              {headerFields}
            </details>
          ) : (
            headerFields
          )}
          <ComposerEditor editor={editor} locked={locked} />
          <ComposerToolbar editor={editor}>
            {!discardedElsewhere && (
              <TemplatePicker
                editor={editor}
                session={session}
                includeSubject={draft.threadId === null}
                locked={locked}
              />
            )}
          </ComposerToolbar>
          <DraftDetails session={session} onRemove={remove} />
          {signature !== null && (
            <SignatureEditor initialSignature={signature} onSave={saveSignature} />
          )}
        </fieldset>
      </section>
      {discardedElsewhere ? (
        <div className="space-y-2 border-t px-5 py-3 text-sm">
          <div role="alert">
            <p>{DRAFT_DISCARDED_ELSEWHERE}</p>
            {session.attachments.length > 0 && <p>Add any attachments again in the new draft.</p>}
            {error && <p>{error}</p>}
          </div>
          <div className="flex gap-2">
            <Button size="sm" disabled={busy} onClick={recoverDraft}>
              Keep as new draft
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={onDiscarded}>
              Close
            </Button>
          </div>
        </div>
      ) : (
        <>
          <DraftStatus session={session} error={error} conflict={conflict} onReload={reload} />
          <ComposerFooter
            busy={busy}
            locked={locked}
            uploading={uploading}
            ready={Boolean(editor)}
            confirmSend={confirmSend}
            schedule={schedule}
            sendAt={sendAt}
            onSend={send}
            onScheduleChange={setSchedule}
            onSendAtChange={setSendAt}
            onDiscard={openDiscard}
            onSignature={toggleSignature}
            onUpload={addAttachments}
          />
        </>
      )}
    </>
  )

  const discardDialog = confirmDiscard && (
    <DiscardDraftDialog
      subject={confirmDiscard.subject}
      onCloseAutoFocus={(event) => {
        const invoker = discardInvoker.current
        const composer = surface.current
        const active = document.activeElement
        if (
          composer?.contains(invoker) &&
          (active === document.body || composer.contains(active))
        ) {
          event.preventDefault()
          invoker?.focus()
        }
      }}
      onConfirm={async () => {
        const result = await discard(confirmDiscard.revision)
        onDiscarded()
        return result
      }}
      onClose={closeDiscard}
    />
  )

  return (
    <>
      {inline ? (
        <>
          <section
            ref={surface}
            aria-label="Reply draft"
            data-inline-composer=""
            className="mx-auto flex max-h-full max-w-[48rem] flex-col overflow-hidden rounded-lg border bg-card"
            {...keyboard}
          >
            {content}
          </section>
          {discardDialog}
        </>
      ) : (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !confirmDiscard && !discardedElsewhere) minimiseDraft()
          }}
        >
          <DialogContent
            ref={surface}
            showCloseButton={false}
            aria-describedby={undefined}
            className="flex max-h-[90dvh] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
            {...keyboard}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              focusEditor()
            }}
            onEscapeKeyDown={(event) => {
              // Let the recipient field close its suggestions before dismissing compose.
              if (
                event.target instanceof HTMLInputElement &&
                event.target.matches('[data-recipient-input][aria-expanded="true"]')
              )
                event.preventDefault()
            }}
          >
            {content}
          </DialogContent>
          {discardDialog}
        </Dialog>
      )}
    </>
  )
}
