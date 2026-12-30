import assert from 'node:assert/strict'

export async function checkDeleteAdvance(win, { origin, run, waitFor }) {
  await win.loadURL(new URL('?fixture=renderer-navigation', origin).href)
  await waitFor(() => run(() => !!document.querySelector('h1')), 'initial plain text message')
  await run(async () => {
    const api = (await import('/src/lib/amc.ts')).getAmc()
    const read = api.thread
    api.thread = async (id) => {
      const detail = await read(id)
      if (id === 'thread-2' || id === 'thread-7') {
        detail.messages[0].hasHtml = true
        detail.messages[0].bodyText = '<table>raw fallback</table>'
      }
      return detail
    }
    api.cachedMessageHtml = async (id) => {
      if (id === 'thread-2:latest') window.lookedAhead = true
      return null
    }
    api.messageHtml = () =>
      new Promise((resolve) => {
        window.finishHtml = () =>
          resolve('<div id="formatted" style="height:360px">Formatted mail</div>')
      })
    await api.organise({ kind: 'star', threadId: 'thread-1', value: false })
  })
  await waitFor(() => run(() => window.lookedAhead), 'successor HTML cache miss')
  await run(() => {
    document.querySelector('[role="listbox"]').focus()
    window.advanceSamples = []
    const sample = () => {
      const heading = [...document.querySelectorAll('h1')].find((node) =>
        node.checkVisibility({ opacityProperty: true }),
      )
      const frame = document.querySelector('iframe[data-reader-html-ready]')
      const ready =
        frame && !frame.closest('[inert]') && frame.contentDocument.getElementById('formatted')
      window.advanceSamples.push({
        waiting: !!window.finishHtml,
        raw: document.body.innerText.includes('<table>raw fallback</table>'),
        heading: heading?.textContent,
        height: ready ? frame.offsetHeight : 0,
      })
      if (!ready || !window.advanceSamples.at(-3)?.height) requestAnimationFrame(sample)
      else window.advanceDone = true
    }
    requestAnimationFrame(sample)
  })
  async function press(key, code, windowsVirtualKeyCode) {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key,
        code,
        windowsVirtualKeyCode,
      })
    }
  }
  await press('Backspace', 'Backspace', 8)
  await waitFor(
    () => run(() => window.advanceSamples.filter((sample) => sample.waiting).length >= 4),
    'delayed HTML',
  )
  assert.equal(
    await run(() => document.querySelector('[aria-selected=true]')?.dataset.threadId),
    'thread-2',
  )
  await run(() => {
    window.finishHtml()
    delete window.finishHtml
  })
  await waitFor(() => run(() => window.advanceDone), 'visible formatted successor')
  const samples = await run(() => window.advanceSamples)
  const final = samples.at(-1)
  console.log('Delete advance frames', [
    ...new Set(samples.map((sample) => JSON.stringify(sample))),
  ])
  assert.equal(final.heading, 'Sunday at the studio')
  assert.ok(final.height >= 360)
  assert.ok(
    samples.every(({ raw }) => !raw),
    'no raw HTML in the reader',
  )
  assert.ok(
    samples.every(
      ({ heading, height }) =>
        heading === 'Field Notes · print proof' ||
        (heading === final.heading && height === final.height),
    ),
    'successor appears at final height',
  )
  assert.equal(await run(() => document.activeElement.getAttribute('role')), 'listbox')

  // Keep the next body stalled while a second Archive targets the highlighted row.
  await run(async () => {
    const api = (await import('/src/lib/amc.ts')).getAmc()
    const write = api.organise
    window.archived = []
    api.organise = (action) => {
      if (action.kind === 'archive') window.archived.push(action.threadId)
      return write(action)
    }
  })
  await press('e', 'KeyE', 69)
  await waitFor(() => run(() => !!window.finishHtml), 'next HTML read')
  assert.equal(
    await run(() => document.querySelector('[aria-selected=true]')?.dataset.threadId),
    'thread-7',
  )
  await press('e', 'KeyE', 69)
  assert.deepEqual(await run(() => window.archived), ['thread-2', 'thread-7'])
  await run(() => window.finishHtml())
  await waitFor(
    () => run(() => document.querySelector('h1')?.textContent === 'Samples from the paper mill'),
    'successor after two Archives',
  )
}
