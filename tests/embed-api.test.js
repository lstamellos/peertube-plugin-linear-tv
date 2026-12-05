'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { existsSync, readFileSync } = require('node:fs')
const { join, isAbsolute } = require('node:path')
const plugin = require('../main')

const root = join(__dirname, '..')
const client = readFileSync(join(root, 'client/common-client-plugin.js'), 'utf8')

// Package managers hoist @peertube/embed-api out of the plugin directory, so a
// staticDirs path under the plugin's own node_modules is a 404 in production.
test('the embed API SDK is resolved by Node, not by a path inside the plugin folder', async () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  for (const dir of Object.values(pkg.staticDirs)) assert.doesNotMatch(dir, /node_modules/)

  const routes = {}
  try {
    await plugin.register({
      registerSetting () {}, registerHook () {},
      getRouter: () => ({ get: (route, handler) => { routes[route] = handler },
        post () {}, put () {}, delete () {} }),
      storageManager: {}, settingsManager: { onSettingsChange () {} },
      peertubeHelpers: { logger: { warn () {} } }
    })
    let sent
    routes['/embed-api/player.min.js']({}, { sendFile (path) { sent = path } })
    assert.ok(isAbsolute(sent) && existsSync(sent), 'route serves an existing file')
    assert.equal(sent, require.resolve('@peertube/embed-api/build/player.min.js'))
  } finally { await plugin.unregister() }
})

test('the client loads the SDK from the plugin router without a double slash', () => {
  assert.match(client, /script\.src = routerBase\.replace\(\/\\\/\+\$\/, ''\) \+ '\/embed-api\/player\.min\.js'/)
})
