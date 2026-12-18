'use strict'

// PeerTube only permits its built-in custom markup tags on the homepage.
// The supported peertube-container is a safe carrier for our data-* marker.
const HOMEPAGE_SELECTOR = 'peertube-container[data-linear-tv="true"]'

function stableEmbedPath (routerBase) {
  if (typeof routerBase !== 'string' || !routerBase.startsWith('/') || routerBase.startsWith('//')) {
    throw new Error('Expected a local PeerTube plugin route')
  }
  return routerBase.replace(/\/+$/, '')
    .replace(/\/\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?=\/router$)/i, '') + '/embed'
}

// Optional data-height="600" (or "600px"): the widget is laid out at a fixed
// reference width and scaled down proportionally (never up) so that it fits both
// the available width and this height, 200-4000px. Invalid or missing values
// keep the automatic, responsive height.
const REFERENCE_WIDTH = 1200

function parseFixedHeight (value) {
  const match = /^\s*(\d{3,4})(?:px)?\s*$/i.exec(String(value ?? ''))
  if (!match) return null
  const height = Number(match[1])
  return height >= 200 && height <= 4000 ? height : null
}

function fitScale ({ hostWidth, naturalHeight, boxHeight, referenceWidth = REFERENCE_WIDTH }) {
  const scale = Math.min(1, hostWidth / referenceWidth, boxHeight / naturalHeight)
  return Number.isFinite(scale) && scale > 0 ? scale : 1
}

// Reuse the standalone embed: no second scheduler, video player or chat instance.
// Scan added elements as the PeerTube SPA constructs and replaces homepage content.
function installHomepageMarkup ({ routerBase, doc = document, win = window }) {
  const embedPath = stableEmbedPath(routerBase)
  const frames = new Set()
  const fixedFrames = new Map()

  function layoutFixed (frame) {
    const state = fixedFrames.get(frame)
    const hostWidth = state?.wrapper.clientWidth
    if (!hostWidth) return
    const scale = fitScale({ hostWidth, naturalHeight: state.naturalHeight, boxHeight: state.boxHeight })
    frame.style.height = state.naturalHeight + 'px'
    frame.style.transform = `scale(${scale})`
    frame.style.left = Math.max(0, (hostWidth - REFERENCE_WIDTH * scale) / 2) + 'px'
    state.wrapper.style.height = Math.ceil(state.naturalHeight * scale) + 'px'
  }

  function mount (tag) {
    if (tag.dataset.linearTvMounted === 'true') return
    const frame = doc.createElement('iframe')
    frame.src = embedPath
    frame.title = 'Linear TV'
    frame.loading = 'lazy'
    frame.scrolling = 'no'
    frame.allow = 'autoplay; fullscreen; picture-in-picture'
    frame.allowFullscreen = true
    const fixedHeight = parseFixedHeight(tag.dataset.height)
    frame.style.cssText = 'display:block;width:100%;height:850px;border:0;overflow:hidden'
    frame.addEventListener('load', () => {
      frame.contentWindow?.postMessage({ type: 'linear-tv:request-size' }, win.location.origin)
    })

    if (fixedHeight) {
      const wrapper = doc.createElement('div')
      wrapper.style.cssText = 'position:relative;width:100%;overflow:hidden'
      const state = { wrapper, boxHeight: fixedHeight, naturalHeight: 850 }
      frame.style.cssText = `position:absolute;top:0;left:0;display:block;width:${REFERENCE_WIDTH}px;` +
        'height:850px;border:0;overflow:hidden;transform-origin:0 0'
      wrapper.replaceChildren(frame)
      fixedFrames.set(frame, state)
      tag.replaceChildren(wrapper)
      layoutFixed(frame)
      if (typeof win.ResizeObserver === 'function') new win.ResizeObserver(() => layoutFixed(frame)).observe(wrapper)
    } else tag.replaceChildren(frame)
    tag.style.display = 'block'
    tag.style.width = '100%'
    tag.dataset.linearTvMounted = 'true'
    frames.add(frame)
  }

  function inspect (node) {
    if (node.nodeType !== 1) return
    if (node.matches?.(HOMEPAGE_SELECTOR)) mount(node)
    node.querySelectorAll?.(HOMEPAGE_SELECTOR).forEach(mount)
  }

  inspect(doc.documentElement)
  const observer = new win.MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) inspect(node)
    }
    for (const frame of frames) {
      if (!frame.isConnected) frames.delete(frame)
    }
  })
  observer.observe(doc.body, { childList: true, subtree: true })

  const receiveSize = event => {
    if (event.origin !== win.location.origin || event.data?.type !== 'linear-tv:resize') return
    const height = Number(event.data.height)
    if (!Number.isFinite(height) || height < 200 || height > 4000) return
    for (const frame of frames) {
      if (frame.isConnected && frame.contentWindow === event.source) {
        const state = fixedFrames.get(frame)
        if (state) {
          state.naturalHeight = height
          layoutFixed(frame)
        } else frame.style.height = height + 'px'
        break
      }
    }
  }
  const relayout = () => { for (const frame of fixedFrames.keys()) layoutFixed(frame) }
  win.addEventListener('message', receiveSize)
  win.addEventListener('resize', relayout)

  return {
    disconnect () {
      observer.disconnect()
      win.removeEventListener('message', receiveSize)
      win.removeEventListener('resize', relayout)
      fixedFrames.clear()
      frames.clear()
    }
  }
}

function register ({ peertubeHelpers }) {
  const mount = () => installHomepageMarkup({ routerBase: peertubeHelpers.getBaseRouterRoute() })
  if (document.body) mount()
  else document.addEventListener('DOMContentLoaded', mount, { once: true })
}

export { register, stableEmbedPath, parseFixedHeight, fitScale, installHomepageMarkup }
