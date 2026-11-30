import type { Address } from '@amc/protocol'
import { decodeSenderName } from '../mail/senders/display-name.ts'
import type { Db } from './database.ts'

export function repairSenderNames(db: Db): void {
  const logChange = db.prepare(
    "INSERT INTO change_log (entity, entity_id, op, at) VALUES (?, ?, 'upsert', ?)",
  )
  const at = Date.now()

  function repair(
    entity: 'message' | 'thread',
    column: 'from_json' | 'participants',
    decode: (value: string) => string,
  ) {
    const rows = db
      .prepare(`SELECT id, ${column} AS value FROM ${entity} WHERE instr(${column}, '=?') > 0`)
      .all() as { id: string; value: string }[]
    const update = db.prepare(`UPDATE ${entity} SET ${column} = ?, modseq = ? WHERE id = ?`)
    for (const { id, value } of rows) {
      const decoded = decode(value)
      if (decoded === value) continue
      const { lastInsertRowid } = logChange.run(entity, id, at)
      update.run(decoded, lastInsertRowid, id)
    }
  }

  function decodeAddress(address: Address): Address {
    const name = decodeSenderName(address.name)
    return name === address.name ? address : { ...address, name }
  }

  repair('message', 'from_json', (value) => {
    const address = JSON.parse(value) as Address
    const decoded = decodeAddress(address)
    return decoded === address ? value : JSON.stringify(decoded)
  })
  repair('thread', 'participants', (value) => {
    const participants = JSON.parse(value) as Address[]
    const decoded = participants.map(decodeAddress)
    return decoded.every((address, index) => address === participants[index])
      ? value
      : JSON.stringify(decoded)
  })
}
