import { useEffect, useRef, useState } from 'react'
import { SenderAvatar } from '../sender-avatar/sender-avatar'
import type { Suggestion } from './filter-batch'

export function SuggestionList({
  rows,
  results,
  locked,
  excluded,
  onCheck,
}: {
  rows: Suggestion[]
  results: ReadonlyMap<string, string>
  locked: boolean
  excluded: ReadonlySet<string>
  onCheck: (id: string, checked: boolean) => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    const root = viewport.current
    if (!root || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible((previous) => {
          const next = new Set(previous)
          for (const entry of entries) {
            const id = entry.target.getAttribute('data-suggestion')
            if (!id) continue
            if (entry.isIntersecting) next.add(id)
            else next.delete(id)
          }
          return next
        })
      },
      { root },
    )
    for (const item of root.children) observer.observe(item)
    return () => observer.disconnect()
  }, [])
  return (
    <div ref={viewport} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      {rows.map(
        ({ action: { id, accountId, messageId }, subject, name, sender, disabled, keepOnly }) => (
          <label
            key={id}
            data-suggestion={id}
            className="flex min-h-14 cursor-pointer items-center gap-4 border-b px-3 py-2 [contain-intrinsic-block-size:auto_56px] [content-visibility:auto] hover:bg-muted/50 focus-within:bg-accent has-disabled:cursor-default"
          >
            <input
              type="checkbox"
              className="size-4 shrink-0 cursor-pointer disabled:cursor-default"
              aria-label={keepOnly ? 'Keep in Inbox' : undefined}
              checked={!disabled && (keepOnly ? excluded.has(id) : !excluded.has(id))}
              disabled={disabled || locked}
              onChange={(event) =>
                onCheck(id, keepOnly ? !event.target.checked : event.target.checked)
              }
            />
            <SenderAvatar
              accountId={accountId}
              messageId={visible.has(id) ? messageId : undefined}
              address={sender}
              name={name}
            />
            <span className="grid min-w-0 flex-1">
              <span dir="auto" className="truncate text-sm font-medium" title={subject}>
                {subject}
              </span>
              <span dir="ltr" className="text-[13px] wrap-anywhere text-muted-foreground">
                {sender}
              </span>
            </span>
            {(disabled || keepOnly || results.has(id)) && (
              <span className="text-xs text-muted-foreground">
                {disabled ? 'Unavailable' : (results.get(id) ?? 'Keep in Inbox only')}
              </span>
            )}
          </label>
        ),
      )}
    </div>
  )
}
