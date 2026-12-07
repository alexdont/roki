// Panels by roki's own model (dev_docs/panel-detection-plan.md, phase 4): a small U-Net
// (MobileNetV3-large encoder, 4.6M parameters; MIT/Apache stack, trained on synthetic pages and
// agreed real ones — test/panels/train/) run by onnxruntime-web's WebAssembly build. It classes
// every pixel of a 352 × 512 grey copy of the page: 0 gutter / page, 1 inside a panel, 2 a panel's
// edge band. Panels are the pieces of class 1, grown back over the band, outlined, simplified.
// The same steps as test/panels/train/train.py (`to_input`, `panels_from`), so the bench score
// carries over (round 2, step 5000: 29/40, F1 0.860). Answer shape as panel_detect.js's.
import {orderPanels} from "./panel_detect.js"

const MODEL = "/lab/panels/model/roki-unet-5000.onnx"
const IN_W = 352, IN_H = 512, BAND = 3

let ort = null, session = null, loading = null
export async function loadModel(url = MODEL) {
  if (session) return session
  if (!loading) loading = (async () => {
    ort = await import("/vendor/ort/ort.wasm.min.mjs")
    ort.env.wasm.wasmPaths = "/vendor/ort/"
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1
    session = await ort.InferenceSession.create(url, {executionProviders: ["wasm"], graphOptimizationLevel: "all"})
    return session
  })()
  return loading
}

// grey (OpenCV's weights), shrunk by averaging every source pixel under each target pixel
// (OpenCV's INTER_AREA), normalised as in training, three equal channels
function toInput(px, nw, nh) {
  const grey = new Float32Array(nw * nh)
  for (let i = 0, j = 0; i < grey.length; i++, j += 4) grey[i] = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]
  const t = new Float32Array(3 * IN_W * IN_H), sx = nw / IN_W, sy = nh / IN_H, n = IN_W * IN_H
  for (let y = 0; y < IN_H; y++) {
    const y0 = y * sy, y1 = (y + 1) * sy
    for (let x = 0; x < IN_W; x++) {
      const x0 = x * sx, x1 = (x + 1) * sx
      let sum = 0, wsum = 0
      for (let yy = Math.floor(y0); yy < Math.min(nh, Math.ceil(y1)); yy++) {
        const wy = Math.min(yy + 1, y1) - Math.max(yy, y0)
        for (let xx = Math.floor(x0); xx < Math.min(nw, Math.ceil(x1)); xx++) {
          const w = wy * (Math.min(xx + 1, x1) - Math.max(xx, x0)); sum += w * grey[yy * nw + xx]; wsum += w
        }
      }
      const v = (sum / wsum / 255 - 0.45) / 0.25, i = y * IN_W + x
      t[i] = v; t[n + i] = v; t[2 * n + i] = v
    }
  }
  return t
}

// the outer boundary of a labelled piece (Moore-neighbour tracing), as pixel centres
function trace(lab, k, start) {
  const W = IN_W, H = IN_H, at = (x, y) => x >= 0 && y >= 0 && x < W && y < H && lab[y * W + x] === k
  const dirs = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]]
  const sx = start % W, sy = (start / W) | 0, out = [[sx, sy]]
  let x = sx, y = sy, d = 7, steps = 0
  do {
    let found = false
    for (let i = 0; i < 8; i++) {
      const nd = (d + 6 + i) % 8, nx = x + dirs[nd][0], ny = y + dirs[nd][1]
      if (at(nx, ny)) { x = nx; y = ny; d = nd; found = true; break }
    }
    if (!found) break
    if (x === sx && y === sy) break
    out.push([x, y])
  } while (++steps < 4 * W * H)
  return out
}
// Ramer–Douglas–Peucker on a closed outline
function simplify(pts, eps) {
  if (pts.length <= 4) return pts
  const rdp = (s) => {
    const a = s[0], b = s[s.length - 1]; let far = 0, at = 0
    for (let i = 1; i < s.length - 1; i++) {
      const [x, y] = s[i], dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1
      const dd = L > 1e-9 ? Math.abs(dy * x - dx * y + b[0] * a[1] - b[1] * a[0]) / L : Math.hypot(x - a[0], y - a[1])
      if (dd > far) { far = dd; at = i }
    }
    return far > eps ? rdp(s.slice(0, at + 1)).slice(0, -1).concat(rdp(s.slice(at))) : [a, b]
  }
  let i1 = 0, best = -1
  for (let i = 1; i < pts.length; i++) { const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]); if (d > best) { best = d; i1 = i } }
  const out = rdp(pts.slice(0, i1 + 1)).slice(0, -1).concat(rdp(pts.slice(i1).concat([pts[0]])).slice(0, -1))
  return out.length >= 3 ? out : pts
}

export async function detectWithUnet(px, nw, nh, opts = {}) {
  const direction = opts.direction || "rtl"
  const t0 = performance.now()
  const sess = await loadModel(opts.model)
  const tLoad = performance.now()
  const out = await sess.run({[sess.inputNames[0]]: new ort.Tensor("float32", toInput(px, nw, nh), [1, 3, IN_H, IN_W])})
  const tRun = performance.now()
  const L = out[sess.outputNames[0]].data, n = IN_W * IN_H
  // classes
  const cls = new Uint8Array(n)
  for (let i = 0; i < n; i++) { const a = L[i], b = L[n + i], c = L[2 * n + i]; cls[i] = b >= a && b >= c ? 1 : c > a ? 2 : 0 }
  // pieces of "inside" (4-connected), the small ones dropped
  const lab = new Int32Array(n), stack = []
  let ids = 0
  const sizes = [0]
  for (let i = 0; i < n; i++) {
    if (cls[i] !== 1 || lab[i]) continue
    const id = ++ids; let cnt = 0; lab[i] = id; stack.push(i)
    while (stack.length) { const j = stack.pop(); cnt++; const x = j % IN_W
      if (x > 0 && cls[j - 1] === 1 && !lab[j - 1]) { lab[j - 1] = id; stack.push(j - 1) }
      if (x < IN_W - 1 && cls[j + 1] === 1 && !lab[j + 1]) { lab[j + 1] = id; stack.push(j + 1) }
      if (j >= IN_W && cls[j - IN_W] === 1 && !lab[j - IN_W]) { lab[j - IN_W] = id; stack.push(j - IN_W) }
      if (j < n - IN_W && cls[j + IN_W] === 1 && !lab[j + IN_W]) { lab[j + IN_W] = id; stack.push(j + IN_W) } }
    sizes.push(cnt)
  }
  const keep = new Int32Array(ids + 1); let k = 0
  for (let id = 1; id <= ids; id++) if (sizes[id] >= 0.004 * n) keep[id] = ++k
  let mark = new Int32Array(n)
  for (let i = 0; i < n; i++) mark[i] = lab[i] ? keep[lab[i]] : 0
  // grown back over the edge band: each round, an empty pixel inside the page's panels takes the
  // largest label among its 3×3 neighbours (OpenCV's dilate of the label image)
  for (let r = 0; r < 2 * BAND + 2; r++) {
    const next = mark.slice()
    for (let y = 0; y < IN_H; y++) for (let x = 0; x < IN_W; x++) {
      const i = y * IN_W + x
      if (mark[i] || !cls[i]) continue
      let m = 0
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy
        if (xx >= 0 && yy >= 0 && xx < IN_W && yy < IN_H && mark[yy * IN_W + xx] > m) m = mark[yy * IN_W + xx]
      }
      next[i] = m
    }
    mark = next
  }
  // outlines, in the page's pixels
  const eps = 0.006 * Math.max(nw, nh), fx = nw / IN_W, fy = nh / IN_H
  let panels = []
  for (let id = 1; id <= k; id++) {
    // its largest 8-connected piece (OpenCV keeps the largest contour), traced from its first pixel
    const seen = new Uint8Array(n)
    let start = -1, cnt = 0
    for (let i = 0; i < n; i++) {
      if (mark[i] !== id || seen[i]) continue
      let c = 0; const q = [i]; seen[i] = 1
      while (q.length) { const j = q.pop(); c++; const x = j % IN_W, y = (j / IN_W) | 0
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= IN_W || yy >= IN_H) continue; const jj = yy * IN_W + xx; if (mark[jj] === id && !seen[jj]) { seen[jj] = 1; q.push(jj) } } }
      if (c > cnt) { cnt = c; start = i }
    }
    if (start < 0) continue
    const outline = trace(mark, id, start).map(([x, y]) => [x * fx, y * fy])
    const hull = simplify(outline, eps).map(([x, y]) => [Math.round(x), Math.round(y)])
    if (hull.length < 3) continue
    const xs = hull.map((q) => q[0]), ys = hull.map((q) => q[1])
    const x = Math.min(...xs), y = Math.min(...ys), w = Math.max(...xs) - x, h = Math.max(...ys) - y
    panels.push({hull, x, y, w, h, area: cnt / n, escapes: [], view: {x, y, w, h}, bleed: false})
  }
  panels = orderPanels(panels, direction)
  if (!panels.length) panels = [{hull: [[0, 0], [nw, 0], [nw, nh], [0, nh]], x: 0, y: 0, w: nw, h: nh, area: 1, escapes: [], view: {x: 0, y: 0, w: nw, h: nh}, bleed: false, whole: true}]
  return {panels, bits: [], engine: "roki", ms: {load: Math.round(tLoad - t0), prep_run: Math.round(tRun - tLoad), post: Math.round(performance.now() - tRun)}}
}
