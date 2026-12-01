export type EmailTemplate = {
  id: string
  name: string
  subject: string
  body: string
}

const storageKey = 'amc.email-templates.v1'
const placeholderPattern = /\{\{\s*([^{}\n]+?)\s*\}\}/g

export function readTemplates(): EmailTemplate[] {
  const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
  if (!Array.isArray(saved)) throw new Error('Invalid email templates')
  return saved.filter(
    (value): value is EmailTemplate =>
      value !== null &&
      typeof value === 'object' &&
      typeof value.id === 'string' &&
      typeof value.name === 'string' &&
      typeof value.subject === 'string' &&
      typeof value.body === 'string',
  )
}

export function saveTemplates(templates: EmailTemplate[]) {
  localStorage.setItem(storageKey, JSON.stringify(templates))
}

export function templateFields(...parts: string[]) {
  return [
    ...new Set(
      parts.flatMap((part) =>
        Array.from(part.matchAll(placeholderPattern), ([, label]) => label.trim()).filter(Boolean),
      ),
    ),
  ]
}

export function fillTemplate(text: string, fields: FormData) {
  return text.replace(placeholderPattern, (match, label: string) => {
    const value = fields.get(label.trim())
    return typeof value === 'string' ? value.trim() : match
  })
}
