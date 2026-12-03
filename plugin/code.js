// URL to Design — Figma main thread.
// Receives a captured layer tree from the UI and builds native Figma layers.

// ---------------------------------------------------------------- config
// Capture server used by the plugin. Change these to point at a deployed server.
var SERVER_URL = 'http://localhost:8787';
var API_KEY = ''; // set if the server is started with API_KEY

figma.showUI(__html__, { width: 360, height: 560, themeColors: true });
figma.ui.postMessage({ type: 'config', serverUrl: SERVER_URL, apiKey: API_KEY });

var SETTINGS_KEY = 'url-to-design-settings';

// ------------------------------------------------------------------ fonts
var fontIndex = null;          // lowercased family -> { family, styles: [] }
var loadedFonts = {};          // "family|style" -> true
var FALLBACK = { family: 'Inter', style: 'Regular' };
var GENERIC = {
  'sans-serif': ['Inter', 'Roboto', 'Arial'], 'system-ui': ['Inter', 'SF Pro Text', 'Roboto'], '-apple-system': ['SF Pro Text', 'Inter'],
  'blinkmacsystemfont': ['SF Pro Text', 'Inter'], 'ui-sans-serif': ['Inter'], 'segoe ui': ['Segoe UI', 'Inter'],
  'helvetica neue': ['Helvetica Neue', 'Helvetica', 'Inter'], 'helvetica': ['Helvetica', 'Inter'], 'arial': ['Arial', 'Inter'],
  'serif': ['Georgia', 'Times New Roman', 'Noto Serif', 'Merriweather'], 'ui-serif': ['Georgia', 'Noto Serif'],
  'monospace': ['Roboto Mono', 'Source Code Pro', 'Courier New'], 'ui-monospace': ['SF Mono', 'Roboto Mono', 'Source Code Pro'],
  'sfmono-regular': ['SF Mono', 'Roboto Mono'], 'menlo': ['Menlo', 'Roboto Mono'], 'consolas': ['Consolas', 'Roboto Mono']
};

function styleWeight(style) {
  var s = style.toLowerCase().replace(/[\s_-]/g, '');
  if (/thin|hairline/.test(s)) return 100;
  if (/extralight|ultralight/.test(s)) return 200;
  if (/light/.test(s)) return 300;
  if (/semibold|demibold/.test(s)) return 600;
  if (/extrabold|ultrabold/.test(s)) return 800;
  if (/black|heavy/.test(s)) return 900;
  if (/bold/.test(s)) return 700;
  if (/medium/.test(s)) return 500;
  return 400;
}
function isItalicStyle(style) { return /italic|oblique/i.test(style); }

function getFontIndex() {
  if (fontIndex) return Promise.resolve(fontIndex);
  return figma.listAvailableFontsAsync().then(function (fonts) {
    fontIndex = {};
    fonts.forEach(function (f) {
      var key = f.fontName.family.toLowerCase();
      if (!fontIndex[key]) fontIndex[key] = { family: f.fontName.family, styles: [] };
      fontIndex[key].styles.push(f.fontName.style);
    });
    return fontIndex;
  });
}

var resolveCache = {};
function resolveFont(style) {
  var key = style.families.join(',') + '|' + style.weight + '|' + style.italic;
  if (resolveCache[key]) return resolveCache[key];
  var candidates = [];
  style.families.forEach(function (f) {
    var l = f.toLowerCase();
    candidates.push(f);
    if (GENERIC[l]) candidates = candidates.concat(GENERIC[l]);
  });
  candidates.push('Inter');
  var result = FALLBACK;
  for (var i = 0; i < candidates.length; i++) {
    var entry = fontIndex[candidates[i].toLowerCase()];
    if (!entry) continue;
    var best = null, bestScore = Infinity;
    entry.styles.forEach(function (st) {
      var score = Math.abs(styleWeight(st) - style.weight) + (isItalicStyle(st) !== !!style.italic ? 1000 : 0);
      if (/condensed|expanded|narrow|wide|display|caption/i.test(st)) score += 50;
      if (score < bestScore) { bestScore = score; best = st; }
    });
    if (best) { result = { family: entry.family, style: best }; break; }
  }
  resolveCache[key] = result;
  return result;
}

function loadFont(fn) {
  var k = fn.family + '|' + fn.style;
  if (loadedFonts[k]) return loadedFonts[k];
  loadedFonts[k] = figma.loadFontAsync(fn).then(function () { return fn; }, function () {
    return figma.loadFontAsync(FALLBACK).then(function () { return FALLBACK; });
  });
  return loadedFonts[k];
}

// ------------------------------------------------------------------ paints
function rgb(c) { return { r: c.r, g: c.g, b: c.b }; }
function solid(c) { return { type: 'SOLID', color: rgb(c), opacity: c.a == null ? 1 : c.a }; }

function gradientPaint(g, w, h) {
  var stops = g.stops.map(function (s) { return { position: s.pos, color: { r: s.color.r, g: s.color.g, b: s.color.b, a: s.color.a } }; });
  w = Math.max(w || 1, 1); h = Math.max(h || 1, 1);
  if (g.gradient === 'radial') {
    // Figma radial: centre (0.5,0.5), radius 0.5 in gradient space. Map CSS centre/radii onto that.
    var geo = g.geo || { cx: 0.5, cy: 0.5, rx: 0.5, ry: 0.5 };
    var kx = 0.5 / geo.rx, ky = 0.5 / geo.ry;
    return { type: 'GRADIENT_RADIAL', gradientTransform: [[kx, 0, 0.5 - geo.cx * kx], [0, ky, 0.5 - geo.cy * ky]], gradientStops: stops };
  }
  if (g.gradient === 'conic') {
    // CSS conic starts at 12 o'clock; rotate so Figma's angular gradient starts there too.
    var cg = g.geo || { cx: 0.5, cy: 0.5 };
    var rot = (90 - (g.angle || 0)) * Math.PI / 180, co = Math.cos(rot), si = Math.sin(rot);
    var A = co, B = -si * h / w, C = si, D = co * h / w;
    return { type: 'GRADIENT_ANGULAR', gradientTransform: [[A, B, 0.5 - (A * cg.cx + B * cg.cy)], [C, D, 0.5 - (C * cg.cx + D * cg.cy)]], gradientStops: stops };
  }
  // Exact CSS linear-gradient geometry mapped into Figma's normalized gradient space.
  var t = g.angle * Math.PI / 180, sn = Math.sin(t), cs = Math.cos(t);
  var L = Math.abs(w * sn) + Math.abs(h * cs) || 1;
  var a = w * sn / L, b = -h * cs / L, c = w * cs / L, d = h * sn / L;
  return {
    type: 'GRADIENT_LINEAR',
    gradientTransform: [[a, b, 0.5 - 0.5 * (a + b)], [c, d, 0.5 - 0.5 * (c + d)]],
    gradientStops: stops
  };
}

var imageHashes = {};
function imageHashFor(src, assets) {
  if (imageHashes[src] !== undefined) return imageHashes[src];
  var a = assets[src], hash = null;
  if (a && a.bytes) {
    try { hash = figma.createImage(a.bytes).hash; } catch (e) { hash = null; }
  }
  imageHashes[src] = hash;
  return hash;
}

function toPaints(fills, w, h, assets) {
  var out = [];
  (fills || []).forEach(function (f) {
    if (f.type === 'SOLID') out.push(solid(f.color));
    else if (f.type === 'GRADIENT') out.push(gradientPaint(f, w, h));
    else if (f.type === 'IMAGE') {
      var hash = imageHashFor(f.src, assets);
      if (hash) out.push({ type: 'IMAGE', imageHash: hash, scaleMode: f.fit || 'FILL', scalingFactor: f.fit === 'TILE' ? (f.scale || 1) : undefined });
    }
  });
  out.forEach(function (p) { if (p.scalingFactor === undefined) delete p.scalingFactor; });
  return out;
}

function applyBorder(node, border) {
  if (!border) return;
  node.strokes = [solid(border.color)];
  node.strokeAlign = 'INSIDE';
  var w = border.weights;
  if (w[0] === w[1] && w[1] === w[2] && w[2] === w[3]) node.strokeWeight = w[0];
  else if ('strokeTopWeight' in node) {
    node.strokeTopWeight = w[0]; node.strokeRightWeight = w[1]; node.strokeBottomWeight = w[2]; node.strokeLeftWeight = w[3];
  } else node.strokeWeight = Math.max(w[0], w[1], w[2], w[3]);
  if (border.dashed) {
    var m = Math.max(w[0], w[1], w[2], w[3]) || 1;
    node.dashPattern = border.dotted ? [m, m] : [m * 3, m * 2];
  }
}

function applyRadius(node, r) {
  if (!r) return;
  if (r[0] === r[1] && r[1] === r[2] && r[2] === r[3]) node.cornerRadius = r[0];
  else { node.topLeftRadius = r[0]; node.topRightRadius = r[1]; node.bottomRightRadius = r[2]; node.bottomLeftRadius = r[3]; }
}

function shadowEffect(s) {
  return {
    type: s.inset ? 'INNER_SHADOW' : 'DROP_SHADOW', visible: true, blendMode: 'NORMAL',
    color: { r: s.color.r, g: s.color.g, b: s.color.b, a: s.color.a },
    offset: { x: s.x, y: s.y }, radius: Math.max(0, s.blur), spread: s.spread || 0
  };
}

// ------------------------------------------------------------------ builders
var progress = { done: 0, total: 1, lastPost: 0 };
function tick() {
  progress.done++;
  if (progress.done - progress.lastPost >= 150) {
    progress.lastPost = progress.done;
    figma.ui.postMessage({ type: 'progress', done: progress.done, total: progress.total });
    return new Promise(function (r) { setTimeout(r, 0); });
  }
  return null;
}
function countNodes(nodes) { var n = 0; (nodes || []).forEach(function (x) { n += 1 + countNodes(x.children); }); return n; }

function place(node, n, parentAbs) {
  node.x = n.x - parentAbs.x;
  node.y = n.y - parentAbs.y;
}

// CSS filter blur()/drop-shadow() → Figma effects (CSS blur is a std-dev; Figma's radius is ~2x)
function filterEffects(n) {
  var out = [];
  if (!n.filter) return out;
  (n.filter.shadows || []).forEach(function (s) { out.push(shadowEffect(s)); });
  if (n.filter.blur) out.push({ type: 'LAYER_BLUR', radius: n.filter.blur * 2, visible: true });
  return out;
}
function addEffects(node, n) {
  var fx = filterEffects(n);
  if (!fx.length || !('effects' in node)) return;
  try { node.effects = (node.effects || []).concat(fx); } catch (e) { /* unsupported on this node */ }
}

function buildFrame(n, parent, parentAbs, assets) {
  var f = figma.createFrame();
  f.name = n.name || 'frame';
  parent.appendChild(f);
  f.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
  place(f, n, parentAbs);
  f.fills = toPaints(n.fills, n.w, n.h, assets);
  f.clipsContent = !!n.clip;
  applyBorder(f, n.border);
  applyRadius(f, n.radius);
  var effects = (n.shadows || []).map(shadowEffect);
  if (n.blur) effects.push({ type: 'BACKGROUND_BLUR', radius: n.blur, visible: true });
  effects = effects.concat(filterEffects(n));
  if (effects.length) f.effects = effects;
  if (n.opacity != null && n.opacity < 1) f.opacity = n.opacity;
  if (n.blend) { try { f.blendMode = n.blend; } catch (e) { /* unsupported mode */ } }
  if (n.mask) buildMaskIcon(n, f, assets);
  if (n.alphaMask) {
    // CSS mask-image gradient → alpha mask under the frame's content (masks the siblings above it)
    var m = figma.createRectangle();
    m.name = 'mask';
    m.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
    m.fills = [gradientPaint(n.alphaMask, n.w, n.h)];
    f.insertChild(0, m);
    m.isMask = true;
  }
  return f;
}

// CSS mask-image icons: the icon shape (alpha) masks a fill of the element's background colour.
function buildMaskIcon(n, frame, assets) {
  var hash = imageHashFor(n.mask.src, assets);
  var tint = figma.createRectangle();
  frame.appendChild(tint);
  tint.name = 'color';
  tint.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
  tint.fills = toPaints(n.mask.fills, n.w, n.h, assets);
  if (!hash) return; // no mask image available: show the plain colour box
  var shape = figma.createRectangle();
  frame.appendChild(shape);
  shape.name = 'icon mask';
  shape.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
  shape.fills = [{ type: 'IMAGE', imageHash: hash, scaleMode: n.mask.fit || 'FIT' }];
  shape.isMask = true;
  var g = figma.group([shape, tint], frame); // mask must sit below what it masks
  g.name = 'icon';
}

function buildImage(n, parent, parentAbs, assets) {
  var a = assets[n.src];
  var node;
  if (a && a.svg) {
    try {
      node = figma.createNodeFromSvg(a.svg);
      parent.appendChild(node);
      node.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
      node.name = n.name;
      place(node, n, parentAbs);
      return node;
    } catch (e) { node = null; }
  }
  node = figma.createRectangle();
  parent.appendChild(node);
  node.name = n.name || 'image';
  node.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
  place(node, n, parentAbs);
  var hash = imageHashFor(n.src, assets);
  if (!hash && n.fallbackSrc) hash = imageHashFor(n.fallbackSrc, assets);
  if (hash) node.fills = [{ type: 'IMAGE', imageHash: hash, scaleMode: n.fit || 'FILL' }];
  else { node.fills = [{ type: 'SOLID', color: { r: 0.9, g: 0.9, b: 0.92 } }]; node.name = 'missing image: ' + String(n.src).slice(0, 60); }
  applyRadius(node, n.radius);
  applyBorder(node, n.border);
  if (n.opacity != null && n.opacity < 1) node.opacity = n.opacity;
  return node;
}

function buildSvg(n, parent, parentAbs) {
  try {
    var node = figma.createNodeFromSvg(n.svg);
    parent.appendChild(node);
    node.name = n.name || 'svg';
    node.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
    if ('clipsContent' in node) node.clipsContent = true; // SVG viewport clips its content
    place(node, n, parentAbs);
    if (n.opacity != null && n.opacity < 1) node.opacity = n.opacity;
    return node;
  } catch (e) {
    var r = figma.createRectangle();
    parent.appendChild(r);
    r.name = 'svg (unsupported)';
    r.resize(Math.max(n.w, 0.01), Math.max(n.h, 0.01));
    place(r, n, parentAbs);
    r.fills = [];
    return r;
  }
}

function textPaints(st, w, h) {
  if (st.fill) return [gradientPaint(st.fill, w, h)];
  return st.color ? [solid(st.color)] : [];
}

// A substitute font can be wider than the page's font. For text that must not wrap
// (single lines, or text with the browser's own line breaks), tighten letter spacing just
// enough to keep the original width, so it doesn't run into neighbouring layers.
function fitWidth(t, n, runs) {
  if (!(n.hardBreaks || (n.lines <= 1 && !n.clipWidth))) return;
  t.textAutoResize = 'WIDTH_AND_HEIGHT';
  var target = n.w + 1;
  if (t.width <= target * 1.01) return;
  var lines = t.characters.split('\n'), longest = 0;
  lines.forEach(function (l) { longest = Math.max(longest, l.length); });
  if (longest < 2) return;
  var delta = (target - t.width) / longest;
  var i = 0;
  runs.forEach(function (r) {
    var end = i + r.text.length;
    if (end > i) {
      var size = Math.max(1, r.style.size), cur = r.style.letterSpacing || 0;
      var next = Math.max(cur + delta, cur - size * 0.12); // never squeeze more than 12% of the size
      t.setRangeLetterSpacing(i, end, { unit: 'PIXELS', value: next });
    }
    i = end;
  });
}

function buildText(n, parent, parentAbs) {
  var runs = n.runs;
  var fontNames = runs.map(function (r) { return resolveFont(r.style); });
  return Promise.all(fontNames.map(loadFont)).then(function (loaded) {
    var t = figma.createText();
    parent.appendChild(t);
    t.fontName = loaded[0];
    var chars = runs.map(function (r) { return r.text; }).join('');
    t.characters = chars;
    t.name = n.name || chars.slice(0, 40);
    var i = 0;
    runs.forEach(function (r, idx) {
      var end = i + r.text.length;
      if (end <= i) return;
      var st = r.style;
      t.setRangeFontName(i, end, loaded[idx]);
      t.setRangeFontSize(i, end, Math.max(1, st.size));
      t.setRangeFills(i, end, textPaints(st, n.w, n.h));
      if (st.letterSpacing) t.setRangeLetterSpacing(i, end, { unit: 'PIXELS', value: st.letterSpacing });
      t.setRangeLineHeight(i, end, st.lineHeight ? { unit: 'PIXELS', value: st.lineHeight } : { unit: 'AUTO' });
      if (st.decoration && st.decoration !== 'NONE') t.setRangeTextDecoration(i, end, st.decoration);
      if (st.href && /^https?:/.test(st.href)) { try { t.setRangeHyperlink(i, end, { type: 'URL', value: st.href }); } catch (e) { /* ignore */ } }
      i = end;
    });
    var first = runs[0].style;
    if (first.shadow) t.effects = [shadowEffect({ x: first.shadow.x, y: first.shadow.y, blur: first.shadow.blur, color: first.shadow.color })];

    fitWidth(t, n, runs);
    if (n.hardBreaks) {
      // browser's own line breaks are in the text: don't wrap, keep alignment within the box
      t.textAlignHorizontal = n.align === 'JUSTIFIED' ? 'LEFT' : (n.align || 'LEFT');
      t.textAutoResize = 'WIDTH_AND_HEIGHT';
      var hx = n.x;
      if (n.align === 'CENTER') hx = n.x + (n.w - t.width) / 2;
      else if (n.align === 'RIGHT') hx = n.x + n.w - t.width;
      t.x = hx - parentAbs.x;
      t.y = n.y - parentAbs.y;
    } else if (n.lines <= 1 && !n.clipWidth) {
      t.textAutoResize = 'WIDTH_AND_HEIGHT';
      var x = n.x;
      if (n.align === 'CENTER') x = n.x + (n.w - t.width) / 2;
      else if (n.align === 'RIGHT') x = n.x + n.w - t.width;
      t.x = x - parentAbs.x;
      t.y = n.y + (n.h - t.height) / 2 - parentAbs.y;
    } else {
      // small slack so slightly wider Figma font metrics don't re-wrap lines
      var slack = n.clipWidth ? 0 : Math.max(2, n.w * 0.02);
      t.textAlignHorizontal = n.align || 'LEFT';
      t.resize(Math.max(1, n.w + slack), Math.max(1, n.h));
      t.textAutoResize = n.clipWidth ? 'NONE' : 'HEIGHT';
      if (n.clipWidth) { try { t.textTruncation = 'ENDING'; t.maxLines = 1; } catch (e) { /* older API */ } }
      var dx = n.align === 'CENTER' ? slack / 2 : (n.align === 'RIGHT' ? slack : 0);
      t.x = n.x - dx - parentAbs.x;
      t.y = n.y - parentAbs.y;
    }
    return t;
  });
}

// Apply a CSS transform (captured untransformed + matrix) as real Figma scale/rotation.
function applyTransform(node, n, parentAbs) {
  var m = n.xf;
  if (!m || !node) return;
  var sx = Math.sqrt(m.a * m.a + m.b * m.b), sy = Math.sqrt(m.c * m.c + m.d * m.d);
  if (!(sx > 1e-4) || !(sy > 1e-4)) { node.visible = false; return; }
  try {
    if (Math.abs(sx - sy) < 0.01) {
      if (Math.abs(sx - 1) > 0.001 && 'rescale' in node) node.rescale(sx);
    } else if ('resize' in node) {
      node.resize(Math.max(0.01, n.w * sx), Math.max(0.01, n.h * sy));
    }
  } catch (e) { /* keep unscaled */ }
  var X = n.x - parentAbs.x, Y = n.y - parentAbs.y;
  var tx = X + m.ox + m.a * -m.ox + m.c * -m.oy + m.e;
  var ty = Y + m.oy + m.b * -m.ox + m.d * -m.oy + m.f;
  try {
    node.relativeTransform = [[m.a / sx, m.c / sy, tx], [m.b / sx, m.d / sy, ty]];
  } catch (e) { node.x = tx; node.y = ty; }
}

function buildNode(n, parent, parentAbs, assets) {
  var p;
  if (n.kind === 'frame') {
    var f = buildFrame(n, parent, parentAbs, assets);
    var t0 = tick();
    return Promise.resolve(t0)
      .then(function () { return buildChildren(n.children, f, n, assets); })
      .then(function () { applyTransform(f, n, parentAbs); });
  }
  if (n.kind === 'text') p = buildText(n, parent, parentAbs);
  else if (n.kind === 'image') p = Promise.resolve(buildImage(n, parent, parentAbs, assets)).then(function (nd) { if (nd) addEffects(nd, n); return nd; });
  else if (n.kind === 'svg') p = Promise.resolve(buildSvg(n, parent, parentAbs)).then(function (nd) { if (nd) addEffects(nd, n); return nd; });
  else p = Promise.resolve();
  return p.then(function (node) { applyTransform(node, n, parentAbs); return tick(); });
}

function buildChildren(children, parent, parentAbs, assets) {
  var i = 0;
  function next() {
    if (!children || i >= children.length) return Promise.resolve();
    var c = children[i++];
    return buildNode(c, parent, parentAbs, assets).catch(function (e) {
      console.warn('url-to-design: skipped node', c.kind, c.name, e && e.message);
    }).then(next);
  }
  return next();
}

function nextFreeX() {
  var maxX = null;
  figma.currentPage.children.forEach(function (c) {
    var r = c.x + c.width;
    if (maxX === null || r > maxX) maxX = r;
  });
  return maxX === null ? 0 : maxX + 200;
}

function buildCapture(msg) {
  var tree = msg.tree, assets = msg.assets;
  imageHashes = {};
  progress = { done: 0, total: countNodes(tree.nodes), lastPost: 0 };
  return getFontIndex().then(function () {
    var host = '';
    try { host = tree.url.replace(/^https?:\/\//, '').replace(/\/$/, ''); } catch (e) { host = 'page'; }
    var root = figma.createFrame();
    root.name = host + ' — ' + tree.width + 'px';
    root.resize(tree.width, Math.max(1, tree.height));
    root.x = msg.x != null ? msg.x : nextFreeX();
    root.y = msg.y != null ? msg.y : 0;
    root.fills = [solid(tree.background)];
    root.clipsContent = true;
    figma.currentPage.appendChild(root);

    if (msg.screenshot) {
      try {
        var shot = figma.createRectangle();
        root.appendChild(shot);
        shot.name = 'Reference screenshot';
        shot.resize(tree.width, Math.max(1, tree.height));
        shot.fills = [{ type: 'IMAGE', imageHash: figma.createImage(msg.screenshot).hash, scaleMode: 'FILL' }];
        shot.visible = false;
        shot.locked = true;
      } catch (e) { /* screenshot too large */ }
    }
    return buildChildren(tree.nodes, root, { x: 0, y: 0 }, assets).then(function () { return root; });
  });
}

// ------------------------------------------------------------------ messages
var built = [];
figma.ui.onmessage = function (msg) {
  if (msg.type === 'load-settings') {
    figma.clientStorage.getAsync(SETTINGS_KEY).then(function (s) { figma.ui.postMessage({ type: 'settings', settings: s || {} }); });
  } else if (msg.type === 'save-settings') {
    figma.clientStorage.setAsync(SETTINGS_KEY, msg.settings);
  } else if (msg.type === 'begin-batch') {
    built = [];
  } else if (msg.type === 'build') {
    var x = built.length ? built[built.length - 1].x + built[built.length - 1].width + 120 : undefined;
    var y = built.length ? built[0].y : undefined;
    msg.x = x; msg.y = y;
    buildCapture(msg).then(function (root) {
      built.push(root);
      figma.currentPage.selection = built.slice();
      figma.viewport.scrollAndZoomIntoView(built);
      figma.ui.postMessage({ type: 'built', name: root.name, nodes: progress.done });
    }).catch(function (e) {
      figma.ui.postMessage({ type: 'error', message: 'Could not build layers: ' + (e && e.message ? e.message : e) });
    });
  } else if (msg.type === 'notify') {
    figma.notify(msg.message, { error: !!msg.error });
  } else if (msg.type === 'resize') {
    figma.ui.resize(360, msg.height);
  }
};
