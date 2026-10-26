const listEl = document.getElementById('list')
const emptyEl = document.getElementById('empty')
const searchEl = document.getElementById('search')
const sortEl = document.getElementById('sort')
const countEl = document.getElementById('count')
const groupEl = document.getElementById('group')
const newGroupButton = document.getElementById('newGroup')
const renameGroupButton = document.getElementById('renameGroup')
const deleteGroupButton = document.getElementById('deleteGroup')
const bulkEl = document.getElementById('bulk')
const selCountEl = document.getElementById('selCount')
const bulkPickersEl = document.getElementById('bulkPickers')

const bookmarks = new Map() // videoId -> bookmark
const cards = new Map() // videoId -> card elements, see buildCard
const selected = new Set() // videoIds ticked for bulk group changes
const headings = new Map() // group name (null: ungrouped) -> heading element, used when sorting by group

// Groups: groupNames is the registry in creation order; a bookmark's memberships are its `groups`
// array, which is absent on bookmarks that were never put in a group.
let groupNames = []
let groupFilter = 'all' // 'all' | 'none' (ungrouped) | 'g:<group name>'
const groupsOf = (b) => b.groups ?? []
// A bookmark in several groups is listed under the first of them in registry order.
const primaryGroup = (b) => groupNames.find((name) => groupsOf(b).includes(name)) ?? null
const groupRank = (b) => {
  const name = primaryGroup(b)
  return name === null ? groupNames.length : groupNames.indexOf(name)
}
function inGroupFilter(b) {
  if (groupFilter === 'all') return true
  if (groupFilter === 'none') return groupsOf(b).length === 0
  return groupsOf(b).includes(groupFilter.slice(2))
}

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
  group: (a, b) => groupRank(a) - groupRank(b) || b.bookmarkedAt - a.bookmarkedAt,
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

// Sends a request to the background worker; failures are shown to the user and rethrown.
async function request(message) {
  const response = await chrome.runtime.sendMessage(message)
  if (!response.ok) {
    alert(response.error)
    throw new Error(response.error)
  }
  return response.result
}

function setGroupFilter(value) {
  groupFilter = value
  render()
}

// Asks for a group name and creates it. Returns the name, or null when the prompt was cancelled.
async function createGroup() {
  const input = prompt('New group name')
  if (input === null) return null
  const name = input.trim()
  const { groups } = await request({ type: 'createGroup', name })
  groupNames = groups
  render()
  return name
}

const updateGroups = (videoIds, add, remove) => request({ type: 'updateGroups', videoIds, add, remove })

// A <select> that acts like a menu: picking an entry calls onPick(name) and snaps back to the placeholder.
function groupPicker(className, placeholder, names, onPick, allowCreate) {
  const select = el('select', className)
  select.append(new Option(placeholder, ''))
  for (const name of names) select.append(new Option(name, name))
  if (allowCreate) {
    const create = new Option('New group...', '')
    create.dataset.create = 'true'
    select.append(create)
  }
  select.addEventListener('change', async () => {
    const option = select.options[select.selectedIndex]
    const value = select.value
    select.selectedIndex = 0
    if (option.dataset.create) {
      const name = await createGroup()
      if (name !== null) await onPick(name)
    } else if (value !== '') {
      await onPick(value)
    }
  })
  return select
}

function buildGroupsRow(card, b) {
  const memberships = groupsOf(b)
  const nodes = memberships.map((name) => {
    const chip = el('span', 'chip')
    const label = el('button', 'name', name)
    label.title = `Show only "${name}"`
    label.addEventListener('click', () => setGroupFilter('g:' + name))
    const remove = el('button', 'x', '×')
    remove.title = `Remove from "${name}"`
    remove.addEventListener('click', () => updateGroups([b.videoId], [], [name]))
    chip.append(label, remove)
    return chip
  })
  const available = groupNames.filter((name) => !memberships.includes(name))
  nodes.push(groupPicker('addgroup', '+ group', available, (name) => updateGroups([b.videoId], [name], []), true))
  card.groupsRow.replaceChildren(...nodes)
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
  const groupsRow = el('div', 'groups')
  const pick = el('input', 'pick')
  pick.type = 'checkbox'
  pick.title = 'Select'
  pick.addEventListener('change', () => {
    if (pick.checked) selected.add(b.videoId)
    else selected.delete(b.videoId)
    renderBulk()
  })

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
    groupsRow,
    row('Creator', link(channelUrl(b.channelId), b.author)),
    row('Creator ID', el('code', '', b.channelId)),
    row('Video', link(watchUrl(b.videoId), watchUrl(b.videoId))),
    row('Channel', link(channelUrl(b.channelId), channelUrl(b.channelId))),
    row('Progress', progress),
    remove
  )
  root.append(pick, thumb, meta)
  return { root, img, thumb, title, altRow, altLabel, altValue, groupsRow, pick, groupsKey: null, len, fill, progress, objectUrl: null }
}

// Progress is the only thing that changes after a bookmark is created.
function updateCard(card, b) {
  card.pick.checked = selected.has(b.videoId)
  // rebuilt only when memberships or the group list change, so an open menu isn't disturbed by progress ticks
  const groupsKey = JSON.stringify([groupsOf(b), groupNames])
  if (groupsKey !== card.groupsKey) {
    card.groupsKey = groupsKey
    buildGroupsRow(card, b)
  }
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
  return [b.title, b.dearrowTitle, b.author, b.channelId, b.videoId, ...groupsOf(b)].some((s) => s?.toLowerCase().includes(query))
}

let groupFilterKey = null
function renderGroupFilter() {
  if (groupFilter.startsWith('g:') && !groupNames.includes(groupFilter.slice(2))) groupFilter = 'all' // that group was deleted
  const all = [...bookmarks.values()]
  const counts = groupNames.map((name) => all.filter((b) => groupsOf(b).includes(name)).length)
  const ungrouped = all.filter((b) => groupsOf(b).length === 0).length
  const key = JSON.stringify([groupNames, counts, ungrouped, all.length, groupFilter])
  if (key === groupFilterKey) return
  groupFilterKey = key
  groupEl.replaceChildren(
    new Option(`All groups (${all.length})`, 'all'),
    new Option(`Ungrouped (${ungrouped})`, 'none'),
    ...groupNames.map((name, i) => new Option(`${name} (${counts[i]})`, 'g:' + name))
  )
  groupEl.value = groupFilter
  const isGroup = groupFilter.startsWith('g:')
  renameGroupButton.disabled = !isGroup
  deleteGroupButton.disabled = !isGroup
}

let bulkKey = null
function renderBulk() {
  bulkEl.hidden = selected.size === 0
  selCountEl.textContent = `${selected.size} selected`
  const key = JSON.stringify(groupNames)
  if (key === bulkKey) return
  bulkKey = key
  const apply = async (add, remove) => {
    await updateGroups([...selected], add, remove)
    selected.clear()
    render()
  }
  bulkPickersEl.replaceChildren(
    groupPicker('', 'Add selected to...', groupNames, (name) => apply([name], []), true),
    groupPicker('', 'Remove selected from...', groupNames, (name) => apply([], [name]), false)
  )
}

function sectionHeading(section) {
  if (!headings.has(section)) headings.set(section, el('h2', 'group-heading'))
  return headings.get(section)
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
  for (const videoId of selected) {
    if (!bookmarks.has(videoId)) selected.delete(videoId)
  }
  renderGroupFilter()

  const sections = sortEl.value === 'group'
  const sorted = [...bookmarks.values()].sort(SORTS[sortEl.value])
  const desired = []
  const sectionOrder = []
  const sectionShown = new Map()
  let lastSection
  let shown = 0
  for (const b of sorted) {
    if (!cards.has(b.videoId)) {
      const created = buildCard(b)
      cards.set(b.videoId, created)
      showThumbnail(b, created)
    }
    const card = cards.get(b.videoId)
    updateCard(card, b)
    card.root.hidden = !(inGroupFilter(b) && matches(b, query))

    const section = primaryGroup(b)
    if (sections && section !== lastSection) {
      desired.push(sectionHeading(section))
      sectionOrder.push(section)
    }
    lastSection = section
    if (!card.root.hidden) {
      shown++
      sectionShown.set(section, (sectionShown.get(section) ?? 0) + 1)
    }
    desired.push(card.root)
  }

  for (const [section, node] of headings) {
    if (!sectionOrder.includes(section)) {
      headings.delete(section)
      continue
    }
    const count = sectionShown.get(section) ?? 0
    node.textContent = `${section ?? 'Ungrouped'} (${count})`
    node.hidden = count === 0
  }

  // Only touch the DOM when the order actually changed, so hover/selection survive progress ticks.
  const current = listEl.children
  if (current.length !== desired.length || desired.some((node, i) => current[i] !== node)) {
    listEl.replaceChildren(...desired)
  }

  renderBulk()
  emptyEl.hidden = bookmarks.size > 0
  countEl.textContent = `${shown} / ${bookmarks.size}`
}

const EXPORT_FORMAT = 'yt-bookmarks'

document.getElementById('export').addEventListener('click', () => {
  const data = {
    format: EXPORT_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    groups: groupNames,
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
    const response = await chrome.runtime.sendMessage({ type: 'import', bookmarks: data.bookmarks, groups: data.groups })
    if (!response.ok) throw new Error(response.error)
    const { added, updated, kept, groupsAdded } = response.result
    const groupNote = groupsAdded > 0 ? ` ${groupsAdded} new group(s).` : ''
    alert(`Imported ${added} new, updated ${updated}, kept ${kept} existing.${groupNote}`)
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
groupEl.addEventListener('change', () => setGroupFilter(groupEl.value))

newGroupButton.addEventListener('click', createGroup)
renameGroupButton.addEventListener('click', async () => {
  const from = groupFilter.slice(2)
  const input = prompt(`Rename group "${from}" to`, from)
  if (input === null) return
  const to = input.trim()
  if (to === from) return
  const { groups } = await request({ type: 'renameGroup', from, to })
  groupNames = groups
  groupFilter = 'g:' + to
  render()
})
deleteGroupButton.addEventListener('click', async () => {
  const name = groupFilter.slice(2)
  if (!confirm(`Delete the group "${name}"? Its bookmarks are kept; they just leave the group.`)) return
  const { groups } = await request({ type: 'deleteGroup', name })
  groupNames = groups
  groupFilter = 'all'
  render()
})
document.getElementById('selectShown').addEventListener('click', () => {
  for (const [videoId, card] of cards) {
    if (!card.root.hidden) selected.add(videoId)
  }
  render()
})
document.getElementById('clearSel').addEventListener('click', () => {
  selected.clear()
  render()
})

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (key === GROUPS_KEY) {
      groupNames = newValue ?? [] // cleared storage leaves no registry
      continue
    }
    if (!key.startsWith(BM_PREFIX)) continue
    const videoId = key.slice(BM_PREFIX.length)
    if (newValue) bookmarks.set(videoId, newValue)
    else bookmarks.delete(videoId)
  }
  render()
})

async function init() {
  const all = await chrome.storage.local.get(null)
  groupNames = all[GROUPS_KEY] ?? [] // absent until the first group is created
  for (const [key, bookmark] of Object.entries(all)) {
    if (key.startsWith(BM_PREFIX)) bookmarks.set(bookmark.videoId, bookmark)
  }
  render()
}

init()
