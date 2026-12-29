import { ChevronRight, ListFilter } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import type { ReviewStore } from './store'
import { useFilterSuggestions } from './use-filter-suggestions'

export function FilterSuggestions({
  accountId,
  store,
}: {
  accountId: string | null
  store: ReviewStore
}) {
  const {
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
  } = useFilterSuggestions(accountId, store)
  if (!open && (count === 0 || count === undefined)) return null
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button
          data-filter-suggestions
          variant="ghost"
          size="sm"
          className="h-10 w-full shrink-0 justify-start rounded-none border-b px-4 text-xs"
        >
          <ListFilter /> <span className="truncate">Review filter suggestions</span>
          <span className="ml-auto tabular-nums text-muted-foreground">{count}</span>
          <ChevronRight />
        </Button>
      </DialogTrigger>
      <DialogContent showCloseButton={!busy} className="max-h-[92vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Filter suggestions</DialogTitle>
          <DialogDescription>
            Your agent suggests moving these threads to Filtered. Uncheck any you want to keep in
            Inbox. Senders won’t be blocked.
          </DialogDescription>
        </DialogHeader>
        {!rows && !error && <output>Loading suggestions…</output>}
        {rows?.length === 0 && <p>No filter suggestions right now.</p>}
        {!!rows?.length && (
          <div className="min-h-0 max-h-[55vh] overflow-y-auto divide-y border-y">
            {rows.map(({ action: { id }, subject, sender, account, snippet, disabled }) => (
              <label
                key={id}
                className="flex cursor-pointer items-start gap-3 px-2 py-3 hover:bg-muted/50 has-disabled:cursor-default"
              >
                <input
                  type="checkbox"
                  className="mt-1 size-4 shrink-0"
                  checked={!disabled && !excluded.has(id)}
                  disabled={disabled || busy || !!results.size}
                  onChange={(event) => {
                    const next = new Set(excluded)
                    if (event.target.checked) next.delete(id)
                    else next.add(id)
                    setExcluded(next)
                  }}
                />
                <span className="grid min-w-0 flex-1 gap-0.5 text-xs text-muted-foreground">
                  <span className="truncate" title={sender}>
                    {sender} → {account}
                  </span>
                  <span className="truncate text-sm font-medium text-foreground" title={subject}>
                    {subject}
                  </span>
                  <span className="truncate">{snippet}</span>
                </span>
                {disabled ? 'Unavailable' : results.get(id)}
              </label>
            ))}
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => changeOpen(false)}>
            {results.size ? 'Done' : 'Cancel'}
          </Button>
          {error
            ? !results.size && <Button onClick={() => void load()}>Retry</Button>
            : !!rows?.length && (
                <Button disabled={busy || !selected.length} onClick={() => void apply()}>
                  {busy
                    ? `Applying ${results.size}/${selected.length}…`
                    : `${selected.length === rows.length ? 'Apply all' : 'Apply selected'} (${selected.length})`}
                </Button>
              )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
