// Detections (hulls, in natural px) for every page, for drawing: node pd_dump.mjs out.json
import {readFileSync, writeFileSync} from "node:fs"
const DIR = process.env.PD_DIR || "/root/panel-bench/pages"
const truth = JSON.parse(readFileSync(new URL("./truth.json", import.meta.url), "utf8"))
const opts = process.env.PD_VARIANT ? JSON.parse(process.env.PD_VARIANT) : {}
const {detectFromImage} = await import(new URL("../../priv/static/lab/panel_detect.js", import.meta.url).href + "?" + Date.now())
const out = {}
for (const name of Object.keys(truth)) {
  const buf = readFileSync(`${DIR}/${name}.rgba`)
  const w = buf.readUInt32LE(0), h = buf.readUInt32LE(4)
  const px = new Uint8ClampedArray(buf.buffer, buf.byteOffset + 8, w * h * 4)
  const r = detectFromImage(px, w, h, "rtl", opts)
  out[name] = {w, h, panels: r.panels.map((p) => ({hull: p.hull.map(([x, y]) => [Math.round(x), Math.round(y)]), escapes: (p.escapes || []).map((e) => e.hull.map(([x, y]) => [Math.round(x), Math.round(y)]))})), bits: r.bits.map((b) => b.hull.map(([x, y]) => [Math.round(x), Math.round(y)]))}
}
writeFileSync(process.argv[2], JSON.stringify(out))
console.log("wrote", process.argv[2])
