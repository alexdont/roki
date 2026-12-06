// The profile's board (ProfileLive `#board`; the profile lab's design, /lab/profile-new.html, made real):
//
// - the name drawn in dithered pixels on a frosted card (`profile_namefx.js`), lit orange under the pointer;
// - the favourites as one panel: every favourite shuffled in a row that drifts to its end and back,
//   the shelves as stacks under it that swap the row (the same stack again: the mix);
// - the watched wall, month by month as the page comes to it (`wall_page` asks the server for the
//   history a page at a time);
// - the shape the watched posters make behind the page (`/vendor/poster-shape.js`, three.js, loaded
//   only here; the owner's choice, `data-shape`), moved and sized by a spring as a picture, and each
//   wall tile taken out of it — the poster flies from its spot in the shape into its place.
//
// What the server drew stays the server's; everything this adds lives in `phx-update="ignore"` slots.
import { mountNameFx } from "./profile_namefx"

const SHAPE_URL = "/vendor/poster-shape.js" // a name in a variable: the bundler leaves it alone
const KINDS = [["movie", "Movies", "#ff6a13"], ["tv", "Shows", "#3b82f6"], ["anime", "Anime", "#d946ef"], ["manga", "Manga", "#22c55e"]]
// "2nd", "3rd", "11th" — a rewatch's how-many-th watch.
const nth = (n) => n + (Math.floor(n / 10) % 10 === 1 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th"))
// How much of a title was seen, when not all of it: "2/10 ep", "1/3 seasons", "On hold". Nothing
// for something finished or caught up (every episode out watched).
const partOf = (t) => {
  const m = /(\d+)\s*\/\s*(\d+)\s*(episode|season)/.exec(t.note || "")
  if (m && +m[1] < +m[2]) return m[3] === "episode" ? `${m[1]}/${m[2]} ep` : `${m[1]}/${m[2]} seasons`
  if (t.status === "on_hold") return "On hold"
  if (t.status === "progress") return m ? null : "Started"
  return null
}
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches
const gl = (() => { let v; return () => (v ??= (() => { try { const c = document.createElement("canvas"); return !!(c.getContext("webgl2") || c.getContext("webgl")) } catch { return false } })()) })()

export const ProfileBoard = {
  mounted() {
    this.alive = true
    this.cleanups = []
    this.mountName()
    this.drawFavs()
    this.startWall()
    this.handleEvent("pb:shape", ({ shape }) => this.setShape(shape))
    // Arranging the floating pieces (the owner, from Edit profile): dragged, dropped, saved.
    this.handleEvent("pb:arrange", ({ on }) => {
      this.arranging = on
      const layer = this.el.querySelector("#pb-loose"); if (!layer) return
      layer.classList.toggle("pb-arrange", on)
      if (on) layer.scrollIntoView?.({ block: "nearest" })
    })
    this.arrangeSetup()
    // The owner's look, applied as it is picked (the server sends it back saved).
    this.handleEvent("pb:look", (look) => {
      const fx = look.namefx, ground = look.nameground
      this.showFx?.(fx)
      this.nameFx?.set({ fx: fx === "none" ? null : fx, ground, ink: this.ink() })
      requestAnimationFrame(() => this.nameSize?.())
    })
    this.alive2()
    this.decorSig = null; this.drawDecor()
    this.veilSetup()
  },
  updated() {
    // The favourites may have changed (a shelf edited); the name's colour follows the theme.
    const sig = this.el.dataset.favorites
    if (sig !== this.favSig) this.drawFavs()
    if (this.el.dataset.decor !== this.decorSig) this.drawDecor()
    this.liveScan()
    this.nameFx?.set({ ink: this.ink() })
  },
  destroyed() {
    this.alive = false
    for (const f of this.cleanups) try { f() } catch {}
    this.nameFx?.destroy(); this.shape?.destroy()
  },

  ink() { return getComputedStyle(this.el).getPropertyValue("--pb-ink").trim() || "#111" },


  // ════ alive: pick up and throw, tilt and glare, the cluster's lean, counting up, dealing in,
  //      the cards that turn over ═══════════════════════════════════════════════════════════════
  alive2() {
    this.fine = matchMedia("(pointer: fine)").matches
    this.springs = new Set()
    this.liveScan()
    // The cluster leans towards the pointer, nearer things more.
    const onMove = (e) => {
      if (e.pointerType !== "mouse" || calm()) return
      const cl = this.el.querySelector(".pb-cluster"); if (!cl) return
      const r = cl.getBoundingClientRect(), x = (e.clientX - (r.left + r.width / 2)) / innerWidth, y = (e.clientY - (r.top + r.height / 2)) / innerHeight
      for (const el of cl.children) { const z = { "pb-banner": 0.3, "pb-avg": 0.9, "pb-hours": 0.7, "pb-titles": 0.6, "pb-eps": 0.8 }[el.classList[0]] ?? 0.5
        el.style.setProperty("--lx", `${(x * 30 * z).toFixed(1)}px`); el.style.setProperty("--ly", `${(y * 22 * z).toFixed(1)}px`) }
    }
    addEventListener("pointermove", onMove, { passive: true })
    this.cleanups.push(() => removeEventListener("pointermove", onMove))
    // Numbers count up the first time they are seen.
    const nums = [...this.el.querySelectorAll(".pb-hours b, .pb-titles b, .pb-eps b, .pb-rated")]
    const io = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { io.unobserve(e.target); countUp(e.target) } }, { threshold: 0.4 })
    for (const n of nums) io.observe(n)
    this.cleanups.push(() => io.disconnect())
    // The cards that turn over.
    this.flips()
  },
  // Everything that lives: the cluster's pieces, the name, the two cards, the floating things.
  liveScan() {
    if (calm()) return
    for (const el of this.el.querySelectorAll(".pb-cluster > *, #pb-namefx, .pb-rate, .pb-world, #pb-loose > *")) {
      if (el._live) continue
      el._live = true; el.classList.add("pb-live")
      if (el.matches(".pb-cluster > *, #pb-namefx, #pb-loose > *")) this.grabbable(el)
      if (this.fine) this.tilt(el)
    }
  },
  // A 3D tip towards the pointer and a glare that follows it (a mouse; a finger has no hover).
  tilt(el) {
    el.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "mouse" || el.classList.contains("pb-held")) return
      const r = el.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height, k = r.width > 300 ? 0.35 : 1
      el.style.setProperty("--ry", `${((x - 0.5) * 14 * k).toFixed(2)}deg`); el.style.setProperty("--rx", `${((0.5 - y) * 12 * k).toFixed(2)}deg`)
      el.style.setProperty("--mx", `${(x * 100).toFixed(1)}%`); el.style.setProperty("--my", `${(y * 100).toFixed(1)}%`)
    })
    el.addEventListener("pointerleave", () => { el.style.setProperty("--rx", "0deg"); el.style.setProperty("--ry", "0deg") })
  },
  // Pick it up, throw it: it springs home. A mouse anywhere; a finger on the small ones only (the
  // big ones let the page scroll).
  grabbable(el) {
    const small = el.matches(".pb-avg, .pb-eps, .pb-logo, #pb-namefx")
    el.classList.add("pb-grab"); if (small) el.style.touchAction = "none"
    const st = { x: 0, y: 0, vx: 0, vy: 0, el }
    el.addEventListener("pointerdown", (e) => {
      if ((e.pointerType !== "mouse" && !small) || e.button) return
      if (this.arranging && el.closest("#pb-loose")) return
      e.preventDefault(); el.setPointerCapture(e.pointerId)
      const start = { x: e.clientX - st.x, y: e.clientY - st.y }, last = { x: e.clientX, y: e.clientY, t: performance.now() }
      let dist = 0, queued = false, sw = 0
      el.classList.add("pb-held"); el.style.setProperty("--lift", "1.06"); this.springs.delete(st)
      const write = () => { queued = false; sw += (Math.max(-12, Math.min(12, st.vx * 0.8)) - sw) * 0.35
        el.style.setProperty("--gx", `${st.x.toFixed(1)}px`); el.style.setProperty("--gy", `${st.y.toFixed(1)}px`); el.style.setProperty("--sw", `${sw.toFixed(2)}deg`) }
      const move = (ev) => {
        st.x = ev.clientX - start.x; st.y = ev.clientY - start.y; dist = Math.max(dist, Math.hypot(st.x, st.y))
        const now = performance.now(), dt = Math.max(8, now - last.t)
        st.vx = st.vx * 0.5 + ((ev.clientX - last.x) / dt * 16) * 0.5; st.vy = st.vy * 0.5 + ((ev.clientY - last.y) / dt * 16) * 0.5; last.x = ev.clientX; last.y = ev.clientY; last.t = now
        if (!queued) { queued = true; requestAnimationFrame(write) }
      }
      const up = () => {
        el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up)
        el.classList.remove("pb-held"); el.style.setProperty("--lift", "1"); el._dragged = dist > 6
        this.springs.add(st); this.kickSprings()
      }
      el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up)
    })
    el.addEventListener("click", (e) => { if (el._dragged) { e.stopPropagation(); e.preventDefault(); el._dragged = false } }, true)
  },
  kickSprings() {
    if (this.springing2) return
    this.springing2 = true
    const tick = () => {
      let busy = false
      for (const st of this.springs) {
        st.vx += -st.x * 0.12; st.vy += -st.y * 0.12; st.vx *= 0.78; st.vy *= 0.78; st.x += st.vx; st.y += st.vy
        st.el.style.setProperty("--gx", `${st.x.toFixed(1)}px`); st.el.style.setProperty("--gy", `${st.y.toFixed(1)}px`); st.el.style.setProperty("--sw", `${(st.vx * 0.6).toFixed(2)}deg`)
        if (Math.abs(st.x) + Math.abs(st.y) + Math.abs(st.vx) + Math.abs(st.vy) < 0.3) { this.springs.delete(st); for (const v of ["--gx", "--gy"]) st.el.style.setProperty(v, "0px"); st.el.style.setProperty("--sw", "0deg") } else busy = true
      }
      if (busy && this.alive) requestAnimationFrame(tick); else this.springing2 = false
    }
    requestAnimationFrame(tick)
  },
  // The 7.3 disc shows each kind's average in turn; the hours card, other ways of saying it.
  flips() {
    const flip = (el, draw) => { if (el._dragged) return; el.animate([{ transform: "perspective(600px) rotateY(0deg)" }, { transform: "perspective(600px) rotateY(90deg)", offset: 0.5 }, { transform: "perspective(600px) rotateY(0deg)" }], { duration: 500, easing: "ease", composite: "add" }); setTimeout(draw, 250) }
    this.el.addEventListener("click", (e) => {
      const avg = e.target.closest(".pb-avg")
      if (avg) {
        let A = []; try { A = JSON.parse(this.el.dataset.avgs || "[]") } catch {}
        if (A.length < 2) return
        this.ai = ((this.ai ?? 0) + 1) % A.length
        return flip(avg, () => { const [v, l] = A[this.ai]; avg.querySelector("b").textContent = v; avg.querySelector(".pb-mono").textContent = l })
      }
      const hrs = e.target.closest(".pb-hours")
      if (hrs) {
        const H = +this.el.dataset.hours, E = +this.el.dataset.episodes, Fm = +this.el.dataset.films
        if (!H) return
        const t = (n) => Math.round(n).toLocaleString("en-US")
        const facts = [null, `${t(H / 24)} whole days — ${(H / 24 / 365).toFixed(2)} years of watching`, `≈ ${t(H / 2)} films of two hours`, E ? `${t(E)} episodes${Fm ? `, ${t(Fm)} films` : ""}` : null].filter((x, i) => i === 0 || x)
        this.hi = ((this.hi ?? 0) + 1) % facts.length
        this.hoursHTML ??= hrs.innerHTML
        // The card keeps the size it has with the hours on it, whatever it turns over to.
        hrs.style.height ||= `${hrs.offsetHeight}px`
        return flip(hrs, () => { hrs.innerHTML = facts[this.hi] ? `<div class="pb-mono">hours watched · ${t(H)}</div><div class="pb-facts">${esc(facts[this.hi])}</div><span>tap for more</span>` : this.hoursHTML })
      }
    })
  },

  // ════ what floats between the sections ════════════════════════════════════════════════════════
  drawDecor() {
    this.decorSig = this.el.dataset.decor
    const layer = this.el.querySelector("#pb-loose"); if (!layer) return
    let D = []; try { D = JSON.parse(this.decorSig || "[]") } catch {}
    if (!D.length || calm()) { layer.innerHTML = ""; return }
    const rnd = seeded(7), logos = D.filter((d) => d.logo), scenes = D.filter((d) => d.scene)
    const pieces = []
    // The owner's own (each with its place in their list, `i`, and where they put it): drawn as chosen.
    const own = D.some((d) => d.i != null)
    const at = (d) => `data-i="${d.i}"${d.band != null ? ` data-band="${d.band}" data-fx="${d.fx}" data-fy="${d.fy}"` : ""}`
    if (own) for (const d of D) pieces.push(d.logo
      ? `<a class="pb-logo" ${at(d)} href="${esc(d.href)}" data-phx-link="redirect" data-phx-link-state="push" style="--r:${((rnd() * 2 - 1) * 10).toFixed(1)}deg"><img src="${esc(d.logo)}" alt="${esc(d.title || "")}" draggable="false"></a>`
      : `<a class="pb-scene" ${at(d)} href="${esc(d.href)}" data-open="${esc(d.type)}:${d.id}" data-phx-link="redirect" data-phx-link-state="push" style="--r:${((rnd() * 2 - 1) * 6).toFixed(1)}deg"><div class="pb-shot"><img src="${esc(d.scene)}" alt="" draggable="false"></div><span class="pb-pill pb-tag">${esc(d.title || "")}</span></a>`)
    for (let i = 0; i < 4 && !own; i++) {
      if (logos[i]) pieces.push(`<a class="pb-logo" href="${esc(logos[i].href)}" data-phx-link="redirect" data-phx-link-state="push" style="--r:${((rnd() * 2 - 1) * 10).toFixed(1)}deg"><img src="${esc(logos[i].logo)}" alt="${esc(logos[i].title || "")}" draggable="false"></a>`)
      const sc = scenes[i + 1] || scenes[i]
      if (sc && i < 3) pieces.push(`<a class="pb-scene" href="${esc(sc.href)}" data-open="${esc(sc.type)}:${sc.id}" data-phx-link="redirect" data-phx-link-state="push" style="--r:${((rnd() * 2 - 1) * 6).toFixed(1)}deg"><div class="pb-shot"><img src="${esc(sc.scene)}" alt="" draggable="false"></div><span class="pb-pill pb-tag">${esc(sc.title || "")}</span></a>`)
    }
    layer.innerHTML = pieces.join("")
    for (const img of layer.querySelectorAll(".pb-logo img")) img.complete && img.naturalWidth ? judgeLogo(img) : img.addEventListener("load", () => judgeLogo(img), { once: true })
    this.liveScan()
    const place = () => this.placeDecor()
    // Placed once the page has settled — its logos in, the favourites and the first months drawn —
    // and hidden until then, so a piece is never seen moving. After that a piece only moves when
    // something has come to sit on it.
    layer.classList.add("pb-settling")
    const pending = [...layer.querySelectorAll("img")].map((im) => im.complete ? null : new Promise((ok) => { im.addEventListener("load", ok, { once: true }); im.addEventListener("error", ok, { once: true }) })).filter(Boolean)
    Promise.race([Promise.all(pending), new Promise((ok) => setTimeout(ok, 2500))])
      .then(() => new Promise((ok) => setTimeout(ok, 700)))
      .then(() => { if (!this.alive) return; place(); requestAnimationFrame(() => layer.classList.remove("pb-settling")) })
    if (!this.decorRO) {
      let t = 0; this.decorRO = new ResizeObserver(() => { clearTimeout(t); t = setTimeout(place, 150) }); this.decorRO.observe(this.el)
      this.cleanups.push(() => this.decorRO.disconnect())
    }
  },
  // Arranging: a piece is dragged where the owner wants it and stays there. On letting go its spot
  // is said as its gap between two sections and where in it (fractions), so it lands sensibly at
  // any width, and saved (`decor_place`). Taps and throws are off while arranging.
  arrangeSetup() {
    const layer = this.el.querySelector("#pb-loose"); if (!layer) return
    layer.addEventListener("pointerdown", (e) => {
      if (!this.arranging || e.button) return
      const el = e.target.closest("#pb-loose > [data-i]"); if (!el) return
      e.preventDefault(); e.stopImmediatePropagation(); el.setPointerCapture(e.pointerId)
      const x0 = parseFloat(el.style.left) || 0, y0 = parseFloat(el.style.top) || 0, sx = e.clientX, sy = e.clientY
      el.classList.add("pb-moving")
      const move = (ev) => { el.style.left = `${x0 + ev.clientX - sx}px`; el.style.top = `${y0 + ev.clientY - sy}px` }
      const up = () => {
        el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up)
        el.classList.remove("pb-moving")
        const bands = this.decorBands || []; if (!bands.length) return
        const W = layer.getBoundingClientRect().width, w = el.offsetWidth, h = el.offsetHeight
        const x = parseFloat(el.style.left) || 0, y = parseFloat(el.style.top) || 0, cy = y + h / 2
        // The gap it was dropped in: the one holding its middle, else the nearest.
        let band = 0, best = Infinity
        bands.forEach(([a, b], i) => { const d = cy < a ? a - cy : cy > b ? cy - b : 0; if (d < best) { best = d; band = i } })
        const [a, b] = bands[band], clamp = (v) => Math.max(0, Math.min(1, v))
        const fx = clamp(x / Math.max(1, W - w)), fy = clamp((y - a) / Math.max(1, b - a - h))
        el.dataset.band = band; el.dataset.fx = fx; el.dataset.fy = fy; el.dataset.placed = "1"
        this.pushEvent("decor_place", { i: +el.dataset.i, band, fx: +fx.toFixed(4), fy: +fy.toFixed(4) })
      }
      el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up)
    }, true)
  },

  // Each piece tries spots between the sections (sides first, then nearer the middle, higher and lower)
  // and keeps the first that touches no content and no other piece; with none free it is left out.
  placeDecor() {
    const layer = this.el.querySelector("#pb-loose"); if (!layer) return
    const base = layer.getBoundingClientRect(), W = base.width
    const content = [...this.el.querySelectorAll(".pb-me > *, .pb-cluster > *, .pb-head h2, .pb-head .pb-editkinds, .pb-head .pb-mono, .pb-favpanel, .pb-editor, .pb-empty, .pb-rate, .pb-world, .pb-month, .pb-grid > a, .pb-msg")]
      .filter((e) => e.offsetParent).map((e) => e.getBoundingClientRect())
    // The bands between the sections: from the bottom of one to the top of the next.
    const marks = [...this.el.querySelectorAll(".pb-hero, .pb-head, .pb-favpanel, .pb-duo")].map((e) => e.getBoundingClientRect())
    const bands = []
    for (let i = 0; i < marks.length - 1; i++) bands.push([marks[i].bottom - base.top - 160, marks[i + 1].top - base.top + 40])
    this.decorBands = bands
    // Put by hand: at its spot in its gap (the owner chose it, so it is not moved for anything).
    const handPlaced = []
    for (const el of layer.children) {
      const b = el.dataset.band; if (b == null || !bands[+b]) continue
      el.style.display = ""
      const w = el.offsetWidth, h = el.offsetHeight, [y0, y1] = bands[+b]
      const x = (+el.dataset.fx || 0) * Math.max(0, W - w), y = y0 + (+el.dataset.fy || 0) * Math.max(0, y1 - y0 - h)
      el.style.left = `${x}px`; el.style.top = `${y}px`; el.dataset.placed = "1"
      handPlaced.push(el)
    }
    const taken = handPlaced.map((el) => el.getBoundingClientRect()), pad = 16
    const clear = (r) => [...content, ...taken].every((c) => r.right + pad < c.left || r.left - pad > c.right || r.bottom + pad < c.top || r.top - pad > c.bottom)
    let bi = 0
    // A piece already placed stays where it is while nothing has come to sit on it: the page grows
    // as the wall loads, and placing every piece afresh made them jump about.
    const kept = []
    for (const el of layer.children) {
      if (handPlaced.includes(el)) { kept.push(el); continue }
      if (!el.dataset.placed || el.style.display === "none") continue
      // Its box as it was placed (left/top in the layer, its own size) — not as drawn: the tilt and
      // the lean make the drawn box bigger, and every piece then looked as if something sat on it.
      const x = parseFloat(el.style.left) || 0, y = parseFloat(el.style.top) || 0
      const r = { left: base.left + x, top: base.top + y, right: base.left + x + el.offsetWidth, bottom: base.top + y + el.offsetHeight }
      if (clear(r)) { taken.push(r); kept.push(el) } else delete el.dataset.placed
    }
    for (const el of layer.children) {
      if (kept.includes(el)) continue
      el.style.display = ""
      const w = el.offsetWidth, h = el.offsetHeight
      let ok = false
      for (let t = 0; t < bands.length && !ok; t++) {
        const [y0, y1] = bands[(bi + t) % bands.length]
        for (let y = y1 - h; y >= y0 && !ok; y -= 14) for (const fx of [0.02, 0.98, 0.15, 0.85, 0.3, 0.7, 0.45, 0.55]) {
          const x = fx * Math.max(0, W - w), r = { left: base.left + x, right: base.left + x + w, top: base.top + y, bottom: base.top + y + h }
          if (clear(r)) { el.style.left = `${x}px`; el.style.top = `${y}px`; el.dataset.placed = "1"; taken.push(r); ok = true; bi = (bi + t + 1) % bands.length; break }
        }
      }
      if (!ok) el.style.display = "none"
    }
  },

  // ════ the opened view: a poster or a tile tapped comes forward with what it is ═════════════════
  // ── the poster preview (the peek lab's B, /lab/peek.html) ─────────────────────────────────────
  // A tapped poster opens over a veil: the scene across the top (the tile's own poster, blurred,
  // is there first and the scene fades in over it — nothing changes shape), the poster overlapping
  // it, then the owner's side of the title first (it is their page), the title's facts, overview,
  // people, a visitor's own line, and Play / Open / Save. ← → or a swipe steps along the wall.
  veilSetup() {
    const veil = this.el.querySelector("#pb-veil"); if (!veil) return
    const close = () => { veil.classList.remove("on"); setTimeout(() => { if (!veil.classList.contains("on")) { veil.hidden = true; veil.innerHTML = "" } }, 180); this.peekList = null }
    const step = (d) => { const L = this.peekList; if (!L || L.length < 2) return; const i = (L.indexOf(this.peekAt) + d + L.length) % L.length; this.peek(L[i], L, false) }
    this.peekStep = step
    veil.addEventListener("click", (e) => {
      if (e.target === veil || e.target.closest(".pb-vclose")) return close()
      if (e.target.closest(".pk-prev")) return step(-1)
      if (e.target.closest(".pk-next")) return step(1)
      const m = e.target.closest(".pk-more"); if (m) { m.previousElementSibling.classList.toggle("open"); m.textContent = m.textContent === "More" ? "Less" : "More"; this.peekFit(); return }
      const sv = e.target.closest("[data-pk-save]")
      if (sv) { e.preventDefault(); this.pushEvent("peek_save", { type: sv.dataset.type, id: +sv.dataset.id }, (r) => { if (r && "saved" in r) { sv.classList.toggle("on", r.saved); sv.textContent = r.saved ? "✓ On your watchlist" : "＋ Watchlist"; sv.title = r.saved ? "Take it off your watchlist" : "Add it to your watchlist, to watch later" } }); return }
      if (e.target.closest(".pk-acts a")) { veil.hidden = true; veil.classList.remove("on") }
    })
    const onKey = (e) => {
      if (veil.hidden) return
      if (e.key === "Escape") close(); else if (e.key === "ArrowRight") step(1); else if (e.key === "ArrowLeft") step(-1)
    }
    addEventListener("keydown", onKey); this.cleanups.push(() => removeEventListener("keydown", onKey))
    let sx = 0, sy = 0
    veil.addEventListener("touchstart", (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY }, { passive: true })
    veil.addEventListener("touchend", (e) => {
      const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.4) step(dx < 0 ? 1 : -1)
    })
    // On the window in the capture phase: before the site's own handling of a poster link (the
    // transition to the title page, LiveView's navigation) can see it.
    const onTap = (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button || !this.el.contains(e.target)) return
      if (this.arranging && e.target.closest("#pb-loose")) { e.preventDefault(); e.stopImmediatePropagation(); return }
      const a = e.target.closest(".pb-grid > a, .pb-fp, .pb-scene"); if (!a) return
      if (a._dragged) { a._dragged = false; e.preventDefault(); e.stopImmediatePropagation(); return }
      e.preventDefault(); e.stopImmediatePropagation()
      // Stepping goes along the same kind of thing: the whole wall, or the favourites shown.
      const list = a.matches(".pb-grid > a") ? [...this.el.querySelectorAll(".pb-grid > a")]
        : a.matches(".pb-fp") ? [...(a.closest(".pb-strip, .pb-stacks, #pb-fav") || this.el).querySelectorAll(".pb-fp")].filter((x, i, l) => l.findIndex((y) => y.getAttribute("href") === x.getAttribute("href")) === i)
        : [a]
      this.peek(list.includes(a) ? a : list[0] || a, list.includes(a) ? list : [a], true)
    }
    addEventListener("click", onTap, true); this.cleanups.push(() => removeEventListener("click", onTap, true))
  },

  peek(a, list, fly) {
    const veil = this.el.querySelector("#pb-veil"); if (!veil) return
    this.peekList = list; this.peekAt = a
    const href = a.getAttribute("href") || "", m = href.match(/^\/title\/(movie|tv)\/(\d+)/)
    const item = a.dataset.si != null ? this.items?.[+a.dataset.si] : null
    const img = a.querySelector("img"), title = item?.title || img?.alt?.replace(/, season \d+$/, "") || a.getAttribute("title") || a.querySelector(".pb-fname, .pb-tag")?.textContent || ""
    const pic = img?.currentSrc || img?.src || a.querySelector(".pb-shot img")?.src || ""
    const season = item?.season || null
    const name = this.el.dataset.name || ""
    // Signed out: no Play and no way to the title page — neither opens without an account.
    const signed = this.el.dataset.signed === "true"
    veil.innerHTML = `<div class="pb-pk" role="dialog" aria-label="${esc(title)}">
      <div class="pk-hero"><div class="pk-ph" style="background-image:url('${esc(pic)}')"></div><div class="pk-bd"></div><img class="pk-logo" alt=""></div>
      <button type="button" class="pb-vclose" aria-label="Close">×</button>
      <div class="pk-poster"><img src="${esc(pic)}" alt=""></div>
      <div class="pk-body"><div class="pk-head"><h3>${esc(title)}</h3><div class="pk-facts"></div></div>
        <div class="pk-who"><span class="pk-av">${esc((name[0] || "?").toUpperCase())}</span>${season ? `<span class="pk-chip pk-season">Season ${season}</span>` : ""}${item?.score ? `<span class="pk-chip pk-star">★ ${item.score}</span>` : ""}</div>
        <p class="pk-over"></p></div>
      <div class="pk-wide"><div class="pk-people"></div><div class="pk-you" hidden></div>
        <div class="pk-acts">${!signed ? "" : m ? `<a class="pk-btn pk-play" href="${m[1] === "movie" ? `/sources/movie/${m[2]}?auto=1` : `/title/tv/${m[2]}/episodes${season ? `?s=${season}` : ""}`}" data-phx-link="redirect" data-phx-link-state="push">▶ Play</a>` : ""}${signed ? `<a class="pk-btn pk-dark" href="${esc(href)}" data-phx-link="redirect" data-phx-link-state="push">Open on Roki →</a>` : ""}</div></div>
    </div>${list.length > 1 ? `<button type="button" class="pk-nav pk-prev" aria-label="Previous">‹</button><button type="button" class="pk-nav pk-next" aria-label="Next">›</button>` : ""}`
    veil.hidden = false
    requestAnimationFrame(() => veil.classList.add("on"))
    if (fly) this.peekFly(a, veil.querySelector(".pk-poster"))
    const draw = (d) => {
      if (veil.hidden || this.peekAt !== a) return
      const q = (s) => veil.querySelector(s)
      // The scene and the logo fade in over what is there once they have come.
      if (d.backdrop) { const im = new Image(); im.onload = () => { if (this.peekAt === a) { q(".pk-bd").style.backgroundImage = `url('${d.backdrop}')`; q(".pk-bd").classList.add("in") } }; im.src = d.backdrop }
      // (The logo takes the written title's place, so the text column shortens: the poster is fitted again.)
      if (d.logo) { const lg = q(".pk-logo"); lg.onload = () => { if (this.peekAt !== a) return; lg.classList.add("in"); q(".pk-head h3")?.classList.add("pk-sr"); this.peekFit() }; lg.src = d.logo }
      const rt = d.minutes ? (d.minutes >= 60 ? `${Math.floor(d.minutes / 60)}h${d.minutes % 60 ? " " + (d.minutes % 60) + "m" : ""}` : `${d.minutes}m`) : null
      const facts = [d.year && `<b>${d.year}</b>`, m?.[1] === "movie" ? rt : d.seasons && `${d.seasons} season${d.seasons > 1 ? "s" : ""}${d.episodes ? ` · ${d.episodes} episodes` : ""}`,
        (d.genres || []).slice(0, 3).join(", "), d.vote && `<span class="pk-tmdb" title="TMDB">★ ${Number(d.vote).toFixed(1)}</span>`].filter(Boolean)
      q(".pk-facts").innerHTML = facts.join(" · ")
      q(".pk-who").innerHTML = `<span class="pk-av" title="${esc(name)}">${esc((name[0] || "?").toUpperCase())}</span>` + this.peekChips(d.owner, season)
      const ov = d.overview || ""
      q(".pk-over").textContent = ov
      if (ov.length > 200) q(".pk-over").insertAdjacentHTML("afterend", `<button type="button" class="pk-more">More</button>`)
      const ppl = []
      if (d.directors?.length) ppl.push(`${m?.[1] === "movie" ? "Directed by" : "Created by"} <b>${esc(d.directors.join(", "))}</b>`)
      if (d.cast?.length) ppl.push(`With <b>${esc(d.cast.slice(0, 4).join(", "))}</b>`)
      const where = m?.[1] === "tv" ? d.networks : d.studios; if (where?.length) ppl.push(esc(where.join(", ")))
      q(".pk-people").innerHTML = ppl.join(" · ")
      requestAnimationFrame(() => this.peekFit())
      if (d.you) {
        const y = d.you, out = []
        if (y.score) out.push(`<span class="pk-chip pk-me">You ★ ${y.score}</span>`)
        else if (y.status) out.push(`<span class="pk-chip pk-me">You: ${({ finished: "watched", up_to_date: "caught up", progress: "watching", on_hold: "on hold" })[y.status] || "seen"}</span>`)
        else if (y.saved) out.push(`<span class="pk-chip pk-me">On your watchlist</span>`)
        else out.push(`<span class="pk-chip pk-muted">You haven't watched it</span>`)
        for (const f of y.friends || []) out.push(`<span class="pk-chip">👥 ${esc(f)}</span>`)
        q(".pk-you").innerHTML = `<span class="pk-label">You</span>${out.join("")}`; q(".pk-you").hidden = false
        // Another Roki user: a + to put it on their own watchlist, for later (not for what they have seen).
        if (y.linked && m && !y.status) q(".pk-acts").insertAdjacentHTML("beforeend", `<button type="button" class="pk-btn pk-add${y.saved ? " on" : ""}" data-pk-save data-type="${m[1]}" data-id="${m[2]}" title="${y.saved ? "Take it off your watchlist" : "Add it to your watchlist, to watch later"}">${y.saved ? "✓ On your watchlist" : "＋ Watchlist"}</button>`)
      }
    }
    if (m) this.pushEvent("item_details", { type: m[1], id: +m[2], season }, (d) => draw(d || {}))
    else if (href.startsWith("/manga/")) this.pushEvent("item_details", { type: "manga", href }, (d) => draw(d || {}))
    else draw({})
  },

  // On a wide screen the poster grows down to the foot of the text beside it, so there is no empty
  // strip under it (the text column is often taller than a 160 px poster): between 160 and 260 px
  // wide. A phone runs the text under the poster instead.
  peekFit() {
    const po = this.el.querySelector("#pb-veil .pk-poster"), body = this.el.querySelector("#pb-veil .pk-body"), logo = this.el.querySelector("#pb-veil .pk-logo")
    if (!po || !body) return
    po.style.width = ""; body.style.paddingLeft = ""; if (logo) logo.style.left = ""
    if (matchMedia("(max-width: 700px)").matches) return
    // Grown or shrunk (the text rewraps as its column narrows) until the two ends meet; and never
    // past the text, or it would sit on the line under it.
    const set = (w) => { po.style.width = w + "px"; body.style.paddingLeft = (w + 50) + "px"; if (logo) logo.style.left = (w + 50) + "px" }
    const gap = () => body.getBoundingClientRect().bottom - 14 - po.getBoundingClientRect().bottom
    let w = po.getBoundingClientRect().width
    for (let i = 0; i < 6; i++) {
      const g = gap(); if (Math.abs(g) < 4) break
      const next = Math.max(160, Math.min(260, w + g * 2 / 3)); if (Math.abs(next - w) < 1) break
      w = next; set(w)
    }
    while (gap() < -2 && w > 160) { w = Math.max(160, w - 4); set(w) }
  },

  // The owner's line: their rating, the season, where they are with it, the day, the hours, ♥.
  peekChips(o, season) {
    if (!o) return ""
    const c = [], ST = { finished: "Finished", up_to_date: "Caught up", progress: "In progress", on_hold: "On hold" }
    if (o.score) c.push(`<span class="pk-chip pk-star">★ ${o.score}</span>`)
    if (season) c.push(`<span class="pk-chip pk-season">Season ${season}</span>`)
    if (ST[o.status]) c.push(`<span class="pk-chip">${ST[o.status]}${o.note ? " · " + esc(o.note.replace(/ watched$/, "")) : ""}</span>`)
    if (o.at) c.push(`<span class="pk-chip">Watched ${new Date(o.at * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}</span>`)
    // A season's tile: the hours are the whole show's (laev times a show as one), and say so.
    if (o.hours) c.push(`<span class="pk-chip" title="Time spent on it${season ? " — the whole show" : ""}">⏱ ${o.hours < 1 ? Math.round(o.hours * 60) + " min" : o.hours + " h"}${season ? " in all" : ""}</span>`)
    if (o.favorite) c.push(`<span class="pk-chip pk-fav">♥ Favorite</span>`)
    return c.join("")
  },

  // The poster grows out of the tile: a copy flies from the tile's box to the poster's, then goes.
  peekFly(tile, target) {
    if (!target || matchMedia("(prefers-reduced-motion: reduce)").matches) return
    const src = tile.querySelector("img"); if (!src) return
    requestAnimationFrame(() => {
      const a = (tile.querySelector(".pb-poster") || tile).getBoundingClientRect(), b = target.getBoundingClientRect(); if (!b.width || !a.width) return
      const f = document.createElement("div"); f.className = "pk-fly"; f.innerHTML = `<img src="${esc(src.currentSrc || src.src)}" alt="">`
      Object.assign(f.style, { left: b.left + "px", top: b.top + "px", width: b.width + "px", height: b.height + "px" })
      document.body.append(f); target.style.visibility = "hidden"
      const done = () => { target.style.visibility = ""; f.remove() }
      try {
        f.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width})`, transformOrigin: "0 0" }, { transform: "none", transformOrigin: "0 0" }],
          { duration: 320, easing: "cubic-bezier(.2,.8,.2,1)" }).onfinish = done
      } catch { done() }
      setTimeout(done, 600)
    })
  },

  // ── the name ────────────────────────────────────────────────────────────────────────────────
  mountName() {
    const cv = this.el.querySelector("#pb-namefx"), h1 = this.el.querySelector(".pb-name")
    if (!cv) return
    const name = this.el.dataset.name || h1?.textContent.trim() || ""
    // Drawn (the canvas shown, the plain name for screen readers only) unless the owner chose the plain name.
    const showFx = (fx) => { if (fx === "none") delete this.el.dataset.drawn; else this.el.dataset.drawn = "1" }
    this.showFx = showFx
    const fx = this.el.dataset.namefx || "dither", ground = this.el.dataset.nameground || "glass"
    showFx(fx)
    const size = () => {
      const H = cv.getBoundingClientRect().height || 140, m = document.createElement("canvas").getContext("2d")
      m.font = `italic 400 ${H * 0.82}px "Instrument Serif", serif`
      cv.style.width = `min(100%, ${Math.ceil(m.measureText(name).width / 0.9 + H * 0.42)}px)`
    }
    // Measured in the serif itself: asked for first (a canvas measuring text does not load a font).
    this.nameSize = size
    size(); document.fonts?.load('italic 400 100px "Instrument Serif"').then(size, () => {})
    this.nameFx = mountNameFx(cv, { name, fx: fx === "none" ? null : fx, ground, serif: true, ink: this.ink() })
    // The theme switch changes the ink.
    const mo = new MutationObserver(() => this.nameFx?.set({ ink: this.ink() }))
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] })
    this.cleanups.push(() => mo.disconnect())
  },

  // ── the favourites ──────────────────────────────────────────────────────────────────────────
  drawFavs() {
    this.favSig = this.el.dataset.favorites
    this.favDrift?.stop(); this.favDrift = null
    const box = this.el.querySelector("#pb-fav"); if (!box) return
    let F = {}; try { F = JSON.parse(this.favSig || "{}") } catch {}
    const strip = box.querySelector(".pb-strip"), track = box.querySelector(".pb-track"), stacks = box.querySelector(".pb-stacks")
    const kindOf = Object.fromEntries(KINDS.map(([k, l, c]) => [k, { l, c }]))
    const card = (t) => {
      const k = t.type === "manga" ? "manga" : t.kind
      const href = t.href || (t.type === "movie" || t.type === "tv" ? `/title/${t.type}/${t.id}` : "#")
      return `<a class="pb-fp" href="${esc(href)}" data-phx-link="redirect" data-phx-link-state="push" title="${esc(t.title)}">
        <div class="pb-poster"><img src="${esc(t.poster)}" alt="" loading="lazy" draggable="false" onerror="this.style.opacity=0"></div>
        <span class="pb-ktag" style="--k:${kindOf[k]?.c || "#888"}">${esc((kindOf[k]?.l || "").replace(/s$/, ""))}</span><span class="pb-fname">${esc(t.title)}</span></a>`
    }
    const sets = {}
    for (const [k] of KINDS) sets[k] = (F[k] || []).map((t) => ({ ...t, kind: k }))
    const mix = Object.values(sets).flat()
    for (let i = mix.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [mix[i], mix[j]] = [mix[j], mix[i]] }
    sets.mix = mix
    stacks.innerHTML = KINDS.filter(([k]) => sets[k].length).map(([k, l, c]) => `<button type="button" class="pb-stack" data-kind="${k}" style="--k:${c}">
      <span class="pb-deck">${sets[k].slice(0, 3).map((t, i) => `<span class="pb-dp" style="--i:${i}"><img src="${esc(t.poster)}" alt="" loading="lazy" onerror="this.style.opacity=0"></span>`).join("")}</span>
      <span class="pb-sl"><b>${l}</b><small>${sets[k].length} favorites</small></span></button>`).join("")
    const show = (k) => {
      track.classList.remove("pb-in"); void track.offsetWidth
      track.innerHTML = (sets[k] || mix).map(card).join(""); strip.scrollLeft = 0; track.classList.add("pb-in")
      this.dealIn([...track.children])
      for (const b of stacks.children) b.setAttribute("aria-selected", String(b.dataset.kind === k))
      stacks.classList.toggle("pb-picked", k !== "mix")
    }
    stacks.onclick = (e) => { const b = e.target.closest(".pb-stack"); if (!b) return; show(b.getAttribute("aria-selected") === "true" ? "mix" : b.dataset.kind); this.favDrift?.hold() }
    show("mix")
    this.favDrift = drifter(strip, 26)
    this.cleanups.push(() => this.favDrift?.stop())
  },

  // Dealt in a few at a time as they come into view.
  dealIn(els) {
    if (calm()) return
    this.dealIO ||= new IntersectionObserver((es) => {
      let n = 0
      for (const e of es) if (e.isIntersecting) { this.dealIO.unobserve(e.target)
        e.target.animate([{ opacity: 0, transform: "scale(.9)" }, { opacity: 1, transform: "scale(1)" }], { duration: 600, delay: Math.min(n++, 8) * 55, easing: "cubic-bezier(.2,.9,.2,1.15)", fill: "backwards", composite: "add" }) }
    }, { rootMargin: "0px 0px -6% 0px" })
    for (const el of els) this.dealIO.observe(el)
  },

  // ── the wall, and the shape it is taken from ───────────────────────────────────────────────
  startWall() {
    const wall = this.el.querySelector("#pb-wall"); if (!wall) return
    this.items = []; this.total = 0; this.shown = 0; this.months = []; this.awaiting = new Set()
    this.monthsBox = wall.querySelector("#pb-months"); this.moreBox = wall.querySelector("#pb-more")
    // The first pages: the newest posters, which make the shape too.
    this.fetchPage(0, 360).then(() => {
      if (!this.alive) return
      this.months = groupMonths(this.items)
      this.initShape()
      this.moreMonths(2)
      const near = () => this.moreBox.getBoundingClientRect().top < innerHeight + 900
      const io = new IntersectionObserver((es) => {
        if (!es.some((e) => e.isIntersecting)) return
        const step = async () => {
          if (!this.alive || !near()) return
          if (this.shown >= this.months.length && this.items.length < this.total) { await this.fetchPage(this.items.length, 240); this.months = groupMonths(this.items) }
          if (this.shown < this.months.length) { this.moreMonths(1); requestAnimationFrame(step) } else this.endWall()
        }
        step()
      }, { rootMargin: "0px 0px 900px 0px" })
      io.observe(this.moreBox)
      this.cleanups.push(() => io.disconnect())
    })
  },
  fetchPage(offset, limit) {
    return new Promise((res) => this.pushEvent("wall_page", { offset, limit }, (r) => {
      this.total = r?.total || 0
      for (const it of r?.items || []) this.items.push({ ...it, si: this.items.length })
      res()
    }))
  },
  moreMonths(n) {
    const upto = Math.min(this.months.length, this.shown + n), rnd = seeded(this.shown + 3)
    for (; this.shown < upto; this.shown++) {
      const [label, list] = this.months[this.shown]
      if (this.monthsBox.querySelector(`[data-m="${this.shown}"]`)) continue
      this.monthsBox.insertAdjacentHTML("beforeend", `<div class="pb-month" data-m="${this.shown}">${esc(label)} <span class="pb-mono">${list.length}</span></div>
        <div class="pb-grid">${list.map((t) => `<a href="${esc(t.href || "#")}" data-phx-link="redirect" data-phx-link-state="push" data-si="${t.si}" style="--tilt:${((rnd() * 2 - 1) * 2).toFixed(2)}deg">
          <img src="${esc(t.poster)}" alt="${esc(t.title)}${t.season ? `, season ${t.season}` : ""}" loading="lazy" decoding="async" width="342" height="513" style="width:100%;height:auto;aspect-ratio:2/3;object-fit:cover">${t.score ? `<span class="pb-sc">★ ${t.score}</span>` : t.show_score ? `<span class="pb-sc pb-sc-show" title="The show's rating — this season has none of its own">★ ${t.show_score}</span>` : ""}${t.rewatch ? `<span class="pb-season pb-part pb-again" title="Watched again">↻ ${esc(t.range || nth(t.rewatch))}</span>` : t.season ? `<span class="pb-season" aria-hidden="true">S${t.season}</span>` : t.range ? `<span class="pb-season pb-part" title="Watched in this month">${esc(t.range)}</span>` : partOf(t) ? `<span class="pb-season pb-part" title="Partly watched">${esc(partOf(t))}</span>` : ""}</a>`).join("")}</div>`)
      this.awaitTiles([...this.monthsBox.lastElementChild.children])
      this.dealIn([...this.monthsBox.lastElementChild.children])
    }
    const loaded = this.months.slice(0, this.shown).reduce((n, [, l]) => n + l.length, 0)
    const c = this.el.querySelector("#pb-wallcount"); if (c) c.textContent = this.total ? `${loaded.toLocaleString("en-US")} of ${this.total.toLocaleString("en-US")}` : ""
  },
  endWall() {
    if (this.items.length < this.total || this.ended) return
    this.ended = true
    this.moreBox.innerHTML = this.months.length ? `<p>That's everything — back to ${esc(this.months.at(-1)[0])}</p>` : ""
    this.moreBox.classList.add("pb-done")
    // Whatever the shape still holds is let go.
    for (const el of [...this.awaiting]) this.land(el)
    setTimeout(() => this.shape?.fade(false), 400)
  },

  initShape() {
    const want = this.el.dataset.shape || "sphere"
    // A shape needs posters enough to be one: under 40 it would be a few big cards.
    this.shapeOn = want !== "off" && gl() && !calm() && this.items.length >= 40
    const cv = this.el.querySelector("#pb-shape")
    if (!this.shapeOn || !cv) { this.landAll(); return }
    const items = this.items.slice(0, 360).map((t) => ({ poster: t.thumb, season: t.season }))
    this.shapeCount = items.length
    import(/* @vite-ignore */ SHAPE_URL).then((m) => {
      if (!this.alive) return
      this.shape = m.mountPosterShape(cv, { items, shape: want, mode: "facing" })
      this.place()
      for (const el of this.awaiting) this.pullIO?.observe(el)
    }).catch(() => { this.shapeOn = false; this.landAll() })
    // The shape's place: measured with the layout, a spring carries it (moved and scaled as a picture).
    this.S = { x: 0.5, y: 0.36, k: 1, vx: 0, vy: 0, vk: 0, tx: 0.5, ty: 0.36, tk: 1 }
    const onScroll = () => this.place()
    addEventListener("scroll", onScroll, { passive: true }); addEventListener("resize", onScroll)
    const ro = new ResizeObserver(() => this.place()); ro.observe(this.el)
    this.cleanups.push(() => { removeEventListener("scroll", onScroll); removeEventListener("resize", onScroll); ro.disconnect() })
  },
  setShape(shape) {
    this.el.dataset.shape = shape
    if (shape === "off") { this.shape?.fade(false); this.landAll(); return }
    if (this.shape) { this.shape.setShape(shape); this.shape.fade(true) } else this.initShape()
  },
  place() {
    if (!this.shape) return
    const S = this.S, phone = innerWidth < 700
    const head = this.el.querySelector("#pb-wallhead"), wallTop = head ? head.getBoundingClientRect().top + scrollY : innerHeight
    const p = Math.max(0, Math.min(1, scrollY / Math.max(1, wallTop - innerHeight * 0.5))), ep = p * p * (3 - 2 * p)
    const y0 = phone ? 0.62 : 0.34, full = Math.min(innerHeight * 0.6, innerWidth * 0.76)
    S.ty = y0 + (0.5 - y0) * ep
    // On a wide screen it starts in the space between the name's column and the banner.
    let across = 0.5, width = null
    if (!phone) {
      const me = [...this.el.querySelectorAll(".pb-me .pb-face, .pb-me .pb-namefx, .pb-me .pb-bio, .pb-me .pb-acts > *")].map((e) => e.getBoundingClientRect().right)
      const banner = this.el.querySelector(".pb-banner")?.getBoundingClientRect()
      if (me.length && banner && innerWidth >= 900) { const r = Math.max(...me), gap = banner.left - r; if (gap > 140) { across = (r + gap / 2) / innerWidth; width = gap * 1.1 } }
    }
    S.tx = across + (0.5 - across) * ep
    S.tk = phone ? Math.min(1, innerWidth * (0.7 + 0.25 * ep) / full) : width == null ? 1 : Math.min(1, (width + (innerWidth - width) * ep) / full)
    if (!S.placed) { S.placed = true; S.x = S.tx; S.y = S.ty; S.k = S.tk }
    if (!this.springing) { this.springing = true; this.springLast = performance.now(); requestAnimationFrame((t) => this.spring(t)) }
  },
  spring(now) {
    if (!this.alive) return
    const S = this.S, dt = Math.min(0.05, (now - this.springLast) / 1000), w = 9, damp = 2 * w; this.springLast = now
    let moving = false
    for (const [a, v, t] of [["x", "vx", "tx"], ["y", "vy", "ty"], ["k", "vk", "tk"]]) {
      S[v] += ((S[t] - S[a]) * w * w - S[v] * damp) * dt; S[a] += S[v] * dt
      if (Math.abs(S[t] - S[a]) > 0.0004 || Math.abs(S[v]) > 0.0004) moving = true
    }
    const cv = this.el.querySelector("#pb-shape")
    if (cv) cv.style.transform = `translate3d(${((S.x - 0.5) * innerWidth).toFixed(2)}px, ${((S.y - 0.5) * innerHeight).toFixed(2)}px, 0) scale(${S.k.toFixed(4)})`
    if (moving) requestAnimationFrame((t) => this.spring(t)); else this.springing = false
  },

  // A tile whose poster is still in the shape waits for it, and flies out of it when it comes into view.
  // Each wall tile is shown at once — never hidden waiting for anything. One about to scroll into
  // view (still just below the screen) takes a quick flight there: out of its poster's spot in the
  // shape, straight into its slot, under the tiles already on the wall, so it arrives as it appears.
  // One already in view (a jump down the page) stays put and only its poster pops out of the shape.
  awaitTiles(els) {
    for (const el of els) {
      const si = +el.dataset.si
      if (!this.shapeOn || this.ended || si >= (this.shapeCount ?? 360)) continue
      this.awaiting.add(el)
      this.pullIO ||= this.makePullIO()
      if (this.shape) this.pullIO.observe(el)
    }
  },
  makePullIO() {
    const io = new IntersectionObserver((es) => {
      for (const e of es) {
        if (!e.isIntersecting) continue
        io.unobserve(e.target); this.awaiting.delete(e.target)
        if (e.boundingClientRect.top >= innerHeight - 4 && !calm()) this.fly(e.target)
        else this.shape?.pull(+e.target.dataset.si)
      }
    }, { rootMargin: "0px 0px 18% 0px", threshold: 0 })
    this.cleanups.push(() => io.disconnect())
    return io
  },
  land(el) { this.awaiting.delete(el) },
  landAll() { for (const el of [...(this.awaiting || [])]) this.land(el) },
  // The quick flight: the tile's journey added to its own transform (`composite: "add"`), so it ends
  // exactly in place with nothing to swap; a layer under the tiles already there.
  fly(el) {
    const from = this.shape?.pull(+el.dataset.si), r = el.getBoundingClientRect()
    if (!from || r.width < 4 || ![from.x, from.y, from.w].every(Number.isFinite)) return
    const sx = from.x - (r.left + r.width / 2), sy = from.y - (r.top + r.height / 2), sc = Math.min(1, Math.max(0.06, from.w / r.width))
    el.classList.add("pb-flying")
    try {
      const a = el.animate([
        { transform: `translate(${sx}px, ${sy}px) scale(${sc})`, opacity: 0.6 },
        { transform: "translate(0px, 0px) scale(1)", opacity: 1 },
      ], { duration: 340 + Math.random() * 60, easing: "cubic-bezier(.25,.75,.2,1)", composite: "add" })
      a.onfinish = a.oncancel = () => el.classList.remove("pb-flying")
    } catch { el.classList.remove("pb-flying") }
  },

}

// A row that drifts to its end, rests, drifts back, rests; a hover, a touch or a swipe holds it.
function drifter(strip, speed) {
  let held = false, rest = 0, last = performance.now(), alive = true, acc = 0, dir = 1, pauseTill = 0
  const hold = () => { rest = performance.now() + 2600 }
  strip.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") held = true })
  strip.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") { held = false; hold() } })
  for (const ev of ["pointerdown", "wheel", "touchstart"]) strip.addEventListener(ev, hold, { passive: true })
  let seen = true; const io = new IntersectionObserver(([e]) => { seen = e.isIntersecting }); io.observe(strip)
  const tick = (now) => {
    if (!alive) return
    const dt = Math.min(0.05, (now - last) / 1000); last = now
    if (seen && !held && now > rest && now > pauseTill && !calm()) {
      acc += speed * dt; const step = Math.floor(acc); acc -= step
      if (step) strip.scrollLeft += step * dir
      const max = strip.scrollWidth - strip.clientWidth
      if (max > 0 && ((dir > 0 && strip.scrollLeft >= max - 1) || (dir < 0 && strip.scrollLeft <= 0))) { dir = -dir; pauseTill = now + 1800 }
    }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  return { stop() { alive = false; io.disconnect() }, hold }
}

function groupMonths(items) {
  const out = new Map()
  for (const t of items) {
    if (!t.at) continue
    const m = new Date(t.at * 1000).toLocaleDateString("en-GB", { month: "long", year: "numeric" })
    if (!out.has(m)) out.set(m, []); out.get(m).push(t)
  }
  return [...out]
}

function seeded(seed) { let s = seed * 9301 + 49297; return () => (s = (s * 16807) % 2147483647) / 2147483647 }

function countUp(el) {
  if (calm()) return
  const m = el.textContent.match(/[\d,]+/); if (!m) return
  const to = +m[0].replace(/,/g, ""), pre = el.textContent.slice(0, m.index), post = el.textContent.slice(m.index + m[0].length)
  if (!to) return
  const t0 = performance.now(), dur = 1100 + Math.min(900, to / 8)
  const step = (now) => { const p = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - p, 4); el.textContent = pre + Math.round(to * e).toLocaleString("en-US") + post; if (p < 1) requestAnimationFrame(step) }
  requestAnimationFrame(step)
}

// A logo nearly white (or nearly black) gets an edge to stand on.
function judgeLogo(img) {
  try {
    const c = document.createElement("canvas"), w = (c.width = 48), h = (c.height = Math.max(8, Math.round(48 * img.naturalHeight / img.naturalWidth)))
    const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0, w, h)
    const d = g.getImageData(0, 0, w, h).data
    let sum = 0, n = 0
    for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 128) { sum += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255; n++ }
    if (!n) return
    const lum = sum / n, box = img.closest(".pb-logo")
    box.classList.toggle("pb-pale", lum > 0.72); box.classList.toggle("pb-darkl", lum < 0.22)
  } catch {}
}
