// A shape made of posters (after the reel the user sent: a sphere, heart, ring, star of hundreds of
// tiles, turning, morphing): every poster one quad of a single mesh, their pictures packed into one
// atlas, so it is one draw call however many there are. `pull(i)` takes a tile out and says where it
// was on screen, so the page can fly the poster from there to its place.
//
// mountPosterShape(canvas, { items: [{ poster }], shape }) →
//   { setShape(name), setCenter(frac), pull(i) → {x, y, w, h} | null, remaining(), fade(), destroy() }
import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js"

// One shape, the person's choice; "cycle" (Mix) changes it every ten seconds for whoever likes that.
export const SHAPES = [["sphere", "Sphere"], ["heart", "Heart"], ["ring", "Ring"], ["star", "Star"], ["cycle", "Mix"]]

// ── the shapes: a centre and an outward normal per tile, in a unit-ish box ──────────────────────
function sphere(n) {
  const P = [], N = [], ga = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < n; i++) {
    const y = 1 - (i + 0.5) / n * 2, r = Math.sqrt(1 - y * y), a = i * ga
    const p = new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r); P.push(p); N.push(p.clone())
  }
  return { P, N, w: Math.sqrt(4 * Math.PI / n / 1.5) * 1.18 }
}
function ring(n) {
  const P = [], N = [], R = 0.78, r = 0.3, ga = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < n; i++) {
    const u = (i / n) * Math.PI * 2 * 1, v = i * ga * 7.0
    const c = new THREE.Vector3(Math.cos(u) * R, Math.sin(u) * R, 0)
    const out = new THREE.Vector3(Math.cos(u) * Math.cos(v), Math.sin(u) * Math.cos(v), Math.sin(v))
    P.push(c.clone().addScaledVector(out, r)); N.push(out)
  }
  return { P, N, w: Math.sqrt((4 * Math.PI * Math.PI * R * r) / n / 1.5) * 1.2 }
}
// A flat figure given by an inside test, filled on two faces (front and back), a little puffed.
function filled(n, inside, puff = 0.16) {
  const per = Math.ceil(n / 2)
  let lo = 0.01, hi = 0.5, pts = []
  for (let k = 0; k < 24; k++) {
    const g = (lo + hi) / 2, got = []
    for (let y = -1.1; y <= 1.1; y += g) for (let x = -1.1; x <= 1.1; x += g * 0.68) if (inside(x, y)) got.push([x, y])
    if (got.length > per) lo = g; else hi = g
    if (got.length >= per) pts = got
  }
  const g = lo, P = [], N = []
  for (let side = 0; side < 2 && P.length < n; side++) for (const [x, y] of pts) {
    if (P.length >= n) break
    const ox = side ? g * 0.34 : 0, d = Math.hypot(x, y), z = (side ? -1 : 1) * puff * Math.max(0.25, 1 - d * 0.7)
    P.push(new THREE.Vector3(x + ox, y + (side ? g * 0.5 : 0), z))
    // Facing out of its face, tipped a little — the collage look.
    N.push(new THREE.Vector3((Math.random() - 0.5) * 0.35, (Math.random() - 0.5) * 0.35, side ? -1 : 1).normalize())
  }
  while (P.length < n) { P.push(P[P.length % pts.length].clone()); N.push(N[N.length % pts.length].clone()) }
  return { P, N, w: g * 0.66 }
}
const heart = (n) => filled(n, (x, y) => { const X = x * 1.15, Y = y * 1.15 + 0.15; return Math.pow(X * X + Y * Y - 1, 3) - X * X * Y * Y * Y <= 0 })
const star = (n) => filled(n, (x, y) => {
  // A five-pointed star: inside when within the radius at that angle.
  const a = Math.atan2(y, x) + Math.PI / 2, k = ((a % (Math.PI * 2 / 5)) + Math.PI * 2 / 5) % (Math.PI * 2 / 5) / (Math.PI * 2 / 5)
  const rOut = 1.05, rIn = 0.45, t = Math.abs(k - 0.5) * 2, r = rIn + (rOut - rIn) * t
  return Math.hypot(x, y) <= r * (1 - (1 - t) * 0.05)
})
const MAKE = { sphere, ring, heart, star }

export function mountPosterShape(cv, { items, shape = "sphere" }) {
  const n = items.length
  const renderer = new THREE.WebGLRenderer({ canvas: cv, alpha: true, antialias: true, powerPreference: "low-power" })
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.75)); renderer.outputColorSpace = THREE.SRGBColorSpace
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(32, 1, 0.1, 50); camera.position.set(0, 0, 6)
  const group = new THREE.Group(); scene.add(group)

  // The atlas: a cell per poster, a soft colour until its picture arrives.
  const COLS = Math.ceil(Math.sqrt(n * 1.5)), ROWS = Math.ceil(n / COLS), CW = 60, CH = 90
  const atlas = document.createElement("canvas"); atlas.width = COLS * CW; atlas.height = ROWS * CH
  const ag = atlas.getContext("2d")
  for (let i = 0; i < n; i++) { ag.fillStyle = `hsl(${(i * 47) % 360} 30% 78%)`; ag.fillRect((i % COLS) * CW, Math.floor(i / COLS) * CH, CW, CH) }
  const tex = new THREE.CanvasTexture(atlas); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4
  let dirty = false
  items.forEach((it, i) => {
    if (!it.poster) return
    const img = new Image(); img.decoding = "async"
    img.onload = () => { ag.drawImage(img, (i % COLS) * CW, Math.floor(i / COLS) * CH, CW, CH); dirty = true }
    img.src = it.poster
  })

  // One mesh: 4 corners a tile, its own place in the atlas, an alpha to take it out with.
  const pos = new Float32Array(n * 12), uv = new Float32Array(n * 8), alpha = new Float32Array(n * 4).fill(1), idx = []
  for (let i = 0; i < n; i++) {
    const u0 = (i % COLS) / COLS, v0 = 1 - Math.floor(i / COLS) / ROWS, u1 = u0 + 1 / COLS, v1 = v0 - 1 / ROWS
    uv.set([u0, v1, u1, v1, u1, v0, u0, v0], i * 8)
    const b = i * 4; idx.push(b, b + 1, b + 2, b, b + 2, b + 3)
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3)); geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2)); geo.setAttribute("aAlpha", new THREE.BufferAttribute(alpha, 1)); geo.setIndex(idx)
  const mat = new THREE.ShaderMaterial({
    uniforms: { map: { value: tex }, uOpacity: { value: 1 } }, transparent: true, side: THREE.DoubleSide, depthWrite: true,
    vertexShader: `attribute float aAlpha; varying vec2 vUv; varying float vA; void main() { vUv = uv; vA = aAlpha; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `uniform sampler2D map; uniform float uOpacity; varying vec2 vUv; varying float vA;
      void main() {
        vec4 c = texture2D(map, vUv); if (!gl_FrontFacing) c.rgb *= 0.55;
        float a = vA * uOpacity; if (a < 0.02) discard;
        gl_FragColor = vec4(c.rgb, a);
        #include <colorspace_fragment>
      }`,
  })
  const mesh = new THREE.Mesh(geo, mat); mesh.frustumCulled = false; group.add(mesh)

  // Where each tile is (C, Nn, size), where it is going, and whether it is still there.
  let C = Array.from({ length: n }, () => new THREE.Vector3()), Nn = Array.from({ length: n }, () => new THREE.Vector3(0, 0, 1)), W = 0.1
  let from = null, to = null, fromW = 0.1, toW = 0.1, morphT = 1
  const alive = new Uint8Array(n).fill(1), gone = new Float32Array(n)   // gone: 0 → 1 as a tile leaves
  let left = n, cur = shape === "cycle" ? "sphere" : shape, cycling = shape === "cycle", cycleAt = 0, opacityT = 1
  const order = Array.from({ length: n }, (_, i) => i).sort(() => Math.random() - 0.5)
  function target(name) { const t = MAKE[name](n); return { P: order.map((j) => t.P[j]), N: order.map((j) => t.N[j]), w: t.w } }
  function go(name, now = false) {
    const t = target(name)
    if (now) { C = t.P.map((p) => p.clone()); Nn = t.N.map((v) => v.clone()); W = t.w; morphT = 1; write(); return }
    from = { P: C.map((p) => p.clone()), N: Nn.map((v) => v.clone()) }; to = t; fromW = W; toW = t.w; morphT = 0
  }
  const up = new THREE.Vector3(0, 1, 0), right = new THREE.Vector3(), upv = new THREE.Vector3()
  // Every poster turned to the viewer (alex: flat on the surface, the ones at the edge went edge-on
  // and vanished): its face points at the camera, worked out in the turning group's own space each
  // frame, with a little of the surface's lean kept so the shape still reads; upright by the camera's up.
  const camL = new THREE.Vector3(), upL = new THREE.Vector3(), face = new THREE.Vector3(), inv = new THREE.Matrix4()
  function write() {
    group.updateMatrixWorld(); inv.copy(group.matrixWorld).invert()
    camL.copy(camera.position).applyMatrix4(inv)
    upL.copy(camera.up).transformDirection(inv)
    for (let i = 0; i < n; i++) {
      const c = C[i], nn = Nn[i], k = 1 - gone[i]
      face.subVectors(camL, c).normalize().multiplyScalar(0.88).addScaledVector(nn, 0.12).normalize()
      right.crossVectors(upL, face); if (right.lengthSq() < 1e-6) right.set(1, 0, 0); right.normalize(); upv.crossVectors(face, right)
      const w = W * 0.5 * k, h = W * 0.75 * k, o = i * 12
      for (const [j, sx, sy] of [[0, -1, -1], [1, 1, -1], [2, 1, 1], [3, -1, 1]]) {
        pos[o + j * 3] = c.x + right.x * w * sx + upv.x * h * sy
        pos[o + j * 3 + 1] = c.y + right.y * w * sx + upv.y * h * sy
        pos[o + j * 3 + 2] = c.z + right.z * w * sx + upv.z * h * sy
        alpha[i * 4 + j] = k
      }
    }
    geo.attributes.position.needsUpdate = true; geo.attributes.aAlpha.needsUpdate = true
  }
  go(cur, true)

  // The view: the shape's middle at `center` (a fraction of the screen's height), sized to the screen.
  let center = 0.36, centerT = 0.36, visH = 1, visW = 1
  function size() {
    const r = cv.getBoundingClientRect(), w = Math.max(1, r.width), h = Math.max(1, r.height)
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix()
    visH = 2 * camera.position.z * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)); visW = visH * camera.aspect
  }
  size(); const ro = new ResizeObserver(size); ro.observe(cv)

  let raf = 0, last = performance.now(), t0 = last, live = true
  const ease = (x) => x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2
  function frame(now) {
    if (!live) return
    raf = requestAnimationFrame(frame)
    if (document.hidden) { last = now; return }
    const dt = Math.min(0.05, (now - last) / 1000); last = now
    if (dirty) { tex.needsUpdate = true; dirty = false }
    // Cycling: a new shape every ten seconds, as in the reel.
    if (cycling && now - t0 > 10000 + cycleAt) { cycleAt = now - t0; const names = ["sphere", "heart", "ring", "star"]; cur = names[(names.indexOf(cur) + 1) % names.length]; go(cur) }
    let changed = false
    if (morphT < 1) {
      morphT = Math.min(1, morphT + dt / 2.2)
      for (let i = 0; i < n; i++) {
        // A wave: each tile a little later than the last, so the shape reassembles rather than snaps.
        const d = (i / n) * 0.45, k = ease(Math.min(1, Math.max(0, (morphT - d) / (1 - 0.45))))
        C[i].lerpVectors(from.P[i], to.P[i], k); Nn[i].lerpVectors(from.N[i], to.N[i], k).normalize()
      }
      W = fromW + (toW - fromW) * ease(morphT); changed = true
    }
    for (let i = 0; i < n; i++) if (!alive[i] && gone[i] < 1) { gone[i] = Math.min(1, gone[i] + dt * 7); changed = true }
    void changed
    // Turning; the middle easing to where the page wants it; the size to the screen.
    group.rotation.y += dt * 0.22; group.rotation.x = Math.sin(now / 5200) * 0.18
    center += (centerT - center) * Math.min(1, dt * 4)
    const s = Math.min(visH * 0.3, visW * 0.38); group.scale.setScalar(s)
    group.position.set(0, (0.5 - center) * visH, 0)
    mat.uniforms.uOpacity.value += (opacityT - mat.uniforms.uOpacity.value) * Math.min(1, dt * 3)
    write()
    renderer.render(scene, camera)
  }
  raf = requestAnimationFrame(frame)

  const v = new THREE.Vector3()
  return {
    setShape(name) { cycling = name === "cycle"; if (cycling) { cycleAt = performance.now() - t0; name = "sphere" } cur = name; go(name) },
    setCenter(frac) { centerT = frac },
    // Takes tile i out; where it was on screen (CSS px) and how big, or null if it was already gone.
    pull(i) {
      if (i == null || i < 0 || i >= n || !alive[i]) return null
      alive[i] = 0; left--
      group.updateMatrixWorld(); v.copy(C[i]).applyMatrix4(group.matrixWorld)
      const p = v.clone().project(camera), r = cv.getBoundingClientRect()
      const pxPerUnit = r.height / visH * (camera.position.z / (camera.position.z - v.z))
      const w = W * group.scale.x * pxPerUnit
      return { x: r.left + (p.x + 1) / 2 * r.width, y: r.top + (1 - p.y) / 2 * r.height, w, h: w * 1.5 }
    },
    remaining: () => left,
    fade(on = false) { opacityT = on ? 1 : 0 },
    destroy() { live = false; cancelAnimationFrame(raf); ro.disconnect(); renderer.dispose(); geo.dispose(); mat.dispose(); tex.dispose() },
  }
}
