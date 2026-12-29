import { randomBytes, randomUUID } from 'node:crypto'
import { FILTERED_LABEL, type FilterReviewInput, type SubmitTriagePrediction } from '@amc/protocol'
import { Hono } from 'hono'
import { afterEach, expect, it, vi } from 'vitest'
import { authenticate, issueToken } from '../../auth/tokens.ts'
import { BlobStore } from '../../blobs.ts'
import { Sealer } from '../../crypto.ts'
import type { AppEnv } from '../../http/app.ts'
import { filteredRoutes } from '../../http/filtered.ts'
import { FakeGmail } from '../../providers/gmail/fake.ts'
import { GmailHttpError } from '../../providers/gmail/http.ts'
import { fromGmail } from '../../providers/gmail/mapping.ts'
import { FakeImap } from '../../providers/imap/fake.ts'
import { SyncManager } from '../../sync/manager.ts'
import { silentLog, tempDir, testDb } from '../../test-support.ts'
import { createBucket, updateBucket } from '../bucket-catalog.ts'
import { Mutations } from '../mutations.ts'
import { MailQueries } from '../queries.ts'
import { MailStore } from '../store.ts'
import { editOwnerReason, messageFeatures } from './annotations.ts'
import { correctBucket } from './corrections.ts'
import { readEffective } from './examples.ts'
import { filterActions, inboxFilterTarget, listFiltered, reviewFilter } from './filtering.ts'
import { threadInput } from './input.ts'
import { prepareContext, setModelBucket, submitPrediction } from './model.ts'
import { triageQueue } from './queue.ts'

function owner(db: ReturnType<typeof testDb>) {
  const { secret } = issueToken(db, { kind: 'cli', scopes: ['admin'], name: 'Fixture owner' })
  const principal = authenticate(db, secret)
  if (!principal) throw new Error('Expected fixture owner token')
  return principal
}

async function settle(queue: Mutations) {
  for (let pass = 0; pass < 5; pass++) await queue.tick()
}

function grantLease(db: ReturnType<typeof testDb>) {
  const name = `triage-${randomUUID()}`
  const expiresAt = Date.now() + 60_000
  const { secret } = issueToken(db, {
    kind: 'agent',
    name,
    accountId: 'a',
    scopes: ['read', 'organize'],
    expiresAt,
  })
  db.prepare('INSERT INTO triage_lease (slot, holder, expires_at) VALUES (1, ?, ?)').run(
    name,
    expiresAt,
  )
  const agent = authenticate(db, secret)
  if (!agent) throw new Error('Expected lease bearer')
  return agent
}

function fixture() {
  const db = testDb()
  db.exec(`
    INSERT INTO account (id, kind, address, credentials, created_at)
    VALUES ('a', 'gmail', 'owner@example.test', X'00', 0);
    INSERT INTO sender_scan (account_id, ready) VALUES ('a', 1);
  `)
  const store = new MailStore(db, new BlobStore(tempDir()))
  const gmail = new FakeGmail()
  const queue = new Mutations(store, () => gmail, silentLog)
  const principal = owner(db)
  const put = (id: string, opts: Parameters<FakeGmail['add']>[1] = {}, listId?: string) => {
    const mapped = fromGmail(
      gmail.add(id, {
        from: 'feed@example.test',
        subject: 'Routine catalogue',
        date: Date.now(),
        ...opts,
      }),
    )
    store.putMessage('a', [], {
      ...mapped,
      ...(listId ? { listId, listUnsubscribe: '<https://example.test/unsubscribe>' } : {}),
    })
    return `a:${mapped.providerThreadId}`
  }
  const review = (
    threadId: string,
    decision: FilterReviewInput['decision'] = 'filter.filtered',
    reason?: string,
  ) =>
    reviewFilter(store, principal, {
      threadId,
      decision,
      reason,
      source: 'triage-key',
      clientActionId: randomUUID(),
      expectedRevision: threadInput(db, threadId)?.modseq ?? -1,
    })
  const lease = () => grantLease(db)
  return {
    db,
    store,
    gmail,
    queue,
    principal,
    put,
    review,
    lease,
    handlers: filterActions(store, () => {}),
  }
}

afterEach(() => vi.unstubAllEnvs())

it.each([false, true])(
  'applies a stale Filter out only for the reviewed Inbox messages (new arrival: %s)',
  (newArrival) => {
    const { db, store, principal, put } = fixture()
    try {
      const threadId = put('first', { threadId: 'target', labels: ['INBOX'] })
      const { messageIds, revision } = inboxFilterTarget(db, threadId)
      if (newArrival) put('second', { threadId: 'target', labels: ['INBOX'] })
      else store.recordChange('thread', threadId, 'upsert')
      expect(threadInput(db, threadId)?.modseq).toBeGreaterThan(revision)
      const submit = () =>
        reviewFilter(store, principal, {
          threadId,
          decision: 'filter.filtered',
          expectedRevision: revision,
          expectedInboxMessageIds: messageIds,
          source: 'triage-key',
          clientActionId: randomUUID(),
        })
      if (newArrival) {
        expect(submit).toThrow(/Inbox messages changed/)
        expect(db.prepare('SELECT 1 FROM screening_work').get()).toBeUndefined()
      } else {
        expect(submit()).toMatchObject({ status: 'pending', acceptedTargets: messageIds })
      }
    } finally {
      db.close()
    }
  },
)

it('moves only exact Inbox messages, saves one private reason and appends per-message Undo', async () => {
  vi.stubEnv('AMC_PRIVATE_TRIAGE_REASONS', '1')
  const { db, store, queue, gmail, principal, put, handlers } = fixture()
  try {
    const threadId = put(
      'primary',
      { threadId: 'mixed', labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS', 'STARRED'] },
      'Fixture List <catalogue.example.test>',
    )
    put('companion', { threadId: 'mixed' })
    put('already-archived', { threadId: 'mixed', labels: ['UNREAD'] })
    put('spam', { threadId: 'mixed', labels: ['INBOX', 'SPAM'] })
    put('trash', { threadId: 'mixed', labels: ['INBOX', 'TRASH'] })
    const request = {
      threadId,
      expectedRevision: threadInput(db, threadId)?.modseq ?? -1,
      clientActionId: randomUUID(),
      decision: 'filter.filtered' as const,
      reason: 'Synthetic comment',
    }
    const action = reviewFilter(store, principal, request)
    expect(action).toMatchObject({ status: 'pending', ownerReason: 'Synthetic comment' })
    expect(action.acceptedTargets.sort()).toEqual(['a:companion', 'a:primary'])
    expect(reviewFilter(store, principal, request)).toEqual(reviewFilter(store, principal, request))
    expect(() => reviewFilter(store, principal, { ...request, reason: 'Changed' })).toThrow(
      /already used/,
    )
    const edit = {
      editId: randomUUID(),
      expectedReasonRevision: action.reasonRevision ?? null,
      reason: 'Synthetic revision',
    }
    const revision = editOwnerReason(db, action.actionId, edit)
    expect(editOwnerReason(db, action.actionId, edit)).toEqual(revision)
    expect(() => editOwnerReason(db, action.actionId, { ...edit, reason: null })).toThrow(
      /already used/,
    )
    expect(() => editOwnerReason(db, action.actionId, { ...edit, editId: randomUUID() })).toThrow(
      /changed/,
    )
    expect(db.prepare('SELECT count(*) AS n FROM triage_owner_reason').get()).toEqual({ n: 2 })
    const row = db
      .prepare('SELECT features_json FROM triage_event WHERE action_id = ? AND message_id = ?')
      .get(action.actionId, 'a:primary')
    expect(JSON.parse(String(row?.features_json))).toMatchObject({
      senderHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      senderKeyVersion: 1,
      domain: 'example.test',
      listId: 'catalogue.example.test',
      hasListUnsubscribe: true,
      category: 'CATEGORY_PROMOTIONS',
    })
    await settle(queue)
    const label = gmail.labelList.find(({ name }) => name === FILTERED_LABEL)?.id
    expect(await gmail.getMessageLabels('primary')).toEqual([
      'UNREAD',
      'CATEGORY_PROMOTIONS',
      'STARRED',
      label,
    ])
    expect(await gmail.getMessageLabels('already-archived')).toEqual(['UNREAD'])
    expect(await gmail.getMessageLabels('spam')).toEqual(['INBOX', 'SPAM'])
    expect(await gmail.getMessageLabels('trash')).toEqual(['INBOX', 'TRASH'])
    expect(listFiltered(db, 'a', undefined, 50).threads.map((thread) => thread.id)).toEqual([
      threadId,
    ])
    const handler = handlers[action.kind]
    if (!handler) throw new Error('Missing filter action handler')
    expect((await handler.undo(principal, action.actionId)).undo?.status).toBe('pending')
    await settle(queue)
    expect((await handler.get(action.actionId)).undo?.status).toBe('applied')
    expect(await gmail.getMessageLabels('primary')).toContain('INBOX')
    expect(
      db
        .prepare("SELECT count(*) AS n FROM triage_event WHERE kind = 'undo' AND action_id = ?")
        .get(action.actionId),
    ).toEqual({ n: 2 })
    expect(
      db
        .prepare("SELECT count(*) AS n FROM triage_event WHERE kind = 'decision' AND action_id = ?")
        .get(action.actionId),
    ).toEqual({ n: 2 })
  } finally {
    db.close()
  }
})

it('verifies a sparse Gmail create response using the provider ID from labels.list', async () => {
  const { db, queue, gmail, put, review, handlers } = fixture()
  try {
    const createLabel = gmail.createLabel.bind(gmail)
    const create = vi.spyOn(gmail, 'createLabel').mockImplementation(async (name) => {
      const { id } = await createLabel(name)
      // The create response can omit type even though the list includes it.
      return { id, name }
    })
    const action = review(put('target'))
    await settle(queue)
    const label = gmail.labelList.find(({ name }) => name === FILTERED_LABEL)
    expect(await handlers[action.kind]?.get(action.actionId)).toMatchObject({ status: 'applied' })
    expect(db.prepare('SELECT state, provider_id FROM filtered_destination').get()).toEqual({
      state: 'ready',
      provider_id: label?.id,
    })
    expect(await gmail.getMessageLabels('target')).toContain(label?.id)
    expect(await gmail.getMessageLabels('target')).not.toContain('INBOX')
    expect(create).toHaveBeenCalledOnce()
  } finally {
    db.close()
  }
})

it('reuses the Gmail create ID when labels.list catches up on the next Filter out', async () => {
  const { db, store, queue, gmail, put, review, handlers } = fixture()
  try {
    const create = vi.spyOn(gmail, 'createLabel')
    vi.spyOn(gmail, 'labels').mockResolvedValueOnce([]).mockResolvedValueOnce([])
    const threadId = put('target')
    const first = review(threadId)
    await settle(queue)
    const label = gmail.labelList.find(({ name }) => name === FILTERED_LABEL)
    expect(await handlers[first.kind]?.get(first.actionId)).toMatchObject({ status: 'failed' })
    expect(db.prepare('SELECT state, provider_id FROM filtered_destination').get()).toEqual({
      state: 'creating',
      provider_id: label?.id,
    })
    expect(await gmail.getMessageLabels('target')).toContain('INBOX')

    const retry = review(threadId)
    await settle(new Mutations(store, () => gmail, silentLog))
    expect(await handlers[retry.kind]?.get(retry.actionId)).toMatchObject({ status: 'applied' })
    expect(await gmail.getMessageLabels('target')).not.toContain('INBOX')
    expect(create).toHaveBeenCalledOnce()
    expect(db.prepare('SELECT kind, action_id FROM triage_event ORDER BY rowid').all()).toEqual([
      { kind: 'decision', action_id: first.actionId },
      { kind: 'decision', action_id: retry.actionId },
    ])
  } finally {
    db.close()
  }
})

it('adopts the exact Gmail user label after create returns 409', async () => {
  const { db, queue, gmail, put, review, handlers } = fixture()
  try {
    const createLabel = gmail.createLabel.bind(gmail)
    const create = vi.spyOn(gmail, 'createLabel').mockImplementationOnce(async (name) => {
      await createLabel(name)
      throw new GmailHttpError(409, 'alreadyExists', 'Synthetic provider details')
    })
    const action = review(put('target'))
    await settle(queue)
    const label = gmail.labelList.find(({ name }) => name === FILTERED_LABEL)
    expect(await handlers[action.kind]?.get(action.actionId)).toMatchObject({ status: 'applied' })
    expect(db.prepare('SELECT state, provider_id FROM filtered_destination').get()).toEqual({
      state: 'ready',
      provider_id: label?.id,
    })
    expect(await gmail.getMessageLabels('target')).toEqual(['UNREAD', label?.id])
    expect(create).toHaveBeenCalledOnce()
    expect(db.prepare('SELECT kind, action_id FROM triage_event').all()).toEqual([
      { kind: 'decision', action_id: action.actionId },
    ])
  } finally {
    db.close()
  }
})

it('reports a safe Filter out error if Gmail refuses the verification list', async () => {
  const { db, queue, gmail, put, review, handlers } = fixture()
  try {
    vi.spyOn(gmail, 'labels')
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new GmailHttpError(503, 'backendError', 'Synthetic private details'))
    const action = review(put('target'))
    await settle(queue)
    expect(await handlers[action.kind]?.get(action.actionId)).toMatchObject({
      status: 'failed',
      error: 'Could not verify the Filtered Label with Gmail. Retry Filter out.',
    })
    expect(await gmail.getMessageLabels('target')).toEqual(['INBOX', 'UNREAD'])
  } finally {
    db.close()
  }
})

it.each([false, true])(
  'recovers a v23 Gmail repair row on the next Filter out (label already exists: %s)',
  async (exists) => {
    const { db, queue, gmail, put, review, handlers } = fixture()
    try {
      const existing = exists ? await gmail.createLabel(FILTERED_LABEL) : undefined
      const create = vi.spyOn(gmail, 'createLabel')
      db.prepare(`
        INSERT INTO filtered_destination (account_id, state, error)
        VALUES ('a', 'repair', 'Filtered creation could not be verified')
      `).run()

      const action = review(put('target'))
      await settle(queue)
      expect(create).toHaveBeenCalledTimes(exists ? 0 : 1)
      expect(await handlers[action.kind]?.get(action.actionId)).toMatchObject({ status: 'applied' })
      const label = existing ?? gmail.labelList.find(({ name }) => name === FILTERED_LABEL)
      expect(db.prepare('SELECT state, provider_id FROM filtered_destination').get()).toEqual({
        state: 'ready',
        provider_id: label?.id,
      })
      expect(await gmail.getMessageLabels('target')).toEqual(['UNREAD', label?.id])
    } finally {
      db.close()
    }
  },
)

it.each([
  {
    labels: [
      { id: 'Label_1', name: FILTERED_LABEL, type: 'user' },
      { id: 'Label_2', name: FILTERED_LABEL.toLowerCase(), type: 'user' },
    ],
    error: 'Multiple Labels match',
  },
  {
    labels: [{ id: 'SPAM', name: FILTERED_LABEL, type: 'user' }],
    error: 'An exact Filtered user Label is required',
  },
  {
    labels: [{ id: 'CATEGORY_PROMOTIONS', name: FILTERED_LABEL, type: 'system' }],
    error: 'An exact Filtered user Label is required',
  },
  {
    labels: [{ id: 'Label_1', name: FILTERED_LABEL.toLowerCase(), type: 'user' }],
    error: 'An exact Filtered user Label is required',
  },
] as const)(
  'keeps mail in Inbox when the Gmail name is unsafe ($labels)',
  async ({ labels, error }) => {
    const { db, queue, gmail, put, review, handlers } = fixture()
    try {
      gmail.labelList.push(...labels)
      const create = vi.spyOn(gmail, 'createLabel')
      const action = review(put('target'))
      await settle(queue)
      expect(await handlers[action.kind]?.get(action.actionId)).toMatchObject({
        status: 'failed',
        error: expect.stringContaining(error),
      })
      expect(create).not.toHaveBeenCalled()
      expect(await gmail.getMessageLabels('target')).toEqual(['INBOX', 'UNREAD'])
      expect(db.prepare('SELECT state, provider_id FROM filtered_destination').get()).toEqual({
        state: 'repair',
        provider_id: null,
      })
    } finally {
      db.close()
    }
  },
)

it('scopes Filtered HTTP pages to the requested account before applying the limit', async () => {
  const { db, store, queue, principal } = fixture()
  try {
    db.exec(`
      INSERT INTO account (id, kind, address, credentials, created_at)
      VALUES ('b', 'imap', 'owner-imap@example.test', X'00', 0);
      INSERT INTO filtered_destination (account_id, provider_id, state)
      VALUES ('a', 'Label_1', 'ready'), ('b', 'folder:Filtered', 'ready');
      INSERT INTO thread (id, account_id, provider_thread_id, label_ids)
      VALUES ('a:t', 'a', 't', '["a:Label_1"]'), ('b:t', 'b', 't', '["b:folder:Filtered"]');
      INSERT INTO message (id, account_id, thread_id, provider_id, sent_at, label_ids)
      VALUES ('a:m', 'a', 'a:t', 'm', 0, '["a:Label_1"]'),
             ('b:m', 'b', 'b:t', 'm', 0, '["b:folder:Filtered"]');
      INSERT INTO imap_location (account_id, path_key, validity, uid, message_id, label_id, unread, starred)
      VALUES ('b', 'Filtered', '1', 1, 'b:m', 'b:folder:Filtered', 0, 0);
    `)
    const app = new Hono<AppEnv>()
    app.use('*', async (c, next) => {
      c.set('principal', principal)
      await next()
    })
    app.route('/v1/filtered', filteredRoutes(store, queue))
    const list = async (query: string) => {
      const response = await app.request(`/v1/filtered${query}`)
      expect(response.status).toBe(200)
      const page = await response.json()
      return { ids: page.threads.map(({ id }: { id: string }) => id), cursor: page.cursor }
    }
    expect(await list('')).toEqual({ ids: ['a:t', 'b:t'], cursor: null })
    expect(await list('?accountId=a')).toEqual({ ids: ['a:t'], cursor: null })
    expect(await list('?accountId=b&limit=1')).toEqual({ ids: ['b:t'], cursor: null })
    expect(await list('?accountId=a&threadId=b%3At')).toEqual({ ids: [], cursor: null })
  } finally {
    db.close()
  }
})

it('keeps Gmail mail in Inbox when a later label edit supersedes the inverse destination', async () => {
  const { db, queue, gmail, principal, put, review, handlers } = fixture()
  try {
    const threadId = put('target', { labels: ['INBOX'] })
    const filtered = review(threadId)
    await settle(queue)
    const label = gmail.labelList.find(({ name }) => name === FILTERED_LABEL)?.id
    if (!label) throw new Error('Missing Filtered label')
    expect(await gmail.getMessageLabels('target')).toEqual([label])

    const restored = review(threadId, 'filter.keep')
    await settle(queue)
    expect(await gmail.getMessageLabels('target')).toEqual(['INBOX'])

    await gmail.modifyMessage('target', [label], [])
    await gmail.modifyMessage('target', [], [label])
    const handler = handlers[filtered.kind]
    if (!handler) throw new Error('Missing filter action handler')
    await handler.undo(principal, restored.actionId)
    await settle(queue)
    expect(await gmail.getMessageLabels('target')).toEqual(['INBOX'])
    expect((await handler.get(restored.actionId)).undo).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('destination'),
    })
  } finally {
    db.close()
  }
})

function prediction(context: ReturnType<typeof prepareContext>): SubmitTriagePrediction {
  const ref = context.refs[0]
  if (!ref) throw new Error('Missing prediction input')
  const { exampleIds: _, ...input } = ref
  return {
    receipt: context.receipt,
    runId: context.runId,
    input,
    producer: {
      harnessId: 'fixture',
      modelId: 'fixture-model',
      adapterVersion: '1',
      promptVersion: '1',
    },
    outputs: {
      bucket: {
        labelId: 'bucket.update',
        confidence: 'high',
        matchedRuleRevisionId: null,
        displayReason: 'Synthetic update',
      },
      filter: { labelId: 'filter.filtered', confidence: 'high', matchedRuleRevisionId: null },
      protection: 'billing',
    },
  }
}

it('suggests every Filter result without provider work and validates exact displayed references', async () => {
  const { db, store, queue, gmail, principal, put, lease } = fixture()
  try {
    const threadId = put('target', { subject: 'Synthetic invoice' })
    const agent = lease()
    const request = prediction(prepareContext(db, agent, 'a', [{ id: threadId }]))
    const result = submitPrediction(store, agent, request)
    expect(result).toMatchObject({
      outcomes: [{ projection: 'applied' }, { projection: 'suggested' }],
    })
    expect(submitPrediction(store, agent, request)).toEqual(result)
    expect(
      submitPrediction(store, agent, {
        ...request,
        outputs: { ...request.outputs, protection: 'routine' },
      }),
    ).toHaveProperty('error')
    await settle(queue)
    expect(await gmail.getMessageLabels('target')).toContain('INBOX')
    expect(db.prepare('SELECT 1 FROM screening_work').get()).toBeUndefined()
    const card = triageQueue(db, { threadId, limit: 1 }).cards[0]
    if (!card) throw new Error('Missing review card')
    expect(card.suggestFilter).toBe(true)
    expect(card.predictionId).toBeTruthy()
    const action = reviewFilter(store, principal, {
      threadId,
      predictionId: card.predictionId,
      expectedRevision: card.threadRevision,
      clientActionId: randomUUID(),
      decision: 'filter.filtered',
    })
    expect(
      db.prepare('SELECT prediction_id FROM triage_event WHERE action_id = ?').get(action.actionId),
    ).toEqual({ prediction_id: card.predictionId })
    await settle(queue)
    const restored = reviewFilter(store, principal, {
      threadId,
      expectedRevision: threadInput(db, threadId)?.modseq ?? -1,
      clientActionId: randomUUID(),
      decision: 'filter.keep',
    })
    await settle(queue)
    expect(await gmail.getMessageLabels('target')).toContain('INBOX')
    expect(
      db
        .prepare('SELECT prediction_id FROM triage_event WHERE action_id = ?')
        .get(restored.actionId),
    ).toEqual({ prediction_id: null })
  } finally {
    db.close()
  }
})

it('keeps stale predictions on the captured arrival and refuses revoked or tampered receipts', () => {
  const { db, store, put, lease } = fixture()
  try {
    const threadId = put('target', { threadId: 'raced', date: Date.now() - 1000 })
    const agent = lease()
    const request = prediction(prepareContext(db, agent, 'a', [{ id: threadId }]))
    expect(
      setModelBucket(
        store,
        agent,
        { threadId, bucket: null, reason: 'Legacy' },
        { inputRevision: request.input.inputRevision },
      ),
    ).toMatchObject({ updated: false })
    expect(
      submitPrediction(store, agent, { ...request, receipt: `${request.receipt}0` }),
    ).toHaveProperty('error')
    put('late', { threadId: 'raced' })
    expect(submitPrediction(store, agent, request)).toMatchObject({
      outcomes: [{ projection: 'stale' }, { projection: 'stale' }],
    })
    expect(db.prepare('SELECT DISTINCT arrival_key FROM triage_event').all()).toEqual([
      { arrival_key: 'a:target' },
    ])
    expect(
      triageQueue(db, { threadId, limit: 1 }).cards.some(({ suggestFilter }) => suggestFilter),
    ).toBe(false)
    const fresh = prediction(prepareContext(db, agent, 'a', [{ id: threadId }]))
    db.prepare('UPDATE token SET revoked_at = ? WHERE id = ?').run(Date.now(), agent.tokenId)
    expect(submitPrediction(store, agent, fresh)).toHaveProperty('error')
    expect(db.prepare('SELECT count(*) AS n FROM triage_event').get()).toEqual({ n: 2 })
  } finally {
    db.close()
  }
})

it('keeps private reasons off by default and learns eligible judgment despite provider failure', async () => {
  vi.stubEnv('AMC_PRIVATE_TRIAGE_REASONS', '0')
  const { db, put, review, queue, gmail, handlers } = fixture()
  try {
    const tid = put('sample')
    expect(() => review(tid, 'filter.filtered', 'Synthetic private reason')).toThrow(/disabled/)
    const action = review(tid)
    vi.spyOn(gmail, 'modifyMessage').mockRejectedValue(
      new GmailHttpError(403, 'forbidden', 'Synthetic provider rejection'),
    )
    await settle(queue)
    expect(await handlers[action.kind]?.get(action.actionId)).toMatchObject({
      status: expect.stringMatching(/failed|partial/),
    })
    put('candidate')
    const features = messageFeatures(db, 'a', 1, 'a:candidate')
    expect(readEffective(db, 'a', 1, { arrival: 'a:candidate', features })).toMatchObject([
      { labelId: 'filter.filtered' },
    ])
    expect(db.prepare('SELECT 1 FROM triage_owner_reason').get()).toBeUndefined()
  } finally {
    db.close()
  }
})

it.each([
  { capability: 'MOVE', destination: 'new' },
  { capability: 'UIDPLUS', destination: 'new' },
  { capability: 'MOVE', destination: 'existing' },
  { capability: 'MOVE', destination: 'create-race' },
] as const)(
  'filters and restores using IMAP $capability with a $destination destination',
  async ({ capability, destination }) => {
    const db = testDb()
    const store = new MailStore(db, new BlobStore(tempDir()))
    const sealer = new Sealer(randomBytes(32))
    const imap = new FakeImap()
    imap.capabilities.set(capability, true)
    vi.stubEnv('AMC_AUTO_FILTER', '1')
    const uid = imap.add('INBOX', 'Message-ID: <target@example.test>')
    const unrelated = imap.add('INBOX', 'Message-ID: <unrelated@example.test>', 'Unrelated', [
      '\\Deleted',
    ])
    db.prepare(
      "INSERT INTO account (id, kind, address, credentials, created_at) VALUES ('a', 'imap', ?, ?, 0)",
    ).run('owner@example.test', sealer.seal({}))
    const sync = new SyncManager({
      db,
      store,
      sealer,
      log: silentLog,
      imapClient: () => imap.client,
      imapPollMs: 60_000,
      oauthClient: () => ({ clientId: '', clientSecret: '' }),
    })
    const queue = new Mutations(store, () => null, silentLog, {
      imap: (account, work) => sync.organiseImap(account, work),
    })
    const create = vi.spyOn(imap, 'mailboxCreate')
    if (destination === 'existing') {
      imap.addFolder(FILTERED_LABEL)
      db.prepare(
        "INSERT INTO filtered_destination (account_id, state) VALUES ('a', 'repair')",
      ).run()
    } else if (destination === 'create-race') {
      create.mockImplementationOnce(async (path) => {
        imap.addFolder(path)
        return { path, created: false }
      })
    }
    sync.start()
    try {
      await vi.waitFor(() => expect(new MailQueries(db).account('a')?.status).toBe('ready'))
      const target = db
        .prepare(
          "SELECT thread_id FROM message WHERE trim(rfc_message_id, '<>') = 'target@example.test'",
        )
        .get()?.thread_id
      expect(target).toBeTruthy()
      const principal = owner(db)
      const decide = (decision: FilterReviewInput['decision']) =>
        reviewFilter(store, principal, {
          threadId: String(target),
          decision,
          clientActionId: randomUUID(),
          expectedRevision: threadInput(db, String(target))?.modseq ?? -1,
        })
      const filter = decide('filter.filtered')
      await settle(queue)
      expect(await filterActions(store, () => {})[filter.kind]?.get(filter.actionId)).toMatchObject(
        { status: 'applied' },
      )
      expect(create).toHaveBeenCalledTimes(destination === 'existing' ? 0 : 1)
      expect(imap.folder('INBOX').messages.has(uid)).toBe(false)
      expect(imap.folder(FILTERED_LABEL).messages.size).toBe(1)
      if (destination === 'new') {
        db.exec("INSERT OR REPLACE INTO sender_scan (account_id,ready) VALUES ('a',1)")
        const repeat = imap.add(
          'INBOX',
          'Message-ID: <repeat@example.test>\r\nSubject: Free SEO audit',
          'We offer SEO services.',
        )
        const mail = imap.folder('INBOX').messages.get(repeat)
        if (!mail) throw new Error('Missing repeat arrival')
        mail.internalDate = new Date()
        await sync.checkMail()
        const find = () =>
          db
            .prepare(
              "SELECT thread_id FROM message WHERE trim(rfc_message_id, '<>')='repeat@example.test'",
            )
            .get()?.thread_id
        await vi.waitFor(() => expect(find()).toBeTruthy())
        classify({ db, store, lease: () => grantLease(db) }, String(find()))
        await settle(queue)
        expect(imap.folder('INBOX').messages.has(repeat)).toBe(false)
        expect(imap.folder(FILTERED_LABEL).messages.size).toBe(2)
      }
      const restore = decide('filter.keep')
      await settle(queue)
      expect(
        await filterActions(store, () => {})[restore.kind]?.get(restore.actionId),
      ).toMatchObject({ status: 'applied' })
      expect(db.prepare('SELECT DISTINCT arrival_key FROM triage_event').all()).toHaveLength(
        destination === 'new' ? 2 : 1,
      )
      expect(imap.folder(FILTERED_LABEL).messages.size).toBe(destination === 'new' ? 1 : 0)
      expect(imap.folder('INBOX').messages.size).toBe(2)
      expect(imap.folder('INBOX').messages.has(unrelated)).toBe(true)
      expect(imap.writes.some(({ command }) => command === 'EXPUNGE')).toBe(false)
    } finally {
      await Promise.all([sync.stop(), queue.stop()])
      db.close()
    }
  },
)

it('previews the exact Inbox Filter targets and rejects a write after a new arrival', async () => {
  const { db, store, queue, principal, put } = fixture()
  try {
    const threadId = put('one', { threadId: 'thread', labels: ['INBOX'] })
    const app = new Hono<AppEnv>()
    app.use('*', async (c, next) => {
      c.set('principal', principal)
      await next()
    })
    app.route('/v1/filtered', filteredRoutes(store, queue))
    const response = await app.request(
      `/v1/filtered/inbox-target?${new URLSearchParams({ threadId })}`,
    )
    expect(response.status).toBe(200)
    const target = await response.json()
    expect(target).toEqual({
      revision: threadInput(db, threadId)?.modseq,
      messageIds: ['a:one'],
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    put('two', { threadId: 'thread', labels: ['INBOX'] })
    expect(() =>
      reviewFilter(store, principal, {
        threadId,
        expectedRevision: target.revision,
        expectedInboxTarget: target.digest,
        clientActionId: randomUUID(),
        decision: 'filter.filtered',
        source: 'thread-action',
      }),
    ).toThrow('The Thread changed. Refresh and retry.')
    expect(db.prepare('SELECT id FROM owner_action').all()).toEqual([])
  } finally {
    db.close()
  }
})

it('rejects a changed provider Inbox target even when the Thread revision is unchanged', () => {
  const { db, store, queue, principal, put } = fixture()
  try {
    const threadId = put('hidden', { threadId: 'thread', labels: ['INBOX'] })
    queue.submit(principal.tokenId, [{ id: randomUUID(), action: { kind: 'archive', threadId } }])
    store.setMessageLabels('a', 'hidden', [], '5000')
    put('visible', { threadId: 'thread', labels: ['INBOX'] })
    const target = inboxFilterTarget(db, threadId)
    expect(target.messageIds).toEqual(['a:visible'])

    store.setMessageLabels('a', 'hidden', ['INBOX'], '5001')
    expect(inboxFilterTarget(db, threadId)).toMatchObject({
      revision: target.revision,
      messageIds: ['a:hidden', 'a:visible'],
    })
    expect(() =>
      reviewFilter(store, principal, {
        threadId,
        expectedRevision: target.revision,
        expectedInboxTarget: target.digest,
        clientActionId: randomUUID(),
        decision: 'filter.filtered',
        source: 'thread-action',
      }),
    ).toThrow('The exact Inbox messages changed. Refresh and retry.')
    expect(db.prepare('SELECT id FROM owner_action').all()).toEqual([])
  } finally {
    db.close()
  }
})

it('keeps a fresh paired-sender IMAP arrival in Inbox without a new-sender Triage card', async () => {
  const db = testDb()
  const store = new MailStore(db, new BlobStore(tempDir()))
  const sealer = new Sealer(randomBytes(32))
  const imap = new FakeImap()
  const paired = imap.add('INBOX', 'Message-ID: <paired@example.test>\r\nSubject: Paired fixture')
  const message = imap.folder('INBOX').messages.get(paired)
  if (!message) throw new Error('Missing paired fixture')
  message.source = Buffer.from(
    message.source.toString().replace('sender@example.com', 'owner-b@example.test'),
  )
  imap.add('INBOX', 'Message-ID: <third-party@example.test>\r\nSubject: Third-party fixture')
  db.prepare(
    "INSERT INTO account (id, kind, address, credentials, created_at) VALUES ('a', 'imap', ?, ?, 0)",
  ).run('owner-a@example.test', sealer.seal({}))
  db.exec(`
    INSERT INTO account (id, kind, address, credentials, created_at)
    VALUES ('b', 'gmail', 'owner-b@example.test', X'00', 0);
    INSERT INTO sender_scan (account_id, ready) VALUES ('a', 1);
  `)
  const sync = new SyncManager({
    db,
    store,
    sealer,
    log: silentLog,
    imapClient: () => imap.client,
    imapPollMs: 60_000,
    oauthClient: () => ({ clientId: '', clientSecret: '' }),
  })
  sync.startAccount('a')
  try {
    const inbox = () => new MailQueries(db).threads({ accountId: 'a', inbox: true }).threads
    await vi.waitFor(() => expect(inbox()).toHaveLength(2))
    const queue = triageQueue(db, { accountId: 'a', limit: 10 })
    expect(queue.cards.map(({ id }) => id)).toEqual([
      { kind: 'sender', accountId: 'a', address: 'sender@example.com' },
    ])
    const own = inbox().find(({ participants }) =>
      participants.some(({ address }) => address === 'owner-b@example.test'),
    )
    expect(own).toBeDefined()
    expect(queue.cards.some(({ threadId }) => threadId === own?.id)).toBe(false)
  } finally {
    await sync.stop()
    db.close()
  }
})

it('refreshes queue snapshots from the head and matches Inbox New Sender groups', () => {
  const { db, put } = fixture()
  try {
    put('early', { labels: ['INBOX'], date: 1000 })
    const second = put('second', { labels: ['INBOX'], date: 2000, from: 'second@example.test' })
    const snapshot = triageQueue(db, { accountId: 'a', limit: 1 })
    expect(snapshot.cards.map(({ threadId }) => threadId)).toEqual([second])
    const cursor = snapshot.cursor
    if (!cursor) throw new Error('Expected a second queue page')
    expect(triageQueue(db, { accountId: 'a', limit: 1, cursor }).cards).toHaveLength(1)

    const latest = put('latest', { labels: ['INBOX'], date: 3000 })
    const fresh = put('fresh', { labels: ['INBOX'], date: 4000, from: 'fresh@example.test' })
    expect(() => triageQueue(db, { accountId: 'a', limit: 1, cursor })).toThrow(
      'Triage queue changed. Start a fresh snapshot.',
    )

    expect(triageQueue(db, { accountId: 'a', limit: 1, cursor, nextBatch: '1' }).cards).toEqual([])
    const refreshed = triageQueue(db, { accountId: 'a', limit: 100 })
    expect(refreshed.revision).toBeGreaterThan(snapshot.revision)
    expect(refreshed.cards.map(({ threadId }) => threadId)).toEqual([fresh, latest, second])
    const inbox = new MailQueries(db).threads({ accountId: 'a', inbox: true }).threads
    const inboxGroups = new Set(
      inbox.flatMap(({ inboxSender }) =>
        inboxSender?.status === 'new'
          ? [JSON.stringify([inboxSender.accountId, inboxSender.address])]
          : [],
      ),
    )
    expect(inbox).toHaveLength(4)
    expect(
      new Set(
        refreshed.cards.flatMap(({ id }) =>
          id.kind === 'sender' ? [JSON.stringify([id.accountId, id.address])] : [],
        ),
      ),
    ).toEqual(inboxGroups)

    // Skips are local to Desktop. The Engine still returns the live Sender card.
    expect(
      triageQueue(db, { accountId: 'a', senderAddress: 'feed@example.test', limit: 1 }).cards[0]
        ?.threadId,
    ).toBe(latest)
  } finally {
    db.close()
  }
})

it.each([false, true])(
  'validates a custom Bucket independently from Filter after a catalog edit (stale: %s)',
  (stale) => {
    const { db, store, principal, put, lease } = fixture()
    try {
      const threadId = put('custom', { labels: ['INBOX'] })
      const { definition } = createBucket(store, principal, {
        name: 'Digests',
        description: 'Weekly digests',
        automatic: true,
        requestId: randomUUID(),
      })
      const agent = lease()
      const context = prepareContext(db, agent, 'a', [{ id: threadId }], 2)
      expect(context.bucketChoices).toContainEqual(definition)
      const reference = context.refs[0]
      if (!reference) throw new Error('Expected a signed target')
      const { exampleIds: _, ...input } = reference
      const request: SubmitTriagePrediction = {
        receipt: context.receipt,
        runId: context.runId,
        input,
        producer: { harnessId: 'fixture', adapterVersion: '1', promptVersion: '1', modelId: null },
        outputs: {
          bucket: {
            labelId: definition.id,
            confidence: 'high',
            displayReason: 'Context: Weekly digest',
            matchedRuleRevisionId: null,
          },
          filter: { labelId: 'filter.filtered', confidence: 'high', matchedRuleRevisionId: null },
          protection: 'routine',
        },
      }
      const proposedBucket = request.outputs.bucket
      if (!proposedBucket) throw new Error('Expected a Bucket prediction')
      expect(
        submitPrediction(store, agent, {
          ...request,
          outputs: {
            ...request.outputs,
            bucket: { ...proposedBucket, labelId: `bucket.custom.${randomUUID()}` },
          },
        }),
      ).toEqual({ error: 'The Bucket was not eligible in the captured triage context' })
      updateBucket(
        store,
        principal,
        definition.id,
        stale
          ? { description: 'Only monthly digests', expectedRevision: 1 }
          : { name: 'Roundups', expectedRevision: 1 },
      )
      const response = submitPrediction(store, agent, request)
      expect(response).toMatchObject({
        outcomes: [
          { axis: 'bucket', projection: stale ? 'stale' : 'applied' },
          { axis: 'filter', projection: 'suggested' },
        ],
      })
      expect(submitPrediction(store, agent, request)).toEqual(response)
      expect(threadInput(db, threadId)?.bucket).toBe(stale ? null : definition.id)
    } finally {
      db.close()
    }
  },
)

it('rejects a filter suggestion handled elsewhere while a batch is applying', () => {
  const { db, store, principal, put, lease } = fixture()
  try {
    const threadId = put('handled')
    const agent = lease()
    submitPrediction(store, agent, prediction(prepareContext(db, agent, 'a', [{ id: threadId }])))
    const [card] = triageQueue(db, { threadId, limit: 1 }).cards
    if (!card) throw new Error('Missing review card')
    expect(card.predictionId).toBeTruthy()
    correctBucket(store, principal, {
      intent: 'review',
      threadId,
      expectedRevision: card.threadRevision,
      clientActionId: randomUUID(),
      bucket: 'Later',
      reason: 'Keep for later',
    })
    expect(() =>
      reviewFilter(store, principal, {
        threadId,
        predictionId: card.predictionId,
        expectedRevision: card.threadRevision,
        expectedInboxMessageIds: [card.messageId],
        clientActionId: randomUUID(),
        decision: 'filter.filtered',
      }),
    ).toThrow(/suggestion changed/)
    expect(db.prepare('SELECT 1 FROM screening_work').get()).toBeUndefined()
  } finally {
    db.close()
  }
})

function classify(
  f: Pick<ReturnType<typeof fixture>, 'db' | 'store' | 'lease'>,
  threadId: string,
  protection: SubmitTriagePrediction['outputs']['protection'] = 'routine',
  confidence: 'high' | 'medium' = 'high',
) {
  f.db.exec('DELETE FROM triage_lease')
  const agent = f.lease()
  const request = prediction(prepareContext(f.db, agent, 'a', [{ id: threadId }]))
  request.producer.harnessId = 'claude'
  request.outputs.protection = protection
  if (request.outputs.filter) request.outputs.filter.confidence = confidence
  expect(submitPrediction(f.store, agent, request)).not.toHaveProperty('error')
}

it('uses a manual Filter out for later routine pitches only and stops on Restore', async () => {
  vi.stubEnv('AMC_AUTO_FILTER', '1')
  const f = fixture()
  try {
    const original = f.put('original')
    f.review(original)
    await settle(f.queue)
    const repeat = f.put('repeat', {
      subject: 'Can we build your app?',
      body: 'We offer mobile app development services.',
    })
    classify(f, repeat)
    await settle(f.queue)
    expect(await f.gmail.getMessageLabels('repeat')).not.toContain('INBOX')
    expect(listFiltered(f.db, 'a', undefined, 20, repeat).threads[0]?.placements[0]).toMatchObject({
      origin: 'automatic',
    })
    f.review(repeat, 'filter.keep')
    await settle(f.queue)
    classify(
      f,
      f.put('later', {
        subject: 'Can we build your app?',
        body: 'We offer mobile app development services.',
      }),
    )
    await settle(f.queue)
    expect(await f.gmail.getMessageLabels('later')).toContain('INBOX')
  } finally {
    f.db.close()
  }
})

const outreach = { subject: 'Free SEO audit', body: 'We offer SEO services for your website.' }

it('keeps protected, doubtful, unrelated and older mail despite matching sender or pitch', async () => {
  vi.stubEnv('AMC_AUTO_FILTER', '1')
  const f = fixture()
  try {
    f.review(f.put('seed'))
    await settle(f.queue)
    const examples = [
      { subject: 'Your receipt' },
      { subject: 'Sicherheit und Anmeldung' },
      { subject: 'Re: Follow-up' },
      { subject: 'Meeting', body: 'Can we meet on Tuesday?' },
      { labels: ['INBOX', 'IMPORTANT'] },
      { labels: ['INBOX', 'STARRED'] },
      { date: Date.now() - 10000 },
      { from: 'other@example.test' },
    ]
    for (const [index, opts] of examples.entries())
      classify(f, f.put(`safe${index}`, { ...outreach, ...opts }))
    classify(f, f.put('unsure', outreach), 'uncertain')
    classify(f, f.put('bill', outreach), 'billing')
    classify(f, f.put('medium', outreach), 'routine', 'medium')
    expect(f.db.prepare("SELECT id FROM owner_action WHERE kind='filter:automatic'").all()).toEqual(
      [],
    )
  } finally {
    f.db.close()
  }
})

it('cannot learn from completed work without a verified move', async () => {
  vi.stubEnv('AMC_AUTO_FILTER', '1')
  const f = fixture()
  try {
    f.review(f.put('seed'))
    await settle(f.queue)
    f.db.exec(
      "UPDATE mutation SET write_journal='[]' WHERE id IN (SELECT mutation_id FROM screening_work)",
    )
    classify(f, f.put('new', outreach))
    await settle(f.queue)
    expect(await f.gmail.getMessageLabels('new')).toContain('INBOX')
  } finally {
    f.db.close()
  }
})

it('rechecks the supporting decision before dispatch and never trains on automatic moves', async () => {
  vi.stubEnv('AMC_AUTO_FILTER', '1')
  const f = fixture()
  try {
    const approval = f.review(f.put('seed'))
    await settle(f.queue)
    classify(f, f.put('new', outreach))
    expect(
      f.db.prepare("SELECT id FROM owner_action WHERE kind='filter:automatic'").all(),
    ).toHaveLength(1)
    await f.handlers[approval.kind]?.undo(f.principal, approval.actionId)
    await settle(f.queue)
    expect(await f.gmail.getMessageLabels('new')).toContain('INBOX')
    expect(
      f.db.prepare("SELECT * FROM triage_event WHERE message_id='a:new' AND kind='decision'").all(),
    ).toHaveLength(0)
  } finally {
    f.db.close()
  }
})

it('requires a week of unanimous assessed evidence before filtering unfamiliar pitches, then pauses on restore', async () => {
  vi.stubEnv('AMC_AUTO_FILTER', '1')
  const f = fixture()
  const start = Date.now() - 8 * 86400000
  const clock = vi.spyOn(Date, 'now')
  try {
    const offer = (i: number) => {
      const thread = f.put(`pitch${i}`, {
        ...outreach,
        from: `agency${i}@pitch${i === 31 ? 1 : i}.test`,
      })
      classify(f, thread)
      return thread
    }
    for (let i = 0; i < 30; i++) {
      clock.mockReturnValue(start + i * 100000)
      const thread = offer(i)
      expect(
        f.db.prepare("SELECT id FROM owner_action WHERE kind='filter:automatic'").get(),
      ).toBeUndefined()
      f.review(thread)
      await settle(f.queue)
    }
    clock.mockReturnValue(start + 86400000)
    f.review(offer(30))
    await settle(f.queue)
    clock.mockReturnValue(start + 8 * 86400000)
    const promoted = offer(31)
    await settle(f.queue)
    expect(await f.gmail.getMessageLabels('pitch31')).not.toContain('INBOX')
    f.review(promoted, 'filter.keep')
    await settle(f.queue)
    offer(32)
    await settle(f.queue)
    expect(await f.gmail.getMessageLabels('pitch32')).toContain('INBOX')
  } finally {
    clock.mockRestore()
    f.db.close()
  }
})

it('keeps a rejected suggestion in Inbox and learns without provider work', async () => {
  const f = fixture()
  try {
    const delayed = f.put('delayed', outreach)
    classify(f, delayed)
    const old = triageQueue(f.db, { threadId: delayed, limit: 1 }).cards[0]
    if (!old) throw new Error('Missing earlier suggestion')
    const threadId = f.put('digest', outreach)
    classify(f, threadId)
    const card = triageQueue(f.db, { threadId, limit: 1 }).cards[0]
    if (!card) throw new Error('Missing suggestion')
    const input = {
      threadId,
      decision: 'filter.keep' as const,
      expectedRevision: card.threadRevision,
      expectedInboxMessageIds: [card.messageId],
      predictionId: card.predictionId,
      clientActionId: randomUUID(),
    }
    const keep = () => reviewFilter(f.store, f.principal, input)
    for (const changed of [
      { predictionId: 'stale' },
      { expectedRevision: input.expectedRevision + 1 },
      { expectedInboxMessageIds: ['stale'] },
      { expectedInboxMessageIds: undefined },
    ]) {
      expect(() => reviewFilter(f.store, f.principal, { ...input, ...changed })).toThrow()
    }
    expect(keep().status).toBe('applied')
    expect(keep().mutationIds).toEqual([])
    expect(
      f.db
        .prepare('SELECT label_id,prediction_id FROM triage_event WHERE action_id=?')
        .all(input.clientActionId),
    ).toEqual([{ label_id: 'filter.keep', prediction_id: card.predictionId }])
    expect(f.db.prepare('SELECT 1 FROM screening_work').get()).toBeUndefined()
    expect(await f.gmail.getMessageLabels('digest')).toContain('INBOX')
    const suggested = (id: string) =>
      triageQueue(f.db, { threadId: id, limit: 1 }).cards.some((c) => c.suggestFilter)
    expect(suggested(threadId)).toBe(false)
    reviewFilter(f.store, f.principal, {
      threadId: delayed,
      decision: 'filter.filtered',
      expectedRevision: old.threadRevision,
      predictionId: old.predictionId,
      clientActionId: randomUUID(),
    })
    await settle(f.queue)
    expect(await f.gmail.getMessageLabels('delayed')).not.toContain('INBOX')
    const next = f.put('nextdigest', outreach)
    classify(f, next)
    expect(suggested(next)).toBe(false)
    const other = f.put('otherdigest', { ...outreach, from: 'else@example.org' })
    classify(f, other)
    expect(suggested(other)).toBe(true)
    await f.handlers[keep().kind]?.undo(f.principal, input.clientActionId)
    const afterUndo = f.put('afterundo', outreach)
    classify(f, afterUndo)
    expect(suggested(afterUndo)).toBe(true)
  } finally {
    f.db.close()
  }
})
