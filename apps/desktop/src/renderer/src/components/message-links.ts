export const messageUrlPattern = /(https?:\/\/[^\s<>"')\]]+)/gi

export function messageDestination(href: string | null) {
  if (!href) return null
  const url = URL.parse(href)
  return url && ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url : null
}

export function linkDestination(link: Element) {
  return messageDestination(link.getAttribute('href') ?? link.getAttribute('xlink:href'))
}

export function bindLinkPreview(root: Document | HTMLElement, owner: HTMLElement) {
  const document = owner.ownerDocument
  const preview = document.createElement('div')
  preview.className =
    'pointer-events-none fixed inset-x-2 bottom-2 z-[100] w-fit max-w-[calc(100%-1rem)] max-h-[40vh] overflow-hidden rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md wrap-anywhere'
  preview.dataset.messageLinkPreview = ''
  preview.setAttribute('role', 'tooltip')
  preview.dir = 'ltr'
  const domain = document.createElement('strong')
  domain.className = 'block'
  const address = document.createElement('bdi')
  preview.append(domain, address)
  let hovered: Element | null = null
  let focused: Element | null = null

  const findLink = (target: EventTarget | null) => {
    const link = (target as Element | null)?.closest?.('a, area')
    return link && root.contains(link) ? link : null
  }
  const update = () => {
    const link = hovered ?? focused
    const url = link && linkDestination(link)
    if (!url || owner.closest('[inert], [aria-hidden="true"]')) {
      preview.remove()
      return
    }
    domain.textContent = url.host
    address.textContent = url.href
    if (!preview.isConnected) document.body.append(preview)
  }
  const clear = () => {
    hovered = null
    focused = null
    preview.remove()
  }
  const listeners = {
    pointerover: (event: Event) => {
      hovered = findLink(event.target)
      update()
    },
    pointerout: (event: Event) => {
      hovered = findLink((event as PointerEvent).relatedTarget)
      update()
    },
    focusin: (event: Event) => {
      focused = findLink(event.target)
      update()
    },
    focusout: (event: Event) => {
      focused = findLink((event as FocusEvent).relatedTarget)
      update()
    },
    keydown: (event: Event) => {
      if ((event as KeyboardEvent).key === 'Escape') clear()
    },
  }

  const controller = new AbortController()
  const { signal } = controller
  for (const [type, listener] of Object.entries(listeners)) {
    root.addEventListener(type, listener, { signal })
  }
  document.defaultView?.addEventListener('blur', clear, { signal })
  return () => {
    controller.abort()
    clear()
  }
}
