// The paged reader's Japanese layer: the text of every speech bubble, read by the server's OCR
// worker (Roki.Manga.Ocr — mokuro: comic-text-detector + manga-ocr), laid over the page as
// boxes that follow fresco's pan, zoom and rotation. A tap on a bubble opens a card at the
// bottom: the line in type, furigana over the kanji (Kuromoji's readings), each word a chip; a
// chip gives its reading and meanings (/dict/ja, Jisho), with Jisho / Google / DeepL links for
// the whole bubble.
//
// On by default for a Japanese source (the root layout's `manga-ja-sources` meta against the
// reader's `data-source`), elsewhere off; the "あ" button in fresco's nav column switches it, per
// device (`localStorage["roki:jp"]`). The pages near the one being read are read first, the next
// one ahead; a page is read once (results are kept on the server by the picture's hash).
//
// Taps: the reader takes its taps in the capture phase, so a bubble's are claimed on the window,
// before it: every pointer, touch and mouse event that starts on a bubble is the layer's (a tap
// opens the card; a drag starting on a bubble does not pan — bubbles are small). Anywhere else the
// reader has them as before.

const VIEWER_ID = "fresco-reader";
const STORE = "roki:jp";

function jaSource() {
  const src = document.querySelector("[data-source]")?.dataset.source || "";
  const list = (document.querySelector('meta[name="manga-ja-sources"]')?.content || "").split(/\s+/).filter(Boolean);
  return list.includes(src);
}
function readEnabled() {
  try { const v = localStorage.getItem(STORE); if (v === "1") return true; if (v === "0") return false; } catch (_) {}
  return jaSource();
}

// ── Kuromoji, loaded the first time it is needed ──────────────────────────────────────────────
let tokP = null;
function tokenizer() {
  if (tokP) return tokP;
  tokP = new Promise((res) => {
    const build = () => window.kuromoji.builder({ dicPath: "/kuromoji/dict/" }).build((err, t) => res(err ? null : t));
    if (window.kuromoji) return build();
    const s = document.createElement("script");
    s.src = "/vendor/kuromoji.js"; s.onload = build; s.onerror = () => res(null);
    document.head.appendChild(s);
  });
  return tokP;
}
const hira = (s) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const KANJI = /[一-鿿々]/;
function furiFor(surface, reading) {
  if (!reading || reading === "*" || !KANJI.test(surface)) return null;
  let r = hira(reading), s = hira(surface);
  while (s.length && r.length && !KANJI.test(s[s.length - 1]) && s[s.length - 1] === r[r.length - 1]) { s = s.slice(0, -1); r = r.slice(0, -1); }
  while (s.length && r.length && !KANJI.test(s[0]) && s[0] === r[0]) { s = s.slice(1); r = r.slice(1); }
  return r || null;
}
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

// ── The card ──────────────────────────────────────────────────────────────────────────────────
let card = null;
function ensureCard() {
  if (card) return card;
  card = document.createElement("div");
  card.className = "jp-card";
  card.innerHTML = '<button class="jp-close" aria-label="Close">✕</button><div class="jp-body"></div>';
  card.querySelector(".jp-close").addEventListener("click", closeCard);
  document.body.appendChild(card);
  return card;
}
function closeCard() {
  card?.classList.remove("open");
  document.querySelectorAll(".jp-box.hit").forEach((b) => b.classList.remove("hit"));
}

async function openBubble(text, box) {
  document.querySelectorAll(".jp-box.hit").forEach((b) => b.classList.remove("hit"));
  box?.classList.add("hit");
  const c = ensureCard(), body = c.querySelector(".jp-body");
  c.classList.add("open");
  body.innerHTML = `<div class="jp-line">${esc(text)}</div><div class="jp-meaning jp-dim">reading the words…</div>`;
  const t = await tokenizer();
  const parts = t ? t.tokenize(text) : [{ surface_form: text, basic_form: text, pos: "名詞" }];
  const line = parts.map((p) => {
    const f = furiFor(p.surface_form, p.reading);
    return f ? `<ruby>${esc(p.surface_form)}<rt>${esc(f)}</rt></ruby>` : esc(p.surface_form);
  }).join("");
  const words = parts.filter((p) => !/^記号/.test(p.pos) && p.surface_form.trim());
  const enc = encodeURIComponent(text);
  body.innerHTML =
    `<div class="jp-line">${line}</div>` +
    `<div class="jp-chips">${words.map((p, i) => `<button class="jp-chip" data-i="${i}">${esc(p.surface_form)}</button>`).join("")}</div>` +
    `<div class="jp-meaning jp-dim">tap a word</div>` +
    `<div class="jp-links"><a target="_blank" rel="noopener" href="https://translate.google.com/?sl=ja&tl=en&text=${enc}&op=translate">Google</a>` +
    `<a target="_blank" rel="noopener" href="https://www.deepl.com/translator#ja/en/${enc}">DeepL</a></div>`;
  body.querySelectorAll(".jp-chip").forEach((chip) => chip.addEventListener("click", () => {
    body.querySelectorAll(".jp-chip.on").forEach((x) => x.classList.remove("on"));
    chip.classList.add("on");
    lookup(words[+chip.dataset.i], body.querySelector(".jp-meaning"));
  }));
  // the first word that is not a particle, straight away
  const first = words.findIndex((p) => !/^(助詞|助動詞)/.test(p.pos));
  if (first >= 0) body.querySelectorAll(".jp-chip")[first]?.click();
}

async function lookup(p, el) {
  const q = p.basic_form && p.basic_form !== "*" ? p.basic_form : p.surface_form;
  el.className = "jp-meaning jp-dim"; el.textContent = "looking up…";
  try {
    const r = await fetch("/dict/ja?q=" + encodeURIComponent(q), { credentials: "same-origin" });
    const d = r.ok ? await r.json() : { entries: [] };
    const e = (d.entries || [])[0];
    el.className = "jp-meaning";
    el.innerHTML = e
      ? `<span class="jp-word">${esc(e.word || q)}</span><span class="jp-reading">${esc(e.reading || "")}</span>` +
        `<span class="jp-pos">${esc(e.pos || "")}</span><div>${esc((e.meanings || []).flat().slice(0, 8).join("; "))}</div>` +
        `<a class="jp-jisho" target="_blank" rel="noopener" href="https://jisho.org/search/${encodeURIComponent(q)}">Jisho</a>`
      : `<span class="jp-dim">nothing known for ${esc(q)}</span>`;
  } catch (err) { el.textContent = String(err.message || err); }
}

// ── OCR ───────────────────────────────────────────────────────────────────────────────────────
async function ocrPage(el) {
  const src = el.currentSrc || el.src;
  const pic = await (await fetch(src, { credentials: "same-origin" })).blob();
  // the reader may still hold a placeholder there: not a picture yet
  if (pic.size < 2000 || !/^image\/(jpeg|png|webp|avif)/.test(pic.type) || el.naturalWidth < 200) throw Object.assign(new Error(`not a picture yet (${pic.type || "empty"})`), { notYet: true });
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = await fetch("/manga-ocr/page", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: pic });
    if (r.ok) return r.json();
    if (r.status !== 503) throw new Error(`OCR ${r.status}: ${await r.text()}`);
    await new Promise((res) => setTimeout(res, 8000)); // the worker is starting
  }
  throw new Error("the OCR worker did not start");
}

// ── The layer ─────────────────────────────────────────────────────────────────────────────────
function attach(handle) {
  if (typeof handle.getImages !== "function" || handle.__jp) return;
  handle.__jp = true;
  let enabled = readEnabled();
  const results = new Map(); // src → OCR result | "pending" | "failed"
  const retries = new Map();

  const container = handle.container;
  if (getComputedStyle(container).position === "static") container.style.position = "relative";
  const layer = document.createElement("div");
  layer.className = "jp-layer";
  const canvas = document.createElement("div");
  canvas.className = "jp-canvas";
  layer.appendChild(canvas);
  container.appendChild(layer);

  function sync() {
    const t = handle.getTransform();
    canvas.style.transform = `translate(${t.tx}px, ${t.ty}px) rotate(${t.rotation || 0}deg) scale(${t.s})`;
  }

  // the pages the reader is showing: their <img> is not hidden and holds the page, not the SVG
  // stand-in the reader keeps in pages it has not loaded
  const elOf = (im) => container.querySelector(`img[data-image-id="${CSS.escape(im.id)}"]`);
  const shown = (im) => {
    const el = elOf(im);
    return !!el && !(el.currentSrc || el.src).startsWith("data:") && getComputedStyle(el).visibility !== "hidden";
  };
  let shownKey = "";

  function render() {
    canvas.replaceChildren();
    layer.style.display = enabled ? "" : "none";
    if (!enabled) return;
    const visible = handle.getImages().filter(shown);
    shownKey = visible.map((i) => i.id).join(",");
    for (const im of visible) {
      const res = results.get(im.src);
      if (!res || typeof res !== "object" || !res.img_width) continue;
      const sx = im.width / res.img_width, sy = im.height / res.img_height;
      for (const blk of res.blocks || []) {
        const lines = (blk.lines || []).filter((l) => l && l.trim());
        if (!lines.length) continue;
        const [x1, y1, x2, y2] = blk.box;
        const b = document.createElement("div");
        b.className = "jp-box";
        Object.assign(b.style, { left: `${im.x + x1 * sx}px`, top: `${im.y + y1 * sy}px`, width: `${(x2 - x1) * sx}px`, height: `${(y2 - y1) * sy}px` });
        b.__text = lines.join("");
        canvas.appendChild(b);
      }
    }
    sync();
  }

  // the pages in view first, nearest the middle of the view, then the next one ahead
  function order() {
    const vb = handle.getViewportBounds?.();
    // loaded pages only (a stand-in is not a page yet); hidden neighbours count — read ahead
    const imgs = handle.getImages().filter((i) => { const el = i.src && elOf(i); return el && el.complete && el.naturalWidth && !(el.currentSrc || el.src).startsWith("data:"); });
    if (!vb) return imgs;
    const cx = vb.x + vb.width / 2, cy = vb.y + vb.height / 2;
    const d = (i) => Math.hypot(i.x + i.width / 2 - cx, i.y + i.height / 2 - cy);
    return imgs.sort((a, b) => d(a) - d(b)).slice(0, 3);
  }

  let busy = false;
  async function scan() {
    if (!enabled || busy) return;
    busy = true;
    try {
      for (;;) {
        const im = order().find((i) => !results.has(i.src));
        if (!im) break;
        const el = elOf(im);
        if (!el || !el.complete || !el.naturalWidth || (el.currentSrc || el.src).startsWith("data:")) break; // wait for "image-loaded"
        results.set(im.src, "pending");
        try { results.set(im.src, await ocrPage(el)); }
        catch (err) {
          // a page that was not a picture yet is tried again once it loads (twice at most)
          const tries = (retries.get(im.src) || 0) + 1; retries.set(im.src, tries);
          if (err.notYet && tries < 3) results.delete(im.src); else results.set(im.src, "failed");
          if (!err.notYet) console.warn("[jp] OCR failed", im.id, err);
          if (err.notYet) break;
        }
        render();
        if (!enabled) break;
      }
    } finally { busy = false; }
  }

  let scanT = 0;
  const later = () => {
    clearTimeout(scanT);
    scanT = setTimeout(() => {
      // a page turn shows other pages: draw theirs
      if (enabled && handle.getImages().filter(shown).map((i) => i.id).join(",") !== shownKey) render();
      scan();
    }, 250);
  };
  handle.on("update-viewport", () => { sync(); later(); });
  handle.on("resize", sync);
  handle.on("image-loaded", later);
  handle.on("sources-changed", () => { results.clear(); closeCard(); render(); later(); });

  const btn = handle.appendNavButton?.('<span style="font:700 17px/1 system-ui">あ</span>', enabled ? "Hide the Japanese layer" : "Japanese: read the bubbles", () => {
    enabled = !enabled;
    try { localStorage.setItem(STORE, enabled ? "1" : "0"); } catch (_) {}
    btn?.setTitle?.(enabled ? "Hide the Japanese layer" : "Japanese: read the bubbles");
    if (!enabled) closeCard();
    render(); scan();
  });
  if (enabled) tokenizer();
  render(); scan();
}

// a bubble's taps, before the reader's capture-phase handlers
let downOn = null;
function onBubble(e) {
  const t = e.target instanceof Element ? e.target.closest(".jp-box") : null;
  return t && t.closest(".jp-layer") ? t : null;
}
for (const type of ["pointerdown", "mousedown", "touchstart"]) {
  window.addEventListener(type, (e) => {
    const b = onBubble(e);
    if (!b) return;
    const pt = e.touches ? e.touches[0] : e;
    downOn = { b, x: pt.clientX, y: pt.clientY, t: performance.now() };
    e.stopImmediatePropagation();
  }, { capture: true, passive: true });
}
for (const type of ["pointermove", "mousemove", "touchmove"]) {
  window.addEventListener(type, (e) => { if (downOn && onBubble(e)) e.stopImmediatePropagation(); }, { capture: true, passive: true });
}
for (const type of ["pointerup", "mouseup", "touchend"]) {
  window.addEventListener(type, (e) => {
    if (!downOn) return;
    const pt = e.changedTouches ? e.changedTouches[0] : e;
    const d = downOn;
    e.stopImmediatePropagation();
    if (type === "pointerup" || type === "touchend") downOn = type === "touchend" ? null : downOn;
    if (type !== "pointerup") { if (type === "mouseup") downOn = null; return; }
    if (Math.hypot(pt.clientX - d.x, pt.clientY - d.y) < 10 && performance.now() - d.t < 600) openBubble(d.b.__text, d.b);
  }, { capture: true });
}
window.addEventListener("click", (e) => { if (onBubble(e)) { e.stopImmediatePropagation(); e.preventDefault(); } }, { capture: true });

if (window.Fresco?.onViewerReady) window.Fresco.onViewerReady(VIEWER_ID, attach);
