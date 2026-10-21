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

// Shows the returned text, or the thrown error (which is also rethrown so it reaches the console).
function onClick(id, action) {
  document.getElementById(id).addEventListener('click', async () => {
    try {
      show(await action(), false)
    } catch (error) {
      show(error.message, true)
      throw error
    }
  })
}

onClick('bookmark', async () => {
  const { title, isNew } = await call('bookmarkActive')
  return isNew ? `Bookmarked: ${title}` : `Already bookmarked: ${title}`
})

onClick('closeAll', async () => {
  const { added, closed, failures } = await call('bookmarkAndCloseAll')
  const summary = `Closed ${closed} tab(s), ${added} new bookmark(s)`
  if (failures.length > 0) {
    const details = failures.map((f) => `${f.url}\n  ${f.error}`).join('\n')
    throw new Error(`${summary}\n${failures.length} tab(s) left open:\n${details}`)
  }
  return summary
})

onClick('open', async () => {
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
