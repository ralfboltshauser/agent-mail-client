import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { getAmc } from '@/lib/amc'
import { recordCaughtFailure } from '@/lib/failure'
import { prepareBatch, type Suggestion, suggestions, unchanged } from './filter-batch'
import { statusLabel } from './journal'
import { reviewError } from './model'
import type { ReviewStore } from './store'

export function useFilterSuggestions(accountId: string | null, store: ReviewStore) {
  const smart = getAmc().smartInbox
  const [count, setCount] = useState<number | null>()
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<Suggestion[]>()
  const [excluded, setExcluded] = useState(new Set<string>())
  const [results, setResults] = useState(new Map<string, string>())
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const submitting = useRef(false)

  useEffect(() => {
    if (!smart || open) return
    let timer: ReturnType<typeof setTimeout>
    let version = 0
    const refresh = () => {
      clearTimeout(timer)
      const read = ++version
      timer = setTimeout(() => {
        void suggestions(smart, accountId).then(
          (cards) => {
            if (read === version) setCount(cards.length)
          },
          (cause) => {
            recordCaughtFailure(cause)
            if (read === version) setCount(null)
          },
        )
      }, 500)
    }
    refresh()
    const stop = getAmc().onChanged(refresh)
    return () => {
      stop()
      clearTimeout(timer)
      version++
    }
  }, [smart, accountId, open])
  useEffect(
    () => () => {
      generation.current++
    },
    [],
  )

  const load = async () => {
    if (!smart) return
    const read = ++generation.current
    setRows(undefined)
    setResults(new Map())
    setExcluded(new Set())
    setError('')
    try {
      await store.restore()
      const batch = await prepareBatch(smart, accountId)
      if (read === generation.current) {
        setRows(batch)
        setCount(batch.length)
      }
    } catch (cause) {
      if (read === generation.current) setError(reviewError(cause))
    }
  }
  const selected = rows?.filter((row) => !row.disabled && !excluded.has(row.action.id)) ?? []
  const apply = async () => {
    if (!smart || submitting.current || !selected.length) return
    submitting.current = true
    setBusy(true)
    const read = generation.current
    try {
      const current = new Map(
        (await suggestions(smart, accountId)).map((card) => [card.threadId, card]),
      )
      const outcomes = new Map<string, string>()
      let queued = 0
      let applied = 0
      for (const row of selected) {
        if (read !== generation.current) return
        const status = unchanged(row, current.get(row.card.threadId))
          ? await store.applySuggestion(row.action)
          : undefined
        outcomes.set(row.action.id, status ? statusLabel(status) : 'Skipped')
        if (status === 'pending') queued++
        if (status === 'applied') applied++
        setResults(new Map(outcomes))
      }
      if (read !== generation.current) return
      if (queued + applied === selected.length) {
        setOpen(false)
        toast(
          [applied && `${applied} filtered`, queued && `${queued} queued`]
            .filter(Boolean)
            .join(' · '),
          { description: 'Undo individual moves in Triage action history.' },
        )
      } else
        setError(
          'Some threads changed or could not be filtered. Check Triage action history before retrying.',
        )
    } catch (cause) {
      setError(reviewError(cause))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  function changeOpen(next: boolean) {
    if (submitting.current) return
    setOpen(next)
    if (next) void load()
    else generation.current++
  }
  return {
    count,
    open,
    changeOpen,
    rows,
    excluded,
    setExcluded,
    busy,
    results,
    error,
    load,
    apply,
    selected,
  }
}
