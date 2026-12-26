'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { renderEmbedPage } = require('../lib/embed')

const source = readFileSync(join(__dirname, '..', 'client', 'embed-theme.js'), 'utf8')
const load = () => import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))

test('the embed document accepts the instance custom CSS selectors', () => {
  const html = renderEmbedPage({ routerBase: '/plugins/linear-tv/router', staticBase: '/plugins/linear-tv/static' })
  assert.match(html, /<body id="custom-css" class="lt-embed-document">/)
})

test('instance theme colours and custom CSS are added to the embed', async () => {
  const { applyInstanceStyles } = await load()
  const added = []
  const doc = { createElement: () => ({}), head: { appendChild: node => added.push(node) } }
  await applyInstanceStyles(doc, async url => {
    assert.equal(url, '/api/v1/config')
    return Response.json({ theme: { customization: { primaryColor: '#028f99', foregroundColor: null, backgroundColor: 'x;}' } },
      instance: { customizations: { css: 'body#custom-css { font-family: Cera }' } } })
  })
  assert.equal(added[0].textContent,
    ':root{--primary:#028f99;--mainColor:#028f99}\nbody#custom-css { font-family: Cera }')
})

test('a same-origin parent page passes on its fonts, colours and variables', async () => {
  const { mirrorParentTheme } = await load()
  const style = (vars, extra) => Object.assign(Object.keys(vars), extra, { getPropertyValue: name => vars[name] })
  const parentDoc = {
    baseURI: 'https://v.example/',
    body: {}, documentElement: { getAttribute: () => 'dark' },
    querySelector: () => null,
    styleSheets: [{ href: 'https://v.example/client/styles.css',
      cssRules: [{ cssText: '@font-face { src: url("fonts/a.woff2"); }' }, { cssText: 'a { color: red }' }] }]
  }
  const props = {}
  const added = []
  const attributes = {}
  const win = {
    location: { origin: 'https://v.example' },
    parent: { location: { origin: 'https://v.example' }, document: parentDoc,
      getComputedStyle: el => el === parentDoc.body
        ? style({ '--primary': '#028f99' }, { fontFamily: 'Cera GR', color: 'rgb(1, 1, 1)', backgroundColor: 'rgba(0, 0, 0, 0)' })
        : style({}, { backgroundColor: 'rgb(9, 9, 9)' }) },
    document: {
      body: { style: { setProperty: (name, value) => { props[name] = value } } },
      documentElement: { setAttribute: (name, value) => { attributes[name] = value }, removeAttribute () {} },
      head: { appendChild: node => { added.push(node); return node } },
      createElement: () => ({})
    }
  }
  assert.equal(mirrorParentTheme(win)(), true)
  assert.deepEqual(props, { '--primary': '#028f99', 'font-family': 'Cera GR', color: 'rgb(1, 1, 1)', 'background-color': 'rgb(9, 9, 9)' })
  assert.equal(attributes['data-bs-theme'], 'dark')
  assert.equal(added[0].textContent, '@font-face { src: url("https://v.example/client/fonts/a.woff2"); }')
  assert.equal(mirrorParentTheme({ ...win, parent: { location: { origin: 'https://other.example' } } })(), false)
})
