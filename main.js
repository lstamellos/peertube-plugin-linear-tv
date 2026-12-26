'use strict'

const timeline = require('./lib/schedule')
const programming = require('./lib/programming')
const { parseEmbedOrigins, frameAncestors, renderEmbedPage } = require('./lib/embed')
const { randomUUID } = require('node:crypto')
const STORAGE_KEY = 'linear-tv-state-v1'
const MAX_RESULTS = 100
let stopService = () => {}

function parseSettings (values) {
  const account = String(values['source-account'] || '').trim()
  const channels = String(values['source-channels'] || '').split(/[\s,;\n]+/)
    .map(s => s.trim()).filter(Boolean).slice(0, 20)
  const handleRE = /^[\w.-]+(?:@[\w.-]+)?$/
  if (account && !handleRE.test(account)) throw new Error('Invalid account handle')
  if (channels.some(c => !handleRE.test(c))) throw new Error('Invalid channel handle')
  return {
    account, channels,
    limit: Math.min(100, Math.max(1, Number.parseInt(values['video-limit'], 10) || 30)),
    chatAnchor: String(values['chat-anchor-uuid'] || '').trim(),
    title: String(values['page-title'] || 'Linear TV').slice(0, 80),
    embedOrigins: parseEmbedOrigins(values['embed-allowed-origins'])
  }
}

async function register ({ registerSetting, registerHook, getRouter, storageManager, settingsManager, peertubeHelpers }) {
  const logger = peertubeHelpers.logger
  registerSetting({ name: 'source-account', label: 'Account name (all channels)', type: 'input',
    descriptionHTML: 'PeerTube account handle. Used only when channels below are empty.', default: '' })
  registerSetting({ name: 'source-channels', label: 'Channel handles (optional)', type: 'input',
    descriptionHTML: 'Comma-separated channel handles. When filled, overrides the account field.', default: '' })
  registerSetting({ name: 'video-limit', label: 'Number of newest VODs (1–100)',
    type: 'input', default: '30' })
  registerSetting({ name: 'page-title', label: 'TV page title', type: 'input', default: 'Linear TV' })
  registerSetting({ name: 'programme-panel', type: 'html', html: '<p><a href="/admin/settings/config/general?tv-programme=1" target="_blank" rel="noopener">Open TV programme panel ↗</a></p>' })
  registerSetting({ name: 'embed-allowed-origins', label: 'Allowed external embed origins (optional)', type: 'input',
    descriptionHTML: 'Comma-separated HTTP(S) origins, e.g. https://www.example.org (no path). Empty allows same-origin embeds only. Up to 20 origins.', default: '' })
  registerSetting({ name: 'menu-link-1-label', label: 'Sidebar link 1: label (website icon)', type: 'input',
    descriptionHTML: 'Optional external link shown under "Watch" in the left menu. Leave label or URL empty to hide it.', default: '', private: false })
  registerSetting({ name: 'menu-link-1-url', label: 'Sidebar link 1: URL', type: 'input', default: '', private: false })
  registerSetting({ name: 'menu-link-2-label', label: 'Sidebar link 2: label (discussions icon)', type: 'input', default: '', private: false })
  registerSetting({ name: 'menu-link-2-url', label: 'Sidebar link 2: URL', type: 'input', default: '', private: false })
  registerSetting({ name: 'chat-anchor-uuid', label: 'Permanent chat anchor video UUID', type: 'input',
    descriptionHTML: 'Install peertube-plugin-livechat and enable chat on this video. Its chat room remains constant when playback switches.', default: '' })

  let state = timeline.createState()
  programming.ensureProgramming(state)
  let config = { account: '', channels: [], limit: 30, chatAnchor: '', title: 'Linear TV', embedOrigins: [] }
  let running = false
  let started = false
  let lastError = null
  let lastOkAt = null
  let refreshTimer, vodTimer, startTimer, programmeTimer
  let pending = false
  // Videos found to be unplayable; kept out of the programme until they recover.
  const unavailable = new Set()

  async function readConfig () { config = parseSettings(await settingsManager.getSettings([
    'source-account', 'source-channels', 'video-limit', 'chat-anchor-uuid', 'page-title', 'embed-allowed-origins'
  ])) }

  // Use the local listening API rather than the public reverse proxy.
  function apiBase () {
    const listening = peertubeHelpers.config.getServerListeningConfig()
    const hostname = listening.hostname === '::' || listening.hostname === '0.0.0.0'
      ? '127.0.0.1' : listening.hostname
    return `http://${hostname.includes(':') ? '[' + hostname + ']' : hostname}:${listening.port}`
  }

  async function fetchList (path, isLive, search = '') {
    const url = new URL(path, apiBase())
    url.searchParams.set('start', '0')
    url.searchParams.set('count', String(MAX_RESULTS))
    url.searchParams.set('sort', '-publishedAt')
    url.searchParams.set('isLive', String(isLive))
    // PeerTube 8.3 omits `state` in default list responses.
    // This public API flag adds it, even without privileged `include` permissions.
    // It also returns waiting live entries, which is why state === 1 is enforced.
    url.searchParams.set('includeScheduledLive', 'true')
    // 'privacyOneOf' requires SEE_ALL_VIDEOS permission in PeerTube 8.3.2.
    // Fetch publicly visible results and enforce privacy.id === 1 in normalizeVideo().
    url.searchParams.set('nsfw', 'false')
    if (search) url.searchParams.set('search', search)
    const response = await fetch(url, { signal: AbortSignal.timeout(7000) })
    if (!response.ok) throw new Error(`PeerTube API ${response.status} from ${url.pathname}`)
    const body = await response.json()
    if (!Array.isArray(body?.data)) throw new Error('PeerTube video list response has no data array')
    return body.data.map(timeline.normalizeVideo).filter(Boolean)
  }

  async function listSources (isLive, search = '') {
    const sources = config.channels.length
      ? config.channels.map(handle => '/api/v1/video-channels/' + encodeURIComponent(handle) + '/videos')
      : config.account ? ['/api/v1/accounts/' + encodeURIComponent(config.account) + '/videos'] : []
    if (!sources.length) return []
    const batches = await Promise.all(sources.map(source => fetchList(source, isLive, search)))
    const unique = new Map()
    for (const video of batches.flat()) if (!unique.has(video.uuid)) unique.set(video.uuid, video)
    return Array.from(unique.values()).sort((a, b) =>
      Date.parse(b.publishedAt || '') - Date.parse(a.publishedAt || '') || a.uuid.localeCompare(b.uuid))
  }

  async function resolveVideo (uuid) {
    if (!/^[0-9a-f-]{36}$/i.test(uuid)) throw new Error('Invalid video UUID')
    const response = await fetch(new URL('/api/v1/videos/' + encodeURIComponent(uuid), apiBase()),
      { signal: AbortSignal.timeout(7000) })
    if (!response.ok) throw new Error((response.status >= 500 ? 'PeerTube API failure: ' : 'Video not accessible: ') + uuid)
    const result = timeline.normalizeVideo(await response.json())
    if (!timeline.isPlayableVod(result)) throw new Error('Video is not public and playable: ' + uuid)
    return result
  }

  async function resolveSpot (uuid) {
    if (!/^[0-9a-f-]{36}$/i.test(uuid)) throw new Error('Invalid spot UUID')
    // Direct UUID lookup supports unlisted privacy; public source search does not.
    const response = await fetch(new URL('/api/v1/videos/' + encodeURIComponent(uuid), apiBase()),
      { signal: AbortSignal.timeout(7000) })
    if (!response.ok) throw new Error((response.status >= 500 ? 'PeerTube API failure: ' : 'Spot not accessible: ') + uuid)
    const result = timeline.normalizeSpot(await response.json())
    if (!result) throw new Error('Spot must be a published, playable public or unlisted VOD: ' + uuid)
    return result
  }
  async function resolveAvailableSpot (uuid) {
    try { return await resolveSpot(uuid) }
    catch (err) {
      if (/Spot not accessible:|Spot must be a published/.test(String(err.message))) return null
      throw err
    }
  }
  async function validateAvailableSpots (items) {
    const result = []
    for (let i = 0; i < items.length; i += 5) {
      result.push(...(await Promise.all(items.slice(i, i + 5).map(v => resolveAvailableSpot(v.uuid)))).filter(Boolean))
    }
    return result
  }
  async function resolveAvailable (uuid) {
    try { return await resolveVideo(uuid) }
    catch (err) {
      if (/Video not accessible:|Video is not public and playable:/.test(String(err.message))) return null
      throw err
    }
  }
  async function validateAvailable (items) {
    const results = []
    for (let i = 0; i < items.length; i += 5) {
      const batch = await Promise.all(items.slice(i, i + 5).map(v => resolveAvailable(v.uuid)))
      results.push(...batch.filter(Boolean))
    }
    return results
  }
  // true: playable. false: definitely not. null: cannot tell (API trouble).
  async function checkPlayable (uuid) {
    try {
      const response = await fetch(new URL('/api/v1/videos/' + encodeURIComponent(uuid), apiBase()),
        { signal: AbortSignal.timeout(7000) })
      if ([401, 403, 404, 410].includes(response.status)) return false
      if (!response.ok) return null
      const body = await response.json()
      if (body?.uuid !== uuid) return null
      if (!timeline.isPlayableVod(timeline.normalizeVideo(body))) return false
      return await mediaExists(body)
    } catch { return null }
  }
  // Only files served by this instance are probed, over the loopback address.
  async function mediaExists (video) {
    const playlist = video.streamingPlaylists?.[0]
    if (!playlist && Array.isArray(video.files) && Array.isArray(video.streamingPlaylists) &&
        !video.files.length) return false
    const urls = playlist ? [playlist.playlistUrl, playlist.files?.[0]?.fileUrl] : [video.files?.[0]?.fileUrl]
    const site = peertubeHelpers.config.getWebserverUrl?.()
    if (!site || video.isLocal === false) return true
    for (const value of urls.filter(Boolean)) {
      const url = new URL(value, site)
      if (url.origin !== new URL(site).origin) continue // Object storage or remote.
      const response = await fetch(new URL(url.pathname, apiBase()),
        { method: 'HEAD', signal: AbortSignal.timeout(7000) })
      if (response.status === 404 || response.status === 410) return false
    }
    return true
  }
  // Check what is on air and what follows, and take unplayable videos out of
  // the programme before (or as soon as) they are broadcast.
  async function skipUnavailable (checked = new Set()) {
    let changed = false
    for (let round = 0; round < 10 && !state.live && state.queue.length; round++) {
      const playing = timeline.currentVod(state)
      if (!playing) break
      // During the break after a video, that video has already been shown.
      const first = playing.spot && !playing.intro ? 1 : 0
      const targets = [...new Set([0, 1, 2].map(i =>
        state.queue[(playing.index + first + i) % state.queue.length].uuid))]
        .filter(uuid => !checked.has(uuid))
      if (!targets.length) break
      const results = await Promise.all(targets.map(checkPlayable))
      targets.forEach(uuid => checked.add(uuid))
      const bad = targets.filter((_, i) => results[i] === false)
      if (!bad.length) break
      removeFromProgramme(bad, Date.now())
      logger.warn('[linear-tv] skipping unplayable video(s): ' + bad.join(', '))
      changed = true
    }
    return changed
  }
  function removeFromProgramme (uuids, now) {
    const p = programming.ensureProgramming(state)
    const gone = new Set(uuids)
    for (const uuid of uuids) unavailable.add(uuid)
    const keep = v => !gone.has(v.uuid)
    const { wrapped } = timeline.dropVideos(state, uuids, now)
    p.autoQueue = p.autoQueue.filter(keep)
    if (p.cyclePlan) {
      p.cyclePlan.items = p.cyclePlan.items.filter(keep)
      p.cyclePlan.played = p.cyclePlan.played.filter(uuid => !gone.has(uuid))
      // Not an editorial removal: let the video join again once it recovers.
      p.cyclePlan.seen = p.cyclePlan.seen.filter(uuid => !gone.has(uuid))
      if (!p.cyclePlan.items.length) p.cyclePlan = null
    }
    if (p.endsAt !== null) {
      const loops = p.active.type === 'auto' && !p.cyclePlan
      // Do not replay a finished cycle just because its last video was dropped.
      p.endsAt = wrapped && !loops ? now : programming.calculateEnd(state, now, loops)
    }
  }
  async function releaseRecovered (candidates) {
    const listed = new Set(candidates.map(v => v.uuid))
    for (const uuid of unavailable) {
      if (!listed.has(uuid) || await checkPlayable(uuid) === true) unavailable.delete(uuid)
    }
  }
  async function crossBoundaries (now) {
    let changed = false
    let count = 0
    const p = programming.ensureProgramming(state)
    while (!state.live && p.endsAt !== null && now >= p.endsAt && count++ < 35) {
      if (p.pending.length) {
        // Avoid broadcasting a stored video that later became private or unavailable.
        const valid = await validateAvailable(p.pending[0].items)
        p.pending[0].items = valid
      } else if (p.cyclePlan) {
        // The next-cycle edit can contain older VODs outside the newest-video window.
        // Revalidate each UUID directly before it is broadcast again.
        p.cyclePlan.items = await validateAvailable(p.cyclePlan.items)
      }
      const changedThis = programming.advance(state, p.endsAt)
      if (!changedThis) break
      changed = true
    }
    if (changed) p.manualOrder = !!p.cyclePlan
    return changed
  }
  async function validateActivePlaylist (now) {
    const p = programming.ensureProgramming(state)
    if (p.active.type !== 'playlist' || state.live || p.cyclePlan ||
        (state.returnSpot && now < state.returnSpot.endsAt)) return false
    const current = timeline.currentVod(state, now)
    const candidates = state.queue.slice(current?.index || 0)
    const valid = await validateAvailable(candidates)
    if (JSON.stringify(valid) === JSON.stringify(state.queue)) return false
    state.queue = valid
    state.anchorAt = now
    state.anchorUuid = valid[0]?.uuid || null
    state.anchorOffset = valid[0]?.uuid === current?.video.uuid ? current.offset : 0
    p.endsAt = programming.calculateEnd(state, now)
    return true
  }

  async function validateVideos (uuids) {
    if (!Array.isArray(uuids) || uuids.length < 1 || uuids.length > 100 ||
        new Set(uuids).size !== uuids.length) throw new Error('Select 1–100 distinct videos')
    const result = []
    // Limit concurrent loopback API calls.
    for (let i = 0; i < uuids.length; i += 5) {
      result.push(...await Promise.all(uuids.slice(i, i + 5).map(resolveVideo)))
    }
    return result
  }
  async function validateSpotVideos (uuids) {
    if (!Array.isArray(uuids) || uuids.length > 20 ||
        new Set(uuids).size !== uuids.length) throw new Error('Select at most 20 distinct spots')
    const result = []
    for (let i = 0; i < uuids.length; i += 5) {
      result.push(...await Promise.all(uuids.slice(i, i + 5).map(resolveSpot)))
    }
    return result
  }
  async function persist () {
    state.revision++
    state.updatedAt = Date.now()
    await storageManager.storeData(STORAGE_KEY, state)
  }
  function getBody (req) {
    const body = req.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required')
    return body
  }
  async function requireAdmin (res) {
    let user = null
    try { user = await peertubeHelpers.user.getAuthUser(res) } catch { /* no auth */ }
    if (!user || user.role !== 0) { res.status(403).json({ error: 'Administrator access required' }); return false }
    return true
  }
  function problem (res, err) {
    res.status(err.status || 400).json({ error: String(err.message || err).slice(0, 220) })
  }
  // All mutation routes require PeerTube bearer authentication and administrator role.
  async function adminMutation (req, res, operation) {
    if (!await requireAdmin(res)) return
    if (running) return res.status(409).json({ error: 'Source refresh in progress. Retry.' })
    running = true
    const before = structuredClone(state)
    try {
      const body = getBody(req)
      const p = programming.ensureProgramming(state)
      if (body.revision !== p.revision) {
        return res.status(409).json({ error: 'Programme changed; reload before saving.' })
      }
      await operation(body)
      p.revision++
      await persist()
      res.json(programming.adminStatus(state))
    } catch (err) {
      state = before
      problem(res, err)
    } finally {
      running = false
      if (pending) { const wasVod = pending; pending = false; void refresh({ vod: wasVod }) }
    }
  }

  async function refresh ({ vod = false } = {}) {
    if (!started) return
    if (running) { pending = pending || vod; return }
    running = true
    try {
      const now = Date.now()
      const p = programming.ensureProgramming(state)
      let changed = await crossBoundaries(now)
      const checked = new Set()
      // First, so that the next video in line takes over (not a rebuilt queue).
      changed = await skipUnavailable(checked) || changed
      if (vod && Array.isArray(state.spots) && state.spots.length &&
          !timeline.currentVod(state, now)?.spot) {
        // Recheck availability/privacy without interrupting an airing spot.
        const spots = await validateAvailableSpots(state.spots)
        if (JSON.stringify(spots) !== JSON.stringify(state.spots)) {
          programming.setSpots(state, spots, now)
          changed = true
        }
      }
      // Do not infer 'live' from isLive alone: state 4 is WAITING_FOR_LIVE, 5 is LIVE_ENDED.
      const activeLives = (await listSources(true)).filter(timeline.isActiveLive)
      // Refresh VODs BEFORE concluding a live: catch publications that arrived
      // between the last VOD poll and the end-of-live event.
      if (vod || !state.queue.length || (state.live && activeLives.length === 0)) {
        const listed = (await listSources(false)).filter(timeline.isPlayableVod)
        await releaseRecovered(listed)
        const candidates = listed.filter(v => !unavailable.has(v.uuid)).slice(0, config.limit)
        changed = programming.updateAuto(state, candidates) || changed
        // During the one-spot live return, hold the interrupted VOD's
        // resume anchor stable until the spot has finished.
        const returning = state.returnSpot && now < state.returnSpot.endsAt
        if (returning) {
          // The updated auto library is retained for the next normal refresh.
        } else if (p.active.type === 'auto') {
          if (p.cyclePlan && state.live) {
            changed = programming.mergeDuringLive(state, candidates) || changed
          } else if (p.cyclePlan && !state.live) {
            // Preserve editorially edited current and next cycles across refreshes.
            // Newly published public VODs still join immediately after the playing item.
            const known = new Set(p.cyclePlan.seen || p.cyclePlan.items.map(v => v.uuid))
            const additions = candidates.filter(v => !known.has(v.uuid) &&
              !p.cyclePlan.played.includes(v.uuid))
            const playing = timeline.currentVod(state, now)
            const index = p.cyclePlan.items.findIndex(v => v.uuid === playing?.video.uuid)
            if (additions.length && index >= 0) {
              const updated = p.cyclePlan.items.slice()
              updated.splice(index + 1, 0, ...additions)
              changed = programming.editCycle(state, updated, now) || changed
            }
          } else if ((p.manualOrder || p.endsAt !== null) && !state.live) {
            const map = new Map(candidates.map(v => [v.uuid, v]))
            const current = timeline.currentVod(state, now)
            // Once a future TV playlist has been scheduled, do not put VODs
            // already watched in this cycle back in the remaining queue.
            const existingCycle = p.endsAt !== null && current ? state.queue.slice(current.index) : state.queue
            const existing = existingCycle.filter(v => map.has(v.uuid)).map(v => map.get(v.uuid))
            const previousIds = new Set(state.queue.map(v => v.uuid))
            const additions = candidates.filter(v => !previousIds.has(v.uuid))
            const activeVideo = current ? map.get(current.video.uuid) : null
            const future = existing.filter(v => v.uuid !== activeVideo?.uuid)
            const ordered = activeVideo
              ? [activeVideo, ...(p.manualOrder ? future.concat(additions) : additions.concat(future))]
              : [...additions, ...future]
            if (JSON.stringify(state.queue) !== JSON.stringify(ordered)) {
              state.queue = ordered
              state.anchorAt = now
              state.anchorUuid = ordered[0]?.uuid || null
              state.anchorOffset = ordered[0]?.uuid === current?.video.uuid ? current.offset : 0
              changed = true
            }
          } else changed = timeline.setQueue(state, candidates, now) || changed
        } else if (state.live) {
          changed = programming.mergeDuringLive(state, candidates) || changed
        }
        if (!returning && !state.live && p.active.type === 'auto') {
          if (p.endsAt !== null) p.endsAt = programming.calculateEnd(state, now, !p.cyclePlan)
          else if (p.pending.length && state.queue.length) {
            p.endsAt = programming.calculateEnd(state, now)
            changed = true
          }
        }
        changed = await validateActivePlaylist(now) || changed
      }
      const wasLive = !!state.live
      changed = timeline.applyLive(state, activeLives, now) || changed
      if (wasLive && !state.live) programming.extendAfterLive(state, now)
      // Again for whatever the source refresh or the end of a live put on air.
      changed = await skipUnavailable(checked) || changed
      if (changed) {
        p.revision++
        await persist()
      }
      lastError = null
      lastOkAt = Date.now()
    } catch (err) {
      lastError = String(err.message || err).slice(0, 250)
      logger.warn('[linear-tv] refresh failed: ' + lastError)
      // Keep the previous state; network failure must not end a live.
    } finally {
      running = false
      if (pending) {
        const vodRequested = pending
        pending = false
        void refresh({ vod: vodRequested })
      }
    }
  }

  const router = getRouter()
  // Public, chrome-free HTML page: an external iframe contains the same
  // player, permanent livechat and upcoming EPG as the internal /p/tv route.
  router.get('/embed', (req, res) => {
    const routerBase = peertubeHelpers.plugin?.getBaseRouterRoute?.() ||
      req.baseUrl || '/plugins/linear-tv/router'
    const staticBase = peertubeHelpers.plugin?.getBaseStaticRoute?.() ||
      routerBase.replace(/\/router\/?$/, '/static')
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    // Frame restrictions are controlled by CSP for this dedicated embed only.
    // Remove app-level X-Frame-Options if present (reverse proxy headers still
    // need to be checked on the final response).
    res.removeHeader?.('X-Frame-Options')
    // Preserve any PeerTube CSP directives already set on the response.
    // Replace an existing frame-ancestors directive rather than emitting
    // conflicting policies that could unexpectedly prevent the iframe.
    const priorCsp = String(res.getHeader?.('Content-Security-Policy') || '')
      .replace(/(?:^|;)\s*frame-ancestors\s+[^;]*/gi, '').replace(/^;+|;+$/g, '').trim()
    res.setHeader('Content-Security-Policy', [priorCsp, frameAncestors(config.embedOrigins)].filter(Boolean).join('; '))
    res.setHeader('Cache-Control', 'no-store, max-age=0')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const language = /^el(?:[-_,;]|$)/i.test(String(req.headers?.['accept-language'] || '')) ? 'el' : 'en'
    res.status(200).send(renderEmbedPage({ routerBase, staticBase, allowedOrigins: config.embedOrigins, language }))
  })
  // Package managers hoist dependencies outside the plugin folder, so let Node
  // locate the SDK instead of exposing a node_modules path through staticDirs.
  router.get('/embed-api/player.min.js', (req, res) => {
    res.sendFile(require.resolve('@peertube/embed-api/build/player.min.js'))
  })
  router.get('/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0')
    const result = programming.publicSchedule(state, timeline.status(state))
    res.json({ ...result, title: config.title,
      chatAnchor: /^[0-9a-f-]{36}$/i.test(config.chatAnchor) ? config.chatAnchor : null,
      healthy: !lastError, lastOkAt, error: lastError ? 'Source refresh failed' : null })
  })

  router.get('/admin/state', async (req, res) => {
    if (!await requireAdmin(res)) return
    res.setHeader('Cache-Control', 'no-store')
    res.json(programming.adminStatus(state))
  })
  router.get('/admin/library', async (req, res) => {
    if (!await requireAdmin(res)) return
    try {
      const search = String(req.query?.search || '').trim().slice(0, 100)
      const items = await listSources(false, search)
      res.setHeader('Cache-Control', 'no-store')
      res.json({ items: items.filter(timeline.isPlayableVod).slice(0, 100) })
    } catch (err) { problem(res, err) }
  })
  router.put('/admin/spots', (req, res) => adminMutation(req, res, async body => {
    const items = await validateSpotVideos(body.uuids)
    programming.setSpots(state, items, Date.now())
  }))
  router.post('/admin/playlists', (req, res) => adminMutation(req, res, async body => {
    const items = await validateVideos(body.uuids)
    programming.addPlaylist(state, { id: randomUUID(), name: body.name, items })
  }))
  router.delete('/admin/playlists/:id', (req, res) => adminMutation(req, res, async () => {
    programming.deletePlaylist(state, req.params.id)
  }))
  router.put('/admin/queue', (req, res) => adminMutation(req, res, async body => {
    programming.reorder(state, body.uuids)
    programming.ensureProgramming(state).manualOrder = true
  }))
  router.put('/admin/cycle', (req, res) => adminMutation(req, res, async body => {
    // Same validation used for creation: public, published, playable, unique UUIDs.
    // Each element can be from an older publication, not just newest source videos.
    const items = await validateVideos(body.uuids)
    programming.editCycle(state, items, Date.now())
  }))
  router.post('/admin/schedule', (req, res) => adminMutation(req, res, async body => {
    // Revalidate the playlist content at scheduling time, not only on creation.
    const p = programming.ensureProgramming(state)
    const selected = p.playlists.find(x => x.id === body.playlistId)
    if (!selected) throw new Error('Playlist not found')
    const items = await validateVideos(selected.items.map(v => v.uuid))
    const originalItems = selected.items
    selected.items = items
    try { programming.schedule(state, selected.id, Date.now(), randomUUID()) }
    finally { selected.items = originalItems }
  }))
  router.delete('/admin/schedule/:id', (req, res) => adminMutation(req, res, async () => {
    programming.unschedule(state, req.params.id)
  }))
  router.put('/admin/schedule', (req, res) => adminMutation(req, res, async body => {
    programming.reorderScheduled(state, body.ids)
  }))

  async function start () {
    if (started) return
    started = true
    try {
      const previous = await storageManager.getData(STORAGE_KEY)
      if (timeline.isState(previous)) state = previous
      programming.ensureProgramming(state)
      await readConfig()
    } catch (err) { logger.warn('[linear-tv] load settings/state failed: ' + err.message) }
    // 15s reconciliation catches missed hooks, restarts and remote lives.
    refreshTimer = setInterval(() => { void refresh() }, 15000)
    vodTimer = setInterval(() => { void refresh({ vod: true }) }, 5 * 60 * 1000)
    // Apply programme boundaries without forcing expensive VOD API refreshes.
    programmeTimer = setInterval(async () => {
      if (running || !started || state.live) return
      const p = programming.ensureProgramming(state)
      if (p.endsAt === null || Date.now() < p.endsAt) return
      running = true
      try {
        if (await crossBoundaries(Date.now())) {
          await skipUnavailable()
          p.revision++
          await persist()
        }
      } catch (err) { logger.warn('[linear-tv] programme boundary failed: ' + err.message) }
      finally {
        running = false
        if (pending) { const wasVod = pending; pending = false; void refresh({ vod: wasVod }) }
      }
    }, 1000)
    void refresh({ vod: true })
  }
  startTimer = setTimeout(() => { void start() }, 3000)
  registerHook({ target: 'action:application.listening', handler: () => { void start() } })
  registerHook({ target: 'action:live.video.state.updated', handler: () => { void refresh({ vod: true }) } })
  for (const target of ['action:api.video.uploaded', 'action:api.video.deleted', 'action:api.video.updated']) {
    registerHook({ target, handler: () => { void refresh({ vod: true }) } })
  }
  settingsManager.onSettingsChange(async () => {
    const previousConfig = config
    try { await readConfig() } catch (err) {
      logger.warn('[linear-tv] invalid settings: ' + err.message)
      return
    }
    // Changes to title, chat anchor or embed origins must not reset playback.
    const sourcesChanged = previousConfig.account !== config.account ||
      JSON.stringify(previousConfig.channels) !== JSON.stringify(config.channels) ||
      previousConfig.limit !== config.limit
    if (!sourcesChanged) return
    // Force a new queue only when the programme sources change.
    const p = programming.ensureProgramming(state)
    const spots = state.spots || []
    state = timeline.createState()
    state.spots = spots
    state.programming = p
    p.active = { type: 'auto', name: 'Automatic programme' }
    p.endsAt = null
    p.manualOrder = false
    p.cyclePlan = null // Source/settings reset starts a fresh automatic cycle.
    // Keep saved/scheduled playlists when a setting is changed.
    await storageManager.storeData(STORAGE_KEY, state)
    await refresh({ vod: true })
  })
  stopService = () => {
    started = false
    clearTimeout(startTimer)
    clearInterval(refreshTimer)
    clearInterval(vodTimer)
    clearInterval(programmeTimer)
  }
}

async function unregister () { stopService() }
module.exports = { register, unregister }
