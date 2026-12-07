// Panel detection core — pure (no DOM), so it runs in the panel Web
// Worker (panel_worker.js), on the main thread as a fallback, and
// headless under Node for tuning against real pages.
//
//   1. luminance → the page's gutter color from its border (white for
//      most manga, black for some)
//   2. "ink" = anything clearly not gutter-colored; dilated a little so
//      hairline breaks in panel borders don't leak
//   3. flood the gutter in from the page edges
//   4. every connected non-gutter region is a candidate
//   5. regions that art / SFX bridged across a gutter are split along
//      the best straight (possibly slanted) gutter line
//   6. big pieces are panels (convex hull = shape, so slanted panels
//      read right); small ones are "bits" — stray text / SFX / art
//      outside panels, kept because art escaping panels matters later

const PANEL_MIN_AREA = 0.006;   // of page area — below this it's a "bit"
const BIT_MIN_AREA = 0.0002;    // below this it's noise
// a lone balloon: small, roundish (an ellipse fills ~0.79 of its box),
// mostly one blank blob
const FLOAT_MAX = 0.05, FLOAT_FILL_MIN = 0.6, FLOAT_FILL = 0.9, FLOAT_BLOB = 0.5;

// Working resolution (long edge). Panels are big; this keeps a page
// fast while still resolving thin gutters.
export const WORK_SIZE = 900;

/**
 * Full-size RGBA page pixels (`nw`×`nh`) → shapes in natural-image px.
 * Shrinks to WORK_SIZE itself (bilinear) rather than trusting the
 * browser's canvas resampler: Safari and Chrome shrink differently, and
 * borderline gutters / balloon edges came out differently per device.
 */
export function detectFromImage(px, nw, nh, direction = "rtl", opts = {}) {
  // `workWidth`: size the page by its width rather than its long edge — a small scan (850 px
  // wide) is otherwise shrunk and its thin gutters with it.
  const work = opts.workSize || WORK_SIZE;
  const scale = opts.workWidth ? Math.min(1, opts.workWidth / nw) : Math.min(1, work / Math.max(nw, nh));
  const W = Math.max(1, Math.round(nw * scale)), H = Math.max(1, Math.round(nh * scale));
  return detectFromPixels(scale < 1 ? bilinear(px, nw, nh, W, H, scale) : px, W, H, scale, direction, false, opts);
}

export function bilinear(src, nw, nh, W, H, scale) {
  const out = new Uint8ClampedArray(W * H * 4);
  const at = (x, y, c) => src[(Math.min(nh - 1, Math.max(0, y)) * nw + Math.min(nw - 1, Math.max(0, x))) * 4 + c];
  for (let y = 0; y < H; y++) {
    const fy = (y + 0.5) / scale - 0.5, y0 = Math.floor(fy), ay = fy - y0;
    for (let x = 0; x < W; x++) {
      const fx = (x + 0.5) / scale - 0.5, x0 = Math.floor(fx), ax = fx - x0;
      const d = (y * W + x) * 4;
      for (let c = 0; c < 3; c++) {
        out[d + c] =
          (at(x0, y0, c) * (1 - ax) + at(x0 + 1, y0, c) * ax) * (1 - ay) +
          (at(x0, y0 + 1, c) * (1 - ax) + at(x0 + 1, y0 + 1, c) * ax) * ay;
      }
      out[d + 3] = 255;
    }
  }
  return out;
}

/**
 * The canvas-free core: RGBA pixels of the downscaled page (`W`×`H`,
 * `scale` = downscaled / natural) → shapes in natural-image pixels.
 * Split out so it runs headless (Node) for tuning against real pages.
 */
// What the benchmark of 2026-12-07 settled on (32 pages of Kenja no Mago, Spy×Family, One-Punch
// Man and Berserk, hand-counted): each of these mends a page or more and breaks none. The plain
// detector is `{ plain: true }`; any key given overrides its default.
export const DEFAULTS = {
  absorbSmall: true, absorbSmallArea: 0.03, // a small, mostly blank shape is a balloon, not a panel
  absorbOverlap: 0.85,                      // a shape mostly inside a bigger panel's box reads with it
  cornerRect: true, cornerSoft: true,       // a corner panel bounded by an L of gutter
  escalate: true, escalateAbove: 0.7,       // a page read as one big panel is read again, strictly
  bandEnds: true,                           // a thin blank band closed at both ends is drawn, not a gutter
  framedCut: true,                          // an unruled cut framed at both ends runs through one panel's inside
  thinCross: 2,                             // a sealed band crossed by thin lines is drawn (a pilaster)
  escalateUnlessFrames: true, insetFrames: true, // a page-wide picture with a box in it: the box is a panel, no strict re-read
  fragmented: 0.6,                          // a sealed band scattered in pieces along the cut is the drawing's white
  bands: true, // straight bands of the other tone (black gutters on a white page) are gutter
  restLine: true, // a peeled frame's bottom line is followed into the sibling columns
  seenCorner: true, // a frame side with picture beyond it needs a visible corner
  strictInPicture: true, strictInPictureMin: 0.1 // a frame of some size inside a page-wide piece: no blank column through it
};

export function detectFromPixels(px, W, H, scale, direction = "rtl", debug = false, opts = {}) {
  opts = opts && opts.plain ? opts : { ...DEFAULTS, ...(opts || {}) };
  const first = detectOnce(px, W, H, scale, direction, debug, opts);
  // (L) A page that reads as one panel covering nearly all of it is far more often a page
  // whose gutters are too thin for the flood (a seinen page: Berserk's 4–6 px gutters at work
  // size, greyed by the scan and the shrink) than a splash page. Read it once more with a
  // stricter idea of ink, no dilation and the frame breaks closed along lines; take that
  // reading when it finds several panels.
  if (opts && opts.escalate && !opts.escalated && !first.bgDark && first.panels.length <= 1 &&
      (first.panels[0] ? first.panels[0].area : 0) >= (opts.escalateAbove || 0.6)) {
    const again = detectOnce(px, W, H, scale, direction, debug, { ...opts, inkLum: opts.escalateInk || 170, lineClose: true, dilateAbs: 0, escalated: true });
    if (opts.trace) console.log(`  escalate: ${first.panels.length} → ${again.panels.length} panels`);
    if (again.panels.length >= 2) return again;
  }
  return wholeIfNone(first, W, H, scale);
}

// A page with no panel found (a title page: a logo on white) is read as one panel — the page.
function wholeIfNone(result, W, H, scale) {
  if (result.panels.length) return result;
  const inv = 1 / scale, w = W * inv, h = H * inv;
  result.panels = [{ x: 0, y: 0, w, h, area: 1, hull: [[0, 0], [w, 0], [w, h], [0, h]], escapes: [], view: { x: 0, y: 0, w, h }, whole: true }];
  return result;
}

function detectOnce(px, W, H, scale, direction = "rtl", debug = false, opts = {}) {
  const N = W * H;
  const lum = new Uint8Array(N);
  for (let i = 0, j = 0; i < N; i++, j += 4) {
    lum[i] = (px[j] * 77 + px[j + 1] * 150 + px[j + 2] * 29) >> 8;
  }

  // 1. gutter color from a 3px border frame
  let light = 0, dark = 0, edge = 0;
  const frame = 3;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (x >= frame && x < W - frame && y >= frame && y < H - frame) continue;
      const l = lum[y * W + x];
      if (l > 200) light++; else if (l < 55) dark++;
      edge++;
    }
  }
  const bgDark = dark > light * 1.5 && dark > edge * 0.4;

  // 2. ink mask, dilated (separable running max)
  let ink = new Uint8Array(N);
  // (I) `inkLum`: the flood's idea of ink. 215 reads a thin gutter's greyish white (two dark
  // frame lines a few pixels apart, blurred together by the scan and the shrink) as ink.
  const inkLum = (opts && opts.inkLum) || 215;
  for (let i = 0; i < N; i++) ink[i] = bgDark ? (lum[i] > 70 ? 1 : 0) : (lum[i] < inkLum ? 1 : 0);
  // "paper": strictly gutter-colored (pure white / pure black). Thin
  // gutters must be paper — light art between parallel lines (railings,
  // blinds) is close but not paper.
  const paper = new Uint8Array(N);
  for (let i = 0; i < N; i++) paper[i] = bgDark ? (lum[i] < 30 ? 1 : 0) : (lum[i] > 238 ? 1 : 0);
  const inkRaw = ink;
  // (C) the dilation closes hairline breaks in borders, but a seinen page's gutters are 2–3 px at
  // this size and the default radius seals them: `opts.dilate` is the divisor (350 → r≈3).
  // `dilateAbs` fixes the radius whatever the working size: at a larger working size a thin
  // gutter keeps more pixels while a hairline break stays as small as it is.
  const r = opts && opts.dilateAbs != null ? opts.dilateAbs : Math.max(1, Math.round(W / ((opts && opts.dilate) || 350)));
  // (H) The dilation is there to close hairline breaks in frame lines, so the gutter flood does
  // not leak into a panel — but it also seals thin gutters (a seinen page's 4–6 px gutters at this
  // size: every Berserk page read as one or two panels, even at radius 1). Closing the breaks
  // explicitly does the first without the second: along every row and every column, a gap of up
  // to `gap` px between two dark runs each at least `len` px long is filled. A frame line's break
  // is exactly that; a gutter crossed by a row is a light gap between runs only 2–3 px long, left
  // alone. With it the dilation can be 0.
  if (opts && opts.lineClose) {
    ink = closeLineGaps(ink, W, H, opts.lineGap || 4, opts.lineLen || Math.max(12, Math.round(W / 45)), opts.lineThick || 4);
  }
  ink = r > 0 ? dilate(ink, W, H, r) : ink;

  // 3 + 4. flood the gutter in from the page border, label the regions it leaves
  let gutter = flood(ink, W, H, N);
  // (O) Art poking out through a panel's border leaves a gap in the ruled line (Kenja no Mago
  // p. 42: a white pillar runs up through the top border), and the flood comes in through it
  // and down the white inside, cutting the panel in two. Close every gap of up to `neckGap` px
  // in a long thin line and flood again; what the closing sealed off is kept sealed only where
  // it is a dead end — a corridor the open flood reached from one place. A real gutter between
  // two panels that the closing shut at both ends is reached from two places, and is opened again.
  if (opts && opts.neck && !bgDark) {
    const closed = dilate(closeLineGaps(inkRaw, W, H, opts.neckGap || Math.round(W / 40), Math.max(12, Math.round(W / 45)), 4), W, H, r);
    const gClosed = flood(closed, W, H, N);
    const sealed = new Uint8Array(N);
    let sealedN = 0;
    for (let i = 0; i < N; i++) if (gutter[i] && !gClosed[i]) { sealed[i] = 1; sealedN++; }
    if (sealedN) {
      const comp = new Int32Array(N), stack = new Int32Array(N);
      let ids = 0, reopened = 0, kept = 0;
      for (let st = 0; st < N; st++) {
        if (!sealed[st] || comp[st]) continue;
        const id = ++ids; const px = [];
        comp[st] = id; stack[0] = st; let sp = 1;
        while (sp > 0) {
          const i = stack[--sp]; px.push(i);
          const x = i % W;
          if (x > 0 && sealed[i - 1] && !comp[i - 1]) { comp[i - 1] = id; stack[sp++] = i - 1; }
          if (x < W - 1 && sealed[i + 1] && !comp[i + 1]) { comp[i + 1] = id; stack[sp++] = i + 1; }
          if (i >= W && sealed[i - W] && !comp[i - W]) { comp[i - W] = id; stack[sp++] = i - W; }
          if (i < N - W && sealed[i + W] && !comp[i + W]) { comp[i + W] = id; stack[sp++] = i + W; }
        }
        // entrances: clusters of this component's pixels touching the closed flood (8-connected)
        const touch = new Set();
        for (const i of px) {
          const x = i % W;
          if ((x > 0 && gClosed[i - 1]) || (x < W - 1 && gClosed[i + 1]) || (i >= W && gClosed[i - W]) || (i < N - W && gClosed[i + W])) touch.add(i);
        }
        let entrances = 0; const seen = new Set();
        for (const t of touch) {
          if (seen.has(t)) continue;
          entrances++; const q = [t]; seen.add(t);
          while (q.length) {
            const i = q.pop(); const x = i % W, y = (i / W) | 0;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
              const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
              const j = yy * W + xx; if (touch.has(j) && !seen.has(j)) { seen.add(j); q.push(j); }
            }
          }
        }
        const big = px.length > 0.02 * N;
        if (entrances >= 2 || big || entrances === 0) { for (const i of px) gClosed[i] = 1; reopened++; } else kept++;
        if (opts.trace && px.length > 0.0005 * N) console.log(`  neck: sealed area ${(px.length / N * 100).toFixed(2)}% entrances ${entrances}${big ? " big" : ""} → ${entrances >= 2 || big || entrances === 0 ? "opened again" : "kept sealed"}`);
      }
      if (kept) { gutter = gClosed; ink = closed; }
      if (opts.trace) console.log(`  neck: ${ids} sealed area(s), ${kept} kept sealed, ${reopened} opened again`);
    }
  }
  // (A) Gutters of the other colour: a page decided white (or black) at its border can still
  // have gutters of the opposite colour inside (Kenja no Mago ch. 2 p. 15: white margins, black
  // gutters between the panels — the black read as ink, the whole page one region). A gutter
  // whatever its colour is a straight band of flat extreme tone, long, of even thickness, that
  // joins the gutter already found or the page's edge; such bands are made gutter too.
  let bandsMask = null, bandReach = 0, bandsFound = null, gutterBefore = null;
  if (opts && opts.bands) {
    gutterBefore = gutter.slice();
    const found = toneBands(lum, gutter, W, H, bgDark, opts);
    bandsFound = found;
    bandsMask = found && found.mask;
    if (found) bandReach = Math.ceil(found.thick / 2) + 8;
    if (bandsMask) {
      let n = 0;
      for (let i = 0; i < N; i++) if (bandsMask[i] && !gutter[i]) { gutter[i] = 1; n++; }
      if (opts.trace) console.log(`  bands: ${(n / N * 100).toFixed(1)}% of the page made gutter`);
    }
  }
  let { label, regions } = labelRegions(gutter, W, H, N);
  if (bandsMask && bandsFound) {
    const kept = bandSides(bandsFound.list, label, regions, W, H, opts);
    if (kept.length < bandsFound.list.length) {
      for (const b of bandsFound.list) if (!kept.includes(b)) for (const i of b.cells) if (!gutterBefore[i]) gutter[i] = 0;
      for (const b of kept) for (const i of b.cells) gutter[i] = 1;
      bandsMask = new Uint8Array(N); for (const b of kept) for (const i of b.cells) bandsMask[i] = 1;
      if (!kept.length) bandsMask = null;
      ({ label, regions } = labelRegions(gutter, W, H, N));
    }
  }

  // 5. split regions that art / SFX bridged across a gutter
  const geo = { W, H, label, paper, inkRaw, inkD: ink, halo: r, lum, bgDark, opts, bands: bandsMask, bandReach };
  if (opts && opts.trace) console.log(`  flood: ${regions.length} regions, bgDark ${bgDark}, dilation ${r}, biggest ${(Math.max(...regions.map((q) => q.area)) / N * 100).toFixed(0)}%`);
  // (N) A caption box drawn across a panel's border opens the panel to the page: the flood runs
  // in through the box and the panel's blank inside reads as gutter, leaving only its ink as the
  // region (Kenja no Mago p. 6: the eye's upper half lost; p. 7: the top panel). The frame finder
  // still sees the panel's drawn sides — a frame rejected only because its inside is "gutter",
  // with art inside and no gutter row running through. Its sides are drawn into the ink and the
  // flood run again, now kept out.
  if (opts && opts.reclaim && !bgDark) {
    const leaked = findFrames(geo, true).leaked || [];
    const used = [];
    for (const q of leaked.sort((a, b) => b.area - a.area)) {
      const cx = q.pts.reduce((a, p) => a + p[0], 0) / 4, cy = q.pts.reduce((a, p) => a + p[1], 0) / 4;
      if (used.some((u) => inQuad(u.pts, cx, cy))) continue;
      used.push(q);
      for (let k = 0; k < 4; k++) {
        const [ax, ay] = q.pts[k], [bx, by] = q.pts[(k + 1) % 4];
        const n = Math.ceil(Math.hypot(bx - ax, by - ay) * 2);
        for (let t = 0; t <= n; t++) {
          const x = Math.round(ax + ((bx - ax) * t) / n), y = Math.round(ay + ((by - ay) * t) / n);
          for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const xx = x + dx, yy = y + dy;
            if (xx >= 0 && yy >= 0 && xx < W && yy < H) ink[yy * W + xx] = 1;
          }
        }
      }
    }
    if (used.length) {
      gutter = flood(ink, W, H, N); ({ label, regions } = labelRegions(gutter, W, H, N));
      geo.label = label; geo.inkD = ink;
      if (opts.trace) console.log(`  reclaim: ${used.length} leaked frame(s) closed →`, used.map((q) => q.pts.map(([x, y]) => `${Math.round(x)},${Math.round(y)}`).join(" ")).join(" | "), `; now ${regions.length} regions`);
    }
  }
  const minPanelPx = PANEL_MIN_AREA * N;
  const pieces = [];
  // (V) A region covering most of the page with drawn frames inside it is a page-wide picture
  // with panels set into it (Kenja no Mago ch. 2 p. 2: a building across the page, the boy in
  // a box at its foot): the frames are the panels and the picture is one more. Its own white
  // bands — the pilasters — are not gutters, so no line cut is looked for in it.
  let framesEarly = null;
  const framesFirst = opts && opts.framesFirst && !bgDark ? regions.filter((g) => g.area >= (opts.framesFirstArea || 0.6) * N) : [];
  const wholePicture = new Set();
  if (framesFirst.length) {
    framesEarly = findFrames(geo);
    for (const g of framesFirst) {
      const inside = framesEarly.filter((f) => {
        const cx = f.pts.reduce((a, p) => a + p[0], 0) / 4, cy = f.pts.reduce((a, p) => a + p[1], 0) / 4;
        return label[Math.round(cy) * W + Math.round(cx)] === g.id && f.area < 0.5 * g.area;
      });
      if (inside.length) { wholePicture.add(g); if (opts.trace) console.log(`  whole picture: region ${(g.area / N * 100).toFixed(0)}% with ${inside.length} frame(s) in it — no line cuts`); }
    }
  }
  for (const g of regions) {
    if (wholePicture.has(g)) pieces.push(g);
    else if (g.area >= minPanelPx) splitRegion(geo, g, minPanelPx, 0, pieces);
    else pieces.push(g);
  }
  const stage = (what) => { if (opts && opts.trace) console.log(`  pieces after ${what}: ${pieces.filter((q) => q.area >= minPanelPx).map((q) => `${q.minX},${q.minY}-${q.maxX},${q.maxY} ${(q.area / N * 100).toFixed(1)}%`).join(" | ")}`); };
  stage("cuts");
  for (let k = pieces.length - 1; k >= 0; k--) {
    if (pieces[k].area < minPanelPx) continue;
    // A slanted panel's biggest upright ruled rectangle stops short of
    // its slanted side; the bleed trim keeps the whole panel (the slant
    // edge is closed by the gutter) — prefer whichever keeps more panel.
    const peel = peelRuledRect(geo, pieces[k]), trim = trimToRuledBox(geo, pieces[k]);
    const peeled = peel && trim ? (trim[0].area > peel[0].area ? trim : peel) : peel || trim;
    if (peeled) pieces.splice(k, 1, ...peeled);
  }

  if (opts.restLine) { extendRestLines(geo, pieces, minPanelPx); stage("rest lines"); }
  stage("peel/trim");
  // 5b. drawn frames inside a piece split it: the frames are panels, the
  // art left outside them a borderless one
  const frames = framesEarly || findFrames(geo);
  if (opts && opts.trace) console.log(`  frames: ${frames.length}`, frames.slice(0, 6).map((f) => f.pts.map(([x, y]) => `${Math.round(x)},${Math.round(y)}`).join(" ")).join(" | "));
  let framesInside = 0;
  for (let k = pieces.length - 1; k >= 0; k--) {
    if (pieces[k].area < minPanelPx) continue;
    if (pieces[k].area >= 0.6 * N) {
      framesInside += frames.filter((f) => {
        const cx = f.pts.reduce((a, q) => a + q[0], 0) / 4, cy = f.pts.reduce((a, q) => a + q[1], 0) / 4;
        return f.area < 0.5 * pieces[k].area && inside(geo, pieces[k], Math.round(cx), Math.round(cy));
      }).length;
    }
    const parts = splitByFrames(geo, pieces[k], frames, minPanelPx);
    if (parts) pieces.splice(k, 1, ...parts);
  }
  if (opts && opts.trace && framesInside) console.log(`  frames inside a page-wide piece: ${framesInside}`);

  stage("frames");
  // 6. shape each piece from its row extents, back in natural-image px
  const inv = 1 / scale;
  const shapes = pieces
    .filter((g) => g.area / N >= BIT_MIN_AREA)
    .map((g) => {
      const pts = [];
      const rows = new Map(); // work-px row → [lo, hi], the real (non-convex) shape
      let paperN = 0;
      for (let y = g.minY; y <= g.maxY; y++) {
        let lo = -1, hi = -1;
        for (let x = g.minX; x <= g.maxX; x++) {
          if (inside(geo, g, x, y)) { if (lo < 0) lo = x; hi = x; paperN += geo.paper[y * W + x]; }
        }
        if (lo >= 0) { pts.push(lo, y, hi + 1, y, lo, y + 1, hi + 1, y + 1); rows.set(y, [lo, hi + 1]); }
      }
      let box = { x0: g.minX, y0: g.minY, x1: g.maxX + 1, y1: g.maxY + 1 };
      if (g.frameRest && !g.restWhole) {
        // (a slice cut off level by extendRestLines has no such strips: it keeps its whole shape)
        // art left beside cut-out frames keeps hairline strips of their
        // borders: shape it from its main body only — per row its longest
        // unbroken run, then the biggest run of rows more than a sliver wide
        for (const y of rows.keys()) {
          let best = null, start = -1;
          for (let x = g.minX; x <= g.maxX + 1; x++) {
            const on = x <= g.maxX && inside(geo, g, x, y);
            if (on && start < 0) start = x;
            if (!on && start >= 0) {
              if (!best || x - start > best[1] - best[0]) best = [start, x];
              start = -1;
            }
          }
          if (best) rows.set(y, best);
        }
        const minW = REST_ROW_MIN * W;
        let best = null, cur = null, last = -9;
        for (const [y, [lo, hi]] of [...rows].sort((a, b) => a[0] - b[0])) {
          if (hi - lo < minW) continue;
          if (!cur || y - last > 2) { cur = { rows: [], mass: 0 }; }
          cur.rows.push([y, lo, hi]); cur.mass += hi - lo; last = y;
          if (!best || cur.mass > best.mass) best = cur;
        }
        if (best) {
          // and not a row far wider than the body (a frame's border line
          // left running along its edge)
          const widths = best.rows.map(([, lo, hi]) => hi - lo).sort((p, q) => p - q);
          const med = widths[widths.length >> 1];
          best.rows = best.rows.filter(([, lo, hi]) => hi - lo <= REST_ROW_WIDE * med);
          pts.length = 0; rows.clear();
          box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
          for (const [y, lo, hi] of best.rows) {
            pts.push(lo, y, hi, y, lo, y + 1, hi, y + 1); rows.set(y, [lo, hi]);
            box.x0 = Math.min(box.x0, lo); box.x1 = Math.max(box.x1, hi);
            box.y0 = Math.min(box.y0, y); box.y1 = Math.max(box.y1, y + 1);
          }
        }
      }
      const escapes = (g.escapes || []).map((e) => ({
        sure: e.sure,
        balloon: !!e.balloon,
        hull: convexHull(e.pts).map(([x, y]) => [x * inv, y * inv])
      }));
      const vx0 = Math.min(g.minX, ...(g.escapes || []).map((e) => e.minX));
      const vy0 = Math.min(g.minY, ...(g.escapes || []).map((e) => e.minY));
      const vx1 = Math.max(g.maxX + 1, ...(g.escapes || []).map((e) => e.maxX));
      const vy1 = Math.max(g.maxY + 1, ...(g.escapes || []).map((e) => e.maxY));
      const fill = g.area / ((g.maxX - g.minX + 1) * (g.maxY - g.minY + 1));
      const blob = g.area / N < FLOAT_MAX && fill >= FLOAT_FILL_MIN && fill < FLOAT_FILL ? paperBlob(geo, g) : 0;
      return {
        rows,
        paperShare: g.area ? paperN / g.area : 0,
        floating: blob >= FLOAT_BLOB,
        frameRest: !!g.frameRest, restLine: !!g.restLine,
        bleed: !!g.bleed,
        x: box.x0 * inv, y: box.y0 * inv,
        w: (box.x1 - box.x0) * inv, h: (box.y1 - box.y0) * inv,
        area: g.area / N,
        hull: convexHull(pts).map(([x, y]) => [x * inv, y * inv]),
        // art escaping the panel (drawn over a neighbour), and the box a
        // panel view must show to include it
        escapes,
        view: { x: vx0 * inv, y: vy0 * inv, w: (vx1 - vx0) * inv, h: (vy1 - vy0) * inv }
      };
    });

  // bleed (tone / gradient outside a fully ruled panel) is background,
  // drawn like the stray bits
  if (opts && opts.trace) for (const sh of shapes) console.log(`  shape ${Math.round(sh.x)},${Math.round(sh.y)} ${Math.round(sh.w)}×${Math.round(sh.h)} area ${(sh.area * 100).toFixed(1)}% paper ${sh.paperShare.toFixed(2)}${sh.floating ? " floating" : ""}${sh.bleed ? " bleed" : ""}${sh.frameRest ? " frameRest" : ""}`);
  const pool = mergeFrameRests(shapes.filter((s) => !s.bleed), W * inv, H * inv, scale);
  // (B) a small shape that is mostly blank paper is a balloon or a caption standing on the page,
  // not a panel; (D) a narrow column of mostly blank paper is a line of narration beside the
  // panels. Both read as bits — with the nearest panel, as the view's escapes do.
  const blankish = (s) => {
    const aspect = Math.max(s.w, s.h) / Math.max(1, Math.min(s.w, s.h));
    if (opts && (opts.absorb || opts.absorbSmall) && s.area < (opts.absorbSmallArea || 0.08) && s.paperShare >= 0.55) return true;
    if (opts && (opts.absorb || opts.absorbNarrow) && s.area < 0.14 && aspect >= 2.5 && s.paperShare >= 0.5) return true;
    return false;
  };
  const merged = attachFloating(mergeSlivers(pool.filter((s) => s.area >= PANEL_MIN_AREA && !blankish(s))), Math.max(W, H) * inv);
  // A "panel" lying wholly inside another one's box is something drawn in
  // it — a speech balloon cut loose when the page flood ran into an
  // open-edged panel's blank areas. It reads with its container. (B) One
  // mostly inside — an inset map or a caption box against the frame — too.
  // (by the host's real rows — an L-shaped host's box covers the panel cut out of its corner)
  const boxShare = (p, q) => {
    const x0 = Math.max(p.x, q.x), y0 = Math.max(p.y, q.y), x1 = Math.min(p.x + p.w, q.x + q.w), y1 = Math.min(p.y + p.h, q.y + q.h);
    return x1 > x0 && y1 > y0 ? ((x1 - x0) * (y1 - y0)) / Math.max(1, p.w * p.h) : 0;
  };
  const overlapShare = (p, q) => { const rows = withinShare(p, q, scale); return rows >= (opts.overlapRows || 0.2) ? Math.max(rows, boxShare(p, q)) : rows; };
  const nested = merged.filter((p) => merged.some((q) => q !== p && q.area > p.area && (within(p, q, scale) || (opts && (opts.absorb || opts.absorbOverlap) && overlapShare(p, q) >= (opts.absorbOverlap || 0.7)))));
  const panels = orderPanels(merged.filter((p) => !nested.includes(p)), direction);
  const bits = [...shapes.filter((s) => s.bleed), ...pool.filter((s) => s.area < PANEL_MIN_AREA || blankish(s)), ...nested];
  // (L) a caption standing on the page beside a borderless panel's art, in its band and in no
  // other panel's box, reads with it (the line at the right of the boy's face, Kenja no Mago
  // ch. 2 p. 6): the panel's view takes it in, as it does an escape
  if (opts && opts.restLine) {
    const pw = W * inv;
    for (const b of pool) {
      if (b.bleed || b.area >= PANEL_MIN_AREA || b.w * b.h < 0.002 * pw * H * inv || !(b.paperShare >= 0.5)) continue;
      let host = null, gapBest = 0.15 * pw;
      for (const q of panels) {
        if (!q.restLine) continue;
        const ov = Math.min(b.y + b.h, q.y + q.h) - Math.max(b.y, q.y);
        const gap = Math.max(b.x, q.x) - Math.min(b.x + b.w, q.x + q.w);
        if (ov < 0.8 * b.h || gap > gapBest) continue;
        if (panels.some((o) => o !== q && boxShare(b, o) > 0)) continue;
        gapBest = gap; host = q;
      }
      if (!host) continue;
      host.escapes.push({ sure: true, balloon: true, hull: b.hull });
      const v = host.view, x0 = Math.min(v.x, b.x), y0 = Math.min(v.y, b.y);
      host.view = { x: x0, y: y0, w: Math.max(v.x + v.w, b.x + b.w) - x0, h: Math.max(v.y + v.h, b.y + b.h) - y0 };
    }
  }
  for (const sh of [...shapes, ...pool]) { delete sh.rows; delete sh.frameRest; delete sh.restLine; delete sh.floating; delete sh.paperShare; }
  return debug ? { panels, bits, bgDark, gutter, W, H, framesInside } : { panels, bits, bgDark, framesInside };
}

// ── Tone bands (gutters of the other colour) ───────────────────────────────────────────────
//
// Runs of extreme tone (near black on a white page, near white on a black one) at least
// BAND_RUN of the page long, row by row and column by column, grouped into bands; a band is a
// gutter when it is thin and even (its thickness along its length barely changes — dark art
// is ragged, a black panel is thick), long, and one of its ends meets the gutter flood or the
// page's edge (a gutter leads somewhere; a black bar drawn inside a panel stops in the art).
const BAND_RUN = 0.18;      // a run along the band, share of the page's extent
const BAND_THICK = 0.06;    // the band's thickness at most this share of the page
const BAND_MIN = 2;         // ...and at least this many px
const BAND_EVEN = 0.25;     // thickness spread (p90 − p10) at most this share of its median, + 2 px
const BAND_DARK = 50, BAND_LIGHT = 215;
const BAND_REACH = 0.4;     // how far past its end a band may cross art to reach gutter…
const BAND_TONE = 0.25;     // …with its tone along this much of the way

function toneBands(lum, gutter, W, H, bgDark, opts) {
  const N = W * H;
  const extreme = new Uint8Array(N);
  for (let i = 0; i < N; i++) extreme[i] = bgDark ? (lum[i] > BAND_LIGHT ? 1 : 0) : (lum[i] < BAND_DARK ? 1 : 0);
  const out = new Uint8Array(N);
  let any = false, maxThick = 0;
  const list = [];
  for (const horizontal of [true, false]) {
    const along = horizontal ? W : H, across = horizontal ? H : W;
    const at = (a, c) => (horizontal ? c * W + a : a * W + c); // a: along, c: across
    // the long runs on each line across
    const cand = new Uint8Array(N);
    const minRun = Math.round(BAND_RUN * along);
    for (let c = 0; c < across; c++) {
      let start = -1;
      for (let a = 0; a <= along; a++) {
        const on = a < along && extreme[at(a, c)];
        if (on && start < 0) start = a;
        if (!on && start >= 0) { if (a - start >= minRun) for (let k = start; k < a; k++) cand[at(k, c)] = 1; start = -1; }
      }
    }
    // bands: connected candidates
    const seen = new Uint8Array(N), stack = new Int32Array(N);
    for (let s0 = 0; s0 < N; s0++) {
      if (!cand[s0] || seen[s0]) continue;
      const px = []; seen[s0] = 1; stack[0] = s0; let sp = 1;
      while (sp) {
        const i = stack[--sp]; px.push(i);
        const x = i % W, y = (i / W) | 0;
        if (x > 0 && cand[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; stack[sp++] = i - 1; }
        if (x < W - 1 && cand[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; stack[sp++] = i + 1; }
        if (y > 0 && cand[i - W] && !seen[i - W]) { seen[i - W] = 1; stack[sp++] = i - W; }
        if (y < H - 1 && cand[i + W] && !seen[i + W]) { seen[i + W] = 1; stack[sp++] = i + W; }
      }
      // thickness at each place along it
      const thick = new Map();
      let a0 = Infinity, a1 = -1;
      for (const i of px) {
        const a = horizontal ? i % W : (i / W) | 0;
        thick.set(a, (thick.get(a) || 0) + 1);
        if (a < a0) a0 = a; if (a > a1) a1 = a;
      }
      const ts = [...thick.values()].sort((p, q) => p - q);
      const med = ts[ts.length >> 1], p10 = ts[Math.floor(ts.length * 0.1)], p90 = ts[Math.floor(ts.length * 0.9)];
      const len = a1 - a0 + 1;
      // a margin strip along the page's edge may be wider than a gutter
      let edgeSide = 0;
      for (const i of px) { const c = horizontal ? (i / W) | 0 : i % W; if (c <= 1 || c >= across - 2) edgeSide++; }
      const margin = edgeSide >= 0.7 * thick.size;
      const thin = med >= Math.max(BAND_MIN, Math.round(SLANT_MIN_THICK * Math.min(W, H))) && med <= (margin ? 2 * BAND_THICK : BAND_THICK) * across;
      // even: most of its length within a quarter of the median (art crossing a gutter thins it
      // in places, which is fine; dark art is uneven everywhere)
      const near = ts.filter((t) => Math.abs(t - med) <= BAND_EVEN * med + 2).length;
      const even = near >= 0.7 * ts.length;
      const long = len >= minRun && thick.size >= 0.85 * len;
      // its ends: BOTH must lead somewhere — the gutter flood, a band already taken, or the
      // page's edge — straight away, or along its centre line across some art (a head crossing
      // a gutter) as long as the band's tone keeps showing on the way. A dark area inside a
      // panel touches the page's edge at one end at most and stops in the art at the other.
      let cSum = 0, cN = 0;
      for (const i of px) { cSum += horizontal ? (i / W) | 0 : i % W; cN++; }
      const cMid = Math.round(cSum / cN);
      const leads = (from, dir) => {
        const reach = Math.round(BAND_REACH * along);
        let tone = 0;
        // (from a few px inside its own end: a band ending where it meets another band of the
        // other direction shares those last rows with it)
        for (let d = -4; d <= reach; d++) {
          const a = from + dir * d;
          if (a < 0 || a >= along) return true;
          const j = at(a, cMid);
          if (gutter[j] || out[j]) return d <= 10 || tone >= BAND_TONE * d;
          if (d > 0 && extreme[j]) tone++;
        }
        return false;
      };
      const joins = leads(a0, -1) && leads(a1, 1);
      // its long sides: per place along it, the gutter flood just beyond either side
      const ext = new Map();
      for (const i of px) {
        const a = horizontal ? i % W : (i / W) | 0, c = horizontal ? (i / W) | 0 : i % W;
        const e = ext.get(a); if (!e) ext.set(a, [c, c]); else { if (c < e[0]) e[0] = c; if (c > e[1]) e[1] = c; }
      }
      const byWhite = sideFlood(ext, gutter, W, H, horizontal);
      const ok = thin && even && long && joins && !byWhite;
      if (opts.trace && px.length > 0.001 * N) console.log(`  band ${horizontal ? "h" : "v"} ${a0}–${a1} ${horizontal ? `y≈${Math.round(px.reduce((s, i) => s + ((i / W) | 0), 0) / px.length)}` : `x≈${Math.round(px.reduce((s, i) => s + (i % W), 0) / px.length)}`} len ${len} thick ${med} (p10 ${p10} p90 ${p90}) ${margin ? "margin " : ""}even ${(near / ts.length).toFixed(2)} ${thin ? "" : "THICK "}${even ? "" : "RAGGED "}${long ? "" : "SHORT "}${joins ? "" : "CLOSED "}${byWhite ? "BESIDE-GUTTER " : ""}→ ${ok ? "gutter" : "art"}`);
      if (ok) { any = true; maxThick = Math.max(maxThick, med); for (const i of px) out[i] = 1; list.push({cells: px, ext, horizontal}); }
    }
  }
  // (A2) slanted bands: a thick drawn divider between two panels (Kenja no Mago ch. 2 p. 15: a
  // black bar sloped 1 in 10 between the shouting boy and the king, ~18 px where frame lines
  // are 3). Lines x = o + s·(y − mid) (and y = o + s·(x − mid)) are walked for their longest
  // dark run; neighbouring offsets with long overlapping runs make a band. A slanted band must
  // be thicker than a frame line, and BOTH its ends must reach gutter (the flood, a band found
  // above) or the page's edge: a long straight dark stroke inside a panel stops in the art.
  if (opts.slantBands !== false) {
    const gut = (x, y) => x < 1 || y < 1 || x >= W - 1 || y >= H - 1 || gutter[y * W + x] || out[y * W + x];
    const minT = Math.max(3, Math.round(SLANT_MIN_THICK * Math.min(W, H)));
    const slants = [];
    for (const vertical of [true, false]) {
      const along = vertical ? H : W, across = vertical ? W : H, maxS = vertical ? 0.3 : 0.15, mid = along / 2;
      const minRun = Math.round(0.25 * along);
      for (let s = -maxS; s <= maxS + 1e-9; s += 0.02) {
        if (Math.abs(s) < 0.01) continue; // the row / column pass has these
        const lo = Math.floor(-Math.abs(s) * mid) - 1, hi = across + Math.ceil(Math.abs(s) * mid) + 1;
        const runs = new Map(); // offset → [a0, a1] of its longest dark run
        for (let o = lo; o < hi; o++) {
          let best = 0, b0 = 0, start = -1;
          for (let a = 0; a <= along; a++) {
            let on = false;
            if (a < along) {
              const c = Math.round(o + s * (a - mid));
              if (c >= 0 && c < across) on = !!extreme[vertical ? a * W + c : c * W + a];
            }
            if (on && start < 0) start = a;
            if (!on && start >= 0) { if (a - start > best) { best = a - start; b0 = start; } start = -1; }
          }
          if (best >= minRun) runs.set(o, [b0, b0 + best - 1]);
        }
        // groups of neighbouring offsets
        const offs = [...runs.keys()].sort((p, q) => p - q);
        for (let k = 0; k < offs.length; ) {
          let e = k;
          while (e + 1 < offs.length && offs[e + 1] === offs[e] + 1) e++;
          const group = offs.slice(k, e + 1);
          k = e + 1;
          const t = group.length;
          if (t < minT || t > BAND_THICK * across) continue;
          // the stretch all of the group shares
          let a0 = -Infinity, a1 = Infinity;
          for (const o of group) { const [p, q] = runs.get(o); a0 = Math.max(a0, p); a1 = Math.min(a1, q); }
          if (a1 - a0 + 1 < minRun) continue;
          const mo = group[group.length >> 1];
          const ptAt = (a) => { const c = Math.round(mo + s * (a - mid)); return vertical ? [c, a] : [a, c]; };
          const endJoins = (a, dir) => {
            for (let d = 0; d <= 10; d++) { const [x, y] = ptAt(a + dir * d); if (gut(x, y)) return true; }
            return false;
          };
          const ext = new Map();
          for (let a = a0; a <= a1; a++) ext.set(a, [Math.round(group[0] + s * (a - mid)), Math.round(group[group.length - 1] + s * (a - mid))]);
          const ends = endJoins(a0, -1) && endJoins(a1, 1), byWhite = ends && sideFlood(ext, gutter, W, H, !vertical);
          const ok = ends && !byWhite;
          if (opts.trace) console.log(`  slant band ${vertical ? "v" : "h"} s${s.toFixed(2)} at ${mo} ${a0}–${a1} thick ${t} → ${ok ? "gutter" : byWhite ? "art (the gutter along a side)" : "art (an end in the art)"}`);
          if (!ok) continue;
          const cells = [];
          for (const o of group) for (let a = a0; a <= a1; a++) {
            const c = Math.round(o + s * (a - mid));
            if (c >= 0 && c < across) cells.push(vertical ? a * W + c : c * W + a);
          }
          slants.push({s, t, cells, vertical});
        }
      }
    }
    // a dark block gives a band at a whole fan of slopes; a drawn divider at one or two
    const owner = new Int32Array(N).fill(-1);
    const parent = slants.map((_, k) => k);
    const find = (k) => (parent[k] === k ? k : (parent[k] = find(parent[k])));
    slants.forEach((b, k) => { for (const i of b.cells) { if (owner[i] >= 0) parent[find(k)] = find(owner[i]); else owner[i] = k; } });
    const fans = new Map();
    slants.forEach((b, k) => { const r = find(k); const f = fans.get(r) || {lo: Infinity, hi: -Infinity}; f.lo = Math.min(f.lo, b.s); f.hi = Math.max(f.hi, b.s); fans.set(r, f) });
    slants.forEach((b, k) => {
      const f = fans.get(find(k));
      if (f.hi - f.lo > SLANT_FAN) { if (opts.trace && b === slants.find((q, j) => find(j) === find(k))) console.log(`  slant bands over slopes ${f.lo.toFixed(2)}…${f.hi.toFixed(2)}: a dark block, not a divider`); return }
      any = true; maxThick = Math.max(maxThick, b.t);
      for (const i of b.cells) out[i] = 1;
      list.push({cells: b.cells, slant: b});
    });
  }
  return any ? {mask: out, thick: maxThick, list} : null;
}
const SLANT_MIN_THICK = 0.006;
const SLANT_FAN = 0.05;        // bands at slopes further apart than this over one place: a block

// A band is kept when there is room for a panel on each side of it: a strip of dark clothing
// near the foot of the page has only a sliver of page beyond it (Kenja no Mago ch. 2 p. 10: the
// king's robe, 7% of the page from the bottom edge); a gutter has a panel on each side. A band
// lying on the page's edge (a margin) has the edge for its outer side. (Measuring the art beyond
// a band instead failed where a panel's white inside is flooded.)
const BAND_SIDE_ROOM = 0.1;
const BAND_MARGIN_LEN = 0.6; // a margin band runs along this much of its edge
function bandSides(list, label, regions, W, H, opts) {
  const kept = [];
  for (const b of list) {
    let x0 = W, x1 = 0, y0 = H, y1 = 0;
    for (const i of b.cells) { const x = i % W, y = (i / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const horizontal = x1 - x0 >= y1 - y0;
    const lo = horizontal ? y0 : x0, hi = horizontal ? H - 1 - y1 : W - 1 - x1, extent = horizontal ? H : W;
    // on the page's edge it is a margin only when it runs along most of that edge; a dark
    // patch of art bleeding off the page is shorter
    const length = horizontal ? x1 - x0 + 1 : y1 - y0 + 1, edgeLong = length >= BAND_MARGIN_LEN * (horizontal ? W : H);
    const room = (gap) => (gap <= 1 && edgeLong) || gap >= BAND_SIDE_ROOM * extent;
    const ok = room(lo) && room(hi);
    if (opts.trace) console.log(`  band ${x0},${y0}-${x1},${y1}: ${lo} / ${hi} px to the page's edges → ${ok ? "kept" : "dropped, a sliver beyond it"}`);
    if (ok) kept.push(b);
  }
  return kept;
}

// A band with the page's gutter just beyond one of its long sides over much of its length is
// the inside of a dark panel lying by the gutter (One-Punch Man p. 8: a black panel round a white
// balloon), not a gutter of its own: a gutter band has panels on both sides. `ext`: place along
// → [first, last] across.
function sideFlood(ext, gutter, W, H, horizontal) {
  let n = 0, lo = 0, hi = 0;
  for (const [a, [c0, c1]] of ext) {
    n++;
    let l = false, h = false;
    for (let d = 1; d <= 6 && !(l && h); d++) {
      const p0 = c0 - d, p1 = c1 + d;
      const i0 = horizontal ? p0 * W + a : a * W + p0, i1 = horizontal ? p1 * W + a : a * W + p1;
      const in0 = p0 >= 0 && (horizontal ? p0 < H : p0 < W), in1 = p1 >= 0 && (horizontal ? p1 < H : p1 < W);
      if (in0 && gutter[i0]) l = true;
      if (in1 && gutter[i1]) h = true;
    }
    if (l) lo++; if (h) hi++;
  }
  return n > 0 && Math.max(lo, hi) > 0.5 * n;
} // a slanted band is thicker than this share of the page (frame lines are thinner)

// ── Splitting merged panels ────────────────────────────────────────────
//
// When art crosses a gutter, two panels flood-fill as one region. The
// gutter is still there, just interrupted: a straight (possibly
// slanted) line through the region that runs mostly outside it is a cut.
// Panel interiors never count as "outside" — white inside a panel isn't
// reachable by the gutter flood — so cuts don't slice through panels.

const CUT_MIN = 0.45;       // gutter share of the line (vs. art bridging it)
const OPEN_SPAN = 0.25;     // ...or open gutter over this share of the line
const CUT_MIN_OPEN = 0.35;  // ...with at least this gutter share
const CUT_SLANT = 0.15;     // max slope as a fraction of the region span
const CUT_SLANT_STEEP = 0.75; // ...tried further, for open gutters only (see findCut)
const STEEP_OPEN = 0.4;     // a steep cut must be open gutter over this share of its length
const MAX_SPLIT_DEPTH = 6;
const SPLIT_MIN_AREA = 0.02; // each side of a cut keeps ≥ 2% of the page

// A piece = a labelled region narrowed by half-plane cuts.
function inside(geo, g, x, y) {
  if (geo.label[y * geo.W + x] !== g.id) return false;
  for (const r of g.rects || []) {
    const inRect = x >= r.l && x <= r.r && y >= r.t && y <= r.b;
    if (inRect !== r.keep) return false;
  }
  for (const q of g.quads || []) {
    if (inQuad(q.pts, x, y) !== q.keep) return false;
  }
  for (const c of g.cuts) {
    const side = (c.bx - c.ax) * (y - c.ay) - (c.by - c.ay) * (x - c.ax);
    if ((side > 0) !== c.keep) return false;
  }
  return true;
}

function splitRegion(geo, g, minPanelPx, depth, out) {
  const cut = depth < MAX_SPLIT_DEPTH && findCut(geo, g, minPanelPx);
  if (!cut) { out.push(g); return; }
  // (P) A ruled blank band that is closed by an unbroken frame line at both ends (the page's
  // edge counting as one where the scan is cropped to the frame) is something drawn inside
  // the panel — a white pillar between two lines on Kenja no Mago p. 42 read as a thin gutter
  // and cut the panel in two. A real gutter breaks the frame where it meets it.
  if (!cut.rect && geo.opts && geo.opts.ruledEnds && cut.open < FRAMED_OPEN && framedEnds(geo, g, cut, true) === 2) {
    if (geo.opts.trace) console.log(`  cut refused: ruled band framed at both ends (${cut.ax},${cut.ay})→(${cut.bx},${cut.by}) open ${cut.open.toFixed(2)}`);
    out.push(g); return;
  }
  // (R) A cut with an unbroken frame line across both of its ends (the page's edge counting
  // where the scan is cropped) and no ruling along it runs through one panel's own blank
  // inside — flood that leaked into the panel between two pieces of its art (Kenja no Mago
  // p. 30: the top panel cut between the boy and the speed lines). A real gutter breaks the
  // frame where it meets it, and is ruled by the frames on its sides.
  // (and the piece spans the whole cut: a gutter that dies against another panel's border is
  // framed at that end too, but opens out at its other end, beyond the piece)
  if (!cut.rect && geo.opts && geo.opts.framedCut && framedEnds(geo, g, cut, true, true) === 2 &&
      framedEnds.last.last - framedEnds.last.first >= 0.9 * framedEnds.last.ll && ruledRun(geo, cut) < RULED_RUN) {
    if (geo.opts.trace) console.log(`  cut refused: framed at both ends, unruled (${cut.ax},${cut.ay})→(${cut.bx},${cut.by}) open ${cut.open.toFixed(2)}`);
    out.push(g); return;
  }
  // (T) A cut with (nearly) no flood along it rests on thin blank bands the dilation is taken to
  // have sealed. Checked against a strict reading of the page — ink darker than 170, no
  // dilation, line breaks closed — in which a real sealed gutter opens to the page border, and
  // a band drawn inside the art (the white pilasters of a building across a whole page, Kenja
  // no Mago ch. 2 p. 2: cut into eight) does not.
  if (!cut.rect && geo.opts && geo.opts.verifyCuts && cut.open < VERIFY_OPEN) {
    const share = bandFlooded(geo, g, cut);
    if (share < (geo.opts.verifyMin != null ? geo.opts.verifyMin : VERIFY_MIN)) {
      if (geo.opts.trace) console.log(`  cut refused: band not a gutter in the strict reading (${(share * 100).toFixed(0)}% flooded) (${cut.ax},${cut.ay})→(${cut.bx},${cut.by}) open ${cut.open.toFixed(2)}`);
      out.push(g); return;
    }
  }
  // (U) The picture continues across a drawn band: the ink just beside the band on one side
  // rises and falls along the cut the way it does on the other (a building's floors and
  // cornices run on across its pilasters — Kenja no Mago ch. 2 p. 2, a page-wide building, was
  // cut into eight strips). Across a gutter the two panels' pictures have nothing in common.
  if (!cut.rect && geo.opts && geo.opts.continuity && cut.open < VERIFY_OPEN) {
    const r = continuity(geo, g, cut);
    if (geo.opts.trace) console.log(`  continuity ${r.corr.toFixed(2)} over ${r.n} samples (${cut.ax},${cut.ay})→(${cut.bx},${cut.by})`);
    if (r.n >= 20 && r.corr >= (geo.opts.continuityMin || CONTINUITY_MIN)) {
      if (geo.opts.trace) console.log(`  cut refused: the picture continues across the band`);
      out.push(g); return;
    }
  }
  // (AA) A sealed gutter is one thin band along the cut, broken only by what crosses it. Thin
  // stretches scattered along the line with wide blank between them are the white of a drawing
  // — the speed-line background beside the big panel's frame on Kenja no Mago ch. 2 p. 2.
  if (!cut.rect && geo.opts && geo.opts.fragmented && cut.open < FRAG_OPEN && bandClosed(geo, g, cut) !== undefined) {
    const b = bandClosed.last;
    if (geo.opts.trace) console.log(`  fragmented? longest ${b.band / 2} thin ${b.thinTotal} samples ${b.samples} open ${cut.open.toFixed(2)} (${cut.ax},${cut.ay})→(${cut.bx},${cut.by})`);
    if (b.thinTotal >= 0.2 * b.samples && b.band / 2 < geo.opts.fragmented * b.thinTotal) {
      if (geo.opts.trace) console.log(`  cut refused: thin band in pieces (longest ${b.band / 2} of ${b.thinTotal} thin samples) (${cut.ax},${cut.ay})→(${cut.bx},${cut.by})`);
      out.push(g); return;
    }
  }
  // (Z) Thin lines drawn across a sealed band — floor lines and sills across a building's
  // pilaster — say the band is part of the drawing: what crosses a real gutter is a figure, wide.
  // (a gutter running the whole cut is a gutter whatever crosses it: a bear's claws across one
  // on Kenja no Mago p. 20)
  if (!cut.rect && geo.opts && geo.opts.thinCross && cut.open < VERIFY_OPEN && bandClosed(geo, g, cut) !== undefined &&
      bandClosed.last.thinX >= geo.opts.thinCross && bandClosed.last.band < BAND_SPAN_MAX * bandClosed.last.len) {
    if (geo.opts.trace) console.log(`  cut refused: ${bandClosed.last.thinX} thin lines cross the band (${cut.ax},${cut.ay})→(${cut.bx},${cut.by})`);
    out.push(g); return;
  }
  // (Q) ...and a thin blank band that ends against ink at both ends (or at the page's edge on
  // one, where the scan is cropped to the frame) is a drawn thing too — the pillar's foot
  // stands on the counter. A gutter opens out where it ends.
  // (a gutter that art crosses near both ends has flood along it, and spans the cut; the drawn
  // band has no flood and spans part of it)
  if (!cut.rect && geo.opts && geo.opts.bandEnds && cut.open < BAND_OPEN_MAX && bandClosed(geo, g, cut) && bandClosed.last.band < BAND_SPAN_MAX * bandClosed.last.len) {
    if (geo.opts.trace) console.log(`  cut refused: thin band closed at both ends (${cut.ax},${cut.ay})→(${cut.bx},${cut.by}) open ${cut.open.toFixed(2)}`);
    out.push(g); return;
  }
  if (geo.opts && geo.opts.trace) console.log(`  cut: region ${g.minX},${g.minY}-${g.maxX},${g.maxY} ${cut.rect ? `rect ${JSON.stringify(cut.rect)}` : `(${cut.ax},${cut.ay})→(${cut.bx},${cut.by})`} score ${cut.score.toFixed(2)} open ${cut.open.toFixed(2)}${cut.rect ? "" : ` band ${JSON.stringify(bandInfo(geo, g, cut))}`}`);
  if (cut.rect) {
    const halves = [true, false].map((keep) =>
      measure(geo, { id: g.id, rects: [...(g.rects || []), { ...cut.rect, keep }], cuts: g.cuts, quads: g.quads }, g));
    halves.forEach((piece) => {
      piece.escapes = (g.escapes || []).filter((e) => inside(geo, piece, e.seedX, e.seedY));
      if (piece.area > 0) splitRegion(geo, piece, minPanelPx, depth + 1, out);
    });
    return;
  }
  const halves = [true, false].map((keep) =>
    measure(geo, { id: g.id, rects: g.rects, cuts: [...g.cuts, { ...cut, keep }] }, g));
  // A big speech balloon is one blank blob inside a ruled-less outline;
  // its edge can pass for a gutter. Real gutters are ruled on both sides.
  const blob = Math.max(...halves.map((h) => paperBlob(geo, h)));
  if (blob >= FRAMED_BLOB) {
    const run = ruledRun(geo, cut);
    const balloonEdge = blob >= BALLOON_PIECE && (run < RULED_RUN || (blob >= BALLOON_PIECE_BIG && run < RULED_RUN_BIG));
    // inside one framed box: gutter evidence only from blank bands within
    // the panel (hair, balloons), no ruling, frame unbroken at both ends
    const inFrame = cut.open < FRAMED_OPEN && run < RULED_RUN && framedEnds(geo, g, cut) === 2;
    if (balloonEdge || inFrame) { out.push(g); return; }
  }
  const found = findEscapes(geo, g, cut, halves);
  halves.forEach((piece, i) => {
    // escapes found earlier follow whichever half their bridge is in
    const inherited = (g.escapes || []).filter((e) => inside(geo, piece, e.seedX, e.seedY));
    piece.escapes = [...inherited, ...found[i]];
    if (piece.area > 0) splitRegion(geo, piece, minPanelPx, depth + 1, out);
  });
}

// ── Escaping art ───────────────────────────────────────────────────────
//
// Where a figure leans out of her panel across the gutter, the cut
// between the two panels has a wide "bridge" of art. Each crossing
// gets an escape region reaching across the cut into the neighbour
// (the reach is estimated from the crossing's width — figures poke out
// about as far as they're wide — capped at 60% of the neighbour).
//
// Origin: her outline touches the background behind her, so there's no
// clean silhouette to trace. Instead compare, at growing distance from
// the gutter on each side, the art INSIDE the crossing span with the
// art just BESIDE it (the flanks). On the side she escaped into, the
// span looks like its surroundings again soon after the crossing (past
// the hat tip it's background); on her own side her body keeps it
// different for much longer. The side where the difference persists
// clearly longer is the origin, and only that panel claims the escape.
// When it isn't clear, both panels get it (marked unsure).

const ESCAPE_MIN_SPAN = 0.05; // crossing must cover this share of the cut
const ESCAPE_GAP = 3;         // samples of gutter tolerated inside a crossing
const ESCAPE_REACH = 0.6;     // reach into the neighbour, × crossing width
const ESCAPE_PAD = 4;         // px around the crossing, along the cut
const ESCAPE_MAX_DEPTH = 0.6; // ...but at most this share of the neighbour
const ORIGIN_SCAN = 300;      // px to profile on each side
const ORIGIN_STEP = 3;
const ORIGIN_SAME = 0.35;     // span vs flank difference that counts as "alike"
const ORIGIN_STREAK = 3;      // alike samples in a row that end the figure
const ORIGIN_RATIO = 2;       // origin must persist this many times longer
const ORIGIN_MIN = 30;        // ...and at least this far (px)

function findEscapes(geo, g, c, halves) {
  const found = [[], []];
  const lx = c.bx - c.ax, ly = c.by - c.ay, ll = Math.hypot(lx, ly) || 1;
  const ux = lx / ll, uy = ly / ll;          // along the cut
  const nx = -uy, ny = ux;                   // +normal points into halves[0]
  const n = Math.min(240, Math.max(24, Math.round(ll / 2)));

  // crossings: clusters of bridge samples (inked, inside the region,
  // not thin gutter), tolerating short gaps between strokes
  const clusters = [];
  let cur = null, gap = 0;
  for (let k = 0; k <= n; k++) {
    const x = c.ax + (lx * k) / n, y = c.ay + (ly * k) / n;
    // a crossing puts real ink strokes into the gutter; a hairline gutter
    // blurred at work size is light gray, not ink
    const rx = Math.round(x), ry = Math.round(y);
    const inked = [-1, 0, 1].some((d) => {
      const qx = Math.round(x + nx * d), qy = Math.round(y + ny * d);
      return qx >= 0 && qy >= 0 && qx < geo.W && qy < geo.H && geo.inkRaw[qy * geo.W + qx] === 1;
    });
    const bridge = inked && inside(geo, g, rx, ry) && !thinGutter(geo, x, y, nx, ny);
    if (bridge) {
      if (!cur || gap > ESCAPE_GAP) clusters.push((cur = { from: k, to: k, hits: 0 }));
      cur.to = k; cur.hits++; gap = 0;
    } else if (cur) gap++;
  }

  // parts of one figure (head, then a raised arm) cross a little apart:
  // join crossings whose gap is under half the wider one
  for (let k = clusters.length - 1; k > 0; k--) {
    const a = clusters[k - 1], b = clusters[k];
    const gapK = b.from - a.to;
    if (gapK <= 0.5 * Math.max(a.to - a.from, b.to - b.from)) {
      a.to = b.to; a.hits += b.hits;
      clusters.splice(k, 1);
    }
  }

  // how deep each half reaches along the normal (from the cut line)
  const depthOf = (piece, dir) => {
    let d = 0;
    for (const [x, y] of [[piece.minX, piece.minY], [piece.maxX, piece.minY], [piece.minX, piece.maxY], [piece.maxX, piece.maxY]]) {
      d = Math.max(d, dir * ((x - c.ax) * nx + (y - c.ay) * ny));
    }
    return d;
  };

  // Balloons first: a speech balloon straddling the gutter is a closed
  // white shape we can trace exactly, and its owner is the side holding
  // most of it. Crossings a balloon explains skip the generic estimate.
  const balloons = findBalloons(geo, g, c, n, nx, ny, halves);
  for (const b of balloons) {
    if (b.joined) {
      // the poke into halves[i] goes to the panel on the other side
      [0, 1].forEach((i) => {
        const sh = b.sides[i];
        if (sh) found[1 - i].push({ sure: false, balloon: true, ...sh, seedX: b.seeds[1 - i][0], seedY: b.seeds[1 - i][1] });
      });
      continue;
    }
    [0, 1].forEach((i) => {
      if (b.owner === -1 || b.owner === i) {
        found[i].push({ sure: b.owner === i, balloon: true, ...b.shape, seedX: b.seeds[i][0], seedY: b.seeds[i][1] });
      }
    });
  }
  const explained = (cl) => balloons.some((b) => {
    const over = Math.min(cl.to, b.to) - Math.max(cl.from, b.from);
    return over >= 0.5 * (cl.to - cl.from + 1);
  });

  for (const cl of clusters) {
    if (cl.hits < Math.max(4, ESCAPE_MIN_SPAN * (n + 1))) continue;
    if (explained(cl)) continue;
    const t0 = (cl.from / n) * ll - ESCAPE_PAD, t1 = (cl.to / n) * ll + ESCAPE_PAD;
    const width = t1 - t0;
    const at = (t, d) => [c.ax + ux * t + nx * d, c.ay + uy * t + ny * d];

    // origin: which side the figure keeps standing out in for longer
    const persist = [1, -1].map((dir, i) => persistence(geo, halves[i], c, ux, uy, nx * dir, ny * dir, t0, t1));
    const origin =
      persist[0] >= ORIGIN_MIN && persist[0] >= ORIGIN_RATIO * persist[1] ? 0 :
      persist[1] >= ORIGIN_MIN && persist[1] >= ORIGIN_RATIO * persist[0] ? 1 : -1;

    [1, -1].forEach((dir, i) => {
      // reach into halves[i]; the view of halves[1 - i] gets it — unless
      // the origin is known and it's halves[i] itself
      if (origin === i) return;
      const reach = Math.min(ESCAPE_REACH * width, ESCAPE_MAX_DEPTH * depthOf(halves[i], dir));
      if (reach < 4) return;
      const poly = [at(t0, 0), at(t1, 0), at(t1, dir * reach), at(t0, dir * reach)]
        .map(([x, y]) => [Math.max(0, Math.min(geo.W, x)), Math.max(0, Math.min(geo.H, y))]);
      const [sx, sy] = at((t0 + t1) / 2, -dir * 3); // a point on the owner's side
      found[1 - i].push({
        sure: origin === 1 - i,
        pts: poly.flat(),
        minX: Math.min(...poly.map((q) => q[0])), maxX: Math.max(...poly.map((q) => q[0])),
        minY: Math.min(...poly.map((q) => q[1])), maxY: Math.max(...poly.map((q) => q[1])),
        seedX: Math.round(sx), seedY: Math.round(sy)
      });
    });
  }
  return found;
}

// ── Balloons across a cut ──────────────────────────────────────────────

const BALLOON_MIN = 0.0015;   // of the page — smaller white pockets are noise
const BALLOON_MAX = 0.06;     // a flood past this leaked: not a closed balloon
const BALLOON_SIDE = 0.12;    // each side of the cut must hold this much of it
const BALLOON_OWNER = 1.5;    // owner side must hold this many times more
const BALLOON_WAIST = 0.5;    // crossing ≥ this share of its length along the cut
const BALLOON_NECK_GROW = 1.3; // ...else two joined: a neck ends where it widens this much
const BALLOON_NECK_MAX = 40;   // px

// Flood the white interior from every un-inked point where the cut
// crosses the region (dilated ink as walls, so text letters are islands
// and hairline gaps in the outline stay shut). A bounded flood with a
// real share on both sides of the cut is a balloon straddling it.
function findBalloons(geo, g, c, n, nx, ny, halves) {
  const { W, H, inkD } = geo;
  const lx = c.bx - c.ax, ly = c.by - c.ay;
  const page = W * H, cap = BALLOON_MAX * page;
  const visited = new Uint8Array(W * H);
  const side = (x, y) => (c.bx - c.ax) * (y - c.ay) - (c.by - c.ay) * (x - c.ax) > 0;
  const out = [];

  for (let k = 0; k <= n; k++) {
    const sx = Math.round(c.ax + (lx * k) / n), sy = Math.round(c.ay + (ly * k) / n);
    if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
    const s0 = sy * W + sx;
    if (visited[s0] || inkD[s0] || geo.label[s0] !== g.id) continue;

    const stack = [s0];
    const px = [];
    visited[s0] = 1;
    let leaked = false;
    while (stack.length) {
      const i = stack.pop();
      px.push(i);
      if (px.length > cap) { leaked = true; break; }
      const x = i % W, y = (i / W) | 0;
      for (const [xx, yy] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) { leaked = true; continue; }
        const j = yy * W + xx;
        if (!visited[j] && !inkD[j] && geo.label[j] === g.id) { visited[j] = 1; stack.push(j); }
      }
    }
    if (leaked || px.length < BALLOON_MIN * page) continue;

    // share on each side of the cut; halves[0] is the side() === true one
    let a = 0;
    const rows = new Map();
    for (const i of px) {
      const x = i % W, y = (i / W) | 0;
      if (side(x, y)) a++;
      const r = rows.get(y);
      if (r) { if (x < r[0]) r[0] = x; if (x > r[1]) r[1] = x; } else rows.set(y, [x, x]);
    }
    const b = px.length - a;
    if (Math.min(a, b) < BALLOON_SIDE * px.length) continue;

    // shape: row extents grown by the outline (walls are dilated ink)
    const pad = geo.halo + 3;
    const pts = [];
    let minX = W, minY = H, maxX = 0, maxY = 0;
    for (const [y, [x0, x1]] of rows) {
      pts.push(x0 - pad, y - pad, x1 + pad, y - pad, x0 - pad, y + pad, x1 + pad, y + pad);
      minX = Math.min(minX, x0 - pad); maxX = Math.max(maxX, x1 + pad);
      minY = Math.min(minY, y - pad); maxY = Math.max(maxY, y + pad);
    }
    // where on the cut it sits (sample indices), for "explained" checks
    let from = n, to = 0;
    for (let q = 0; q <= n; q++) {
      const qx = Math.round(c.ax + (lx * q) / n), qy = Math.round(c.ay + (ly * q) / n);
      for (let d = -2; d <= 2; d++) {
        const ex = Math.round(qx + nx * d), ey = Math.round(qy + ny * d);
        if (ex >= 0 && ey >= 0 && ex < W && ey < H && rows.has(ey) && ex >= rows.get(ey)[0] - pad && ex <= rows.get(ey)[1] + pad) {
          from = Math.min(from, q); to = Math.max(to, q); break;
        }
      }
    }
    // a point of the balloon inside each half (for escape inheritance)
    const seeds = [halves[0], halves[1]].map((h) => {
      const i = px.find((q) => inside(geo, h, q % W, (q / W) | 0));
      return i === undefined ? [-1, -1] : [i % W, (i / W) | 0];
    });
    const owner = a >= BALLOON_OWNER * b ? 0 : b >= BALLOON_OWNER * a ? 1 : -1;
    // Two balloons joined through a gap in the gutter pinch to a narrow
    // neck where they cross the cut; one balloon straddling the border
    // crosses at nearly its full length.
    const ll = Math.hypot(lx, ly), ux = lx / ll, uy = ly / ll;
    let lo = Infinity, hi = -Infinity;
    for (const i of px) {
      const t = ((i % W) - c.ax) * ux + (((i / W) | 0) - c.ay) * uy;
      if (t < lo) lo = t; if (t > hi) hi = t;
    }
    if (((to - from) / n) * ll < BALLOON_WAIST * (hi - lo)) {
      // Each panel gets the stretch of the other's balloon that pokes over
      // the border — from the cut until the shape widens into the other
      // balloon proper — marked unsure, so it's framed and shown, but
      // the other balloon's text isn't pulled into view.
      const nl = Math.hypot(nx, ny) || 1;
      const prof = new Map(); // signed distance → [min t, max t]
      for (const i of px) {
        const x = i % W, y = (i / W) | 0;
        const t = (x - c.ax) * ux + (y - c.ay) * uy;
        const d = Math.round(((x - c.ax) * nx + (y - c.ay) * ny) / nl);
        const e = prof.get(d);
        if (e) { if (t < e[0]) e[0] = t; if (t > e[1]) e[1] = t; } else prof.set(d, [t, t]);
      }
      const w0 = prof.has(0) ? prof.get(0)[1] - prof.get(0)[0] : 0;
      const depth = (dir) => {
        let d = 0;
        while (d < BALLOON_NECK_MAX && prof.has(dir * (d + 1))) {
          const e = prof.get(dir * (d + 1));
          if (e[1] - e[0] > BALLOON_NECK_GROW * w0) break;
          d++;
        }
        return d;
      };
      const reach = [depth(1), depth(-1)]; // halves[0] lies on +normal
      const pad = geo.halo + 3;
      const sides = [0, 1].map((k) => {
        const dir = k === 0 ? 1 : -1, pts = [];
        let minX = W, minY = H, maxX = 0, maxY = 0;
        for (const [d, [t0, t1]] of prof) {
          if (d * dir < 0 || d * dir > reach[k]) continue;
          for (const t of [t0, t1]) {
            const x0 = c.ax + ux * t + (nx / nl) * d, y0 = c.ay + uy * t + (ny / nl) * d;
            // grown by the outline, like a traced balloon
            for (const [x, y] of [[x0 - pad, y0 - pad], [x0 + pad, y0 - pad], [x0 - pad, y0 + pad], [x0 + pad, y0 + pad]]) {
              pts.push(x, y);
              minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
            }
          }
        }
        return pts.length >= 6 ? { pts, minX, minY, maxX, maxY } : null;
      });
      const seeds = [halves[0], halves[1]].map((h) => {
        const i = px.find((q) => inside(geo, h, q % W, (q / W) | 0));
        return i === undefined ? [-1, -1] : [i % W, (i / W) | 0];
      });
      out.push({ joined: true, sides, seeds, from, to });
      continue;
    }
    out.push({ owner, from, to, seeds, shape: { pts, minX, minY, maxX, maxY } });
  }
  return out;
}

// How far (px) from the cut, into one half, the crossing span keeps
// looking different from its flanks: mean luminance + ink density of
// the span band vs. bands just beside it, at each distance. Ends at the
// first ORIGIN_STREAK alike samples in a row.
function persistence(geo, half, c, ux, uy, nx, ny, t0, t1) {
  const { W, H, lum, inkRaw } = geo;
  const fw = Math.max(20, 0.5 * (t1 - t0));
  const band = (ta, tb, d) => {
    let n = 0, L = 0, I = 0;
    for (let t = ta; t <= tb; t += 2) {
      const x = Math.round(c.ax + ux * t + nx * d), y = Math.round(c.ay + uy * t + ny * d);
      if (x < 0 || y < 0 || x >= W || y >= H || !inside(geo, half, x, y)) continue;
      n++; L += lum[y * W + x]; I += inkRaw[y * W + x];
    }
    return { n, L, I };
  };
  let alike = 0, last = 0;
  for (let d = ORIGIN_STEP; d <= ORIGIN_SCAN; d += ORIGIN_STEP) {
    const a = band(t0, t1, d);
    const f1 = band(t0 - fw, t0 - 2, d), f2 = band(t1 + 2, t1 + fw, d);
    const fn = f1.n + f2.n;
    if (!a.n) break;     // ran out of the half
    if (!fn) continue;   // flanks still in the gutter beside the crossing
    const diff = Math.abs(a.L / a.n - (f1.L + f2.L) / fn) / 255 + Math.abs(a.I / a.n - (f1.I + f2.I) / fn);
    if (diff < ORIGIN_SAME) { if (++alike >= ORIGIN_STREAK) break; }
    else { alike = 0; last = d; }
  }
  return last;
}

// A cut that leaves one side mostly one blank blob may be splitting a
// speech balloon off its panel. Real gutters still show as a long,
// unbroken stretch of blank band between two straight borders (a
// balloon crossing interrupts it, but leaves long runs either side); a
// balloon's edge or a hair line only gives short ones.
const BALLOON_PIECE = 0.3;      // biggest blank blob share of a half
const BALLOON_PIECE_BIG = 0.55; // ...a half that's essentially a balloon
const RULED_RUN = 0.25;         // longest ruled stretch, share of the cut
const RULED_RUN_BIG = 0.4;      // ...demanded for an essentially-balloon half
const RULED_JITTER = 2;         // px
const FRAMED_BLOB = 0.2;        // blob share from which the framed-box test applies
const FRAMED_OPEN = 0.5;        // ...and the cut's open-gutter share below this
const FRAME_HALF = 10;          // px each side of the cut checked for a frame line
const FRAME_COVER = 0.9;
const FRAME_PROBE = 8;          // px around where the cut leaves the piece

// Ends of the cut where a drawn frame line runs straight across it.
// A real gutter breaks the frame where it meets it (a blank gap the
// gutter's width); a cut through one panel crosses that panel's own,
// unbroken top / bottom line. Checked near each end, where the cut
// leaves the piece.
function framedEnds(geo, g, c, borderCounts = false, strictCentre = false) {
  const { W, H, lum } = geo;
  const lx = c.bx - c.ax, ly = c.by - c.ay, ll = Math.hypot(lx, ly) || 1;
  const ux = lx / ll, uy = ly / ll, nx = -uy, ny = ux;
  const dark = (x, y) => {
    const xi = Math.round(x), yi = Math.round(y);
    return xi >= 0 && yi >= 0 && xi < W && yi < H && lum[yi * W + xi] < LINE_DARK;
  };
  // a dark line across the cut at distance t from the start: every
  // sample along the normal dark (a line can be 2-3 px thick, so the
  // sample may sit one px either side)
  const across = (t) => {
    let n = 0, centre = false;
    for (let d = -FRAME_HALF; d <= FRAME_HALF; d++) {
      const x = c.ax + ux * t + nx * d, y = c.ay + uy * t + ny * d;
      if (dark(x, y) || dark(x + ux, y + uy) || dark(x - ux, y - uy)) { n++; if (d === 0) centre = true; }
    }
    // strict: dark on the cut itself too — two collinear frame lines broken by a narrow gutter
    // are dark on both sides of the cut and white on it
    return n >= FRAME_COVER * (2 * FRAME_HALF + 1) && (!strictCentre || centre);
  };
  // where the cut is inside the piece: first / last such sample
  let first = -1, last = -1;
  for (let t = 0; t <= ll; t++) {
    if (inside(geo, g, Math.round(c.ax + ux * t), Math.round(c.ay + uy * t))) { if (first < 0) first = t; last = t; }
  }
  if (first < 0) return 0;
  framedEnds.last = { first, last, ll };
  let ends = 0;
  if (geo.opts && geo.opts.traceEnds) console.log(`   framedEnds: first ${first} last ${last} of ${Math.round(ll)}, at (${Math.round(c.ax + ux * first)},${Math.round(c.ay + uy * first)}) and (${Math.round(c.ax + ux * last)},${Math.round(c.ay + uy * last)})`, [[first, 1], [last, -1]].map(([from, dir]) => { const r = []; for (let k = -FRAME_PROBE; k <= FRAME_PROBE; k++) r.push(across(from + dir * k) ? "X" : "."); return r.join(""); }).join(" / "), `ruled ${ruledRun(geo, c).toFixed(2)}`);
  for (const [from, dir] of [[first, 1], [last, -1]]) {
    // a page cropped to its frame: the border stands for the frame line
    if (borderCounts) {
      const x = c.ax + ux * from, y = c.ay + uy * from;
      if (x <= BAND_BORDER || y <= BAND_BORDER || x >= W - 1 - BAND_BORDER || y >= H - 1 - BAND_BORDER) { ends++; continue; }
    }
    for (let k = -FRAME_PROBE; k <= FRAME_PROBE; k++) {
      if (across(from + dir * k)) { ends++; break; }
    }
  }
  return ends;
}

// The thin blank band along a cut (samples `thinGutter` accepts, inside the piece): where it
// begins and ends, and whether each end is closed — ink of the piece right beyond it, or the
// page's border.
const VERIFY_OPEN = 0.2;   // a cut with less flood along it than this is checked in the strict reading
const CONTINUITY_MIN = 0.5; // correlation of the ink beside the band on its two sides, along the cut
const VERIFY_MIN = 0.6;    // ...where this share of its thin band must be flooded
const FRAG_OPEN = 0.1;     // a cut with less flood than this is checked for a band in pieces (p. 10 has a real one at 0.19)
const BAND_BORDER = 16;    // px: a band ending this close to the page's edge is closed by it
const BAND_OPEN_MAX = 0.15; // a drawn band has (nearly) no flood along it
const BAND_SPAN_MAX = 0.8;  // ...and spans less of the cut than a gutter between two panels
const BAND_SHORT = 0.5;     // a band under this share of the cut may end in blank of the piece
function bandClosed(geo, g, c) {
  const { W, H } = geo;
  const lx = c.bx - c.ax, ly = c.by - c.ay, ll = Math.hypot(lx, ly) || 1;
  const ux = lx / ll, uy = ly / ll, nx = -uy, ny = ux;
  const kinds = [];
  for (let t = 0; t <= ll; t += 2) {
    const x = c.ax + ux * t, y = c.ay + uy * t, xi = Math.round(x), yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= W || yi >= H || !inside(geo, g, xi, yi)) { kinds.push(0); continue; }
    if (thinGutter(geo, x, y, nx, ny)) kinds.push(1);
    else kinds.push(geo.inkRaw[yi * W + xi] ? 2 : 3);
  }
  // the band: the longest run of thin samples, gaps of up to two samples allowed (a balloon's
  // blank inside gives scattered thin samples too, and must not stretch the band into it)
  let first = -1, last = -1, runStart = -1, runLast = -1;
  kinds.forEach((k, i) => {
    if (k === 1) {
      if (runStart < 0 || i - runLast > 3) { runStart = i; }
      runLast = i;
      if (runLast - runStart > last - first) { first = runStart; last = runLast; }
    }
  });
  const band = first < 0 ? 0 : last - first + 1;
  const thinTotal = kinds.filter((k) => k === 1).length;
  // thin crossings: runs of ink of one or two samples inside the band (lines drawn across it)
  let thinX = 0, wideX = 0;
  for (let i = first, run = 0; first >= 0 && i <= last + 1; i++) {
    if (i <= last && kinds[i] === 2) run++;
    else { if (run >= 1 && run <= 2) thinX++; else if (run > 2) wideX++; run = 0; }
  }
  bandClosed.last = { first: first * 2, last: last * 2, band: band * 2, len: Math.round(ll), thinX, wideX, thinTotal, samples: kinds.length, kinds: kinds.join("") };
  if (first < 0 || band * 2 < 0.3 * ll) return false;
  const closed = (end, dir) => {
    const x = c.ax + ux * end * 2, y = c.ay + uy * end * 2;
    const near = BAND_BORDER;
    if (x <= near || y <= near || x >= W - 1 - near || y >= H - 1 - near) return true; // the page's border (a cropped scan)
    // beyond the end, over a tenth of the cut: the band must not resume (a figure crossing a
    // gutter), and the line must not leave the piece (a gutter opening out); ink or blank of the
    // piece is a closed end — a drawn white area ends in the drawing (Kenja no Mago ch. 2 p. 2:
    // the blank beside the big panel's left frame, between the frame and the sound effects)
    let ink = 0, m = 0;
    for (let k = 1; k <= 8 && m < 6; k++) { const i = end + dir * k; if (i < 0 || i >= kinds.length) break; if (kinds[i] === 0) continue; m++; if (kinds[i] === 2) ink++; }
    if (m >= 3 && ink >= 0.6 * m) return true; // ink right beyond: closed
    // a short band (under half the cut) also ends in blank of the piece, so long as the band
    // does not resume and the line does not leave the piece there
    if (!(geo.opts && geo.opts.bandEndsBlank) || band * 2 >= BAND_SHORT * ll) return false;
    const K = Math.max(6, Math.round(0.05 * ll));
    let n = 0, outside = 0, thin = 0;
    for (let k = 1; k <= K; k++) { const i = end + dir * k; if (i < 0 || i >= kinds.length) break; n++; if (kinds[i] === 0) outside++; else if (kinds[i] === 1) thin++; }
    return n >= 3 && thin <= 0.2 * n && outside <= 0.3 * n;
  };
  return closed(first, -1) && closed(last, 1);
}

// The strict reading's flood, made once per page: ink darker than STRICT_LUM, no dilation,
// breaks in ruled lines closed.
const STRICT_LUM = 170;
function strictFlood(geo) {
  if (geo.strict) return geo.strict;
  const { W, H, lum } = geo, N = W * H;
  let ink = new Uint8Array(N);
  for (let i = 0; i < N; i++) ink[i] = geo.bgDark ? (lum[i] > 70 ? 1 : 0) : (lum[i] < STRICT_LUM ? 1 : 0);
  if (geo.opts && geo.opts.verifyClose) ink = closeLineGaps(ink, W, H, 4, Math.max(12, Math.round(W / 45)), 4);
  geo.strict = flood(ink, W, H, N);
  return geo.strict;
}

// Share of the cut's thin blank band (samples `thinGutter` accepts, inside the piece) that the
// strict reading's flood reaches.
function bandFlooded(geo, g, c) {
  const { W, H } = geo, strict = strictFlood(geo);
  const lx = c.bx - c.ax, ly = c.by - c.ay, ll = Math.hypot(lx, ly) || 1;
  const ux = lx / ll, uy = ly / ll, nx = -uy, ny = ux;
  let band = 0, flooded = 0;
  for (let t = 0; t <= ll; t += 2) {
    const x = c.ax + ux * t, y = c.ay + uy * t, xi = Math.round(x), yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= W || yi >= H || !inside(geo, g, xi, yi) || !thinGutter(geo, x, y, nx, ny)) continue;
    band++;
    // the strict flood may run a px or two beside the sample (the band's middle vs its edge)
    if (strict[yi * W + xi] || [1, 2, -1, -2].some((d) => { const qx = Math.round(x + nx * d), qy = Math.round(y + ny * d); return qx >= 0 && qy >= 0 && qx < W && qy < H && strict[qy * W + qx]; })) flooded++;
  }
  return band ? flooded / band : 1;
}

// Along the cut, at every thin-band sample inside the piece: the ink (undilated) averaged over
// a stretch just beyond the band's edge on each side. The correlation of the two series says
// whether the picture runs on across the band. The band's first and last twentieth are left
// out (two panels' borders line up there whatever they hold).
function continuity(geo, g, c) {
  const { W, H, inkRaw } = geo;
  const lx = c.bx - c.ax, ly = c.by - c.ay, ll = Math.hypot(lx, ly) || 1;
  const ux = lx / ll, uy = ly / ll, nx = -uy, ny = ux;
  const pts = [];
  for (let t = 0; t <= ll; t += 2) {
    const x = c.ax + ux * t, y = c.ay + uy * t, xi = Math.round(x), yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= W || yi >= H || !inside(geo, g, xi, yi)) continue;
    const e = thinGutter(geo, x, y, nx, ny);
    if (!e) continue;
    const side = (dir, edge) => {
      let n = 0, ink = 0;
      for (let d = edge + 2; d <= edge + 12; d++) {
        const qx = Math.round(x + nx * dir * d), qy = Math.round(y + ny * dir * d);
        if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
        n++; ink += inkRaw[qy * W + qx];
      }
      return n ? ink / n : 0;
    };
    pts.push([side(1, e[0]), side(-1, e[1])]);
  }
  const cut0 = Math.floor(pts.length * 0.05), cut1 = pts.length - cut0;
  const use = pts.slice(cut0, cut1);
  const n = use.length;
  if (n < 2) return { corr: 0, n };
  const ma = use.reduce((a, p) => a + p[0], 0) / n, mb = use.reduce((a, p) => a + p[1], 0) / n;
  let sab = 0, saa = 0, sbb = 0;
  for (const [a, b] of use) { sab += (a - ma) * (b - mb); saa += (a - ma) ** 2; sbb += (b - mb) ** 2; }
  return { corr: saa && sbb ? sab / Math.sqrt(saa * sbb) : 0, n };
}

function bandInfo(geo, g, c) { const r = bandClosed(geo, g, c); return { closed: r, ...bandClosed.last }; }

function ruledRun(geo, c) {
  return ruledStats(geo, c).run;
}

// Per sample on the cut (blank points only — art bridging is skipped):
// walk out both ways to the first dark pixel. A real gutter is a narrow
// blank band between two straight borders, so both hits land at a
// steady distance and close together; a balloon's edge or a hair line
// gives one steady side at most, or a band far too wide.
function ruledStats(geo, c) {
  const { W, H, lum } = geo;
  if (geo.bgDark) return { run: 1 };
  const lx = c.bx - c.ax, ly = c.by - c.ay, ll = Math.hypot(lx, ly) || 1;
  const ux = lx / ll, uy = ly / ll, nx = -uy, ny = ux;
  const hit = (x0, y0, side) => {
    for (let d = 1; d <= GUTTER_MAX; d++) {
      const xx = Math.round(x0 + nx * side * d), yy = Math.round(y0 + ny * side * d);
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) return null;
      if (lum[yy * W + xx] < LINE_DARK) return d;
    }
    return null;
  };
  const both = [];   // [a, b, sample index]
  let samples = 0, k = 0;
  for (let t = 0; t <= ll; t += 2, k++) {
    const x0 = c.ax + ux * t, y0 = c.ay + uy * t;
    const xi = Math.round(x0), yi = Math.round(y0);
    if (xi < 0 || yi < 0 || xi >= W || yi >= H || lum[yi * W + xi] < 200) continue;
    samples++;
    const a = hit(x0, y0, 1), b = hit(x0, y0, -1);
    if (a != null && b != null) both.push([a, b, k]);
  }
  const total = k;
  if (samples < 8 || !both.length) return { run: 0 };
  const med = (k) => { const v = both.map((p) => p[k]).sort((x, y) => x - y); return v[v.length >> 1]; };
  const ma = med(0), mb = med(1);
  const ok = both.filter(([a, b]) => Math.abs(a - ma) <= RULED_JITTER && Math.abs(b - mb) <= RULED_JITTER);
  // longest unbroken stretch of steady samples (short gaps allowed)
  let run = 0, best = 0, prev = -99;
  for (const [, , i] of ok) { run = i - prev <= 3 ? run + (i - prev) : 1; prev = i; best = Math.max(best, run); }
  return { run: best / total };
}

// Share of the piece covered by its single biggest connected patch of
// blank paper — a speech balloon's inside.
function paperBlob(geo, piece) {
  const { W } = geo;
  const seen = new Uint8Array(W * geo.H);
  const stack = [];
  let best = 0;
  for (let y = piece.minY; y <= piece.maxY; y++) {
    for (let x = piece.minX; x <= piece.maxX; x++) {
      const i0 = y * W + x;
      if (seen[i0] || !geo.paper[i0] || !inside(geo, piece, x, y)) continue;
      let n = 0;
      seen[i0] = 1; stack.push(i0);
      while (stack.length) {
        const i = stack.pop(); n++;
        const cx = i % W, cy = (i / W) | 0;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const xx = cx + dx, yy = cy + dy;
          if (xx < piece.minX || xx > piece.maxX || yy < piece.minY || yy > piece.maxY) continue;
          const j = yy * W + xx;
          if (seen[j] || !geo.paper[j] || !inside(geo, piece, xx, yy)) continue;
          seen[j] = 1; stack.push(j);
        }
      }
      if (n > best) best = n;
    }
  }
  return piece.area ? best / piece.area : 0;
}

// Recompute bbox + area for a piece within its parent's bbox.
function measure(geo, piece, parent) {
  let minX = geo.W, minY = geo.H, maxX = 0, maxY = 0, area = 0, paper = 0;
  for (let y = parent.minY; y <= parent.maxY; y++) {
    for (let x = parent.minX; x <= parent.maxX; x++) {
      if (!inside(geo, piece, x, y)) continue;
      area++;
      paper += geo.paper[y * geo.W + x];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  return { ...piece, minX, minY, maxX, maxY, area, paper: area ? paper / area : 0 };
}

// Best gutter line across the piece, or null. Scans near-horizontal
// lines (left edge → right edge) and near-vertical ones (top → bottom).
// A real gutter has the piece on BOTH sides of it, so each sample is:
//   gutter  — outside the piece, with piece within SANDWICH px on both
//             sides (two panels facing each other across the line)
//   bridge  — inside the piece (art crossing the gutter)
//   neither — open page / another region: ignored
// A sample inside the piece still counts as gutter when it sits in a
// thin band of blank page with ink close on both sides (`thinGutter`):
// thin gutters the dilated flood sealed shut. White sky inside a panel
// fails that test — no ink near on both sides.
// score = gutter / (gutter + bridge). Lines along an open edge have no
// sandwiched samples, so they can't win; a gutter that art crosses for
// a stretch still scores high. The best line that also leaves a
// panel-sized area on both sides is the cut.
const SANDWICH = [3, 6, 10, 15];
const SANDWICH_DEEP = 8;     // px beyond the first hit the piece must still be there (not a hairline)
const GUTTER_MAX = 18;       // widest gutter band, in work-size px

function thinGutter(geo, x, y, nx, ny) {
  const blank = (d) => {
    const xx = Math.round(x + nx * d), yy = Math.round(y + ny * d);
    if (xx < 0 || yy < 0 || xx >= geo.W || yy >= geo.H) return null; // page edge
    return geo.paper[yy * geo.W + xx] === 1;
  };
  if (!blank(0)) return null;
  const edge = [];
  for (const dir of [1, -1]) {
    let d = 1;
    for (; d <= GUTTER_MAX; d++) {
      const b = blank(dir * d);
      if (b === null) return null;
      if (!b) break;
    }
    if (d > GUTTER_MAX) return null;
    edge.push(d);
  }
  return edge[0] + edge[1] - 1 <= GUTTER_MAX ? edge : null;
}

// Thin-gutter samples only count in straight runs: consecutive samples
// whose band edges stay put (a gutter between two ruled borders), at
// least GUTTER_RUN long. Gaps inside art are short and wobbly.
const GUTTER_RUN = 6;
const EDGE_JITTER = 2;
const MIN_GUTTER_SPAN = 0.3; // sandwiched gutter must cover this much of the line
const BRIDGE_BLANK = 0.5;    // weight of a blank (balloon) sample bridging the line

function findCut(geo, g, minPanelPx) {
  const bw = g.maxX - g.minX + 1, bh = g.maxY - g.minY + 1;
  const cands = [];
  const hit = (x, y) => x >= 0 && y >= 0 && x < geo.W && y < geo.H && inside(geo, g, x, y);
  const best = { gutter: 0, open: 0, score: 0, n: 0 };
  // piece on both sides of the point, within SANDWICH px — and more than a hairline of it: the
  // piece must still be there SANDWICH_DEEP px further out. The flood that leaks into a panel's
  // blank inside runs along the inside of its own frame line, and that line (ink, so the
  // piece) with the art beside it read as two panels facing across a gutter (Kenja no Mago
  // p. 30: the top panel cut just inside its left frame).
  const farSandwich = geo.bands ? [...SANDWICH, ...Array.from({length: Math.max(0, Math.ceil((geo.bandReach - 15) / 5))}, (_, k) => 20 + 5 * k)] : SANDWICH;
  const sandwiched = (x, y, nx, ny, deep = 0) => {
    let pos = false, neg = false;
    const xi = Math.round(x), yi = Math.round(y);
    const onBand = geo.bands && xi >= 0 && yi >= 0 && xi < geo.W && yi < geo.H && geo.bands[yi * geo.W + xi];
    for (const d of onBand ? farSandwich : SANDWICH) {
      if (!pos && hit(Math.round(x + nx * d), Math.round(y + ny * d)) && (!deep || hit(Math.round(x + nx * (d + deep)), Math.round(y + ny * (d + deep))))) pos = true;
      if (!neg && hit(Math.round(x - nx * d), Math.round(y - ny * d)) && (!deep || hit(Math.round(x - nx * (d + deep)), Math.round(y - ny * (d + deep))))) neg = true;
      if (pos && neg) return true;
    }
    return false;
  };
  const lineStats = (ax, ay, bx, by, len) => {
    const n = Math.min(160, Math.max(24, len >> 2));
    // unit normal to the line
    const lx = bx - ax, ly = by - ay, ll = Math.hypot(lx, ly) || 1;
    const nx = -ly / ll, ny = lx / ll;
    let gutterN = 0, bridge = 0, open = 0, openDeep = 0, inked = 0; // open: real gutter outside the region (openDeep: with more than a hairline of piece on each side); inked: bridge samples that are ink
    let run = 0, prev = null; // current straight thin-gutter run
    const endRun = () => {
      if (run >= GUTTER_RUN) gutterN += run; else bridge += run;
      run = 0; prev = null;
    };
    for (let k = 0; k <= n; k++) {
      const x = ax + (lx * k) / n, y = ay + (ly * k) / n;
      if (hit(Math.round(x), Math.round(y))) {
        const e = thinGutter(geo, x, y, nx, ny);
        if (e && (!prev || (Math.abs(e[0] - prev[0]) <= EDGE_JITTER && Math.abs(e[1] - prev[1]) <= EDGE_JITTER))) {
          run++; prev = e;
        } else {
          endRun();
          // blank paper inside the region (a balloon straddling the
          // gutter) only half counts against the cut — art crossing it is
          // the real evidence of no gutter
          if (e) { run = 1; prev = e; } else if (geo.paper[Math.round(y) * geo.W + Math.round(x)]) bridge += BRIDGE_BLANK; else { bridge += 1; inked++; }
        }
        continue;
      }
      endRun();
      if (sandwiched(x, y, nx, ny)) { gutterN++; open++; if (sandwiched(x, y, nx, ny, SANDWICH_DEEP)) openDeep++; }
    }
    endRun();
    return { n, gutterN, bridge, open, openDeep, inked };
  };
  const consider = (ax, ay, bx, by, len, minOpen = 0) => {
    const { n, gutterN, bridge, open, openDeep } = lineStats(ax, ay, bx, by, len);
    if (geo.opts && geo.opts.trace) { const gs = gutterN / (n + 1); if (gs > best.gutter) { best.gutter = gs; best.open = open / (n + 1); best.score = gutterN / (gutterN + bridge); best.n = n; best.line = `(${ax},${ay})→(${bx},${by})`; } }
    if (gutterN < (geo.opts && geo.opts.relaxBig && g.area > 0.45 * geo.W * geo.H ? 0.22 : MIN_GUTTER_SPAN) * (n + 1)) return;
    const score = gutterN / (gutterN + bridge);
    // a long stretch of real open gutter is strong evidence on its own,
    // even where a big figure's art crosses the rest of the line
    const openSpan = open / (n + 1);
    // the open-gutter relaxation below wants real panel on both sides, not a hairline of frame
    // with the flood that leaked into the panel beside it
    const openSpanDeep = (geo.opts && geo.opts.openDeep === false ? open : openDeep) / (n + 1);
    // a steep candidate (see below) must be real open gutter over much of its length
    if (openSpan < minOpen) return;
    // (E) a region holding most of the page is far more often two panels bridged than one
    // splash: its cut may be a little less clean
    const big = geo.opts && geo.opts.relaxBig && g.area > 0.45 * geo.W * geo.H;
    const cutMin = big ? CUT_MIN - 0.1 : CUT_MIN, cutMinOpen = big ? CUT_MIN_OPEN - 0.07 : CUT_MIN_OPEN;
    // (Y) a gutter the flood never reached (sealed by the dilation, or a drawn band) has only
    // its own cleanness for it: it must be clean along most of the line. An open gutter may be
    // crossed by art freely (the building across Kenja no Mago ch. 2 p. 2: its pilasters scored
    // 0.5–0.6 as sealed gutters, with the floors joining the two sides for the rest)
    const sealedMin = geo.opts && geo.opts.sealedCutMin != null ? geo.opts.sealedCutMin : 0;
    if (openSpan < VERIFY_OPEN && score < sealedMin) return;
    if (score >= cutMin || (openSpanDeep >= OPEN_SPAN && score >= cutMinOpen)) {
      cands.push({ ax, ay, bx, by, score, open: open / gutterN });
    }
  };

  // near-horizontal: (minX, yA) → (maxX, yA + d)
  const marginY = Math.max(6, Math.round(bh * 0.08));
  const maxDy = Math.round(bw * CUT_SLANT), stepDy = Math.max(2, Math.round(maxDy / 8));
  for (let yA = g.minY + marginY; yA <= g.maxY - marginY; yA += 3) {
    for (let d = -maxDy; d <= maxDy; d += stepDy) {
      const yB = yA + d;
      if (yB < g.minY + marginY || yB > g.maxY - marginY) continue;
      consider(g.minX, yA, g.maxX, yB, bw);
    }
  }
  // near-vertical: (xA, minY) → (xA + d, maxY)
  const marginX = Math.max(6, Math.round(bw * 0.08));
  const maxDx = Math.round(bh * CUT_SLANT), stepDx = Math.max(2, Math.round(maxDx / 8));
  for (let xA = g.minX + marginX; xA <= g.maxX - marginX; xA += 3) {
    for (let d = -maxDx; d <= maxDx; d += stepDx) {
      const xB = xA + d;
      if (xB < g.minX + marginX || xB > g.maxX - marginX) continue;
      consider(xA, g.minY, xB, g.maxY, bh);
    }
  }

  // Steep diagonals: a dynamic layout's gutter can run at 30–40° (Kenja no Mago ch. 1 p. 9: the
  // top-left panel over the big middle one, the two bridged by a balloon — read as one panel).
  // The slant above stops at 0.15 to keep false cuts through art down; here the slant goes to
  // CUT_SLANT_STEEP, but only a line that is real open gutter — page outside the region, region
  // on both sides — over STEEP_OPEN of its length counts, which art never gives.
  // (G) corner cuts: a gutter from the left edge to the top edge (and the other three corners)
  // — a panel cut off a corner of the page — is neither a left→right nor a top→bottom line.
  // Coarse first (every 8 px along each edge), the best refined at every pixel.
  if (!cands.length && geo.opts && geo.opts.corner) {
    const corners = [];
    const probe = (ax, ay, bx, by, minOpen, sink) => { const before = cands.length; consider(ax, ay, bx, by, Math.hypot(bx - ax, by - ay), minOpen); if (cands.length > before) sink.push(cands.pop()); };
    const edgeY = [], edgeX = [];
    for (let y = g.minY + marginY; y <= g.maxY - marginY; y += 8) edgeY.push(y);
    for (let x = g.minX + marginX; x <= g.maxX - marginX; x += 8) edgeX.push(x);
    for (const y of edgeY) for (const x of edgeX) {
      probe(g.minX, y, x, g.minY, STEEP_OPEN * 0.5, corners); // left → top
      probe(g.maxX, y, x, g.minY, STEEP_OPEN * 0.5, corners); // right → top
      probe(g.minX, y, x, g.maxY, STEEP_OPEN * 0.5, corners); // left → bottom
      probe(g.maxX, y, x, g.maxY, STEEP_OPEN * 0.5, corners); // right → bottom
    }
    corners.sort((p, q) => q.open * q.score - p.open * p.score);
    if (geo.opts.trace) console.log(`  corner: region ${g.minX},${g.minY}-${g.maxX},${g.maxY} coarse ${corners.length}`, corners.slice(0, 3).map((c) => `(${c.ax},${c.ay})→(${c.bx},${c.by}) score ${c.score.toFixed(2)} open ${c.open.toFixed(2)}`).join(" | "));
    for (const c of corners.slice(0, 4)) {
      const onY = c.ax === g.minX || c.ax === g.maxX; // a: on a vertical edge, b: on a horizontal edge
      for (let da = -8; da <= 8; da += 2) for (let db = -8; db <= 8; db += 2) {
        if (onY) consider(c.ax, c.ay + da, c.bx + db, c.by, Math.hypot(c.bx + db - c.ax, c.by - c.ay - da), STEEP_OPEN);
      }
    }
  }
  if (!cands.length && geo.opts && geo.opts.steep) {
    // Coarse first — every steep slope at a coarse step, a loose open share — then the best few
    // refined at a fine step with the real requirement: a 12 px gutter at 35° is missed by a
    // coarse line that drifts out of it half-way along.
    const coarse = [];
    const probe = (ax, ay, bx, by, len, minOpen, sink) => { const before = cands.length; consider(ax, ay, bx, by, len, minOpen); if (cands.length > before) sink.push(cands.pop()); };
    const maxDy2 = Math.round(bw * CUT_SLANT_STEEP), stepDy2 = Math.max(3, Math.round(maxDy2 / 14));
    for (let yA = g.minY + marginY; yA <= g.maxY - marginY; yA += 4) {
      for (let d = -maxDy2; d <= maxDy2; d += stepDy2) {
        if (Math.abs(d) <= maxDy) continue;
        const yB = yA + d;
        if (yB < g.minY + marginY || yB > g.maxY - marginY) continue;
        probe(g.minX, yA, g.maxX, yB, Math.hypot(bw, d), STEEP_OPEN * 0.5, coarse);
      }
    }
    const maxDx2 = Math.round(bh * CUT_SLANT_STEEP), stepDx2 = Math.max(3, Math.round(maxDx2 / 14));
    for (let xA = g.minX + marginX; xA <= g.maxX - marginX; xA += 4) {
      for (let d = -maxDx2; d <= maxDx2; d += stepDx2) {
        if (Math.abs(d) <= maxDx) continue;
        const xB = xA + d;
        if (xB < g.minX + marginX || xB > g.maxX - marginX) continue;
        probe(xA, g.minY, xB, g.maxY, Math.hypot(bh, d), STEEP_OPEN * 0.5, coarse);
      }
    }
    coarse.sort((p, q) => q.open * q.score - p.open * p.score);
    if (geo.opts.trace) console.log(`  steep: region ${g.minX},${g.minY}-${g.maxX},${g.maxY} area ${(g.area / (geo.W * geo.H) * 100).toFixed(0)}% coarse candidates ${coarse.length}`, coarse.slice(0, 3).map((c) => `(${c.ax},${c.ay})→(${c.bx},${c.by}) score ${c.score.toFixed(2)} open ${c.open.toFixed(2)}`).join(" | "));
    for (const c of coarse.slice(0, 4)) {
      const horizontal = c.ax === g.minX && c.bx === g.maxX;
      const step = horizontal ? stepDy2 : stepDx2;
      for (let da = -step; da <= step; da += 2) {
        for (let db = -step; db <= step; db += 2) {
          if (horizontal) consider(c.ax, c.ay + da, c.bx, c.by + db, Math.hypot(bw, c.by + db - c.ay - da), STEEP_OPEN);
          else consider(c.ax + da, c.ay, c.bx + db, c.by, Math.hypot(bh, c.bx + db - c.ax - da), STEEP_OPEN);
        }
      }
    }
  }

  cands.sort((p, q) => q.score - p.score);
  const minSide = Math.max(SPLIT_MIN_AREA * geo.W * geo.H, g.area * 0.1);
  // (J) A panel in a corner of the region, bounded by an L of gutter — the top-right panel
  // over the big middle one on Kenja no Mago p. 9: under it a gutter from the right edge to
  // where it meets the top-left panel's slant, beside it the top-left panel itself (another
  // region) with a balloon over the border. No single line scores: half of any line through
  // the gutter runs inside the middle panel. The rectangle from the region's corner to the L's
  // corner is the cut when one leg is mostly gutter (crossed by art for a stretch at most) and
  // the other is gutter too, or runs where the region is not (page, another panel) and cuts no
  // art; both sides of it panel-sized, the inner side filling its rectangle.
  // Every sample's class along each column and row is worked out once (2 px grid, samples 3 px
  // apart along a leg) and a leg is read off prefix sums, so every corner is tried.
  if (!cands.length && geo.opts && geo.opts.cornerRect) {
    const SS = 3, GS = 2;
    const sampleKinds = (ax, ay, dx, dy, count, nx, ny) => {
      // kinds: 2 open gutter, 1 thin gutter (after the run test), 0 blank bridge, -1 inked bridge, 3 neither
      const kinds = new Int8Array(count), edges = [];
      for (let k = 0; k < count; k++) {
        const x = ax + dx * k * SS, y = ay + dy * k * SS;
        if (hit(Math.round(x), Math.round(y))) {
          const e = thinGutter(geo, x, y, nx, ny);
          if (e) { kinds[k] = 1; edges[k] = e; }
          else kinds[k] = geo.paper[Math.round(y) * geo.W + Math.round(x)] ? 0 : -1;
          continue;
        }
        kinds[k] = sandwiched(x, y, nx, ny) ? 2 : 3;
      }
      // thin-gutter runs: straight (edges steady) and long enough, else bridge
      for (let k = 0; k < count; ) {
        if (kinds[k] !== 1) { k++; continue; }
        let j = k + 1;
        while (j < count && kinds[j] === 1 && Math.abs(edges[j][0] - edges[j - 1][0]) <= EDGE_JITTER && Math.abs(edges[j][1] - edges[j - 1][1]) <= EDGE_JITTER) j++;
        if (j - k < GUTTER_RUN) for (let q = k; q < j; q++) kinds[q] = -2; // short thin run: bridge, weight 1
        k = j;
      }
      // prefix sums: gutter, open, bridge (weighted), inked, neither
      const P = { g: new Float32Array(count + 1), o: new Float32Array(count + 1), b: new Float32Array(count + 1), i: new Float32Array(count + 1), n: new Float32Array(count + 1) };
      for (let k = 0; k < count; k++) {
        const kd = kinds[k];
        P.g[k + 1] = P.g[k] + (kd === 1 || kd === 2 ? 1 : 0);
        P.o[k + 1] = P.o[k] + (kd === 2 ? 1 : 0);
        P.b[k + 1] = P.b[k] + (kd === 0 ? BRIDGE_BLANK : kd === -1 || kd === -2 ? 1 : 0);
        P.i[k + 1] = P.i[k] + (kd === -1 ? 1 : 0);
        P.n[k + 1] = P.n[k] + (kd === 3 ? 1 : 0);
      }
      return P;
    };
    const rowsN = Math.floor(bh / SS) + 1, colsN = Math.floor(bw / SS) + 1;
    const colP = new Map(), rowP = new Map();
    for (let x = g.minX; x <= g.maxX; x += GS) colP.set(x, sampleKinds(x, g.minY, 0, 1, rowsN, 1, 0));
    for (let y = g.minY; y <= g.maxY; y += GS) rowP.set(y, sampleKinds(g.minX, y, 1, 0, colsN, 0, 1));
    const leg = (P, k0, k1) => { // samples k0..k1 inclusive
      const n = k1 - k0 + 1;
      return { n, g: P.g[k1 + 1] - P.g[k0], o: P.o[k1 + 1] - P.o[k0], b: P.b[k1 + 1] - P.b[k0], i: P.i[k1 + 1] - P.i[k0], ne: P.n[k1 + 1] - P.n[k0] };
    };
    const strong = (L) => L.g >= (geo.opts.cornerStrong || 0.5) * L.n && L.g / (L.g + L.b) >= 0.6;
    const both = (L) => L.g >= 0.55 * L.n && L.g / (L.g + L.b) >= 0.6;
    const soft = (L) => L.ne >= 0.6 * L.n && L.i <= 0.15 * L.n;
    const minW = Math.max(12, Math.round(bw * 0.12)), minH = Math.max(12, Math.round(bh * 0.12));
    const rects = [];
    let bestTrace = null;
    for (let cx = g.minX + minW; cx <= g.maxX - minW; cx += GS) {
      const cP = colP.get(cx - ((cx - g.minX) % GS));
      const kx = Math.round((cx - g.minX) / SS);
      for (let cy = g.minY + minH; cy <= g.maxY - minH; cy += GS) {
        const rP = rowP.get(cy - ((cy - g.minY) % GS));
        const ky = Math.round((cy - g.minY) / SS);
        const up = leg(cP, 0, ky), down = leg(cP, ky, rowsN - 1), left = leg(rP, 0, kx), right = leg(rP, kx, colsN - 1);
        const corners = [
          [up, right, { l: cx, t: g.minY, r: g.maxX, b: cy }],
          [up, left, { l: g.minX, t: g.minY, r: cx, b: cy }],
          [down, right, { l: cx, t: cy, r: g.maxX, b: g.maxY }],
          [down, left, { l: g.minX, t: cy, r: cx, b: g.maxY }]
        ];
        for (const [v, h, rect] of corners) {
          const ok = (both(v) && both(h)) || (geo.opts.cornerSoft && ((strong(v) && soft(h)) || (strong(h) && soft(v))));
          if (geo.opts.trace) {
            const q = Math.max(Math.min(v.g / v.n, h.g / h.n + (soft(h) ? 1 : 0)), Math.min(h.g / h.n, v.g / v.n + (soft(v) ? 1 : 0)));
            if (!bestTrace || q > bestTrace.q) bestTrace = { q, rect, v: `g${(v.g / v.n).toFixed(2)} b${(v.b / v.n).toFixed(2)} i${(v.i / v.n).toFixed(2)} ne${(v.ne / v.n).toFixed(2)}`, h: `g${(h.g / h.n).toFixed(2)} b${(h.b / h.n).toFixed(2)} i${(h.i / h.n).toFixed(2)} ne${(h.ne / h.n).toFixed(2)}` };
          }
          if (!ok) continue;
          const gN = v.g + h.g, bN = v.b + h.b;
          rects.push({ rect, score: gN / (gN + bN), gutter: gN / (v.n + h.n), open: (v.o + h.o) / Math.max(1, gN) });
        }
      }
    }
    rects.sort((p, q) => q.gutter - p.gutter);
    if (geo.opts.trace) console.log(`  cornerRect: region ${g.minX},${g.minY}-${g.maxX},${g.maxY} ${rects.length} candidates; best ${JSON.stringify(bestTrace)}`, rects.slice(0, 2).map((c) => `[${c.rect.l},${c.rect.t}-${c.rect.r},${c.rect.b}] gutter ${c.gutter.toFixed(2)} score ${c.score.toFixed(2)}`).join(" | "));
    for (const c of rects.slice(0, 40)) {
      const rect = c.rect;
      const a = measure(geo, { id: g.id, rects: [...(g.rects || []), { ...rect, keep: true }], cuts: g.cuts, quads: g.quads }, g);
      const o = measure(geo, { id: g.id, rects: [...(g.rects || []), { ...rect, keep: false }], cuts: g.cuts, quads: g.quads }, g);
      if (a.area < minSide || o.area < minSide) continue;
      // the inner part must mostly fill its rectangle (a panel), not be a sliver of the region
      if (a.area < 0.5 * (rect.r - rect.l + 1) * (rect.b - rect.t + 1)) continue;
      return { rect, score: c.score, open: c.open };
    }
  }
  for (const c of cands.slice(0, 12)) {
    let a = 0, b = 0;
    for (let y = g.minY; y <= g.maxY; y++) {
      for (let x = g.minX; x <= g.maxX; x++) {
        if (!inside(geo, g, x, y)) continue;
        if ((c.bx - c.ax) * (y - c.ay) - (c.by - c.ay) * (x - c.ax) > 0) a++; else b++;
      }
    }
    if (Math.min(a, b) >= minSide) return c;
  }
  return null;
}

// ── Frames ─────────────────────────────────────────────────────────────
//
// The gutter tells panels apart only where there is one. Some layouts
// have none on a side: a borderless panel (figures on open page) sitting
// on a row of boxed panels, or two panels split by one drawn line with a
// figure overlapping it. Their frames are still drawn: long, thin,
// straight lines. Find those across the page, close them into
// four-sided frames, and let a frame split whatever piece it sits in.
//
// A frame needs three solidly drawn sides; the fourth may be half
// hidden (a figure drawn over it). At least two sides must face open
// page just outside — a window or picture frame drawn inside art has
// art all round it.

const FRAME_SEG_MIN = 0.06;     // line segment, share of the page's long side
const FRAME_GAP = 3;            // px gap tolerated inside a segment
const FRAME_H_SLANT = 0.06;     // horizontals: max slope
const FRAME_V_SLANT = 0.3;      // verticals: max slope (slanted dividers)
const FRAME_LINES = 50;
const FRAME_SIDES = 24;         // side candidates tried per top / bottom pair         // longest lines kept per direction
const FRAME_STRONG = 0.85;      // three sides at least this drawn
const FRAME_WEAK = 0.5;         // ...the fourth at least this
const FRAME_SIDE_MIN = 0.06;    // each side ≥ this share of the long side
const FRAME_CORNER = 12;        // px slack where sides meet
const FRAME_OPEN = 0.6;         // a side "faces page" with this share of paper outside
const FRAME_OPEN_SIDES = 2;
const FRAME_GUTTER_IN = 0.3;
const FRAME_RUN_ON = 16;
const FRAME_RUN_FAN = 0.06;     // ± slope tried when following a side past its corner        // px past a corner checked for a frame line running on
const FRAME_INTERIOR_GUTTER = 0.85; // a row / column of the inside this blank = a gutter band    // max share of a side's inner band that's open gutter
const FRAME_BOUND = 0.7;        // a side bounds the piece when this much beyond it is outside
const FRAME_IN = 0.9;           // a frame splits a piece when this much of it lies in the piece
const FRAME_ALL = 0.85;         // ...but not when it is (nearly) the whole piece
const FRAME_TIP = 24;           // px of a side, from its corner, read to tell whether the corner is drawn
const FRAME_TIP_DRAWN = 0.85;    // ...and how much of it must be line (a figure over the corner leaves hair and folds, not a line)
const FRAME_REST = 0.1;         // a single frame needs this much art left beside it
const REST_ROW_WIDE = 1.6;     // ...or wider than this × the body's median row
const REST_ROW_MIN = 0.03;      // leftover rows narrower than this (of page width) are slivers

function inQuad(pts, x, y) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % 4];
    const c = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (c === 0) continue;
    if (sign === 0) sign = Math.sign(c);
    else if (Math.sign(c) !== sign) return false;
  }
  return true;
}

function findFrames(geo, leaky = false) {
  const { W, H, lum, paper } = geo;
  const leaked = [];
  if (geo.bgDark) return Object.assign([], { leaked });
  const L = Math.max(W, H);

  // border pixels: dark, with light within a few px on some side
  const mask = new Uint8Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      if (lum[i] >= LINE_DARK) continue;
      let lit = false;
      for (let d = 1; d <= 4 && !lit; d++) {
        if (x - d >= 0 && lum[i - d] > LINE_LIGHT) lit = true;
        else if (x + d < W && lum[i + d] > LINE_LIGHT) lit = true;
        else if (y - d >= 0 && lum[i - d * W] > LINE_LIGHT) lit = true;
        else if (y + d < H && lum[i + d * W] > LINE_LIGHT) lit = true;
      }
      if (lit) mask[i] = 1;
    }
  }
  // ±1 px tolerance baked in, so a lookup is one read
  const dm = new Uint8Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      dm[i] = mask[i] | mask[i - 1] | mask[i + 1] | mask[i - W] | mask[i + W];
    }
  }
  const at = (x, y) => {
    const xi = (x + 0.5) | 0, yi = (y + 0.5) | 0;
    return xi < 1 || yi < 1 || xi >= W - 1 || yi >= H - 1 ? 0 : dm[yi * W + xi];
  };

  // straight runs along lines pos(t) = o + s·(t − mid)
  const sweep = (horizontal) => {
    const span = horizontal ? W : H, across = horizontal ? H : W, mid = span / 2;
    const maxS = horizontal ? FRAME_H_SLANT : FRAME_V_SLANT, step = horizontal ? 0.01 : 0.02;
    const minLen = FRAME_SEG_MIN * L;
    const segs = [];
    for (let s = -maxS; s <= maxS + 1e-9; s += step) {
      for (let o = 1; o < across - 1; o++) {
        let a = -1, b = -1, gap = 0;
        const flush = () => { if (a >= 0 && b - a + 1 >= minLen) segs.push({ o, s, a, b, len: b - a + 1 }); a = -1; gap = 0; };
        for (let t = 0; t < span; t++) {
          const u = o + s * (t - mid);
          if (u < 1 || u >= across - 1) { flush(); continue; }
          const ui = (u + 0.5) | 0;
          const hit = horizontal ? dm[ui * W + t] : dm[t * W + ui];
          if (hit) { if (a < 0) a = t; b = t; gap = 0; } else if (a >= 0 && ++gap > FRAME_GAP) flush();
        }
        flush();
      }
    }
    // one line per stroke: drop near-duplicates of a longer one, then
    // join collinear pieces (a frame line broken where art covers it)
    segs.sort((p, q) => q.len - p.len);
    const pos = (g, t) => g.o + g.s * (t - mid);
    const lines = [];
    for (const g of segs) {
      const m = (g.a + g.b) / 2;
      const same = lines.find((h) => Math.abs(h.s - g.s) <= 0.04 && Math.abs(pos(h, m) - pos(g, m)) <= 5 &&
        Math.abs(pos(h, g.a) - pos(g, g.a)) <= 5 && Math.abs(pos(h, g.b) - pos(g, g.b)) <= 5);
      if (same) { same.a = Math.min(same.a, g.a); same.b = Math.max(same.b, g.b); same.total += Math.max(0, g.len - 0); continue; }
      if (lines.length < FRAME_LINES * 4) lines.push({ o: g.o, s: g.s, a: g.a, b: g.b, total: g.len, horizontal, mid });
    }
    lines.sort((p, q) => q.total - p.total);
    return lines.slice(0, FRAME_LINES);
  };
  const hs = sweep(true), vs = sweep(false);
  if (geo.opts && geo.opts.trace) {
    console.log(`  frame lines: horizontal`, hs.slice(0, 8).map((l) => `y≈${Math.round(l.o)} s${l.s.toFixed(2)} x${l.a}–${l.b} (${l.total})`).join(" | "));
    console.log(`  frame lines: vertical`, vs.slice(0, 8).map((l) => `x≈${Math.round(l.o)} s${l.s.toFixed(2)} y${l.a}–${l.b} (${l.total})`).join(" | "));
  }
  // the page edge can close a panel that bleeds off it (one side at most)
  hs.push({ o: 0, s: 0, a: 0, b: W - 1, horizontal: true, mid: W / 2, edge: true },
          { o: H - 1, s: 0, a: 0, b: W - 1, horizontal: true, mid: W / 2, edge: true });
  vs.push({ o: 0, s: 0, a: 0, b: H - 1, horizontal: false, mid: H / 2, edge: true },
          { o: W - 1, s: 0, a: 0, b: H - 1, horizontal: false, mid: H / 2, edge: true });

  // running count of line pixels along each line, so a side's coverage
  // is one subtraction
  for (const ln of [...hs, ...vs]) {
    const span = ln.horizontal ? W : H;
    const pre = new Int32Array(span + 1);
    for (let t = 0; t < span; t++) {
      const u = ln.o + ln.s * (t - ln.mid);
      // ±3 px: segments of one frame line a few px apart are merged into one line (the top
      // panel's right side on Kenja no Mago p. 7 sat 3 px from the bottom panel's, read as 0.01
      // drawn), and `at` tolerates ±1 only
      const wide = (geo.opts && geo.opts.coverWide) || 0;
      pre[t + 1] = pre[t] + (ln.edge ? 1 : ln.horizontal ? (at(t, u) || (wide && (at(t, u - wide) || at(t, u + wide))) ? 1 : 0) : (at(u, t) || (wide && (at(u - wide, t) || at(u + wide, t))) ? 1 : 0));
    }
    ln.pre = pre;
  }
  const lineCover = (ln, t0, t1) => {
    const span = ln.pre.length - 1;
    const a = Math.max(0, Math.min(span - 1, Math.round(Math.min(t0, t1))));
    const b = Math.max(0, Math.min(span - 1, Math.round(Math.max(t0, t1))));
    return (ln.pre[b + 1] - ln.pre[a]) / (b - a + 1);
  };

  // horizontal h: y = h.o + h.s·(x − h.mid); vertical v: x = v.o + v.s·(y − v.mid)
  const cross = (h, v) => {
    let y = h.o, x = 0;
    for (let k = 0; k < 4; k++) { x = v.o + v.s * (y - v.mid); y = h.o + h.s * (x - h.mid); }
    return [x, y];
  };
  const cover = (p, q) => {
    const n = Math.max(1, Math.round(Math.hypot(q[0] - p[0], q[1] - p[1])));
    let hit = 0;
    for (let k = 0; k <= n; k++) if (at(p[0] + ((q[0] - p[0]) * k) / n, p[1] + ((q[1] - p[1]) * k) / n)) hit++;
    return hit / (n + 1);
  };
  // share of a side with open page just beyond its line (outward normal o)
  const isPaper = (x, y) => {
    const xi = Math.round(x), yi = Math.round(y);
    return xi < 0 || yi < 0 || xi >= W || yi >= H || paper[yi * W + xi] === 1;
  };
  const openOut = (p, q, ox, oy) => {
    const n = Math.max(1, Math.round(Math.hypot(q[0] - p[0], q[1] - p[1]) / 2));
    let ok = 0;
    for (let k = 0; k <= n; k++) {
      const x = p[0] + ((q[0] - p[0]) * k) / n, y = p[1] + ((q[1] - p[1]) * k) / n;
      let d = 1;
      while (d <= 6 && lum[Math.round(y + oy * d) * W + Math.round(x + ox * d)] < LINE_LIGHT &&
             !isPaper(x + ox * d, y + oy * d)) d++;
      let all = true;
      for (let e = d + 1; e <= d + 3 && all; e++) all = isPaper(x + ox * e, y + oy * e);
      if (all) ok++;
    }
    return ok / (n + 1);
  };
  const within = (v, lo, hi) => v >= lo - FRAME_CORNER && v <= hi + FRAME_CORNER;
  // does a gutter band run through the frame (a column or row of its
  // inside nearly all open gutter or blank page — narrow gutters get
  // sealed by the ink dilation, so count blank too)? Then it spans two
  // panels.
  // running counts of blank (open gutter or paper) pixels down each column
  // and along each row
  const colPre = new Uint16Array(W * (H + 1)), rowPre = new Uint16Array(H * (W + 1));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const b = !geo.label[i] || paper[i] ? 1 : 0;
      colPre[(y + 1) * W + x] = colPre[y * W + x] + b;
      rowPre[y * (W + 1) + x + 1] = rowPre[y * (W + 1) + x] + b;
    }
  }
  // flooded-only prefix sums, for the leak test (paper inside a panel is not a gutter)
  const colF = new Uint16Array(W * (H + 1)), rowF = new Uint16Array(H * (W + 1));
  {
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x, b = geo.label[i] ? 0 : 1;
        colF[(y + 1) * W + x] = colF[y * W + x] + b;
        rowF[y * (W + 1) + x + 1] = rowF[y * (W + 1) + x] + b;
      }
    }
  }
  const interiorFlood = (pts) => {
    const xs = pts.map((p) => p[0]).sort((a, b) => a - b), ys = pts.map((p) => p[1]).sort((a, b) => a - b);
    const x0 = Math.max(0, Math.ceil(xs[1]) + 6), x1 = Math.min(W - 1, Math.floor(xs[2]) - 6);
    const y0 = Math.max(0, Math.ceil(ys[1]) + 6), y1 = Math.min(H - 1, Math.floor(ys[2]) - 6);
    if (x1 - x0 < 8 || y1 - y0 < 8) return 1;
    let worst = 0;
    for (let x = x0; x <= x1; x++) worst = Math.max(worst, (colF[(y1 + 1) * W + x] - colF[y0 * W + x]) / (y1 - y0 + 1));
    for (let y = y0; y <= y1; y++) worst = Math.max(worst, (rowF[y * (W + 1) + x1 + 1] - rowF[y * (W + 1) + x0]) / (x1 - x0 + 1));
    return worst;
  };
  const interiorGutter = (pts, strict = false) => {
    // the frame's inside, approximated by its box inset past the slant
    const xs = pts.map((p) => p[0]).sort((a, b) => a - b), ys = pts.map((p) => p[1]).sort((a, b) => a - b);
    const x0 = Math.max(0, Math.ceil(xs[1]) + 6), x1 = Math.min(W - 1, Math.floor(xs[2]) - 6);
    const y0 = Math.max(0, Math.ceil(ys[1]) + 6), y1 = Math.min(H - 1, Math.floor(ys[2]) - 6);
    if (x1 - x0 < 8 || y1 - y0 < 8) return 1;
    // (S) a blank column or row through the frame is a gutter only when it is ruled: a dark
    // edge a steady distance away on both of its sides along most of its length. A panel's
    // blank inner margin (art standing off the frame) is blank the whole height too, but ruled
    // on the frame's side only — the left panel on Kenja no Mago p. 30 lost its frame to it.
    const ruled = !strict && geo.opts && geo.opts.interiorRuled !== false;
    const isRuled = (vertical, pos) => {
      let ok = 0, n = 0, prev = null;
      for (let t = vertical ? y0 : x0; t <= (vertical ? y1 : x1); t += 3) {
        const x = vertical ? pos : t, y = vertical ? t : pos;
        const e = thinGutter(geo, x, y, vertical ? 1 : 0, vertical ? 0 : 1);
        n++;
        if (e && (!prev || (Math.abs(e[0] - prev[0]) <= EDGE_JITTER && Math.abs(e[1] - prev[1]) <= EDGE_JITTER))) ok++;
        prev = e;
      }
      return n > 0 && ok >= 0.7 * n;
    };
    // (a column or row the flood itself runs through is a gutter whatever its width)
    let worst = 0;
    for (let x = x0; x <= x1; x++) {
      const v = (colPre[(y1 + 1) * W + x] - colPre[y0 * W + x]) / (y1 - y0 + 1);
      const f = (colF[(y1 + 1) * W + x] - colF[y0 * W + x]) / (y1 - y0 + 1);
      if (v > worst && (!ruled || v <= FRAME_INTERIOR_GUTTER || f > FRAME_INTERIOR_GUTTER || isRuled(true, x))) worst = v;
    }
    for (let y = y0; y <= y1; y++) {
      const v = (rowPre[y * (W + 1) + x1 + 1] - rowPre[y * (W + 1) + x0]) / (x1 - x0 + 1);
      const f = (rowF[y * (W + 1) + x1 + 1] - rowF[y * (W + 1) + x0]) / (x1 - x0 + 1);
      if (v > worst && (!ruled || v <= FRAME_INTERIOR_GUTTER || f > FRAME_INTERIOR_GUTTER || isRuled(false, y))) worst = v;
    }
    return worst;
  };
  // share of a side whose inner band (past its line) is flooded gutter
  const gutterIn = (p, q, ix, iy) => {
    const n = Math.max(1, Math.round(Math.hypot(q[0] - p[0], q[1] - p[1]) / 3));
    let gut = 0, cnt = 0;
    for (let k = 1; k < n; k++) {
      const x = p[0] + ((q[0] - p[0]) * k) / n, y = p[1] + ((q[1] - p[1]) * k) / n;
      for (const d of [5, 8]) {
        const xi = Math.round(x + ix * d), yi = Math.round(y + iy * d);
        if (xi < 0 || yi < 0 || xi >= W || yi >= H) continue;
        cnt++;
        if (!geo.label[yi * W + xi]) gut++;
      }
    }
    return cnt ? gut / cnt : 0;
  };
  const minSide = FRAME_SIDE_MIN * L;

  const quads = [];
  const seen = new Set(); // frames already judged, by corners rounded to 6 px
  for (const T of hs) {
    for (const B of hs) {
      if (B === T) continue;
      const tY = T.o, bY = B.o;
      if (bY - tY < minSide) continue;
      if (Math.min(T.b, B.b) - Math.max(T.a, B.a) < minSide) continue;
      // left / right candidates meeting both T and B inside their spans
      const sides = [];
      for (const V of vs) {
        const tc = cross(T, V), bc = cross(B, V);
        if (!within(tc[0], T.a, T.b) || !within(bc[0], B.a, B.b)) continue;
        if (Math.min(V.b, bc[1]) - Math.max(V.a, tc[1]) < 0.5 * (bc[1] - tc[1])) continue;
        const vc = lineCover(V, tc[1], bc[1]);
        if (vc < FRAME_WEAK) continue;
        sides.push({ V, tc, bc, vc });
      }
      // the best-drawn few, left to right
      sides.sort((p, q) => q.vc - p.vc);
      if (geo.opts && geo.opts.tracePair && Math.abs(B.o - geo.opts.tracePair) < 4 && T.edge) {
        console.log(`  sides for Tedge B${Math.round(B.o)}:`, sides.map((sd) => `x${Math.round(sd.tc[0])} vc${sd.vc.toFixed(2)}`).join(" "));
        for (const V of vs.slice(0, 4)) { const tc = cross(T, V), bc = cross(B, V); console.log(`   V x≈${Math.round(V.o)} s${V.s.toFixed(3)} y${V.a}–${V.b}: tc ${tc.map(Math.round)} bc ${bc.map(Math.round)} withinT ${within(tc[0], T.a, T.b)} withinB ${within(bc[0], B.a, B.b)} cover ${lineCover(V, tc[1], bc[1]).toFixed(2)}`); }
      }
      sides.length = Math.min(sides.length, FRAME_SIDES);
      sides.sort((p, q) => p.tc[0] - q.tc[0]);
      for (let i = 0; i < sides.length; i++) {
        for (let j = i + 1; j < sides.length; j++) {
          const l = sides[i], r = sides[j];
          if (r.tc[0] - l.tc[0] < minSide || r.bc[0] - l.bc[0] < minSide) continue;
          const pts = [l.tc, r.tc, r.bc, l.bc];
          const edges = [T.edge, r.V.edge, B.edge, l.V.edge];
          if (edges.filter(Boolean).length > 1) continue;
          const cov = [lineCover(T, l.tc[0], r.tc[0]), lineCover(r.V, r.tc[1], r.bc[1]),
                       lineCover(B, l.bc[0], r.bc[0]), lineCover(l.V, l.tc[1], l.bc[1])];
          const sorted = [...cov].sort((p, q) => q - p);
          if (geo.opts && geo.opts.tracePair && Math.abs(B.o - geo.opts.tracePair) < 4) console.log(`  pair T${T.edge ? "edge" : Math.round(T.o)} B${Math.round(B.o)} l${Math.round(l.tc[0])} r${Math.round(r.tc[0])} cov ${cov.map((v) => v.toFixed(2)).join("/")}`);
          if (sorted[2] < FRAME_STRONG || sorted[3] < FRAME_WEAK) continue;
          if (cov.filter((v, k) => !edges[k] && v >= FRAME_STRONG).length < 2) continue;
          const key = pts.map(([x, y]) => `${Math.round(x / 6)},${Math.round(y / 6)}`).join(" ");
          if (seen.has(key)) continue;
          seen.add(key);
          const rej = (why) => { if (geo.opts && geo.opts.trace && (r.tc[0] - l.tc[0]) * (l.bc[1] - l.tc[1]) > 0.08 * W * H) console.log(`  frame rejected [${pts.map(([x, y]) => `${Math.round(x)},${Math.round(y)}`).join(" ")}] cov ${cov.map((v) => v.toFixed(2)).join("/")}: ${why}`); };
          // a partly hidden side still meets real corners: the two sides
          // beside it stop there instead of running on past it (an art
          // line across a panel would cut its frame lines mid-way)
          // the page edge doesn't count as facing page: two drawn sides must
          const open = [openOut(l.tc, r.tc, 0, -1), openOut(r.tc, r.bc, 1, 0), openOut(l.bc, r.bc, 0, 1), openOut(l.tc, l.bc, -1, 0)]
            .map((v, k) => (edges[k] ? 0 : v));
          if (open.filter((v) => v >= FRAME_OPEN).length < FRAME_OPEN_SIDES) { rej(`open ${open.map((v) => v.toFixed(2)).join("/")}`); continue; }
          // just inside every drawn side is panel, not the page's open gutter
          // (two stacked panels' borders would otherwise make one frame)
          const ins = [[l.tc, r.tc, 0, 1], [r.tc, r.bc, -1, 0], [l.bc, r.bc, 0, -1], [l.tc, l.bc, 1, 0]];
          if (ins.some(([p, q, ix, iy], k) => !edges[k] && gutterIn(p, q, ix, iy) > FRAME_GUTTER_IN)) {
            rej(`gutter inside ${ins.map(([p, q, ix, iy]) => gutterIn(p, q, ix, iy).toFixed(2)).join("/")}`);
            // a leaked frame: well drawn, art inside, flooded inside, no gutter row through it
            if (leaky && sorted[3] >= 0.9) {
              const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
              let tot = 0, flooded = 0, inked = 0;
              for (let y = Math.max(0, Math.ceil(Math.min(...ys)) + 3); y <= Math.min(H - 1, Math.max(...ys) - 3); y += 3) {
                for (let x = Math.max(0, Math.ceil(Math.min(...xs)) + 3); x <= Math.min(W - 1, Math.max(...xs) - 3); x += 3) {
                  if (!inQuad(pts, x, y)) continue;
                  tot++;
                  if (!geo.label[y * W + x]) flooded++; else if (!paper[y * W + x]) inked++;
                }
              }
              const area = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
              const floodRow = interiorFlood(pts);
              if (geo.opts && geo.opts.trace) console.log(`  leak candidate [${pts.map(([x, y]) => `${Math.round(x)},${Math.round(y)}`).join(" ")}] flooded ${(flooded / tot).toFixed(2)} inked ${(inked / tot).toFixed(2)} flood row ${floodRow.toFixed(2)} area ${(area / (W * H) * 100).toFixed(0)}%`);
              if (tot && area >= 0.04 * W * H && flooded / tot >= 0.2 && inked / tot >= 0.1 && floodRow < 0.97) leaked.push({ pts, area });
            }
            continue;
          }
          if (interiorGutter(pts) > FRAME_INTERIOR_GUTTER) { rej(`interior gutter ${interiorGutter(pts).toFixed(2)}`); continue; }
          // A frame is closed: its lines stop at its corners. An art line
          // across a panel makes a "frame" with that panel's own border,
          // which runs on straight past the fake corner. Followed along the
          // side's own detected line, so art drawn across the gap beyond a
          // real corner doesn't count; a gutter between two panels whose
          // lines align is a clean gap.
          // (a small fan of angles around the side: the detected line can be
          // a degree or two off the drawn one)
          const lightAt = (x, y) => {
            const xi = Math.round(x), yi = Math.round(y);
            return xi < 0 || yi < 0 || xi >= W || yi >= H || lum[yi * W + xi] > LINE_LIGHT;
          };
          // (ox, oy): outward from the frame — a border running on has the
          // open gutter just outside it, art drawn across a gap doesn't
          const runsOn = (line, from, dir, ox, oy) => {
            const p0 = line.horizontal ? [from, line.o + line.s * (from - line.mid)] : [line.o + line.s * (from - line.mid), from];
            // (and from up to 2 px either side: the detected line can sit a
            // px or two off the drawn one at the corner)
            for (let off = -2; off <= 2; off++) {
              for (let ds = -FRAME_RUN_FAN; ds <= FRAME_RUN_FAN + 1e-9; ds += FRAME_RUN_FAN / 4) {
                const sl = line.s + ds;
                let gap = 0, ok = true;
                for (let d = 2; d <= FRAME_RUN_ON && ok; d++) {
                  const x = line.horizontal ? p0[0] + dir * d : p0[0] + off + sl * dir * d;
                  const y = line.horizontal ? p0[1] + off + sl * dir * d : p0[1] + dir * d;
                  if (at(x, y) && (lightAt(x + ox * 4, y + oy * 4) || lightAt(x + ox * 5, y + oy * 5))) gap = 0;
                  else if (++gap > 2) ok = false;
                }
                if (ok) return true;
              }
            }
            return false;
          };
          const sideLines = [T, r.V, B, l.V];
          const OUT = [[0, -1], [1, 0], [0, 1], [-1, 0]];
          const ends = [
            [0, l.tc[0], -1], [0, r.tc[0], 1],   // top past TL (left), past TR (right)
            [2, l.bc[0], -1], [2, r.bc[0], 1],   // bottom
            [3, l.tc[1], -1], [3, l.bc[1], 1],   // left past TL (up), past BL (down)
            [1, r.tc[1], -1], [1, r.bc[1], 1]    // right
          ];
          // decided per piece (splitByFrames): it only rules a frame out on
          // a side that bounds the piece — on the side facing the fused art,
          // that art may be drawn right across the gap
          const runs = [false, false, false, false];
          for (const [k, from, dir] of ends) {
            if (!edges[k] && !runs[k] && runsOn(sideLines[k], from, dir, OUT[k][0], OUT[k][1])) runs[k] = true;
          }
          const area = 0.5 * Math.abs(pts.reduce((acc, [x, y], k) => {
            const [x2, y2] = pts[(k + 1) % 4];
            return acc + x * y2 - x2 * y;
          }, 0));
          // the plain test too (any blank column or row through the frame): a frame set into a
          // page-wide picture is held to it in splitByFrames, where a long speed line can pass
          // for a frame's fourth side (Kenja no Mago ch. 2 p. 2)
          // how well each side is drawn over its first and last stretch: a corner can be seen
          // when the side meeting it there is drawn up to it (splitByFrames, `seenCorner`)
          const tips = pts.map((p, k) => {
            if (edges[k]) return [0, 0];
            const q = pts[(k + 1) % 4], len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
            const f = Math.min(0.25, FRAME_TIP / len);
            const along = (t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
            return [cover(along(0.02), along(f)), cover(along(1 - f), along(0.98))];
          });
          quads.push({ pts, area, cov, runs, tips, blankThrough: interiorGutter(pts, true) });
        }
      }
    }
  }
  // near-identical frames (neighbouring offsets of the same lines): keep one
  quads.sort((p, q) => q.area - p.area);
  const kept = [];
  for (const q of quads) {
    const dup = kept.some((k) => k.pts.every(([x, y], i) => Math.hypot(x - q.pts[i][0], y - q.pts[i][1]) <= 10));
    if (!dup) kept.push(q);
  }
  return Object.assign(kept, { leaked });
}

// Split piece g by the frames lying in it. Returns the new pieces, or null.
function splitByFrames(geo, g, frames, minPanelPx) {
  const { W, label } = geo;
  const STEP = 3;
  // frames inside this piece, with their area in it
  const cands = [];
  for (const f of frames) {
    const xs = f.pts.map((p) => p[0]), ys = f.pts.map((p) => p[1]);
    // must lie (nearly) within the piece's box to lie in the piece
    const slack = 0.1 * Math.max(...xs) - 0.1 * Math.min(...xs) + 8;
    if (Math.min(...xs) < g.minX - slack || Math.max(...xs) > g.maxX + slack ||
        Math.min(...ys) < g.minY - slack || Math.max(...ys) > g.maxY + slack) continue;
    let solid = 0, mine = 0, total = 0, lumSum = 0, paperN = 0;
    for (let y = Math.max(0, Math.ceil(Math.min(...ys))); y <= Math.min(geo.H - 1, Math.max(...ys)); y += STEP) {
      for (let x = Math.max(0, Math.ceil(Math.min(...xs))); x <= Math.min(W - 1, Math.max(...xs)); x += STEP) {
        if (!inQuad(f.pts, x, y)) continue;
        total++;
        lumSum += geo.lum[y * W + x];
        paperN += geo.paper[y * W + x];
        if (!label[y * W + x]) continue; // open page inside the frame
        solid++;
        if (inside(geo, g, x, y)) mine++;
      }
    }
    if (solid < 0.3 * total || mine < FRAME_IN * solid) continue;
    const bigFrame = f.area >= (geo.opts && geo.opts.strictInPictureMin != null ? geo.opts.strictInPictureMin : 0.2) * g.area;
    if (geo.opts && geo.opts.strictInPicture && bigFrame && g.area >= 0.6 * W * geo.H && f.blankThrough > FRAME_INTERIOR_GUTTER) { if (geo.opts && geo.opts.trace) console.log(`  frame skipped in a page-wide piece: blank through it (${f.blankThrough.toFixed(2)})`); continue; }
    // (M) a "frame" that is black inside is lines in a black field (hair strands across a dark
    // panel on Kenja no Mago p. 6 made one, and the panel's upper half was lost with it); a
    // panel that is really all black is its own flood region anyway
    // (M) a "frame" with no blank paper inside is lines across toned art (hair strands over a
    // screentoned field, with a caption box's edge and the page's edge, made one on Kenja no
    // Mago p. 6, and the dark panel's upper half was lost with it); a panel drawn all in tone
    // or black is its own flood region anyway
    if (geo.opts && geo.opts.framePaperGuard && total && paperN / total < (geo.opts && geo.opts.framePaperMin || 0.08)) { if (geo.opts && geo.opts.trace) console.log(`  frame skipped: no paper inside (${(paperN / total).toFixed(2)}, lum ${Math.round(lumSum / total)})`); continue; }
    // a frame on the piece's own boundary: past at least two drawn sides
    // the piece ends (page, gutter, a cut). A window or doorway drawn
    // inside a panel has more of the panel beyond every side.
    const cx = xs.reduce((a, v) => a + v, 0) / 4, cy = ys.reduce((a, v) => a + v, 0) / 4;
    let bounding = 0, blind = false;
    for (let k = 0; k < 4; k++) {
      const [ax, ay] = f.pts[k], [bx, by] = f.pts[(k + 1) % 4];
      const mx = (ax + bx) / 2, my = (ay + by) / 2;
      const len = Math.hypot(bx - ax, by - ay) || 1;
      let nx = -(by - ay) / len, ny = (bx - ax) / len;
      if (nx * (mx - cx) + ny * (my - cy) < 0) { nx = -nx; ny = -ny; } // outward
      const onEdge = [ax, bx].every((v) => v <= 1 || v >= W - 2) || [ay, by].every((v) => v <= 1 || v >= geo.H - 2);
      if (onEdge) continue;
      let out = 0, n = 0;
      for (let t = 0.1; t <= 0.9; t += 0.05) {
        const px = ax + (bx - ax) * t, py = ay + (by - ay) * t;
        for (const d of [7, 10]) {
          const qx = Math.round(px + nx * d), qy = Math.round(py + ny * d);
          n++;
          if (qx < 0 || qy < 0 || qx >= W || qy >= geo.H || !inside(geo, g, qx, qy)) out++;
        }
      }
      // (C) a side with the picture going on beyond it is a divider only where a corner of it
      // can be seen: the side meeting it at one end drawn up to it. With neither (one end under
      // a figure, the other on the page's edge) it is a line of the drawing — a jacket's edge
      // down the bottom panel of Kenja no Mago ch. 2 p. 4 made a frame with the panel's border.
      if (geo.opts && geo.opts.seenCorner && f.tips && out < 0.3 * n) {
        const before = f.tips[(k + 3) % 4][1], after = f.tips[(k + 1) % 4][0];
        if (geo.opts.trace) console.log(`  frame [${f.pts.map(([x, y]) => `${Math.round(x)},${Math.round(y)}`).join(" ")}] side ${k} inside the piece: corners drawn ${before.toFixed(2)}/${after.toFixed(2)}`);
        if (before < FRAME_TIP_DRAWN && after < FRAME_TIP_DRAWN) blind = true;
      }
      if (out >= FRAME_BOUND * n) {
        bounding++;
        // its line runs on past a corner: it's that panel's own border,
        // and the "frame" an art line across the panel
        if (f.runs[k]) { bounding = -9; break; }
      }
    }
    const area = mine * STEP * STEP;
    // (X) on a page-wide picture a small frame with picture beyond every side is a box set
    // into it (the boy at the foot of the building, Kenja no Mago ch. 2 p. 2), not a window
    const inset = geo.opts && geo.opts.insetFrames && g.area >= 0.6 * W * geo.H && area <= 0.2 * g.area && bounding >= 0;
    if (bounding < 2 && !inset) continue;
    if (blind && !inset) { if (geo.opts && geo.opts.trace) console.log(`  frame skipped: a side inside the piece with no corner to be seen`); continue; }
    if (area < minPanelPx || area >= FRAME_ALL * g.area) continue;
    cands.push({ f, area });
  }
  if (!cands.length) return null;
  // largest first, no overlaps
  cands.sort((p, q) => q.area - p.area);
  const chosen = [];
  for (const c of cands) {
    const clash = chosen.some((k) => k.f.pts.some(([x, y]) => inQuad(c.f.pts, x, y)) || c.f.pts.some(([x, y]) => inQuad(k.f.pts, x, y)));
    if (!clash) chosen.push(c);
  }
  const rest = g.area - chosen.reduce((a, c) => a + c.area, 0);
  if (chosen.length === 1 && rest < Math.max(minPanelPx, FRAME_REST * g.area)) return null;

  // grown past the frame line and the region's dilation halo, so no
  // border slivers stay with the rest
  const grow = (pts, d) => {
    const cx = pts.reduce((a, p) => a + p[0], 0) / 4, cy = pts.reduce((a, p) => a + p[1], 0) / 4;
    return pts.map(([x, y]) => [x + Math.sign(x - cx) * d, y + Math.sign(y - cy) * d]);
  };
  const pad = geo.halo + 6;
  const base = { id: g.id, cuts: g.cuts, rects: g.rects, quads: g.quads || [] };
  const parts = chosen.map((c) => measure(geo, { ...base, quads: [...base.quads, { pts: grow(c.f.pts, pad), keep: true }] }, g));
  const restPiece = measure(geo, { ...base, quads: [...base.quads, ...chosen.map((c) => ({ pts: grow(c.f.pts, pad), keep: false }))] }, g);
  restPiece.frameRest = true;
  // one frame with only a sliver beside it: the frame is the whole panel
  if (chosen.length === 1 && restPiece.area < Math.max(minPanelPx, FRAME_REST * g.area)) return null;
  // several: a sliver left over is just border debris
  if (restPiece.area < minPanelPx) restPiece.bleed = true;
  const all = [...parts, restPiece].filter((p) => p.area > 0);
  for (const p of all) p.escapes = (g.escapes || []).filter((e) => inside(geo, p, e.seedX, e.seedY));
  return all;
}

// Leftover art beside frames, cut apart by gutter lines through open page
// (a borderless panel above a row of boxes gets sliced per column): join
// rests that touch along a shared edge back into one panel.
function mergeFrameRests(shapes, pageW, pageH, scale) {
  const list = [...shapes];
  const others = shapes.filter((s) => !s.frameRest && s.area >= PANEL_MIN_AREA);
  const gapMax = 0.02 * Math.max(pageW, pageH);
  const touch = (a, b) => {
    const gx = Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w);
    const gy = Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h);
    const ovY = -gy, ovX = -gx;
    return (gx <= gapMax && ovY >= 0.3 * Math.min(a.h, b.h)) || (gy <= gapMax && ovX >= 0.3 * Math.min(a.w, b.w));
  };
  for (let changed = true; changed; ) {
    changed = false;
    outer: for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (!a.frameRest || !b.frameRest || !touch(a, b)) continue;
        const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
        const rows = new Map(a.rows || []);
        for (const [ry, [lo, hi]] of b.rows || []) {
          const r = rows.get(ry);
          rows.set(ry, r ? [Math.min(r[0], lo), Math.max(r[1], hi)] : [lo, hi]);
        }
        const joined = {
          ...a, x, y, restLine: a.restLine || b.restLine,
          w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y,
          area: a.area + b.area,
          hull: convexHull([...a.hull, ...b.hull].flat()),
          escapes: [...(a.escapes || []), ...(b.escapes || [])],
          rows
        };
        // not if the joined art would take in part of a real panel
        if (others.some((o) => coveredShare(o, joined, scale) > 0.2)) continue;
        list[i] = joined;
        list.splice(j, 1);
        changed = true;
        break outer;
      }
    }
  }
  return list;
}

// (L) A borderless panel under (or over) a row of framed ones floods together with all of
// them, and the line cuts then run down the frames' sides right through it: each column
// comes away as its frame plus a slice of the borderless panel. Where the peel or the trim
// took a column's frame off and left art beyond its bottom (or top) line, the same line is
// followed into the sibling columns: a piece of the same region with that line drawn across
// it and art beyond is cut there too, and the slices beyond the line — a "bleed" among them —
// are one borderless panel's art (`frameRest`, joined by mergeFrameRests). Kenja no Mago
// ch. 2 p. 6: three slanted panels over the boy's face.
const REST_LINE_COVER = 0.75; // the line drawn across this much of the sibling's width
function extendRestLines(geo, pieces, minPanelPx) {
  const { W, H, lum } = geo;
  const pad = 2 + geo.halo;
  const L = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? 255 : lum[y * W + x]);
  const lineAt = (x, y) => {
    for (let o = -1; o <= 1; o++) {
      if (L(x, y + o) >= LINE_DARK) continue;
      for (let d = 2; d <= LINE_NEAR; d++) if (L(x, y + o - d) > LINE_LIGHT || L(x, y + o + d) > LINE_LIGHT) return true;
    }
    return false;
  };
  const trace = geo.opts && geo.opts.trace;
  // rests left by a peel or a trim, with the side of the box their art lies beyond
  const rests = [];
  for (const g of pieces) {
    if (!(g.frameRest || g.bleed) || g.area < 0.5 * minPanelPx || !g.rects || !g.rects.length) continue;
    const rect = g.rects[g.rects.length - 1];
    if (rect.keep !== false) continue;
    let below = 0, above = 0, n = 0;
    for (let y = g.minY; y <= g.maxY; y += 2) for (let x = g.minX; x <= g.maxX; x += 2) {
      if (!inside(geo, g, x, y)) continue;
      n++;
      if (y > rect.b) below++; else if (y < rect.t) above++;
    }
    if (!n) continue;
    if (below >= 0.7 * n) rests.push({ g, dir: 1, y: rect.b - pad });
    else if (above >= 0.7 * n) rests.push({ g, dir: -1, y: rect.t + pad });
  }
  // ...and pieces a near-level line cut left under (or over) it: the cut follows the blank
  // beside a neighbour's border, so the drawn line is looked for further off (Kenja no Mago
  // ch. 2 p. 10: the king's face under two panels and a column, halved by the first cut down
  // the gutter between them — its left half was cut off level, its right half stayed with the
  // column above it)
  for (const g of pieces) {
    if (g.frameRest || g.bleed || g.area < minPanelPx || !g.cuts.length) continue;
    const c = g.cuts[g.cuts.length - 1];
    if (Math.abs(c.by - c.ay) > 0.15 * Math.abs(c.bx - c.ax)) continue;
    const at = (x) => c.ay + ((c.by - c.ay) * (x - c.ax)) / (c.bx - c.ax);
    const mid = at((g.minX + g.maxX) / 2);
    const dir = (g.minY + g.maxY) / 2 > mid ? 1 : -1;
    rests.push({ g, dir, y: Math.round(mid), at, cut: true });
  }
  const done = new Set();
  for (const r of rests) {
    if (done.has(r.g)) continue;
    const group = r.cut ? [r] : rests.filter((o) => !o.cut && o.g.id === r.g.id && o.dir === r.dir && Math.abs(o.y - r.y) <= 8);
    const added = [];
    for (let k = pieces.length - 1; k >= 0; k--) {
      const q = pieces[k];
      if (q.id !== r.g.id || q.frameRest || q.bleed || q.area < minPanelPx) continue;
      let ry = r.y, reach = 8;
      if (r.cut) {
        // the piece beside it, the picture (not a gutter) running on across the border between
        // them beyond the line
        if (q === r.g) continue;
        const bx = q.minX > r.g.maxX ? q.minX : q.maxX < r.g.minX ? q.maxX : -1;
        if (bx < 0 || Math.min(Math.abs(q.minX - r.g.maxX), Math.abs(r.g.minX - q.maxX)) > 6) continue;
        ry = Math.round(r.at(bx)); reach = 20;
        const y0 = r.dir > 0 ? ry + 12 : Math.max(q.minY, r.g.minY), y1 = r.dir > 0 ? Math.min(q.maxY, r.g.maxY) : ry - 12;
        let art = 0, n = 0;
        for (let y = y0; y <= y1; y += 2) {
          n++;
          let open = false;
          for (let x = Math.max(0, bx - 8); x <= Math.min(W - 1, bx + 8) && !open; x++) open = !geo.label[y * W + x];
          if (!open) art++;
        }
        if (trace) console.log(`  rest line (cut) y≈${ry} beside piece ${q.minX},${q.minY}-${q.maxX},${q.maxY}: picture across the border ${(art / Math.max(1, n)).toFixed(2)} over ${n * 2}px`);
        if (n * 2 < 40 || art < 0.6 * n) continue;
      }
      if (q.minY > ry - 20 || q.maxY < ry + 20) continue;
      // the line across the piece: the best row near it
      let best = 0, bestY = -1;
      for (let y = ry - reach; y <= ry + reach; y++) {
        let lo = -1, hi = -1, hit = 0;
        for (let x = q.minX; x <= q.maxX; x++) if (inside(geo, q, x, y)) { if (lo < 0) lo = x; hi = x; }
        if (lo < 0 || hi - lo < 30) continue;
        for (let x = lo; x <= hi; x++) if (lineAt(x, y)) hit++;
        const c = hit / (hi - lo + 1);
        if (c > best) { best = c; bestY = y; }
      }
      if (trace && geo.opts.traceRows) for (let y = ry - reach; y <= ry + reach; y++) { let lo = -1, hi = -1, hit = 0; for (let x = q.minX; x <= q.maxX; x++) if (inside(geo, q, x, y)) { if (lo < 0) lo = x; hi = x; } for (let x = lo; x <= hi; x++) if (lineAt(x, y)) hit++; console.log(`    row ${y}: ${lo}–${hi} line ${hit}`); }
      if (trace) console.log(`  rest line y≈${ry} into piece ${q.minX},${q.minY}-${q.maxX},${q.maxY}: drawn ${best.toFixed(2)}`);
      // the line hidden in this column (the borderless panel's own art over it — the king's
      // hair over the foot of the column above) but going on beyond it at the same height:
      // the border of the panel on the column's far side
      if (best < REST_LINE_COVER && r.cut) {
        const far = q.minX > r.g.maxX ? 1 : -1;
        for (let y = ry - reach; y <= ry + reach; y++) {
          let lo = -1, hi = -1;
          for (let x = q.minX; x <= q.maxX; x++) if (inside(geo, q, x, y)) { if (lo < 0) lo = x; hi = x; }
          if (lo < 0 || hi - lo < 30) continue;
          const from = far > 0 ? hi + 4 : lo - 4, len = Math.max(60, hi - lo);
          let hit = 0, n = 0;
          for (let k = 0; k < len; k++) { const x = from + far * k; if (x < 0 || x >= W) break; n++; if (lineAt(x, y)) hit++; }
          const c = n >= 40 ? hit / n : 0;
          if (c > best) { best = c; bestY = y; }
        }
        if (trace) console.log(`  rest line y≈${ry}: beyond the column, drawn ${best.toFixed(2)} at y ${bestY}`);
      }
      if (best < REST_LINE_COVER) continue;
      const rect = r.dir > 0 ? { l: q.minX - 9, r: q.maxX + 9, t: q.minY - 9, b: bestY + pad } : { l: q.minX - 9, r: q.maxX + 9, t: bestY - pad, b: q.maxY + 9 };
      const base = { id: q.id, cuts: q.cuts, quads: q.quads };
      const inner = measure(geo, { ...base, escapes: q.escapes, rects: [...(q.rects || []), { ...rect, keep: true }] }, q);
      const outer = measure(geo, { ...base, rects: [...(q.rects || []), { ...rect, keep: false }] }, q);
      if (inner.area < minPanelPx || outer.area < 0.25 * minPanelPx) continue;
      outer.frameRest = true; outer.restWhole = true;
      pieces.splice(k, 1, inner, outer);
      added.push(outer);
    }
    // slices beyond one line, from two columns or more, are one panel's art
    if (group.length + added.length >= 2) {
      // what a framed column was thought to push out past its line is the borderless panel
      const slices = [...group.map((o) => o.g), ...added];
      for (const q of pieces) {
        if (q.id !== r.g.id || slices.includes(q) || !q.escapes || !q.escapes.length) continue;
        q.escapes = q.escapes.filter((e) => !slices.some((sl) => inside(geo, sl, e.seedX, e.seedY)));
      }
      for (const sl of slices) { sl.restLine = true; if (!sl.frameRest && !sl.bleed) sl.restWhole = true; sl.frameRest = true; }
      for (const o of group) { done.add(o.g); if (o.g.bleed) { o.g.bleed = false; o.g.frameRest = true; if (trace) console.log(`  rest line y≈${r.y}: the bleed beyond it is a borderless panel's slice`); } }
    }
  }
}

// ── Ruled rectangles ───────────────────────────────────────────────────
//
// Borderless art (open backgrounds, bubbles, a building drawn straight
// on the page) can fuse with a neighbouring ruled panel through speed
// lines or overlapping shapes, leaving no gutter line to cut along. A
// ruled panel still announces itself: four straight ink edges. Find the
// largest rectangle inside the piece whose sides are ≥ RULE_COVER ink,
// and peel it off when the rest is a panel-sized area of its own.

const RULE_MIN_RUN = 0.3;   // border candidates: ink run ≥ this share of the span
const RULE_COVER = 0.85;    // each rectangle side must be this much ink
const RULE_CANDS = 8;
const RULE_OUTSIDE = 0.6;   // ≥ 3 sides need paper just outside on this much of their length
const RECT_FILL = 0.85;     // pieces filling ≥ this much of their box are panels already

function peelRuledRect(geo, g) {
  const { W, H, inkRaw } = geo;
  const bw = g.maxX - g.minX + 1, bh = g.maxY - g.minY + 1;
  if (bw < 40 || bh < 40) return null;
  // a single ruled panel already fills its box — nothing to peel
  if (g.area >= RECT_FILL * bw * bh) return null;
  const { paper } = geo;
  const ink = (x, y) => x >= 0 && y >= 0 && x < W && y < H && inkRaw[y * W + x] === 1;
  const inkNear = (x, y, vertical) =>
    vertical ? ink(x - 1, y) || ink(x, y) || ink(x + 1, y) : ink(x, y - 1) || ink(x, y) || ink(x, y + 1);

  // candidate border lines: longest ink run (gaps ≤ 2px), one per cluster
  const candidates = (count, span, runAt) => {
    const runs = [];
    for (let i = 0; i < count; i++) {
      let best = 0, cur = 0, gap = 0;
      for (let j = 0; j < span; j++) {
        if (runAt(i, j)) { cur += gap + 1; gap = 0; if (cur > best) best = cur; }
        else if (++gap > 2) { cur = 0; gap = 0; }
      }
      runs.push(best);
    }
    const picks = [];
    const order = runs.map((v, i) => [v, i]).filter(([v]) => v >= RULE_MIN_RUN * span).sort((a, b) => b[0] - a[0]);
    for (const [, i] of order) {
      if (picks.every((p) => Math.abs(p - i) > 4)) picks.push(i);
      if (picks.length >= RULE_CANDS) break;
    }
    return picks.sort((a, b) => a - b);
  };
  const xs = candidates(bw, bh, (i, j) => ink(g.minX + i, g.minY + j)).map((i) => g.minX + i);
  const ys = candidates(bh, bw, (i, j) => ink(g.minX + j, g.minY + i)).map((i) => g.minY + i);
  if (xs.length < 2 || ys.length < 2) return null;

  const cover = (fixed, a, b, vertical) => {
    let hit = 0;
    for (let k = a; k <= b; k++) if (vertical ? inkNear(fixed, k, true) : inkNear(k, fixed, false)) hit++;
    return hit / (b - a + 1);
  };
  // Share of a side with paper just beyond it. The candidate column /
  // row can sit on either edge of a thick border line, so first step
  // outward past the border's own ink (≤ 5px), then require 2–4px of
  // paper beyond that.
  const isPaper = (x, y) => x < 0 || y < 0 || x >= W || y >= H || paper[y * W + x] === 1;
  const outside = (fixed, a, b, vertical, dir) => {
    let ok = 0;
    for (let k = a; k <= b; k++) {
      const at = (d) => (vertical ? [fixed + dir * d, k] : [k, fixed + dir * d]);
      let d = 1;
      while (d <= 5 && ink(...at(d))) d++;
      let all = true;
      for (let e = d + 1; e <= d + 3 && all; e++) all = isPaper(...at(e));
      if (all) ok++;
    }
    return ok / (b - a + 1);
  };
  let best = null;
  for (let li = 0; li < xs.length; li++) for (let ri = li + 1; ri < xs.length; ri++) {
    const l = xs[li], r = xs[ri];
    if (r - l < 0.15 * bw) continue;
    for (let ti = 0; ti < ys.length; ti++) for (let bi = ti + 1; bi < ys.length; bi++) {
      const t = ys[ti], b = ys[bi];
      if (b - t < 0.15 * bh) continue;
      const area = (r - l) * (b - t);
      if (best && area <= best.area) continue;
      if (cover(l, t, b, true) < RULE_COVER || cover(r, t, b, true) < RULE_COVER) continue;
      if (cover(t, l, r, false) < RULE_COVER || cover(b, l, r, false) < RULE_COVER) continue;
      // the side the extra art is fused onto won't face paper; the
      // other three must (a rectangle drawn inside art has none)
      const open = [outside(l, t, b, true, -1), outside(r, t, b, true, 1),
                    outside(t, l, r, false, -1), outside(b, l, r, false, 1)];
      if (open.filter((v) => v >= RULE_OUTSIDE).length < 3) continue;
      best = { l, r, t, b, area };
    }
  }
  if (!best) return null;

  // Grow each side outward across the full thickness of its border line
  // (and the dilation halo every region carries) so no border pixels are
  // left on the remainder — they'd stretch its box across the panel.
  const rect = { l: best.l, r: best.r, t: best.t, b: best.b };
  for (let k = 0; k < 6 && cover(rect.l - 1, rect.t, rect.b, true) >= RULE_COVER; k++) rect.l--;
  for (let k = 0; k < 6 && cover(rect.r + 1, rect.t, rect.b, true) >= RULE_COVER; k++) rect.r++;
  for (let k = 0; k < 6 && cover(rect.t - 1, rect.l, rect.r, false) >= RULE_COVER; k++) rect.t--;
  for (let k = 0; k < 6 && cover(rect.b + 1, rect.l, rect.r, false) >= RULE_COVER; k++) rect.b++;
  // + the antialiased edge and the region's dilation halo
  const pad = 1 + geo.halo;
  rect.l -= pad; rect.r += pad; rect.t -= pad; rect.b += pad;
  const inner = measure(geo, { id: g.id, cuts: g.cuts, rects: [...(g.rects || []), { ...rect, keep: true }] }, g);
  const outer = measure(geo, { id: g.id, cuts: g.cuts, rects: [...(g.rects || []), { ...rect, keep: false }] }, g);
  const minRest = Math.max(SPLIT_MIN_AREA * W * H, 0.12 * g.area);
  if (inner.area < SPLIT_MIN_AREA * W * H || outer.area < minRest) return null;
  // the art left beside a ruled box is like art beside a frame
  outer.frameRest = true;
  return [inner, outer];
}

// ── Bleed trim ─────────────────────────────────────────────────────────
//
// A panel whose border is drawn complete on all four sides can still
// flood together with a neighbour's tone or gradient that bleeds right
// up to its line (a scene fading from the black page to white beside a
// boxed panel). Nothing crosses a complete border, so whatever lies
// outside it only touches it: trim the panel to the box and mark the
// rest as bleed (background, not a panel).
//
// "Ink" can't find the border here — on black-gutter pages anything not
// black is ink, so a gray gradient looks fully inked. A border is a
// THIN dark line with light art right beside it; a gradient or a dense
// dark area has no light within a few px, and screentone dots break up
// any long run.

const LINE_DARK = 110;      // a border pixel is darker than this...
const LINE_LIGHT = 150;     // ...with a pixel lighter than this close by
const LINE_NEAR = 8;        // px either side to look for that light
const TRIM_COVER = 0.95;    // all four sides this complete = nothing crosses
const TRIM_KEEP = 0.6;      // the box must hold this much of the piece
const TRIM_MIN = 0.005;     // ...and the bleed outside it ≥ this much of the page
const TRIM_MAX_REST = 0.35; // ...but at most this much of the box (else it's art)

function trimToRuledBox(geo, g) {
  const { W, H, lum } = geo;
  const bw = g.maxX - g.minX + 1, bh = g.maxY - g.minY + 1;
  if (bw < 40 || bh < 40) return null;
  const L = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? 255 : lum[y * W + x]);
  // a thin dark line through (x, y), running vertically or horizontally
  const line = (x, y, vertical) => {
    if (L(x, y) >= LINE_DARK) return false;
    for (let d = 2; d <= LINE_NEAR; d++) {
      if (vertical ? L(x - d, y) > LINE_LIGHT || L(x + d, y) > LINE_LIGHT
                   : L(x, y - d) > LINE_LIGHT || L(x, y + d) > LINE_LIGHT) return true;
    }
    return false;
  };
  const near = (x, y, vertical) =>
    vertical ? line(x - 1, y, true) || line(x, y, true) || line(x + 1, y, true)
             : line(x, y - 1, false) || line(x, y, false) || line(x, y + 1, false);
  const cover = (fixed, a, b, vertical) => {
    let hit = 0;
    for (let k = a; k <= b; k++) if (vertical ? near(fixed, k, true) : near(k, fixed, false)) hit++;
    return hit / (b - a + 1);
  };
  const candidates = (count, span, at) => {
    const runs = [];
    for (let i = 0; i < count; i++) {
      let best = 0, cur = 0, gap = 0;
      for (let j = 0; j < span; j++) {
        if (at(i, j)) { cur += gap + 1; gap = 0; if (cur > best) best = cur; }
        else if (++gap > 2) { cur = 0; gap = 0; }
      }
      runs.push(best);
    }
    const picks = [];
    for (const [, i] of runs.map((v, i) => [v, i]).filter(([v]) => v >= 0.5 * span).sort((p, q) => q[0] - p[0])) {
      if (picks.every((p) => Math.abs(p - i) > 4)) picks.push(i);
      if (picks.length >= RULE_CANDS) break;
    }
    return picks.sort((p, q) => p - q);
  };
  // the piece's own edges are candidates too: a side facing the gutter
  // needs no drawn line (see `closed`)
  const withEdges = (list, lo, hi) =>
    [lo, ...list.filter((v) => v - lo > 4 && hi - v > 4), hi];
  const xs = withEdges(candidates(bw, bh, (i, j) => line(g.minX + i, g.minY + j, true)).map((i) => g.minX + i), g.minX, g.maxX);
  const ys = withEdges(candidates(bh, bw, (i, j) => line(g.minX + j, g.minY + i, false)).map((i) => g.minY + i), g.minY, g.maxY);

  // A side is closed when nothing of the piece lies just beyond it (it
  // faces the gutter), or when it's a complete thin line.
  const beyond = (fixed, a, b, vertical, dir) => {
    let out = 0;
    for (let k = a; k <= b; k++) {
      const x = vertical ? fixed + dir * 3 : k, y = vertical ? k : fixed + dir * 3;
      if (x < 0 || y < 0 || x >= W || y >= H || !inside(geo, g, x, y)) out++;
    }
    return out / (b - a + 1);
  };
  const closed = (fixed, a, b, vertical, dir) =>
    beyond(fixed, a, b, vertical, dir) >= TRIM_COVER || cover(fixed, a, b, vertical) >= TRIM_COVER;

  let box = null;
  for (let li = 0; li < xs.length; li++) for (let ri = li + 1; ri < xs.length; ri++) {
    const l = xs[li], r = xs[ri];
    if (r - l < 0.3 * bw) continue;
    for (let ti = 0; ti < ys.length; ti++) for (let bi = ti + 1; bi < ys.length; bi++) {
      const t = ys[ti], b = ys[bi];
      if (b - t < 0.3 * bh) continue;
      const area = (r - l) * (b - t);
      if (!closed(l, t, b, true, -1) || !closed(r, t, b, true, 1)) continue;
      if (!closed(t, l, r, false, -1) || !closed(b, l, r, false, 1)) continue;
      // at least one side must be a drawn line inside the piece — the line
      // the bleed stops at (the piece's own box passes trivially otherwise)
      // prefer the box with the most such lines (each one bleed stops
      // at), then the bigger box
      const drawn = [[l, t, b, true, g.minX], [r, t, b, true, g.maxX], [t, l, r, false, g.minY], [b, l, r, false, g.maxY]]
        .filter(([f, a, bb, v, edge]) => Math.abs(f - edge) > 4 && cover(f, a, bb, v) >= TRIM_COVER).length;
      if (!drawn) continue;
      if (box && (drawn < box.drawn || (drawn === box.drawn && area <= box.area))) continue;
      box = { l, r, t, b, area, drawn };
    }
  }
  if (!box) return null;

  const pad = 2 + geo.halo; // border thickness + dilation halo
  const rect = { l: box.l - pad, r: box.r + pad, t: box.t - pad, b: box.b + pad };
  const inner = measure(geo, { id: g.id, cuts: g.cuts, escapes: g.escapes, rects: [...(g.rects || []), { ...rect, keep: true }] }, g);
  const outer = measure(geo, { id: g.id, cuts: g.cuts, rects: [...(g.rects || []), { ...rect, keep: false }] }, g);
  if (inner.area < TRIM_KEEP * g.area || outer.area < Math.max(TRIM_MIN * W * H, 0.05 * g.area)) return null;
  // bleed is a sliver of tone at the panel's edge; a leftover this big
  // is art (a strip of sea under a sky, the rest of a room past a door
  // frame) that a straight line in the drawing only looked like a border
  if (outer.area > TRIM_MAX_REST * inner.area) return null;
  return [inner, { ...outer, bleed: true }];
}

// ── Sliver merge ───────────────────────────────────────────────────────
//
// A small piece that touches or overlaps a bigger panel along most of
// its width (or height) is that panel's art cut off — dark hair leaking
// the gutter flood on black-gutter pages, a hat poking over a border —
// so fold it back in rather than calling it a panel.

const SLIVER_MAX = 0.015;  // pieces under this share of the page
const SLIVER_TOUCH = 4;    // px (natural) gap still counted as touching

const NESTED = 0.9;  // share of the smaller shape inside the bigger one
const NEST_GRID = 12;

function insideHull(hull, x, y) {
  let sign = 0;
  for (let i = 0; i < hull.length; i++) {
    const [ax, ay] = hull[i], [bx, by] = hull[(i + 1) % hull.length];
    const c = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (c === 0) continue;
    if (sign === 0) sign = Math.sign(c);
    else if (Math.sign(c) !== sign) return false;
  }
  return true;
}

// Sampled share of p's shape inside q's row extents, or inside q's
// bounding box spanned row-wise (for a joined shape whose rows span both
// parts plus the gap between them).
function coveredShare(p, q, scale) {
  let total = 0, hit = 0;
  for (let i = 0; i < NEST_GRID; i++) {
    for (let j = 0; j < NEST_GRID; j++) {
      const x = p.x + ((i + 0.5) / NEST_GRID) * p.w, y = p.y + ((j + 0.5) / NEST_GRID) * p.h;
      if (!insideHull(p.hull, x, y)) continue;
      total++;
      if (insideHull(q.hull, x, y)) hit++;
    }
  }
  return total ? hit / total : 0;
}

// Sampled share of p's shape lying inside q's real shape (its row
// extents — not q's convex hull, which for an L-shaped panel covers the
// panels in its crook).
function within(p, q, scale) { return withinShare(p, q, scale) >= NESTED; }

function withinShare(p, q, scale) {
  if (!q.rows) return 0;
  let total = 0, hit = 0;
  for (let i = 0; i < NEST_GRID; i++) {
    for (let j = 0; j < NEST_GRID; j++) {
      const x = p.x + ((i + 0.5) / NEST_GRID) * p.w, y = p.y + ((j + 0.5) / NEST_GRID) * p.h;
      if (!insideHull(p.hull, x, y)) continue;
      total++;
      const r = q.rows.get(Math.floor(y * scale));
      if (r && x * scale >= r[0] && x * scale <= r[1]) hit++;
    }
  }
  return total > 0 ? hit / total : 0;
}

// A speech balloon floating on open page (a borderless panel's dialogue
// drifting off the art) floods as a region of its own: it's mostly one
// blank blob, not box-shaped. It reads with the nearest panel — joined
// to it as a balloon escape, so that panel's view takes it in.
const FLOAT_GAP = 0.06; // of the page's long side

function attachFloating(panels, span) {
  const hosts = panels.filter((p) => !p.floating);
  const out = [];
  for (const p of panels) {
    if (!p.floating) { out.push(p); continue; }
    let host = null, best = FLOAT_GAP * span;
    for (const q of hosts) {
      const d = hullGap(p.hull, q.hull);
      if (d <= best) { best = d; host = q; }
    }
    if (!host) { out.push(p); continue; }
    host.escapes.push({ sure: true, balloon: true, hull: p.hull });
    const v = host.view, x0 = Math.min(v.x, p.x), y0 = Math.min(v.y, p.y);
    host.view = { x: x0, y: y0, w: Math.max(v.x + v.w, p.x + p.w) - x0, h: Math.max(v.y + v.h, p.y + p.h) - y0 };
  }
  return out;
}

// Gap between two convex hulls (0 when they overlap).
function hullGap(a, b) {
  if (a.some(([x, y]) => insideHull(b, x, y)) || b.some(([x, y]) => insideHull(a, x, y))) return 0;
  const seg = ([px, py], [ax, ay], [bx, by]) => {
    const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
  };
  let d = Infinity;
  for (const [p, q] of [[a, b], [b, a]]) {
    for (const pt of p) for (let i = 0; i < q.length; i++) d = Math.min(d, seg(pt, q[i], q[(i + 1) % q.length]));
  }
  return d;
}

function mergeSlivers(panels) {
  const list = [...panels];
  for (let changed = true; changed; ) {
    changed = false;
    for (const s of [...list].sort((a, b) => a.area - b.area)) {
      if (s.area >= SLIVER_MAX) break;
      const host = list.find((p) => p !== s && p.area > s.area * 2 && touches(s, p));
      if (!host) continue;
      const pts = [...host.hull, ...s.hull].flatMap(([x, y]) => [x, y]);
      const x = Math.min(host.x, s.x), y = Math.min(host.y, s.y);
      Object.assign(host, {
        x, y,
        w: Math.max(host.x + host.w, s.x + s.w) - x,
        h: Math.max(host.y + host.h, s.y + s.h) - y,
        area: host.area + s.area,
        hull: convexHull(pts)
      });
      for (const [ry, [lo, hi]] of s.rows || []) {
        const r = host.rows?.get(ry);
        if (r) { r[0] = Math.min(r[0], lo); r[1] = Math.max(r[1], hi); } else host.rows?.set(ry, [lo, hi]);
      }
      list.splice(list.indexOf(s), 1);
      changed = true;
      break;
    }
  }
  return list;
}

function touches(s, p) {
  const xOver = Math.min(s.x + s.w, p.x + p.w) - Math.max(s.x, p.x);
  const yOver = Math.min(s.y + s.h, p.y + p.h) - Math.max(s.y, p.y);
  return (xOver >= 0.7 * s.w && yOver >= -SLIVER_TOUCH) || (yOver >= 0.7 * s.h && xOver >= -SLIVER_TOUCH);
}

function dilate(src, W, H, r) {
  const tmp = new Uint8Array(src.length);
  const out = new Uint8Array(src.length);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      let v = 0;
      for (let k = Math.max(0, x - r), e = Math.min(W - 1, x + r); k <= e && !v; k++) v = src[row + k];
      tmp[row + x] = v;
    }
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      let v = 0;
      for (let k = Math.max(0, y - r), e = Math.min(H - 1, y + r); k <= e && !v; k++) v = tmp[k * W + x];
      out[y * W + x] = v;
    }
  }
  return out;
}

// Monotone-chain convex hull over a flat [x0, y0, x1, y1, ...] list.
function convexHull(flat) {
  const pts = [];
  for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
  if (pts.length < 3) return pts;
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

// Reading order: recursive XY grouping. Split the panels into rows
// (merged vertical extents); several rows → read them top → bottom.
// One row → split it into columns (merged horizontal extents) and read
// those right → left for RTL manga (left → right otherwise), recursing
// into each — so two panels stacked in a column read top before bottom
// even when a tall neighbour spans both. Extents only merge on a real
// overlap (≥ GROUP_OVERLAP of the smaller), so slanted gutters whose
// boxes graze each other still separate.
const GROUP_OVERLAP = 0.35;

export function orderPanels(panels, direction) {
  if (panels.length <= 1) return panels;
  const rows = group(panels, (p) => [p.y, p.y + p.h]);
  if (rows.length > 1) return rows.flatMap((r) => orderPanels(r, direction));
  const cols = group(panels, (p) => [p.x, p.x + p.w]);
  if (cols.length > 1) {
    if (direction !== "ltr") cols.reverse();
    return cols.flatMap((c) => orderPanels(c, direction));
  }
  // overlapping both ways — fall back to top-down, then reading side
  const rtl = direction !== "ltr";
  return [...panels].sort((a, b) => a.y - b.y || (rtl ? b.x - a.x : a.x - b.x));
}

// Group by interval overlap along one axis; groups come back in
// ascending order of that axis.
function group(panels, span) {
  const sorted = [...panels].sort((a, b) => span(a)[0] - span(b)[0]);
  const groups = [];
  for (const p of sorted) {
    const [a, b] = span(p);
    const g = groups[groups.length - 1];
    if (g && Math.min(g.end, b) - Math.max(g.start, a) >= GROUP_OVERLAP * Math.min(b - a, g.minLen)) {
      g.items.push(p); g.end = Math.max(g.end, b); g.minLen = Math.min(g.minLen, b - a);
    } else {
      groups.push({ start: a, end: b, minLen: b - a, items: [p] });
    }
  }
  return groups.map((g) => g.items);
}


// The gutter flood from the page border (4-connected, through non-ink), and the connected
// non-gutter regions it leaves (bbox + area).
function flood(ink, W, H, N) {
  const gutter = new Uint8Array(N);
  const stack = new Int32Array(N);
  let sp = 0;
  const seed = (i) => { if (!ink[i] && !gutter[i]) { gutter[i] = 1; stack[sp++] = i; } };
  for (let x = 0; x < W; x++) { seed(x); seed((H - 1) * W + x); }
  for (let y = 0; y < H; y++) { seed(y * W); seed(y * W + W - 1); }
  while (sp > 0) {
    const i = stack[--sp];
    const x = i % W;
    if (x > 0) seed(i - 1);
    if (x < W - 1) seed(i + 1);
    if (i >= W) seed(i - W);
    if (i < N - W) seed(i + W);
  }
  return gutter;
}

function labelRegions(gutter, W, H, N) {
  const stack = new Int32Array(N);
  let sp = 0;
  const label = new Int32Array(N);
  const regions = [];
  for (let start = 0; start < N; start++) {
    if (gutter[start] || label[start]) continue;
    const id = regions.length + 1;
    let minX = W, minY = H, maxX = 0, maxY = 0, area = 0;
    label[start] = id; stack[0] = start; sp = 1;
    while (sp > 0) {
      const i = stack[--sp];
      const x = i % W, y = (i / W) | 0;
      area++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0 && !gutter[i - 1] && !label[i - 1]) { label[i - 1] = id; stack[sp++] = i - 1; }
      if (x < W - 1 && !gutter[i + 1] && !label[i + 1]) { label[i + 1] = id; stack[sp++] = i + 1; }
      if (y > 0 && !gutter[i - W] && !label[i - W]) { label[i - W] = id; stack[sp++] = i - W; }
      if (y < H - 1 && !gutter[i + W] && !label[i + W]) { label[i + W] = id; stack[sp++] = i + W; }
    }
    regions.push({ id, cuts: [], minX, minY, maxX, maxY, area });
  }
  return { label, regions };
}

// Along every row and every column, a gap of up to `gap` px between two dark runs each at
// least `len` px long and no thicker than `thick` across is filled: a break in a ruled line.
function closeLineGaps(ink, W, H, gap, len, thick) {
  const filled = new Uint8Array(ink);
  const thin = (i, across) => {
    let t = 1;
    for (let d = 1; d <= thick && i - d * across >= 0 && ink[i - d * across]; d++) t++;
    for (let d = 1; d <= thick && i + d * across < ink.length && ink[i + d * across]; d++) t++;
    return t <= thick;
  };
  const closeLine = (start, step, across, count) => {
    let runStart = -1, runLen = 0, lastRunEnd = -1, lastRunLen = 0;
    for (let k = 0; k <= count; k++) {
      const on = k < count && ink[start + k * step] === 1;
      if (on) { if (runStart < 0) runStart = k; runLen = k - runStart + 1; }
      else if (runStart >= 0) {
        if (runLen >= len && lastRunLen >= len && runStart - lastRunEnd - 1 <= gap &&
            thin(start + lastRunEnd * step, across) && thin(start + runStart * step, across) &&
            thin(start + Math.round((lastRunEnd + runStart) / 2 - gap) * step, across)) {
          for (let j = lastRunEnd + 1; j < runStart; j++) filled[start + j * step] = 1;
        }
        lastRunEnd = runStart + runLen - 1; lastRunLen = runLen; runStart = -1; runLen = 0;
      }
    }
  };
  for (let y = 0; y < H; y++) closeLine(y * W, 1, W, W);
  for (let x = 0; x < W; x++) closeLine(x, W, 1, H);
  return filled;
}
