// Our rules detector's panels for a folder of pages, in the predictions format pd_eval reads
// ({page: {panels: [{pts}], ms}}).  node rules_preds.mjs <dir with .rgba> <out.json> [names…]
import {readFileSync, readdirSync, writeFileSync} from "node:fs"
const [dir, outFile, ...only] = process.argv.slice(2)
const {detectFromImage} = await import(new URL("../../../priv/static/lab/panel_detect.js", import.meta.url).href)
const out = {}
for (const f of readdirSync(dir).filter((f) => f.endsWith(".rgba")).sort()) {
  const name = f.slice(0, -5)
  if (only.length && !only.includes(name)) continue
  const buf = readFileSync(`${dir}/${f}`), w = buf.readUInt32LE(0), h = buf.readUInt32LE(4)
  const t0 = performance.now()
  const r = detectFromImage(new Uint8ClampedArray(buf.buffer, buf.byteOffset + 8, w * h * 4), w, h, "rtl")
  out[name] = {panels: r.panels.map((p) => ({pts: p.hull.map(([x, y]) => [Math.round(x), Math.round(y)])})), ms: Math.round(performance.now() - t0), w, h}
}
writeFileSync(outFile, JSON.stringify(out))
console.log(Object.keys(out).length, "pages →", outFile)
