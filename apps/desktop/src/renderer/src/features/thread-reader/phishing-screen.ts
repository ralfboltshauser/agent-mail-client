import { sanitizeMessageHtml } from '@/components/html-message-document'
import { linkDestination, messageDestination, messageUrlPattern } from '@/components/message-links'

const accountAction =
  /\b(?:sign[ -]?in|log[ -]?in|(?:verify|confirm|restore|unlock|update|secure)\b.{0,35}\b(?:account|identity|credentials|password)|(?:enter|reset)\b.{0,25}\bpassword)\b/i
const pressure =
  /\b(?:susp(?:end(?:ed|ing)?|ension)|terminat\w*|urgently|immediately|within \d+ hours?|expire[sd]?|locked)\b/i

function relatedHosts(a: string, b: string) {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)
}

/** Local, advisory checks over the contents of one incoming message. */
export function phishingSignals(
  subject: string,
  sender: string | undefined,
  html: string | null,
  text: string | null,
) {
  const reasons: string[] = []
  const clean = html ? sanitizeMessageHtml(html).clean : null
  const links = clean ? [...clean.querySelectorAll('a, area')] : []
  const body = [subject, clean?.querySelector('body')?.textContent, text]
    .join(' ')
    .replace(/\s+/g, ' ')
  const destinations = links.map(linkDestination)
  if (!clean) {
    for (const [href] of (text ?? '').matchAll(messageUrlPattern)) {
      destinations.push(messageDestination(href))
    }
  }
  const senderHost = sender
    ? messageDestination(`https://${sender.slice(sender.lastIndexOf('@') + 1)}`)?.hostname
    : undefined
  if (
    links.some((link, index) => {
      const label = link.textContent?.trim() || link.getAttribute('alt')
      const shown = label && /^https?:\/\/\S+$/i.test(label) ? messageDestination(label) : null
      const target = destinations[index]
      return shown?.hostname && target?.hostname && shown.hostname !== target.hostname
    })
  ) {
    reasons.push('A link shows a different domain from its destination.')
  }
  if (
    accountAction.test(body) &&
    pressure.test(body) &&
    destinations.some(
      (url) =>
        url?.hostname &&
        (url.username || url.password || (senderHost && !relatedHosts(url.hostname, senderHost))),
    )
  ) {
    reasons.push(
      'The message pressures you to act on an account and links to an unexpected domain.',
    )
  }
  return reasons
}
