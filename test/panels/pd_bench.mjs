// Panel detector benchmark: every page in truth.json, detected with the variant named by
// PD_VARIANT (an options object the detector reads), scored against the hand-counted panels.
//   PD_VARIANT='{"steep":true}' node pd_bench.mjs            → one variant
//   node pd_bench.mjs p9 p7                                  → only those pages, with details
import {readFileSync} from "node:fs"
const DIR = process.env.PD_DIR || "/root/panel-bench/pages"
const truth = JSON.parse(readFileSync(new URL("./truth.json", import.meta.url), "utf8"))
const opts = process.env.PD_VARIANT ? JSON.parse(process.env.PD_VARIANT) : {}
const only = process.argv.slice(2)
const {detectFromImage} = await import(new URL("../../priv/static/lab/panel_detect.js", import.meta.url).href + "?" + Date.now())
let exact = 0, within1 = 0, absErr = 0, n = 0, ms = 0
const rows = []
for (const [name, want] of Object.entries(truth)) {
  if (only.length && !only.includes(name)) continue
  const buf = readFileSync(`${DIR}/${name}.rgba`)
  const w = buf.readUInt32LE(0), h = buf.readUInt32LE(4)
  const px = new Uint8ClampedArray(buf.buffer, buf.byteOffset + 8, w * h * 4)
  const t0 = performance.now()
  let got
  try { got = detectFromImage(px, w, h, "rtl", opts).panels.length } catch (e) { got = -1; console.log(name, "threw", e.message) }
  const t = performance.now() - t0
  ms += t; n++
  const d = got - want
  if (d === 0) exact++
  if (Math.abs(d) <= 1) within1++
  absErr += Math.abs(d)
  rows.push(`${name.padEnd(11)} want ${String(want).padStart(2)} got ${String(got).padStart(2)} ${d === 0 ? "✓" : d > 0 ? `+${d} (split)` : `${d} (merged)`}  ${t.toFixed(0)} ms`)
}
if (only.length || process.env.PD_ROWS) console.log(rows.join("\n"))
console.log(`${JSON.stringify(opts)}: exact ${exact}/${n}, within ±1 ${within1}/${n}, mean |err| ${(absErr / n).toFixed(2)}, ${(ms / n).toFixed(0)} ms/page`)
