import { MAX_DRAFT_ATTACHMENT_BYTES } from '@amc/protocol'
import { z } from 'zod'

export const DraftAttachmentFile = z.object({
  filename: z
    .string()
    .min(1)
    .max(255)
    .refine((filename) => !/[\r\n]/.test(filename) && !filename.includes('\0')),
  mimeType: z
    .string()
    .max(200)
    .regex(/^[\w.+-]+\/[\w.+-]+$/),
  content: z.base64().max((MAX_DRAFT_ATTACHMENT_BYTES * 4) / 3),
})

const id = z.string().min(1).max(512)
export const DraftAttachmentEdit = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('add'), file: DraftAttachmentFile }),
  z.strictObject({ kind: z.literal('replace'), id, file: DraftAttachmentFile }),
  z.strictObject({ kind: z.literal('remove'), id }),
])

export type DraftAttachmentEdit = z.infer<typeof DraftAttachmentEdit>
