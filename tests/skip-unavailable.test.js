'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const timeline = require('../lib/schedule')
const plugin = require('../main')

const ids = [1, 2, 3, 4].map(n => '00000000-0000-4000-8000-00000000000' + n)
const video = i => ({ uuid: ids[i], name: 'Video-' + i, duration: 100, state: 1, privacy: 1,
  isLive: false, playable: true })
const stateOf = (now, count = 3) => {
  const state = timeline.createState(now)
  state.queue = Array.from({ length: count }, (_, i) => video(i))
  state.anchorUuid = ids[0]
  return state
}

test('dropping the on-air video starts the following one immediately', () => {
  const state = stateOf(0)
  const result = timeline.dropVideos(state, [ids[1]], 150000)
  assert.deepEqual(result, { changed: true, wrapped: false })
  const on = timeline.currentVod(state, 150000)
  assert.equal(on.video.uuid, ids[2])
  assert.equal(on.offset, 0)
})

test('dropping a later video does not move the on-air position', () => {
  const state = stateOf(0)
  timeline.dropVideos(state, [ids[1]], 30000)
  const on = timeline.currentVod(state, 30000)
  assert.equal(on.video.uuid, ids[0])
  assert.equal(on.offset, 30)
  assert.equal(timeline.currentVod(state, 100000).video.uuid, ids[2])
})

test('dropping the last on-air video wraps and says so', () => {
  const state = stateOf(0)
  assert.equal(timeline.dropVideos(state, [ids[2]], 250000).wrapped, true)
  assert.equal(timeline.currentVod(state, 250000).video.uuid, ids[0])
})

test('dropping the video that waits behind a live-return spot keeps the spot', () => {
  const state = stateOf(1000)
  state.anchorAt = 11000
  state.anchorOffset = 40
  state.returnSpot = { video: video(3), startsAt: 1000, endsAt: 11000, resumeUuid: ids[0] }
  timeline.dropVideos(state, [ids[0]], 5000)
  const on = timeline.currentVod(state, 5000)
  assert.equal(on.spot.video.uuid, ids[3])
  assert.equal(on.video.uuid, ids[1])
  const after = timeline.currentVod(state, 11000)
  assert.equal(after.video.uuid, ids[1])
  assert.equal(after.offset, 0)
})

const detail = i => ({ uuid: ids[i], name: 'Video-' + i, duration: 180, state: { id: 1 },
  privacy: { id: 1 }, isLive: false, isLocal: true, publishedAt: `2026-10-0${9 - i}T00:00:00Z`,
  files: [], streamingPlaylists: [{
    playlistUrl: `https://video.example.org/static/streaming-playlists/hls/${ids[i]}/master.m3u8`,
    files: [{ fileUrl: `https://video.example.org/static/streaming-playlists/hls/${ids[i]}/720.mp4` }] }] })

async function run (broken, scenario) {
  const originalFetch = global.fetch
  const stored = {}
  const routes = {}
  const hooks = {}
  const heads = []
  global.fetch = async (url, options = {}) => {
    const req = new URL(String(url))
    if (options.method === 'HEAD') {
      heads.push(req)
      const bad = ids.findIndex(id => req.pathname.includes(id))
      return new Response(null, { status: broken.missingFiles?.has(bad) ? 404 : 200 })
    }
    const one = ids.findIndex(id => req.pathname === '/api/v1/videos/' + id)
    if (one >= 0) {
      if (broken.private?.has(one)) return new Response('no', { status: 401 })
      if (broken.apiError) return new Response('no', { status: 503 })
      return Response.json(detail(one))
    }
    const data = req.searchParams.get('isLive') === 'true' ? []
      : [0, 1, 2].filter(i => !broken.private?.has(i)).map(detail)
    return Response.json({ data })
  }
  const reply = () => {
    const res = { setHeader () {}, json (body) { this.result = body } }
    routes['/status']({}, res)
    return res.result
  }
  const until = async predicate => {
    for (let i = 0; i < 100; i++) {
      if (predicate(reply())) return reply()
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('timed out: ' + JSON.stringify(reply()))
  }
  try {
    const router = { get: (path, fn) => { routes[path] = fn }, post () {}, put () {}, delete () {} }
    await plugin.register({
      registerSetting () {}, registerHook: ({ target, handler }) => { hooks[target] = handler },
      getRouter: () => router,
      settingsManager: { getSettings: async () => ({ 'source-channels': 'channel-a' }), onSettingsChange () {} },
      storageManager: { getData: async key => stored[key], storeData: async (key, value) => { stored[key] = structuredClone(value) } },
      peertubeHelpers: { logger: { warn () {}, info () {} }, config: {
        getServerListeningConfig: () => ({ hostname: '0.0.0.0', port: 9000 }),
        getWebserverUrl: () => 'https://video.example.org' } }
    })
    hooks['action:application.listening']()
    await scenario({ until, hooks, heads })
  } finally {
    await plugin.unregister()
    global.fetch = originalFetch
  }
}

test('a video with missing media files is skipped and not re-added', async () => {
  await run({ missingFiles: new Set([0]) }, async ({ until, hooks, heads }) => {
    let result = await until(v => v.current?.uuid === ids[1])
    assert.ok(!result.upcoming.slice(0, 2).some(v => v.uuid === ids[0]))
    assert.ok(heads.length && heads.every(u => u.hostname === '127.0.0.1' && u.port === '9000'))
    hooks['action:api.video.updated']()
    await new Promise(resolve => setTimeout(resolve, 50))
    result = await until(v => v.current?.uuid === ids[1])
    assert.ok(!result.upcoming.slice(0, 2).some(v => v.uuid === ids[0]))
  })
})

test('a video that turns private on air gives way to the next one, and returns when public', async () => {
  const broken = { private: new Set() }
  await run(broken, async ({ until, hooks }) => {
    await until(v => v.current?.uuid === ids[0])
    broken.private.add(0)
    hooks['action:api.video.updated']()
    await until(v => v.current?.uuid === ids[1])
    broken.private.clear()
    hooks['action:api.video.updated']()
    await until(v => v.upcoming.some(u => u.uuid === ids[0]))
  })
})

test('a temporary API failure removes nothing', async () => {
  const broken = {}
  await run(broken, async ({ until, hooks }) => {
    await until(v => v.current?.uuid === ids[0])
    broken.apiError = true
    hooks['action:api.video.updated']()
    await new Promise(resolve => setTimeout(resolve, 50))
    const result = await until(v => v.current?.uuid === ids[0])
    assert.equal(result.upcoming[0].uuid, ids[1])
  })
})

const source = readFileSync(join(__dirname, '..', 'client', 'common-client-plugin.js'), 'utf8')
const loadClient = () => import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))

const frame = ({ errorBlock = 'none', fatal = false, time = 0, paused = false, ended = false } = {}) => ({
  document: {
    getElementById: id => ({ style: { display: id === 'error-block' ? errorBlock : 'none' } }),
    querySelector: () => fatal ? {} : null
  },
  videojsPlayer: { paused: () => paused, ended: () => ended, currentTime: () => time }
})

test('the player reports embed errors, fatal player errors and long stalls', async () => {
  const { playbackFailure } = await loadClient()
  assert.equal(playbackFailure(frame(), {}, 0), false)
  assert.equal(playbackFailure(frame({ errorBlock: 'flex' }), {}, 0), true)
  assert.equal(playbackFailure(frame({ fatal: true }), {}, 0), true)
  const stuck = {}
  assert.equal(playbackFailure(frame({ time: 5 }), stuck, 0), false)
  assert.equal(playbackFailure(frame({ time: 5 }), stuck, 15000), false)
  assert.equal(playbackFailure(frame({ time: 5 }), stuck, 25000), true)
  const paused = {}
  playbackFailure(frame({ paused: true }), paused, 0)
  assert.equal(playbackFailure(frame({ paused: true }), paused, 60000), false, 'paused or blocked autoplay')
})

test('the fallback is the next upcoming video that has not failed', async () => {
  const { chooseFallback } = await loadClient()
  const payload = { current: video(0), upcoming: [video(1), video(2), video(0)] }
  assert.equal(chooseFallback(payload, new Set([ids[0]])).uuid, ids[1])
  assert.equal(chooseFallback(payload, new Set([ids[0], ids[1]])).uuid, ids[2])
  assert.equal(chooseFallback(payload, new Set(ids)), null)
  assert.equal(chooseFallback(payload, new Set([ids[0]]), ids[1]).uuid, ids[2], 'after an ended fallback')
})
