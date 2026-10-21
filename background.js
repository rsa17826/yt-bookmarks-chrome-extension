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

const thumbLimit = createLimiter(MAX_CONCURRENT_THUMBNAILS)
const thumbJobs = new Map() // videoId -> in-flight promise, so duplicate requests share one download

function ensureThumbnail(videoId) {
  if (thumbJobs.has(videoId)) return thumbJobs.get(videoId)
  const job = thumbLimit(async () => {
    // checked when the job actually starts, not when it was queued
    if (await getThumb(videoId)) return
    const response = await fetch(thumbUrl(videoId))
    if (!response.ok) throw new Error(`Thumbnail download for ${videoId} failed: HTTP ${response.status}`)
    await putThumb(videoId, await response.blob())
  }).finally(() => thumbJobs.delete(videoId))
  thumbJobs.set(videoId, job)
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
  // The bookmark is already saved; a failed download is reported and retried when the page needs it.
  await ensureThumbnail(videoId).catch((error) => console.error(`Thumbnail for ${videoId} not stored`, error))
  return result
}

async function bookmarkActive(windowId) {
  const [tab] = await chrome.tabs.query({ active: true, windowId, url: WATCH_PATTERN })
  if (!tab) throw new Error('The active tab is not a YouTube video page')
  const { info, isNew } = await bookmarkTab(tab)
  return { title: info.title, isNew }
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
  return Object.fromEntries([...STRING_FIELDS, ...NUMBER_FIELDS].map((field) => [field, b[field]]))
}

// All-or-nothing: the whole file is validated before anything is written. A video that is already
// bookmarked keeps whichever copy was watched most recently.
async function importBookmarks(incoming) {
  if (!Array.isArray(incoming)) throw new Error('"bookmarks" must be an array')
  const valid = incoming.map(validateBookmark)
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
      writes[key] = b
      updated++
    } else {
      kept++
    }
  }
  await chrome.storage.local.set(writes)
  return { added, updated, kept }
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

  ensureThumbnail: ({ videoId }) => ensureThumbnail(videoId),

  import: ({ bookmarks }) => enqueue(() => importBookmarks(bookmarks)),

  remove: ({ videoId }) =>
    enqueue(async () => {
      await chrome.storage.local.remove(BM_PREFIX + videoId)
      await deleteThumb(videoId)
    }),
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
