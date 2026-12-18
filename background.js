importScripts('shared.js')

const WATCH_PATTERN = 'https://www.youtube.com/watch*'
const BOOKMARKS_PAGE = chrome.runtime.getURL('bookmarks.html')

// Every storage write goes through one queue, so a progress update can never
// resurrect a bookmark that was just removed (read-modify-write race).
let queue = Promise.resolve()
function enqueue(task) {
  const run = queue.then(task)
  queue = run.catch(() => {}) // keep the queue moving; `run` still rejects for the caller
  return run
}

function videoIdOf(tab) {
  const id = new URL(tab.url).searchParams.get('v')
  if (!id) throw new Error(`No video id in ${tab.url}`)
  return id
}

// Resolves once a (discarded) tab has been reloaded and finished loading.
function reloadAndWait(tabId) {
  return new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      fn(value)
    }
    const onUpdated = (id, change) => {
      if (id === tabId && change.status === 'complete') finish(resolve)
    }
    const timer = setTimeout(
      () => finish(reject, new Error(`Timed out reloading tab ${tabId}`)),
      30000
    )
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.reload(tabId).catch((error) => finish(reject, error))
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const INFO_FIELDS = ['videoId', 'title', 'author', 'channelId', 'currentTime', 'duration']
const PAGE_WAIT_MS = 4000

function checkInfo(info, source) {
  const missing = INFO_FIELDS.filter((field) => info[field] == null || Number.isNaN(info[field]))
  if (missing.length > 0) {
    throw new Error(`Video data from ${source} is missing ${missing.join(', ')}: ${JSON.stringify(info)}`)
  }
  return info
}

// Reads the video's details inside the page (world MAIN). The page function is synchronous
// and returns a JSON string, or null while no matching data exists yet; this side does the waiting.
async function readFromPage(tabId, videoId) {
  const deadline = Date.now() + PAGE_WAIT_MS
  for (;;) {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [videoId],
      func: (expectedId) => {
        // The live player object is current after in-page navigation; ytInitialPlayerResponse
        // covers a player that hasn't started yet (only trusted when it is for this video).
        const player = document.getElementById('movie_player')
        const details = [player?.getPlayerResponse?.(), window.ytInitialPlayerResponse]
          .map((response) => response?.videoDetails)
          .find((d) => d?.videoId === expectedId)
        if (!details) return null
        return JSON.stringify({
          videoId: details.videoId,
          title: details.title,
          author: details.author,
          channelId: details.channelId,
          // a video that hasn't started has no position yet, so it is at 0
          currentTime: player?.getCurrentTime?.() ?? 0,
          duration: Number(details.lengthSeconds),
        })
      },
    })
    if (injection.result !== null) return checkInfo(JSON.parse(injection.result), 'the page')
    if (Date.now() > deadline) return null
    await sleep(250)
  }
}

// Fallback for tabs whose player has no data (e.g. never started): read the same
// videoDetails block out of the watch page HTML.
async function fetchInfo(videoId) {
  const response = await fetch(watchUrl(videoId), { credentials: 'omit' })
  if (!response.ok) throw new Error(`Fetching the watch page for ${videoId} failed: HTTP ${response.status}`)
  const html = await response.text()
  const start = html.indexOf('"videoDetails":{')
  if (start === -1) throw new Error(`No videoDetails in the watch page for ${videoId} (unavailable video or consent page?)`)
  const chunk = html.slice(start, start + 100000)
  const field = (name) => {
    const match = chunk.match(new RegExp(`"${name}":"((?:[^"\\\\]|\\\\.)*)"`))
    if (!match) throw new Error(`Watch page for ${videoId} has no videoDetails.${name}`)
    return JSON.parse(`"${match[1]}"`)
  }
  const info = {
    videoId: field('videoId'),
    title: field('title'),
    author: field('author'),
    channelId: field('channelId'),
    currentTime: 0, // not playing, so no position
    duration: Number(field('lengthSeconds')),
  }
  if (info.videoId !== videoId) throw new Error(`Watch page returned ${info.videoId}, expected ${videoId}`)
  return checkInfo(info, 'the watch page')
}

async function extractInfo(tabId, videoId) {
  return (await readFromPage(tabId, videoId)) ?? (await fetchInfo(videoId))
}

const MAX_CONCURRENT_THUMBNAILS = 10

// Runs at most `max` tasks at once; the rest wait in order.
function createLimiter(max) {
  let active = 0
  const waiting = []
  function next() {
    if (active >= max || waiting.length === 0) return
    active++
    waiting.shift()()
  }
  return (task) =>
    new Promise((resolve, reject) => {
      waiting.push(() => {
        task()
          .then(resolve, reject)
          .finally(() => {
            active--
            next()
          })
      })
      next()
    })
}

const brandingLimit = createLimiter(MAX_CONCURRENT_THUMBNAILS)
const brandingJobs = new Map() // videoId -> in-flight promise, so duplicate requests share one job

const DEARROW_BRANDING_API = 'https://sponsor.ajay.app/api/branding/'
const DEARROW_THUMBNAIL_API = 'https://dearrow-thumb.ajay.app/api/v1/getThumbnail'

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

// DeArrow's rule: the first entry is the best one, and is only used if it is locked or not downvoted.
const trusted = (entry) => entry.locked || entry.votes >= 0

// DeArrow marks words that must not be auto-formatted with a leading ">"; without a formatter it is dropped.
const cleanTitle = (title) => title.replace(/(^|\s)>(?=\S)/g, '$1')

// Returns { title, timestamp }. title is the DeArrow title, or null when there is no usable one
// (the original title is the best). timestamp is the DeArrow thumbnail time, or null when there
// is no custom thumbnail.
async function fetchDeArrow(videoId) {
  // Privacy variant: only the first 4 hex characters of the video id's hash leave the browser.
  const prefix = (await sha256Hex(videoId)).slice(0, 4)
  const response = await fetch(DEARROW_BRANDING_API + prefix)
  if (response.status === 404) return { title: null, timestamp: null }
  if (!response.ok) throw new Error(`DeArrow lookup for ${videoId} failed: HTTP ${response.status}`)
  const entry = (await response.json())[videoId]
  if (!entry) return { title: null, timestamp: null }

  const [topTitle] = entry.titles
  let title = null
  if (topTitle && !topTitle.original && trusted(topTitle)) {
    if (typeof topTitle.title !== 'string') throw new Error(`DeArrow title for ${videoId} is not a string: ${JSON.stringify(topTitle)}`)
    title = cleanTitle(topTitle.title)
  }
  const [topThumbnail] = entry.thumbnails
  let timestamp = null
  if (topThumbnail && !topThumbnail.original && trusted(topThumbnail)) {
    if (typeof topThumbnail.timestamp !== 'number') throw new Error(`DeArrow thumbnail time for ${videoId} is not a number: ${JSON.stringify(topThumbnail)}`)
    timestamp = topThumbnail.timestamp
  }
  return { title, timestamp }
}

// Returns the rendered DeArrow thumbnail, or null when the service could not render one (HTTP 204).
async function fetchDeArrowThumbnail(videoId, timestamp) {
  const response = await fetch(`${DEARROW_THUMBNAIL_API}?videoID=${encodeURIComponent(videoId)}&time=${timestamp}`)
  if (response.status === 204) {
    console.warn(`DeArrow rendered no thumbnail for ${videoId}: ${response.headers.get('X-Failure-Reason')}`)
    return null
  }
  if (!response.ok) throw new Error(`DeArrow thumbnail for ${videoId} failed: HTTP ${response.status}`)
  const blob = await response.blob()
  if (!blob.type.startsWith('image/')) throw new Error(`DeArrow thumbnail for ${videoId} is ${JSON.stringify(blob.type)}, not an image`)
  return blob
}

// Stores the best thumbnail (DeArrow's, else YouTube's) and the DeArrow title. Every step is attempted
// even if an earlier one failed, so one outage doesn't lose the rest; the first error is rethrown at the end.
async function runBranding(videoId) {
  const errors = []
  const attempt = async (task) => {
    try {
      return await task()
    } catch (error) {
      errors.push(error)
      return null
    }
  }

  const deArrow = await attempt(() => fetchDeArrow(videoId))
  const deArrowThumb = deArrow?.timestamp != null ? await attempt(() => fetchDeArrowThumbnail(videoId, deArrow.timestamp)) : null
  if (deArrowThumb) {
    await putThumb(videoId, deArrowThumb)
  } else if (!(await getThumb(videoId))) {
    await attempt(async () => {
      const response = await fetch(thumbUrl(videoId))
      if (!response.ok) throw new Error(`Thumbnail download for ${videoId} failed: HTTP ${response.status}`)
      await putThumb(videoId, await response.blob())
    })
  }

  await enqueue(async () => {
    const key = BM_PREFIX + videoId
    const { [key]: bookmark } = await chrome.storage.local.get(key)
    if (!bookmark) {
      await deleteThumb(videoId) // removed while this job ran
    } else if (deArrow && bookmark.dearrowTitle !== deArrow.title) {
      await chrome.storage.local.set({ [key]: { ...bookmark, dearrowTitle: deArrow.title } })
    }
  })
  if (errors.length > 0) throw errors[0]
}

function ensureBranding(videoId) {
  if (brandingJobs.has(videoId)) return brandingJobs.get(videoId)
  const job = brandingLimit(() => runBranding(videoId)).finally(() => brandingJobs.delete(videoId))
  brandingJobs.set(videoId, job)
  return job
}

async function bookmarkTab(tab) {
  const videoId = videoIdOf(tab)
  const wasDiscarded = tab.discarded || tab.status === 'unloaded'
  if (wasDiscarded) await reloadAndWait(tab.id)
  let info
  try {
    info = await extractInfo(tab.id, videoId)
  } catch (error) {
    const now = await chrome.tabs.get(tab.id)
    throw new Error(`${error.message} [tab ${tab.id}: status=${now.status}, discarded=${now.discarded}, url=${now.url}]`)
  }
  const result = await enqueue(async () => {
    const key = BM_PREFIX + videoId
    const { [key]: existing } = await chrome.storage.local.get(key)
    const now = Date.now()
    if (existing) {
      // A freshly reloaded tab sits at the start, so only live tabs may update progress.
      if (!wasDiscarded) {
        await chrome.storage.local.set({
          [key]: { ...existing, currentTime: info.currentTime, duration: info.duration, progressUpdatedAt: now },
        })
      }
      return { info, isNew: false }
    }
    await chrome.storage.local.set({ [key]: { ...info, bookmarkedAt: now, progressUpdatedAt: now } })
    return { info, isNew: true }
  })
  // The bookmark is already saved; a failed lookup is reported and retried when the page needs it.
  await ensureBranding(videoId).catch((error) => console.error(`DeArrow/thumbnail for ${videoId} incomplete`, error))
  return result
}

async function bookmarkActive(windowId) {
  const [tab] = await chrome.tabs.query({ active: true, windowId, url: WATCH_PATTERN })
  if (!tab) throw new Error('The active tab is not a YouTube video page')
  const { info, isNew } = await bookmarkTab(tab)
  return { title: info.title, isNew }
}

const removeBookmark = (videoId) =>
  enqueue(async () => {
    await chrome.storage.local.remove(BM_PREFIX + videoId)
    await deleteThumb(videoId)
  })

async function unbookmarkActive(windowId) {
  const [tab] = await chrome.tabs.query({ active: true, windowId, url: WATCH_PATTERN })
  if (!tab) throw new Error('The active tab is not a YouTube video page')
  const videoId = videoIdOf(tab)
  const key = BM_PREFIX + videoId
  const { [key]: bookmark } = await chrome.storage.local.get(key)
  if (!bookmark) throw new Error(`${videoId} is not bookmarked`)
  await removeBookmark(videoId)
  return { title: bookmark.title }
}

async function bookmarkAndCloseAll(windowId) {
  const hasAccess = await chrome.permissions.contains({ origins: ['https://www.youtube.com/*'] })
  if (!hasAccess) {
    throw new Error(
      'The extension has no access to www.youtube.com. Open chrome://extensions -> YouTube Bookmarks -> Details -> Site access and choose "On all sites" (or "On specific sites" with youtube.com).'
    )
  }
  const videoTabs = await chrome.tabs.query({ windowId, url: WATCH_PATTERN })
  if (videoTabs.length === 0) throw new Error('There are no YouTube video tabs in this window')

  const results = await Promise.allSettled(videoTabs.map(bookmarkTab))
  const closable = []
  const failures = []
  let added = 0
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      closable.push(videoTabs[i].id)
      if (result.value.isNew) added++
    } else {
      console.error(`Failed to bookmark ${videoTabs[i].url}`, result.reason)
      failures.push({ url: videoTabs[i].url, error: result.reason.message })
    }
  })

  if (closable.length > 0) {
    // Closing every tab would close the window, so leave the bookmarks page behind.
    const windowTabs = await chrome.tabs.query({ windowId })
    if (windowTabs.length === closable.length) {
      await chrome.tabs.create({ windowId, url: BOOKMARKS_PAGE })
    }
    await chrome.tabs.remove(closable)
  }
  return { added, closed: closable.length, failures }
}

// Groups: the registry (an ordered list of names) lives under one storage key; a bookmark's
// memberships are the names in its optional `groups` array (absent on bookmarks that never had one).
const MAX_GROUP_NAME_LENGTH = 40

function validateGroupName(name) {
  if (typeof name !== 'string' || name === '' || name !== name.trim()) {
    throw new Error(`Invalid group name ${JSON.stringify(name)}: it must be non-empty text without leading or trailing spaces`)
  }
  if (name.length > MAX_GROUP_NAME_LENGTH) {
    throw new Error(`Group name ${JSON.stringify(name)} is longer than ${MAX_GROUP_NAME_LENGTH} characters`)
  }
  return name
}

async function readGroups() {
  const { [GROUPS_KEY]: groups } = await chrome.storage.local.get(GROUPS_KEY)
  return groups ?? [] // absent until the first group is created
}

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase()

async function bookmarkEntries() {
  const all = await chrome.storage.local.get(null)
  return Object.entries(all).filter(([key]) => key.startsWith(BM_PREFIX))
}

const groupHandlers = {
  createGroup: ({ name }) =>
    enqueue(async () => {
      validateGroupName(name)
      const groups = await readGroups()
      const clash = groups.find((g) => sameName(g, name))
      if (clash) throw new Error(`A group named "${clash}" already exists`)
      const next = [...groups, name]
      await chrome.storage.local.set({ [GROUPS_KEY]: next })
      return { groups: next }
    }),

  renameGroup: ({ from, to }) =>
    enqueue(async () => {
      validateGroupName(to)
      const groups = await readGroups()
      if (!groups.includes(from)) throw new Error(`No group named "${from}"`)
      const clash = groups.find((g) => g !== from && sameName(g, to))
      if (clash) throw new Error(`A group named "${clash}" already exists`)
      const next = groups.map((g) => (g === from ? to : g))
      const writes = { [GROUPS_KEY]: next }
      for (const [key, b] of await bookmarkEntries()) {
        if (b.groups?.includes(from)) writes[key] = { ...b, groups: b.groups.map((g) => (g === from ? to : g)) }
      }
      await chrome.storage.local.set(writes)
      return { groups: next }
    }),

  deleteGroup: ({ name }) =>
    enqueue(async () => {
      const groups = await readGroups()
      if (!groups.includes(name)) throw new Error(`No group named "${name}"`)
      const next = groups.filter((g) => g !== name)
      const writes = { [GROUPS_KEY]: next }
      for (const [key, b] of await bookmarkEntries()) {
        if (b.groups?.includes(name)) writes[key] = { ...b, groups: b.groups.filter((g) => g !== name) }
      }
      await chrome.storage.local.set(writes)
      return { groups: next }
    }),

  // Adds and/or removes group memberships for several bookmarks at once (all-or-nothing).
  updateGroups: ({ videoIds, add, remove }) =>
    enqueue(async () => {
      if (!Array.isArray(videoIds) || videoIds.length === 0) throw new Error('updateGroups needs at least one video')
      const groups = await readGroups()
      for (const name of add) {
        if (!groups.includes(name)) throw new Error(`No group named "${name}"`)
      }
      const stored = await chrome.storage.local.get(videoIds.map((id) => BM_PREFIX + id))
      const writes = {}
      for (const id of videoIds) {
        const key = BM_PREFIX + id
        const b = stored[key]
        if (!b) throw new Error(`No bookmark for video ${id}`)
        const next = (b.groups ?? []).filter((g) => !remove.includes(g))
        for (const name of add) if (!next.includes(name)) next.push(name)
        if (JSON.stringify(next) !== JSON.stringify(b.groups ?? [])) writes[key] = { ...b, groups: next }
      }
      await chrome.storage.local.set(writes)
      return { changed: Object.keys(writes).length }
    }),
}

const STRING_FIELDS = ['videoId', 'title', 'author', 'channelId']
const NUMBER_FIELDS = ['currentTime', 'duration', 'bookmarkedAt', 'progressUpdatedAt']

function validateBookmark(b, index) {
  if (typeof b !== 'object' || b === null) throw new Error(`Bookmark #${index} is not an object`)
  for (const field of STRING_FIELDS) {
    if (typeof b[field] !== 'string' || b[field] === '') {
      throw new Error(`Bookmark #${index} (${JSON.stringify(b.videoId)}) has an invalid "${field}": ${JSON.stringify(b[field])}`)
    }
  }
  for (const field of NUMBER_FIELDS) {
    if (!Number.isFinite(b[field])) {
      throw new Error(`Bookmark #${index} (${b.videoId}) has an invalid "${field}": ${JSON.stringify(b[field])}`)
    }
  }
  // only known fields are stored, whatever else the file contains
  const known = Object.fromEntries([...STRING_FIELDS, ...NUMBER_FIELDS].map((field) => [field, b[field]]))
  // dearrowTitle is absent until DeArrow has been looked up, null when it has no title, else a string
  if (b.dearrowTitle !== undefined) {
    if (b.dearrowTitle !== null && typeof b.dearrowTitle !== 'string') {
      throw new Error(`Bookmark #${index} (${b.videoId}) has an invalid "dearrowTitle": ${JSON.stringify(b.dearrowTitle)}`)
    }
    known.dearrowTitle = b.dearrowTitle
  }
  if (b.groups !== undefined) {
    if (!Array.isArray(b.groups)) {
      throw new Error(`Bookmark #${index} (${b.videoId}) has an invalid "groups": ${JSON.stringify(b.groups)}`)
    }
    known.groups = [...new Set(b.groups.map((name) => validateGroupName(name)))]
  }
  return known
}

// Keeps what `primary` lacks from `other`: its DeArrow title, and the union of both group memberships.
function fillFrom(primary, other) {
  const next = { ...primary }
  if (next.dearrowTitle === undefined && other.dearrowTitle !== undefined) next.dearrowTitle = other.dearrowTitle
  if (primary.groups !== undefined || other.groups !== undefined) {
    next.groups = [...new Set([...(primary.groups ?? []), ...(other.groups ?? [])])]
  }
  return next
}

// All-or-nothing: the whole file is validated before anything is written. A video that is already
// bookmarked keeps whichever copy was watched most recently; group memberships are merged, never lost.
async function importBookmarks(incoming, incomingGroups) {
  if (!Array.isArray(incoming)) throw new Error('"bookmarks" must be an array')
  if (incomingGroups !== undefined && !Array.isArray(incomingGroups)) throw new Error('"groups" must be an array')
  const valid = incoming.map(validateBookmark)
  const fileGroups = incomingGroups === undefined ? [] : incomingGroups.map(validateGroupName)

  const registry = await readGroups()
  const nextRegistry = [...registry]
  for (const name of [...fileGroups, ...valid.flatMap((b) => b.groups ?? [])]) {
    if (!nextRegistry.includes(name)) nextRegistry.push(name)
  }

  const all = await chrome.storage.local.get(null)
  const writes = {}
  let added = 0
  let updated = 0
  let kept = 0
  for (const b of valid) {
    const key = BM_PREFIX + b.videoId
    const existing = writes[key] ?? all[key]
    if (!existing) {
      writes[key] = b
      added++
    } else if (b.progressUpdatedAt > existing.progressUpdatedAt) {
      writes[key] = fillFrom(b, existing)
      updated++
    } else {
      const next = fillFrom(existing, b)
      if (JSON.stringify(next) !== JSON.stringify(existing)) writes[key] = next
      kept++
    }
  }
  const groupsAdded = nextRegistry.length - registry.length
  if (groupsAdded > 0) writes[GROUPS_KEY] = nextRegistry
  await chrome.storage.local.set(writes)
  return { added, updated, kept, groupsAdded }
}

const handlers = {
  bookmarkActive: ({ windowId }) => bookmarkActive(windowId),
  bookmarkAndCloseAll: ({ windowId }) => bookmarkAndCloseAll(windowId),

  progress: ({ videoId, currentTime, duration }) =>
    enqueue(async () => {
      const key = BM_PREFIX + videoId
      const { [key]: bookmark } = await chrome.storage.local.get(key)
      if (!bookmark) return // removed since the page last saw it
      await chrome.storage.local.set({
        [key]: { ...bookmark, currentTime, duration, progressUpdatedAt: Date.now() },
      })
    }),

  ensureBranding: ({ videoId }) => ensureBranding(videoId),

  import: ({ bookmarks, groups }) => enqueue(() => importBookmarks(bookmarks, groups)),

  ...groupHandlers,

  unbookmarkActive: ({ windowId }) => unbookmarkActive(windowId),

  remove: ({ videoId }) => removeBookmark(videoId),
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handlers[message.type](message).then(
    (result) => sendResponse({ ok: true, result }),
    (error) => {
      console.error(error)
      sendResponse({ ok: false, error: error.message })
    }
  )
  return true // respond asynchronously
})

// Keyboard shortcuts have no UI, so report the outcome on the toolbar badge.
async function flashBadge(text, color) {
  await chrome.action.setBadgeBackgroundColor({ color })
  await chrome.action.setBadgeText({ text })
  setTimeout(() => chrome.action.setBadgeText({ text: '' }), 3000)
}

// Shows the spinner on the toolbar badge while `task` runs.
async function withBadgeSpinner(task) {
  await chrome.action.setBadgeBackgroundColor({ color: '#1565c0' })
  const stop = startSpinner((frame) => chrome.action.setBadgeText({ text: frame }))
  try {
    return await task()
  } finally {
    stop()
  }
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  try {
    if (command === 'bookmark-current') {
      await withBadgeSpinner(() => bookmarkActive(tab.windowId))
      await flashBadge('OK', '#2e7d32')
    } else if (command === 'unbookmark-current') {
      await withBadgeSpinner(() => unbookmarkActive(tab.windowId))
      await flashBadge('DEL', '#ef6c00')
    } else if (command === 'bookmark-and-close-all') {
      const { closed, failures } = await withBadgeSpinner(() => bookmarkAndCloseAll(tab.windowId))
      await flashBadge(failures.length ? 'ERR' : String(closed), failures.length ? '#c62828' : '#2e7d32')
    } else {
      throw new Error(`Unknown command ${command}`)
    }
  } catch (error) {
    await flashBadge('ERR', '#c62828')
    throw error
  }
})
