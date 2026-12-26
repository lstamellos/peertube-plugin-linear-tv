'use strict'

// The standalone embed is a bare document. Give it the instance's look: the
// administrator's custom CSS and theme colours and, when it sits inside a page
// of the same PeerTube (homepage tag), whatever that page currently uses,
// including changes made by the theme or by custom JavaScript.
const THEME_COLOURS = {
  primaryColor: ['--primary', '--mainColor'],
  onPrimaryColor: ['--on-primary'],
  foregroundColor: ['--fg'],
  backgroundColor: ['--bg'],
  backgroundSecondaryColor: ['--bg-secondary'],
  inputBorderRadius: ['--input-border-radius']
}

function configVariables (config) {
  const custom = config?.theme?.customization || {}
  return Object.entries(THEME_COLOURS).flatMap(([key, names]) => {
    const value = String(custom[key] || '').trim()
    return value && !/[;{}<>]/.test(value) ? names.map(name => [name, value]) : []
  })
}

async function applyInstanceStyles (doc, fetcher) {
  try {
    const response = await fetcher('/api/v1/config')
    if (!response.ok) return
    const config = await response.json()
    const defaults = configVariables(config)
    const css = String(config?.instance?.customizations?.css || '')
    const style = doc.createElement('style')
    // Theme colours first, so that the custom CSS can override them.
    style.textContent = (defaults.length
      ? ':root{' + defaults.map(([name, value]) => name + ':' + value).join(';') + '}\n'
      : '') + css
    doc.head.appendChild(style)
  } catch { /* The built-in look remains. */ }
}

// Font files declared by the parent page, with URLs made absolute.
function fontFaces (doc) {
  const rules = []
  const visit = (list, base) => {
    for (const rule of Array.from(list || [])) {
      if (/^\s*@font-face/i.test(rule.cssText || '')) {
        rules.push(rule.cssText.replace(/url\((["']?)(?!data:|https?:|\/\/)([^"')]+)\1\)/gi,
          (_, quote, url) => 'url("' + new URL(url, base).href + '")'))
      } else if (rule.styleSheet) {
        try { visit(rule.styleSheet.cssRules, rule.styleSheet.href || base) } catch { /* cross-origin */ }
      } else if (rule.cssRules) visit(rule.cssRules, base)
    }
  }
  for (const sheet of Array.from(doc.styleSheets || [])) {
    try { visit(sheet.cssRules, sheet.href || doc.baseURI) } catch { /* cross-origin */ }
  }
  return rules.join('\n')
}

function mirrorParentTheme (win) {
  let fonts = null
  let lastFonts = ''
  return function sync () {
    let parentDoc, computed, root
    try {
      if (!win.parent || win.parent === win || win.parent.location.origin !== win.location.origin) return false
      parentDoc = win.parent.document
      computed = win.parent.getComputedStyle(parentDoc.body)
      root = win.parent.getComputedStyle(parentDoc.documentElement)
    } catch { return false } // External parent: keep the instance defaults.
    const doc = win.document
    const body = doc.body
    const mode = parentDoc.documentElement.getAttribute('data-bs-theme')
    if (mode) doc.documentElement.setAttribute('data-bs-theme', mode)
    else doc.documentElement.removeAttribute('data-bs-theme')
    for (const source of [root, computed]) {
      for (const name of Array.from(source)) {
        if (name.startsWith('--')) body.style.setProperty(name, source.getPropertyValue(name))
      }
    }
    body.style.setProperty('font-family', computed.fontFamily)
    body.style.setProperty('color', computed.color)
    const background = [computed.backgroundColor, root.backgroundColor]
      .find(value => value && value !== 'transparent' && value !== 'rgba(0, 0, 0, 0)')
    if (background) body.style.setProperty('background-color', background)
    const heading = parentDoc.querySelector('h1, h2')
    if (heading) {
      const style = win.parent.getComputedStyle(heading)
      body.style.setProperty('--lt-heading-font', style.fontFamily)
    }
    const found = fontFaces(parentDoc)
    if (found !== lastFonts) {
      lastFonts = found
      if (!fonts) fonts = doc.head.appendChild(doc.createElement('style'))
      fonts.textContent = found
    }
    return true
  }
}

function installEmbedTheme (win = window) {
  void applyInstanceStyles(win.document, url => win.fetch(url))
  const sync = mirrorParentTheme(win)
  if (sync()) win.setInterval(sync, 3000) // Follow light/dark and theme switches.
}

export { installEmbedTheme, mirrorParentTheme, applyInstanceStyles, configVariables, fontFaces }
