'use strict'

// PeerTube only permits its built-in custom markup tags on the homepage.
// The supported peertube-container is a safe carrier for our data-* marker.
// Width the embed is designed at; narrower containers scale it down proportionally.
const REFERENCE_WIDTH = 1100
const HOMEPAGE_SELECTOR = 'peertube-container[data-linear-tv="true"]'

function stableEmbedPath (routerBase) {
  if (typeof routerBase !== 'string' || !routerBase.startsWith('/') || routerBase.startsWith('//')) {
    throw new Error('Expected a local PeerTube plugin route')
  }
  return routerBase.replace(/\/+$/, '')
    .replace(/\/\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?=\/router$)/i, '') + '/embed'
}

// Optional data-height="600" (or "600px"): fixed iframe height, 200-4000px.
// Invalid or missing values keep the automatic height.
function parseFixedHeight (value) {
  const match = /^\s*(\d{3,4})(?:px)?\s*$/i.exec(String(value ?? ''))
  if (!match) return null
  const height = Number(match[1])
  return height >= 200 && height <= 4000 ? height : null
}

// Reuse the standalone embed: no second scheduler, video player or chat instance.
// Scan added elements as the PeerTube SPA constructs and replaces homepage content.
function installHomepageMarkup ({ routerBase, doc = document, win = window }) {
  const embedPath = stableEmbedPath(routerBase)
  const frames = new Set()
  const fixedFrames = new WeakSet()
  const fixers = new Set()

  function mount (tag) {
    if (tag.dataset.linearTvMounted === 'true') return
    let mountedBox = null
    const frame = doc.createElement('iframe')
    frame.src = embedPath
    frame.title = 'Linear TV'
    frame.loading = 'lazy'
    frame.scrolling = 'no'
    frame.allow = 'autoplay; fullscreen; picture-in-picture'
    frame.allowFullscreen = true
    const fixedHeight = parseFixedHeight(tag.dataset.height)
    frame.style.cssText = `display:block;width:100%;height:${fixedHeight ?? 850}px;border:0;overflow:hidden`
    if (fixedHeight) {
      fixedFrames.add(frame)
      // Proportional mode: lay the embed out at its reference width and height,
      // then scale the whole picture down to the width of the homepage container.
      frame.style.width = REFERENCE_WIDTH + 'px'
      frame.style.maxWidth = 'none'
      frame.style.transformOrigin = '0 0'
      const box = doc.createElement('div')
      box.style.cssText = `display:block;width:100%;position:relative;overflow:hidden;height:${fixedHeight}px`
      box.appendChild?.(frame)
      const fit = () => {
        const width = box.clientWidth || box.getBoundingClientRect?.().width || 0
        if (!width) return
        const scale = Math.min(1, width / REFERENCE_WIDTH)
        frame.style.transform = scale < 1 ? `scale(${scale})` : ''
        box.style.height = Math.round(fixedHeight * scale) + 'px'
      }
      fixers.add(fit)
      if (win.ResizeObserver) new win.ResizeObserver(fit).observe(box)
      win.addEventListener('resize', fit)
      fit()
      mountedBox = box
    }
    frame.addEventListener('load', () => {
      frame.contentWindow?.postMessage({ type: 'linear-tv:request-size' }, win.location.origin)
    })

    tag.replaceChildren(mountedBox ?? frame)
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
        if (fixedFrames.has(frame)) break
        frame.style.height = height + 'px'
        break
      }
    }
  }
  win.addEventListener('message', receiveSize)

  return {
    disconnect () {
      observer.disconnect()
      win.removeEventListener('message', receiveSize)
      frames.clear()
      for (const fit of fixers) win.removeEventListener('resize', fit)
      fixers.clear()
    }
  }
}

function register ({ peertubeHelpers }) {
  const mount = () => installHomepageMarkup({ routerBase: peertubeHelpers.getBaseRouterRoute() })
  if (document.body) mount()
  else document.addEventListener('DOMContentLoaded', mount, { once: true })
}

export { register, stableEmbedPath, parseFixedHeight, installHomepageMarkup }
