// The name drawn through a screen effect (from the profile lab, /lab/name-fx.js): the real profile and the lab.
// name lab and the profile lab. `mountNameFx(canvas, opts)` → `{ set(opts), destroy() }`.
//
// opts: name, fx (one of FX ids), serif (italic Instrument Serif, else Outfit 900),
//       ground: "own" (the effect's own background, a badge) | "page" (no background, drawn in `ink`)
//               | "glass" (as "page"; the frosted card behind it is the canvas element's CSS),
//       ink: the page's text colour (any CSS colour), react: answer the pointer.

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16)

export const NAME_FX = [
  ["dither", "Dithered pixels"], ["smear", "Colour smear"], ["dots", "Dot-matrix outline"], ["morse", "Morse dashes"],
  ["halftone", "Halftone colour"], ["stripes", "Stripes"], ["ascii", "ASCII"], ["glitch", "Glitch"],
]

const rgbOf = (() => {
  const c = document.createElement("canvas").getContext("2d")
  return (css) => { c.fillStyle = "#000"; c.fillStyle = css || "#fff"; c.fillRect(0, 0, 1, 1); const d = c.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2]] }
})()

export function mountNameFx(cv, init = {}) {
  const g = cv.getContext("2d")
  const o = { name: "alex", fx: "dither", serif: true, ground: "own", ink: "#fff", react: true, ...init }
  let ink = rgbOf(o.ink), state = null, key = "", raf = 0, alive = true
  const P = { x: -1e4, y: -1e4, on: false }
  const rgba = (c, a) => `rgb(${c[0]} ${c[1]} ${c[2]} / ${a})`

  // The name as a mask (0..1 per pixel), fitted to w×h; `cell` averages it over s×s squares.
  function mask(w, h, blur = 0) {
    const c = new OffscreenCanvas(w, h), x = c.getContext("2d", { willReadFrequently: true })
    let size = h * 0.82
    const font = (s) => o.serif ? `italic 400 ${s}px "Instrument Serif", serif` : `900 ${s}px Outfit, sans-serif`
    x.font = font(size); while (x.measureText(o.name).width > w * 0.9 && size > 10) { size -= 2; x.font = font(size) }
    if (blur) x.filter = `blur(${blur}px)`
    x.fillStyle = "#fff"; x.textAlign = "left"; x.textBaseline = "middle"
    // Left-aligned with a little room: on the profile the name starts where the column does.
    const mw = x.measureText(o.name).width, left = (w - mw) / 2
    x.fillText(o.name || " ", left, h / 2 + size * (o.serif ? 0.04 : 0.02))
    const d = x.getImageData(0, 0, w, h).data, a = new Float32Array(w * h)
    for (let i = 0; i < a.length; i++) a[i] = d[i * 4 + 3] / 255
    return { w, h, a }
  }
  function cell(m, s) {
    const cw = Math.ceil(m.w / s), ch = Math.ceil(m.h / s), a = new Float32Array(cw * ch)
    for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) a[((y / s) | 0) * cw + ((x / s) | 0)] += m.a[y * m.w + x]
    for (let i = 0; i < a.length; i++) a[i] /= s * s
    return { cw, ch, a, s }
  }
  const edge = (c, i, x, y) => c.a[i] > 0.5 && ((x > 0 && c.a[i - 1] <= 0.5) || (x < c.cw - 1 && c.a[i + 1] <= 0.5) || (y > 0 && c.a[i - c.cw] <= 0.5) || (y < c.ch - 1 && c.a[i + c.cw] <= 0.5))
  const pull = (x, y, r) => { if (!o.react || !P.on) return 0; const d = Math.hypot(x - P.x, y - P.y); return Math.max(0, 1 - d / r) }
  const stamp = (m, w, h) => {
    const c = new OffscreenCanvas(w, h), x = c.getContext("2d"), id = x.createImageData(w, h)
    for (let i = 0; i < m.a.length; i++) { id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = 255; id.data[i * 4 + 3] = m.a[i] * 255 }
    x.putImageData(id, 0, 0); return c
  }
  const tinted = (img, col, w, h) => { const c = new OffscreenCanvas(w, h), x = c.getContext("2d"); x.drawImage(img, 0, 0); x.globalCompositeOperation = "source-in"; x.fillStyle = col; x.fillRect(0, 0, w, h); return c }
  const own = () => o.ground === "own"
  const ground = (col) => { g.clearRect(0, 0, cv.width, cv.height); if (own()) { g.fillStyle = col; g.fillRect(0, 0, cv.width, cv.height) } }

  const FX = {
    dither: {
      prep: (w, h) => { const c = cell(mask(w, h, 6), 6); return { c, sharp: cell(mask(w, h), 6), heat: new Float32Array(c.cw * c.ch) } },
      draw(w, h, t, { c, sharp, heat }) {
        ground("#1d6b3f")
        if (own()) { g.fillStyle = "rgb(255 255 255 / .22)"; for (let x = 3; x < w; x += 7) for (let y = (x * 13) % 9; y < h; y += 9) g.fillRect(x, y, 1, 4) }
        const s = c.s
        for (let y = 0; y < c.ch; y++) for (let x = 0; x < c.cw; x++) {
          const i = y * c.cw + x, v = c.a[i]; if (v < 0.15) continue
          const px = x * s, py = y * s, p = pull(px, py, 150)
          const on = v + p * 0.6 > BAYER[(y % 4) * 4 + (x % 4)] * 0.9 + 0.08 * Math.sin(t * 3 + x * 0.6 + y * 0.4)
          const inside = sharp.a[i] > 0.5
          // Without its own ground, the soft look alex chose (2026-12-01): the halo of faint pixels round
          // the letters kept, big pixels, the whole thing boiling gently.
          if (own()) { g.fillStyle = on ? (inside ? "#fff" : "#d9d9d9") : inside ? "#111" : "#2a2a2a"; g.fillRect(px, py, s, s); continue }
          g.fillStyle = rgba(ink, on ? (inside ? 1 : 0.55) : inside ? 0.18 : 0.06); g.fillRect(px, py, s, s)
          // Orange where the pointer stirs them, fading out with no edge: the warmth (`heat`, eased
          // in and lingering a moment after the pointer moves on) falls off smoothly, and towards its
          // edge fewer pixels take it — each by its own dither threshold — so it thins, not stops.
          const hcell = heat[i] = Math.max(p * p * (3 - 2 * p), (heat[i] || 0) * 0.93)
          if (hcell > 0.02 && hcell > BAYER[((y + 1) % 4) * 4 + ((x + 2) % 4)] * 0.55) {
            g.fillStyle = `rgb(255 106 19 / ${(Math.min(1, hcell * 1.3) * (inside ? 0.95 : 0.55) * (on ? 1 : 0.7)).toFixed(3)})`; g.fillRect(px, py, s, s)
          }
        }
      } },
    smear: {
      prep: (w, h) => { const m = mask(w, h), img = stamp(m, w, h); return { blue: tinted(img, "#2f6bff", w, h), orange: tinted(img, "#ff7a1a", w, h), pink: tinted(img, "#ff2d8a", w, h) } },
      draw(w, h, t, st) {
        ground("#5a63a8")
        const sway = Math.sin(t * 1.4) * w * 0.045 + (P.on && o.react ? (P.x - w / 2) * 0.08 : 0)
        g.globalCompositeOperation = own() ? "screen" : "source-over"
        for (let k = 7; k >= 0; k--) {
          const f = k / 7, dx = sway * f * 2 - sway, dy = Math.sin(t * 2 + f * 3) * 6 * f
          g.globalAlpha = (own() ? 0.16 : 0.1) + 0.08 * (1 - f); g.drawImage(st.blue, dx - 22 * f, dy)
          if (k % 2 === 0) { g.globalAlpha = 0.12 * (1 - f) + 0.04; g.drawImage(st.orange, dx * 0.5 + 12 * f, -dy) }
        }
        g.globalAlpha = 0.92; g.drawImage(st.pink, sway * 0.15, 0); g.globalAlpha = 0.55; g.drawImage(st.orange, sway * 0.15 + 3, 2)
        g.globalAlpha = 1; g.globalCompositeOperation = "source-over"
      } },
    dots: {
      prep: (w, h) => ({ c: cell(mask(w, h), 4) }),
      draw(w, h, t, { c }) {
        ground("#05060a")
        const s = c.s, col = own() ? [235, 240, 255] : ink
        for (let y = 0; y < c.ch; y++) for (let x = 0; x < c.cw; x++) {
          const i = y * c.cw + x; if (c.a[i] < 0.5) continue
          const px = x * s + s / 2, py = y * s + s / 2, e = edge(c, i, x, y), p = pull(px, py, 110)
          const scan = Math.max(0, 1 - Math.abs(((py / h + t * 0.25) % 1) - 0.5) * 8)
          const lit = e ? 0.95 : 0.1 + scan * 0.35 + p * 0.8
          g.fillStyle = rgba(col, lit); g.beginPath(); g.arc(px, py, s * (e ? 0.42 : 0.3), 0, 7); g.fill()
        }
      } },
    morse: {
      prep: (w, h) => ({ c: cell(mask(w, h), Math.max(5, Math.round(h / 22))) }),
      draw(w, h, t, { c }) {
        ground("#000")
        const s = c.s, col = own() ? [255, 255, 255] : ink
        for (let y = 0; y < c.ch; y += 2) {
          let x = 0
          while (x < c.cw) {
            while (x < c.cw && c.a[y * c.cw + x] < 0.45) x++
            let e = x; while (e < c.cw && c.a[y * c.cw + e] >= 0.45) e++
            for (let k = x; k < e; ) {
              const len = 1 + ((((k * 7 + y * 3 + ((t * 4) | 0)) % 5) > 2) ? 3 : 1), end = Math.min(e, k + len)
              const px = k * s, py = y * s + s / 2, pw = (end - k) * s - 3, p = pull(px + pw / 2, py, 100), ph = s * (0.55 + p * 0.5)
              g.fillStyle = rgba(col, 0.88 + p * 0.12); g.beginPath(); g.roundRect(px + 1.5, py - ph / 2 - p * 6 * Math.sin(t * 8 + k), Math.max(3, pw), ph, ph / 2); g.fill()
              k = end + 1
            }
            x = e
          }
        }
      } },
    halftone: {
      prep: (w, h) => ({ c: cell(mask(w, h, 6), Math.max(5, Math.round(h / 24))) }),
      draw(w, h, t, { c }) {
        ground("#000")
        const s = c.s
        for (let y = 0; y < c.ch; y++) for (let x = 0; x < c.cw; x++) {
          const v = c.a[y * c.cw + x]; if (v < 0.05) continue
          const px = x * s + s / 2, py = y * s + s / 2, p = pull(px, py, 130)
          const band = (Math.sin(px * 0.012 - t * 1.2 + py * 0.004) + 1) / 2
          g.fillStyle = band < 0.33 ? "#2f6bff" : band < 0.66 ? "#ff7a1a" : "#e85bff"
          g.beginPath(); g.arc(px, py, Math.min(s * 0.62, s * 0.5 * v + p * s * 0.4), 0, 7); g.fill()
        }
      } },
    stripes: {
      prep: (w, h) => ({ c: cell(mask(w, h, 8), 2), sharp: cell(mask(w, h), 2) }),
      draw(w, h, t, { c, sharp }) {
        ground("#1846d8")
        const s = c.s, line = own() ? "rgb(120 170 255 / .55)" : rgba(ink, 0.22)
        for (let lx = 0; lx < w; lx += 6) {
          g.beginPath()
          for (let y = 0; y < h; y += 2) {
            const v = c.a[((y / s) | 0) * c.cw + ((lx / s) | 0)] || 0, p = pull(lx, y, 120)
            const x = lx + v * 9 * Math.sin(t * 2 + y * 0.03) + p * 14 * Math.sign(lx - P.x)
            y ? g.lineTo(x, y) : g.moveTo(x, y)
          }
          g.strokeStyle = line; g.lineWidth = 2; g.stroke()
        }
        for (let y = 0; y < sharp.ch; y++) for (let x = 0; x < sharp.cw; x++) {
          const i = y * sharp.cw + x; if (sharp.a[i] < 0.5) continue
          g.fillStyle = edge(sharp, i, x, y) ? "#ff8a2a" : own() ? "rgb(6 16 50 / .55)" : rgba(ink, 0.7); g.fillRect(x * 2, y * 2, 2, 2)
        }
      } },
    ascii: {
      prep: (w, h) => ({ c: cell(mask(w, h, 3), Math.max(7, Math.round(h / 16))) }),
      draw(w, h, t, { c }) {
        ground("#050505")
        const ramp = " .:-=+*#%@", s = c.s, col = own() ? [157, 255, 176] : ink
        g.font = `700 ${s * 1.15}px "JetBrains Mono", monospace`; g.textAlign = "center"; g.textBaseline = "middle"
        for (let y = 0; y < c.ch; y++) for (let x = 0; x < c.cw; x++) {
          const v = c.a[y * c.cw + x], px = x * s + s / 2, py = y * s + s / 2, p = pull(px, py, 110)
          if (v < 0.04 && p < 0.1) continue
          const k = Math.max(0, Math.min(ramp.length - 1, Math.round((v + Math.sin(t * 6 + x * 1.7 + y * 2.3) * 0.12 + p * 0.5) * (ramp.length - 1))))
          g.fillStyle = rgba(col, v > 0.5 ? 1 : 0.25 + p * 0.6); g.fillText(ramp[k], px, py)
        }
      } },
    glitch: {
      prep: (w, h) => ({ img: stamp(mask(w, h), w, h), layer: new OffscreenCanvas(w, h) }),
      draw(w, h, t, st) {
        ground("#000")
        const L = st.layer.getContext("2d"); L.clearRect(0, 0, w, h)
        const burst = (Math.sin(t * 1.7) > 0.6 ? 1 : 0.15) + (P.on && o.react ? 0.8 : 0)
        const rows = 14, rh = h / rows, tick = Math.floor(t * 9)
        for (let r = 0; r < rows; r++) {
          const y = r * rh, rand = Math.abs(Math.sin(r * 12.9898 + tick * 78.233) * 43758.5453) % 1
          L.drawImage(st.img, 0, y, w, rh, (rand - 0.5) * 70 * burst * (rand > 0.62 ? 1 : 0.08), y, w, rh)
        }
        L.globalCompositeOperation = "source-atop"
        L.fillStyle = "rgb(255 60 95 / .7)"; L.fillRect(0, 0, w / 2 + Math.sin(t) * 40, h)
        L.fillStyle = own() ? "rgb(70 220 255 / .6)" : "rgb(20 150 210 / .75)"; L.fillRect(w / 2 + Math.sin(t) * 40, 0, w, h)
        L.globalCompositeOperation = "source-over"
        g.globalCompositeOperation = own() ? "lighter" : "source-over"; g.globalAlpha = own() ? 0.9 : 0.75
        g.drawImage(st.layer, -3 * burst, 0); g.drawImage(st.layer, 3 * burst, 1)
        g.globalCompositeOperation = "source-over"; g.globalAlpha = 1
        if (own()) for (let y = 0; y < h; y += 3) { g.fillStyle = "rgb(0 0 0 / .25)"; g.fillRect(0, y, w, 1) }
      } },
  }

  const size = () => { const r = cv.getBoundingClientRect(), d = Math.min(2, devicePixelRatio || 1), w = Math.round(r.width * d), h = Math.round(r.height * d); if (w && h && (cv.width !== w || cv.height !== h)) { cv.width = w; cv.height = h } return [cv.width, cv.height] }
  const move = (e) => { const r = cv.getBoundingClientRect(), d = cv.width / r.width; P.x = (e.clientX - r.left) * d; P.y = (e.clientY - r.top) * d; P.on = true }
  const leave = () => { P.on = false }
  cv.addEventListener("pointermove", move); cv.addEventListener("pointerdown", move); cv.addEventListener("pointerleave", leave); cv.addEventListener("pointerup", (e) => { if (e.pointerType !== "mouse") leave() })
  // Only drawn while on screen.
  let seen = true
  const io = new IntersectionObserver(([e]) => { seen = e.isIntersecting }); io.observe(cv)
  function frame(now) {
    if (!alive) return
    raf = requestAnimationFrame(frame)
    if (!seen || !o.fx || !FX[o.fx]) return
    const [w, h] = size(); if (!w || !h) return
    const k = `${o.fx}|${w}|${h}|${o.name}|${o.serif}|${o.align}`
    if (k !== key) { state = FX[o.fx].prep(w, h); key = k }
    FX[o.fx].draw(w, h, now / 1000, state)
  }
  raf = requestAnimationFrame(frame)
  return {
    set(next) { Object.assign(o, next); if ("ink" in next) ink = rgbOf(o.ink); key = "" },
    destroy() { alive = false; cancelAnimationFrame(raf); io.disconnect() },
  }
}
