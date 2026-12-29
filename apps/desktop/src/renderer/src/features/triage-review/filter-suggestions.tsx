import { ArrowLeft, ChevronRight, ListFilter } from 'lucide-react'
import { Dialog } from 'radix-ui'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import type { ReviewStore } from './store'
import { SuggestionList } from './suggestion-list'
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
    total,
  } = useFilterSuggestions(accountId, store)
  if (!open && (count === 0 || count === undefined)) return null
  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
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
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Content className="fixed inset-0 z-40 flex flex-col bg-background outline-none">
          <div className="app-drag h-10 shrink-0" />
          <main className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-5 sm:px-8">
            <header className="flex shrink-0 items-center gap-4 border-b py-4">
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => changeOpen(false)}>
                <ArrowLeft /> Inbox <Kbd>Esc</Kbd>
              </Button>
              <div className="min-w-0 flex-1 border-l pl-4">
                <Dialog.Title className="text-lg font-semibold tracking-tight">
                  Filter suggestions
                </Dialog.Title>
                <Dialog.Description className="text-sm text-muted-foreground">
                  Uncheck to keep in Inbox. AMC won’t suggest filtering those senders again.
                </Dialog.Description>
              </div>
              {error
                ? !results.size && <Button onClick={() => void load()}>Retry</Button>
                : !!rows?.length && (
                    <Button
                      disabled={busy || !total}
                      onClick={() => void apply()}
                      className="tabular-nums"
                    >
                      {busy
                        ? `Applying ${results.size}/${total}…`
                        : !selected.length
                          ? `Keep all (${total})`
                          : selected.length === total
                            ? `Apply all (${total})`
                            : `Filter ${selected.length} · Keep ${total - selected.length}`}
                    </Button>
                  )}
              {!!error && !!results.size && <Button onClick={() => changeOpen(false)}>Done</Button>}
            </header>
            {error && (
              <p role="alert" className="py-3 text-sm">
                {error}
              </p>
            )}
            {!rows && !error && <output className="py-4">Loading suggestions…</output>}
            {rows?.length === 0 && <p className="py-4">No filter suggestions right now.</p>}
            {!!rows?.length && (
              <SuggestionList
                rows={rows}
                results={results}
                locked={busy || !!results.size}
                excluded={excluded}
                onCheck={(id, checked) => {
                  const next = new Set(excluded)
                  if (checked) next.delete(id)
                  else next.add(id)
                  setExcluded(next)
                }}
              />
            )}
          </main>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
