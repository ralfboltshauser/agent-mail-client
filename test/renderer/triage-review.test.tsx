import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReviewApi, SmartInboxApi } from '../../apps/desktop/src/shared/api'
import { deferred, rendererAdapter } from './adapter'
import { commits, expectBudget } from './profile'
import { firstSubject, listbox, mount, reader, row } from './workspace'

afterEach(() => vi.unstubAllEnvs())

type TriageQueuePage = Awaited<ReturnType<SmartInboxApi['triageQueue']>>
type OwnerActionStatus = Awaited<ReturnType<SmartInboxApi['ownerAction']>>
type Card = TriageQueuePage['cards'][number]

async function fixture({ empty = false } = {}) {
  const adapter = rendererAdapter()
  const details = await Promise.all(['thread-1', 'thread-2', 'thread-3'].map(adapter.api.thread))
  const cards = details.map((detail, index): Card => {
    if (!detail) throw new Error('Expected synthetic Thread')
    const message = detail.messages.at(-1)
    if (!message?.from) throw new Error('Expected synthetic Sender')
    const { accountId, id: threadId } = detail.thread
    return {
      id:
        index < 2
          ? { kind: 'sender', accountId, address: 'mina.park@example.test' }
          : { kind: 'thread', threadId },
      accountId,
      threadId,
      messageId: message.id,
      revision: 1,
      threadRevision: 42,
      reason: index < 2 ? 'New sender' : 'Could be Action or Update',
      ...(index === 2 ? { suggestFilter: true } : {}),
    }
  })
  const [first, representative, low] = cards
  const readThread = adapter.api.thread.getMockImplementation()
  adapter.api.thread.mockImplementation(async (id) => {
    const detail = await readThread?.(id)
    const card = cards.find(({ threadId }) => threadId === id)
    if (detail && card) {
      for (const message of detail.messages) {
        message.labelIds = [
          ...message.labelIds,
          `${card.accountId}:${message.id === card.messageId ? 'INBOX' : 'SENT'}`,
        ]
      }
    }
    if (detail && card?.id.kind === 'sender') {
      detail.thread.inboxSender = {
        accountId: card.accountId,
        address: card.id.address,
        messageId: card.messageId,
        status: 'new',
        revision: card.revision,
      }
    }
    return detail ?? null
  })
  let available = empty ? [] : cards
  let revision = 10
  const ledger = new Map<string, OwnerActionStatus>()
  const result = (id: string, status: OwnerActionStatus['status'] = 'applied') => ({
    actionId: id,
    accountId: 'studio',
    kind: 'fixture',
    status,
    error: null,
    mutationIds: [],
    undo: null,
  })
  const sameId = (left: Card, right: Card) => JSON.stringify(left.id) === JSON.stringify(right.id)
  const smart = {
    reviewPairing: vi.fn(async () => 'fixture-pairing'),
    triageQueue: vi.fn<SmartInboxApi['triageQueue']>(async (query) => {
      const omit = JSON.parse(query.omitThreads ?? '[]') as string[]
      const matches = available.filter(
        (card) =>
          (!query.accountId || query.accountId === card.accountId) &&
          (!query.threadId || query.threadId === card.threadId) &&
          (!query.senderAddress ||
            (card.id.kind === 'sender' && query.senderAddress === card.id.address)) &&
          !omit.includes(card.threadId),
      )
      return {
        reviewLookup: true,
        revision,
        cards: matches.filter(
          (card, index) => matches.findIndex((other) => sameId(card, other)) === index,
        ),
        cursor: null,
      }
    }),
    decideSender: vi.fn<SmartInboxApi['decideSender']>(async (input) => {
      const status = {
        ...result(input.clientActionId),
        ...(input.reason ? { ownerReason: input.reason, reasonRevision: 'revision-1' } : {}),
      }
      ledger.set(input.clientActionId, status)
      available = available.filter((card) => card.id.kind !== 'sender')
      return status
    }),
    reviewFilter: vi.fn<NonNullable<SmartInboxApi['reviewFilter']>>(async (input) => {
      const status = {
        ...result(input.clientActionId),
        ...(input.reason ? { ownerReason: input.reason, reasonRevision: 'revision-1' } : {}),
      }
      ledger.set(input.clientActionId, status)
      available = available.filter((card) => card.threadId !== input.threadId)
      return status
    }),
    editOwnerReason: vi.fn<NonNullable<SmartInboxApi['editOwnerReason']>>(
      async (_id, { reason }) => ({
        reason,
        reasonRevision: 'revision-2',
      }),
    ),
    reviewBucket: vi.fn<ReviewApi['reviewBucket']>(async (input) => {
      const status = result(input.clientActionId)
      ledger.set(input.clientActionId, status)
      if (input.threadId === low.threadId) available = available.filter((card) => card !== low)
      return status
    }),
    reviewOrganise: vi.fn<ReviewApi['reviewOrganise']>(async (_input, id) => id),
    reviewOrganiseStatus: vi.fn<ReviewApi['reviewOrganiseStatus']>(async () => ({
      status: 'applied',
      error: null,
    })),
    ownerAction: vi.fn<SmartInboxApi['ownerAction']>(async (id) => ledger.get(id) ?? result(id)),
    undoOwnerAction: vi.fn<SmartInboxApi['undoOwnerAction']>(async (id) => {
      available = cards
      const status = result(id)
      return { ...status, undo: { status: 'applied', error: null, mutationIds: [] } }
    }),
    listSenders: vi.fn(async () => ({ rows: [], cursor: null })),
    adoptScreenedDestination: vi.fn(async () => ({ accountId: 'studio', providerId: 'screened' })),
    resolveSenderAvatars: vi.fn(async () => ({ rows: [] })),
  } satisfies SmartInboxApi & ReviewApi
  Object.assign(adapter.api, { smartInbox: { ...smart, review: smart } })
  return {
    adapter,
    smart,
    first,
    representative,
    low,
    setCards: (...next: Card[]) => {
      available = next
      revision++
    },
    removeSender: () => {
      available = [low]
    },
    result,
  }
}

const tick = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}
const review = () => screen.getByRole('dialog', { name: 'Triage Inbox' })
const decisions = () => within(review()).getByRole('complementary', { name: 'Triage decisions' })
const progress = () => within(review()).getByLabelText('Triage progress').textContent
const open = async () => {
  await press('t', listbox())
  await tick()
}
async function press(key: string, target = document.activeElement ?? document.body, options = {}) {
  await act(async () => {
    fireEvent.keyDown(target, { key, ...options })
  })
}
async function click(element: Element) {
  await act(async () => {
    fireEvent.click(element)
  })
}

it('shows the full selected message and keeps Space available for reading', async () => {
  const { adapter } = await fixture()
  const openAttachment = vi.fn(adapter.api.openAttachment)
  adapter.api.openAttachment = openAttachment
  await mount(adapter)
  await open()

  const pane = within(review()).getByRole('article', { name: firstSubject })
  expect(within(pane).getByText(/photographs came through beautifully/)).toBeTruthy()
  await click(within(pane).getByRole('button', { name: /Print proof.pdf/ }))
  expect(openAttachment).toHaveBeenCalledWith('proof', 'Print proof.pdf')
  pane.focus()
  pane.scrollTop = 180
  const controls = decisions()
  controls.scrollTop = 90
  await press(' ')
  expect(progress()).toBe('1/2')

  await act(async () => adapter.emitChanged())
  await tick()
  expect(within(review()).getByRole('article', { name: firstSubject })).toBe(pane)
  expect(pane.scrollTop).toBe(180)
  expect(controls.scrollTop).toBe(90)
  expect(document.activeElement).toBe(pane)

  await click(within(review()).getByRole('button', { name: /Skip/ }))
  expect(progress()).toBe('2/2')
  expect(pane.scrollTop).toBe(0)
  expect(controls.scrollTop).toBe(0)
  expect(within(pane).queryByText(/photographs came through beautifully/)).toBeNull()
})

it('waits for an incoming body and shows its phishing warning on the first review render', async () => {
  const { adapter, first } = await fixture()
  const readThread = adapter.api.thread.getMockImplementation()
  adapter.api.thread.mockImplementation(async (id) => {
    const detail = await readThread?.(id)
    const message = detail?.messages.find((item) => item.id === first.messageId)
    if (message) {
      message.hasHtml = true
      message.subject = 'Account suspension pending'
    }
    return detail ?? null
  })
  const body = deferred<string>()
  adapter.api.messageHtml = vi.fn(() => body.promise)

  await mount(adapter)
  await open()
  expect(adapter.api.messageHtml).toHaveBeenCalledWith(first.messageId)
  expect(within(review()).queryByRole('article')).toBeNull()

  await act(async () => {
    body.resolve('<a href="https://outside.example/verify">Sign in to verify your account</a>')
  })
  const pane = within(review()).getByRole('article', { name: 'Account suspension pending' })
  expect(within(pane).getByText('Potential phishing')).toBeTruthy()
  expect(within(pane).getByText(/links to an unexpected domain/)).toBeTruthy()
})

it('retries the selected HTML with text available and ignores a late reply after advancing', async () => {
  const { adapter, first, low, setCards } = await fixture()
  const retry = deferred<string>()
  const readThread = adapter.api.thread.getMockImplementation()
  const firstDetail = await adapter.api.thread(first.threadId)
  const selected = firstDetail?.messages[0]
  if (!firstDetail || !selected || selected.id === first.messageId)
    throw new Error('Expected an older synthetic message in the first thread')
  selected.hasHtml = true
  selected.bodyText = 'Older representative full text'
  adapter.api.thread.mockImplementation(async (id) =>
    id === first.threadId ? structuredClone(firstDetail) : ((await readThread?.(id)) ?? null),
  )
  setCards({ ...first, messageId: selected.id }, low)
  const messageHtml = vi.fn(adapter.api.messageHtml)
  messageHtml.mockRejectedValueOnce(new Error('Offline')).mockReturnValueOnce(retry.promise)
  adapter.api.messageHtml = messageHtml

  await mount(adapter)
  await open()
  const pane = within(review()).getByRole('article', { name: firstSubject })
  expect(within(pane).getByText('Older representative full text')).toBeTruthy()
  expect(within(pane).getByText('Phishing check incomplete')).toBeTruthy()
  expect(within(pane).queryByText(/approve the warm grey/)).toBeNull()
  expect(within(review()).getByText('Reply uses the latest message in this thread.')).toBeTruthy()
  expect(messageHtml).toHaveBeenCalledWith(selected.id)
  await click(within(pane).getByRole('button', { name: 'Could not load formatted email. Retry' }))
  expect(within(pane).getByRole('button', { name: 'Retrying formatted email…' })).toBeTruthy()
  expect(messageHtml.mock.calls.filter(([id]) => id === selected.id)).toHaveLength(2)

  await click(within(review()).getByRole('button', { name: /Skip/ }))
  await act(async () => retry.resolve('<p>Late HTML for the old representative</p>'))
  expect(progress()).toBe('2/2')
  expect(within(pane).queryByText('Older representative full text')).toBeNull()
  expect(within(pane).queryByTitle('Message')).toBeNull()
})

it('opens Settings from the native menu and returns to the same triage card', async () => {
  const { adapter } = await fixture()
  await mount(adapter)
  await open()
  const heading = within(review()).getByRole('heading', { name: firstSubject })
  const focus = document.activeElement

  await act(async () => adapter.emitOpenSettings())
  const settings = screen.getByRole('dialog', { name: 'Settings' })
  expect(settings.contains(document.activeElement)).toBe(true)
  await press('Escape')
  await tick()

  expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull()
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBe(heading)
  expect(document.activeElement).toBe(focus)
})

it('keeps the same triage card and focus when Escape closes feedback', async () => {
  const { adapter } = await fixture()
  await mount(adapter)
  await open()
  const heading = within(review()).getByRole('heading', { name: firstSubject })
  const focus = document.activeElement

  vi.useRealTimers()
  await act(async () => adapter.emitFeedback())
  await waitFor(() => expect(review().querySelector('agentation-toolbar')).toBeTruthy())
  await press('Escape')

  expect(review().querySelector('agentation-toolbar')).toBeNull()
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBe(heading)
  expect(document.activeElement).toBe(focus)
})

it('lets feedback consume HTML message keys before triage can act', async () => {
  const { adapter, first, smart } = await fixture()
  const readThread = adapter.api.thread.getMockImplementation()
  adapter.api.thread.mockImplementation(async (id) => {
    const detail = await readThread?.(id)
    const message = detail?.messages.find((message) => message.id === first.messageId)
    if (message) message.hasHtml = true
    return detail ?? null
  })
  adapter.api.messageHtml = async () => '<p>Formatted fixture</p>'
  await mount(adapter)
  await open()
  const frame = within(review()).getByTitle('Message')
  frame.focus()

  vi.useRealTimers()
  await act(async () => adapter.emitFeedback())
  await waitFor(() => expect(review().querySelector('agentation-toolbar')).toBeTruthy())

  const messageKey = async (key: string) => {
    const event = new KeyboardEvent('keydown', { key, cancelable: true })
    await act(async () => {
      frame.dispatchEvent(new CustomEvent('amc:message-keydown', { bubbles: true, detail: event }))
    })
  }
  await messageKey('2')
  expect(smart.reviewBucket).not.toHaveBeenCalled()
  await messageKey('Escape')
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
  expect(review().querySelector('agentation-toolbar')).toBeNull()
})

it('keeps one card, isolates cursor commits, and clears skips on exit and restart', async () => {
  const { adapter } = await fixture()
  await mount(adapter)
  const initial = listbox()
  initial.focus()
  await open()
  expect(progress()).toBe('1/2')
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
  expect(document.activeElement).toBe(
    within(review()).getByRole('heading', { name: 'Triage Inbox' }),
  )
  initial.focus()
  expect(review().contains(document.activeElement)).toBe(true)
  expect(within(review()).queryByText('Loading triage queue…')).toBeNull()
  expect(review().querySelector('[aria-live="polite"]')).toBeTruthy()
  await press(' ', within(review()).getByRole('button', { name: /^Archive/ }))
  expect(progress()).toBe('1/2')
  commits.clear()
  await press(' ')
  expect(progress()).toBe('2/2')
  expect(within(review()).getAllByRole('article')).toHaveLength(1)
  expect(commits.get('ReviewCard')).toBe(1)
  expect(commits.get('ReviewProgress')).toBe(1)
  expectBudget({
    workspace: 0,
    sidebar: 0,
    list: 0,
    reader: 0,
    composer: 0,
    rows: 0,
    reviewCard: 1,
    reviewProgress: 1,
  })
  await press('Escape')
  await tick()
  expect(document.activeElement).toBe(initial)
  expect(listbox()).toBe(initial)
  cleanup()
  await mount(adapter)
  await open()
  expect(progress()).toBe('1/2')
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
  expect(within(review()).getByText('Action history (1)')).toBeTruthy()
  await press('u')
  expect(progress()).toBe('1/2')
})

it('checks the live queue at the end and retries a failed refresh before showing All clear', async () => {
  const { adapter, smart, low, setCards } = await fixture()
  await mount(adapter)
  await open()
  await press('a')
  const staleEnd = deferred<TriageQueuePage>()
  smart.triageQueue.mockImplementationOnce(async (query) => {
    expect(query).toEqual({ accountId: undefined, limit: 100 })
    return staleEnd.promise
  })
  setCards()
  await press(' ')
  expect(within(review()).getByText('Checking review…')).toBeTruthy()
  expect(within(review()).queryByText('All clear')).toBeNull()

  // A revision arrives while the empty response is in flight.
  setCards(low)
  const id = '3bc6143c-353f-4cae-a6a3-67b02f4d9615'
  const hint = 'The Engine did not respond in time. Check that your Host is online and reachable.'
  smart.triageQueue.mockRejectedValueOnce(
    new Error(
      `Error invoking remote method 'amc:triageQueue': Error: ${hint}\nEngineError · Request ${id}`,
    ),
  )
  await act(async () => adapter.emitChanged())
  await act(async () =>
    staleEnd.resolve({ reviewLookup: true, cards: [], revision: 11, cursor: null }),
  )
  expect(within(review()).getByRole('alert').textContent).toContain(
    `${hint}\nEngineError · Request ${id}`,
  )
  expect(within(review()).queryByText('All clear')).toBeNull()
  await click(within(review()).getByRole('button', { name: 'Retry' }))
  expect(within(review()).getByText('1 skipped')).toBeTruthy()

  // Once the skipped card leaves the Engine queue, the live check can show All clear.
  setCards()
  await act(async () => adapter.emitChanged())
  expect(within(review()).getByText('All clear')).toBeTruthy()
})

it.each([false, true])(
  'opens a fresh queue after a saved All clear (restart: %s)',
  async (restart) => {
    const { adapter, smart, first, low, setCards } = await fixture()
    setCards(first)
    await mount(adapter)
    await open()
    await press('a')
    expect(within(review()).getByText('All clear')).toBeTruthy()
    await press('Escape')
    await tick()
    if (restart) {
      cleanup()
      await mount(adapter)
    }

    // Neither the persisted review nor the replica has received a queue change event.
    setCards(first, low)
    const queue = smart.triageQueue.getMockImplementation()
    if (!queue) throw new Error('Expected synthetic queue')
    const live = await queue({ limit: 100 })
    const pending = deferred<TriageQueuePage>()
    smart.triageQueue.mockClear().mockImplementationOnce(() => pending.promise)
    await open()
    expect(smart.triageQueue).toHaveBeenCalledExactlyOnceWith({
      accountId: undefined,
      limit: 100,
    })
    expect(within(review()).queryByText('All clear')).toBeNull()
    expect(within(review()).getByText('Loading triage queue…')).toBeTruthy()
    await act(async () => pending.resolve(live))
    expect(progress()).toBe('1/2')
    expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
    await press(' ')
    expect(progress()).toBe('2/2')
    expect(
      within(review()).getByRole('heading', { name: 'Invoice for the spring issue' }),
    ).toBeTruthy()
  },
)

it('guards an unconfirmed decision when fresh entry gives its card a new position', async () => {
  const { adapter, first, low, setCards, smart } = await fixture()
  smart.decideSender.mockRejectedValueOnce(new Error('Connection dropped'))
  await mount(adapter)
  await open()
  await press('a')
  expect(smart.decideSender).toHaveBeenCalledTimes(1)
  await press('Escape')
  await tick()

  setCards(low, first)
  await open()
  await press(' ')
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
  await press('a')
  expect(smart.decideSender).toHaveBeenCalledTimes(1)
  expect(
    within(review()).getByText(/Retry the unconfirmed decision from action history/),
  ).toBeTruthy()
})

it('opens new cards found at the end even without a replica event', async () => {
  const { adapter, first, low, setCards } = await fixture()
  setCards(first)
  await mount(adapter)
  await open()
  setCards(low, first)
  await press('a')
  expect(progress()).toBe('2/2')
  expect(
    within(review()).getByRole('heading', { name: 'Invoice for the spring issue' }),
  ).toBeTruthy()
  expect(within(review()).queryByText('All clear')).toBeNull()
  await press('2')
  expect(within(review()).getByText('All clear')).toBeTruthy()
})

it('appends newly eligible cards without moving focus or committing the open card', async () => {
  const { adapter, first, low, setCards, smart } = await fixture()
  setCards(first)
  await mount(adapter)
  await open()
  const article = within(review()).getByRole('article')
  const focus = within(decisions()).getByRole('button', { name: /^Filter out/ })
  focus.focus()
  const queue = smart.triageQueue.getMockImplementation()
  if (!queue) throw new Error('Expected synthetic queue')
  const previous = await queue({ limit: 100 })
  const pending = deferred<TriageQueuePage>()
  smart.triageQueue.mockImplementationOnce(() => pending.promise)
  commits.clear()
  await act(async () => adapter.emitChanged())
  expect(progress()).toBe('1/1')
  expect(within(review()).queryByText('Checking review…')).toBeNull()
  setCards(low, first)
  await act(async () => adapter.emitChanged())
  await act(async () => pending.resolve(previous))

  expect(progress()).toBe('1/2')
  expect(within(review()).getByRole('article')).toBe(article)
  expect(document.activeElement).toBe(focus)
  expectBudget({ workspace: 0, list: 0, reader: 0, reviewCard: 0, reviewProgress: 1 })
  commits.clear()
  await act(async () => adapter.emitChanged())
  expectBudget({ workspace: 0, list: 0, reader: 0, reviewCard: 0, reviewProgress: 0 })
  await press(' ', within(review()).getByRole('heading', { name: 'Triage Inbox' }))
  expect(progress()).toBe('2/2')
  expect(
    within(review()).getByRole('heading', { name: 'Invoice for the spring issue' }),
  ).toBeTruthy()
})

it('keeps a grouped sender at the same position after a representative Bucket correction', async () => {
  const { adapter, smart, first, representative } = await fixture()
  await mount(adapter)
  await open()
  await press('2')
  expect(smart.reviewBucket).toHaveBeenCalledWith(
    expect.objectContaining({
      threadId: first.threadId,
      intent: 'review',
      expectedRevision: 42,
      bucket: 'Action',
    }),
  )
  expect(progress()).toBe('1/2')
  expect(within(review()).getByRole('heading', { name: 'Sunday at the studio' })).toBeTruthy()
  await press('u')
  expect(smart.undoOwnerAction).toHaveBeenCalledWith(
    smart.reviewBucket.mock.calls[0][0].clientActionId,
  )
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
  await press('1', document.activeElement ?? review(), { repeat: true })
  expect(smart.reviewBucket).toHaveBeenCalledTimes(1)
  expect(smart.triageQueue).toHaveBeenCalledWith(
    expect.objectContaining({
      omitThreads: JSON.stringify([first.threadId]),
    }),
  )
  expect(representative.threadId).not.toBe(first.threadId)
})

it('finishes after filing every Thread in a new sender group', async () => {
  const { adapter, first, representative, low, setCards } = await fixture()
  setCards(first, representative)
  await mount(adapter)
  await open()

  await press('2')
  expect(within(review()).getByRole('heading', { name: 'Sunday at the studio' })).toBeTruthy()
  await press('2')
  expect(within(review()).getByText('All clear')).toBeTruthy()
  expect(progress()).toBe('1/1')

  await act(async () => adapter.emitChanged())
  expect(within(review()).getByText('All clear')).toBeTruthy()
  setCards(first, representative, low)
  await act(async () => adapter.emitChanged())
  expect(progress()).toBe('2/2')
  expect(
    within(review()).getByRole('heading', { name: 'Invoice for the spring issue' }),
  ).toBeTruthy()
  await press('2')
  expect(within(review()).getByText('All clear')).toBeTruthy()

  await press('Escape')
  await tick()
  await open()
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
  await press('Escape')
  await tick()
  setCards()
  await open()
  expect(within(review()).getByText('All clear')).toBeTruthy()
})

it('finishes when an Archive settles before the Engine queue catches up', async () => {
  const { adapter, low, setCards } = await fixture()
  setCards(low)
  await mount(adapter)
  await open()
  await press('e')
  expect(within(review()).getByText('Waiting for queued actions')).toBeTruthy()

  await tick(2000)
  expect(within(review()).getByText('All clear')).toBeTruthy()
  await press('u')
  await tick(2000)
  expect(
    within(review()).getByRole('heading', { name: 'Invoice for the spring issue' }),
  ).toBeTruthy()
})

it('updates the Sender row on an open low-confidence card after replica sync', async () => {
  const { adapter, low, setCards, smart } = await fixture()
  const detail = await adapter.api.thread(low.threadId)
  if (!detail) throw new Error('Missing synthetic Thread')
  const readThread = adapter.api.thread.getMockImplementation()
  detail.thread.inboxSender = {
    accountId: low.accountId,
    address: 'person@example.test',
    messageId: low.messageId,
    status: 'new',
    revision: 1,
  }
  adapter.api.thread.mockImplementation(async (id) =>
    id === low.threadId ? structuredClone(detail) : ((await readThread?.(id)) ?? null),
  )
  setCards(low)
  await mount(adapter)
  await open()
  const card = within(review()).getByRole('article')
  const controls = decisions()
  const heading = document.activeElement
  expect(within(controls).getByRole('button', { name: /^Accept sender/ })).toBeTruthy()
  Object.assign(detail.thread.inboxSender, { decision: 'accept', status: 'known', revision: 2 })
  await act(async () => adapter.emitChanged())
  await tick()
  expect(within(controls).getByText('Accepted')).toBeTruthy()
  expect(within(controls).queryByRole('button', { name: /^Accept sender/ })).toBeNull()
  expect(within(review()).getByRole('article')).toBe(card)
  expect(decisions()).toBe(controls)
  expect(document.activeElement).toBe(heading)

  const sender = within(controls).getByRole('group', { name: 'Sender screening' })
  const thread = within(controls).getByRole('group', { name: 'This thread' })
  const buckets = within(thread).getByRole('group', { name: 'Keep in Inbox · Choose a bucket' })
  expect(within(sender).getByText('Accepted')).toBeTruthy()
  expect(within(sender).getByRole('button', { name: /^Block sender/ })).toBeTruthy()
  expect(within(sender).queryByRole('button', { name: /^Filter out/ })).toBeNull()
  expect(within(thread).getByText('Suggested: Filter out')).toBeTruthy()
  expect(within(thread).getByRole('button', { name: /^Filter out/ })).toBeTruthy()
  expect(within(controls).queryByText('Low confidence')).toBeNull()
  expect(within(buckets).getByRole('button', { name: 'Newsletters 7' })).toBeTruthy()
  await press('a')
  await press('a')
  expect(smart.decideSender).not.toHaveBeenCalled()
  expect(within(review()).getByText(/Sender already accepted/)).toBeTruthy()
  expect(within(review()).queryByText(/Action history/)).toBeNull()
  expect(within(review()).getByRole('article')).toBe(card)
  expect(document.activeElement).toBe(heading)
  await press('7', within(review()).getByRole('heading', { name: 'Triage Inbox' }))
  expect(smart.reviewBucket).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ intent: 'review', threadId: low.threadId, bucket: 'Newsletters' }),
  )
  expect(smart.reviewFilter).not.toHaveBeenCalled()
  expect(smart.decideSender).not.toHaveBeenCalled()
  expect(within(review()).getByText('All clear')).toBeTruthy()
})

it.each(['Accept', 'Block', 'already applied', 'revision conflict'] as const)(
  'handles a low-confidence Sender decision when the rule is %s',
  async (scenario) => {
    const { adapter, low, setCards, smart, result } = await fixture()
    const detail = await adapter.api.thread(low.threadId)
    if (!detail) throw new Error('Missing synthetic Thread')
    const readThread = adapter.api.thread.getMockImplementation()
    detail.thread.inboxSender = {
      accountId: low.accountId,
      address: 'person@example.test',
      messageId: low.messageId,
      status: 'new',
      revision: 2,
    }
    adapter.api.thread.mockImplementation(async (id) =>
      id === low.threadId ? structuredClone(detail) : ((await readThread?.(id)) ?? null),
    )
    const message =
      'The sender rule changed while saving the decision. Choose Accept or Block again.'
    smart.decideSender.mockImplementation(async (input) => {
      if (scenario === 'revision conflict') throw new Error(`Review rejected: ${message}`)
      setCards()
      return {
        ...result(input.clientActionId),
        ...(scenario === 'already applied' ? { alreadyApplied: true } : {}),
      }
    })
    setCards(low)
    await mount(adapter)
    await open()
    await press(scenario === 'Block' ? 'x' : 'a')
    const input = smart.decideSender.mock.calls[0][0]
    expect(input.expectedRevision).toBe(2)
    expect(smart.decideSender).toHaveBeenCalledTimes(1)
    if (scenario === 'revision conflict') {
      expect(
        within(review()).getByText(
          (text) =>
            text.startsWith('Accept person@example.test · Failed.') &&
            text.includes(message) &&
            text.includes('Error · Request'),
        ),
      ).toBeTruthy()
      expect(within(review()).getByText('Suggested: Filter out')).toBeTruthy()
    } else {
      expect(within(review()).getByText('All clear')).toBeTruthy()
      if (scenario === 'already applied') {
        await press('u')
        expect(smart.undoOwnerAction).not.toHaveBeenCalled()
      }
    }
  },
)

it.each(['f', '2', 'e'])(
  'keeps the reviewed target usable after an unrelated Thread revision change (%s)',
  async (key) => {
    const { adapter, low, setCards, smart } = await fixture()
    const card = { ...low, bucketTarget: { messageId: low.messageId, revision: 'bucket-1' } }
    setCards(card)
    await mount(adapter)
    await open()
    setCards({ ...card, threadRevision: card.threadRevision + 1 })
    await press(key)
    if (key === 'f') {
      expect(smart.reviewFilter).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          expectedRevision: card.threadRevision,
          expectedInboxMessageIds: [card.messageId],
        }),
      )
    } else if (key === '2') {
      expect(smart.reviewBucket).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          expectedRevision: card.threadRevision,
          expectedBucketTarget: card.bucketTarget,
        }),
      )
    } else {
      expect(smart.reviewOrganise).toHaveBeenCalledExactlyOnceWith(
        { kind: 'archive', threadId: card.threadId, reviewedInboxMessageIds: [card.messageId] },
        expect.any(String),
        card.messageId,
      )
    }
  },
)

it('keeps the old card on a stale write and refreshes to the next eligible card', async () => {
  const { adapter, removeSender, smart } = await fixture()
  await mount(adapter)
  await open()
  removeSender()
  await press('e')
  expect(smart.reviewOrganise).not.toHaveBeenCalled()
  expect(within(review()).getByRole('alert').textContent).toContain('This card changed')
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
  await click(within(review()).getByRole('button', { name: 'Retry' }))
  expect(progress()).toBe('2/2')
})

it('retries a dropped decision acknowledgment with the same id and surfaces partial Block after exit', async () => {
  const { adapter, smart, result } = await fixture()
  smart.decideSender.mockRejectedValueOnce(new Error('Connection dropped'))
  await mount(adapter)
  await open()
  await press('x')
  expect(smart.decideSender).toHaveBeenCalledTimes(1)
  expect(progress()).toBe('1/2')
  const id = smart.decideSender.mock.calls[0][0].clientActionId
  smart.decideSender.mockResolvedValueOnce(result(id, 'pending'))
  await click(within(review()).getByText('Action history (1)'))
  await click(within(review()).getByRole('button', { name: 'Retry decision' }))
  expect(smart.decideSender.mock.calls[1][0].clientActionId).toBe(id)
  expect(progress()).toBe('2/2')
  await press('Escape', within(review()).getByRole('heading', { name: 'Triage Inbox' }))
  smart.ownerAction.mockResolvedValueOnce({
    ...result(id, 'partial'),
    error: 'One message remained in Inbox',
  })
  await tick(2000)
  await open()
  await click(within(review()).getByText('Action history (1)'))
  expect(within(review()).getByText('One message remained in Inbox')).toBeTruthy()
  await click(within(review()).getByRole('button', { name: /^Undo$/ }))
  expect(smart.undoOwnerAction).toHaveBeenCalledWith(id)
})

it('opens the real reply composer, leaves a draft, and returns to the same card', async () => {
  const { adapter, smart } = await fixture()
  await mount(adapter)
  await open()
  await press('r')
  const dialog = screen.getByRole('dialog', { name: 'Compose' })
  expect(adapter.api.startCompose).toHaveBeenCalledWith({
    mode: 'reply',
    accountId: 'studio',
    threadId: 'thread-1',
  })
  const subject = within(dialog).getByRole('textbox', { name: 'Subject' })
  const editor = within(dialog).getByRole('textbox', { name: 'Message body' })
  await press('t', subject)
  await press('x', editor)
  await press('a', dialog)
  expect(smart.decideSender).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog', { name: /Block/ })).toBeNull()
  expect(screen.queryByRole('dialog', { name: 'Triage Inbox' })).toBeNull()
  expect(adapter.api.startCompose).toHaveBeenCalledTimes(1)
  await click(within(dialog).getByRole('button', { name: /minimi[sz]e/i }))
  await tick()
  expect(progress()).toBe('1/2')
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
})

it('uses the Inbox heading when review starts without a focused control', async () => {
  const { adapter } = await fixture()
  await mount(adapter)
  await press('t', document.body)
  await tick()
  await press('Escape')
  await tick()
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Inbox', level: 2 }))
})

it('uses the Snooze picker and exact Organise Undo for the representative Thread', async () => {
  const { adapter, smart, first } = await fixture()
  await mount(adapter)
  await open()
  await press('s')
  const picker = screen.getByRole('dialog', { name: 'Snooze Thread' })
  await press('e', within(picker).getByLabelText('Return to Inbox'))
  expect(smart.reviewOrganise).not.toHaveBeenCalled()
  await click(within(picker).getByRole('button', { name: 'Snooze' }))
  await tick()
  const [input, id, messageId] = smart.reviewOrganise.mock.calls[0]
  expect(input).toMatchObject({ kind: 'snooze', threadId: first.threadId })
  expect(messageId).toBe(first.messageId)
  expect(progress()).toBe('1/2')
  await press('u')
  expect(smart.reviewOrganise.mock.calls[1][0]).toEqual({
    kind: 'undo',
    threadId: first.threadId,
    mutationId: id,
  })
  await tick(2000)
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
})

it('preserves scope and notification navigation when an older queue load finishes late', async () => {
  const { adapter, smart } = await fixture()
  const target = (await adapter.api.thread('thread-3'))?.thread
  if (!target) throw new Error('Expected notification Thread')
  let notify: ((thread: NonNullable<typeof target>) => void) | undefined
  adapter.api.onOpenThread = (callback) => {
    notify = callback
    return () => {
      notify = undefined
    }
  }
  const previous = deferred<TriageQueuePage>()
  smart.triageQueue.mockImplementationOnce(() => previous.promise)
  await mount(adapter)
  await open()
  expect(within(review()).getByText('Loading triage queue…')).toBeTruthy()
  await act(async () => {
    notify?.(target)
  })
  expect(screen.queryByRole('dialog', { name: 'Triage Inbox' })).toBeNull()
  expect(row(target.subject).getAttribute('aria-selected')).toBe('true')
  await press('1', listbox(), { metaKey: true })
  await open()
  expect(smart.triageQueue).toHaveBeenCalledWith({ accountId: 'studio', limit: 100 })
  expect(progress()).toBe('1/2')
  await act(async () =>
    previous.resolve({ reviewLookup: true, cards: [], cursor: null, revision: 8 }),
  )
  expect(progress()).toBe('1/2')
  await press('Escape')
  await tick()
  await press('0', listbox(), { metaKey: true })
  await open()
  expect(smart.triageQueue.mock.calls.filter(([query]) => query.limit === 100)).toHaveLength(3)
})

it('keeps ordinary Shift+T, Inbox T, and sequence G then T distinct', async () => {
  const { adapter, smart } = await fixture()
  await mount(adapter)
  await press('T', listbox(), { shiftKey: true })
  await tick()
  const handoff = screen.getByRole('dialog', { name: /Hand off/i })
  expect(smart.triageQueue).not.toHaveBeenCalled()
  await press('Escape', handoff)
  await tick()
  await press('g', listbox())
  await press('t', listbox())
  expect(screen.queryByRole('dialog', { name: 'Triage Inbox' })).toBeNull()
  expect(screen.getByRole('heading', { name: 'Sent', level: 2 })).toBeTruthy()
  await press('g', document.body)
  await press('i', document.body)
  await open()
  expect(progress()).toBe('1/2')
})

it('accepts the shown Account-scoped Sender and skips its whole group', async () => {
  const { adapter, smart } = await fixture()
  await mount(adapter)
  await open()
  await press('a')
  expect(smart.decideSender).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      accountId: 'studio',
      address: 'mina.park@example.test',
      expectedRevision: 1,
      decision: 'accept',
    }),
  )
  expect(progress()).toBe('2/2')
})

it.each([false, true])(
  'undoes a queued Reply by exact Outbox ID (lost acknowledgement: %s)',
  async (lostAck) => {
    const { adapter } = await fixture()
    const submit = adapter.api.sendDraft
    const send = vi.spyOn(adapter.api, 'sendDraft').mockImplementation(async (request) => ({
      ...(await submit(request)),
      undoRemainingMs: 5000,
    }))
    const cancel = vi.spyOn(adapter.api, 'cancelSend')
    if (lostAck) {
      const outbox = adapter.api.outbox
      cancel.mockImplementationOnce(async (id) => {
        vi.spyOn(adapter.api, 'outbox').mockImplementation(async () =>
          (await outbox()).map((item) =>
            item.id === id ? { ...item, status: 'cancelled' } : item,
          ),
        )
        throw new Error('Connection dropped after cancellation')
      })
    }
    await mount(adapter)
    await open()
    await press(' ')
    await press('r')
    const composer = screen.getByRole('dialog', { name: 'Compose' })
    expect(send).not.toHaveBeenCalled()
    await click(within(composer).getByRole('button', { name: /^Send ⌘/ }))
    await tick()
    expect(within(review()).getByText('1 skipped')).toBeTruthy()
    expect(within(review()).getByText('1 card is awaiting a queued action.')).toBeTruthy()
    expect(send).toHaveBeenCalledOnce()
    await press('u')
    expect(cancel).toHaveBeenCalledExactlyOnceWith(send.mock.calls[0][0].id)
    if (lostAck) await tick(2000)
    expect(progress()).toBe('2/2')
    expect(
      within(review()).getByRole('heading', { name: 'Invoice for the spring issue' }),
    ).toBeTruthy()
  },
)

it('does not apply a second key to a card that has not rendered yet', async () => {
  const { adapter, smart, low } = await fixture()
  await mount(adapter)
  await open()
  const heading = within(review()).getByRole('heading', { name: 'Triage Inbox' })
  await act(async () => {
    fireEvent.keyDown(heading, { key: ' ' })
    expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
    fireEvent.keyDown(heading, { key: '2' })
  })
  expect(smart.reviewBucket).not.toHaveBeenCalled()
  expect(progress()).toBe('2/2')
  await press('2')
  expect(smart.reviewBucket).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ threadId: low.threadId, bucket: 'Action' }),
  )
})

it('records a queued Reply even when a notification closes triage during composition', async () => {
  const { adapter } = await fixture()
  const target = (await adapter.api.thread('thread-3'))?.thread
  if (!target) throw new Error('Expected notification Thread')
  let notify: (() => void) | undefined
  adapter.api.onOpenThread = (callback) => {
    notify = () => callback(target)
    return () => {
      notify = undefined
    }
  }
  await mount(adapter)
  await open()
  await press('r')
  const composer = screen.getByRole('dialog', { name: 'Compose' })
  await act(async () => notify?.())
  await click(within(composer).getByRole('button', { name: /^Send ⌘/ }))
  await tick()
  await open()
  await click(within(review()).getByText('Action history (1)'))
  expect(within(review()).getByRole('button', { name: 'Open Outbox' })).toBeTruthy()
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
})

it('restarts invalidated pagination and revisits only skipped cards still in the queue', async () => {
  const { adapter, smart, low, setCards, first } = await fixture()
  const queue = smart.triageQueue.getMockImplementation()
  if (!queue) throw new Error('Expected synthetic queue')
  smart.triageQueue
    .mockResolvedValueOnce({ reviewLookup: true, revision: 9, cards: [low], cursor: 'old' })
    .mockRejectedValueOnce(new Error('Triage queue changed. Start a fresh snapshot.'))
  smart.triageQueue.mockImplementation(async (input) => {
    const page = await queue(input)
    if (input.limit !== 100 || page.cards.length < 2) return page
    return input.cursor
      ? { ...page, cards: page.cards.slice(1) }
      : { ...page, cards: page.cards.slice(0, 1), cursor: 'next-page' }
  })
  await mount(adapter)
  await open()
  expect(progress()).toBe('1/2')
  expect(smart.triageQueue.mock.calls.slice(0, 4).map(([input]) => input.cursor)).toEqual([
    undefined,
    'old',
    undefined,
    'next-page',
  ])
  await press(' ')
  await press(' ')
  expect(within(review()).getByRole('heading', { name: '2 skipped' })).toBeTruthy()
  expect(within(review()).queryByText('All clear')).toBeNull()

  setCards(first)
  const revisit = within(review()).getByRole('button', { name: 'Review skipped' })
  revisit.focus()
  await click(revisit)
  expect(document.activeElement).toBe(
    within(review()).getByRole('heading', { name: 'Triage Inbox' }),
  )
  expect(progress()).toBe('1/1')
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
  await press(' ')
  expect(within(review()).getByText('1 skipped')).toBeTruthy()
  await press('u')
  expect(within(review()).getByRole('heading', { name: firstSubject })).toBeTruthy()
})

it.each(['f', 'Enter'])('filters with %s, records it, and restores it with U', async (key) => {
  const { adapter, smart, first, low, setCards } = await fixture()
  const card = key === 'Enter' ? low : first
  setCards(card)
  await mount(adapter)
  await open()
  const article = within(review()).getByRole('article')
  const subject = within(article).getByRole('heading', { level: 2 }).textContent
  expect(within(review()).getByRole('button', { name: 'Filter out F' })).toBeTruthy()
  if (key === 'Enter') {
    await press('Enter', undefined, { repeat: true })
    const archive = within(decisions()).getByRole('button', { name: 'Archive E' })
    archive.focus()
    await press('Enter')
    within(review()).getByRole('heading', { name: 'Triage Inbox' }).focus()
  } else {
    await press('Enter')
  }
  expect(smart.reviewFilter).not.toHaveBeenCalled()
  await press(key)
  expect(smart.reviewFilter).toHaveBeenCalledExactlyOnceWith({
    threadId: card.threadId,
    expectedRevision: card.threadRevision,
    expectedInboxMessageIds: [card.messageId],
    decision: 'filter.filtered',
    clientActionId: expect.any(String),
    source: 'triage-key',
  })
  await click(within(review()).getByText('Action history (1)'))
  expect(within(within(review()).getByRole('list')).getByText('Filter out · Applied')).toBeTruthy()
  await press('u')
  expect(smart.undoOwnerAction).toHaveBeenCalledWith(
    smart.reviewFilter.mock.calls[0][0].clientActionId,
  )
  expect(within(review()).getByRole('heading', { level: 2, name: subject ?? '' })).toBeTruthy()
})

it('keeps Shift+F and Shift+X inactive when private reasons are disabled', async () => {
  vi.stubEnv('VITE_AMC_PRIVATE_TRIAGE_REASONS', '0')
  const { adapter, smart } = await fixture()
  await mount(adapter)
  await open()
  await press('F', undefined, { shiftKey: true })
  await press('X', undefined, { shiftKey: true })
  expect(within(review()).queryByRole('textbox', { name: /reason/ })).toBeNull()
  expect(smart.reviewFilter).not.toHaveBeenCalled()
  expect(smart.decideSender).not.toHaveBeenCalled()
})

it.each([
  { key: 'F', label: 'Filter out reason' },
  { key: 'X', label: 'Block sender reason' },
])(
  'opens the inline $label with Shift, cancels with Esc, submits on Enter, and edits from history',
  async ({ key, label }) => {
    const { adapter, smart } = await fixture()
    await mount(adapter)
    await open()
    const heading = within(review()).getByRole('heading', { name: firstSubject })
    const action = key === 'F' ? smart.reviewFilter : smart.decideSender
    await press(key, undefined, { shiftKey: true })
    const input = within(review()).getByRole('textbox', { name: label })
    expect(document.activeElement).toBe(input)
    await press('Escape', input)
    expect(within(review()).queryByRole('textbox', { name: label })).toBeNull()
    expect(within(review()).getByRole('heading', { name: firstSubject })).toBe(heading)
    expect(action).not.toHaveBeenCalled()

    await press(key, undefined, { shiftKey: true })
    const reopened = within(review()).getByRole('textbox', { name: label })
    commits.clear()
    fireEvent.change(reopened, { target: { value: 'Synthetic note' } })
    expectBudget({ workspace: 0, list: 0, reader: 0, reviewCard: 0 })
    const form = reopened.closest('form')
    if (!form) throw new Error('Expected the inline reason form')
    // jsdom does not perform the browser's implicit form submission on Enter.
    await press('Enter', reopened)
    await act(async () => {
      fireEvent.submit(form)
    })
    expect(action).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: 'Synthetic note' }),
    )

    await click(within(review()).getByText('Action history (1)'))
    await click(within(review()).getByRole('button', { name: 'View or edit reason' }))
    const edit = within(review()).getByRole('textbox', { name: 'Action reason' })
    expect((edit as HTMLInputElement).value).toBe('Synthetic note')
    expect(JSON.stringify(localStorage)).not.toContain('Synthetic note')
    fireEvent.change(edit, { target: { value: 'Updated synthetic note' } })
    await click(within(review()).getByRole('button', { name: 'Apply' }))
    expect(smart.editOwnerReason).toHaveBeenCalledExactlyOnceWith(
      action.mock.calls[0][0].clientActionId,
      expect.objectContaining({
        reason: 'Updated synthetic note',
        expectedReasonRevision: 'revision-1',
      }),
    )
  },
)

it.each(['list', 'reader'] as const)(
  'filters from the %s with ! instead of the bucket key',
  async (area) => {
    const { adapter, smart, result } = await fixture({ empty: true })
    const pending = deferred<OwnerActionStatus>()
    const filterThread = vi.fn<NonNullable<SmartInboxApi['filterThread']>>(() => pending.promise)
    Object.assign(adapter.api, { smartInbox: { ...smart, review: smart, filterThread } })
    await mount(adapter)
    const target = area === 'list' ? listbox() : reader()
    await press('!', target, { code: 'Digit1', shiftKey: true })
    await press('!', target, { code: 'Digit1', shiftKey: true, repeat: true })
    expect(filterThread).toHaveBeenCalledExactlyOnceWith('thread-1', expect.any(String))
    expect(adapter.api.startCompose).not.toHaveBeenCalled()
    expect(smart.reviewFilter).not.toHaveBeenCalled()
    expect(row(firstSubject)).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Filter out' }).disabled).toBe(
      true,
    )
    await act(async () => pending.resolve(result(filterThread.mock.calls[0][1])))
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Filter out' }).disabled).toBe(
      false,
    )
  },
)

it.each(['list', 'reader'] as const)(
  'still opens a Forward draft with F from the %s',
  async (area) => {
    const { adapter, smart, result } = await fixture()
    const filterThread = vi.fn(async (_id: string, actionId: string) => result(actionId))
    Object.assign(adapter.api, { smartInbox: { ...smart, review: smart, filterThread } })
    await mount(adapter)
    await press('f', area === 'list' ? listbox() : reader(), { code: 'KeyF' })
    expect(adapter.api.startCompose).toHaveBeenCalledExactlyOnceWith({
      accountId: 'studio',
      mode: 'forward',
      threadId: 'thread-1',
    })
    expect(screen.getByRole('dialog', { name: 'Compose' })).toBeTruthy()
    expect(filterThread).not.toHaveBeenCalled()
  },
)

it('leaves ! available for typing in the search and composer fields', async () => {
  const { adapter, smart, result } = await fixture()
  const filterThread = vi.fn(async (_id: string, actionId: string) => result(actionId))
  Object.assign(adapter.api, { smartInbox: { ...smart, review: smart, filterThread } })
  await mount(adapter)

  const typeBang = async (field: HTMLElement) => {
    field.focus()
    await act(async () => {
      expect(fireEvent.keyDown(field, { key: '!', code: 'Digit1', shiftKey: true })).toBe(true)
    })
  }
  await typeBang(screen.getByRole('textbox', { name: /Search mail/ }))
  await press('f', listbox(), { code: 'KeyF' })
  const composer = screen.getByRole('dialog', { name: 'Compose' })
  await typeBang(within(composer).getByRole('textbox', { name: 'Subject' }))
  await typeBang(within(composer).getByRole('textbox', { name: 'Message body' }))

  expect(filterThread).not.toHaveBeenCalled()
})

it('offers Filter out in the toolbar and targets the right-clicked Inbox row', async () => {
  const { adapter, smart, result } = await fixture()
  const filterThread = vi.fn(async (_id: string, actionId: string) => result(actionId))
  Object.assign(adapter.api, { smartInbox: { ...smart, review: smart, filterThread } })
  await mount(adapter)
  const filter = screen.getByRole('button', { name: 'Filter out' })
  act(() => filter.focus())
  expect(screen.getByRole('tooltip').textContent).toBe('Filter out!')
  await click(filter)
  await act(async () => fireEvent.contextMenu(row('Sunday at the studio')))
  await click(
    within(screen.getByRole('menu', { name: 'Thread actions' })).getByRole('menuitem', {
      name: 'Filter out',
    }),
  )
  expect(filterThread.mock.calls.map(([id]) => id)).toEqual(['thread-1', 'thread-2'])
  expect(reader()).toBeTruthy()
})

it.each(['toolbar', 'context menu'] as const)(
  'restores a filtered Thread via the %s',
  async (entry) => {
    const { adapter, smart, result } = await fixture()
    const detail = await adapter.api.thread('thread-1')
    if (!detail) throw new Error('Expected synthetic Thread')
    const labelId = 'studio:filtered'
    let restored = false
    const visible = { ...detail.thread, labelIds: [labelId] }
    const labels = await adapter.api.labels(null)
    adapter.api.labels.mockResolvedValue([
      ...labels,
      {
        id: labelId,
        name: 'Filtered',
        accountId: 'studio',
        providerId: 'filtered',
        kind: 'user',
        color: null,
        managed: 'filtered',
      },
    ])
    const counts = await adapter.api.counts(null)
    adapter.api.counts.mockImplementation(async () => ({
      ...counts,
      filteredByLabel: { [labelId]: restored ? 0 : 1 },
    }))
    const inbox = await adapter.api.threads({ view: { kind: 'inbox' }, accountId: null })
    adapter.api.threads.mockImplementation(async ({ view }) =>
      view.kind === 'label' ? (restored ? [] : [visible]) : inbox,
    )
    adapter.api.thread.mockImplementation(async (id) =>
      id === visible.id
        ? {
            ...detail,
            thread: restored ? detail.thread : visible,
          }
        : null,
    )
    const restoreFiltered = vi.fn(async (_id: string, actionId: string) => {
      restored = true
      adapter.emitChanged()
      return result(actionId)
    })
    Object.assign(adapter.api, { smartInbox: { ...smart, review: smart, restoreFiltered } })
    await mount(adapter)
    await click(screen.getByRole('button', { name: 'Labels', expanded: false }))
    await click(screen.getByRole('button', { name: 'Filtered 1' }))
    if (entry === 'context menu') {
      await act(async () => fireEvent.contextMenu(row(firstSubject)))
      await click(
        within(screen.getByRole('menu', { name: 'Thread actions' })).getByRole('menuitem', {
          name: 'Restore to Inbox',
        }),
      )
    } else {
      const restore = screen.getByRole('button', { name: 'Restore to Inbox' })
      expect(restore.getAttribute('aria-keyshortcuts')).toBeNull()
      act(() => restore.focus())
      expect(screen.getByRole('tooltip').textContent).toBe('Restore to Inbox')
      await click(restore)
    }
    expect(restoreFiltered).toHaveBeenCalledExactlyOnceWith(visible.id, expect.any(String))
    expect(screen.getByRole('button', { name: 'Filtered 0' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Restore to Inbox' })).toBeNull()
  },
)

it('keeps a private inline reason after transport failure and retries the same action', async () => {
  const { adapter, smart } = await fixture()
  smart.reviewFilter.mockRejectedValueOnce(new Error('Synthetic transport failure'))
  await mount(adapter)
  await open()
  await press('F', undefined, { shiftKey: true })
  const input = within(review()).getByRole<HTMLInputElement>('textbox', {
    name: 'Filter out reason',
  })
  fireEvent.change(input, { target: { value: 'Synthetic retry canary' } })
  const submit = () => click(within(review()).getByRole('button', { name: 'Apply' }))
  await submit()
  expect(input.value).toBe('Synthetic retry canary')
  expect(within(review()).getByText('Could not save the reason. Try again.')).toBeTruthy()
  expect(JSON.stringify(localStorage)).not.toContain(input.value)
  await submit()
  expect(smart.reviewFilter).toHaveBeenCalledTimes(2)
  expect(smart.reviewFilter.mock.calls[1][0]).toEqual(smart.reviewFilter.mock.calls[0][0])
  expect(within(review()).queryByRole('textbox', { name: 'Filter out reason' })).toBeNull()
})

it('opens private history only on request, handles a failed read, and forgets after confirmation', async () => {
  const { adapter, smart } = await fixture()
  const event = {
    id: 'fixture-event',
    seq: 1,
    accountId: 'studio',
    generation: 1,
    axis: 'filter',
    kind: 'decision',
    source: 'triage_key',
    labelId: 'filter.filtered',
    at: new Date(0).toISOString(),
    actionId: 'fixture-action',
    threadId: null,
    targetEventId: null,
    predictionId: null,
    retracted: false,
    reasonEditable: true,
    reason: 'Private synthetic history',
    reasonRevision: 'fixture-event',
  }
  const legacy = { imported: 0, skipped: 0, complete: true }
  const delayed = deferred<Awaited<ReturnType<NonNullable<SmartInboxApi['triageHistory']>>>>()
  const triageHistory = vi
    .fn<NonNullable<SmartInboxApi['triageHistory']>>()
    .mockRejectedValueOnce(new Error('Synthetic read failure'))
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce({ events: [], before: null, legacy, physicalPurge: 'pending' })
    .mockResolvedValue({ events: [], before: null, legacy, physicalPurge: 'completed' })
  const forgetTriageDecision = vi.fn<NonNullable<SmartInboxApi['forgetTriageDecision']>>(
    async () => ({ physicalPurge: 'pending' }),
  )
  const exportTriageHistory = vi.fn<NonNullable<SmartInboxApi['exportTriageHistory']>>(
    async () => true,
  )
  Object.assign(adapter.api, {
    smartInbox: {
      ...smart,
      review: smart,
      triageHistory,
      forgetTriageDecision,
      exportTriageHistory,
    },
  })
  await mount(adapter)
  await act(async () => adapter.emitOpenSettings())
  const settings = within(screen.getByRole('dialog', { name: 'Settings' }))
  await click(settings.getByRole('button', { name: 'Export triage history' }))
  expect(exportTriageHistory).toHaveBeenLastCalledWith({ includeReasons: false })
  await click(settings.getByRole('checkbox', { name: 'Include private reasons in this export' }))
  await click(settings.getByRole('button', { name: 'Export triage history' }))
  expect(exportTriageHistory).toHaveBeenLastCalledWith({ includeReasons: true })
  expect(triageHistory).not.toHaveBeenCalled()

  await click(settings.getByRole('button', { name: 'View or forget decisions' }))
  const load = () => click(settings.getByRole('button', { name: 'Load private history' }))
  await load()
  expect(settings.getByRole('alert').textContent).toContain('Try again')
  commits.clear()
  await load()
  expect(settings.getByText('Working…')).toBeTruthy()
  expect(settings.queryByText(/No triage events/)).toBeNull()
  await act(async () =>
    delayed.resolve({ events: [event], before: null, legacy, physicalPurge: null }),
  )
  expectBudget({ workspace: 0, list: 0, reader: 0, reviewCard: 0 })
  expect(settings.getByText(event.reason)).toBeTruthy()

  await click(settings.getByRole('button', { name: 'Forget' }))
  expect(forgetTriageDecision).not.toHaveBeenCalled()
  await click(settings.getByRole('button', { name: 'Forget decision' }))
  expect(forgetTriageDecision).toHaveBeenCalledExactlyOnceWith(event.id)
  expect(settings.queryByText(event.reason)).toBeNull()
  expect(settings.getByText('No triage events on this page.')).toBeTruthy()
  expect(settings.getByText(/Forget done. Physical purge pending/)).toBeTruthy()
  await click(settings.getByRole('button', { name: 'Refresh history' }))
  expect(settings.getByText('Forget done. Physical purge completed.')).toBeTruthy()
  expect(JSON.stringify(localStorage)).not.toContain(event.reason)
})

it('reviews agent suggestions together and filters only checked threads', async () => {
  const { adapter, smart, first, low, setCards } = await fixture()
  setCards(
    { ...first, suggestFilter: true, predictionId: 'pitch' },
    { ...low, predictionId: 'digest' },
  )
  await mount(adapter)
  await tick(600)
  await click(screen.getByRole('button', { name: /Review filter suggestions.*2/ }))
  const dialog = within(screen.getByRole('dialog', { name: 'Filter suggestions' }))
  const checks = dialog.getAllByRole('checkbox')
  expect(dialog.getByText(firstSubject)).toBeTruthy()
  expect(dialog.getByText('mina.park@example.test')).toBeTruthy()
  expect(dialog.queryByText(/jules@example.test/)).toBeNull()
  expect(dialog.queryByText(/Could you approve/)).toBeNull()
  expect(checks[0].closest('label')?.querySelector('[data-avatar-shape]')).toBeTruthy()
  expect(checks).toHaveLength(2)
  expect(dialog.getByRole('button', { name: 'Apply all (2)' })).toBeTruthy()
  await click(checks[1])
  await click(dialog.getByRole('button', { name: 'Filter 1 · Keep 1' }))
  expect(smart.reviewFilter).toHaveBeenCalledTimes(2)
  expect(smart.reviewFilter).toHaveBeenCalledWith(
    expect.objectContaining({
      threadId: low.threadId,
      decision: 'filter.keep',
      predictionId: 'digest',
    }),
  )
  expect(smart.reviewFilter).toHaveBeenCalledWith(
    expect.objectContaining({
      threadId: first.threadId,
      predictionId: 'pitch',
      expectedRevision: 42,
      expectedInboxMessageIds: [first.messageId],
      decision: 'filter.filtered',
    }),
  )
  expect(smart.decideSender).not.toHaveBeenCalled()
})

it('skips changed predictions and never adds late suggestions to Apply all', async () => {
  const { adapter, smart, first, low, representative, setCards } = await fixture()
  const pitch = { ...first, suggestFilter: true as const, predictionId: 'pitch' }
  setCards(pitch, low)
  await mount(adapter)
  await tick(600)
  await click(screen.getByRole('button', { name: /Review filter suggestions.*2/ }))
  const dialog = within(screen.getByRole('dialog', { name: 'Filter suggestions' }))
  setCards({ ...pitch, predictionId: 'changed' }, low, {
    ...representative,
    id: { kind: 'thread', threadId: representative.threadId },
    suggestFilter: true,
  })
  await click(dialog.getByRole('button', { name: 'Apply all (2)' }))
  expect(smart.reviewFilter).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ threadId: low.threadId }),
  )
  expect(dialog.getByText('Skipped')).toBeTruthy()
  expect(dialog.getByText('Applied')).toBeTruthy()
  expect(dialog.queryByRole('button', { name: /Apply all/ })).toBeNull()
})

it('continues after an unconfirmed move and journals each Apply all decision once', async () => {
  const { adapter, smart, first, low, setCards, result } = await fixture()
  setCards({ ...first, suggestFilter: true }, low)
  await mount(adapter)
  await tick(600)
  await click(screen.getByRole('button', { name: /Review filter suggestions.*2/ }))
  const dialog = within(screen.getByRole('dialog', { name: 'Filter suggestions' }))
  const slow = deferred<void>()
  smart.reviewFilter
    .mockImplementationOnce(async () => {
      await slow.promise
      throw new Error('Lost acknowledgement')
    })
    .mockImplementationOnce(async (input) => result(input.clientActionId, 'pending'))
  const apply = dialog.getByRole('button', { name: 'Apply all (2)' })
  await click(apply)
  await click(apply)
  expect(smart.reviewFilter).toHaveBeenCalledTimes(1)
  await act(async () => slow.resolve())
  expect(smart.reviewFilter).toHaveBeenCalledTimes(2)
  expect(dialog.getByText('Unconfirmed')).toBeTruthy()
  expect(dialog.getByText('Queued')).toBeTruthy()
  await click(dialog.getByRole('button', { name: 'Done' }))
  await open()
  const history = within(review()).getByText('Action history (2)').closest('details')
  if (!history) throw new Error('Expected action history')
  await act(async () => {
    history.open = true
    fireEvent(history, new Event('toggle'))
  })
  expect(within(history).getByText(firstSubject)).toBeTruthy()
})

it('records Keep when everything is unchecked', async () => {
  const { adapter, smart, low, setCards } = await fixture()
  setCards({ ...low, predictionId: 'digest' })
  await mount(adapter)
  await tick(600)
  await click(screen.getByRole('button', { name: /Review filter suggestions.*1/ }))
  const dialog = within(screen.getByRole('dialog', { name: 'Filter suggestions' }))
  await click(dialog.getByRole('checkbox'))
  await click(dialog.getByRole('button', { name: 'Keep all (1)' }))
  expect(smart.reviewFilter).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      threadId: low.threadId,
      decision: 'filter.keep',
      predictionId: 'digest',
    }),
  )
})

it('offers explicit Keep without enabling moves on unsupported IMAP accounts', async () => {
  const { adapter, smart, low, setCards } = await fixture()
  adapter.api.accounts.mockResolvedValue(
    (await adapter.api.accounts()).map((a) => ({ ...a, imapMoves: false })),
  )
  setCards({ ...low, predictionId: 'digest' })
  await mount(adapter)
  await tick(600)
  await click(screen.getByRole('button', { name: /Review filter suggestions.*1/ }))
  const dialog = within(screen.getByRole('dialog', { name: 'Filter suggestions' }))
  const check = dialog.getByRole<HTMLInputElement>('checkbox', { name: 'Keep in Inbox' })
  expect(check.checked).toBe(false)
  await click(check)
  await click(dialog.getByRole('button', { name: 'Keep all (1)' }))
  expect(smart.reviewFilter).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ decision: 'filter.keep' }),
  )
})
