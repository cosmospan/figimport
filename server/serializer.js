/**
 * Page-side DOM serializer.
 *
 * Runs INSIDE the rendered page (via Playwright page.evaluate). Must be fully
 * self-contained: no references to anything outside this function.
 *
 * Output: { version, url, title, width, height, background, root: Node, assets: {url: true}, fonts: {family: true} }
 *
 * Node shapes (all coordinates are absolute page pixels):
 *   { kind:'frame', name, x,y,w,h, fills, strokes, radius, effects, opacity, clip, children }
 *   { kind:'text',  name, x,y,w,h, lines, align, runs:[{text, style}] }
 *   { kind:'image', name, x,y,w,h, src, fit, radius, opacity }
 *   { kind:'svg',   name, x,y,w,h, svg, opacity }
 */
module.exports = function serializePage(opts) {
  opts = opts || {};
  var MAX_NODES = opts.maxNodes || 8000;
  var nodeCount = 0;
  var assets = {};
  var fonts = {};
  // offsetX/Y: where this document's viewport sits on the final page (used for iframes)
  var sx = window.scrollX + (opts.offsetX || 0), sy = window.scrollY + (opts.offsetY || 0);
  var de = document.documentElement, body = document.body || de;
  var frameSeq = opts.frameSeqStart || 0;

  // ---------- hide user-selected elements (cookie banners, chat widgets…) ----------
  (opts.hide || []).forEach(function (sel) {
    try {
      document.querySelectorAll(sel).forEach(function (e) {
        e.setAttribute('data-h2f-ignore', '');
        if (e.style) e.style.setProperty('display', 'none', 'important'); // also gone from the reference screenshot
      });
    } catch (e) { /* bad selector */ }
  });

  // ---------- turn ::before / ::after into real elements so they can be measured ----------
  function cssContentText(content) {
    if (!content || content === 'none' || content === 'normal') return null;
    var out = '', ok = false, re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(open-quote|close-quote)|attr\(([^)]+)\)|(url\([^)]*\))|(counters?\([^)]*\))/g, m;
    while ((m = re.exec(content))) {
      ok = true;
      var s = m[1] != null ? m[1] : m[2];
      if (s != null) out += s.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, function (_, h, c) { return h ? String.fromCodePoint(parseInt(h, 16)) : c; });
      else if (m[3]) out += m[3] === 'open-quote' ? '“' : '”';
      else if (m[5]) return { url: m[5].replace(/^url\(["']?|["']?\)$/g, '') };
    }
    return ok ? { text: out } : null;
  }
  function materializePseudos(root) {
    var all = root.querySelectorAll('*');
    var hostIdx = 0, rules = [], todo = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (/^(IMG|INPUT|TEXTAREA|SELECT|BR|HR|IFRAME|VIDEO|CANVAS|svg|SVG)$/.test(el.tagName) || el instanceof SVGElement) continue;
      ['::before', '::after'].forEach(function (pseudo) {
        var pcs = getComputedStyle(el, pseudo);
        if (pcs.display === 'none') return;
        var c = cssContentText(pcs.content);
        if (!c) return;
        todo.push({ el: el, pseudo: pseudo, pcs: pcs, c: c });
      });
      if (el.shadowRoot) materializePseudos(el.shadowRoot);
    }
    // copy styles first (reads), then mutate (writes) to avoid layout thrash
    var made = todo.map(function (t) {
      var style = '';
      for (var k = 0; k < t.pcs.length; k++) {
        var p = t.pcs[k];
        if (p === 'content' || /^(transition|animation)/.test(p)) continue;
        style += p + ':' + t.pcs.getPropertyValue(p) + ';';
      }
      return { t: t, style: style };
    });
    made.forEach(function (mm) {
      var t = mm.t, span;
      if (t.c.url) { span = document.createElement('img'); span.src = t.c.url; }
      else { span = document.createElement('span'); span.textContent = t.c.text; }
      span.setAttribute('style', mm.style + 'transition:none !important;animation:none !important;');
      span.setAttribute('data-h2f-pseudo', t.pseudo);
      var id = t.el.getAttribute('data-h2f-host') || String(++hostIdx) + '-' + Math.random().toString(36).slice(2, 7);
      t.el.setAttribute('data-h2f-host', id);
      rules.push('[data-h2f-host="' + id + '"]' + t.pseudo + '{content:none!important;display:none!important}');
      if (t.pseudo === '::before') t.el.insertBefore(span, t.el.firstChild); else t.el.appendChild(span);
    });
    if (rules.length) {
      var st = document.createElement('style');
      st.textContent = rules.join('\n');
      (root.head || root.documentElement || root).appendChild(st);
    }
  }
  if (opts.pseudos !== false) { try { materializePseudos(document); } catch (e) { /* best effort */ } }
  var pageW = window.innerWidth;
  var pageH = Math.max(de.scrollHeight, body.scrollHeight, de.offsetHeight, window.innerHeight);

  // ---------- colour parsing (handles oklch/lab/color() via canvas) ----------
  var cvs = document.createElement('canvas');
  cvs.width = cvs.height = 1;
  var ctx = cvs.getContext('2d', { willReadFrequently: true });
  var colorCache = {};
  function parseColor(str) {
    if (!str || str === 'transparent' || str === 'none') return null;
    if (colorCache[str] !== undefined) return colorCache[str];
    var out = null;
    if (window.CSS && CSS.supports && !CSS.supports('color', str)) { colorCache[str] = null; return null; }
    var m = str.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
    if (m) {
      var a = m[4] === undefined ? 1 : (m[4].slice(-1) === '%' ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
      out = { r: +m[1] / 255, g: +m[2] / 255, b: +m[3] / 255, a: a };
    } else {
      // Modern syntaxes (oklch, oklab, lab, color(), color-mix results). Split off the alpha
      // and resolve the colour opaque, so low alpha doesn't destroy precision (hue shifts).
      var alpha = 1, opaque = str;
      var fm = str.match(/^([a-z-]+)\((.*)\)$/i);
      if (fm) {
        var inner = fm[2], slash = inner.lastIndexOf('/');
        if (slash > -1 && inner.indexOf(')', slash) === -1) {
          var av = inner.slice(slash + 1).trim();
          alpha = av.slice(-1) === '%' ? parseFloat(av) / 100 : parseFloat(av);
          if (isNaN(alpha)) alpha = 1;
          opaque = fm[1] + '(' + inner.slice(0, slash).trim() + ')';
        }
        var srgb = opaque.match(/^color\(srgb\s+([-\d.e]+)\s+([-\d.e]+)\s+([-\d.e]+)\)$/i);
        if (srgb) out = { r: +srgb[1], g: +srgb[2], b: +srgb[3], a: alpha };
      }
      if (!out) {
        try {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = '#000';
          ctx.fillStyle = opaque;
          ctx.fillRect(0, 0, 1, 1);
          var d = ctx.getImageData(0, 0, 1, 1).data;
          if (d[3] > 0) out = { r: d[0] / d[3], g: d[1] / d[3], b: d[2] / d[3], a: (d[3] / 255) * alpha };
        } catch (e) { out = null; }
      }
      if (out) { out.r = Math.max(0, Math.min(1, out.r)); out.g = Math.max(0, Math.min(1, out.g)); out.b = Math.max(0, Math.min(1, out.b)); }
    }
    if (out && out.a <= 0.001) out = null;
    colorCache[str] = out;
    return out;
  }

  // split on commas not inside parentheses
  function splitTop(str, sep) {
    sep = sep || ',';
    var parts = [], depth = 0, cur = '';
    for (var i = 0; i < str.length; i++) {
      var c = str[i];
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (c === sep && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += c;
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }
  function splitSpaces(str) { return splitTop(str, ' ').filter(Boolean); }
  function px(v) { var n = parseFloat(v); return isNaN(n) ? 0 : n; }

  // ---------- gradients ----------
  var SIDE_ANGLES = { 'to top': 0, 'to right': 90, 'to bottom': 180, 'to left': 270, 'to top right': 45, 'to right top': 45, 'to bottom right': 135, 'to right bottom': 135, 'to bottom left': 225, 'to left bottom': 225, 'to top left': 315, 'to left top': 315 };
  // Browsers interpolate gradients with premultiplied alpha; Figma doesn't. A stop like
  // `transparent` (= transparent BLACK) would turn fades grey in Figma, so give transparent
  // stops their neighbours' colour and add samples where alpha changes between colours.
  function normalizeStops(stops) {
    var out = [];
    for (var i = 0; i < stops.length; i++) {
      var s = stops[i], c = s.color;
      if (c.a > 0.002) { out.push(s); continue; }
      var prev = null, next = null;
      for (var p = i - 1; p >= 0; p--) if (stops[p].color.a > 0.002) { prev = stops[p].color; break; }
      for (var q = i + 1; q < stops.length; q++) if (stops[q].color.a > 0.002) { next = stops[q].color; break; }
      if (prev) out.push({ pos: s.pos, color: { r: prev.r, g: prev.g, b: prev.b, a: 0 } });
      if (next && (!prev || prev.r !== next.r || prev.g !== next.g || prev.b !== next.b)) out.push({ pos: s.pos, color: { r: next.r, g: next.g, b: next.b, a: 0 } });
      if (!prev && !next) out.push(s);
    }
    var res = [];
    for (var k = 0; k < out.length; k++) {
      res.push(out[k]);
      var A = out[k], B = out[k + 1];
      if (!B || B.pos - A.pos < 0.01) continue;
      var a1 = A.color.a, a2 = B.color.a;
      var sameRgb = A.color.r === B.color.r && A.color.g === B.color.g && A.color.b === B.color.b;
      if (Math.abs(a1 - a2) < 0.05 || sameRgb) continue;
      for (var n = 1; n <= 3; n++) {
        var t = n / 4, a = a1 + (a2 - a1) * t;
        var mix = function (x, y) { return a > 0 ? (x * a1 * (1 - t) + y * a2 * t) / a : x; };
        res.push({ pos: A.pos + (B.pos - A.pos) * t, color: { r: mix(A.color.r, B.color.r), g: mix(A.color.g, B.color.g), b: mix(A.color.b, B.color.b), a: a } });
      }
    }
    return res;
  }
  function parseStops(args, lenPx) {
    var stops = [];
    for (var i = 0; i < args.length; i++) {
      var tokens = splitSpaces(args[i]);
      var color = null, positions = [];
      for (var j = 0; j < tokens.length; j++) {
        if (/^-?[\d.]+%$/.test(tokens[j])) positions.push(parseFloat(tokens[j]) / 100);
        else if (/^-?[\d.]+px$/.test(tokens[j])) positions.push(lenPx ? parseFloat(tokens[j]) / lenPx : null);
        else color = parseColor(tokens[j]) || (color === null ? { r: 0, g: 0, b: 0, a: 0 } : color);
      }
      if (!color) continue; // colour hint, skip
      if (positions.length === 0) positions = [null];
      for (var k = 0; k < positions.length; k++) stops.push({ color: color, pos: positions[k] });
    }
    if (!stops.length) return null;
    if (stops[0].pos == null) stops[0].pos = 0;
    if (stops[stops.length - 1].pos == null) stops[stops.length - 1].pos = 1;
    for (var s = 1; s < stops.length; s++) {
      if (stops[s].pos == null) {
        var e = s; while (stops[e].pos == null) e++;
        var a = stops[s - 1].pos, b = stops[e].pos;
        for (var q = s; q < e; q++) stops[q].pos = a + (b - a) * (q - s + 1) / (e - s + 1);
      }
    }
    // positions must not go backwards (CSS clamps them to the previous stop)
    for (var mm = 1; mm < stops.length; mm++) if (stops[mm].pos < stops[mm - 1].pos) stops[mm].pos = stops[mm - 1].pos;
    stops.forEach(function (st) { st.pos = Math.max(0, Math.min(1, st.pos)); });
    return normalizeStops(stops);
  }
  // CSS <position> component → fraction of the box (0..1)
  function posFrac(tok, size) {
    if (tok === 'left' || tok === 'top') return 0;
    if (tok === 'right' || tok === 'bottom') return 1;
    if (tok === 'center' || tok == null) return 0.5;
    if (/%$/.test(tok)) return parseFloat(tok) / 100;
    return px(tok) / Math.max(1, size);
  }
  // Radial geometry: centre (cx,cy) and radii (rx,ry), all as fractions of w/h.
  function radialGeometry(prelude, w, h) {
    w = Math.max(1, w || 100); h = Math.max(1, h || 100);
    var parts = prelude.split(/\s+at\s+/), shapePart = (prelude.indexOf('at ') === 0) ? '' : parts[0];
    var posPart = prelude.indexOf('at ') === 0 ? prelude.slice(3) : (parts[1] || '');
    var pos = posPart.trim().split(/\s+/).filter(Boolean);
    if (pos.length === 1) { if (pos[0] === 'top' || pos[0] === 'bottom') pos = ['center', pos[0]]; else pos.push('center'); }
    if (pos.length && (pos[0] === 'top' || pos[0] === 'bottom')) pos = [pos[1], pos[0]];
    var cx = posFrac(pos[0], w), cy = posFrac(pos[1], h);
    var toks = shapePart.trim().split(/\s+/).filter(Boolean);
    var circle = toks.indexOf('circle') > -1;
    var sizes = toks.filter(function (t) { return /^-?[\d.]+(px|%|em|rem)?$/.test(t); });
    var kw = (toks.filter(function (t) { return /-(side|corner)$/.test(t); })[0]) || 'farthest-corner';
    var X = cx * w, Y = cy * h, dxs = [X, w - X], dys = [Y, h - Y], rxp, ryp;
    if (sizes.length) {
      rxp = /%$/.test(sizes[0]) ? parseFloat(sizes[0]) / 100 * w : px(sizes[0]);
      ryp = sizes.length > 1 ? (/%$/.test(sizes[1]) ? parseFloat(sizes[1]) / 100 * h : px(sizes[1])) : rxp;
    } else {
      var dx = /closest/.test(kw) ? Math.min(dxs[0], dxs[1]) : Math.max(dxs[0], dxs[1]);
      var dy = /closest/.test(kw) ? Math.min(dys[0], dys[1]) : Math.max(dys[0], dys[1]);
      if (circle) {
        var r = /side/.test(kw) ? (/closest/.test(kw) ? Math.min(dx, dy) : Math.max(dx, dy)) : Math.sqrt(dx * dx + dy * dy);
        rxp = ryp = r;
      } else if (/side/.test(kw)) { rxp = dx; ryp = dy; }
      else { rxp = dx * Math.SQRT2; ryp = dy * Math.SQRT2; }
    }
    return { cx: cx, cy: cy, rx: Math.max(0.0001, rxp / w), ry: Math.max(0.0001, ryp / h) };
  }
  function parseGradient(str, w, h) {
    var m = str.match(/^(repeating-)?(linear|radial|conic)-gradient\((.*)\)$/);
    if (!m) return null;
    var args = splitTop(m[3]);
    var type = m[2], angle = 180, geo = null;
    if (type === 'linear') {
      var first = args[0];
      if (/^-?[\d.]+(deg|turn|rad|grad)$/.test(first)) {
        var v = parseFloat(first);
        angle = /turn$/.test(first) ? v * 360 : /rad$/.test(first) ? v * 180 / Math.PI : /grad$/.test(first) ? v * 0.9 : v;
        args = args.slice(1);
      } else if (/^to /.test(first)) { angle = SIDE_ANGLES[first] != null ? SIDE_ANGLES[first] : 180; args = args.slice(1); }
    } else {
      // first arg is shape/size/position unless it starts with a colour
      var firstIsColor = !!parseColor(splitSpaces(args[0])[0]);
      if (!firstIsColor) {
        var prelude = args[0];
        args = args.slice(1);
        if (type === 'radial') geo = radialGeometry(prelude, w, h);
        else {
          var fa = prelude.match(/from\s+(-?[\d.]+)(deg|turn|rad)/);
          if (fa) angle = fa[2] === 'turn' ? fa[1] * 360 : fa[2] === 'rad' ? fa[1] * 180 / Math.PI : +fa[1];
          var at = prelude.split(/\s+at\s+/)[1];
          var pp = at ? at.trim().split(/\s+/) : [];
          geo = { cx: posFrac(pp[0], w || 100), cy: posFrac(pp[1], h || 100) };
        }
      } else if (type === 'radial') geo = radialGeometry('', w, h);
      if (type === 'conic' && !geo) geo = { cx: 0.5, cy: 0.5 };
      if (type === 'conic' && firstIsColor) angle = 0;
    }
    // gradient-line length in px, so stops given in px land in the right place
    var W = w || 100, H = h || 100, lenPx;
    if (type === 'linear') { var tt = angle * Math.PI / 180; lenPx = Math.abs(W * Math.sin(tt)) + Math.abs(H * Math.cos(tt)); }
    else if (type === 'radial' && geo) lenPx = geo.rx * W;
    var stops = parseStops(args, lenPx);
    if (!stops) return null;
    return { type: 'GRADIENT', gradient: type, angle: angle, stops: stops, geo: geo };
  }

  function parseShadows(str, isText) {
    if (!str || str === 'none') return [];
    return splitTop(str).map(function (s) {
      var tokens = splitSpaces(s), color = null, nums = [], inset = false;
      tokens.forEach(function (t) {
        if (t === 'inset') inset = true;
        else if (/^-?[\d.]+(px)?$/.test(t)) nums.push(parseFloat(t));
        else color = parseColor(t) || color;
      });
      if (!color) return null;
      return { inset: inset, x: nums[0] || 0, y: nums[1] || 0, blur: nums[2] || 0, spread: isText ? 0 : (nums[3] || 0), color: color };
    }).filter(Boolean);
  }

  function absRect(r) { return { x: r.left + sx, y: r.top + sy, w: r.width, h: r.height }; }

  function nameFor(el) {
    var n = el.tagName.toLowerCase();
    if (el.id) n += '#' + el.id;
    else if (typeof el.className === 'string' && el.className.trim()) n += '.' + el.className.trim().split(/\s+/)[0];
    var aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) n += ' "' + aria.slice(0, 30) + '"';
    return n.slice(0, 80);
  }

  function radiusOf(cs, w, h) {
    function one(v) {
      var first = String(v).split(' ')[0];
      if (first.slice(-1) === '%') return Math.min(w, h) * parseFloat(first) / 100;
      return px(first);
    }
    var r = [one(cs.borderTopLeftRadius), one(cs.borderTopRightRadius), one(cs.borderBottomRightRadius), one(cs.borderBottomLeftRadius)];
    var cap = Math.min(w, h) / 2;
    r = r.map(function (v) { return Math.max(0, Math.min(v, cap)); });
    return (r[0] || r[1] || r[2] || r[3]) ? r : null;
  }

  function bordersOf(cs) {
    var sides = ['Top', 'Right', 'Bottom', 'Left'], ws = [], color = null, style = 'solid';
    sides.forEach(function (s) {
      var st = cs['border' + s + 'Style'];
      var w = (st === 'none' || st === 'hidden') ? 0 : px(cs['border' + s + 'Width']);
      var c = w ? parseColor(cs['border' + s + 'Color']) : null;
      if (!c) w = 0;
      if (w && !color) { color = c; style = st; }
      ws.push(w);
    });
    if (!color) return null;
    return { color: color, weights: ws, dashed: style === 'dashed' || style === 'dotted', dotted: style === 'dotted' };
  }

  var natCache = {};
  function naturalSize(url) {
    if (natCache[url]) return natCache[url];
    var im = new Image(); im.src = url;
    var r = (im.complete && im.naturalWidth) ? { w: im.naturalWidth, h: im.naturalHeight } : null;
    if (r) natCache[url] = r;
    return r;
  }
  function isPixelated(cs) { return /pixelated|crisp-edges|optimize-?contrast/.test(cs.imageRendering || ''); }
  // Asset keys the server understands: it fetches the URL and pre-scales it,
  // nearest-neighbour for pixel art so Figma doesn't blur it.
  function scaledKey(kind, w, h, pix, url) {
    return kind + ':' + Math.max(0, Math.round(w)) + 'x' + Math.max(0, Math.round(h)) + ':' + (pix ? 'p' : 's') + ':' + url;
  }
  function tileSize(cs, url, rect) {
    var sz = (cs.backgroundSize || 'auto').split(',')[0].trim().split(/\s+/);
    var nat = naturalSize(url);
    function dim(tok, box, natural) {
      if (!tok || tok === 'auto') return null;
      if (/%$/.test(tok)) return box * parseFloat(tok) / 100;
      return px(tok);
    }
    var w = dim(sz[0], rect.w), h = dim(sz[1], rect.h);
    if (w == null && h == null) { if (!nat) return null; w = nat.w; h = nat.h; }
    else if (w == null) w = nat ? h * nat.w / nat.h : h;
    else if (h == null) h = nat ? w * nat.h / nat.w : w;
    return { w: w, h: h };
  }

  // Figma can't repeat gradients, so render one tile on a canvas (2x) and tile that image.
  function gradientTile(layer, tw, th) {
    var g = parseGradient(layer, tw, th);
    if (!g) return null;
    var S = 2, cw = Math.max(1, Math.round(tw * S)), ch = Math.max(1, Math.round(th * S));
    if (cw * ch > 4096 * 4096) return null;
    var cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
    var c2 = cv.getContext('2d'); c2.scale(cw / tw, ch / th);
    var grad;
    if (g.gradient === 'linear') {
      var t = g.angle * Math.PI / 180, dx = Math.sin(t), dy = -Math.cos(t);
      var L = Math.abs(tw * dx) + Math.abs(th * dy), cx = tw / 2, cy = th / 2;
      grad = c2.createLinearGradient(cx - dx * L / 2, cy - dy * L / 2, cx + dx * L / 2, cy + dy * L / 2);
    } else if (g.gradient === 'radial') {
      var geo = g.geo; c2.translate(geo.cx * tw, geo.cy * th); c2.scale(1, (geo.ry * th) / Math.max(0.0001, geo.rx * tw));
      grad = c2.createRadialGradient(0, 0, 0, 0, 0, geo.rx * tw);
    } else if (c2.createConicGradient) {
      grad = c2.createConicGradient((g.angle - 90) * Math.PI / 180, g.geo.cx * tw, g.geo.cy * th);
    } else return null;
    g.stops.forEach(function (st) {
      grad.addColorStop(st.pos, 'rgba(' + Math.round(st.color.r * 255) + ',' + Math.round(st.color.g * 255) + ',' + Math.round(st.color.b * 255) + ',' + st.color.a + ')');
    });
    c2.fillStyle = grad;
    c2.fillRect(-tw * 4, -th * 4, tw * 9, th * 9);
    try { return cv.toDataURL('image/png'); } catch (e) { return null; }
  }

  function backgroundsOf(el, cs, rect) {
    var fills = [];
    var c = parseColor(cs.backgroundColor);
    if (c) fills.push({ type: 'SOLID', color: c });
    var bi = cs.backgroundImage;
    if (bi && bi !== 'none') {
      // per-layer background-size / repeat (comma lists line up with the image layers)
      var sizes = splitTop(cs.backgroundSize || 'auto'), reps = splitTop(cs.backgroundRepeat || 'repeat');
      var layers = splitTop(bi);
      // CSS lists top layer first; Figma paints last on top -> reverse
      layers.map(function (layer, idx) { return { layer: layer, size: sizes[idx % sizes.length], rep: reps[idx % reps.length] }; }).reverse().forEach(function (L) {
        var layer = L.layer;
        if (/gradient\(/.test(layer) && !/^url\(/.test(layer) && L.size && !/^(auto|auto auto|cover|contain)$/.test(L.size) && !/no-repeat/.test(L.rep)) {
          var sz = L.size.split(/\s+/), tw = /%$/.test(sz[0]) ? rect.w * parseFloat(sz[0]) / 100 : px(sz[0]);
          var th = sz[1] && sz[1] !== 'auto' ? (/%$/.test(sz[1]) ? rect.h * parseFloat(sz[1]) / 100 : px(sz[1])) : rect.h;
          if (tw > 0 && th > 0 && (tw < rect.w - 0.5 || th < rect.h - 0.5)) {
            var du = gradientTile(layer, tw, th);
            if (du) { var tk = scaledKey('tile', tw, th, false, du); assets[tk] = true; fills.push({ type: 'IMAGE', src: tk, fit: 'TILE', scale: 0.5 }); return; }
          }
        }
        var u = layer.match(/^url\(["']?(.*?)["']?\)$/);
        if (u) {
          var src = u[1];
          if (!src) return;
          var size = cs.backgroundSize;
          var repeats = /repeat|round|space/.test(cs.backgroundRepeat) && !/^no-repeat$/.test(cs.backgroundRepeat.trim());
          if (repeats && size !== 'cover' && size !== 'contain') {
            var ts = tileSize(cs, src, rect);
            // tile bigger than the box doesn't actually repeat: treat as a single image
            if (ts && (ts.w < rect.w - 0.5 || ts.h < rect.h - 0.5)) {
              var key = scaledKey('tile', ts.w, ts.h, isPixelated(cs), src);
              assets[key] = true;
              fills.push({ type: 'IMAGE', src: key, fit: 'TILE', scale: 0.5 }); // server renders tiles at 2x
              return;
            }
          }
          var fit = size === 'contain' ? 'FIT' : 'FILL';
          var bsrc = src;
          if (isPixelated(cs)) bsrc = scaledKey('px', rect.w, rect.h, true, src);
          assets[bsrc] = true;
          fills.push({ type: 'IMAGE', src: bsrc, fit: fit });
          return;
        }
        var g = parseGradient(layer, rect.w, rect.h);
        if (g) fills.push(g);
      });
    }
    return fills;
  }

  var TEXTISH_SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, META: 1, LINK: 1, HEAD: 1, TITLE: 1 };

  function isInvisible(el, cs) {
    if (TEXTISH_SKIP[el.tagName]) return true;
    if (el.hasAttribute && (el.hasAttribute('data-h2f-ignore'))) return true;
    if (cs.display === 'none') return true;
    if (parseFloat(cs.opacity) === 0) return true;
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return 'self';
    return false;
  }

  function hasBox(el, cs) {
    if (parseColor(cs.backgroundColor)) return true;
    if (cs.backgroundImage && cs.backgroundImage !== 'none' && !(/text/.test(cs.webkitBackgroundClip || cs.backgroundClip))) return true;
    if (bordersOf(cs)) return true;
    if (cs.boxShadow && cs.boxShadow !== 'none') return true;
    return false;
  }

  function isAtomicInline(cs) { return /^inline-(block|flex|grid|table)$/.test(cs.display); }

  // Element contains only text + plain inline elements -> one rich text layer.
  function isTextContainer(el) {
    var hasText = false;
    function check(node) {
      for (var c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) { if (c.nodeValue.trim()) hasText = true; continue; }
        if (c.nodeType !== 1) continue;
        if (c.tagName === 'BR' || c.tagName === 'WBR') continue;
        var cs = getComputedStyle(c);
        if (cs.display === 'none') continue;
        if (!/^inline$|^contents$/.test(cs.display)) return false;
        if (/^(IMG|SVG|svg|INPUT|TEXTAREA|SELECT|BUTTON|VIDEO|CANVAS|IFRAME|OBJECT|PICTURE)$/.test(c.tagName)) return false;
        if (hasBox(c, cs)) return false;
        if (cs.position === 'absolute' || cs.position === 'fixed') return false;
        // spacing on inline elements can't be expressed inside one Figma text layer
        if (px(cs.marginLeft) + px(cs.marginRight) + px(cs.paddingLeft) + px(cs.paddingRight) > 0.5) return false;
        if (!check(c)) return false;
      }
      return true;
    }
    return check(el) && hasText;
  }

  var GENERIC_FAMILIES = { 'serif': 'serif', 'sans-serif': 'sans', 'monospace': 'mono', 'system-ui': 'sans', 'ui-sans-serif': 'sans', 'ui-serif': 'serif', 'ui-monospace': 'mono', '-apple-system': 'sans', 'blinkmacsystemfont': 'sans', 'cursive': 'serif', 'fantasy': 'serif', 'ui-rounded': 'sans' };
  var CANDIDATES = {
    sans: ['SF Pro Text', 'SF Pro', 'Helvetica Neue', 'Helvetica', 'Arial', 'Segoe UI', 'Roboto', 'Inter', 'Noto Sans', 'Ubuntu', 'Cantarell', 'DejaVu Sans', 'Liberation Sans', 'Open Sans', 'Verdana', 'Tahoma'],
    serif: ['Times New Roman', 'Times', 'Georgia', 'Noto Serif', 'DejaVu Serif', 'Liberation Serif', 'Cambria'],
    mono: ['SF Mono', 'Menlo', 'Monaco', 'Consolas', 'Courier New', 'Courier', 'Roboto Mono', 'DejaVu Sans Mono', 'Liberation Mono', 'Noto Sans Mono']
  };
  var probe = document.createElement('canvas').getContext('2d');
  var PROBES = ['mmmmmmmmmmlli1WQgy@#', 'AVAWwwiiIIl.,;0Oo', 'The quick brown fox 0123'];
  function sig(font) { return PROBES.map(function (t) { probe.font = '72px ' + font; return probe.measureText(t).width.toFixed(2); }).join('|'); }
  var installedCache = {}, genericCache = {}, familyCache = {};
  function installed(fam) {
    if (installedCache[fam] !== undefined) return installedCache[fam];
    var q = '"' + fam.replace(/"/g, '') + '"';
    var r = ['monospace', 'serif', 'sans-serif'].some(function (b) { return sig(q + ',' + b) !== sig(b); });
    return (installedCache[fam] = r);
  }
  function concreteFor(generic) {
    var key = generic.toLowerCase();
    if (genericCache[key] !== undefined) return genericCache[key];
    var target = sig(generic), found = null, list = CANDIDATES[GENERIC_FAMILIES[key]] || CANDIDATES.sans;
    for (var i = 0; i < list.length && !found; i++) if (installed(list[i]) && sig('"' + list[i] + '"') === target) found = list[i];
    return (genericCache[key] = found);
  }
  // First family the browser really renders with goes first, so Figma can match it.
  function fontFamilies(cs) {
    var raw = cs.fontFamily;
    if (familyCache[raw]) return familyCache[raw];
    var list = raw.split(',').map(function (f) { return f.trim().replace(/^["']|["']$/g, ''); }).filter(Boolean);
    var used = null;
    try {
      for (var i = 0; i < list.length && !used; i++) {
        var f = list[i], g = GENERIC_FAMILIES[f.toLowerCase()];
        if (g) used = concreteFor(f) || null;
        else if (installed(f)) used = f;
        if (g && !used) break; // generic we couldn't name: keep stack as-is
      }
    } catch (e) { used = null; }
    var out = used ? [used].concat(list.filter(function (f) { return f !== used; })) : list;
    return (familyCache[raw] = out);
  }

  function textStyle(el, cs) {
    var fam = fontFamilies(cs);
    fonts[fam[0] || 'sans-serif'] = true;
    var clipText = /text/.test(cs.webkitBackgroundClip || cs.backgroundClip || '');
    var fill = null;
    if (clipText && cs.backgroundImage !== 'none') {
      var eb = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 100, height: 100 };
      fill = parseGradient(splitTop(cs.backgroundImage)[0], eb.width, eb.height);
    }
    var color = parseColor(cs.webkitTextFillColor && cs.webkitTextFillColor !== cs.color ? cs.webkitTextFillColor : cs.color) || (fill ? null : { r: 0, g: 0, b: 0, a: 1 });
    var link = el.closest && el.closest('a[href]');
    return {
      families: fam,
      weight: parseInt(cs.fontWeight, 10) || 400,
      italic: cs.fontStyle === 'italic' || cs.fontStyle.indexOf('oblique') === 0,
      size: px(cs.fontSize) || 16,
      lineHeight: cs.lineHeight === 'normal' ? null : px(cs.lineHeight),
      letterSpacing: cs.letterSpacing === 'normal' ? 0 : px(cs.letterSpacing),
      color: color,
      fill: fill,
      decoration: /underline/.test(cs.textDecorationLine) ? 'UNDERLINE' : (/line-through/.test(cs.textDecorationLine) ? 'STRIKETHROUGH' : 'NONE'),
      transform: cs.textTransform,
      href: link ? link.href : null,
      shadow: parseShadows(cs.textShadow, true)[0] || null
    };
  }

  function applyTransform(text, t) {
    if (t === 'uppercase') return text.toUpperCase();
    if (t === 'lowercase') return text.toLowerCase();
    if (t === 'capitalize') return text.replace(/(^|\s)(\S)/g, function (m, a, b) { return a + b.toUpperCase(); });
    return text;
  }

  function lineCount(rects, fontSize) {
    var tops = [];
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (r.width < 0.5 || r.height < 0.5) continue;
      var found = false;
      for (var j = 0; j < tops.length; j++) if (Math.abs(tops[j] - r.top) < fontSize * 0.5) { found = true; break; }
      if (!found) tops.push(r.top);
    }
    return Math.max(1, tops.length);
  }

  // Build a rich text node from a text container element (or a single text node)
  var BR_MARK = '\uE000';
  function buildRichText(el, cs) {
    var runs = [];
    var pre = /pre/.test(cs.whiteSpace);
    // Short multi-line text keeps the browser's own wrap points (as hard breaks), so a
    // substitute font in Figma can't re-wrap headings differently. Long paragraphs stay reflowable.
    var pr = document.createRange(); pr.selectNodeContents(el);
    var preLines = lineCount(pr.getClientRects(), px(cs.fontSize) || 16);
    var hardBreaks = !pre && preLines > 1 && preLines <= 6;
    var lastTop = null, wr = document.createRange();
    function markBreaks(textNode, ncs) {
      var raw = textNode.nodeValue, out = '', re = /\S+|\s+/g, m, fsz = px(ncs.fontSize) || 16;
      while ((m = re.exec(raw))) {
        if (/\S/.test(m[0])) {
          wr.setStart(textNode, m.index); wr.setEnd(textNode, m.index + m[0].length);
          var rr = wr.getClientRects()[0];
          if (rr) {
            if (lastTop !== null && rr.top - lastTop > fsz * 0.5) out += BR_MARK;
            lastTop = rr.top;
          }
        }
        out += m[0];
      }
      return out;
    }
    function collect(node, ncs) {
      for (var c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) {
          if (ncs.visibility === 'hidden' || ncs.visibility === 'collapse') continue;
          var t = hardBreaks ? markBreaks(c, ncs) : c.nodeValue;
          var p = /pre/.test(ncs.whiteSpace);
          if (!p) t = t.replace(/[ \t\n\r\f]+/g, ' '); // keep &nbsp;
          if (t) runs.push({ text: applyTransform(t, ncs.textTransform), style: textStyle(node, ncs) });
        } else if (c.nodeType === 1) {
          if (c.tagName === 'BR') { runs.push({ text: '\n', style: textStyle(node, ncs) }); lastTop = null; continue; } // the <br> is the line break; don't add a wrap break too
          var ccs = getComputedStyle(c);
          if (ccs.display === 'none' || parseFloat(ccs.opacity) === 0) continue;
          collect(c, ccs);
        }
      }
    }
    collect(el, cs);
    // whitespace collapsing across runs
    if (!pre) {
      var prevSpace = true;
      runs.forEach(function (r) {
        if (r.text === '\n') { prevSpace = true; return; }
        if (prevSpace) r.text = r.text.replace(/^ /, '');
        if (r.text.length) prevSpace = / $/.test(r.text);
      });
      for (var i = runs.length - 1; i >= 0; i--) {
        if (runs[i].text === '\n') continue;
        runs[i].text = runs[i].text.replace(/ $/, '');
        if (runs[i].text.length) break;
      }
      runs = runs.filter(function (r) { return r.text.length; });
    }
    if (hardBreaks) {
      runs.forEach(function (r, i) {
        r.text = r.text.replace(/ ?\uE000 ?/g, '\n');
        // drop a wrap-break that directly follows a <br> run or precedes one
        if (r.text.charAt(0) === '\n' && i > 0 && /\n$/.test(runs[i - 1].text)) r.text = r.text.slice(1);
      });
      // a break that landed at the start of a run: drop the previous run's trailing space
      for (var bi = 1; bi < runs.length; bi++) if (runs[bi].text.charAt(0) === '\n') runs[bi - 1].text = runs[bi - 1].text.replace(/ +$/, '');
      runs = runs.filter(function (r) { return r.text.length; });
    }
    if (!runs.length) return null;
    var range = document.createRange();
    range.selectNodeContents(el);
    var rr = range.getBoundingClientRect();
    if (rr.width < 0.5 || rr.height < 0.5) return null;
    var rect = absRect(rr);
    var crs = range.getClientRects();
    var lines = lineCount(crs, px(cs.fontSize) || 16);
    // Figma places text by its line box; the range rect is the glyph content area.
    // Expand by the half-leading so the first line lands where the browser put it.
    var lhPx = cs.lineHeight === 'normal' ? 0 : px(cs.lineHeight);
    var firstH = 0;
    for (var ci = 0; ci < crs.length; ci++) if (crs[ci].height > 0.5) { firstH = crs[ci].height; break; }
    if (lhPx && firstH && lines > 1) {
      var half = (lhPx - firstH) / 2;
      rect.y -= half; rect.h += 2 * half;
    }
    var align = cs.textAlign;
    align = (align === 'center') ? 'CENTER' : (align === 'right' || align === 'end') ? 'RIGHT' : (align === 'justify') ? 'JUSTIFIED' : 'LEFT';
    var text = runs.map(function (r) { return r.text; }).join('');
    nodeCount++;
    return {
      kind: 'text', name: text.slice(0, 40), x: rect.x, y: rect.y, w: rect.w, h: rect.h,
      lines: lines, align: align, runs: runs, wrap: !/nowrap|pre$/.test(cs.whiteSpace), hardBreaks: hardBreaks
    };
  }

  // A loose text node next to block siblings: split into one layer per visual line.
  function buildLooseText(textNode, parentEl, pcs) {
    var raw = textNode.nodeValue;
    if (!raw.trim()) return [];
    var style = textStyle(parentEl, pcs);
    var out = [];
    var range = document.createRange();
    var re = /\S+/g, m, curLine = null;
    while ((m = re.exec(raw))) {
      range.setStart(textNode, m.index);
      range.setEnd(textNode, m.index + m[0].length);
      var r = range.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (!curLine || Math.abs(r.top - curLine.top) > style.size * 0.5) {
        curLine = { top: r.top, left: r.left, right: r.right, bottom: r.bottom, words: [m[0]] };
        out.push(curLine);
      } else {
        curLine.words.push(m[0]);
        curLine.left = Math.min(curLine.left, r.left); curLine.right = Math.max(curLine.right, r.right);
        curLine.bottom = Math.max(curLine.bottom, r.bottom);
      }
    }
    return out.map(function (l) {
      nodeCount++;
      var text = applyTransform(l.words.join(' '), pcs.textTransform);
      return { kind: 'text', name: text.slice(0, 40), x: l.left + sx, y: l.top + sy, w: l.right - l.left, h: l.bottom - l.top, lines: 1, align: 'LEFT', runs: [{ text: text, style: style }], wrap: false };
    });
  }

  function serializeSvg(svgEl, rect) {
    var clone = svgEl.cloneNode(true);
    var origAll = svgEl.querySelectorAll('*'), cloneAll = clone.querySelectorAll('*');
    var props = ['fill', 'stroke', 'stroke-width', 'opacity', 'fill-opacity', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'fill-rule', 'clip-rule'];
    var TEXT_PROPS = ['font-family', 'font-size', 'font-weight', 'font-style', 'letter-spacing', 'text-anchor', 'dominant-baseline'];
    var GEOM = ['x', 'y', 'width', 'height', 'rx', 'ry', 'cx', 'cy', 'r'];
    function inline(orig, cl) {
      var tn = orig.tagName.toLowerCase();
      if (/^(style|script|title|desc|metadata|defs|lineargradient|radialgradient|stop|filter|clippath|mask|pattern|symbol|marker)$/.test(tn) && orig !== svgEl) {
        if (tn !== 'mask' && tn !== 'clippath' && tn !== 'stop') return;
      }
      var cs = getComputedStyle(orig);
      // geometry and path data set from CSS (not attributes) must become attributes
      if (orig !== svgEl) {
        GEOM.forEach(function (g) {
          if (orig.hasAttribute(g)) return;
          var v = cs.getPropertyValue(g);
          if (v && v !== 'auto' && v !== '0px' && /px$|%$/.test(v)) cl.setAttribute(g, v);
        });
        if (tn === 'path' && !orig.getAttribute('d')) {
          var dm = (cs.getPropertyValue('d') || '').match(/path\(["'](.*)["']\)/);
          if (dm) cl.setAttribute('d', dm[1]);
        }
      }
      if (tn === 'text' || tn === 'tspan' || tn === 'textpath') {
        TEXT_PROPS.forEach(function (p) { var v = cs.getPropertyValue(p); if (v && v !== 'normal' && v !== 'auto') cl.setAttribute(p, v); });
      }
      props.forEach(function (p) {
        var v = cs.getPropertyValue(p);
        if (!v) return;
        if ((p === 'fill' || p === 'stroke') && /^url\(/.test(v)) return; // keep gradient refs
        if (p === 'fill' || p === 'stroke') {
          var c = parseColor(v);
          if (v === 'none') { cl.setAttribute(p, 'none'); return; }
          if (!c) return;
          cl.setAttribute(p, 'rgb(' + Math.round(c.r * 255) + ',' + Math.round(c.g * 255) + ',' + Math.round(c.b * 255) + ')');
          if (c.a < 1) cl.setAttribute(p + '-opacity', String(c.a));
          return;
        }
        cl.setAttribute(p, v);
      });
    }
    inline(svgEl, clone);
    for (var i = 0; i < origAll.length; i++) inline(origAll[i], cloneAll[i]);
    // Percent/em lengths depend on the SVG viewport; Figma's importer resolves them differently,
    // so write the browser's resolved values (user units) instead.
    var LEN = ['x', 'y', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry', 'x1', 'y1', 'x2', 'y2', 'dx', 'dy'];
    for (var li = 0; li < origAll.length; li++) {
      var oe = origAll[li], ce = cloneAll[li];
      LEN.forEach(function (a) {
        var v = oe.getAttribute(a);
        if (!v || !/%|em|ex|rem|vw|vh/.test(v)) return;
        try {
          var al = oe[a] && oe[a].baseVal;
          if (!al) return;
          var val = (typeof al.value === 'number') ? al.value : (al.numberOfItems ? al.getItem(0).value : null);
          if (val != null && isFinite(val)) ce.setAttribute(a, String(Math.round(val * 100) / 100));
        } catch (e) { /* leave as is */ }
      });
      var fsz = oe.getAttribute('font-size');
      if (fsz && /em|%/.test(fsz)) ce.setAttribute('font-size', getComputedStyle(oe).fontSize);
      // Figma's SVG import ignores dominant-baseline / alignment-baseline and handles anchors and
      // dx/dy loosely. Pin <text> to where the browser actually drew it: left edge + alphabetic baseline.
      if (oe.tagName.toLowerCase() === 'text' && !oe.querySelector('tspan, textPath')) {
        try {
          var tcs = getComputedStyle(oe);
          var db = (oe.getAttribute('dominant-baseline') || tcs.dominantBaseline || 'auto');
          var ab = (oe.getAttribute('alignment-baseline') || 'auto');
          var anchor = oe.getAttribute('text-anchor') || tcs.textAnchor || 'start';
          var needs = !/^(auto|alphabetic)$/.test(db) || !/^(auto|alphabetic|baseline)$/.test(ab) || anchor !== 'start' || oe.getAttribute('dy') || oe.getAttribute('dx');
          if (needs && oe.textContent.trim()) {
            var bb = oe.getBBox();
            probe.font = tcs.fontStyle + ' ' + tcs.fontWeight + ' ' + tcs.fontSize + ' ' + tcs.fontFamily;
            var tm = probe.measureText(oe.textContent);
            var asc = tm.fontBoundingBoxAscent || px(tcs.fontSize) * 0.8;
            var desc = tm.fontBoundingBoxDescent || px(tcs.fontSize) * 0.2;
            // bbox height is the font box (ascent + descent); centre it to be robust to rounding
            var baseline = bb.y + (bb.height - (asc + desc)) / 2 + asc;
            ce.setAttribute('x', String(Math.round(bb.x * 100) / 100));
            ce.setAttribute('y', String(Math.round(baseline * 100) / 100));
            ['dominant-baseline', 'alignment-baseline', 'dx', 'dy'].forEach(function (a) { ce.removeAttribute(a); });
            ce.setAttribute('text-anchor', 'start');
          }
        } catch (e) { /* keep original attributes */ }
      }
    }
    // inline <use href="#id"> references
    var uses = clone.querySelectorAll('use');
    for (var u = 0; u < uses.length; u++) {
      var href = uses[u].getAttribute('href') || uses[u].getAttribute('xlink:href') || '';
      if (href.charAt(0) !== '#') continue;
      var ref = document.getElementById(href.slice(1));
      if (!ref) continue;
      var g;
      if (ref.tagName.toLowerCase() === 'symbol') {
        g = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        if (ref.getAttribute('viewBox')) g.setAttribute('viewBox', ref.getAttribute('viewBox'));
        ['x', 'y', 'width', 'height'].forEach(function (a) { if (uses[u].getAttribute(a)) g.setAttribute(a, uses[u].getAttribute(a)); });
        if (!g.getAttribute('width')) g.setAttribute('width', '100%');
        if (!g.getAttribute('height')) g.setAttribute('height', '100%');
      } else {
        g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      }
      for (var ch = ref.firstChild; ch; ch = ch.nextSibling) g.appendChild(ch.cloneNode(true));
      ['fill', 'stroke'].forEach(function (a) { if (uses[u].getAttribute(a)) g.setAttribute(a, uses[u].getAttribute(a)); });
      uses[u].parentNode.replaceChild(g, uses[u]);
    }
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('width', String(Math.max(1, Math.round(rect.w * 100) / 100)));
    clone.setAttribute('height', String(Math.max(1, Math.round(rect.h * 100) / 100)));
    if (!clone.getAttribute('viewBox')) {
      var w0 = svgEl.width && svgEl.width.baseVal ? svgEl.width.baseVal.value : rect.w;
      var h0 = svgEl.height && svgEl.height.baseVal ? svgEl.height.baseVal.value : rect.h;
      clone.setAttribute('viewBox', '0 0 ' + (w0 || rect.w) + ' ' + (h0 || rect.h));
    }
    clone.removeAttribute('class'); clone.removeAttribute('style');
    var color = parseColor(getComputedStyle(svgEl).color);
    var s = new XMLSerializer().serializeToString(clone);
    if (color) s = s.replace(/currentColor/g, 'rgb(' + Math.round(color.r * 255) + ',' + Math.round(color.g * 255) + ',' + Math.round(color.b * 255) + ')');
    return s;
  }

  // CSS filter → { blur, shadows[] }  (other filter functions have no Figma equivalent)
  function filtersOf(cs) {
    var f = cs.filter;
    if (!f || f === 'none') return null;
    var out = { blur: 0, shadows: [] };
    var bm = f.match(/blur\(([\d.]+)px\)/);
    if (bm) out.blur = parseFloat(bm[1]);
    var re = /drop-shadow\(((?:[^()]|\([^()]*\))*)\)/g, m;
    while ((m = re.exec(f))) { var sh = parseShadows(m[1], true)[0]; if (sh) out.shadows.push(sh); }
    return (out.blur || out.shadows.length) ? out : null;
  }
  // clip-path → clip rectangle (+ corner radius) in page coords; null = no clip, false = fully clipped
  function clipPathRect(cs, rect) {
    var cp = cs.clipPath;
    if (!cp || cp === 'none' || /^url\(/.test(cp)) return null;
    function len(v, base) { return /%$/.test(v) ? base * parseFloat(v) / 100 : px(v); }
    var m = cp.match(/^inset\(([^)]*)\)/), r;
    if (m) {
      var parts = m[1].split(/\s+round\s+/), v = parts[0].trim().split(/\s+/);
      var t = v[0], ri = v[1] || t, b = v[2] || t, l = v[3] || ri;
      var T = len(t, rect.h), R = len(ri, rect.w), B = len(b, rect.h), L = len(l, rect.w);
      r = { x: rect.x + L, y: rect.y + T, w: rect.w - L - R, h: rect.h - T - B, radius: parts[1] ? len(parts[1].trim().split(/\s+/)[0], Math.min(rect.w, rect.h)) : 0 };
    } else if ((m = cp.match(/^polygon\((.*)\)/))) {
      var pts = splitTop(m[1].replace(/^(nonzero|evenodd)\s*,/, '')).map(function (p) { var q = p.trim().split(/\s+/); return [len(q[0], rect.w), len(q[1], rect.h)]; });
      var xs = pts.map(function (p) { return p[0]; }), ys = pts.map(function (p) { return p[1]; });
      r = { x: rect.x + Math.min.apply(null, xs), y: rect.y + Math.min.apply(null, ys), w: Math.max.apply(null, xs) - Math.min.apply(null, xs), h: Math.max.apply(null, ys) - Math.min.apply(null, ys), radius: 0 };
    } else if ((m = cp.match(/^(circle|ellipse)\(([^)]*)\)/))) {
      var a = m[2].split(/\s+at\s+/), sz = (a[0] || '').trim().split(/\s+/).filter(Boolean), at = (a[1] || '50% 50%').trim().split(/\s+/);
      var cx = len(at[0] || '50%', rect.w), cy = len(at[1] || '50%', rect.h);
      var rx = sz[0] && /\d/.test(sz[0]) ? len(sz[0], m[1] === 'circle' ? Math.min(rect.w, rect.h) : rect.w) : Math.min(rect.w, rect.h) / 2;
      var ry = m[1] === 'ellipse' && sz[1] && /\d/.test(sz[1]) ? len(sz[1], rect.h) : (m[1] === 'circle' ? rx : rect.h / 2);
      r = { x: rect.x + cx - rx, y: rect.y + cy - ry, w: 2 * rx, h: 2 * ry, radius: Math.min(rx, ry) };
    } else return null;
    if (r.w < 0.5 || r.h < 0.5) return false;
    return r;
  }

  function sortByZ(items) {
    // items: [{node, z, order}] ; positioned elements with z-index sort above
    return items.sort(function (a, b) { return (a.z - b.z) || (a.order - b.order); }).map(function (i) { return i.node; });
  }

  function isFlexGridItem(el) {
    var p = el && el.parentElement;
    return !!p && /flex|grid/.test(getComputedStyle(p).display);
  }
  function zOf(cs, el) {
    var z = parseInt(cs.zIndex, 10);
    if (cs.position === 'static') return (!isNaN(z) && el && isFlexGridItem(el)) ? (z === 0 ? 0.5 : z) : 0;
    return isNaN(z) ? 0.5 : (z === 0 ? 0.5 : z);
  }
  // Does this element start its own stacking context? If not, its z-indexed descendants
  // paint in the surrounding context, so they must not stay trapped inside its Figma frame.
  function makesStackingContext(cs, el) {
    var hasZ = cs.zIndex !== 'auto';
    if (hasZ && (cs.position !== 'static' || isFlexGridItem(el))) return true;
    if (cs.position === 'fixed' || cs.position === 'sticky') return true;
    if (parseFloat(cs.opacity) < 1 || cs.transform !== 'none' || cs.filter !== 'none' || cs.mixBlendMode !== 'normal') return true;
    if (cs.isolation === 'isolate' || (cs.clipPath && cs.clipPath !== 'none')) return true;
    if ((cs.maskImage && cs.maskImage !== 'none') || (cs.webkitMaskImage && cs.webkitMaskImage !== 'none')) return true;
    if (/paint|strict|content/.test(cs.contain || '')) return true;
    return false;
  }
  var BLEND = { 'multiply': 'MULTIPLY', 'screen': 'SCREEN', 'overlay': 'OVERLAY', 'darken': 'DARKEN', 'lighten': 'LIGHTEN', 'color-dodge': 'COLOR_DODGE', 'color-burn': 'COLOR_BURN', 'hard-light': 'HARD_LIGHT', 'soft-light': 'SOFT_LIGHT', 'difference': 'DIFFERENCE', 'exclusion': 'EXCLUSION', 'hue': 'HUE', 'saturation': 'SATURATION', 'color': 'COLOR', 'luminosity': 'LUMINOSITY', 'plus-lighter': 'LINEAR_DODGE' };

  function offPage(r) {
    return r.right < -2 || r.left > pageW + 2 || r.bottom + sy < -2;
  }

  // Full 2D matrix of translate/rotate/scale/transform, or null if it's a plain translate.
  function transformOf(el, cs) {
    if (!(el instanceof HTMLElement) && !(el instanceof SVGSVGElement)) return null;
    var t = cs.transform, r = cs.rotate, s = cs.scale;
    if ((!t || t === 'none') && (!r || r === 'none') && (!s || s === 'none')) return null;
    try {
      var m = new DOMMatrix();
      var tr = cs.translate;
      if (tr && tr !== 'none') { var tp = tr.split(' '); m = m.translate(px(tp[0]), px(tp[1] || 0)); }
      if (r && r !== 'none') {
        var rm = r.match(/(-?[\d.]+)(deg|rad|turn|grad)/);
        if (rm && (/^-?[\d.]+(deg|rad|turn|grad)$/.test(r.trim()) || /^z /.test(r) || /0 0 1/.test(r))) {
          var deg = rm[2] === 'rad' ? rm[1] * 180 / Math.PI : rm[2] === 'turn' ? rm[1] * 360 : rm[2] === 'grad' ? rm[1] * 0.9 : +rm[1];
          m = m.rotate(deg);
        }
      }
      if (s && s !== 'none') { var sp = s.split(' ').map(parseFloat); m = m.scale(sp[0], sp.length > 1 ? sp[1] : sp[0]); }
      if (t && t !== 'none') m = m.multiply(new DOMMatrix(t));
      if (Math.abs(m.b) < 1e-4 && Math.abs(m.c) < 1e-4 && Math.abs(m.a - 1) < 1e-4 && Math.abs(m.d - 1) < 1e-4) return null; // translate only
      var o = cs.transformOrigin.split(' ').map(px);
      return { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f, ox: o[0] || 0, oy: o[1] || 0 };
    } catch (e) { return null; }
  }

  // Temporarily remove an element's transform so it and its subtree measure untransformed.
  function withoutTransform(el, fn) {
    var props = ['transform', 'rotate', 'scale', 'translate'], saved = props.map(function (p) {
      return [el.style.getPropertyValue(p), el.style.getPropertyPriority(p)];
    });
    props.forEach(function (p) { el.style.setProperty(p, 'none', 'important'); });
    try { return fn(); } finally {
      props.forEach(function (p, i) { if (saved[i][0]) el.style.setProperty(p, saved[i][0], saved[i][1]); else el.style.removeProperty(p); });
    }
  }

  // returns array of nodes for this element (flattened if element has no visual box)
  function walk(el) {
    if (nodeCount > MAX_NODES) return [];
    var cs0 = getComputedStyle(el);
    if (isInvisible(el, cs0) === true) return [];
    var xf = /^(CANVAS|VIDEO|EMBED|OBJECT)$/.test(el.tagName) ? null : transformOf(el, cs0);
    if (!xf) return walkInner(el, cs0);
    return withoutTransform(el, function () {
      var nodes = walkInner(el, getComputedStyle(el));
      if (!nodes.length) return nodes;
      var r = absRect(el.getBoundingClientRect());
      var only = nodes.length === 1 ? nodes[0] : null;
      if (only && only.kind !== 'text' && Math.abs(only.x - r.x) < 0.5 && Math.abs(only.y - r.y) < 0.5) { only.xf = xf; return nodes; }
      nodeCount++;
      return [{ kind: 'frame', name: nameFor(el) + ' (transformed)', x: r.x, y: r.y, w: r.w, h: r.h, fills: [], children: nodes, clip: false, xf: xf, z: zOf(cs0, el) }];
    });
  }

  function walkInner(el, cs) {
    var inv = isInvisible(el, cs);
    if (inv === true) return [];
    var selfHidden = inv === 'self';
    var br = el.getBoundingClientRect();
    var rect = absRect(br);
    var clip = /hidden|clip|auto|scroll/.test(cs.overflowX + cs.overflowY) && el !== body && el !== de;
    if (clip && (rect.w < 1 || rect.h < 1)) return [];
    if (cs.position !== 'fixed' && offPage(br) && br.width > 0) return [];
    var cpr = selfHidden ? null : clipPathRect(cs, rect);
    if (cpr === false) return [];
    var tag = el.tagName.toUpperCase();
    var opacity = parseFloat(cs.opacity);
    var name = nameFor(el);
    var radius = radiusOf(cs, rect.w, rect.h);
    var flt = selfHidden ? null : filtersOf(cs);

    if (!selfHidden) {
      if (tag === 'IMG' || (tag === 'INPUT' && el.type === 'image')) {
        var src = el.currentSrc || el.src;
        if (!src || rect.w < 1 || rect.h < 1) return [];
        if (isPixelated(cs) && !/\.svg(\?|$)/i.test(src)) src = scaledKey('px', rect.w, rect.h, true, src);
        assets[src] = true; nodeCount++;
        var of = cs.objectFit;
        return [{ kind: 'image', name: el.alt ? 'img "' + el.alt.slice(0, 30) + '"' : name, x: rect.x, y: rect.y, w: rect.w, h: rect.h, src: src, fit: of === 'contain' || of === 'scale-down' ? 'FIT' : 'FILL', radius: radius, opacity: opacity, border: bordersOf(cs), z: zOf(cs, el), filter: flt }];
      }
      if (tag === 'SVG') {
        if (rect.w < 1 || rect.h < 1) return [];
        nodeCount++;
        try { return [{ kind: 'svg', name: name, x: rect.x, y: rect.y, w: rect.w, h: rect.h, svg: serializeSvg(el, rect), opacity: opacity, z: zOf(cs, el), filter: flt }]; } catch (e) { return []; }
      }
      if (tag === 'CANVAS' || tag === 'VIDEO' || tag === 'EMBED' || tag === 'OBJECT') {
        if (rect.w < 1 || rect.h < 1) return [];
        // WebGL/tainted canvases and playing videos can't be read from JS:
        // the server replaces 'raster:<id>' with a pixel snapshot of the element.
        var rid = 'raster:' + Math.random().toString(36).slice(2, 10);
        el.setAttribute('data-h2f-raster', rid);
        var fallback = null;
        try { if (tag === 'CANVAS') fallback = el.toDataURL('image/png'); } catch (e) { /* tainted */ }
        if (!fallback && tag === 'VIDEO' && el.poster) fallback = el.poster;
        assets[rid] = true;
        if (fallback) assets[fallback] = true;
        nodeCount++;
        return [{ kind: 'image', name: name, x: rect.x, y: rect.y, w: rect.w, h: rect.h, src: rid, fallbackSrc: fallback, fit: 'FILL', radius: radius, opacity: opacity, z: zOf(cs, el) }];
      }
    }

    var fills = selfHidden ? [] : backgroundsOf(el, cs, rect);
    var maskInfo = null;
    var mi = cs.maskImage || cs.webkitMaskImage;
    var alphaMask = null, maskClip = false;
    if (!selfHidden && mi && mi !== 'none' && !/url\(/.test(mi)) {
      // gradient masks: content outside the mask box is invisible, so always clip;
      // if the gradient's alpha actually fades, add it as a Figma alpha mask too
      maskClip = true;
      var mg = parseGradient(splitTop(mi)[0], rect.w, rect.h);
      if (mg && mg.stops.some(function (st) { return st.color.a < 0.98; })) alphaMask = mg;
    }
    if (!selfHidden && mi && mi !== 'none') {
      var mu = mi.match(/url\(["']?(.*?)["']?\)/);
      if (mu && mu[1] && fills.length) {
        assets[mu[1]] = true;
        var ms = cs.maskSize || cs.webkitMaskSize || '';
        maskInfo = { src: mu[1], fit: /cover/.test(ms) ? 'FILL' : 'FIT', fills: fills };
        fills = [];
      }
    }
    if (/text/.test(cs.webkitBackgroundClip || cs.backgroundClip || '')) fills = []; // background is painted into the text instead
    var border = selfHidden ? null : bordersOf(cs);
    var shadows = selfHidden ? [] : parseShadows(cs.boxShadow);
    var isField = !selfHidden && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'IFRAME' || tag === 'VIDEO');
    if (maskClip) clip = true;
    var blendMode = BLEND[cs.mixBlendMode] || null;
    var boxy = !selfHidden && (blendMode || maskClip || cpr || flt || maskInfo || fills.length || border || shadows.length || clip || opacity < 1 || isField || el === body);

    var children = [], frameInfo = null;
    if (!selfHidden && isField) {
      var val = '', phColor = null;
      if (tag === 'SELECT') val = el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : '';
      else if (tag === 'IFRAME') val = '';
      else if (tag !== 'VIDEO' && el.type !== 'checkbox' && el.type !== 'radio' && el.type !== 'range') {
        val = el.value;
        if (!val && el.placeholder) { val = el.placeholder; phColor = parseColor(getComputedStyle(el, '::placeholder').color); }
        if (el.type === 'password' && el.value) val = el.value.replace(/./g, '•');
      }
      if (val) {
        var st = textStyle(el, cs);
        if (phColor) st.color = phColor;
        var pl = px(cs.paddingLeft) + px(cs.borderLeftWidth), pt = px(cs.paddingTop) + px(cs.borderTopWidth);
        var pr = px(cs.paddingRight) + px(cs.borderRightWidth), pb = px(cs.paddingBottom) + px(cs.borderBottomWidth);
        var lh = st.lineHeight || st.size * 1.2;
        var innerH = rect.h - pt - pb;
        var ty = tag === 'TEXTAREA' ? rect.y + pt : rect.y + pt + Math.max(0, (innerH - lh) / 2);
        nodeCount++;
        children.push({ kind: 'text', name: val.slice(0, 40), x: rect.x + pl, y: ty, w: Math.max(1, rect.w - pl - pr), h: lh, lines: tag === 'TEXTAREA' ? 2 : 1, align: cs.textAlign === 'center' ? 'CENTER' : 'LEFT', runs: [{ text: val, style: st }], wrap: tag === 'TEXTAREA', clipWidth: true });
      }
      if (tag === 'IFRAME') {
        // The server fills this in by serializing the child frame (works cross-origin).
        var fid = 'f' + (++frameSeq) + '-' + Math.random().toString(36).slice(2, 8);
        el.setAttribute('data-h2f-frame', fid);
        frameInfo = { id: fid, x: rect.x + px(cs.borderLeftWidth) + px(cs.paddingLeft), y: rect.y + px(cs.borderTopWidth) + px(cs.paddingTop) };
        name = 'iframe ' + (el.src || '').replace(/^https?:\/\//, '').slice(0, 60);
        clip = true;
      }
    } else if (!selfHidden && isTextContainer(el)) {
      var t = buildRichText(el, cs);
      if (t) children.push(t);
    } else {
      var items = [], order = 0;
      var kids = [];
      if (el.shadowRoot) for (var s = el.shadowRoot.firstChild; s; s = s.nextSibling) kids.push(s);
      for (var c = el.firstChild; c; c = c.nextSibling) kids.push(c);
      // <slot> handling: if shadow root exists, light DOM is rendered via slots
      if (el.shadowRoot) kids = kids.slice(0, el.shadowRoot.childNodes.length);
      for (var k = 0; k < kids.length; k++) {
        var ch = kids[k];
        if (ch.nodeType === 3) {
          if (selfHidden) continue;
          buildLooseText(ch, el, cs).forEach(function (n) { items.push({ node: n, z: 0, order: order++ }); });
        } else if (ch.nodeType === 1) {
          if (ch.tagName === 'SLOT') {
            ch.assignedNodes({ flatten: true }).forEach(function (an) {
              if (an.nodeType === 1) walk(an).forEach(function (n) { items.push({ node: n, z: n.z || 0, order: order++ }); });
              else if (an.nodeType === 3 && an.parentElement) buildLooseText(an, an.parentElement, getComputedStyle(an.parentElement)).forEach(function (n) { items.push({ node: n, z: 0, order: order++ }); });
            });
            continue;
          }
          var ccs = getComputedStyle(ch);
          var cz = zOf(ccs, ch);
          walk(ch).forEach(function (n) { items.push({ node: n, z: n.z != null ? n.z : cz, order: order++ }); });
        }
      }
      children = sortByZ(items);
    }

    if (!boxy) {
      // A transparent wrapper with a z-index is still a stacking context: everything
      // inside it paints at the wrapper's level, so its children inherit that z.
      var ez = zOf(cs, el);
      if (ez !== 0 && cs.zIndex !== 'auto') children.forEach(function (c) { c.z = ez; });
      // positioned with z-index:auto: its in-flow content paints in the positioned layer too
      else if (cs.position !== 'static') children.forEach(function (c) { if (!c.z) c.z = 0.5; });
      return children; // flatten into parent
    }
    nodeCount++;
    var escaped = [];
    if (!makesStackingContext(cs, el) && el !== body) {
      children = children.filter(function (c) {
        if (typeof c.z === 'number' && c.z >= 1) { escaped.push(c); return false; }
        return true;
      });
      if (escaped.length && clip) {
        // keep the overflow clip for content that escapes to an outer layer
        escaped = [{ kind: 'frame', name: name + ' (overflow)', x: rect.x, y: rect.y, w: rect.w, h: rect.h, fills: [], radius: radius, shadows: [], opacity: 1, clip: true,
          children: escaped, z: Math.max.apply(null, escaped.map(function (c) { return c.z; })) }];
      }
    }
    if (cpr) {
      // clip-path: the frame becomes the clip shape; children keep their page positions
      var clipFrame = {
        kind: 'frame', name: name + ' (clip-path)', x: cpr.x, y: cpr.y, w: cpr.w, h: cpr.h, fills: [], border: null,
        radius: cpr.radius ? [cpr.radius, cpr.radius, cpr.radius, cpr.radius] : null, shadows: [], opacity: opacity, clip: true, z: zOf(cs, el), filter: flt,
        children: [{ kind: 'frame', name: name, x: rect.x, y: rect.y, w: rect.w, h: rect.h, fills: fills, border: border, radius: radius, shadows: [], opacity: 1, clip: !!clip, children: children, z: 0, mask: maskInfo }]
      };
      clipFrame.blend = blendMode;
      return [clipFrame].concat(escaped);
    }
    return [{
      filter: flt,
      kind: 'frame', name: name, x: rect.x, y: rect.y, w: rect.w, h: rect.h,
      fills: fills, border: border, radius: radius, shadows: shadows,
      opacity: opacity, clip: !!clip, children: children, z: zOf(cs, el),
      blur: /blur\(/.test(cs.backdropFilter || '') ? px((cs.backdropFilter.match(/blur\(([^)]+)\)/) || [])[1]) : 0,
      frame: frameInfo, mask: maskInfo, alphaMask: alphaMask, blend: blendMode
    }].concat(escaped);
  }

  var explicitBg = parseColor(getComputedStyle(body).backgroundColor) || parseColor(getComputedStyle(de).backgroundColor);
  var bg = explicitBg || { r: 1, g: 1, b: 1, a: 1 };
  var rootChildren = walk(de);
  return {
    version: 1,
    url: location.href,
    title: document.title,
    width: pageW,
    height: pageH,
    background: bg,
    explicitBackground: !!explicitBg,
    nodes: rootChildren,
    nodeCount: nodeCount,
    frameSeq: frameSeq,
    truncated: nodeCount > MAX_NODES,
    assets: Object.keys(assets),
    fonts: Object.keys(fonts)
  };
};
