// Runs on every youtube.com page (YouTube navigates without reloading, so the URL is
// checked on each tick). Reports playback progress of videos that are bookmarked.

const TICK_MS = 3000

const durations = new Map() // videoId -> stored duration, for bookmarked videos only
const lastSent = new Map() // videoId -> last currentTime reported

chrome.storage.local.get(null).then((all) => {
  for (const [key, bookmark] of Object.entries(all)) {
    if (key.startsWith(BM_PREFIX)) durations.set(bookmark.videoId, bookmark.duration)
  }
})

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (!key.startsWith(BM_PREFIX)) continue
    const videoId = key.slice(BM_PREFIX.length)
    if (newValue) {
      durations.set(videoId, newValue.duration)
    } else {
      durations.delete(videoId)
      lastSent.delete(videoId)
    }
  }
})

function report(force) {
  const url = new URL(location.href)
  if (url.pathname !== '/watch') return
  const videoId = url.searchParams.get('v')
  if (!durations.has(videoId)) return

  const player = document.getElementById('movie_player')
  if (!player || player.classList.contains('ad-showing')) return
  const video = player.querySelector('video')
  if (!video || video.readyState < 1) return // metadata not loaded yet

  const { currentTime, duration } = video
  if (!Number.isFinite(duration)) return // live stream
  // During in-page navigation the URL changes before the player swaps videos;
  // a different length means the player still holds the previous video.
  if (Math.abs(duration - durations.get(videoId)) > 3) return

  // lastSent has no entry until the first report for this video
  if (!force && Math.abs(currentTime - (lastSent.get(videoId) ?? -Infinity)) < 1) return
  lastSent.set(videoId, currentTime)

  chrome.runtime.sendMessage({ type: 'progress', videoId, currentTime, duration }).then((response) => {
    if (!response.ok) console.error('YouTube Bookmarks: progress update failed:', response.error)
  })
}

setInterval(() => report(false), TICK_MS)
// Media events don't bubble, so listen in the capture phase.
document.addEventListener('pause', () => report(true), true)
document.addEventListener('seeked', () => report(true), true)
window.addEventListener('pagehide', () => report(true))
