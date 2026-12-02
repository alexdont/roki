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
  },
  updated() {
    // The favourites may have changed (a shelf edited); the name's colour follows the theme.
    const sig = this.el.dataset.favorites
    if (sig !== this.favSig) this.drawFavs()
    this.nameFx?.set({ ink: this.ink() })
  },
  destroyed() {
    this.alive = false
    for (const f of this.cleanups) try { f() } catch {}
    this.nameFx?.destroy(); this.shape?.destroy()
  },

  ink() { return getComputedStyle(this.el).getPropertyValue("--pb-ink").trim() || "#111" },

  // ── the name ────────────────────────────────────────────────────────────────────────────────
  mountName() {
    const cv = this.el.querySelector("#pb-namefx"), h1 = this.el.querySelector(".pb-name")
    if (!cv) return
    const name = this.el.dataset.name || h1?.textContent.trim() || ""
    this.el.dataset.drawn = "1"
    const size = () => {
      const H = cv.getBoundingClientRect().height || 140, m = document.createElement("canvas").getContext("2d")
      m.font = `italic 400 ${H * 0.82}px "Instrument Serif", serif`
      cv.style.width = `min(100%, ${Math.ceil(m.measureText(name).width / 0.9 + H * 0.42)}px)`
    }
    // Measured in the serif itself: asked for first (a canvas measuring text does not load a font).
    size(); document.fonts?.load('italic 400 100px "Instrument Serif"').then(size, () => {})
    this.nameFx = mountNameFx(cv, { name, fx: "dither", ground: "glass", serif: true, ink: this.ink() })
    // The plain name stays for screen readers (and a page without script); the pixels are the picture.
    this.el.dataset.drawn = "1"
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
      for (const b of stacks.children) b.setAttribute("aria-selected", String(b.dataset.kind === k))
      stacks.classList.toggle("pb-picked", k !== "mix")
    }
    stacks.onclick = (e) => { const b = e.target.closest(".pb-stack"); if (!b) return; show(b.getAttribute("aria-selected") === "true" ? "mix" : b.dataset.kind); this.favDrift?.hold() }
    show("mix")
    this.favDrift = drifter(strip, 26)
    this.cleanups.push(() => this.favDrift?.stop())
  },

  // ── the wall, and the shape it is taken from ───────────────────────────────────────────────
  startWall() {
    const wall = this.el.querySelector("#pb-wall"); if (!wall) return
    this.items = []; this.total = 0; this.shown = 0; this.months = []; this.awaiting = new Set(); this.queue = []; this.flying = 0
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
        <div class="pb-grid">${list.map((t) => `<a href="${esc(t.href)}" data-phx-link="redirect" data-phx-link-state="push" data-si="${t.si}" style="--tilt:${((rnd() * 2 - 1) * 2).toFixed(2)}deg">
          ${(() => { const wide = t.scene && rnd() < 0.3; return `<img src="${esc(wide ? t.scene : t.poster)}" alt="${esc(t.title)}" loading="lazy" decoding="async" width="${wide ? 500 : 342}" height="${wide ? 281 : 513}" style="width:100%;height:auto;aspect-ratio:${wide ? "16/9" : "2/3"};object-fit:cover">` })()}${t.score ? `<span class="pb-sc">★ ${t.score}</span>` : ""}</a>`).join("")}</div>`)
      this.awaitTiles([...this.monthsBox.lastElementChild.children])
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
    const items = this.items.slice(0, 360).map((t) => ({ poster: t.thumb }))
    this.shapeCount = items.length
    import(/* @vite-ignore */ SHAPE_URL).then((m) => {
      if (!this.alive) return
      this.shape = m.mountPosterShape(cv, { items, shape: want, mode: "facing" })
      this.place()
      for (const el of this.monthsBox.querySelectorAll(".pb-grid > a.pb-await")) this.pullIO.observe(el)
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
  awaitTiles(els) {
    for (const el of els) {
      const si = +el.dataset.si
      if (!this.shapeOn || this.ended || si >= (this.shapeCount ?? 360)) continue
      el.classList.add("pb-await"); this.awaiting.add(el)
      this.pullIO ||= this.makePullIO()
      if (this.shape) this.pullIO.observe(el)
    }
  },
  makePullIO() {
    const io = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { io.unobserve(e.target); this.queue.push(e.target); this.kick() } }, { rootMargin: "0px 0px -12% 0px", threshold: 0.2 })
    this.cleanups.push(() => io.disconnect())
    return io
  },
  kick() { if (!this.flightsOn) { this.flightsOn = true; requestAnimationFrame((t) => this.flights(t)) } },
  flights(now) {
    while (this.queue.length && this.flying < 22 && now >= (this.nextAt || 0)) {
      const el = this.queue.shift()
      if (!this.awaiting.has(el)) continue
      const r = el.getBoundingClientRect()
      if (r.bottom < 0 || r.top > innerHeight) { this.land(el); continue }
      this.fly(el); this.nextAt = now + 4
    }
    if (this.queue.length && this.alive) requestAnimationFrame((t) => this.flights(t)); else this.flightsOn = false
  },
  land(el) { el.classList.remove("pb-await"); this.awaiting.delete(el) },
  landAll() { for (const el of [...(this.awaiting || [])]) this.land(el) },
  // The tile itself flies (its journey added to its own transform, so it ends exactly in place): out of
  // the shape at its spot, a beat's pop, down and up into its place.
  fly(el) {
    const from = this.shape ? this.shape.pull(+el.dataset.si) : null, r = el.getBoundingClientRect()
    if (!from || r.width < 4 || ![from.x, from.y, from.w].every(Number.isFinite)) return this.land(el)
    this.flying++
    let done = false
    const finish = () => { if (done) return; done = true; this.flying--; el.style.zIndex = ""; this.land(el) }
    el.classList.remove("pb-await"); el.style.zIndex = "40"
    try {
      const sx = from.x - (r.left + r.width / 2), sy = from.y - (r.top + r.height / 2), sc = Math.min(1, Math.max(0.06, from.w / r.width))
      const below = Math.max(r.height * 0.8, Math.min(innerHeight - r.top, 240)), side = (Math.random() - 0.5) * 50
      const a = el.animate([
        { transform: `translate(${sx}px, ${sy}px) scale(${sc})`, opacity: 0.4, easing: "cubic-bezier(.3,1.4,.6,1)" },
        { transform: `translate(${sx}px, ${sy - r.height * sc * 0.6}px) scale(${Math.min(1, sc * 2.1)})`, opacity: 1, offset: 0.24, easing: "cubic-bezier(.45,.05,.55,.95)" },
        { transform: `translate(${sx * 0.3 + side}px, ${below}px) scale(${(sc + 1) / 2})`, offset: 0.6, easing: "cubic-bezier(.16,.7,.24,1)" },
        { transform: "translate(0px, 0px) scale(1)", opacity: 1 },
      ], { duration: 300 + Math.random() * 40, composite: "add" })
      a.onfinish = finish; a.oncancel = finish
    } catch { finish() }
    setTimeout(finish, 700)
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
