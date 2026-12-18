# Embedding Linear TV on another website

## Embed inside the PeerTube instance homepage

The PeerTube custom homepage editor accepts built-in custom tags, not arbitrary plugin-defined element names. Paste this sanitizer-safe tag into the instance's homepage markup:

```html
<peertube-container data-linear-tv="true"></peertube-container>
```

When the homepage is displayed, the Linear TV client plugin recognizes the `data-linear-tv` marker and replaces the container contents with the responsive, same-origin Linear TV iframe. It includes the video, optional persistent chat and EPG; height adjusts automatically using validated `postMessage` events. It also survives PeerTube SPA navigation and plugin upgrades. No external embed origins or custom scripts are needed.

### Proportional size (`data-height`)

By default the height adjusts automatically. Add `data-height` (200–4000, `600` or `600px`) to switch to proportional mode:

```html
<peertube-container data-linear-tv="true" data-height="700"></peertube-container>
```

The widget is laid out at a reference size of 1100 px width by `data-height` px height. When the homepage container is narrower than 1100 px, the whole widget (video, chat, programme list) is scaled down proportionally to the container width, so nothing is cropped. Automatic resizing is disabled in this mode. Invalid values are ignored (automatic height).

Get the exact snippet using **Watch → Embed → PeerTube homepage tag → Copy tag**. This works on the plugin's PeerTube 8.2+ target without patching PeerTube core.


The **Embed / Ενσωμάτωση** button appears **only for logged-in PeerTube administrators on the native Watch page** (`/p/tv`); it does **not** appear to visitors, regular users, moderators or inside embedded TV pages. It generates a ready-to-paste iframe **and** optional automatic-height script. The embed itself remains publicly viewable, subject to the instance's configured framing restrictions. It derives the public PeerTube origin automatically and uses a stable embed URL that survives plugin version upgrades. Use **Copy code** to copy the complete snippet; without clipboard permission, select the code manually. If the receiving CMS removes scripts, the iframe still displays with a fixed height.

The public standalone document is:

```
https://your-peertube.example/plugins/linear-tv/router/embed
```

Its HTML, video player, optional chat and upcoming EPG come from **your own PeerTube instance**. The page has no outer PeerTube navigation and shares the same scheduler as `/p/tv`.

## Allow the parent origin

In **Administration → Plugins → Linear TV → Settings**, set **Allowed external embed origins** to the websites that may embed the page, for example:

```text
https://www.example.org, https://news.example.net:8443
```

Entries must be complete HTTP(S) **origins** without a path, search string, fragment, wildcard or credentials. Separate multiple entries with commas, spaces or semicolons. Maximum 20. Without entries, only same-origin framing is allowed.

Linear TV sets a `Content-Security-Policy: frame-ancestors 'self' ...` header on its embed route. It removes an app-level `X-Frame-Options` header, but external reverse proxies may still inject their own restrictions. Review final response headers in browser developer tools. The parent website's CSP may also need `frame-src` or `child-src` permitting the PeerTube origin.

## Basic iframe

```html
<iframe
  id="linear-tv-frame"
  src="https://your-peertube.example/plugins/linear-tv/router/embed"
  title="Linear TV"
  scrolling="no"
  style="display:block;width:100%;height:850px;border:0;overflow:hidden"
  allow="autoplay; fullscreen; picture-in-picture"
  allowfullscreen>
</iframe>
```

The upcoming programme list and chat scroll **inside their panels**, not the entire embed. Use a fixed height if the parent site does not allow JavaScript.

## Optional automatic height adjustment

Place this script on the **parent website**, changing `peerTubeOrigin` to the exact PeerTube origin. The iframe emits height changes only to the origins configured by the instance administrator. The parent must verify both event origin **and** source window:

```html
<script>
(() => {
  const frame = document.getElementById('linear-tv-frame')
  const peerTubeOrigin = 'https://your-peertube.example'

  window.addEventListener('message', event => {
    if (event.origin !== peerTubeOrigin ||
        event.source !== frame.contentWindow ||
        event.data?.type !== 'linear-tv:resize') return
    const height = Number(event.data.height)
    if (Number.isFinite(height) && height >= 200 && height <= 4000) {
      frame.style.height = `${height}px`
    }
  })

  frame.addEventListener('load', () => {
    frame.contentWindow.postMessage({ type: 'linear-tv:request-size' }, peerTubeOrigin)
  })
})()
</script>
```

The iframe uses strictly targeted `postMessage` origins, not `*`, and never rebuilds playback to resize. For a CMS that strips scripts from content blocks, install the listener in a theme/script module. Browser policies against third-party cookies may affect authenticated chat use inside cross-site embeds.

## Live chat and light/dark themes

The optional fixed chat room requires `peertube-plugin-livechat` and a configured **Permanent chat anchor video UUID**. The same chat room stays open across video and live transitions.

For consistent light/dark colors, configure the Live Chat plugin's **ConverseJS theme** as **PeerTube** and its **Automatic color detection** setting as enabled. Linear TV passes Live Chat's supported `_ac_*` color values when creating the chat iframe and, on theme changes, updates its CSS variables **without replacing the iframe or reconnecting to the chat** (checked on the normal five-second programme timer).

- **Native Watch page:** chat follows the selected PeerTube theme.
- **PeerTube homepage tag:** its same-origin TV iframe inherits the homepage's selected theme for the chat.
- **External iframe:** standalone TV and its chat follow the visitor's operating-system light/dark preference, **not necessarily the external site's custom theme**.

These colors only apply to Live Chat's PeerTube ConverseJS theme. The chat iframe is hosted by the same PeerTube instance as Linear TV; this does **not** grant cross-origin access to the embedding website.
