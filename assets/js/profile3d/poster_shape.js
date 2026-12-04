// A shape made of posters (after the reel the user sent): a solid — a ball, a ring, a puffed heart,
// a puffed star — skinned with the watched posters in tidy rows, each poster bent onto the surface
// (a grid of small quads that follows it), not stuck on as a flat card. One mesh, one atlas of the
// pictures, softly lit so it reads round. `pull(i)` takes a poster off and says where it was on
// screen, so the page can fly it from there to its place.
//
// mountPosterShape(canvas, { items: [{ poster }], shape }) →
//   { setShape(name), setCenter(frac), pull(i) → {x, y, w, h} | null, remaining(), fade(on), destroy() }
import * as THREE from "three"

// One shape, the person's choice; "cycle" (Mix) changes it every ten seconds for whoever likes that.
export const SHAPES = [["sphere", "Sphere"], ["heart", "Heart"], ["ring", "Ring"], ["star", "Star"], ["smiley", "Smiley"], ["cycle", "Mix"]]

const K = 3                       // each poster bent over a K×K grid
const VP = (K + 1) * (K + 1)      // vertices a poster
const FILL = 1                   // posters edge to edge: no seams, no page showing through

// ── the solids ───────────────────────────────────────────────────────────────────────────────────
// A 2D outline's radius per angle (sampled once), puffed into a solid.
function radialTable(inside) {
  const T = new Float32Array(720)
  for (let i = 0; i < 720; i++) {
    const a = (i / 720) * Math.PI * 2, dx = Math.cos(a), dy = Math.sin(a)
    let lo = 0, hi = 2
    for (let k = 0; k < 30; k++) { const m = (lo + hi) / 2; inside(dx * m, dy * m) ? (lo = m) : (hi = m) }
    T[i] = lo
  }
  return (a) => { const f = ((((a / (Math.PI * 2)) % 1) + 1) % 1) * 720, i = Math.floor(f), t = f - i; return T[i % 720] * (1 - t) + T[(i + 1) % 720] * t }
}
const heartR = radialTable((x, y) => { const X = x * 1.12, Y = y * 1.12 + 0.18; return Math.pow(X * X + Y * Y - 1, 3) - X * X * Y * Y * Y <= 0 })
const starR = radialTable((x, y) => {
  const a = Math.atan2(y, x) - Math.PI / 2, seg = Math.PI * 2 / 5, k = ((a % seg) + seg) % seg / seg, t = Math.abs(k - 0.5) * 2
  return Math.hypot(x, y) <= 0.5 + (1.05 - 0.5) * t
})
const SURF = {
  sphere: { f: (lon, lat) => new THREE.Vector3(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon)), latMax: Math.PI / 2 },
  heart: { R: heartR, thick: 0.42, faces: true },
  star: { R: starR, thick: 0.34, faces: true },
  // A round face, puffed; its eyes and its smile left open (no posters there) so they read as holes.
  smiley: { R: () => 1, thick: 0.4, faces: true, hole: (x, y) => {
    const eye = (ex) => ((x - ex) / 0.15) ** 2 + ((y - 0.3) / 0.18) ** 2 <= 1
    const r = Math.hypot(x, y + 0.02), a = Math.atan2(y + 0.02, x)
    const smile = r >= 0.4 && r <= 0.66 && a <= -0.3 && a >= -Math.PI + 0.3
    return eye(-0.33) || eye(0.33) || smile
  } },
  ring: { f: (u, v) => { const R = 0.78, r = 0.3; return new THREE.Vector3((R + r * Math.cos(v)) * Math.cos(u), (R + r * Math.cos(v)) * Math.sin(u), r * Math.sin(v)) }, torus: true },
}

// Counts nudged to add up to n exactly (largest rows first).
function fix(counts, n) {
  let d = n - counts.reduce((a, b) => a + b, 0), i = 0
  const order = counts.map((c, j) => j).sort((a, b) => counts[b] - counts[a])
  while (d !== 0 && i < 100000) { const j = order[i % order.length]; if (d > 0) { counts[j]++; d-- } else if (counts[j] > 1) { counts[j]--; d++ } i++ }
}
// Cells for n posters over the surface — rows, each with as many cells as its length allows — and
// every poster's (K+1)² vertices on the surface.
// The puffed figures: upright posters in straight rows on the front and the back, each vertex lifted
// off the plane by how far in from the outline it is (rounded like a cushion), the back mirrored so
// its pictures read the right way round from behind.
// The puffed figures: rows of upright posters on the front and the back, each row stretched to meet
// the outline exactly (no ragged edge, no gaps), every vertex lifted off the plane by how far in from
// the outline it is (rounded like a cushion), the back mirrored so it reads the right way round.
function faces(S, n) {
  const inside = (x, y) => Math.hypot(x, y) <= S.R(Math.atan2(y, x)) && !(S.hole && S.hole(x, y))
  // The stretches of a row that are inside the figure at height y: [[x0, x1], …].
  const spans = (y) => {
    const out = []; let start = null
    for (let i = 0; i <= 480; i++) { const x = -1.3 + i / 480 * 2.6, inn = inside(x, y)
      if (inn && start === null) start = x; if (!inn && start !== null) { out.push([start, x]); start = null } }
    if (start !== null) out.push([start, 1.3])
    return out
  }
  let ys = -1.25, ye = 1.25
  while (!spans(ys).length && ys < 0) ys += 0.005
  while (!spans(ye).length && ye > 0) ye -= 0.005
  const per = Math.ceil(n / 2)
  // Rows by the poster's height; each row's stretches cut into posters of about the poster's width.
  const plan = (w) => {
    const h = w * 1.5, rows = Math.max(2, Math.round((ye - ys) / h)), rh = (ye - ys) / rows, cells = []
    for (let r = 0; r < rows; r++) {
      const y0 = ys + r * rh, y1 = y0 + rh, ym = (y0 + y1) / 2
      for (const [a0, a1] of spans(ym)) cells.push({ y0, y1, mid: (a0 + a1) / 2, c: Math.max(1, Math.round((a1 - a0) / w)) })
    }
    return cells
  }
  let lo = 0.02, hi = 0.8, rows = plan(0.2)
  for (let k = 0; k < 30; k++) { const w = (lo + hi) / 2, got = plan(w), tot = got.reduce((a, r) => a + r.c, 0); if (tot >= per) { lo = w; rows = got } else hi = w }
  const counts = rows.map((r) => r.c); fix(counts, per); rows.forEach((r, i) => (r.c = counts[i]))
  // A vertex's x: the same share of the row's stretch at its own height (the outline bends).
  const stretchAt = (y, mid) => {
    const sp = spans(y); if (!sp.length) return [mid, mid]
    return sp.reduce((best, s) => Math.abs((s[0] + s[1]) / 2 - mid) < Math.abs((best[0] + best[1]) / 2 - mid) ? s : best)
  }
  const lift = (x, y) => { const rr = Math.hypot(x, y) / Math.max(0.05, S.R(Math.atan2(y, x))); return S.thick * Math.sqrt(Math.max(0, 1 - Math.min(1, rr) ** 2.2)) }
  const front = []
  for (const r of rows) for (let i = 0; i < r.c; i++) front.push([r, i])
  // Nearest the middle first, so the figure fills from its heart outwards as posters go.
  front.sort((A, B) => Math.abs((A[0].y0 + A[0].y1) / 2) + Math.abs(A[0].mid) - Math.abs((B[0].y0 + B[0].y1) / 2) - Math.abs(B[0].mid))
  const V = new Float32Array(n * VP * 3), cache = new Map()
  const ext = (y, mid) => { const k = y.toFixed(4) + "|" + mid.toFixed(3); if (!cache.has(k)) cache.set(k, stretchAt(y, mid)); return cache.get(k) }
  for (let t = 0; t < n; t++) {
    const back = t >= per, [r, i] = front[(back ? t - per : t) % front.length]
    for (let b = 0; b <= K; b++) for (let a = 0; a <= K; a++) {
      const y = r.y0 + (r.y1 - r.y0) * (b / K), [x0, x1] = ext(y, r.mid), f = (i + (back ? 1 - a / K : a / K)) / r.c
      const x = x0 + (x1 - x0) * f, z = lift(x, y) + 0.003
      V.set([x, y, back ? -z : z], (t * VP + b * (K + 1) + a) * 3)
    }
  }
  return V
}

function layout(name, n) {
  const S = SURF[name], cells = []
  if (S.faces) return faces(S, n)
  if (S.torus) {
    const rows = Math.max(3, Math.round(Math.sqrt(n / 3.2)))
    const lens = Array.from({ length: rows }, (_, j) => 0.78 + 0.3 * Math.cos((j + 0.5) / rows * Math.PI * 2))
    const tot = lens.reduce((a, b) => a + b, 0), counts = lens.map((l) => Math.max(3, Math.round(n * l / tot)))
    fix(counts, n)
    counts.forEach((c, j) => { for (let i = 0; i < c; i++) cells.push([i / c * Math.PI * 2, (i + 1) / c * Math.PI * 2, j / rows * Math.PI * 2, (j + 1) / rows * Math.PI * 2]) })
  } else {
    const lm = S.latMax, bands = Math.max(4, Math.round(Math.sqrt(n / 2.2)))
    const lens = Array.from({ length: bands }, (_, j) => {
      const lat = -lm + (j + 0.5) / bands * 2 * lm
      let L = 0, p0 = S.f(0, lat); for (let i = 1; i <= 48; i++) { const p = S.f(i / 48 * Math.PI * 2, lat); L += p.distanceTo(p0); p0 = p }
      return L
    })
    const tot = lens.reduce((a, b) => a + b, 0), counts = lens.map((l) => Math.max(3, Math.round(n * l / tot)))
    fix(counts, n)
    counts.forEach((c, j) => {
      const l0 = -lm + j / bands * 2 * lm, l1 = -lm + (j + 1) / bands * 2 * lm, off = (j % 2) * 0.5
      for (let i = 0; i < c; i++) cells.push([((i + off) / c) * Math.PI * 2, ((i + off + 1) / c) * Math.PI * 2, l0, l1])
    })
  }
  const V = new Float32Array(n * VP * 3)
  cells.forEach(([u0, u1, v0, v1], t) => {
    const du = (u1 - u0) * (1 - FILL) / 2, dv = (v1 - v0) * (1 - FILL) / 2
    for (let b = 0; b <= K; b++) for (let a = 0; a <= K; a++) {
      const u = u0 + du + (u1 - u0 - 2 * du) * (a / K), v = v0 + dv + (v1 - v0 - 2 * dv) * (b / K)
      // Turned so the pictures read the right way round from outside.
      const p = S.torus ? S.f(u, v) : S.f(-u, v)
      V.set([p.x, p.y, p.z], (t * VP + b * (K + 1) + a) * 3)
    }
  })
  return V
}

// ── v2 "facing": every poster turned to the viewer, smaller where the surface turns away ────────────
// A centre, an outward normal and a size per poster, spread evenly over the solid.
function facingLayout(name, n) {
  const C = new Float32Array(n * 3), N = new Float32Array(n * 3), W = new Float32Array(n)
  const put = (t, c, nn, w) => { C.set([c.x, c.y, c.z], t * 3); N.set([nn.x, nn.y, nn.z], t * 3); W[t] = w }
  if (name === "sphere") {
    const ga = Math.PI * (3 - Math.sqrt(5)), w = Math.sqrt(4 * Math.PI / n / 1.5) * 1.32
    for (let t = 0; t < n; t++) { const y = 1 - (t + 0.5) / n * 2, r = Math.sqrt(1 - y * y), a = t * ga, p = new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r); put(t, p, p, w) }
  } else if (name === "ring") {
    const R = 0.78, r = 0.3, rows = Math.max(3, Math.round(Math.sqrt(n / 3.2))), lens = Array.from({ length: rows }, (_, j) => R + r * Math.cos((j + 0.5) / rows * Math.PI * 2))
    const tot = lens.reduce((a, b) => a + b, 0), counts = lens.map((l) => Math.max(3, Math.round(n * l / tot))); fix(counts, n)
    const w = Math.sqrt(4 * Math.PI * Math.PI * R * r / n / 1.5) * 1.32
    let t = 0
    counts.forEach((c, j) => { for (let i = 0; i < c && t < n; i++, t++) {
      const u = (i + 0.5 + (j % 2) * 0.5) / c * Math.PI * 2, v = (j + 0.5) / rows * Math.PI * 2
      const out = new THREE.Vector3(Math.cos(u) * Math.cos(v), Math.sin(u) * Math.cos(v), Math.sin(v))
      put(t, new THREE.Vector3(Math.cos(u) * R, Math.sin(u) * R, 0).addScaledVector(out, r), out, w)
    } })
  } else if (name === "smiley") {
    // A smiley drawn as lines of posters (the face's ring, two eyes, the grin) with nothing between —
    // the video alex sent: each stroke a flat band of large posters overlapping as they are laid along
    // it, facing the viewer (a little depth between them so they stack, never side-on).
    const strokes = [
      { at: (u) => [Math.cos(u * 2 * Math.PI + Math.PI / 2) * 0.95, Math.sin(u * 2 * Math.PI + Math.PI / 2) * 0.95], len: 2 * Math.PI * 0.95, r: 0.13 },
      { at: (u) => [-0.28, 0.16 + u * 0.28], len: 0.28, r: 0.1 },
      { at: (u) => [0.28, 0.16 + u * 0.28], len: 0.28, r: 0.1 },
      { at: (u) => { const a = -2.75 + u * 2.36; return [Math.cos(a) * 0.56, 0.14 + Math.sin(a) * 0.56] }, len: 2.36 * 0.56, r: 0.09 },
    ]
    const area = strokes.map((k) => 2 * k.r * (k.len + 2 * k.r))
    const tot = area.reduce((a, b) => a + b, 0), counts = area.map((a) => Math.max(8, Math.round(n * a / tot))); fix(counts, n)
    const w = Math.sqrt(tot / n / 1.5) * 2.1
    let t = 0
    strokes.forEach((k, si) => { const c = counts[si]; for (let i = 0; i < c && t < n; i++, t++) {
      const u = (i + 0.5) / c, [x, y] = k.at(u), [x1, y1] = k.at(Math.min(1, u + 1e-3)), [x0, y0] = k.at(Math.max(0, u - 1e-3))
      let tx = x1 - x0, ty = y1 - y0; const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl
      // across the band, and a layer in depth: low-discrepancy, so the band is filled evenly
      const across = (((i * 0.6180339) % 1) * 2 - 1) * k.r * 0.8, z = (((i * 0.7548777) % 1) * 2 - 1) * 0.07
      put(t, new THREE.Vector3(x - ty * across, y + tx * across, z), new THREE.Vector3(-ty * across * 0.3, tx * across * 0.3, 1).normalize(), w)
    } })
  } else {
    // The heart and the star as puffed solids: the faces as an even grid (front and back), and the
    // rim — the curved side where they meet — as bands of posters running round the outline, so the
    // sides are covered as well as the faces. Each point on the surface, its normal from the slope.
    const S = SURF[name], inside = (x, y) => Math.hypot(x, y) <= S.R(Math.atan2(y, x))
    const rrOf = (x, y) => Math.hypot(x, y) / Math.max(0.05, S.R(Math.atan2(y, x)))
    const lift = (x, y) => S.thick * Math.sqrt(Math.max(0, 1 - Math.min(1, rrOf(x, y)) ** 2.2))
    const FACE = 0.86   // the faces' grid stops here (of the way to the outline); the rim bands take over
    // The outline at a given share of the way out, as a polyline with its length.
    const outline = (rr) => { const P = []; let L = 0; for (let i = 0; i <= 720; i++) { const a = i / 720 * Math.PI * 2, r = S.R(a) * rr, p = [Math.cos(a) * r, Math.sin(a) * r]; if (P.length) L += Math.hypot(p[0] - P.at(-1)[0], p[1] - P.at(-1)[1]); P.push(p) } return { P, L } }
    // The rim's levels: heights on the side (as a share of the thickness) and how far out each is.
    const LEVELS = [0.82, 0.5, 0.16, -0.16, -0.5, -0.82].map((zf) => ({ zf, rr: Math.pow(1 - zf * zf, 1 / 2.2) }))
    const plan = (g) => {
      const face = []
      for (let y = -1.3, row = 0; y <= 1.3; y += g * 1.3, row++) for (let x = -1.3 + (row % 2) * g / 2; x <= 1.3; x += g) if (inside(x, y) && rrOf(x, y) < FACE) face.push([x, y])
      const rim = []
      LEVELS.forEach(({ zf, rr }, li) => {
        const { P, L } = outline(Math.min(0.995, rr)), count = Math.max(8, Math.round(L / g)), step = L / count
        let acc = 0, want = (li % 2) * step / 2, i = 1
        for (let c = 0; c < count; c++) {
          while (i < P.length && acc + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]) < want) { acc += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]); i++ }
          if (i >= P.length) break
          // The outline's own outward direction here (square to its edge), not the direction from the
          // middle: on a star's point those differ, and the sides of the point were taken as facing out.
          const tx = P[i][0] - P[i - 1][0], ty = P[i][1] - P[i - 1][1], tl = Math.hypot(tx, ty) || 1
          rim.push([P[i][0], P[i][1], zf, ty / tl, -tx / tl]); want += step
        }
      })
      return { face, rim }
    }
    let lo = 0.01, hi = 0.5, best = plan(0.2)
    for (let k = 0; k < 26; k++) { const g = (lo + hi) / 2, got = plan(g); if (got.face.length * 2 + got.rim.length >= n) { lo = g; best = got } else hi = g }
    const g = lo, e = 0.004, pts = []
    for (const [x, y] of best.face) { pts.push([x, y, 1]); pts.push([x, y, -1]) }
    for (const [x, y, zf, ox, oy] of best.rim) pts.push([x, y, zf, true, ox, oy])
    for (let t = 0; t < n; t++) {
      const [x, y, zs, rim, ox, oy] = pts[t % pts.length]
      const z = rim ? S.thick * zs : lift(x, y) * zs
      const dx = (lift(x + e, y) - lift(x - e, y)) / (2 * e), dy = (lift(x, y + e) - lift(x, y - e)) / (2 * e)
      const side = rim ? Math.sign(zs) || 1 : zs
      // A rim poster leans from the outline's outward direction towards the face it is nearest.
      const nn = rim ? new THREE.Vector3(ox, oy, 0).multiplyScalar(Math.sqrt(1 - zs * zs)).add(new THREE.Vector3(0, 0, zs)).normalize() : new THREE.Vector3(-dx * side, -dy * side, side).normalize()
      put(t, new THREE.Vector3(x, y, z), nn, g * 1.2)
    }
  }
  return { C, N, W }
}

export function mountPosterShape(cv, { items, shape = "sphere", mode = "facing" }) {
  const n = items.length
  const renderer = new THREE.WebGLRenderer({ canvas: cv, alpha: true, antialias: true, powerPreference: "low-power" })
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.25)); renderer.outputColorSpace = THREE.SRGBColorSpace
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(32, 1, 0.1, 50); camera.position.set(0, 0, 6)
  const group = new THREE.Group(); scene.add(group)

  // The atlas: a cell per poster, a soft colour until its picture arrives.
  const COLS = Math.ceil(Math.sqrt(n * 1.5)), ROWS = Math.ceil(n / COLS), CW = 60, CH = 90
  const atlas = document.createElement("canvas"); atlas.width = COLS * CW; atlas.height = ROWS * CH
  const ag = atlas.getContext("2d")
  // No placeholders: a poster is not drawn until its picture has come (the shape builds itself up).
  const ready = new Uint8Array(n), appear = new Float32Array(n)
  const tex = new THREE.CanvasTexture(atlas); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8
  let dirty = false
  items.forEach((it, i) => {
    if (!it.poster) return
    const img = new Image(); img.decoding = "async"
    img.onload = () => {
      const x = (i % COLS) * CW, y = Math.floor(i / COLS) * CH
      ag.drawImage(img, x, y, CW, CH)
      // A season listed on its own carries its number, as on the wall: "S2" in the corner, so two
      // posters of one show read as seasons, not the same thing twice.
      const s = items[i] && items[i].season
      if (s) {
        const label = `S${s}`
        ag.font = "800 14px Outfit, system-ui, sans-serif"
        const w = Math.ceil(ag.measureText(label).width) + 10, h = 18, bx = x + 4, by = y + CH - h - 4
        ag.fillStyle = "rgba(16, 14, 22, 0.85)"
        ag.beginPath(); ag.roundRect ? ag.roundRect(bx, by, w, h, 5) : ag.rect(bx, by, w, h); ag.fill()
        ag.fillStyle = "#fff"; ag.textBaseline = "middle"; ag.fillText(label, bx + 5, by + h / 2 + 1)
      }
      dirty = true; ready[i] = 1
    }
    img.src = it.poster
  })

  // The mesh: every poster a (K+1)² grid of vertices, its picture spread over it.
  const pos = new Float32Array(n * VP * 3), uv = new Float32Array(n * VP * 2), glowA = new Float32Array(n * VP), idx = []
  for (let t = 0; t < n; t++) {
    const u0 = (t % COLS) / COLS, top = 1 - Math.floor(t / COLS) / ROWS, cu = 1 / COLS, cr = 1 / ROWS
    for (let b = 0; b <= K; b++) for (let a = 0; a <= K; a++) uv.set([u0 + cu * (a / K), top - cr + cr * (b / K)], (t * VP + b * (K + 1) + a) * 2)
    for (let b = 0; b < K; b++) for (let a = 0; a < K; a++) { const o = t * VP + b * (K + 1) + a; idx.push(o, o + 1, o + K + 2, o, o + K + 2, o + K + 1) }
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3)); geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2)); geo.setAttribute("aGlow", new THREE.BufferAttribute(glowA, 1)); geo.setIndex(idx)
  const mat = new THREE.ShaderMaterial({
    // Drawn solid (the far side hidden behind the near, not showing through it); see-through only while
    // it fades away at the end.
    uniforms: { map: { value: tex }, uOpacity: { value: 1 }, uMidZ: { value: -6 }, uRad: { value: 1 }, uFlat: { value: 0 } }, transparent: false, depthWrite: true, side: THREE.DoubleSide,
    vertexShader: `attribute float aGlow; varying vec2 vUv; varying vec3 vView; varying float vGlow; void main() { vUv = uv; vGlow = aGlow; vec4 mv = modelViewMatrix * vec4(position, 1.0); vView = mv.xyz; gl_Position = projectionMatrix * mv; }`,
    // Lit softly from the upper left by the surface's own facing (from the view-space derivatives).
    // Darker than the pictures themselves (bright posters on the pale mesh were jarring), and darker
    // the further back: the near side at ~60%, the far side down to ~15%, so the back recedes.
    fragmentShader: `uniform sampler2D map; uniform float uOpacity; uniform float uMidZ; uniform float uRad; uniform float uFlat; varying vec2 vUv; varying vec3 vView; varying float vGlow;
      void main() {
        vec3 nrm = normalize(cross(dFdx(vView), dFdy(vView)));
        float lit = 0.78 + 0.3 * abs(dot(nrm, normalize(vec3(-0.45, 0.6, 0.65))));
        // 0 at the nearest point, 0.5 at the middle's depth, 1 at the back.
        float back = clamp((uMidZ - vView.z) / (2.0 * uRad) + 0.5, 0.0, 1.0);
        // A flat shape (the smiley) sits at the middle depth: shaded as a face turned to the viewer.
        back = mix(back, max(0.0, back - 0.5) * 0.6, uFlat);
        float shade = mix(0.55, 0.03, smoothstep(0.02, 0.62, back));
        vec4 c = texture2D(map, vUv);
        // A poster being taken out lights up (full brightness, a warm edge of Roki orange) as it leaves.
        vec3 col = mix(c.rgb * lit * shade, c.rgb * 1.1 + vec3(0.16, 0.07, 0.0), vGlow);
        gl_FragColor = vec4(col, uOpacity);
        #include <colorspace_fragment>
      }`,
  })
  const mesh = new THREE.Mesh(geo, mat); mesh.frustumCulled = false; group.add(mesh)

  // Where every vertex is (cur), the shape it is going to, and the posters taken off.
  const cache = {}, get = (name) => (cache[name] ||= layout(name, n))
  let curName = shape === "cycle" ? "sphere" : shape, cycling = shape === "cycle", cycleAt = 0
  let cur = get(curName).slice(), from = null, to = null, morphT = 1
  const alive = new Uint8Array(n).fill(1), gone = new Float32Array(n)
  let left = n, opacityT = 1
  const facing = mode === "facing"
  const fcache = {}, fget = (name) => (fcache[name] ||= facingLayout(name, n))
  let F = facing ? (() => { const L = fget(curName); return { C: L.C.slice(), N: L.N.slice(), W: L.W.slice() } })() : null, Ffrom = null, Fto = null
  function go(name) {
    if (facing) { Ffrom = { C: F.C.slice(), N: F.N.slice(), W: F.W.slice() }; Fto = fget(name) } else { from = cur.slice(); to = get(name) }
    morphT = 0; curName = name
  }
  // v2: the posters as flat cards square to the screen, at their surface points, each sized by how much
  // the surface there faces the viewer (full in the middle, down to a quarter at the rim), so the
  // outline stays crisp.
  const camL = new THREE.Vector3(), rgtL = new THREE.Vector3(), upL = new THREE.Vector3(), inv = new THREE.Matrix4(), tv = new THREE.Vector3()
  function billboards() {
    group.updateMatrixWorld(); inv.copy(group.matrixWorld).invert()
    camL.copy(camera.position).applyMatrix4(inv)
    rgtL.set(1, 0, 0).transformDirection(camera.matrixWorld).transformDirection(inv)
    upL.set(0, 1, 0).transformDirection(camera.matrixWorld).transformDirection(inv)
    for (let t = 0; t < n; t++) {
      const cx = F.C[t * 3], cy = F.C[t * 3 + 1], cz = F.C[t * 3 + 2]
      tv.set(camL.x - cx, camL.y - cy, camL.z - cz).normalize()
      const f = F.N[t * 3] * tv.x + F.N[t * 3 + 1] * tv.y + F.N[t * 3 + 2] * tv.z
      // Big in the body of the shape, fine at its outline (alex: the outline drawn by small pieces, the
      // middle by large readable posters): 1.35× where it faces the viewer, down to 0.14× at the edge.
      const k = Math.min(1, Math.max(0, (f - 0.08) / 0.84)), sz = 0.14 + 1.21 * Math.pow(k * k * (3 - 2 * k), 1.35)
      const w = F.W[t] * sz * 0.5, h = w * 1.5, o = t * VP * 3
      for (let b = 0; b <= K; b++) for (let a = 0; a <= K; a++) {
        const sx = (a / K) * 2 - 1, sy = (b / K) * 2 - 1, j = o + (b * (K + 1) + a) * 3
        cur[j] = cx + rgtL.x * w * sx + upL.x * h * sy; cur[j + 1] = cy + rgtL.y * w * sx + upL.y * h * sy; cur[j + 2] = cz + rgtL.z * w * sx + upL.z * h * sy
      }
    }
  }
  const center = (t, arr) => {
    let x = 0, y = 0, z = 0; const o = t * VP * 3
    for (let i = 0; i < VP; i++) { x += arr[o + i * 3]; y += arr[o + i * 3 + 1]; z += arr[o + i * 3 + 2] }
    return [x / VP, y / VP, z / VP]
  }
  // pos = cur, with each poster being taken off shrunk to its middle.
  function write() {
    pos.set(cur)
    for (let t = 0; t < n; t++) {
      const g = gone[t], glow = g > 0 && g < 1 ? Math.sin(Math.min(1, g * 1.6) * Math.PI) : 0
      for (let i = 0; i < VP; i++) glowA[t * VP + i] = glow
      if (!g && appear[t] >= 1) continue
      // Leaving: it swells a little and is pushed out from the surface first, then shrinks away.
      const a = appear[t], c = center(t, cur), grow = 1 + 0.45 * Math.sin(Math.min(1, g * 1.4) * Math.PI)
      const k = (1 - Math.pow(g, 3)) * grow * a * a * (3 - 2 * a), o = t * VP * 3
      const len = Math.hypot(c[0], c[1], c[2]) || 1, push = 0.28 * Math.sin(Math.min(1, g) * Math.PI / 2)
      const off = [c[0] / len * push, c[1] / len * push, c[2] / len * push]
      for (let i = 0; i < VP; i++) for (let d = 0; d < 3; d++) pos[o + i * 3 + d] = c[d] + off[d] + (cur[o + i * 3 + d] - c[d]) * k
    }
    geo.attributes.aGlow.needsUpdate = true
    geo.attributes.position.needsUpdate = true
  }
  if (facing) billboards()
  write()

  let centerF = 0.36, centerT = 0.36, visH = 1, visW = 1
  // Across: its middle as a fraction of the width, and how wide it may be (CSS px, or none).
  let xF = 0.5, xT = 0.5, maxPx = Infinity, maxPxT = Infinity
  function size() {
    const r = cv.getBoundingClientRect(), w = Math.max(1, r.width), h = Math.max(1, r.height)
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix()
    visH = 2 * camera.position.z * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)); visW = visH * camera.aspect
  }
  size(); const ro = new ResizeObserver(size); ro.observe(cv)

  let raf = 0, last = performance.now(), t0 = last, live = true, paused = false, spin = 1, turn = 0
  // Drawn only when something moves: the turn, a morph, a poster leaving, its place easing, a fade.
  let lastKey = ""
  const ease = (x) => x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2
  function frame(now) {
    if (!live) return
    raf = requestAnimationFrame(frame)
    if (document.hidden) { last = now; return }
    // Thirty frames a second is plenty for a slow turn, and halves what the glass over it redraws.
    if (now - last < 31) return
    const dt = Math.min(0.08, (now - last) / 1000); last = now
    if (dirty) { tex.needsUpdate = true; dirty = false; dirtyDrawn = true }
    if (cycling && now - t0 > 10000 + cycleAt) { cycleAt = now - t0; const names = ["sphere", "heart", "ring", "star", "smiley"]; go(names[(names.indexOf(curName) + 1) % names.length]) }
    let changed = false
    if (facing && morphT < 1) {
      morphT = Math.min(1, morphT + dt / 2.2)
      for (let t = 0; t < n; t++) {
        const d = (t / n) * 0.45, k = ease(Math.min(1, Math.max(0, (morphT - d) / (1 - 0.45))))
        for (let c = 0; c < 3; c++) { F.C[t * 3 + c] = Ffrom.C[t * 3 + c] + (Fto.C[t * 3 + c] - Ffrom.C[t * 3 + c]) * k; F.N[t * 3 + c] = Ffrom.N[t * 3 + c] + (Fto.N[t * 3 + c] - Ffrom.N[t * 3 + c]) * k }
        F.W[t] = Ffrom.W[t] + (Fto.W[t] - Ffrom.W[t]) * k
      }
    } else if (morphT < 1) {
      morphT = Math.min(1, morphT + dt / 2.2)
      // A wave across the posters: each a little later than the one before, so it reassembles.
      for (let t = 0; t < n; t++) {
        const d = (t / n) * 0.45, k = ease(Math.min(1, Math.max(0, (morphT - d) / (1 - 0.45)))), o = t * VP * 3
        for (let i = 0; i < VP * 3; i++) cur[o + i] = from[o + i] + (to[o + i] - from[o + i]) * k
      }
      changed = true
    }
    for (let t = 0; t < n; t++) if (!alive[t] && gone[t] < 1) { gone[t] = Math.min(1, gone[t] + dt * 1.7); changed = true }
    // A poster whose picture has come grows into its place (a third of a second).
    for (let t = 0; t < n; t++) if (ready[t] && appear[t] < 1) { appear[t] = Math.min(1, appear[t] + dt * 3); changed = true }
    // Held still while the page scrolls if asked (`pause`), picking up smoothly after.
    spin += ((paused ? 0 : 1) - spin) * Math.min(1, dt * (paused ? 12 : 2))
    turn += dt * spin
    // Rocking, not spinning: about 40° each way and back (≈26s a swing), so a flat figure (the heart,
    // the star) is never seen side-on; a little nod up and down with it.
    group.rotation.y = Math.sin(turn * 0.24) * 0.7; group.rotation.x = Math.sin(turn * 0.17 + 1) * 0.1
    // Always in the middle of its canvas at its full size: where it stands on the page and how big it
    // looks are the canvas's own transform, moved by the page (a glide with no redraw of the scene).
    group.scale.setScalar(Math.min(visH * 0.3, visW * 0.38))
    group.position.set(0, 0, 0)
    if (facing) { billboards(); write() } else if (changed) write()
    const sc = group.scale.x
    // Where the shape's middle is from the camera, and how deep it is: the shading's front and back.
    mat.uniforms.uMidZ.value = group.position.z - camera.position.z
    { const want = curName === "smiley" ? 1 : 0, f = mat.uniforms.uFlat; if (Math.abs(want - f.value) > 0.001) { f.value += (want - f.value) * 0.08 } }
    mat.uniforms.uRad.value = sc * 1.05
    mat.uniforms.uOpacity.value += (opacityT - mat.uniforms.uOpacity.value) * Math.min(1, dt * 3)
    const see = mat.uniforms.uOpacity.value < 0.995
    if (see !== mat.transparent) { mat.transparent = see; mat.needsUpdate = true }
    const key = [group.rotation.y.toFixed(4), group.position.x.toFixed(3), group.position.y.toFixed(3), group.scale.x.toFixed(3), mat.uniforms.uOpacity.value.toFixed(3), morphT, changed, dirtyDrawn].join("|")
    dirtyDrawn = false
    if (key === lastKey) return
    lastKey = key
    renderer.render(scene, camera)
  }
  let dirtyDrawn = false
  raf = requestAnimationFrame(frame)

  const V = (arr, i) => new THREE.Vector3(arr[i], arr[i + 1], arr[i + 2]).applyMatrix4(group.matrixWorld)
  return {
    setShape(name) { cycling = name === "cycle"; if (cycling) { cycleAt = performance.now() - t0; name = "sphere" } if (name !== curName) go(name) },
    setCenter(frac) { centerT = frac },
    // Held still (the page is scrolling) or turning.
    pause(on) { paused = !!on },
    // Where across, and how wide at most (null: no limit).
    setAcross(frac, widthPx = null) { xT = frac; maxPxT = widthPx == null ? Infinity : widthPx },
    // Takes poster i off; where it was on screen (CSS px) and how big, or null if it was already off.
    pull(i) {
      if (i == null || i < 0 || i >= n || !alive[i]) return null
      alive[i] = 0; left--
      group.updateMatrixWorld()
      const o = i * VP * 3, c = center(i, cur), cw = new THREE.Vector3(...c).applyMatrix4(group.matrixWorld)
      const r = cv.getBoundingClientRect(), px = (v) => { const p = v.clone().project(camera); return [r.left + (p.x + 1) / 2 * r.width, r.top + (1 - p.y) / 2 * r.height] }
      const [x, y] = px(cw), [ax, ay] = px(V(cur, o)), [bx, by] = px(V(cur, o + K * 3))
      const w = Math.max(6, Math.hypot(bx - ax, by - ay))
      return { x, y, w, h: w * 1.5 }
    },
    remaining: () => left,
    fade(on = false) { opacityT = on ? 1 : 0 },
    destroy() { live = false; cancelAnimationFrame(raf); ro.disconnect(); renderer.dispose(); geo.dispose(); mat.dispose(); tex.dispose() },
  }
}
