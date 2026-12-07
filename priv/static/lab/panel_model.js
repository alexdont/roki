// Panels by a learned model, in the browser (dev_docs/panel-detection-plan.md, phase 3): a
// YOLO11 instance-segmentation network (chiqui7/yolo11-manga-seg, 8-bit) run by onnxruntime-web's
// WebAssembly build. Same answer shape as panel_detect.js's detectFromImage, so the lab can use
// either: {panels: [{hull, x, y, w, h, area, escapes, view, score}], bits: []}.
//
// Steps: the page is scaled so its long side is SIZE and padded (grey 114, centred) to a multiple
// of 32; the network gives per anchor a box, four class scores and 32 mask coefficients, plus 32
// prototype masks at a quarter of the input. Panel anchors above CONF are kept, overlapping boxes
// suppressed (IoU NMS_IOU); each panel's mask (coefficients · prototypes, inside its box) becomes
// its outline — the convex hull of its largest connected piece, in the page's own pixels. A
// panel lying mostly (NEST) inside a bigger one is dropped (a balloon or an inset read as a
// panel: 27 → 30 of 40 bench pages). Order: panel_detect.js's reading order. No panel found:
// the whole page is one (a splash).
import {orderPanels} from "./panel_detect.js"

const MODEL = "/lab/panels/model/chiqui7-int8.onnx"
const PANEL_CLASS = 1, NC = 4, NM = 32
const DEFAULTS = {size: 1024, conf: 0.25, nmsIou: 0.7, nest: 0.6, direction: "rtl"}

let ort = null, session = null, loading = null
export async function loadModel(url = MODEL) {
  if (session) return session
  if (!loading) loading = (async () => {
    ort = await import("/vendor/ort/ort.wasm.min.mjs")
    ort.env.wasm.wasmPaths = "/vendor/ort/"
    // threads need a cross-origin-isolated page; elsewhere one
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1
    session = await ort.InferenceSession.create(url, {executionProviders: ["wasm"], graphOptimizationLevel: "all"})
    return session
  })()
  return loading
}

// the page, letterboxed into a CHW float tensor
function letterbox(px, nw, nh, size) {
  const s = size / Math.max(nw, nh)
  const rw = Math.round(nw * s), rh = Math.round(nh * s)
  const W = Math.ceil(rw / 32) * 32, H = Math.ceil(rh / 32) * 32
  const dx = Math.floor((W - rw) / 2), dy = Math.floor((H - rh) / 2)
  const src = new OffscreenCanvas(nw, nh)
  src.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(px), nw, nh), 0, 0)
  const dst = new OffscreenCanvas(W, H), g = dst.getContext("2d", {willReadFrequently: true})
  g.fillStyle = "rgb(114,114,114)"; g.fillRect(0, 0, W, H)
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "medium"
  g.drawImage(src, 0, 0, nw, nh, dx, dy, rw, rh)
  const d = g.getImageData(0, 0, W, H).data, n = W * H
  const t = new Float32Array(3 * n)
  for (let i = 0, j = 0; i < n; i++, j += 4) { t[i] = d[j] / 255; t[n + i] = d[j + 1] / 255; t[2 * n + i] = d[j + 2] / 255 }
  return {t, W, H, s, dx, dy}
}

const iouBox = (a, b) => {
  const w = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), h = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
  const i = w * h; return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i || 1)
}

function hullOf(points) {
  const p = points.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  if (p.length < 3) return p
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lo = [], up = []
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q) }
  for (let k = p.length - 1; k >= 0; k--) { const q = p[k]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q) }
  return lo.slice(0, -1).concat(up.slice(0, -1))
}

// share of polygon a's area inside polygon b, on a coarse grid
function insideShare(a, b, nw, nh) {
  const box = (p) => [Math.min(...p.map((q) => q[0])), Math.min(...p.map((q) => q[1])), Math.max(...p.map((q) => q[0])), Math.max(...p.map((q) => q[1]))]
  const inP = (p, x, y) => { let c = false; for (let i = 0, j = p.length - 1; i < p.length; j = i++) { const [xi, yi] = p[i], [xj, yj] = p[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c } return c }
  const [x0, y0, x1, y1] = box(a), step = Math.max(4, Math.round(Math.max(nw, nh) / 200))
  let n = 0, hit = 0
  for (let y = y0 + step / 2; y < y1; y += step) for (let x = x0 + step / 2; x < x1; x += step) if (inP(a, x, y)) { n++; if (inP(b, x, y)) hit++ }
  return n ? hit / n : 0
}

export async function detectWithModel(px, nw, nh, opts = {}) {
  const o = {...DEFAULTS, ...opts}
  const t0 = performance.now()
  const sess = await loadModel(o.model)
  const tLoad = performance.now()
  const {t, W, H, s, dx, dy} = letterbox(px, nw, nh, o.size)
  const out = await sess.run({[sess.inputNames[0]]: new ort.Tensor("float32", t, [1, 3, H, W])})
  const tRun = performance.now()
  // which output is which: the detections are [1, 4 + NC + NM, A], the prototypes [1, NM, H/4, W/4]
  const outs = sess.outputNames.map((k) => out[k])
  const det = outs.find((v) => v.dims.length === 3), proto = outs.find((v) => v.dims.length === 4)
  const A = det.dims[2], D = det.data, mh = proto.dims[2], mw = proto.dims[3], P = proto.data
  // panel anchors
  let cand = []
  for (let a = 0; a < A; a++) {
    const score = D[(4 + PANEL_CLASS) * A + a]
    if (score < o.conf) continue
    // (an anchor whose best class is not "panel" is a balloon or text box)
    let best = PANEL_CLASS
    for (let c = 0; c < NC; c++) if (D[(4 + c) * A + a] > D[(4 + best) * A + a]) best = c
    if (best !== PANEL_CLASS) continue
    const cx = D[a], cy = D[A + a], w = D[2 * A + a], h = D[3 * A + a]
    cand.push({a, score, box: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2]})
  }
  cand.sort((p, q) => q.score - p.score)
  const kept = []
  for (const c of cand) if (!kept.some((k) => iouBox(k.box, c.box) > o.nmsIou)) kept.push(c)
  // masks → outlines
  const sx = mw / W, sy = mh / H
  let panels = []
  for (const k of kept) {
    const coef = new Float32Array(NM)
    for (let m = 0; m < NM; m++) coef[m] = D[(4 + NC + m) * A + k.a]
    const bx0 = Math.max(0, Math.floor(k.box[0] * sx)), by0 = Math.max(0, Math.floor(k.box[1] * sy))
    const bx1 = Math.min(mw - 1, Math.ceil(k.box[2] * sx)), by1 = Math.min(mh - 1, Math.ceil(k.box[3] * sy))
    const bw = bx1 - bx0 + 1, bh = by1 - by0 + 1
    if (bw < 2 || bh < 2) continue
    const on = new Uint8Array(bw * bh)
    for (let y = by0; y <= by1; y++) for (let x = bx0; x <= bx1; x++) {
      let v = 0
      for (let m = 0; m < NM; m++) v += coef[m] * P[(m * mh + y) * mw + x]
      if (v > 0) on[(y - by0) * bw + (x - bx0)] = 1 // sigmoid(v) > 0.5
    }
    // its largest connected piece
    const lab = new Int32Array(bw * bh), stack = []
    let bestId = 0, bestN = 0, id = 0
    for (let i = 0; i < on.length; i++) {
      if (!on[i] || lab[i]) continue
      id++; let n = 0; stack.push(i); lab[i] = id
      while (stack.length) { const j = stack.pop(); n++; const x = j % bw, y = (j / bw) | 0
        for (const [xx, yy] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) { if (xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue; const q = yy * bw + xx; if (on[q] && !lab[q]) { lab[q] = id; stack.push(q) } } }
      if (n > bestN) { bestN = n; bestId = id }
    }
    if (!bestId) continue
    // the piece's cell corners, back in the page's pixels
    const pts = []
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      if (lab[y * bw + x] !== bestId) continue
      const edge = x === 0 || y === 0 || x === bw - 1 || y === bh - 1 || lab[y * bw + x - 1] !== bestId || lab[y * bw + x + 1] !== bestId || lab[(y - 1) * bw + x] !== bestId || lab[(y + 1) * bw + x] !== bestId
      if (!edge) continue
      for (const [ox, oy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const ix = (bx0 + x + ox) / sx, iy = (by0 + y + oy) / sy
        pts.push([Math.min(nw, Math.max(0, (ix - dx) / s)), Math.min(nh, Math.max(0, (iy - dy) / s))])
      }
    }
    const hull = hullOf(pts).map(([x, y]) => [Math.round(x), Math.round(y)])
    if (hull.length < 3) continue
    const xs = hull.map((q) => q[0]), ys = hull.map((q) => q[1])
    const x = Math.min(...xs), y = Math.min(...ys), w = Math.max(...xs) - x, h = Math.max(...ys) - y
    panels.push({hull, x, y, w, h, area: (bestN / (sx * sy * s * s)) / (nw * nh), score: +k.score.toFixed(3), escapes: [], view: {x, y, w, h}, bleed: false})
  }
  // a panel mostly inside a bigger one is something in it
  panels.sort((p, q) => q.w * q.h - p.w * p.h)
  panels = panels.filter((p, i) => !panels.slice(0, i).some((b) => insideShare(p.hull, b.hull, nw, nh) >= o.nest))
  panels = orderPanels(panels, o.direction)
  // nothing found: a splash — the page is the one panel (as the rules engine does)
  if (!panels.length) panels = [{hull: [[0, 0], [nw, 0], [nw, nh], [0, nh]], x: 0, y: 0, w: nw, h: nh, area: 1, score: 0, escapes: [], view: {x: 0, y: 0, w: nw, h: nh}, bleed: false, whole: true}]
  return {panels, bits: [], engine: "model", ms: {load: Math.round(tLoad - t0), prep_run: Math.round(tRun - tLoad), post: Math.round(performance.now() - tRun)}}
}
