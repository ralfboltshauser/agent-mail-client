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
  const eligible =
    rows?.filter((row) => !row.disabled && (!row.keepOnly || excluded.has(row.action.id))) ?? []
  const selected = eligible.filter((row) => !excluded.has(row.action.id))
  const apply = async () => {
    if (!smart || submitting.current || !eligible.length) return
    submitting.current = true
    setBusy(true)
    const read = generation.current
    try {
      const outcomes = new Map<string, string>()
      let queued = 0
      let applied = 0
      let kept = 0
      // If choices conflict for one address, let Keep win for future mail.
      const decisions = [...selected, ...eligible.filter((row) => excluded.has(row.action.id))]
      for (const row of decisions) {
        const keep = excluded.has(row.action.id)
        const { action } = row
        if (action.decision.kind !== 'filter') continue
        const decision: typeof action = keep
          ? {
              ...action,
              label: 'Keep in Inbox',
              decision: {
                kind: 'filter',
                input: { ...action.decision.input, decision: 'filter.keep' },
              },
            }
          : action
        if (read !== generation.current) return
        const page = await smart
          .triageQueue({ threadId: row.card.threadId, limit: 1 })
          .catch((cause) => {
            recordCaughtFailure(cause)
            return undefined
          })
        if (read !== generation.current) return
        const status =
          (!keep || !!row.card.predictionId) && unchanged(row, page?.cards[0])
            ? await store.applySuggestion(decision)
            : undefined
        outcomes.set(row.action.id, status ? statusLabel(status) : 'Skipped')
        if (status === 'pending') queued++
        if (status === 'applied') {
          if (keep) kept++
          else applied++
        }
        setResults(new Map(outcomes))
      }
      if (read !== generation.current) return
      if (queued + applied + kept === eligible.length) {
        setOpen(false)
        toast(
          [kept && `${kept} kept`, applied && `${applied} filtered`, queued && `${queued} queued`]
            .filter(Boolean)
            .join(' · '),
          { description: 'Undo individual decisions in Triage action history.' },
        )
      } else
        setError(
          'Some threads changed or could not be saved. Check Triage action history before retrying.',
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
    total: eligible.length,
  }
}
