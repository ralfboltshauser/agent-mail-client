import type { Editor } from '@tiptap/react'
import { memo, useId, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { DraftSession } from './draft-session'
import { TemplateForm } from './template-form'
import {
  type EmailTemplate,
  fillTemplate,
  readTemplates,
  saveTemplates,
  templateFields,
} from './templates'
import { useDraftValue } from './use-draft-value'

export const TemplatePicker = memo(function TemplatePicker({
  editor,
  session,
  includeSubject,
  locked,
}: {
  editor: Editor | null
  session: DraftSession
  includeSubject: boolean
  locked: boolean
}) {
  const [open, setOpen] = useState(false)
  const [templates, setTemplates] = useState<EmailTemplate[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [editing, setEditing] = useState<EmailTemplate | null>(null)
  const [error, setError] = useState('')
  const [applySubject, setApplySubject] = useState(false)
  const id = useId()
  const inserted = useRef(false)
  const selected = templates.find(({ id }) => id === selectedId) ?? templates[0]

  function changeOpen(next: boolean) {
    if (next) {
      setError('')
      setEditing(null)
      setApplySubject(false)
      inserted.current = false
      try {
        setTemplates(readTemplates())
      } catch {
        setTemplates([])
        setError('Could not load email templates.')
      }
    }
    setOpen(next)
  }

  function persist(template: EmailTemplate, remove = false) {
    try {
      const current = readTemplates()
      const id = template.id || crypto.randomUUID()
      const index = current.findIndex(({ id }) => id === template.id)
      if (remove) {
        if (index >= 0) current.splice(index, 1)
      } else if (index < 0) {
        current.push({ ...template, id })
      } else {
        current[index] = template
      }
      saveTemplates(current)
      setTemplates(current)
      setSelectedId(remove ? '' : id)
      setEditing(null)
      setError('')
    } catch {
      setError('Could not save email templates.')
    }
  }

  const subjectIsBlank = useDraftValue(session, (draft) => open && !draft.fields.subject.trim())
  const availableSubject = includeSubject && subjectIsBlank ? selected?.subject : undefined
  const subject = applySubject ? (availableSubject ?? '') : ''
  const fields = selected ? templateFields(subject, selected.body) : []

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" disabled={locked || !editor}>
          Templates
        </Button>
      </DialogTrigger>
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[85dvh] overflow-y-auto"
        onCloseAutoFocus={(event) => {
          if (inserted.current && editor && !editor.isDestroyed) {
            event.preventDefault()
            editor.view.focus()
          }
        }}
      >
        <DialogTitle>Email templates</DialogTitle>
        {editing ? (
          <TemplateForm
            editing={editing}
            onSave={persist}
            onDelete={() => persist(editing, true)}
            onCancel={() => {
              setEditing(null)
              setError('')
            }}
            onError={setError}
          />
        ) : (
          <div className="grid gap-3">
            {selected ? (
              <>
                <label className="grid gap-1 text-sm">
                  Template
                  <select
                    className="h-9 rounded-md border border-input bg-background px-2 focus-visible:outline-ring"
                    value={selected.id}
                    onChange={(event) => {
                      setSelectedId(event.target.value)
                      setApplySubject(false)
                    }}
                  >
                    {templates.map(({ id, name }) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-sm text-muted-foreground">
                  {selected.body}
                </p>
                <form
                  key={selected.id}
                  className="grid gap-3"
                  onSubmit={(event) => {
                    event.preventDefault()
                    if (locked || !editor || editor.isDestroyed) return
                    const values = new FormData(event.currentTarget)
                    if (fields.some((field) => !String(values.get(field) ?? '').trim())) {
                      setError('Fill in each template field.')
                      return
                    }
                    const body = fillTemplate(selected.body, values)
                      .split(/\r?\n/)
                      .map((line) => ({
                        type: 'paragraph',
                        content: line ? [{ type: 'text', text: line }] : [],
                      }))
                    if (!editor.commands.insertContentAt(editor.state.selection.to, body)) return
                    if (subject && !session.fields.subject.trim()) {
                      session.updateField('subject', fillTemplate(subject, values))
                    }
                    inserted.current = true
                    setOpen(false)
                  }}
                >
                  {availableSubject && (
                    <label className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={applySubject}
                        onChange={(event) => setApplySubject(event.target.checked)}
                      />
                      <span>Use subject: {availableSubject}</span>
                    </label>
                  )}
                  {fields.map((field, index) => (
                    <label
                      key={field}
                      htmlFor={`${id}-field-${index}`}
                      className="grid gap-1 text-sm"
                    >
                      {field}
                      <Input id={`${id}-field-${index}`} name={field} required />
                    </label>
                  ))}
                  <div className="flex gap-2">
                    <Button type="submit" size="sm" disabled={locked}>
                      Insert template
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setEditing(selected)
                        setError('')
                      }}
                    >
                      Edit
                    </Button>
                  </div>
                </form>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">No templates yet.</p>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="justify-self-start"
              onClick={() => {
                setEditing({ id: '', name: '', subject: '', body: '' })
                setError('')
              }}
            >
              New template
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
})
