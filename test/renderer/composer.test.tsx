import { DatabaseSync } from 'node:sqlite'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { LocalDraftUpdates } from '../../apps/desktop/src/main/draft-updates'
import {
  type ComposeAttachment,
  type ComposePatch,
  DRAFT_CHANGED,
  type SendRequest,
} from '../../packages/protocol/src/index'

import { deferred, rendererAdapter } from './adapter'
import { commits, expectBudget } from './profile'
import { listbox, mount } from './workspace'

async function openComposer() {
  const adapter = await mount()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Compose/ })))
  const dialog = within(screen.getByRole('dialog', { name: 'Compose' }))
  const subject = dialog.getByRole<HTMLInputElement>('textbox', { name: 'Subject' })
  const editor = dialog.getByRole('textbox', { name: 'Message body' })
  const recipient = dialog.getByRole('combobox', { name: 'To' })
  for (const region of ['Composer', 'RecipientField', 'footer', 'SubjectField']) {
    expect(commits.get(region)).toBeGreaterThan(0)
  }
  commits.clear()
  return { adapter, dialog, subject, editor, recipient }
}

it('retries opening the exact draft from the thread without losing the draft card', async () => {
  const { api, emitChanged } = await mount(rendererAdapter('draft-reader'))
  const editDraft = screen.getByRole('button', { name: 'Edit draft' })
  const slowOpen = deferred<Awaited<ReturnType<typeof api.composeDraftByMessage>>>()
  api.composeDraftByMessage
    .mockRejectedValueOnce(new Error('The Engine is offline'))
    .mockReturnValueOnce(slowOpen.promise)
  await act(async () => {
    editDraft.focus()
    fireEvent.click(editDraft)
  })
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(screen.getByText('Could not open draft')).toBeTruthy()
  expect(document.activeElement).toBe(editDraft)
  await act(async () => {
    fireEvent.click(editDraft)
    emitChanged()
  })
  expect(screen.getByRole('button', { name: 'Edit draft' })).toBe(editDraft)
  expect(editDraft.getAttribute('aria-disabled')).toBe('true')
  await act(async () => fireEvent.click(editDraft))
  expect(api.composeDraftByMessage.mock.calls).toEqual([
    ['thread-1:older', undefined],
    ['thread-1:older', undefined],
  ])
  const existing = await api.composeDraft('draft-1')
  await act(async () => slowOpen.resolve(existing))
  const composer = within(screen.getByRole('dialog', { name: 'Compose' }))
  const subject = composer.getByRole<HTMLInputElement>('textbox', { name: 'Subject' })
  expect(subject.value).toBe(existing.subject)
  expect(api.startCompose).not.toHaveBeenCalled()
  const send = vi.spyOn(api, 'sendDraft')
  await act(async () => fireEvent.change(subject, { target: { value: 'Reviewed draft' } }))
  await act(async () => fireEvent.click(composer.getByRole('button', { name: /^Send ⌘/ })))
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      draftId: existing.id,
      revision: existing.revision,
      edits: expect.objectContaining({
        fields: expect.objectContaining({ subject: 'Reviewed draft' }),
      }),
    }),
  )
})

it('reopens a saved IMAP reply by Engine ID from a fresh workspace', async () => {
  const adapter = rendererAdapter()
  const { api } = adapter
  const existing = {
    ...(await api.composeDraft('draft-1')),
    threadId: 'thread-1',
    engineOnly: true,
    subject: 'Saved IMAP reply',
  }
  const alternative = { ...existing, id: 'other-draft', subject: 'Another saved reply' }
  const readThread = api.thread.getMockImplementation()
  if (!readThread) throw new Error('Missing thread fixture')
  api.thread.mockImplementation(async (id) => {
    const detail = await readThread(id)
    return id === existing.threadId && detail
      ? { ...detail, drafts: [existing, alternative] }
      : detail
  })
  await mount(adapter)
  const [edit, editAlternative] = screen.getAllByRole('button', { name: 'Edit saved draft' })
  if (!edit || !editAlternative) throw new Error('Expected both saved replies in the thread')
  const opening = deferred<typeof existing>()
  api.composeDraft.mockClear().mockReturnValueOnce(opening.promise)
  await act(async () => {
    edit.focus()
    fireEvent.click(edit)
    adapter.emitChanged()
  })
  expect(screen.getAllByRole('button', { name: 'Edit saved draft' })[0]).toBe(edit)
  expect(document.activeElement).toBe(edit)
  expect(api.composeDraft).toHaveBeenCalledExactlyOnceWith(existing.id, undefined, true)
  expect(api.startCompose).not.toHaveBeenCalled()
  await act(async () => opening.resolve(existing))
  const composer = within(screen.getByRole('region', { name: 'Reply draft' }))
  expect(document.activeElement).toBe(composer.getByRole('textbox', { name: 'Message body' }))
  api.composeDraft.mockResolvedValueOnce(alternative)
  await act(async () => fireEvent.click(editAlternative))
  expect(api.composeDraft.mock.calls).toEqual([
    [existing.id, undefined, true],
    [alternative.id, undefined, true],
  ])
  expect(
    within(screen.getByRole('region', { name: 'Reply draft' })).getByRole('textbox', {
      name: 'Message body',
    }),
  ).toBe(document.activeElement)
})

it('opens Reply All separately from the active IMAP Reply', async () => {
  const adapter = rendererAdapter()
  const { api } = adapter
  const accounts = await api.accounts()
  api.accounts.mockResolvedValue(accounts.map((account) => ({ ...account, kind: 'imap' })))
  const draft = await api.composeDraft('draft-1')
  api.startCompose
    .mockResolvedValueOnce({ ...draft, threadId: 'thread-1', replyMode: 'reply' })
    .mockResolvedValueOnce({
      ...draft,
      id: 'reply-all',
      threadId: 'thread-1',
      replyMode: 'reply-all',
    })
  await mount(adapter)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Reply' })))
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Reply all' })))
  expect(api.startCompose.mock.calls.map(([input]) => [input.mode, input.resume])).toEqual([
    ['reply', true],
    ['reply-all', true],
  ])
})

it.each([
  ['c', 'new', 'To'],
  ['f', 'forward', 'To'],
  ['r', 'reply', 'Message body'],
  ['a', 'reply-all', 'Message body'],
] as const)('opens %s in the %s composer with focus on %s', async (key, mode, field) => {
  const adapter = await mount()
  await act(async () => fireEvent.keyDown(listbox(), { key }))
  expect(adapter.api.startCompose).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ mode }),
  )
  const inline = mode === 'reply' || mode === 'reply-all'
  const dialog = within(
    inline
      ? screen.getByRole('region', { name: 'Reply draft' })
      : screen.getByRole('dialog', { name: 'Compose' }),
  )
  expect(document.activeElement).toBe(
    dialog.getByRole(field === 'To' ? 'combobox' : 'textbox', { name: field }),
  )
})

it('keeps a reply under its thread while reading another email and restores the same editor', async () => {
  const { api } = await mount()
  const rows = within(listbox()).getAllByRole('option')
  const original = rows[0]
  const another = rows[1]
  await act(async () => fireEvent.click(original))
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Reply' })))
  const reply = screen.getByRole('region', { name: 'Reply draft' })
  const editor = within(reply).getByRole('textbox', { name: 'Message body' })
  expect(original.textContent).toContain('Reply draft')
  expect(another.textContent).not.toContain('Reply draft')
  await act(async () => fireEvent.click(within(reply).getByText('Reply', { exact: true })))
  const subject = within(reply).getByRole<HTMLInputElement>('textbox', { name: 'Subject' })
  const reader = screen
    .getByRole('heading', { level: 1 })
    .closest('div.overflow-y-auto') as HTMLDivElement
  reader.scrollTop = 37
  fireEvent.scroll(reader)
  await act(async () => fireEvent.change(subject, { target: { value: 'Synthetic reply' } }))

  await act(async () => fireEvent.click(another))
  expect(screen.queryByRole('region', { name: 'Reply draft' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Synthetic reply' })).toBeNull()
  await act(async () => fireEvent.click(original))

  expect(screen.getByRole('textbox', { name: 'Message body' })).toBe(editor)
  expect(subject.value).toBe('Synthetic reply')
  const restoredReader = screen.getByRole('heading', { level: 1 }).closest('div.overflow-y-auto')
  expect(restoredReader?.scrollTop).toBe(37)
  expect(api.startCompose).toHaveBeenCalledTimes(1)
})

it('keeps an inline reply through a failed attempt to open a separate message', async () => {
  const { api } = await mount()
  await act(async () => fireEvent.keyDown(listbox(), { key: 'r' }))
  const reply = screen.getByRole('region', { name: 'Reply draft' })
  const editor = within(reply).getByRole('textbox', { name: 'Message body' })
  await act(async () => fireEvent.click(within(reply).getByText('Reply', { exact: true })))
  await act(async () =>
    fireEvent.change(within(reply).getByRole('textbox', { name: 'Subject' }), {
      target: { value: 'Saved reply before opening another draft' },
    }),
  )
  api.saveCompose.mockRejectedValueOnce(new Error('Could not save the reply'))
  const compose = screen.getByRole('button', { name: /^Compose/ })
  await act(async () => fireEvent.click(compose))
  expect(api.startCompose).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('textbox', { name: 'Message body' })).toBe(editor)

  const saved = await api.composeDraft('draft-1')
  api.startCompose.mockRejectedValueOnce(new Error('Could not open the other draft'))
  await act(async () => fireEvent.click(compose))
  expect(api.startCompose).toHaveBeenCalledTimes(2)
  expect(await api.composeDraft(saved.id)).toMatchObject({
    subject: 'Saved reply before opening another draft',
  })
  expect(screen.getByRole('textbox', { name: 'Message body' })).toBe(editor)

  api.startCompose.mockResolvedValueOnce({
    ...saved,
    id: 'separate',
    threadId: null,
    subject: 'Separate mail',
  })
  await act(async () => fireEvent.click(compose))
  const dialog = screen.getByRole('dialog', { name: 'Compose' })
  expect(within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Subject' }).value).toBe(
    'Separate mail',
  )
  await act(async () =>
    fireEvent.click(within(dialog).getByRole('button', { name: 'Minimise and save draft' })),
  )
  expect(
    within(screen.getByRole('region', { name: 'Reply draft' })).getByRole('textbox', {
      name: 'Message body',
    }),
  ).toBeTruthy()
})

it('focuses the message body when resuming a draft addressed only with Cc', async () => {
  const { adapter, dialog } = await openComposer()
  await act(async () =>
    fireEvent.click(dialog.getByRole('button', { name: 'Minimise and save draft' })),
  )
  const draft = await adapter.api.composeDraft('draft-1')
  adapter.api.composeDraft.mockResolvedValueOnce({
    ...draft,
    cc: [{ address: 'cc@example.test', name: null }],
  })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Resume draft' })))
  const resumed = within(screen.getByRole('dialog', { name: 'Compose' }))
  expect(document.activeElement).toBe(resumed.getByRole('textbox', { name: 'Message body' }))
  expect(resumed.getByRole('button', { name: 'Remove cc@example.test' })).toBeTruthy()
})

it.each(['new', 'reply'] as const)(
  'opens, focuses and restores an exact saved %s draft from a link',
  async (mode) => {
    const { api, emitDraftLink } = await mount()
    const saved = {
      ...(await api.composeDraft('draft-1')),
      id: `linked-${mode}`,
      subject: `Synthetic ${mode} draft`,
      threadId: mode === 'reply' ? 'thread-1' : null,
      to: [{ name: null, address: 'fixture@example.test' }],
    }
    const open = () =>
      emitDraftLink({
        kind: 'draft',
        draftId: saved.id,
        engineOrigin: 'https://engine.example.test',
      })
    api.composeDraft.mockClear().mockRejectedValueOnce(new Error('Engine offline'))
    await act(async () => open())
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(screen.getAllByText('Could not open draft').length).toBeGreaterThan(0)
    expect(screen.queryByRole('dialog', { name: 'Compose' })).toBeNull()
    const delayed = deferred<typeof saved>()
    api.composeDraft.mockReturnValueOnce(delayed.promise).mockResolvedValue(saved)
    const send = vi.spyOn(api, 'sendDraft')
    await act(async () => open())
    expect(screen.queryByRole('dialog', { name: 'Compose' })).toBeNull()
    await act(async () => delayed.resolve(saved))
    const dialog = within(screen.getByRole('dialog', { name: 'Compose' }))
    const subject = dialog.getByRole<HTMLInputElement>('textbox', { name: 'Subject' })
    const editor = dialog.getByRole('textbox', { name: 'Message body' })
    expect(subject.value).toBe(saved.subject)

    subject.focus()
    await act(async () => open())
    expect(document.activeElement).toBe(editor)
    expect(dialog.getByRole('textbox', { name: 'Subject' })).toBe(subject)
    expect(api.composeDraft).toHaveBeenCalledTimes(2)

    await act(async () =>
      fireEvent.click(dialog.getByRole('button', { name: 'Minimise and save draft' })),
    )
    expect(screen.getByRole('button', { name: saved.subject })).toBeTruthy()
    await act(async () => open())
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Subject' }).value).toBe(
      saved.subject,
    )
    expect(api.composeDraft.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [saved.id, 'https://engine.example.test']),
    )
    expect(api.startCompose).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  },
)

it('keeps a partial address after moving to another field and pressing Escape', async () => {
  const { adapter, dialog, recipient, subject } = await openComposer()
  await act(async () => {
    fireEvent.change(recipient, { target: { value: 'unfinished' } })
    fireEvent.keyDown(recipient, { key: 'S', metaKey: true, shiftKey: true })
  })
  expect(document.activeElement).toBe(subject)
  await act(async () => fireEvent.keyDown(subject, { key: 'Escape' }))
  expect(document.activeElement).toBe(recipient)
  expect((recipient as HTMLInputElement).value).toBe('unfinished')
  expect(dialog.getByRole('alert').textContent).toContain('Finish adding the address')
  expect(adapter.api.saveCompose).not.toHaveBeenCalled()
})

it.each(['field shortcut', 'Escape'] as const)(
  'keeps a highlighted contact uncommitted after %s',
  async (action) => {
    const { adapter, dialog, recipient, subject } = await openComposer()
    vi.spyOn(adapter.api, 'contacts').mockResolvedValueOnce([
      {
        address: 'alex@example.test',
        name: 'Alex',
        lastSeenAt: 0,
        receivedCount: 1,
        sentCount: 0,
      },
    ])
    await act(async () => fireEvent.change(recipient, { target: { value: 'Alex' } }))
    await act(async () => vi.advanceTimersByTimeAsync(140))
    await act(async () => fireEvent.keyDown(recipient, { key: 'ArrowDown' }))
    expect(dialog.getByRole('option', { name: /Alex/, selected: true })).toBeTruthy()
    await act(async () => {
      fireEvent.keyDown(
        recipient,
        action === 'Escape' ? { key: 'Escape' } : { key: 'S', metaKey: true, shiftKey: true },
      )
    })
    expect(document.activeElement).toBe(action === 'Escape' ? recipient : subject)
    expect(dialog.queryByRole('option', { name: /Alex/ })).toBeNull()
    expect(dialog.queryByRole('alert')).toBeNull()
    expect(dialog.queryByRole('button', { name: 'Remove alex@example.test' })).toBeNull()
    expect((recipient as HTMLInputElement).value).toBe('Alex')
  },
)

it('restores the composing field when Escape cancels Discard', async () => {
  const { dialog, subject } = await openComposer()
  const from = dialog.getByRole('combobox', { name: 'From' })
  await act(async () => {
    from.focus()
    fireEvent.keyDown(from, { key: 'Backspace', metaKey: true })
  })
  const discard = screen.getByRole('dialog', { name: 'Discard draft?' })
  await act(async () => {
    fireEvent.keyDown(within(discard).getByRole('button', { name: 'Cancel' }), { key: 'Escape' })
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(screen.queryByRole('dialog', { name: 'Discard draft?' })).toBeNull()
  expect(document.activeElement).toBe(from)
  await act(async () => fireEvent.keyDown(from, { key: 'S', metaKey: true, shiftKey: true }))
  expect(document.activeElement).toBe(subject)
})

it('inserts a pasted image without stealing focus from Subject when the upload finishes', async () => {
  const { adapter, editor, subject } = await openComposer()
  const pending = deferred<ComposeAttachment>()
  const upload = vi.spyOn(adapter.api, 'addComposeAttachment').mockReturnValueOnce(pending.promise)
  const file = Object.assign(new File(['image'], 'pasted.png', { type: 'image/png' }), {
    arrayBuffer: async () => new Uint8Array([1]).buffer,
  })
  await act(async () => {
    editor.focus()
    fireEvent.paste(editor, { clipboardData: { files: [file] } })
  })
  expect(upload).toHaveBeenCalledOnce()
  await act(async () => fireEvent.keyDown(editor, { key: 'S', metaKey: true, shiftKey: true }))
  expect(document.activeElement).toBe(subject)
  await act(async () => {
    pending.resolve({
      id: 'part-1',
      filename: file.name,
      mimeType: file.type,
      contentId: 'image-1',
      size: 1,
    })
    await pending.promise
    await vi.advanceTimersByTimeAsync(20)
  })
  expect(within(editor).getByRole('img', { name: file.name })).toBeTruthy()
  expect(document.activeElement).toBe(subject)
})

it('applies one subject character without replacing the composer fields', async () => {
  const { adapter, dialog, subject, editor, recipient } = await openComposer()
  await act(async () => {
    subject.focus()
    fireEvent.change(subject, { target: { value: `${subject.value}x` } })
  })
  expect(subject.value).toBe('x')
  expect(document.activeElement).toBe(subject)
  expect(dialog.getByRole('textbox', { name: 'Message body' })).toBe(editor)
  expect(dialog.getByRole('combobox', { name: 'To' })).toBe(recipient)
  expect(adapter.api.saveCompose).not.toHaveBeenCalled()
  expect(adapter.api.stageComposeBody).toHaveBeenCalledExactlyOnceWith(
    'draft-1',
    expect.objectContaining({ fields: expect.objectContaining({ subject: 'x' }) }),
  )
  expect(commits.get('SubjectField')).toBe(1)
  expectBudget(keystrokeBudget)
})

it('opens Settings from the native menu and returns to the same edited composer', async () => {
  const { adapter, subject } = await openComposer()
  await act(async () => {
    subject.focus()
    fireEvent.change(subject, { target: { value: 'Unsent edit' } })
  })
  expect(adapter.api.stageComposeBody).toHaveBeenCalledExactlyOnceWith(
    'draft-1',
    expect.objectContaining({ fields: expect.objectContaining({ subject: 'Unsent edit' }) }),
  )

  await act(async () => adapter.emitOpenSettings())
  const settings = screen.getByRole('dialog', { name: 'Settings' })
  expect(settings.contains(document.activeElement)).toBe(true)
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? settings, { key: 'Escape' })
    await vi.advanceTimersByTimeAsync(0)
  })

  expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull()
  const composer = screen.getByRole('dialog', { name: 'Compose' })
  expect(within(composer).getByRole('textbox', { name: 'Subject' })).toBe(subject)
  expect(subject.value).toBe('Unsent edit')
  expect(document.activeElement).toBe(subject)
})

it('stages one body character without replacing the editor', async () => {
  const { adapter, dialog, editor, recipient } = await openComposer()
  const paragraph = editor.querySelector('p')
  if (!paragraph) throw new Error('The editor needs a paragraph for text insertion')
  await act(async () => {
    editor.focus()
    // jsdom has no native editing. Insert text as the browser would, then let
    // ProseMirror's mutation observer consume the real contenteditable change.
    const text = document.createTextNode('x')
    paragraph.replaceChildren(text)
    document.getSelection()?.collapse(text, 1)
    fireEvent.input(editor, { data: 'x', inputType: 'insertText' })
  })
  expect(adapter.api.stageComposeBody).toHaveBeenCalledTimes(1)
  expect(adapter.api.stageComposeBody.mock.calls[0]?.[0]).toBe('draft-1')
  expect(editor.textContent).toBe('x')
  expect(document.activeElement).toBe(editor)
  expect(dialog.getByRole('textbox', { name: 'Message body' })).toBe(editor)
  expect(dialog.getByRole('combobox', { name: 'To' })).toBe(recipient)
  expect(adapter.api.saveCompose).not.toHaveBeenCalled()
  expect(commits.get('SubjectField') ?? 0).toBe(0)
  expectBudget(keystrokeBudget)
})

it.each(['timestamp', 'immediate', 'staggered', 'off-reader'] as const)(
  'keeps open compose fields through a %s sync event',
  async (event) => {
    const { adapter, dialog, subject, editor, recipient } = await openComposer()
    act(() => subject.focus())
    const release = event === 'staggered' ? adapter.staggerReads() : undefined
    await act(async () => {
      if (event === 'timestamp') adapter.emitStatus({ lastSyncAt: Date.now() - 25_000 })
      else if (event === 'off-reader') {
        await adapter.api.setBucket({
          threadId: 'thread-2',
          bucket: 'Later',
          reason: 'Synthetic edit',
        })
      } else adapter.emitChanged()
    })
    for (const resolve of release?.() ?? []) await act(async () => resolve())
    expect(dialog.getByRole('textbox', { name: 'Subject' })).toBe(subject)
    expect(dialog.getByRole('textbox', { name: 'Message body' })).toBe(editor)
    expect(dialog.getByRole('combobox', { name: 'To' })).toBe(recipient)
    expect(document.activeElement).toBe(subject)
    expect(commits.get('SubjectField') ?? 0).toBe(0)
    expectBudget({
      workspace: 0,
      list: event === 'off-reader' ? 1 : 0,
      reader: 0,
      rows: event === 'off-reader' ? 1 : 0,
      composer: 0,
      recipient: 0,
      footer: 0,
    })
  },
)

it('processes an unchanged draft poll while keeping the editor and subject mounted', async () => {
  const { adapter, dialog, subject, editor } = await openComposer()
  const initialSubject = subject.value
  const initialBody = editor.textContent
  adapter.api.composeDraft.mockClear()
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(adapter.api.composeDraft).toHaveBeenCalledExactlyOnceWith('draft-1')
  expect(dialog.getByRole('textbox', { name: 'Subject' })).toBe(subject)
  expect(subject.value).toBe(initialSubject)
  expect(dialog.getByRole('textbox', { name: 'Message body' })).toBe(editor)
  expect(editor.textContent).toBe(initialBody)
  expect(adapter.api.saveCompose).not.toHaveBeenCalled()
  expect(commits.get('SubjectField') ?? 0).toBe(0)
  expectBudget(keystrokeBudget)
})

it('saves one local burst and adopts a newer remote subject without replacing the editor', async () => {
  const { adapter, dialog, subject, editor } = await openComposer()
  await act(async () => fireEvent.change(subject, { target: { value: 'x' } }))
  await act(async () => vi.advanceTimersByTimeAsync(300))
  await act(async () => fireEvent.change(subject, { target: { value: 'xy' } }))
  await act(async () => vi.advanceTimersByTimeAsync(549))
  expect(adapter.api.saveCompose).not.toHaveBeenCalled()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(adapter.api.saveCompose).toHaveBeenCalledTimes(1)
  const saved = await adapter.api.saveCompose.mock.results[0].value
  expect(saved.subject).toBe('xy')
  adapter.api.composeDraft.mockResolvedValueOnce({
    ...saved,
    revision: saved.revision + 1,
    subject: 'Remote revision',
  })
  await act(async () => vi.advanceTimersByTimeAsync(650))
  expect(subject.value).toBe('Remote revision')
  expect(dialog.getByRole('textbox', { name: 'Message body' })).toBe(editor)
  expect(adapter.api.saveCompose).toHaveBeenCalledTimes(1)
})

it('flushes the edited subject and committed recipient after immediate renderer teardown', async () => {
  const { adapter, subject, recipient, dialog } = await openComposer()
  const db = new DatabaseSync(':memory:')
  try {
    const drafts = new LocalDraftUpdates(db)
    adapter.api.stageComposeBody.mockImplementation((id, patch) => drafts.stage(id, patch))
    await act(async () => {
      fireEvent.change(subject, { target: { value: 'Closing subject' } })
      fireEvent.change(recipient, { target: { value: 'closing@example.test' } })
      fireEvent.keyDown(recipient, { key: 'Enter' })
    })
    expect(dialog.getByRole('button', { name: 'Remove closing@example.test' })).toBeTruthy()
    cleanup()
    expect(adapter.api.saveCompose).not.toHaveBeenCalled()

    const request = vi
      .fn()
      .mockImplementation(async (_path, { body }: { body: ComposePatch }) =>
        adapter.api.saveCompose('draft-1', body),
      )
    await drafts.flush({ request })
    expect(request).toHaveBeenCalledExactlyOnceWith(
      '/v1/compose/drafts/draft-1',
      expect.objectContaining({ method: 'PUT' }),
    )
    expect(await adapter.api.composeDraft('draft-1')).toMatchObject({
      subject: 'Closing subject',
      to: [{ address: 'closing@example.test', name: null }],
    })
  } finally {
    db.close()
  }
})

const keystrokeBudget = {
  app: 0,
  workspace: 0,
  sidebar: 0,
  list: 0,
  reader: 0,
  rows: 0,
  composer: 0,
  recipient: 0,
  footer: 0,
}

it('keeps later header edits through a send racing an older autosave', async () => {
  const { adapter, dialog, subject, recipient } = await openComposer()
  const finishSave = deferred<void>()
  const save = adapter.api.saveCompose.getMockImplementation()
  if (!save) throw new Error('Missing draft save fixture')
  adapter.api.saveCompose.mockImplementationOnce(async (id, patch) => {
    const saved = await save(id, patch)
    await finishSave.promise
    return saved
  })
  const submit = adapter.api.sendDraft
  const send = vi
    .spyOn(adapter.api, 'sendDraft')
    .mockImplementation(async (request: SendRequest) => {
      const current = await adapter.api.composeDraft(request.draftId)
      if (request.revision !== current.revision) throw new Error(DRAFT_CHANGED)
      return submit(request)
    })
  const sendButton = dialog.getByRole('button', { name: /^Send ⌘/ })
  await act(async () => fireEvent.change(subject, { target: { value: 'Older subject' } }))
  await act(async () => vi.advanceTimersByTimeAsync(550))
  expect(adapter.api.saveCompose).toHaveBeenCalledOnce()

  await act(async () => {
    fireEvent.change(subject, { target: { value: 'Reviewed subject' } })
    fireEvent.change(recipient, { target: { value: 'reviewed@example.test' } })
    fireEvent.keyDown(recipient, { key: 'Enter' })
  })
  await act(async () => fireEvent.click(sendButton))
  expect(send).not.toHaveBeenCalled()
  await act(async () => finishSave.resolve())
  expect(send).toHaveBeenCalledOnce()
  const first = send.mock.calls[0][0]
  expect(first.revision).toBeLessThan((await adapter.api.composeDraft('draft-1')).revision)
  expect(dialog.getByRole('alert').textContent).toContain(DRAFT_CHANGED)
  expect(subject.value).toBe('Reviewed subject')
  expect(dialog.getByRole('button', { name: 'Remove reviewed@example.test' })).toBeTruthy()

  await act(async () => fireEvent.click(sendButton))
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[1][0]).toMatchObject({
    revision: first.revision + 1,
    edits: {
      fields: {
        subject: 'Reviewed subject',
        to: [{ address: 'reviewed@example.test', name: null }],
      },
    },
  })
  expect(send.mock.calls[1][0].id).not.toBe(first.id)
  expect(screen.queryByRole('dialog', { name: 'Compose' })).toBeNull()
})

it.each(['Escape', 'backdrop click'] as const)(
  'saves a focused recipient and subject on %s before the autosave timer',
  async (action) => {
    const { adapter, subject, recipient } = await openComposer()
    // Radix installs its outside pointer listener after opening the dialog.
    await act(async () => vi.advanceTimersByTimeAsync(1))
    await act(async () => {
      fireEvent.change(subject, { target: { value: 'Save before closing' } })
      recipient.focus()
      fireEvent.change(recipient, { target: { value: 'focused@example.test' } })
      if (action === 'Escape') fireEvent.keyDown(recipient, { key: 'Escape' })
      else {
        const backdrop = document.querySelector('[data-slot="dialog-overlay"]')
        if (!backdrop) throw new Error('Composer backdrop is missing')
        fireEvent(backdrop, new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
        fireEvent.click(backdrop)
      }
    })
    expect(screen.queryByRole('dialog', { name: 'Compose' })).toBeNull()
    expect(adapter.api.saveCompose).toHaveBeenCalledExactlyOnceWith(
      'draft-1',
      expect.objectContaining({
        fields: expect.objectContaining({
          subject: 'Save before closing',
          to: [{ address: 'focused@example.test', name: null }],
        }),
      }),
    )
  },
)

it('clears a remotely discarded minimised draft and starts a fresh draft from Compose', async () => {
  const { adapter, dialog } = await openComposer()
  await act(async () =>
    fireEvent.click(dialog.getByRole('button', { name: 'Minimise and save draft' })),
  )
  const tile = screen.getByRole('button', { name: 'Resume draft' })
  adapter.api.composeDraft.mockRejectedValueOnce(new Error('The Engine is offline'))
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(screen.getByRole('button', { name: 'Resume draft' })).toBe(tile)

  await adapter.api.discardDraft('draft-1', 1)
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(screen.queryByRole('button', { name: 'Resume draft' })).toBeNull()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Compose/ })))
  expect(await adapter.api.startCompose.mock.results[1]?.value).toMatchObject({ id: 'draft-2' })
  expect(screen.getByRole('dialog', { name: 'Compose' })).toBeTruthy()
})

it('closes a clean composer with a notice when its draft is discarded elsewhere', async () => {
  const { adapter } = await openComposer()
  adapter.api.composeDraft.mockRejectedValueOnce(
    new Error("Error invoking remote method 'amc:composeDraft': Error: Draft does not exist"),
  )
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(screen.queryByRole('dialog', { name: 'Compose' })).toBeNull()
  await act(async () => vi.advanceTimersByTimeAsync(100))
  expect(screen.getByText('This draft was discarded elsewhere')).toBeTruthy()
})

it('keeps unsaved body and headers in place and saves them into a new draft on request', async () => {
  const { adapter, dialog, subject, editor, recipient } = await openComposer()
  const finishPoll = deferred<void>()
  adapter.api.composeDraft.mockImplementationOnce(async () => {
    await finishPoll.promise
    throw new Error('Draft does not exist')
  })
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  await adapter.api.discardDraft('draft-1', 1)
  await act(async () => {
    fireEvent.change(subject, { target: { value: 'Local subject' } })
    fireEvent.change(recipient, { target: { value: 'local@example.test' } })
    fireEvent.keyDown(recipient, { key: 'Enter' })
    const paragraph = editor.querySelector('p')
    if (!paragraph) throw new Error('Missing editor paragraph')
    editor.focus()
    const text = document.createTextNode('Local body')
    paragraph.replaceChildren(text)
    document.getSelection()?.collapse(text, text.length)
    fireEvent.input(editor, { data: text.data, inputType: 'insertText' })
  })
  await act(async () => finishPoll.resolve())
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(adapter.api.saveCompose).not.toHaveBeenCalled()
  expect(dialog.getByRole('alert').textContent).toContain('This draft was discarded elsewhere')
  expect(dialog.getByRole('textbox', { name: 'Message body' })).toBe(editor)
  expect(document.activeElement).toBe(editor)
  expect(editor.textContent).toBe('Local body')
  expect(subject.value).toBe('Local subject')

  const keep = dialog.getByRole('button', { name: 'Keep as new draft' })
  adapter.api.saveCompose.mockRejectedValueOnce(new Error('The Engine is offline'))
  await act(async () => fireEvent.click(keep))
  expect(dialog.getByRole('alert').textContent).toMatch(/Error · Request /)
  expect(editor.textContent).toBe('Local body')
  await act(async () => fireEvent.click(keep))
  expect(adapter.api.startCompose).toHaveBeenCalledTimes(2)
  expect(adapter.api.saveCompose).toHaveBeenCalledTimes(2)
  expect(adapter.api.saveCompose).toHaveBeenLastCalledWith(
    'draft-2',
    expect.objectContaining({
      fields: expect.objectContaining({
        subject: 'Local subject',
        to: [{ address: 'local@example.test', name: null }],
      }),
    }),
  )
  const recovered = within(screen.getByRole('dialog', { name: 'Compose' }))
  expect(recovered.getByRole<HTMLInputElement>('textbox', { name: 'Subject' }).value).toBe(
    'Local subject',
  )
  expect(recovered.getByRole('textbox', { name: 'Message body' }).textContent).toBe('Local body')
  expect(recovered.queryByRole('alert')).toBeNull()
})

it('keeps an uncommitted recipient visible until the user chooses Close', async () => {
  const { adapter, dialog, recipient } = await openComposer()
  await act(async () => {
    recipient.focus()
    fireEvent.change(recipient, { target: { value: 'partial address' } })
  })
  await adapter.api.discardDraft('draft-1', 1)
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(adapter.api.stageComposeBody).not.toHaveBeenCalled()
  expect(dialog.getByRole('alert').textContent).toContain('This draft was discarded elsewhere')
  expect((recipient as HTMLInputElement).value).toBe('partial address')
  await act(async () => fireEvent.click(dialog.getByRole('button', { name: 'Close' })))
  expect(screen.queryByRole('dialog', { name: 'Compose' })).toBeNull()
  expect(adapter.api.saveCompose).not.toHaveBeenCalled()
})

it('reuses a saved template in a reply without replacing existing draft content', async () => {
  const { adapter, dialog, editor, subject } = await openComposer()
  const send = vi.spyOn(adapter.api, 'sendDraft')
  const openTemplates = async (composer: ReturnType<typeof within>) => {
    await act(async () => fireEvent.click(composer.getByRole('button', { name: 'Templates' })))
    return within(screen.getByRole('dialog', { name: 'Email templates' }))
  }
  try {
    let picker = await openTemplates(dialog)
    await act(async () => fireEvent.click(picker.getByRole('button', { name: 'New template' })))
    fireEvent.change(picker.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Project follow-up' },
    })
    fireEvent.change(picker.getByRole('textbox', { name: 'Subject for new messages' }), {
      target: { value: 'Follow-up on {{Project}}' },
    })
    fireEvent.change(picker.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Following up on {{Project}}.\nCan we meet this week?' },
    })
    await act(async () => fireEvent.click(picker.getByRole('button', { name: 'Save template' })))
    const original = await adapter.api.composeDraft('draft-1')
    const checkbox = () => picker.queryByRole('checkbox', { name: /Use subject/ })
    expect(checkbox()).toBeTruthy()
    adapter.api.composeDraft.mockResolvedValueOnce({
      ...original,
      revision: original.revision + 1,
      subject: 'Subject from sync',
    })
    await act(async () => vi.advanceTimersByTimeAsync(1500))
    expect(checkbox()).toBeNull()
    adapter.api.composeDraft.mockResolvedValueOnce({
      ...original,
      revision: original.revision + 2,
      subject: '',
    })
    await act(async () => vi.advanceTimersByTimeAsync(1500))
    fireEvent.click(picker.getByRole('checkbox', { name: /Use subject/ }))
    const insert = picker.getByRole('button', { name: 'Insert template' })
    await act(async () => fireEvent.click(insert))
    expect(editor.textContent).toBe('')
    fireEvent.change(picker.getByRole('textbox', { name: 'Project' }), {
      target: { value: '<b>Orchard</b>' },
    })
    await act(async () => fireEvent.click(insert))
    expect(editor.textContent).toBe('Following up on <b>Orchard</b>.Can we meet this week?')
    expect(editor.querySelectorAll('p')).toHaveLength(2)
    expect(editor.querySelector('b')).toBeNull()
    expect(subject.value).toBe('Follow-up on <b>Orchard</b>')
    expect(send).not.toHaveBeenCalled()
    await act(async () =>
      fireEvent.click(dialog.getByRole('button', { name: 'Minimise and save draft' })),
    )

    await act(async () => fireEvent.keyDown(listbox(), { key: 'r' }))
    const reply = within(screen.getByRole('region', { name: 'Reply draft' }))
    const replyEditor = reply.getByRole('textbox', { name: 'Message body' })
    await act(async () =>
      fireEvent.paste(replyEditor, {
        clipboardData: {
          getData: (type: string) => (type === 'text/plain' ? 'Existing reply text' : ''),
          files: [],
        },
      }),
    )
    expect(replyEditor.textContent).toBe('Existing reply text')
    const replyLabel = reply.getByText('Reply', { exact: true })
    const addressing = replyLabel.closest('summary')
    const recipient = addressing?.textContent
    await act(async () => fireEvent.click(replyLabel))
    const replySubject = reply.getByRole<HTMLInputElement>('textbox', { name: 'Subject' })
    const originalSubject = replySubject.value
    picker = await openTemplates(reply)
    const project = picker.getByRole('textbox', { name: 'Project' })
    const upload = vi.spyOn(adapter.api, 'addComposeAttachment')
    const file = Object.assign(new File(['image'], 'example.png', { type: 'image/png' }), {
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    })
    await act(async () =>
      fireEvent.paste(project, {
        clipboardData: { files: [file] },
      }),
    )
    expect(upload).not.toHaveBeenCalled()
    expect(picker.queryByRole('checkbox', { name: /Use subject/ })).toBeNull()
    await act(async () => fireEvent.keyDown(project, { key: 'Enter', metaKey: true }))
    expect(send).not.toHaveBeenCalled()
    fireEvent.change(project, { target: { value: 'Birch' } })
    await act(async () => fireEvent.click(picker.getByRole('button', { name: 'Insert template' })))
    expect(reply.getByRole('textbox', { name: 'Message body' })).toBe(replyEditor)
    expect(replyEditor.textContent).toContain('Existing reply text')
    expect(replyEditor.textContent).toContain('Following up on Birch.')
    expect(addressing?.textContent).toBe(recipient)
    expect(replySubject.value).toBe(originalSubject)
    expect(adapter.api.stageComposeBody).toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  } finally {
    localStorage.removeItem('amc.email-templates.v1')
  }
})
