import { useId } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { EmailTemplate } from './templates'

export function TemplateForm({
  editing,
  onSave,
  onCancel,
  onDelete,
  onError,
}: {
  editing: EmailTemplate
  onSave: (template: EmailTemplate) => void
  onCancel: () => void
  onDelete: () => void
  onError: (error: string) => void
}) {
  const id = useId()
  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        const name = String(form.get('name')).trim()
        const body = String(form.get('body'))
        if (!name || !body.trim()) {
          onError('Enter a name and message.')
          return
        }
        onSave({ ...editing, name, body, subject: String(form.get('subject')).trim() })
      }}
    >
      <label htmlFor={`${id}-name`} className="grid gap-1 text-sm">
        Name
        <Input id={`${id}-name`} name="name" defaultValue={editing.name} required />
      </label>
      <label htmlFor={`${id}-subject`} className="grid gap-1 text-sm">
        Subject for new messages
        <Input id={`${id}-subject`} name="subject" defaultValue={editing.subject} />
      </label>
      <label className="grid gap-1 text-sm">
        Message
        <textarea
          name="body"
          rows={5}
          defaultValue={editing.body}
          required
          aria-describedby={`${id}-help`}
          className="rounded-md border border-input bg-transparent px-3 py-2 focus-visible:outline-ring"
        />
      </label>
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        Use {'{{Project}}'} for a value you fill in each time.
      </p>
      <div className="flex gap-2">
        <Button type="submit" size="sm">
          Save template
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        {editing.id && (
          <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={onDelete}>
            Delete template
          </Button>
        )}
      </div>
    </form>
  )
}
