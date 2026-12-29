import { toast } from 'sonner'
import { getAmc } from '@/lib/amc'
import { recordCaughtFailure } from '@/lib/failure'
import type { ReviewApi, SmartInboxApi } from '../../../../shared/api'
import {
  canUndo,
  loadReview,
  poll,
  type SavedReview,
  saveReview,
  statusLabel,
  submit,
  undo,
} from './journal'
import {
  cardKey,
  type Decision,
  inboxMessageIds,
  type PreparedPreview,
  type Preview,
  type ReviewAction,
  reviewError,
  type Session,
  sameTarget,
} from './model'
import { loadPreparedPreview, loadPreview } from './preview'
import { loadQueue, partitionQueue } from './queue'

export class ReviewStore {
  #saved: SavedReview | null = null
  #account = ''
  #active = false
  #awaitingEntrySnapshot = false
  #entrySkips = new Set<string>()
  #entryBatches = new Set<string>()
  #read = 0
  #replicaVersion = 0
  #working = false
  #queueVersion = -1
  #syncing: number | null = null
  #polling = false
  #listeners = new Set<() => void>()
  #next: { batch: string; index: number; preview: PreparedPreview } | null = null
  #api = getAmc()
  #smart: (SmartInboxApi & ReviewApi) | undefined = this.#api.smartInbox?.review
    ? { ...this.#api.smartInbox, ...this.#api.smartInbox.review }
    : undefined
  #view = {
    card: null as PreparedPreview | null,
    progress: '',
    busy: false,
    error: null as string | null,
    notice: '',
    finished: false,
    skipped: 0,
    pending: 0,
    history: [] as ReviewAction[],
    storageError: false,
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  read = () => this.#view

  #publish(patch: Partial<ReviewStore['view']>) {
    this.#view = { ...this.#view, ...patch }
    for (const listener of this.#listeners) listener()
  }

  get view() {
    return this.#view
  }
  get busy() {
    return this.#working || this.#view.busy
  }

  get #session() {
    return this.#saved?.sessions[this.#account]
  }
  get #history() {
    return this.#saved?.history ?? []
  }

  #previewHistory(batch: string) {
    return this.#history.filter(
      (entry) =>
        entry.batch === batch ||
        (this.#entryBatches.has(batch) && this.#entryBatches.has(entry.batch)),
    )
  }

  #save() {
    if (!this.#saved) return false
    try {
      saveReview(this.#saved)
      if (this.#view.storageError) this.#publish({ storageError: false })
      return true
    } catch (error) {
      recordCaughtFailure(error)
      this.#publish({ storageError: true })
      return false
    }
  }

  async restore() {
    if (!this.#smart || this.#saved) return
    const scope = await this.#smart.reviewPairing()
    if (!this.#saved) this.#saved = loadReview(scope)
    this.#publish({ history: this.#history })
  }

  async #ownerApi() {
    const smart = this.#smart
    if (!smart || !this.#saved || (await smart.reviewPairing()) !== this.#saved.scope) {
      throw new Error('The Engine pairing changed. Open triage again.')
    }
    return smart
  }

  open(accountId: string | null) {
    this.#queueVersion = -1
    this.#account = JSON.stringify(accountId)
    this.#active = true
    this.#awaitingEntrySnapshot = true
    this.#entrySkips.clear()
    this.#entryBatches.clear()
    this.#publish({
      card: null,
      error: null,
      progress: '',
      busy: true,
      finished: false,
      skipped: 0,
      pending: 0,
      notice: '',
    })
    void this.refresh()
  }

  close() {
    this.#active = false
    this.#read++
    this.#next = null
  }

  replicaChanged() {
    this.#replicaVersion++
    this.#next = null
    void this.poll(true)
    void this.#syncQueue()
  }

  async #syncQueue() {
    if (
      !this.#active ||
      this.#syncing === this.#read ||
      this.#view.busy ||
      this.#view.error ||
      this.#queueVersion === this.#replicaVersion
    )
      return
    const generation = this.#read
    this.#syncing = generation
    const version = this.#replicaVersion
    try {
      if (this.#view.finished) await this.refresh()
      else await this.#checkQueue(generation, 'append')
    } catch (error) {
      recordCaughtFailure(error)
      // Keep the current card usable. A later change or the end of the review retries.
    } finally {
      if (this.#syncing === generation) this.#syncing = null
      if (generation !== this.#read || version !== this.#replicaVersion) void this.#syncQueue()
    }
  }

  async refresh(target: 'current' | 'skipped' = 'current') {
    const generation = ++this.#read
    this.#next = null
    this.#publish({ busy: true, error: null })
    try {
      await this.restore()
      if (generation !== this.#read) return
      const session = this.#session
      if (this.#awaitingEntrySnapshot) await this.#checkQueue(generation, 'start')
      else if (target === 'skipped' || !session || session.index >= session.ids.length)
        await this.#checkQueue(generation, target === 'skipped' ? 'revisit' : 'finish')
      else {
        await this.#ownerApi()
        if (generation === this.#read) await this.#display(generation)
      }
    } catch (error) {
      if (generation === this.#read) this.#publish({ busy: false, error: reviewError(error) })
    } finally {
      void this.#syncQueue()
    }
  }

  #skips() {
    return this.#history.filter(
      (entry) => this.#entrySkips.has(entry.id) && entry.status === 'applied',
    )
  }

  async #checkQueue(
    generation: number,
    mode: 'start' | 'append' | 'finish' | 'revisit',
    exhausted = false,
  ) {
    const smart = await this.#ownerApi()
    let session = this.#session
    const accountId = JSON.parse(this.#account) as string | null
    while (generation === this.#read && this.#active) {
      const version = this.#replicaVersion
      const cards = await loadQueue(smart, accountId ?? undefined)
      if (generation !== this.#read || !this.#saved) return
      if (version !== this.#replicaVersion) continue
      if (mode === 'start') {
        this.#queueVersion = version
        this.#awaitingEntrySnapshot = false
        if (cards.length || session?.ids.length) {
          this.#startBatch(cards.map(({ id }) => id))
          session = this.#session
        }
        if (cards.length) {
          await this.#display(generation, undefined, true)
          return
        }
      }

      const skips = this.#skips()
      const queued = new Set(
        mode === 'append' ? session?.ids.slice(session.index).map(cardKey) : undefined,
      )
      const { ready, skipped, pending } = await partitionQueue(
        smart,
        cards,
        skips,
        this.#history,
        this.#history.filter(({ batch }) => this.#entryBatches.has(batch)),
        queued,
      )
      if (generation !== this.#read || session !== this.#session) return
      if (version !== this.#replicaVersion) continue
      this.#queueVersion = version
      if (mode === 'append') {
        if (!session) return
        if (ready.length) {
          const wasLast = session.index === session.ids.length - 1
          session.ids.push(...ready)
          this.#save()
          this.#publish({ progress: `${session.index + 1}/${session.ids.length}` })
          if (wasLast) this.#preload(session.batch, session.index + 1)
        }
        return
      }
      const revisiting = mode === 'revisit' && skipped.length > 0
      const ids = revisiting ? [...skipped, ...ready] : ready
      if (ids.length) {
        if (exhausted)
          throw new Error('The triage queue changed while loading cards. Retry to refresh.')
        if (revisiting) {
          const revisited = new Set(skipped.map(cardKey))
          for (const { id, card } of skips) {
            if (revisited.has(cardKey(card))) this.#entrySkips.delete(id)
          }
        }
        if (!session || revisiting) this.#startBatch(ids)
        else session.ids.push(...ids)
        await this.#display(generation, undefined, true)
        return
      }
      const total = mode === 'start' ? 0 : (session?.ids.length ?? 0)
      this.#publish({
        card: null,
        progress: `${total}/${total}`,
        finished: true,
        skipped: skipped.length,
        pending,
        busy: false,
        error: null,
      })
      return
    }
  }

  #startBatch(ids: Session['ids']) {
    const batch = crypto.randomUUID()
    this.#entryBatches.add(batch)
    this.#switchBatch(this.#account, { batch, ids, index: 0 })
  }

  #switchBatch(accountKey: string, session: Session) {
    if (!this.#saved) return
    this.#saved.parked ??= {}
    const parked = this.#saved.parked
    const previous = this.#saved.sessions[accountKey]
    if (previous?.ids.length && previous !== session)
      parked[previous.batch] = { accountKey, session: previous }
    this.#saved.sessions[accountKey] = session
    delete parked[session.batch]
    this.#save()
  }

  async #display(
    generation: number,
    cached?: PreparedPreview,
    checkedQueue = false,
  ): Promise<void> {
    const session = this.#session
    if (!session || !this.#smart || !this.#active) return
    let notice = this.#view.notice
    for (let index = session.index; index < session.ids.length; index++) {
      if (
        this.#history.some(
          (entry) =>
            entry.batch === session.batch &&
            entry.index === index &&
            (entry.status === 'pending' || entry.status === 'applied') &&
            (entry.decision.kind === 'skip'
              ? this.#entrySkips.has(entry.id)
              : entry.card.kind === 'thread' || entry.decision.kind === 'sender'),
        )
      )
        continue
      let preview: PreparedPreview | null | undefined = index === session.index ? cached : undefined
      if (!preview) {
        if (!this.#view.busy) this.#publish({ busy: true })
        const replicaVersion = this.#replicaVersion
        preview = await loadPreparedPreview(
          this.#api,
          this.#smart,
          session.ids[index],
          this.#previewHistory(session.batch),
        )
        if (generation !== this.#read) return
        if (replicaVersion !== this.#replicaVersion)
          return this.#display(generation, undefined, checkedQueue)
      }
      if (generation !== this.#read) return
      if (preview) {
        session.index = index
        this.#save()
        this.#publish({
          card: preview,
          progress: `${index + 1}/${session.ids.length}`,
          finished: false,
          skipped: 0,
          pending: 0,
          busy: false,
          error: null,
          notice,
        })
        this.#preload(session.batch, index + 1)
        return
      }
      notice = 'A card changed and is no longer eligible for review.'
    }
    session.index = session.ids.length
    this.#save()
    if (!this.#view.busy) this.#publish({ busy: true })
    await this.#checkQueue(generation, 'finish', checkedQueue)
  }

  #preload(batch: string, index: number) {
    const id = this.#session?.ids[index]
    const generation = this.#read
    const replicaVersion = this.#replicaVersion
    if (!id || !this.#smart) return
    void loadPreparedPreview(this.#api, this.#smart, id, this.#previewHistory(batch))
      .then((preview) => {
        if (preview && generation === this.#read && replicaVersion === this.#replicaVersion)
          this.#next = { batch, index, preview }
      })
      .catch(recordCaughtFailure)
  }

  #update(action: ReviewAction, patch: Partial<ReviewAction>, requireStorage = false) {
    const updated = { ...action, ...patch }
    const saved = this.#saved
    if (!saved) return updated
    saved.history = saved.history.some(({ id }) => id === action.id)
      ? saved.history.map((entry) => (entry.id === action.id ? updated : entry))
      : [...saved.history, updated]
    const savedLocally = this.#save()
    this.#publish({ history: saved.history })
    if (requireStorage && !savedLocally)
      throw new Error('Could not save this decision locally. Retry from action history.')
    return updated
  }

  async #advance(action: ReviewAction, keepGroup: boolean) {
    const session = this.#sessionFor(action)
    if (!session || session.index !== action.index) return
    if (!keepGroup) session.index++
    this.#save()
    if (!this.#active || session !== this.#session) return
    const cached =
      this.#next?.batch === session.batch && this.#next.index === session.index
        ? this.#next.preview
        : undefined
    const generation = ++this.#read
    this.#next = null
    try {
      await this.#display(generation, cached)
    } catch (error) {
      if (generation === this.#read) this.#publish({ busy: false, error: reviewError(error) })
    } finally {
      void this.#syncQueue()
    }
  }

  #position(card: Preview) {
    const session = this.#session
    if (!session || !this.#active || this.#view.card !== card) return null
    return {
      batch: session.batch,
      index: session.index,
      card: card.id,
      accountId: card.accountId,
      threadId: card.threadId,
      messageId: card.messageId,
    }
  }

  async validate(card: Preview, decision?: Decision) {
    const smart = await this.#ownerApi()
    const current = await loadPreview(
      this.#api,
      smart,
      card.id,
      this.#previewHistory(this.#session?.batch ?? ''),
    )
    if (
      this.#view.card !== card ||
      !this.#active ||
      !current ||
      !sameTarget(card, current, decision)
    ) {
      throw new Error('This card changed. Use Retry to review the current card.')
    }
    return current
  }

  decide = async (card: Preview, id: string, decision: Decision, label: string) => {
    const position = this.#position(card)
    if (!position || this.busy || this.#view.error) return
    if (decision.kind === 'organise') {
      decision = {
        ...decision,
        input: { ...decision.input, reviewedInboxMessageIds: inboxMessageIds(card, 'organise') },
      }
    }
    const action: ReviewAction = {
      ...position,
      id,
      decision,
      label,
      status: 'unconfirmed',
      error: null,
    }
    if (decision.kind === 'skip') {
      this.#entrySkips.add(action.id)
      this.#update(action, { status: 'applied' })
      void this.#advance(action, false)
      return
    }
    const unconfirmed = this.#history.find(
      (entry) =>
        entry.threadId === action.threadId &&
        entry.messageId === action.messageId &&
        entry.status === 'unconfirmed',
    )
    if (unconfirmed && unconfirmed.id !== id) {
      this.#publish({
        notice: 'Retry the unconfirmed decision from action history before making another.',
      })
      return
    }
    const generation = this.#read
    this.#working = true
    this.#publish({ busy: true })
    try {
      // A Sender choice is scoped to the displayed address, even if its card left the queue.
      if (!unconfirmed && decision.kind !== 'sender') await this.validate(card, decision)
      if (generation !== this.#read || this.#view.card !== card) return
      return await this.#submit(action)
    } catch (error) {
      if (generation === this.#read) this.#publish({ error: reviewError(error) })
    } finally {
      this.#working = false
      if (generation === this.#read) this.#publish({ busy: false })
      void this.#syncQueue()
    }
  }

  async applySuggestion(action: ReviewAction) {
    if (this.#working || this.#active || action.decision.kind !== 'filter') return
    if (
      this.#history.some(
        (entry) =>
          entry.threadId === action.threadId &&
          (entry.status === 'unconfirmed' || entry.status === 'pending'),
      )
    )
      return
    this.#working = true
    try {
      await this.#ownerApi()
      await this.#submit(action, true)
      return this.#history.find((entry) => entry.id === action.id)?.status
    } finally {
      this.#working = false
    }
  }

  async #submit(action: ReviewAction, bulk = false) {
    const decision = action.decision
    let publicAction = action
    if (decision.kind === 'filter' || decision.kind === 'sender') {
      const { reason, ...input } = decision.input
      publicAction = {
        ...action,
        decision: { ...decision, input } as Decision,
        privateReasonDraft: reason ? true : undefined,
      }
    }
    try {
      this.#update(publicAction, { status: 'unconfirmed', error: null }, true)
      const smart = await this.#ownerApi()
      const result = await submit(smart, action)
      const updated = this.#update(publicAction, {
        privateReasonDraft: undefined,
        status: result.status,
        error: result.error,
        ...('alreadyApplied' in result && result.alreadyApplied ? { alreadyApplied: true } : {}),
      })
      if (bulk) return true
      this.#announce(updated, true)
      if (result.status === 'applied' || result.status === 'pending') {
        await this.#advance(
          updated,
          action.card.kind === 'sender' && action.decision.kind !== 'sender',
        )
      }
      return true
    } catch (error) {
      const message = reviewError(error)
      const rejected = message.startsWith('Review rejected: ')
      this.#announce(
        this.#update(publicAction, {
          privateReasonDraft: rejected ? undefined : publicAction.privateReasonDraft,
          status: rejected ? 'rejected' : 'unconfirmed',
          error: message.replace(/^Review rejected: /, ''),
        }),
      )
    }
  }

  async retryAction(action: ReviewAction) {
    const latest = this.#history.find(({ id }) => id === action.id)
    if (this.#working || !latest) return
    action = latest
    if (action.status !== 'unconfirmed') {
      if (
        action.decision.kind === 'filter' &&
        action.decision.input.source === 'thread-action' &&
        this.#active
      ) {
        this.#startBatch([action.card])
        await this.refresh()
        return
      }
      this.#returnTo(action)
      return
    }
    this.#working = true
    try {
      if (action.privateReasonDraft) {
        const smart = await this.#ownerApi()
        const receipt = await smart.ownerAction(action.id)
        const accepted = this.#update(action, {
          privateReasonDraft: undefined,
          status: receipt.status,
          alreadyApplied: receipt.alreadyApplied,
          error: receipt.error,
        })
        this.#announce(accepted)
        if (receipt.status === 'pending' || receipt.status === 'applied')
          await this.#advance(
            accepted,
            action.card.kind === 'sender' && action.decision.kind !== 'sender',
          )
        return
      }
      await this.#submit(action)
    } catch (error) {
      if (action.privateReasonDraft && reviewError(error).includes('Owner action unavailable')) {
        this.#announce(
          this.#update(action, {
            privateReasonDraft: undefined,
            status: 'rejected',
            error:
              'The Engine did not accept this decision. Review the card to enter a new reason.',
          }),
        )
        return
      }
      this.#announce(this.#update(action, { error: reviewError(error) }))
    } finally {
      this.#working = false
    }
  }

  async loadReason(action: ReviewAction) {
    const smart = await this.#ownerApi()
    const result = await smart.ownerAction(action.id, true)
    return { reason: result.ownerReason ?? '', revision: result.reasonRevision ?? null }
  }

  async editReason(action: ReviewAction, reason: string, expectedReasonRevision: string | null) {
    const smart = await this.#ownerApi()
    if (!smart.editOwnerReason) throw new Error('Reason editing is unavailable')
    await smart.editOwnerReason(action.id, {
      editId: crypto.randomUUID(),
      expectedReasonRevision,
      reason: reason || null,
    })
  }

  async adoptDestination(action: ReviewAction, providerId: string) {
    if (this.#working) return
    this.#working = true
    try {
      const smart = await this.#ownerApi()
      await smart.adoptScreenedDestination({
        accountId: action.accountId,
        providerId,
        ...(action.decision.kind === 'filter' ? { destination: 'filtered' } : {}),
      })
      this.#announce(this.#update(action, { status: 'pending', error: null }))
    } catch (error) {
      this.#publish({ notice: reviewError(error) })
    } finally {
      this.#working = false
    }
  }

  #returnTo(action: ReviewAction) {
    const session = this.#sessionFor(action)
    if (!session) {
      if (this.#active)
        this.#publish({
          notice:
            'This card belongs to an earlier batch. Reopen triage to review its current state.',
        })
      return
    }
    session.index = action.index
    const parked = this.#saved?.parked?.[action.batch]
    if (parked) this.#switchBatch(parked.accountKey, session)
    else this.#save()
    if (this.#active && session === this.#session) void this.refresh()
  }

  #sessionFor(action: ReviewAction) {
    return (
      this.#saved?.parked?.[action.batch]?.session ??
      Object.values(this.#saved?.sessions ?? {}).find((session) => session.batch === action.batch)
    )
  }

  prepareReply(card: Preview) {
    const position = this.#position(card)
    if (!position) throw new Error('This card changed. Refresh it before replying.')
    return (id: string, decision: Extract<Decision, { kind: 'reply' }>, queued: boolean) => {
      const action = this.#update(
        {
          ...position,
          id,
          label: 'Reply',
          decision,
          status: queued ? 'pending' : 'applied',
          error: null,
        },
        {},
      )
      void this.#advance(action, card.id.kind === 'sender')
    }
  }

  replyCancelled(id: string) {
    const action = this.#history.find((entry) => entry.id === id)
    if (!action || action.status === 'undone') return
    this.#update(action, { status: 'undone' })
    this.#returnTo(action)
  }

  latestUndo() {
    return this.#history.findLast((action) => this.#inAccount(action) && canUndo(action))
  }

  #inAccount(action: ReviewAction) {
    return this.#account === 'null' || this.#account === JSON.stringify(action.accountId)
  }

  async undoAction(action: ReviewAction) {
    const latest = this.#history.find(({ id }) => id === action.id)
    if (this.#working || !latest || !canUndo(latest)) return
    action = latest
    this.#working = true
    const id = action.undo?.status === 'unconfirmed' ? action.undo.id : crypto.randomUUID()
    try {
      const smart = await this.#ownerApi()
      this.#update(action, { undo: { id, status: 'unconfirmed', error: null } }, true)
      const result = await undo(this.#api, smart, action, id)
      this.#acceptStatus(action, { undo: { id, ...result } })
    } catch (error) {
      this.#announce(
        this.#update(action, { undo: { id, status: 'unconfirmed', error: reviewError(error) } }),
      )
    } finally {
      this.#working = false
    }
  }

  #acceptStatus(action: ReviewAction, patch: Partial<ReviewAction>) {
    const undone = patch.undo?.status === 'applied'
    const updated = this.#update(
      action,
      undone ? { ...patch, status: 'undone', error: null } : patch,
    )
    this.#announce(updated)
    if (action.status === 'pending' && updated.status !== 'pending' && this.#view.finished) {
      this.#replicaVersion++
      void this.#syncQueue()
    }
    if (undone) this.#returnTo(action)
  }

  #announce(action: ReviewAction, withUndo = false) {
    const status = action.undo?.status ?? action.status
    const message = `${(action.undo ? 'Undo ' : '') + action.label} · ${statusLabel(status)}`
    const error = action.undo?.error ?? action.error
    this.#publish({ notice: error ? `${message}. ${error}` : message })
    if (withUndo || error) {
      toast(message, {
        id: `triage-review-${action.id}`,
        description: error ?? undefined,
        action: canUndo(action)
          ? { label: 'Undo', onClick: () => void this.undoAction(action) }
          : undefined,
      })
    }
  }

  async poll(recheckBlocks = false) {
    if (this.#polling || this.#working) return
    const pending = this.#history.filter(watchAction)
    const activeBlocks = recheckBlocks
      ? this.#history
          .filter(
            (entry) =>
              entry.status === 'applied' &&
              !entry.undo &&
              entry.decision.kind === 'sender' &&
              entry.decision.input.decision === 'block',
          )
          .slice(-8)
      : []
    if (!pending.length && !activeBlocks.length) return
    this.#polling = true
    try {
      const smart = await this.#ownerApi()
      await Promise.allSettled(
        [...pending, ...activeBlocks].map(async (action) => {
          const next = await poll(this.#api, smart, action)
          if (!next || !this.#history.includes(action)) return
          if (
            next.undo
              ? next.undo.status === action.undo?.status && next.undo.error === action.undo.error
              : next.status === action.status && next.error === action.error
          )
            return
          this.#acceptStatus(action, next)
          if (
            action.status === 'unconfirmed' &&
            !next.undo &&
            (next.status === 'applied' || next.status === 'pending')
          ) {
            await this.#advance(
              { ...action, ...next },
              action.card.kind === 'sender' && action.decision.kind !== 'sender',
            )
          }
        }),
      )
    } catch (error) {
      recordCaughtFailure(error)
      // A queued action stays pending while the Engine is unreachable.
    } finally {
      this.#polling = false
    }
  }
}

function watchAction(action: ReviewAction) {
  return (
    action.status === 'pending' ||
    action.status === 'unconfirmed' ||
    action.undo?.status === 'pending' ||
    action.undo?.status === 'unconfirmed'
  )
}
