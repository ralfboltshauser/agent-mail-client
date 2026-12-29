import { randomUUID } from 'node:crypto'
import type { SubmitTriagePrediction } from '@amc/protocol'
import type { Db } from '../../db/database.ts'
import { liveOwner } from '../senders/actions.ts'
import type { MailStore } from '../store.ts'
import { arrivalKey, generation, messageFeatures } from './annotations.ts'
import { localProtection } from './protection.ts'

const day = 86400000
const version = 'pitch-v1'
type Producer = SubmitTriagePrediction['producer']

// Require independent commercial language. A classifier's confidence alone never authorizes a move.
function pitch(text: string) {
  const offer =
    /\b(?:we (?:offer|provide|speciali[sz]e|can help)|i (?:can|offer)|let['’]s|our (?:agency|team|services)|free (?:audit|consultation)|would you be interested|can we)\b/i
  if (!offer.test(text)) return null
  if (
    /\b(?:seo services|seo audit|backlinks?|link building|guest post(?:ing)?|improve your (?:google |search )?rankings?)\b/i.test(
      text,
    )
  )
    return 'seo'
  if (
    /\b(?:(?:mobile )?app development services|(?:build|develop|create) (?:your|an?)(?: mobile)? app)\b/i.test(
      text,
    )
  )
    return 'app'
  return null
}

function safeMessage(store: MailStore, mid: string) {
  const row = store.db
    .prepare(`
    SELECT i.address, m.account_id, m.thread_id, m.subject, m.snippet, substr(m.body_text,1,4096) AS body,
      m.delivered_at, m.list_id, m.list_unsubscribe, m.in_reply_to, m.refs, m.starred,
      EXISTS(SELECT 1 FROM json_each(m.provider_label_ids) WHERE value=m.account_id||':CATEGORY_PROMOTIONS') AS promotion
    FROM message m JOIN sender_index i ON i.message_id=m.id JOIN account a ON a.id=m.account_id
    WHERE m.id=? AND i.in_inbox=1
      AND (a.kind='gmail' OR EXISTS (SELECT 1 FROM imap_location l WHERE l.message_id=m.id
        AND l.label_id=m.account_id||':INBOX' AND l.verified=1))
      AND NOT EXISTS (SELECT 1 FROM sender_evidence e WHERE e.account_id=i.account_id AND e.address=i.address)
      AND NOT EXISTS (SELECT 1 FROM attachment WHERE message_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM owner_handled h WHERE h.thread_id=m.thread_id AND h.message_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM message sibling WHERE sibling.thread_id=m.thread_id AND sibling.id!=m.id
        AND EXISTS (SELECT 1 FROM json_each(sibling.label_ids) WHERE value IN (m.account_id||':SENT',m.account_id||':DRAFT',m.account_id||':INBOX')))
  `)
    .get(mid)
  if (
    !row ||
    row.starred ||
    row.in_reply_to ||
    row.refs ||
    !row.delivered_at ||
    localProtection(store, mid)[0] !== 'routine'
  )
    return
  const text = `${row.subject} ${row.snippet} ${row.body ?? ''}`.normalize('NFKC')
  if (
    !String(row.subject ?? '').trim() ||
    !String(row.snippet || row.body || '').trim() ||
    /^\s*(?:re|aw|fw|fwd|wg):/i.test(String(row.subject)) ||
    /\b(?:receipt|invoice|payment|billing|security|login|passcode|verification|password|statement|order confirmation|purchase|subscription renewal|refund|payroll|tax|appointment|deadline|urgent|action required|booking|reservation|contract|signature|rechnung|quittung|beleg|zahlung|mahnung|bestellbestätigung|anmeldung|sicherheit|passwort|bestätigungscode|lohnabrechnung|termin|frist|facture|paiement|connexion|fattura|pagamento)\b/iu.test(
      text,
    )
  )
    return
  const pattern = pitch(text)
  if (
    !pattern &&
    !row.promotion &&
    !row.list_id &&
    !row.list_unsubscribe &&
    !/\b(?:unsubscribe|special offer|limited time|newsletter|sale|rabatt|abmelden|sonderangebot)\b/i.test(
      text,
    )
  )
    return
  return {
    accountId: String(row.account_id),
    threadId: String(row.thread_id),
    delivered: Number(row.delivered_at),
    pattern,
  }
}

export function filterCandidate(
  store: MailStore,
  mid: string,
  { outputs, producer }: SubmitTriagePrediction,
) {
  if (
    process.env.AMC_AUTO_FILTER !== '1' ||
    producer.harnessId !== 'claude' ||
    !producer.modelId ||
    outputs.protection !== 'routine' ||
    outputs.filter?.labelId !== 'filter.filtered' ||
    outputs.filter.confidence !== 'high' ||
    (outputs.bucket &&
      !['bucket.newsletters', 'bucket.later', 'bucket.when_i_have_time', 'bucket.update'].includes(
        outputs.bucket.labelId,
      ))
  )
    return
  const message = safeMessage(store, mid)
  if (message) return { version, pattern: message.pattern }
}

// Superseded work can finish successfully without changing the provider.
const verifiedMove = `EXISTS (
  SELECT 1 FROM mutation m JOIN filtered_destination dest ON dest.account_id=a.account_id,
    json_each(m.write_journal) j, json_each(j.value, '$.applied') c,
    json_each(c.value, '$.revisions') revision
  WHERE m.id=w.mutation_id AND c.value ->> 'message_id'=w.message_id
    AND revision.key=a.account_id || ':' || dest.provider_id AND revision.value IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(c.value, '$.after') flag
      WHERE flag.key=revision.key AND flag.value=1)
)`

// Only the most recent explicit choice for this sender may authorize a repeat.
// Undo, erasure, restore and failed provider moves cannot supply positive evidence.
function exact(db: Db, account: string, gen: number, hash: string) {
  return db
    .prepare(`
    SELECT e.id, e.created_at, e.label_id, e.detail_json ->> 'learnSender' AS learn,
      a.token_id, a.undo_requested_at, ${verifiedMove} AS verified, w.status
    FROM triage_event e JOIN owner_action a ON a.id=e.action_id
    LEFT JOIN screening_work w ON w.action_id=e.action_id AND w.message_id=e.message_id
    WHERE e.account_id=? AND e.account_generation=? AND e.kind='decision'
      AND e.features_json ->> 'senderHash'=? AND e.axis IN ('filter','sender')
      AND (e.label_id!='filter.filtered' OR e.detail_json ->> 'learnSender'=1)
    ORDER BY e.seq DESC LIMIT 1
  `)
    .get(account, gen, hash)
}

// Shadow evidence is scoped to one account, guard and producer. Every would-move
// arrival must have explicit support. Unchecked and reversed choices stop promotion.
function learned(
  db: Db,
  account: string,
  gen: number,
  pattern: string,
  producer: Producer,
  arrival: string,
) {
  const samples = db
    .prepare(`
    SELECT json_array_length(p.detail_json, '$.exampleIds') AS examples, p.arrival_key, p.created_at AS predicted, d.id, d.created_at, a.token_id,
      a.undo_requested_at, ${verifiedMove} AS verified, w.status, d.label_id, d.detail_json ->> 'learnSender' AS learn,
      p.features_json ->> 'senderHash' AS sender
    FROM triage_event p
    LEFT JOIN triage_event d ON d.seq=(SELECT max(x.seq) FROM triage_event x
      WHERE x.account_id=p.account_id AND x.account_generation=p.account_generation AND x.axis='filter'
      AND x.subject_key=p.subject_key AND x.kind='decision' AND x.seq>p.seq)
    LEFT JOIN owner_action a ON a.id=d.action_id
    LEFT JOIN screening_work w ON w.action_id=d.action_id AND w.message_id=d.message_id
    WHERE p.account_id=? AND p.account_generation=? AND p.axis='filter' AND p.kind='prediction'
      AND p.detail_json ->> '$.auto.version'=? AND p.detail_json ->> '$.auto.pattern'=?
      AND p.model_id=? AND p.prompt_version=? AND p.adapter_version=? AND p.harness_id=?
      AND p.created_at>=? AND p.arrival_key!=?
      AND NOT EXISTS(SELECT 1 FROM screening_work sw WHERE sw.prediction_id=p.id AND d.id IS NULL)
    ORDER BY p.seq DESC
  `)
    .all(
      account,
      gen,
      version,
      pattern,
      producer.modelId,
      producer.promptVersion,
      producer.adapterVersion,
      producer.harnessId,
      Date.now() - 90 * day,
      arrival,
    )
  // Retrieved examples can bias a prediction. Only independent approvals add
  // support, but any contrary decision (including a restore) still vetoes it.
  const independent = samples.filter((row) => row.examples === 0)
  if (
    new Set(independent.map((row) => row.arrival_key)).size < 30 ||
    new Set(independent.map((row) => row.sender)).size < 10 ||
    samples.some((row) => !confirmed(row)) ||
    Number(independent.at(-1)?.predicted) > Date.now() - 7 * day
  )
    return
  return independent[0]
}

function confirmed(row: Record<string, unknown>) {
  return (
    row.label_id === 'filter.filtered' &&
    row.learn === 1 &&
    row.undo_requested_at === null &&
    row.verified === 1 &&
    row.status === 'applied'
  )
}

function permit(store: MailStore, mid: string, predictionId: string) {
  if (process.env.AMC_AUTO_FILTER !== '1') return
  const { db } = store
  const message = safeMessage(store, mid)
  const arrival = arrivalKey(db, mid)
  if (!message || !arrival) return
  const { accountId, threadId, pattern, delivered } = message
  const gen = generation(db, accountId)
  const hash = messageFeatures(db, accountId, gen, mid).senderHash
  if (!hash) return
  const prediction = db
    .prepare(`
    SELECT p.harness_id AS harnessId,p.model_id AS modelId,p.adapter_version AS adapterVersion,
      p.prompt_version AS promptVersion, p.detail_json ->> '$.auto.pattern' AS pattern
    FROM triage_event p JOIN thread t ON t.id=p.thread_id
    WHERE p.id=? AND p.account_id=? AND p.account_generation=? AND p.arrival_key=? AND p.message_id=?
      AND p.thread_id=? AND p.features_json ->> 'senderHash'=? AND p.detail_json ->> '$.auto.version'=?
      AND t.filter_suggestion_event_id=p.id AND t.filter_suggestion_message_id=p.message_id
      AND NOT EXISTS (SELECT 1 FROM triage_event e WHERE e.account_id=p.account_id
        AND e.account_generation=p.account_generation AND e.arrival_key=p.arrival_key AND e.kind='decision')
  `)
    .get(predictionId, accountId, gen, arrival, mid, threadId, hash, version)
  if (!prediction || prediction.pattern !== pattern) return
  const sender = exact(db, accountId, gen, hash)
  const evidence =
    sender ??
    (pattern
      ? learned(db, accountId, gen, pattern, prediction as unknown as Producer, arrival)
      : undefined)
  if (
    !evidence ||
    !confirmed(evidence) ||
    Number(evidence.created_at) >= delivered ||
    Number(evidence.created_at) < Date.now() - 90 * day ||
    !liveOwner(db, String(evidence.token_id))
  )
    return
  return {
    accountId,
    threadId,
    arrival,
    tokenId: String(evidence.token_id),
    support: String(evidence.id),
    rule: sender ? 'sender' : pattern,
  }
}

export function enqueueAutomatic(store: MailStore, mid: string, predictionId: string) {
  const proof = permit(store, mid, predictionId)
  if (!proof) return
  const { db } = store
  if (
    db
      .prepare(`
    SELECT 1 FROM screening_work w JOIN owner_action a ON a.id=w.action_id
    WHERE a.account_id=? AND ((a.kind='filter:automatic' AND w.identity=?) OR (w.message_id=? AND w.status='pending'))
  `)
      .get(proof.accountId, proof.arrival, mid)
  )
    return
  if (
    proof.rule !== 'sender' &&
    Number(
      db
        .prepare(`
    SELECT count(*) AS n FROM owner_action WHERE account_id=? AND kind='filter:automatic'
      AND created_at>=? AND request ->> 'rule'!='sender'
  `)
        .get(proof.accountId, Date.now() - day)?.n,
    ) >= 5
  )
    return
  const id = randomUUID()
  db.prepare(`INSERT INTO owner_action (id,account_id,token_id,kind,request,created_at)
    VALUES (?,?,?,'filter:automatic',?,?)`).run(
    id,
    proof.accountId,
    proof.tokenId,
    JSON.stringify({
      decision: 'filter.filtered',
      threadId: proof.threadId,
      support: proof.support,
      rule: proof.rule,
    }),
    Date.now(),
  )
  db.prepare(
    'INSERT INTO screening_work (action_id,identity,message_id,prediction_id) VALUES (?,?,?,?)',
  ).run(id, proof.arrival, mid, predictionId)
}

export function automaticAllowed(store: MailStore, id: string, mid: string) {
  const work = store.db
    .prepare(`
    SELECT w.prediction_id, w.identity, a.request FROM screening_work w JOIN owner_action a ON a.id=w.action_id
    WHERE w.action_id=? AND w.message_id=? AND a.kind='filter:automatic'
      AND w.status='pending' AND w.undo_error IS NULL
  `)
    .get(id, mid)
  if (!work) return false
  const proof = permit(store, mid, String(work.prediction_id))
  return (
    !!proof &&
    proof.arrival === work.identity &&
    proof.support === JSON.parse(String(work.request)).support
  )
}
