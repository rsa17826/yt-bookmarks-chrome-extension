const statusEl = document.getElementById('status')

function show(text, isError) {
  statusEl.textContent = text
  statusEl.className = isError ? 'error' : 'ok'
}

async function call(type) {
  const win = await chrome.windows.getCurrent()
  const response = await chrome.runtime.sendMessage({ type, windowId: win.id })
  if (!response.ok) throw new Error(response.error)
  return response.result
}

// Runs the action with a spinner and all buttons disabled, then shows the returned text or the
// thrown error (which is also rethrown so it reaches the console).
function onClick(id, label, action) {
  document.getElementById(id).addEventListener('click', async () => {
    const buttons = document.querySelectorAll('button')
    buttons.forEach((button) => (button.disabled = true))
    statusEl.className = 'busy'
    const stop = startSpinner((frame) => (statusEl.textContent = `${frame} ${label}`))
    let result
    let failure
    try {
      result = await action()
    } catch (error) {
      failure = error
    } finally {
      stop()
      buttons.forEach((button) => (button.disabled = false))
    }
    if (failure) {
      show(failure.message, true)
      throw failure
    }
    show(result, false)
  })
}

onClick('bookmark', 'Bookmarking...', async () => {
  const { title, isNew } = await call('bookmarkActive')
  return isNew ? `Bookmarked: ${title}` : `Already bookmarked: ${title}`
})

onClick('closeAll', 'Bookmarking and closing tabs...', async () => {
  const { added, closed, failures } = await call('bookmarkAndCloseAll')
  const summary = `Closed ${closed} tab(s), ${added} new bookmark(s)`
  if (failures.length > 0) {
    const details = failures.map((f) => `${f.url}\n  ${f.error}`).join('\n')
    throw new Error(`${summary}\n${failures.length} tab(s) left open:\n${details}`)
  }
  return summary
})

onClick('open', 'Opening...', async () => {
  const url = chrome.runtime.getURL('bookmarks.html')
  const [existing] = await chrome.tabs.query({ url })
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true })
    await chrome.windows.update(existing.windowId, { focused: true })
  } else {
    await chrome.tabs.create({ url })
  }
  window.close()
  return ''
})
