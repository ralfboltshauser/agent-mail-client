import { TRIAGE_RECENT_WINDOW_MS } from '@amc/protocol'
import { isOwnerAddress } from '../senders/index.ts'
import type { MailStore } from '../store.ts'

const protectedContent =
  /\b(?:security|account|password|passcode|login|log[ -]?in|sign[ -]?in|verification|verify|otp|2fa|mfa|fraud|suspicious|urgent|immediately|breach|compromised|unauthori[sz]ed|recovery|authentication|billing|bill|payment|invoice|due today|deadline|overdue)\b/i

export function localProtection(store: MailStore, mid: string) {
  const row = store.db
    .prepare(`
    SELECT m.subject, m.snippet, m.delivered_at, a.kind, a.cursor ->> 'imapMoves' AS imap_moves,
      m.account_id || ':IMPORTANT' IN (SELECT value FROM json_each(m.provider_label_ids)) AS important,
      r.decision, i.address, s.ready,
      (SELECT count(*) FROM message sibling
        WHERE sibling.thread_id = m.thread_id
          AND (sibling.id=m.id OR m.account_id || ':INBOX' IN (SELECT value FROM json_each(sibling.label_ids)))
          AND NOT EXISTS (SELECT 1 FROM json_each(sibling.label_ids)
            WHERE value IN (m.account_id || ':SENT', m.account_id || ':DRAFT',
              m.account_id || ':SPAM', m.account_id || ':TRASH'))) AS inbox_messages
    FROM message m JOIN account a ON a.id = m.account_id
    LEFT JOIN sender_index i ON i.message_id = m.id
    LEFT JOIN sender_scan s ON s.account_id = m.account_id
    LEFT JOIN sender_rule r ON r.account_id = i.account_id AND r.address = i.address
    WHERE m.id = ?
  `)
    .get(mid)
  if (!row) return ['unavailable']
  const age = Date.now() - Number(row.delivered_at)
  const signals = [
    row.decision === 'accept' ? 'sender_accept' : null,
    row.decision === 'block' ? 'sender_block' : null,
    row.important ? 'provider_important' : null,
    row.address && isOwnerAddress(store, String(row.address)) ? 'owner_sender' : null,
    protectedContent.test(`${row.address} ${row.subject} ${row.snippet}`)
      ? 'protected_content'
      : null,
    !row.address || !row.ready || !row.delivered_at ? 'incomplete' : null,
    row.delivered_at && (age < 0 || age > TRIAGE_RECENT_WINDOW_MS) ? 'outside_recent_window' : null,
    row.inbox_messages !== 1 ? 'mixed_thread' : null,
    row.kind === 'imap' && row.imap_moves !== 1 ? 'safe_move_unavailable' : null,
  ].filter((signal) => signal !== null)
  return signals.length ? signals : ['routine']
}
