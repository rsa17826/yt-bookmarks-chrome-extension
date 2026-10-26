// Shared by the service worker (importScripts), the content script and the extension pages.

// Each bookmark lives under its own storage key: "bm:<videoId>".
const BM_PREFIX = 'bm:'

// The ordered list of group names lives under this one key.
const GROUPS_KEY = 'groups'

function watchUrl(videoId) {
  return `https://www.youtube.com/watch?v=${videoId}`
}

function channelUrl(channelId) {
  return `https://www.youtube.com/channel/${channelId}`
}

function thumbUrl(videoId) {
  return `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`
}

function formatTime(seconds) {
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

// Thumbnails are stored as Blobs in IndexedDB (key: videoId). The extension origin is shared by
// the service worker and the bookmarks page, so both see the same store.
let thumbDbPromise
function thumbDb() {
  thumbDbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('thumbnails', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('thumbs')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  return thumbDbPromise
}

async function thumbRequest(mode, makeRequest) {
  const db = await thumbDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction('thumbs', mode)
    const request = makeRequest(tx.objectStore('thumbs'))
    tx.oncomplete = () => resolve(request.result)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

const getThumb = (videoId) => thumbRequest('readonly', (store) => store.get(videoId))
const putThumb = (videoId, blob) => thumbRequest('readwrite', (store) => store.put(blob, videoId))
const deleteThumb = (videoId) => thumbRequest('readwrite', (store) => store.delete(videoId))

// ASCII spinner: calls onFrame("|"), then "/", "-", "\\" ... until the returned stop() is called.
const SPINNER_FRAMES = ['|', '/', '-', '\\']
function startSpinner(onFrame) {
  let i = 0
  onFrame(SPINNER_FRAMES[0])
  const timer = setInterval(() => onFrame(SPINNER_FRAMES[++i % SPINNER_FRAMES.length]), 120)
  return () => clearInterval(timer)
}
