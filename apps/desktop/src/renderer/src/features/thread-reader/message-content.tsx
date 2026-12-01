import { INLINE_IMAGE_TYPES } from '@amc/composer'
import type { AttachmentSummary } from '@amc/protocol'
import { TriangleAlert } from 'lucide-react'
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { HtmlBody, HtmlBodySkeleton, TextBody } from '@/components/message-body'
import { Skeleton } from '@/components/ui/skeleton'
import { senderPreferenceKey } from '@/data/remote-image-preferences'
import { replicaStoreFor } from '@/data/replica-store'
import { useReplicaState, useSyncField } from '@/hooks/use-amc'
import { getAmc } from '@/lib/amc'
import { recordCaughtFailure } from '@/lib/failure'
import type { ReplicaThreadMessage } from '../../../../shared/api'
import { cachedHtmlQuery, htmlSourceKey, readerTextQuery } from './body-queries'
import { phishingSignals } from './phishing-screen'

type PreparedBody = { html: string | null; text: string | null }

function PhishingNotice({ reasons, incomplete }: { reasons: string[]; incomplete: boolean }) {
  if (!reasons.length && !incomplete) return null
  return (
    <div className="mb-3 flex items-start gap-2 rounded-md border border-amber-600/50 bg-amber-500/10 px-3 py-2 text-sm">
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div>
        <p className="font-semibold">
          {reasons.length ? 'Potential phishing' : 'Phishing check incomplete'}
        </p>
        {reasons.map((reason) => (
          <p key={reason}>{reason}</p>
        ))}
        {incomplete && reasons.length > 0 && (
          <p>Part of the message was unavailable for screening.</p>
        )}
        <p>Check the sender and link destinations before opening links.</p>
      </div>
    </div>
  )
}

function useBodyRequest(
  key: object | null,
  load: () => Promise<string | null>,
  enabled: boolean,
  supplied?: string | null,
) {
  const [result, setResult] = useState(() => ({
    key: null as object | null,
    value: supplied ?? null,
  }))
  const pending = useRef(new Map<object, Promise<string | null>>())
  const start = useEffectEvent(load)

  if (supplied !== undefined && (result.key !== key || result.value !== supplied)) {
    setResult({ key, value: supplied })
  }
  const settled = key !== null && result.key === key

  // Biome 2.2 predates Effect Events, whose identities change every render.
  // biome-ignore lint/correctness/useExhaustiveDependencies: The request key describes the loader inputs.
  useEffect(() => {
    if (key === null || settled || !enabled) return

    let request = pending.current.get(key)
    if (!request) {
      const requests = pending.current
      request = start()
      requests.set(key, request)
      const remove = () => requests.delete(key)
      void request.then(remove, remove)
    }
    let active = true
    void request.then(
      (value) => {
        if (active) setResult({ key, value })
      },
      () => {
        if (active) setResult({ key, value: null })
      },
    )
    return () => {
      active = false
    }
  }, [key, settled, enabled])

  return {
    value: result.value,
    hasResult: result.key !== null,
    settled,
  }
}

function inlineImages(attachments: AttachmentSummary[]) {
  return attachments.filter(
    (part) =>
      part.inline &&
      part.contentId &&
      part.size <= 5 * 1024 * 1024 &&
      INLINE_IMAGE_TYPES.includes(part.mimeType),
  )
}

async function embedInlineImages(html: string | null, parts: AttachmentSummary[]) {
  const api = getAmc()
  if (!html || !/src=["']cid:/i.test(html)) return html

  const embedded = new Map(
    await Promise.all(
      parts
        .filter((part) => html.includes(`cid:${part.contentId}`))
        .map(async (part) => {
          const content = await api.inlineAttachment(part.id).catch((error: unknown) => {
            recordCaughtFailure(error)
            return ''
          })
          return [part.contentId, content ? `data:${part.mimeType};base64,${content}` : ''] as const
        }),
    ),
  )
  return html.replace(/(\bsrc=["'])cid:([^"']+)/gi, (original, prefix, contentId) => {
    const data = embedded.get(contentId)
    return data ? prefix + data : original
  })
}

export function MessageContent({
  message,
  darkAppearance = false,
  onHtmlAvailable,
  preparedBody,
}: {
  message: ReplicaThreadMessage
  preparedBody?: PreparedBody
  darkAppearance?: boolean
  onHtmlAvailable?: (available: boolean) => void
}) {
  const { id, bodyText, hasHtml } = message
  const engineUrl = useSyncField((status) => status?.engineUrl ?? null)
  const parts = hasHtml ? inlineImages(message.attachments) : []
  const localHtml = hasHtml && !preparedBody ? cachedHtmlQuery(engineUrl, message) : null
  // Join the speculative read only when there is one to adopt. Other messages can
  // use the normal HTML read, which checks SQLite before asking the Engine.
  const [preparedHtmlKey] = useState(() =>
    localHtml && replicaStoreFor(getAmc()).isQueryActive(localHtml) ? localHtml.key : null,
  )
  const preparedHtml = localHtml?.key === preparedHtmlKey ? localHtml : null
  const { snapshot: cachedHtml } = useReplicaState(preparedHtml)
  const rawHtml = preparedBody ? preparedBody.html : (cachedHtml.data ?? null)
  const readyHtml = rawHtml && (!parts.length || !/src=["']cid:/i.test(rawHtml)) ? rawHtml : null
  const source = hasHtml ? htmlSourceKey(message) : null
  const [htmlAttempt, setHtmlAttempt] = useState(0)
  const htmlKey = useMemo(
    () => (source === null ? null : { id, source, rawHtml, htmlAttempt }),
    [id, source, rawHtml, htmlAttempt],
  )
  const html = useBodyRequest(
    htmlKey,
    async () => embedInlineImages(rawHtml ?? (await getAmc().messageHtml(id)), parts),
    hasHtml && (!preparedHtml || cachedHtml.state !== 'first-load') && readyHtml === null,
    preparedBody && !rawHtml && htmlAttempt === 0 ? null : (readyHtml ?? undefined),
  )
  // If lookahead missed the HTML cache, the already available text can be read
  // while the selected reader fetches HTML. A warm hit can render HTML directly.
  const htmlValue = preparedBody && !html.settled ? null : html.value
  const showHtmlRetry = hasHtml && html.hasResult && (!preparedBody || !rawHtml)
  const showText = !hasHtml || showHtmlRetry || (preparedHtml !== null && cachedHtml.data === null)
  const suppliedText = bodyText ?? preparedBody?.text ?? null
  const needsText = suppliedText === null && showText && !htmlValue
  const { snapshot: deferred, refresh } = useReplicaState(
    needsText ? readerTextQuery(engineUrl, message) : null,
  )
  const text = suppliedText ?? deferred.data
  const settled = deferred.state === 'first-error' || deferred.state === 'empty-success'
  const [lastText, setLastText] = useState<string | null>(null)
  if (text !== undefined && text !== lastText) setLastText(text)
  const visibleText = text === undefined && !settled && !preparedBody ? lastText : text
  const [reserveTextSpace] = useState(bodyText === null)
  const htmlAvailable = hasHtml && Boolean(htmlValue)
  useLayoutEffect(() => onHtmlAvailable?.(htmlAvailable), [htmlAvailable, onHtmlAvailable])

  const screenedHtml = rawHtml ?? htmlValue
  const reasons = useMemo(
    () =>
      preparedBody
        ? phishingSignals(
            message.subject ?? '',
            message.from?.address,
            screenedHtml,
            visibleText ?? null,
          )
        : [],
    [preparedBody, message.subject, message.from?.address, screenedHtml, visibleText],
  )
  const notice = preparedBody && (
    <PhishingNotice reasons={reasons} incomplete={hasHtml ? !screenedHtml : visibleText == null} />
  )

  if (hasHtml && htmlValue) {
    const senderKey = senderPreferenceKey(message.accountId, message.from?.address ?? null)
    return (
      <>
        {notice}
        <HtmlBody html={htmlValue} senderKey={senderKey} darkAppearance={darkAppearance} />
      </>
    )
  }
  if ((visibleText != null && showText) || settled || showHtmlRetry) {
    return (
      <div
        className={reserveTextSpace ? 'min-h-11' : undefined}
        data-reader-body-pending={
          (hasHtml && !html.settled) || (needsText && !settled && visibleText == null)
            ? ''
            : undefined
        }
      >
        {notice}
        {showHtmlRetry && (
          <button
            type="button"
            className="min-h-8 text-sm underline"
            aria-disabled={!html.settled}
            onClick={() => {
              if (html.settled) setHtmlAttempt((attempt) => attempt + 1)
            }}
          >
            {html.settled ? 'Could not load formatted email. Retry' : 'Retrying formatted email…'}
          </button>
        )}
        {visibleText != null && showText && <TextBody text={visibleText} />}
        {settled && visibleText == null && (
          <button type="button" className="min-h-11 text-sm underline" onClick={refresh}>
            Could not load message. Retry
          </button>
        )}
      </div>
    )
  }

  if (hasHtml)
    return (
      <>
        {notice}
        <HtmlBodySkeleton />
      </>
    )

  return (
    <div className="min-h-11 py-2" aria-busy="true" data-reader-body-pending="">
      {notice}
      <Skeleton className="h-3 w-3/4" />
    </div>
  )
}
