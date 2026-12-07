// Panel detector evaluation on shapes (dev_docs/panel-detection-plan.md, Step 0): every page with
// a hand-drawn truth (test/panels/truth/<name>.json, made in /lab/panel-label.html) is detected
// from its browser-decoded pixels and its panels matched to the truth's by overlap.
//
//   node test/panels/pd_eval.mjs                       all labelled pages
//   node test/panels/pd_eval.mjs kenja2_15 kenja_9     only these, with details
//   PD_VARIANT='{"restLine":false}' node …              detector options
//   PD_OUT=now.json node …                              keep the per-page results
//   PD_BASE=before.json node …                          …and say which pages changed since
//   PD_IOU=0.75                                         the overlap a match needs (default 0.75)
//   PD_PRED=preds/model.json                            score another detector's saved panels instead
//                                                       ({page: {panels: [{pts}], ms}}; put in reading
//                                                       order right to left, top to bottom here;
//                                                       PD_KEEP_ORDER=1 keeps the file's own order)
//
// A page is correct when every true panel is matched and nothing extra was found. Reported:
// page-correct (the headline), panel precision / recall / F1, mean IoU of the matches, reading
// order (exact on the matched panels), by tag and by series.
import {readFileSync, readdirSync, writeFileSync, existsSync} from "node:fs"

const DIR = process.env.PD_DIR || "/root/panel-bench/pages"
const TRUTH = (process.env.PD_TRUTH || new URL("./truth/", import.meta.url).pathname).replace(/\/?$/, "/")
const IOU = +(process.env.PD_IOU || 0.75)
const GRID = 4 // polygons are compared on a grid of 4 px cells
const opts = process.env.PD_VARIANT ? JSON.parse(process.env.PD_VARIANT) : {}
const only = process.argv.slice(2)
const PRED = process.env.PD_PRED ? JSON.parse(readFileSync(process.env.PD_PRED, "utf8")) : null
const {detectFromImage} = await import(new URL("../../priv/static/lab/panel_detect.js", import.meta.url).href + "?" + Date.now())

// a polygon's cells on the grid (centre-of-cell inside, even-odd rule)
function raster(pts, gw, gh) {
  const m = new Uint8Array(gw * gh)
  let y0 = Infinity, y1 = -Infinity
  for (const [, y] of pts) { y0 = Math.min(y0, y); y1 = Math.max(y1, y) }
  for (let gy = Math.max(0, Math.floor(y0 / GRID)); gy < Math.min(gh, Math.ceil(y1 / GRID) + 1); gy++) {
    const y = gy * GRID + GRID / 2, xs = []
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j]
      if ((yi > y) !== (yj > y)) xs.push(xi + ((y - yi) * (xj - xi)) / (yj - yi))
    }
    xs.sort((a, b) => a - b)
    for (let k = 0; k + 1 < xs.length; k += 2) {
      for (let gx = Math.max(0, Math.ceil(xs[k] / GRID - 0.5)); gx <= Math.min(gw - 1, Math.floor(xs[k + 1] / GRID - 0.5)); gx++) m[gy * gw + gx] = 1
    }
  }
  return m
}
function iou(a, b) {
  let i = 0, u = 0
  for (let k = 0; k < a.length; k++) { if (a[k] & b[k]) i++; if (a[k] | b[k]) u++ }
  return u ? i / u : 0
}
// right to left, top to bottom: of the panels nothing else lies wholly above, the rightmost (the
// labeller's "Auto order"), for detectors that give no order
function readingOrder(list, h) {
  const box = (p) => { const xs = p.map((q) => q[0]), ys = p.map((q) => q[1]); return {l: Math.min(...xs), t: Math.min(...ys), r: Math.max(...xs), b: Math.max(...ys)} }
  const rest = list.map((p) => ({p, b: box(p)})), out = []
  while (rest.length) {
    const top = rest.filter((r) => !rest.some((o) => o !== r && o.b.b <= r.b.t + 0.02 * h && Math.min(o.b.r, r.b.r) - Math.max(o.b.l, r.b.l) > 0.3 * Math.min(o.b.r - o.b.l, r.b.r - r.b.l)))
    const pick = (top.length ? top : rest).reduce((a, c) => (c.b.r > a.b.r ? c : a))
    out.push(pick.p); rest.splice(rest.indexOf(pick), 1)
  }
  return out
}
const seriesOf = (name) => name.split("_")[0].replace(/\d+$/, "") || name

const names = (existsSync(TRUTH) ? readdirSync(TRUTH) : []).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5))
  .filter((n) => !only.length || only.includes(n)).sort()
if (!names.length) { console.log(`no labelled pages in ${TRUTH} — label some at /lab/panel-label.html`); process.exit(0) }

const results = {}
let tp = 0, fp = 0, fn = 0, iouSum = 0, ms = 0
for (const name of names) {
  const truth = JSON.parse(readFileSync(`${TRUTH}${name}.json`, "utf8"))
  const buf = readFileSync(`${DIR}/${name}.rgba`)
  const w = buf.readUInt32LE(0), h = buf.readUInt32LE(4)
  if (w !== truth.w || h !== truth.h) { console.log(`${name}: the truth was drawn on ${truth.w}×${truth.h}, the pixels are ${w}×${h} — skipped`); continue }
  const px = new Uint8ClampedArray(buf.buffer, buf.byteOffset + 8, w * h * 4)
  const t0 = performance.now()
  let pred
  if (PRED) { if (!PRED[name]) { console.log(`${name}: not in ${process.env.PD_PRED} — skipped`); continue } pred = PRED[name].panels.map((p) => p.pts || p); if (process.env.PD_KEEP_ORDER !== "1") pred = readingOrder(pred, h) }
  else try { pred = detectFromImage(px, w, h, "rtl", opts).panels.map((p) => p.hull) } catch (e) { console.log(name, "threw", e.message); pred = [] }
  const t = PRED ? PRED[name].ms || 0 : performance.now() - t0
  ms += t
  const gw = Math.ceil(w / GRID), gh = Math.ceil(h / GRID)
  const T = truth.panels.map((p) => raster(p.pts, gw, gh)), P = pred.map((p) => raster(p, gw, gh))
  // greedy matching by overlap, best pairs first (at IoU ≥ 0.5 a pair is unique anyway)
  const pairs = []
  T.forEach((a, i) => P.forEach((b, j) => { const v = iou(a, b); if (v >= IOU) pairs.push([v, i, j]) }))
  pairs.sort((a, b) => b[0] - a[0])
  const usedT = new Set(), usedP = new Set(), match = []
  for (const [v, i, j] of pairs) { if (usedT.has(i) || usedP.has(j)) continue; usedT.add(i); usedP.add(j); match.push({t: i, p: j, iou: v}) }
  match.sort((a, b) => a.t - b.t)
  const order = match.every((m, k) => k === 0 || match[k - 1].p < m.p)
  const correct = match.length === T.length && P.length === T.length
  // what went wrong, in words: a missed true panel overlapped by several found ones is split;
  // a found one covering several true ones is a merge
  const notes = []
  T.forEach((a, i) => { if (usedT.has(i)) return; const over = P.map((b, j) => [iou(a, b), j]).filter(([v]) => v > 0.1); notes.push(over.length > 1 ? `truth ${i + 1} split in ${over.length}` : over.length ? `truth ${i + 1} badly drawn (IoU ${over[0][0].toFixed(2)})` : `truth ${i + 1} missed`) })
  P.forEach((b, j) => { if (usedP.has(j)) return; const over = T.filter((a) => iou(a, b) > 0.1).length; if (over > 1) notes.push(`found ${j + 1} merges ${over}`); else if (!over) notes.push(`found ${j + 1} is extra`) })
  tp += match.length; fp += P.length - match.length; fn += T.length - match.length
  iouSum += match.reduce((a, m) => a + m.iou, 0)
  results[name] = {correct, order: correct ? order : null, truth: T.length, found: P.length, matched: match.length,
    iou: match.length ? +(match.reduce((a, m) => a + m.iou, 0) / match.length).toFixed(3) : 0, tags: truth.tags || [], series: seriesOf(name), notes, ms: Math.round(t)}
}

const rows = Object.entries(results)
const pct = (a, b) => (b ? `${a}/${b} (${Math.round((100 * a) / b)}%)` : "—")
const group = (key) => {
  const g = {}
  for (const [, r] of rows) for (const k of [].concat(r[key])) (g[k] ||= []).push(r)
  return Object.entries(g).sort().map(([k, rs]) => `  ${k.padEnd(16)} ${pct(rs.filter((r) => r.correct).length, rs.length)}`).join("\n")
}
if (only.length || process.env.PD_ROWS) {
  for (const [name, r] of rows) console.log(`${name.padEnd(24)} ${r.correct ? "✓" : "✗"} truth ${r.truth} found ${r.found} matched ${r.matched} IoU ${r.iou}${r.order === false ? " ORDER" : ""}  ${r.notes.join("; ")}  ${r.ms} ms`)
}
const P = tp / (tp + fp || 1), R = tp / (tp + fn || 1)
const correct = rows.filter(([, r]) => r.correct)
console.log(`${PRED ? process.env.PD_PRED.split("/").pop() : JSON.stringify(opts)} at IoU ≥ ${IOU}:`)
console.log(`  page-correct     ${pct(correct.length, rows.length)}`)
console.log(`  panels           precision ${P.toFixed(3)} recall ${R.toFixed(3)} F1 ${((2 * P * R) / (P + R || 1)).toFixed(3)}, mean IoU of matches ${(iouSum / (tp || 1)).toFixed(3)}`)
console.log(`  reading order    ${pct(correct.filter(([, r]) => r.order).length, correct.length)} of the correct pages`)
console.log(`  ${(ms / (rows.length || 1)).toFixed(0)} ms a page`)
if (rows.some(([, r]) => r.tags.length)) console.log(`by tag:\n${group("tags")}`)
console.log(`by series:\n${group("series")}`)
if (process.env.PD_BASE && existsSync(process.env.PD_BASE)) {
  const base = JSON.parse(readFileSync(process.env.PD_BASE, "utf8"))
  const better = [], worse = []
  for (const [n, r] of rows) if (base[n]) { if (r.correct && !base[n].correct) better.push(n); else if (!r.correct && base[n].correct) worse.push(n) }
  console.log(`since ${process.env.PD_BASE}: mended ${better.join(" ") || "none"} · broken ${worse.join(" ") || "none"}`)
}
if (process.env.PD_OUT) writeFileSync(process.env.PD_OUT, JSON.stringify(results, null, 1))
