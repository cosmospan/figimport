# URL to Design: a Figma plugin

Paste a URL inside Figma and get the page back as editable Figma layers: frames, text with mixed styles, images, vectors, gradients, borders, shadows and links. You don't need a Chrome extension.

## How it works

```
Figma plugin UI ──POST /capture {url,width}──▶ capture server (headless Chrome)
                                               │ 1. load page, scroll to trigger lazy images
                                               │ 2. run serializer.js inside the page
                                               │ 3. fetch + normalize images (webp/avif → png, ≤4096px)
Figma main thread ◀── layer tree + images ─────┘
  builds frames / text / images / SVGs, matches fonts to those installed in Figma
```

Browser-extension importers capture the live DOM in your own browser and hand the result to Figma through the clipboard. This plugin moves the capture step onto a small server running headless Chrome, so everything happens from inside Figma: no extension to install.

## 1. Run the capture server

**macOS, one click:** double-click `start-server.command`. It checks for Node.js, installs dependencies on first run, reuses your installed Google Chrome, and starts the server on `http://localhost:8787`. Leave the window open while you use the plugin.

**Manually:**

```bash
cd server
npm install            # also downloads Chromium via Playwright
npm start              # http://localhost:8787
```

Or with Docker:

```bash
docker build -t url-to-figma server
docker run -p 8787:8787 url-to-figma
```

Environment variables:

| Var | Default | Purpose |
|---|---|---|
| `PORT` | 8787 | Port the server listens on |
| `API_KEY` | (none) | If set, requests must send `X-Api-Key`; put the same value in `API_KEY` in `plugin/ui.html` |
| `MAX_CONCURRENT` | 2 | Pages rendered at the same time |
| `ALLOW_PRIVATE_HOSTS` | off | Set to `1` to capture localhost or intranet URLs. Keep it off on public deployments: the SSRF guard blocks private IPs |
| `CHROME_PATH` | (bundled) | Use a system Chrome instead of Playwright's bundled Chromium |

To share the plugin with your team, deploy the server anywhere that runs Docker (Fly.io, Render, Cloud Run, a VM) and set `API_KEY`.

## 2. Load the plugin in Figma

1. Open the Figma desktop app. Go to **Plugins → Development → Import plugin from manifest…** and pick `plugin/manifest.json`.
2. Run **URL to Design**, paste a URL, choose one or more viewports, and click **Import to Figma**.
3. The plugin talks to `http://localhost:8787`. To use a deployed server instead, change `SERVER_URL` (and `API_KEY`, if the server sets one) at the top of the script in `plugin/ui.html`.

If you pick several viewports, the frames are placed side by side. The optional reference screenshot is added as a hidden, locked layer inside each frame, for comparing against the original.

## Page options (in the plugin)

- **Hide elements**: CSS selectors to remove before capture, such as `#cookie-banner, .intercom-launcher`.
- **Cookies (pages behind a login)**: while logged in, copy cookies from your browser's DevTools (Application → Cookies, or the `Cookie` request header in the Network tab). Paste either `name=value; name2=value2` or a JSON cookie export. They're sent only to your capture server for that one import and are never saved.
- **Local storage**: for apps that keep their login token in localStorage, paste a JSON object such as `{"token":"…"}`. It's written only for the target site's origin.

## What gets captured

- Frames with fills (solid, linear/radial/conic gradients, background images), borders (including dashed and per-side), corner radii, shadows, background blur, opacity and clipping
- Text with mixed styles in one layer (bold, italic, sizes, colors), letter spacing, line height, underline, links, and gradient-clipped text
- Images (webp/avif converted, oversized ones scaled to 4096px), inline SVG and SVG images as editable vectors, canvas, and video posters
- `::before` / `::after` pseudo-elements, which become real layers
- CSS transforms (`transform`, `rotate`, `scale`), which become real Figma rotation and scale
- iframes, including cross-origin ones (up to 25 per page), captured on the server and placed inside their frame
- Shadow DOM (open roots and slots)
- Several viewports at once, plus light or dark mode

## Real-site test results

Each site was opened in a real browser at 1280px wide. The plugin's own capture and build code ran on the live page, and the rebuilt layers were overlaid on the original to compare:

| Site | Layers | Visible text captured | Result |
|---|---|---|---|
| news.ycombinator.com | 205 | 99.8% | Near pixel-identical; only tiny upvote GIFs differ |
| en.wikipedia.org/wiki/Figma | 955 | 99.3% | Matches after fixes for generic fonts, hidden menus and CSS-mask icons |
| tailwindcss.com | 999 | 99.6% | Visually identical (code blocks, logos, oklch colours) |
| github.com/features/copilot | 653 | 99% | Identical; the hero `<video>` is captured by the server's snapshot |
| stripe.com | 774 | all visible text | Layout matches; WebGL hero now snapshotted; see limits below |

Bugs found and fixed during these tests: text inside `visibility:hidden` and `opacity:0` menus, the generic `sans-serif`/`system-ui` fonts resolving to the wrong face (now detects the font actually used), CSS `mask-image` icons, low-alpha `oklch`/`oklab` colours shifting hue, WebGL/video content (now pixel snapshots), and SVGs styled from CSS (geometry, `<text>` fonts).

## What can't match 100%

- **Fonts not installed in Figma.** Figma can only use fonts on your machine or your team's library. Install the site's fonts for an exact match.
- **OpenType stylistic sets** (e.g. `font-feature-settings: "ss01"`) and font smoothing: the Figma plugin API can't set them.
- **Live content**, such as carousels, tickers and animations, is captured at a single moment.
- **Skew and 3D transforms**, and non-uniform scale on containers.
- **Complex SVG masks and filters** depend on what Figma's own SVG importer supports.
- Pages that only render after a click or hover show their initial state.
- Very large pages are capped at 8,000 layers.
