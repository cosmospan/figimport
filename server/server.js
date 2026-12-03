// URL → Figma capture server.
// Renders a URL in headless Chromium, serializes the DOM into a layer tree,
// fetches/normalizes image assets, and returns JSON the Figma plugin can build.
'use strict';

const http = require('http');
const dns = require('dns').promises;
const net = require('net');
const { chromium } = require('playwright');
const sharp = require('sharp');
const serializePage = require('./serializer');

const SERVER_VERSION = '2026.12.03-8';
const PORT = Number(process.env.PORT || 8787);
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_HOSTS === '1';
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 2);
const NAV_TIMEOUT = Number(process.env.NAV_TIMEOUT_MS || 30000);
const MAX_ASSET_BYTES = 15 * 1024 * 1024;
const MAX_IMAGE_DIM = 4096; // Figma's image size limit
const API_KEY = process.env.API_KEY || ''; // optional shared secret
const CHROME_PATH = process.env.CHROME_PATH || undefined;

// ---------------------------------------------------------------- SSRF guard
function isPrivateIp(ip) {
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80')) return true;
    const m = l.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return m ? isPrivateIp(m[1]) : false;
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 127 || a === 10 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw httpError(400, 'Invalid URL'); }
  if (!/^https?:$/.test(u.protocol)) throw httpError(400, 'Only http(s) URLs are supported');
  if (u.username || u.password) throw httpError(400, 'URLs with credentials are not allowed');
  if (ALLOW_PRIVATE) return u;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw httpError(400, 'Private hosts are not allowed');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => { throw httpError(400, 'Could not resolve host'); });
  if (addrs.some((a) => isPrivateIp(a.address))) throw httpError(400, 'Private hosts are not allowed');
  return u;
}
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

// ---------------------------------------------------------------- browser pool
let browserPromise = null;
function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      executablePath: CHROME_PATH,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none', '--hide-scrollbars'],
    }).then((b) => { b.on('disconnected', () => { browserPromise = null; }); return b; });
  }
  return browserPromise;
}
let active = 0; const queue = [];
function acquire() { return new Promise((res) => { if (active < MAX_CONCURRENT) { active++; res(); } else queue.push(res); }); }
function release() { const next = queue.shift(); if (next) next(); else active--; }

// ---------------------------------------------------------------- assets
async function normalizeImage(buf, contentType) {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  const head = buf.slice(0, 256).toString('utf8').trimStart();
  if (type === 'image/svg+xml' || head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    // keep the vector for <img>, plus a raster for CSS background fills
    let data = null;
    try {
      const r = await sharp(buf, { density: 144 }).resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
      data = r.toString('base64');
    } catch { /* unrenderable svg */ }
    return { kind: 'svg', svg: buf.toString('utf8'), data };
  }
  let img = sharp(buf, { animated: false, limitInputPixels: 268402689 });
  const meta = await img.metadata();
  const passthrough = (meta.format === 'png' || meta.format === 'jpeg' || meta.format === 'gif') &&
    (meta.width || 0) <= MAX_IMAGE_DIM && (meta.height || 0) <= MAX_IMAGE_DIM;
  if (passthrough) return { kind: 'image', data: buf.toString('base64'), width: meta.width, height: meta.height };
  img = img.resize({ width: MAX_IMAGE_DIM, height: MAX_IMAGE_DIM, fit: 'inside', withoutEnlargement: true });
  const out = meta.hasAlpha ? await img.png().toBuffer({ resolveWithObject: true }) : await img.jpeg({ quality: 88 }).toBuffer({ resolveWithObject: true });
  return { kind: 'image', data: out.data.toString('base64'), width: out.info.width, height: out.info.height };
}

// 'tile:WxH:p|s:<url>' and 'px:WxH:p|s:<url>' → fetch <url>, scale to 2x the rendered size
// (nearest-neighbour for pixel art, 'p'), so Figma shows crisp tiles/sprites at the right size.
async function fetchScaledAsset(ctx, key, cache) {
  const m = key.match(/^(tile|px):(\d+)x(\d+):([ps]):(.*)$/s);
  if (!m) return null;
  const [, , w, h, mode, url] = m;
  const base = await fetchAsset(ctx, url, cache);
  if (!base) return null;
  const src = base.data ? Buffer.from(base.data, 'base64') : (base.svg ? Buffer.from(base.svg) : null);
  if (!src || !+w || !+h) return base.data ? { kind: 'image', data: base.data } : null;
  const W = Math.min(MAX_IMAGE_DIM, Math.max(1, Math.round(+w * 2)));
  const H = Math.min(MAX_IMAGE_DIM, Math.max(1, Math.round(+h * 2)));
  try {
    const input = base.svg ? Buffer.from(base.svg) : src;
    const out = await sharp(input, base.svg ? { density: 288 } : {})
      .resize(W, H, { fit: 'fill', kernel: mode === 'p' ? 'nearest' : 'lanczos3' }).png().toBuffer();
    return { kind: 'image', data: out.toString('base64'), width: W, height: H };
  } catch { return base.data ? { kind: 'image', data: base.data } : null; }
}

async function fetchAsset(ctx, url, cache) {
  if (/^(tile|px):\d+x\d+:[ps]:/.test(url)) return fetchScaledAsset(ctx, url, cache);
  try {
    if (url.startsWith('data:')) {
      const m = url.match(/^data:([^;,]*)(;base64)?,(.*)$/s);
      if (!m) return null;
      const buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
      return await normalizeImage(buf, m[1]);
    }
    if (cache.has(url)) {
      const c = cache.get(url);
      return await normalizeImage(c.body, c.type);
    }
    await assertPublicUrl(url);
    const res = await ctx.request.get(url, { timeout: 10000, maxRedirects: 3 });
    if (!res.ok()) return null;
    const body = await res.body();
    if (body.length > MAX_ASSET_BYTES) return null;
    return await normalizeImage(body, res.headers()['content-type']);
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------- capture
async function autoScroll(page) {
  await page.evaluate(async () => {
    document.querySelectorAll('img[loading="lazy"]').forEach((i) => { i.loading = 'eager'; });
    const step = Math.max(200, window.innerHeight * 0.8);
    const max = Math.min(document.documentElement.scrollHeight, 30000);
    for (let y = 0; y < max; y += step) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); }
    window.scrollTo(0, 0);
    await new Promise((r) => setTimeout(r, 250));
  });
}

function findRasterNode(nodes, rid) {
  for (const n of nodes || []) {
    if (n.src === rid) return n;
    const hit = findRasterNode(n.children, rid);
    if (hit) return hit;
  }
  return null;
}

// ---------------------------------------------------------------- iframes
function findFrameNode(nodes, id) {
  for (const n of nodes || []) {
    if (n.frame && n.frame.id === id) return n;
    const hit = findFrameNode(n.children, id);
    if (hit) return hit;
  }
  return null;
}

// Serialize every child frame (same- or cross-origin) and splice it into its placeholder.
async function captureChildFrames(parentFrame, parentNodes, tree, serOpts, state) {
  for (const child of parentFrame.childFrames()) {
    if (state.count >= 25) return;
    try {
      const handle = await child.frameElement();
      const id = await handle.getAttribute('data-h2f-frame');
      const holder = id && findFrameNode(parentNodes, id);
      if (!holder) continue;
      state.count++;
      const sub = await child.evaluate(serializePage, {
        ...serOpts, offsetX: holder.frame.x, offsetY: holder.frame.y, maxNodes: Math.max(200, 8000 - tree.nodeCount),
      });
      holder.children = (holder.children || []).concat(sub.nodes);
      if (sub.explicitBackground && !(holder.fills || []).length) holder.fills = [{ type: 'SOLID', color: sub.background }];
      holder.name = 'iframe ' + (sub.title || child.url()).slice(0, 60);
      tree.nodeCount += sub.nodeCount;
      sub.assets.forEach((a) => { if (!tree.assets.includes(a)) tree.assets.push(a); });
      sub.fonts.forEach((f) => { if (!tree.fonts.includes(f)) tree.fonts.push(f); });
      await captureChildFrames(child, sub.nodes, tree, serOpts, state);
    } catch (e) { /* detached or blocked frame: leave the placeholder */ }
  }
}

// ---------------------------------------------------------------- logged-in pages
// Accepts a Cookie header string ("a=1; b=2") or a JSON export (array of {name,value,domain,path,...}).
function parseCookies(input, target) {
  if (!input) return [];
  const raw = String(input).trim();
  if (raw.startsWith('[')) {
    let arr;
    try { arr = JSON.parse(raw); } catch { throw httpError(400, 'Cookies JSON is not valid'); }
    return arr.filter((c) => c && c.name).map((c) => {
      const out = { name: String(c.name), value: String(c.value ?? ''), path: c.path || '/' };
      if (c.domain) out.domain = c.domain; else out.url = target.origin;
      if (out.domain && out.path == null) out.path = '/';
      if (c.secure != null) out.secure = !!c.secure;
      if (c.httpOnly != null) out.httpOnly = !!c.httpOnly;
      const ss = String(c.sameSite || '').toLowerCase();
      if (ss === 'lax' || ss === 'strict' || ss === 'none') out.sameSite = ss[0].toUpperCase() + ss.slice(1);
      if (out.sameSite === 'None') out.secure = true;
      return out;
    });
  }
  return raw.replace(/^cookie:\s*/i, '').split(';').map((p) => p.trim()).filter(Boolean).map((p) => {
    const i = p.indexOf('=');
    return { name: i < 0 ? p : p.slice(0, i).trim(), value: i < 0 ? '' : p.slice(i + 1).trim(), url: target.origin };
  }).filter((c) => c.name);
}

async function capture({ url, width = 1440, height = 900, screenshot = false, waitMs = 2500, theme = 'light', cookies = '', localStorage: ls = null, hide = [], reveal = true }) {
  const target = await assertPublicUrl(url);
  hide = (Array.isArray(hide) ? hide : String(hide || '').split(/[\n,]/)).map((s) => String(s).trim()).filter(Boolean).slice(0, 50);
  const cookieList = parseCookies(cookies, target);
  let lsEntries = null;
  if (ls) {
    try { lsEntries = typeof ls === 'string' ? JSON.parse(ls) : ls; } catch { throw httpError(400, 'Local storage must be a JSON object'); }
    if (!lsEntries || typeof lsEntries !== 'object' || Array.isArray(lsEntries)) throw httpError(400, 'Local storage must be a JSON object');
  }
  width = Math.max(320, Math.min(3840, Number(width) || 1440));
  height = Math.max(480, Math.min(2400, Number(height) || 900));
  const browser = await getBrowser();
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme === 'dark' ? 'dark' : 'light',
    userAgent: width < 768
      ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
      : undefined,
    isMobile: width < 768,
    hasTouch: width < 768,
  });
  // Block navigation/subrequests to private networks from inside the page too.
  if (!ALLOW_PRIVATE) {
    await ctx.route('**/*', async (route) => {
      const u = route.request().url();
      if (u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
      try { await assertPublicUrl(u); return route.continue(); } catch { return route.abort('blockedbyclient'); }
    });
  }
  if (cookieList.length) {
    try { await ctx.addCookies(cookieList); } catch (e) { await ctx.close(); throw httpError(400, 'Could not set cookies: ' + e.message.split('\n')[0]); }
  }
  if (lsEntries) {
    // only written for the target's own origin, never for third-party frames
    await ctx.addInitScript(({ origin, entries }) => {
      if (location.origin !== origin) return;
      for (const [k, v] of Object.entries(entries)) { try { localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); } catch (e) {} }
    }, { origin: target.origin, entries: lsEntries });
  }
  if (reveal !== false) {
    // Scroll-reveal content (fade-ins, drawers, counters) only animates while on screen.
    // Report every observed element as visible so the page renders its "revealed" state.
    // Capped, so infinite-scroll sentinels can't load pages forever.
    await ctx.addInitScript(() => {
      const NativeIO = window.IntersectionObserver;
      if (!NativeIO) return;
      let budget = 600;
      class AlwaysVisibleObserver {
        constructor(cb, opts) {
          // Only viewport observers (scroll-reveal) are faked. Observers with their own root
          // (e.g. a nav measuring which items fit) must get real answers, or layouts break.
          if (opts && opts.root && opts.root !== document && opts.root !== document.documentElement) return new NativeIO(cb, opts);
          this.cb = cb; this.els = new Set();
        }
        observe(el) {
          if (!el || this.els.has(el)) return;
          this.els.add(el);
          if (budget-- <= 0) return;
          setTimeout(() => {
            if (!this.els.has(el)) return;
            const r = el.getBoundingClientRect();
            const root = { x: 0, y: 0, top: 0, left: 0, width: innerWidth, height: innerHeight, right: innerWidth, bottom: innerHeight };
            try { this.cb([{ target: el, isIntersecting: true, intersectionRatio: 1, boundingClientRect: r, intersectionRect: r, rootBounds: root, time: performance.now() }], this); } catch (e) { /* page callback error */ }
          }, 0);
        }
        unobserve(el) { this.els.delete(el); }
        disconnect() { this.els.clear(); }
        takeRecords() { return []; }
      }
      window.IntersectionObserver = AlwaysVisibleObserver;
    });
  }
  const responseCache = new Map();
  const page = await ctx.newPage();
  page.on('response', async (res) => {
    try {
      const type = res.headers()['content-type'] || '';
      if (res.request().resourceType() === 'image' && res.ok() && type.startsWith('image/')) {
        const body = await res.body();
        if (body.length <= MAX_ASSET_BYTES) responseCache.set(res.url(), { body, type });
      }
    } catch { /* body unavailable */ }
  });
  try {
    await page.goto(target.href, { waitUntil: 'load', timeout: NAV_TIMEOUT });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await autoScroll(page);
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => document.fonts && document.fonts.ready).catch(() => {});
    // give reveal sequences time to play, then jump finite CSS animations/transitions to their end
    if (waitMs) await page.waitForTimeout(Math.min(8000, waitMs));
    await page.evaluate(() => {
      for (const a of document.getAnimations ? document.getAnimations() : []) {
        try {
          // Only time-based, running, finite animations (fade-ins, slide-ins). Scroll/view-driven
          // animations encode scroll position (finishing them = "scrolled to the bottom"), and
          // paused or infinite ones have no meaningful end state.
          const tl = a.timeline;
          const timeBased = !tl || (typeof DocumentTimeline !== 'undefined' && tl instanceof DocumentTimeline);
          const it = a.effect && a.effect.getComputedTiming().iterations;
          if (timeBased && a.playState === 'running' && it !== Infinity && a.playbackRate > 0) a.finish();
        } catch (e) { /* not finishable */ }
      }
    }).catch(() => {});
    await page.waitForTimeout(150);

    const serOpts = { hide };
    const tree = await page.evaluate(serializePage, { ...serOpts, maxNodes: 8000 });
    await captureChildFrames(page.mainFrame(), tree.nodes, tree, serOpts, { count: 0 });

    const assets = {};
    // pixel snapshots for canvas/video/embed elements (WebGL etc. can't be read from JS)
    const rasterIds = tree.assets.filter((a) => a.startsWith('raster:')).slice(0, 40);
    for (const rid of rasterIds) {
      try {
        let handle = null;
        for (const fr of page.frames()) { handle = await fr.$(`[data-h2f-raster="${rid}"]`); if (handle) break; }
        if (!handle) continue;
        // Hide everything except this element so overlapping text/nav isn't baked into the image.
        const frame = await handle.ownerFrame();
        // Element screenshots scroll clipped containers to reveal the element; remember every
        // scroll position on the way up so the page can be put back exactly as it was.
        await frame.evaluate((id) => {
          const el = document.querySelector(`[data-h2f-raster="${id}"]`);
          const saved = [];
          for (let e = el && el.parentElement; e; e = e.parentElement) saved.push([e, e.scrollLeft, e.scrollTop]);
          saved.push([null, window.scrollX, window.scrollY]);
          window.__h2fScroll = saved;
        }, rid);
        await frame.evaluate((id) => {
          const st = document.createElement('style');
          st.id = '__h2f_isolate';
          st.textContent = 'html,body{background:transparent!important}' +
            'body *{visibility:hidden!important}' +
            `[data-h2f-raster="${id}"],[data-h2f-raster="${id}"] *{visibility:visible!important}`;
          document.head.appendChild(st);
        }, rid);
        // Clip to the part of the element that's actually on the page (elements can extend past the
        // page edge); then move the node to that box so the image isn't stretched.
        const node = findRasterNode(tree.nodes, rid);
        let png, clip = null;
        if (node) {
          const pw = tree.width, ph = tree.height;
          const x0 = Math.max(0, node.x), y0 = Math.max(0, node.y);
          const x1 = Math.min(pw, node.x + node.w), y1 = Math.min(ph, node.y + node.h);
          if (x1 - x0 >= 1 && y1 - y0 >= 1) clip = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
        }
        try {
          png = clip && frame === page.mainFrame()
            ? await page.screenshot({ type: 'png', fullPage: true, clip, animations: 'disabled', omitBackground: true, timeout: 8000 })
            : await handle.screenshot({ type: 'png', animations: 'disabled', omitBackground: true, timeout: 5000 });
          if (clip && frame === page.mainFrame()) { node.x = clip.x; node.y = clip.y; node.w = clip.width; node.h = clip.height; }
        } finally {
          await frame.evaluate(() => {
            const st = document.getElementById('__h2f_isolate'); if (st) st.remove();
            (window.__h2fScroll || []).forEach(([e, l, t]) => { if (e) { e.scrollLeft = l; e.scrollTop = t; } else window.scrollTo(l, t); });
          });
        }
        assets[rid] = await normalizeImage(png, 'image/png');
      } catch { /* fall back to toDataURL / poster */ }
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    const urls = tree.assets.filter((a) => !a.startsWith('raster:')).slice(0, 400);
    for (let i = 0; i < urls.length; i += 8) {
      const batch = urls.slice(i, i + 8);
      const results = await Promise.all(batch.map((u) => fetchAsset(ctx, u, responseCache)));
      batch.forEach((u, j) => { if (results[j]) assets[u] = results[j]; });
    }
    tree.assets = assets;

    if (screenshot) {
      const shot = await page.screenshot({ fullPage: true, type: 'jpeg', quality: 75 });
      const n = await normalizeImage(shot, 'image/jpeg');
      tree.screenshot = n.data;
    }
    return tree;
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- http
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {});
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true, version: SERVER_VERSION, active, queued: queue.length });
  if (req.method !== 'POST' || path !== '/capture') return send(res, 404, { error: 'Not found' });
  if (API_KEY && req.headers['x-api-key'] !== API_KEY) return send(res, 401, { error: 'Invalid API key' });
  let raw = '';
  req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { return send(res, 400, { error: 'Invalid JSON' }); }
    await acquire();
    const t0 = Date.now();
    try {
      const tree = await capture(body);
      tree.ms = Date.now() - t0;
      tree.serverVersion = SERVER_VERSION;
      // Debug aid: the layout of the last import (no image data) next to this file.
      try {
        const slim = JSON.stringify({ ...tree, assets: Object.keys(tree.assets), screenshot: undefined }, null, 1);
        require('fs').writeFileSync(require('path').join(__dirname, 'last-capture.json'), slim);
      } catch (e) { /* read-only folder */ }
      console.log(`[capture] ${body.url} @${body.width} → ${tree.nodeCount} nodes, ${Object.keys(tree.assets).length} assets, ${tree.ms}ms`);
      send(res, 200, tree);
    } catch (e) {
      console.warn(`[capture] ${body.url} failed: ${e.message}`);
      send(res, e.status || 500, { error: e.status ? e.message : 'Capture failed: ' + e.message.split('\n')[0] });
    } finally { release(); }
  });
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`URL→Figma capture server ${SERVER_VERSION} on http://localhost:${PORT}`));
}
module.exports = { capture, server };
