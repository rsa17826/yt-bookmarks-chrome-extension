const listEl = document.getElementById('list')
const emptyEl = document.getElementById('empty')
const searchEl = document.getElementById('search')
const sortEl = document.getElementById('sort')
const countEl = document.getElementById('count')

const bookmarks = new Map() // videoId -> bookmark
const cards = new Map() // videoId -> { root, thumb, title, len, fill, progress }

function fraction(b) {
  return b.duration > 0 ? b.currentTime / b.duration : 0
}

// b.title is YouTube's original title; b.dearrowTitle is DeArrow's (null: it has none, undefined: not looked up yet).
const dearrowEl = document.getElementById('dearrow')
const useDeArrow = () => dearrowEl.checked
const displayTitle = (b) => (useDeArrow() && b.dearrowTitle ? b.dearrowTitle : b.title)

const SORTS = {
  recent: (a, b) => b.bookmarkedAt - a.bookmarkedAt,
  watched: (a, b) => b.progressUpdatedAt - a.progressUpdatedAt,
  title: (a, b) => displayTitle(a).localeCompare(displayTitle(b)),
  creator: (a, b) => a.author.localeCompare(b.author) || displayTitle(a).localeCompare(displayTitle(b)),
  progress: (a, b) => fraction(b) - fraction(a),
}

// All text goes in via textContent: titles and names come from the web.
function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function link(href, text, className) {
  const a = el('a', className, text)
  a.href = href
  a.target = '_blank'
  a.rel = 'noopener'
  return a
}

function row(label, valueNode) {
  const r = el('div', 'row')
  const v = el('span', 'v')
  v.append(valueNode)
  r.append(el('span', 'k', label), v)
  return r
}

function buildCard(b) {
  const root = el('article', 'card')

  const thumb = link('', '', 'thumb')
  const img = el('img')
  img.alt = ''
  const len = el('span', 'len')
  const bar = el('div', 'bar')
  const fill = el('i')
  bar.append(fill)
  thumb.append(img, len, bar)

  const meta = el('div', 'meta')
  const title = link('', '', 'title')
  const progress = el('span')
  const altRow = el('div', 'row')
  const altLabel = el('span', 'k')
  const altValue = el('span', 'v')
  altRow.append(altLabel, altValue)

  const remove = el('button', 'remove', 'Remove')
  remove.addEventListener('click', async () => {
    if (!confirm(`Remove "${b.title}"?`)) return
    const response = await chrome.runtime.sendMessage({ type: 'remove', videoId: b.videoId })
    if (!response.ok) {
      alert(response.error)
      throw new Error(response.error)
    }
  })

  meta.append(
    title,
    altRow,
    row('Creator', link(channelUrl(b.channelId), b.author)),
    row('Creator ID', el('code', '', b.channelId)),
    row('Video', link(watchUrl(b.videoId), watchUrl(b.videoId))),
    row('Channel', link(channelUrl(b.channelId), channelUrl(b.channelId))),
    row('Progress', progress),
    remove
  )
  root.append(thumb, meta)
  return { root, img, thumb, title, altRow, altLabel, altValue, len, fill, progress, objectUrl: null }
}

// Progress is the only thing that changes after a bookmark is created.
function updateCard(card, b) {
  const shown = displayTitle(b)
  card.title.textContent = shown
  card.title.title = shown
  // the other title, when there is one and it differs
  const other = shown === b.title ? b.dearrowTitle : b.title
  card.altRow.hidden = !other || other === shown
  card.altLabel.textContent = shown === b.title ? 'DeArrow' : 'Original'
  card.altValue.textContent = other
  card.altValue.title = other
  const resume = b.currentTime >= 5 ? `${watchUrl(b.videoId)}&t=${Math.floor(b.currentTime)}s` : watchUrl(b.videoId)
  card.thumb.href = resume
  card.title.href = resume
  card.len.textContent = formatTime(b.duration)
  if (b.duration > 0) {
    const pct = Math.min(100, (b.currentTime / b.duration) * 100)
    card.fill.style.width = `${pct}%`
    card.progress.textContent = `${formatTime(b.currentTime)} / ${formatTime(b.duration)} (${Math.round(pct)}%)`
  } else {
    card.fill.style.width = '0%'
    card.progress.textContent = formatTime(b.currentTime)
  }
}

// Thumbnails come from the local store. A missing one, or a bookmark DeArrow hasn't been checked for
// yet (older bookmark), asks the background worker once; it stores DeArrow's thumbnail and title.
async function showThumbnail(b, card) {
  let blob = await getThumb(b.videoId)
  let failure
  if (!blob || b.dearrowTitle === undefined) {
    const response = await chrome.runtime.sendMessage({ type: 'ensureBranding', videoId: b.videoId })
    if (!response.ok) failure = response.error
    blob = await getThumb(b.videoId)
  }
  if (cards.get(b.videoId) !== card) return // removed while loading
  if (blob) {
    card.objectUrl = URL.createObjectURL(blob)
    card.img.src = card.objectUrl
  } else {
    card.img.alt = `Thumbnail unavailable: ${failure}`
  }
  if (failure) throw new Error(failure)
}

function matches(b, query) {
  return [b.title, b.dearrowTitle, b.author, b.channelId, b.videoId].some((s) => s?.toLowerCase().includes(query))
}

function render() {
  const query = searchEl.value.trim().toLowerCase()

  for (const [videoId, card] of cards) {
    if (!bookmarks.has(videoId)) {
      card.root.remove()
      URL.revokeObjectURL(card.objectUrl)
      cards.delete(videoId)
    }
  }

  const sorted = [...bookmarks.values()].sort(SORTS[sortEl.value])
  let shown = 0
  for (const b of sorted) {
    if (!cards.has(b.videoId)) {
      const created = buildCard(b)
      cards.set(b.videoId, created)
      showThumbnail(b, created)
    }
    const card = cards.get(b.videoId)
    updateCard(card, b)
    card.root.hidden = !matches(b, query)
    if (!card.root.hidden) shown++
  }

  // Only touch the DOM order when it actually changed, so hover/selection survive progress ticks.
  const desired = sorted.map((b) => cards.get(b.videoId).root)
  if (desired.some((node, i) => listEl.children[i] !== node)) {
    for (const node of desired) listEl.appendChild(node)
  }

  emptyEl.hidden = bookmarks.size > 0
  countEl.textContent = `${shown} / ${bookmarks.size}`
}

const EXPORT_FORMAT = 'yt-bookmarks'

document.getElementById('export').addEventListener('click', () => {
  const data = {
    format: EXPORT_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    bookmarks: [...bookmarks.values()].sort(SORTS.recent),
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  const a = el('a')
  a.href = url
  a.download = `youtube-bookmarks-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
})

const fileEl = document.getElementById('file')
const importButton = document.getElementById('import')
importButton.addEventListener('click', () => fileEl.click())
fileEl.addEventListener('change', async () => {
  const [file] = fileEl.files
  fileEl.value = '' // lets the same file be chosen again
  importButton.disabled = true
  const stop = startSpinner((frame) => (importButton.textContent = `Importing ${frame}`))
  try {
    const data = JSON.parse(await file.text())
    if (data.format !== EXPORT_FORMAT) throw new Error(`${file.name} is not a YouTube Bookmarks export`)
    const response = await chrome.runtime.sendMessage({ type: 'import', bookmarks: data.bookmarks })
    if (!response.ok) throw new Error(response.error)
    const { added, updated, kept } = response.result
    alert(`Imported ${added} new, updated ${updated}, kept ${kept} existing.`)
  } catch (error) {
    alert(`Import failed, nothing was changed:\n${error.message}`)
    throw error
  } finally {
    stop()
    importButton.textContent = 'Import'
    importButton.disabled = false
  }
})

localStorage.dearrow ??= 'true'
dearrowEl.checked = localStorage.dearrow === 'true'
dearrowEl.addEventListener('change', () => {
  localStorage.dearrow = dearrowEl.checked
  render()
})

localStorage.sort ??= 'recent'
sortEl.value = localStorage.sort
sortEl.addEventListener('change', () => {
  localStorage.sort = sortEl.value
  render()
})
searchEl.addEventListener('input', render)

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (!key.startsWith(BM_PREFIX)) continue
    const videoId = key.slice(BM_PREFIX.length)
    if (newValue) bookmarks.set(videoId, newValue)
    else bookmarks.delete(videoId)
  }
  render()
})

async function init() {
  const all = await chrome.storage.local.get(null)
  for (const [key, bookmark] of Object.entries(all)) {
    if (key.startsWith(BM_PREFIX)) bookmarks.set(bookmark.videoId, bookmark)
  }
  render()
}

init()
