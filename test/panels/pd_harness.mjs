// Headless run of the panel detector on raw RGBA pages (made by PIL: <u32 w><u32 h><rgba...>):
//   node pd_harness.mjs p9.rgba [p7.rgba ...]
// prints each page's panels (reading order, bbox in natural px, area share) and the time.
import {readFileSync} from "node:fs"
const {detectFromImage} = await import(new URL("../../priv/static/lab/panel_detect.js", import.meta.url).href + "")
for (const f of process.argv.slice(2)) {
  const buf = readFileSync(f)
  const w = buf.readUInt32LE(0), h = buf.readUInt32LE(4)
  const px = new Uint8ClampedArray(buf.buffer, buf.byteOffset + 8, w * h * 4)
  const t0 = performance.now()
  const r = detectFromImage(px, w, h, "rtl")
  const ms = Math.round(performance.now() - t0)
  console.log(`${f.split("/").pop()} ${w}×${h}: ${r.panels.length} panels, ${r.bits.length} bits, ${ms} ms${r.bgDark ? " (dark gutters)" : ""}`)
  r.panels.forEach((p, i) => console.log(`  ${i + 1}. x ${Math.round(p.x)} y ${Math.round(p.y)} w ${Math.round(p.w)} h ${Math.round(p.h)}  area ${(p.area * 100).toFixed(1)}%  hull ${p.hull.length} pts  escapes ${(p.escapes || []).length}`))
}
