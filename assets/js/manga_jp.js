// The paged reader's Japanese layer: the text of every speech bubble, read by the server's OCR
// worker (Roki.Manga.Ocr — mokuro: comic-text-detector + manga-ocr), set again in type over the
// bubble (the OCR lab's look: a white box, vertical or horizontal as the original, the font sized
// to the bubble) in a layer that follows fresco's pan, zoom and rotation. Every word is its own
// element (Kuromoji): the mouse resting on one for a moment, or a tap, opens its card — reading,
// meanings (/dict/ja, Jisho), the whole line with furigana, Google / DeepL links. A tap on the
// box outside a word opens the line with its words as chips. "ふ" puts furigana over the kanji
// in the boxes (`localStorage["roki:jp:furi"]`).
//
// Only for a Japanese source (the root layout's `manga-ja-sources` meta against the reader's
// `data-source` — Rawkuma): any other source gets no layer, no buttons and no OCR at all. On by
// default there; the "あ" button in fresco's nav column switches it off, per device
// (`localStorage["roki:jp"]`). The pages near the one being read are read first, the next
// one ahead; a page is read once (results are kept on the server by the picture's hash).
//
// Taps: the reader takes its taps in the capture phase, so a bubble's are claimed on the window,
// before it: every pointer, touch and mouse event that starts on a bubble is the layer's (a tap
// opens the card; a drag starting on a bubble does not pan — bubbles are small). Anywhere else the
// reader has them as before.

const VIEWER_ID = "fresco-reader";
const MIN_SCREEN_PX = 15; // the typed text is never smaller than this on screen
const STORE = "roki:jp";

function jaSource() {
  const src = document.querySelector("[data-source]")?.dataset.source || "";
  const list = (document.querySelector('meta[name="manga-ja-sources"]')?.content || "").split(/\s+/).filter(Boolean);
  return list.includes(src);
}
function readEnabled() {
  try { if (localStorage.getItem(STORE) === "0") return false; } catch (_) {}
  return true;
}

// ── Kuromoji, loaded the first time it is needed ──────────────────────────────────────────────
let tokP = null, tok = null;
function tokenizer() {
  if (tokP) return tokP;
  tokP = new Promise((res) => {
    const build = () => window.kuromoji.builder({ dicPath: "/kuromoji/dict/" }).build((err, t) => { tok = err ? null : t; res(tok); });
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
  card.addEventListener("mouseenter", hoverKeep);
  card.addEventListener("mouseleave", (e) => {
    const to = e.relatedTarget instanceof Element ? e.relatedTarget : null;
    if (!(to && to.closest(".jp-w"))) hoverLeave();
  });
  document.body.appendChild(card);
  return card;
}
// The card sits beside the bubble being read, level with the word — the eye should not have to
// cross the page and back. Beside the box on the side with room (it never covers the box), level
// with the word; on a narrow screen under (or over) the box instead. It follows the page while it
// is panned and goes when the word is no longer drawn.
let anchor = null; // {box, word}
// A card opened by the mouse resting on a word is a peek: it goes ~0.3 s after the mouse leaves
// the word, unless the mouse goes onto the card (to scroll it or follow a link) — then when it
// leaves the card. A click or a tap pins the card: it stays until a tap elsewhere or ✕.
let peeking = false, leaveT = 0, cancelHover = () => {};
function hoverKeep() { clearTimeout(leaveT); }
function hoverLeave() { if (!peeking) return; clearTimeout(leaveT); leaveT = setTimeout(() => { if (peeking) closeCard(); }, 300); }
function placeCard() {
  if (!card || !anchor) return;
  if (!anchor.box.isConnected) { closeCard(); return; }
  const b = anchor.box.getBoundingClientRect(), w = (anchor.word && anchor.word.isConnected ? anchor.word : anchor.box).getBoundingClientRect();
  const vw = innerWidth, vh = innerHeight, gap = 10, m = 8;
  card.classList.add("anchored");
  const cw = Math.min(340, vw - 2 * m);
  card.style.width = cw + "px";
  const ch = card.offsetHeight;
  let left, top;
  if (vw >= 600 && (b.right + gap + cw <= vw - m || b.left - gap - cw >= m)) {
    // beside the box: right if there is room (Japanese pages read right to left, so the next
    // bubble is usually on the left), else left
    left = b.right + gap + cw <= vw - m ? b.right + gap : b.left - gap - cw;
    top = Math.min(Math.max(m, w.top - 12), vh - ch - m);
  } else {
    // a phone: under the box, or over it when there is no room under
    left = Math.min(Math.max(m, b.left + b.width / 2 - cw / 2), vw - cw - m);
    top = b.bottom + gap + ch <= vh - m ? b.bottom + gap : Math.max(m, b.top - gap - ch);
  }
  card.style.left = left + "px"; card.style.top = top + "px";
}
function closeCard() {
  anchor = null; peeking = false; clearTimeout(leaveT);
  card?.classList.remove("open");
  document.querySelectorAll(".jp-box.hit, .jp-w.hit").forEach((b) => b.classList.remove("hit"));
}

async function openBubble(text, box) {
  document.querySelectorAll(".jp-box.hit, .jp-w.hit").forEach((b) => b.classList.remove("hit"));
  box?.classList.add("hit");
  const c = ensureCard(), body = c.querySelector(".jp-body");
  c.classList.add("open");
  anchor = box ? { box, word: null } : null;
  const place = () => requestAnimationFrame(placeCard);
  place();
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
    `<div class="jp-meaning jp-dim">tap a word</div>` + `<div class="jp-ai-slot"></div>` +
    `<div class="jp-links"><a target="_blank" rel="noopener" href="https://translate.google.com/?sl=ja&tl=en&text=${enc}&op=translate">Google</a>` +
    `<a target="_blank" rel="noopener" href="https://www.deepl.com/translator#ja/en/${enc}">DeepL</a></div>`;
  { const slot = body.querySelector(".jp-ai-slot"); if (slot) { const ai = aiSection(text, box?.__ctx); slot.replaceWith(ai); explainInto(ai, text, box?.__ctx); } }
  body.querySelectorAll(".jp-chip").forEach((chip) => chip.addEventListener("click", () => {
    body.querySelectorAll(".jp-chip.on").forEach((x) => x.classList.remove("on"));
    chip.classList.add("on");
    lookup(words[+chip.dataset.i], body.querySelector(".jp-meaning"));
  }));
  placeCard();
  // the first word that is not a particle, straight away
  const first = words.findIndex((p) => !/^(助詞|助動詞)/.test(p.pos));
  if (first >= 0) body.querySelectorAll(".jp-chip")[first]?.click();
}

// one word: its card straight away, the bubble's line under it
function openWord(p, text, span) {
  document.querySelectorAll(".jp-w.hit, .jp-box.hit").forEach((x) => x.classList.remove("hit"));
  span?.classList.add("hit");
  const c = ensureCard(), body = c.querySelector(".jp-body");
  c.classList.add("open");
  anchor = span ? { box: span.closest(".jp-box"), word: span } : null;
  queueMicrotask(() => { const slot = card.querySelector(".jp-ai-slot"); if (slot) slot.replaceWith(aiSection(text, span?.closest(".jp-box")?.__ctx)); });
  const parts = tok ? tok.tokenize(text) : [];
  const line = parts.length ? parts.map((q) => { const f = furiFor(q.surface_form, q.reading); return f ? `<ruby>${esc(q.surface_form)}<rt>${esc(f)}</rt></ruby>` : esc(q.surface_form); }).join("") : esc(text);
  const enc = encodeURIComponent(text);
  body.innerHTML = `<div class="jp-meaning jp-dim">looking up…</div>` +
    `<div class="jp-line jp-small">${line}</div>` + `<div class="jp-ai-slot"></div>` +
    `<div class="jp-links"><a target="_blank" rel="noopener" href="https://translate.google.com/?sl=ja&tl=en&text=${enc}&op=translate">Google</a>` +
    `<a target="_blank" rel="noopener" href="https://www.deepl.com/translator#ja/en/${enc}">DeepL</a></div>`;
  placeCard();
  lookup(p, body.querySelector(".jp-meaning")).then(placeCard);
}

// ── The line explained by an LLM (Roki.AI.Explain, POST /ai/explain): a fixed shape, drawn the
// same way every time — the translation, the line in phrases (reading over, gloss under), the
// literal rendering, idioms, grammar patterns, tone, what is left unsaid. Asked on a click or a tap
// (never on a hover peek: that shows a button), with the bubbles before it on the page as
// context; a line is asked once and then kept on the server for good.
function aiSection(text, ctx) {
  const el = document.createElement("div");
  el.className = "jp-ai";
  el.innerHTML = `<button class="jp-ai-btn">✦ Explain the line</button>`;
  el.querySelector("button").addEventListener("click", () => explainInto(el, text, ctx));
  return el;
}
async function explainInto(el, text, ctx) {
  if (el.dataset.state === "loading" || el.dataset.state === "done") return;
  el.dataset.state = "loading";
  el.innerHTML = `<div class="jp-dim">✦ explaining…</div>`;
  placeCard();
  try {
    const r = await fetch("/ai/explain", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, lang: "ja", to: "en", kind: "manga", context: ctx || [] }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { el.dataset.state = ""; el.innerHTML = `<div class="jp-dim">✦ ${esc(d.error || `failed (${r.status})`)}</div>`; return; }
    el.dataset.state = "done";
    el.innerHTML = renderAI(d.explanation || {});
  } catch (err) { el.dataset.state = ""; el.innerHTML = `<div class="jp-dim">✦ ${esc(err.message || err)}</div>`; }
  placeCard();
}
function renderAI(x) {
  const list = (a) => (Array.isArray(a) ? a : []);
  const phrases = list(x.phrases).map((p) =>
    `<span class="jp-ph"><span class="jp-ph-r">${esc(p.reading || "")}</span><span class="jp-ph-t">${esc(p.text || "")}</span><span class="jp-ph-g">${esc(p.gloss || "")}</span></span>`).join("");
  const rows = (title, a, k, v) => (list(a).length ? `<div class="jp-ai-h">${title}</div>` + list(a).map((i) => `<div class="jp-ai-row"><b>${esc(i[k] || "")}</b> — ${esc(i[v] || "")}</div>`).join("") : "");
  return `<div class="jp-ai-h">✦ Translation</div><div class="jp-ai-tr">${esc(x.translation || "")}</div>` +
    (phrases ? `<div class="jp-phs">${phrases}</div>` : "") +
    (x.literal ? `<div class="jp-ai-lit">literally: ${esc(x.literal)}</div>` : "") +
    rows("Idioms", x.idioms, "phrase", "meaning") + rows("Grammar", x.grammar, "pattern", "meaning") +
    ((x.tone || x.note) ? `<div class="jp-ai-note">${x.tone ? `<span class="jp-ai-tone">${esc(x.tone)}</span>` : ""}${x.note ? ` ${esc(x.note)}` : ""}</div>` : "");
}

// each kanji of the word: meanings, on (katakana) and kun (hiragana; the okurigana after the dot
// shown faint), strokes, school grade, how common (KANJIDIC2 — /dict/kanji, held on the server)
const GRADE = {1: "grade 1", 2: "grade 2", 3: "grade 3", 4: "grade 4", 5: "grade 5", 6: "grade 6", 8: "secondary school", 9: "names", 10: "names"};
async function kanjiRows(word, el) {
  if (!KANJI.test(word)) return;
  try {
    const r = await fetch("/dict/kanji?q=" + encodeURIComponent(word), { credentials: "same-origin" });
    const d = r.ok ? await r.json() : { kanji: [] };
    if (!d.kanji || !d.kanji.length) return;
    const kun = (k) => esc(k).replace(/\.(.*)$/, '<span class="jp-oku">$1</span>');
    el.innerHTML = d.kanji.map((k) =>
      `<div class="jp-kanji"><span class="jp-k">${esc(k.k)}</span><div>` +
      `<div class="jp-km">${esc((k.m || []).slice(0, 4).join(", "))}</div>` +
      `<div class="jp-kr">${(k.on || []).length ? `<span class="jp-on">${(k.on || []).map(esc).join("、")}</span>` : ""}` +
      `${(k.kun || []).length ? `<span class="jp-kun">${(k.kun || []).slice(0, 4).map(kun).join("、")}</span>` : ""}</div>` +
      `<div class="jp-kx">${[k.s && `${k.s} strokes`, GRADE[k.g], k.f && `#${k.f} most used`].filter(Boolean).join(" · ")}</div>` +
      `</div></div>`).join("") + `<div class="jp-credit">Kanji: KANJIDIC2, © EDRDG (CC BY-SA 4.0)</div>`;
    placeCard();
  } catch (_) {}
}

async function lookup(p, el) {
  const q = p.basic_form && p.basic_form !== "*" ? p.basic_form : p.surface_form;
  // the kanji rows go under the meaning; a word written in kana has none
  let rows = el.parentElement && el.parentElement.querySelector(".jp-kanjis");
  if (!rows && el.parentElement) { rows = document.createElement("div"); rows.className = "jp-kanjis"; el.after(rows); }
  if (rows) { rows.innerHTML = ""; kanjiRows(KANJI.test(p.surface_form) ? p.surface_form : q, rows); }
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
  // Japanese sources only (Rawkuma today): anywhere else there is no layer, no button, no OCR
  if (!jaSource()) return;
  handle.__jp = true;
  let enabled = readEnabled();
  let furi = (() => { try { return localStorage.getItem("roki:jp:furi") === "1"; } catch (_) { return false; } })();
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

  let scaleNow = 1;
  function render() {
    scaleNow = handle.getTransform().s || 1;
    canvas.replaceChildren();
    layer.style.display = enabled ? "" : "none";
    if (!enabled) return;
    const visible = handle.getImages().filter(shown);
    shownKey = visible.map((i) => i.id).join(",");
    for (const im of visible) {
      const res = results.get(im.src);
      if (!res || typeof res !== "object" || !res.img_width) continue;
      const sx = im.width / res.img_width, sy = im.height / res.img_height;
      const said = [];
      for (const blk of res.blocks || []) {
        const lines = (blk.lines || []).filter((l) => l && l.trim());
        if (!lines.length) continue;
        const b = typedBox(blk, lines, im, sx, sy);
        b.__ctx = said.slice(-3); // the bubbles before it on the page, as context for the AI
        said.push(lines.join(""));
        canvas.appendChild(b);
      }
    }
    sync();
  }

  // A bubble set in type (the OCR lab's drawBoxes, in canvas px): the font from the bubble's
  // size and its longest line, the box grown to hold the text and kept on the page.
  function typedBox(blk, lines, im, sx, sy) {
    const [x1, y1, x2, y2] = blk.box, vert = !!blk.vertical;
    const w = (x2 - x1) * sx, h = (y2 - y1) * sy;
    const longest = Math.max(...lines.map((l) => [...l].length));
    const along = (vert ? h : w) / Math.max(1, longest) / 1.12, across = (vert ? w : h) / lines.length / 1.12;
    // at least MIN_SCREEN_PX on screen at the zoom the page is drawn at (drawn again when the
    // zoom changes much), the box grown to hold it
    const font = Math.max(MIN_SCREEN_PX / scaleNow, Math.min(along, across));
    const pad = 4 * sx;
    const needAcross = lines.length * font * (furi ? (vert ? 1.75 : 1.7) : 1.12) + pad, needAlong = longest * font * 1.12 + pad;
    const bw = vert ? Math.max(w, needAcross) : Math.max(w, needAlong);
    const bh = vert ? Math.max(h, needAlong) : Math.max(h, needAcross);
    const left = Math.max(im.x, Math.min(im.x + x1 * sx - (bw - w) / 2, im.x + im.width - bw));
    const top = Math.max(im.y, Math.min(im.y + y1 * sy - (bh - h) / 2, im.y + im.height - bh));
    const b = document.createElement("div");
    b.className = "jp-box jp-text " + (vert ? "v" : "h") + (lines.join("").length < 2 ? " low" : "");
    Object.assign(b.style, { left: `${left}px`, top: `${top}px`, width: `${bw}px`, height: `${bh}px`, fontSize: `${font}px` });
    b.__text = lines.join("");
    const fill = (span, text) => {
      if (!vert) { span.textContent = text; return; }
      for (const ch of [...text]) { const c = document.createElement("span"); c.className = "jp-c" + (/[ー〜「」『』（）()…\-]/.test(ch) ? " turn" : ""); c.textContent = ch; span.appendChild(c); }
    };
    for (const line of lines) {
      const ln = document.createElement("span"); ln.className = "jp-ln";
      const parts = tok ? tok.tokenize(line) : [{ surface_form: line, basic_form: line, pos: "名詞" }];
      for (const p of parts) {
        if (/^記号/.test(p.pos) || !p.surface_form.trim()) { const k = document.createElement("span"); k.className = "jp-p"; fill(k, p.surface_form); ln.appendChild(k); continue; }
        const sp = document.createElement("span"); sp.className = "jp-w"; fill(sp, p.surface_form);
        const f = furiFor(p.surface_form, p.reading);
        if (f) {
          const rt = document.createElement("span"); rt.className = "jp-rt";
          if (vert) for (const ch of [...f]) { const c = document.createElement("span"); c.className = "jp-c"; c.textContent = ch; rt.appendChild(c); } else rt.textContent = f;
          sp.appendChild(rt);
        }
        sp.__p = p;
        ln.appendChild(sp);
      }
      b.appendChild(ln);
    }
    return b;
  }

  // the mouse resting on a word opens its card (a touch screen taps instead)
  let hoverT = 0;
  cancelHover = () => clearTimeout(hoverT);
  canvas.addEventListener("mouseover", (e) => {
    const sp = e.target instanceof Element ? e.target.closest(".jp-w") : null;
    clearTimeout(hoverT);
    if (!sp) return;
    hoverKeep();
    if (sp.classList.contains("hit")) return;
    hoverT = setTimeout(() => { openWord(sp.__p, sp.closest(".jp-box").__text, sp); peeking = true; }, 250);
  });
  canvas.addEventListener("mouseout", (e) => {
    clearTimeout(hoverT);
    const to = e.relatedTarget instanceof Element ? e.relatedTarget : null;
    if (to && (to.closest(".jp-w") || to.closest(".jp-card"))) return;
    hoverLeave();
  });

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
      if (enabled && (handle.getImages().filter(shown).map((i) => i.id).join(",") !== shownKey ||
          Math.abs(Math.log((handle.getTransform().s || 1) / scaleNow)) > 0.15)) render();
      scan();
    }, 250);
  };
  handle.on("update-viewport", () => { sync(); if (anchor) placeCard(); later(); });
  handle.on("resize", sync);
  handle.on("image-loaded", later);
  handle.on("sources-changed", () => { results.clear(); closeCard(); render(); later(); });

  const btn = handle.appendNavButton?.('<span style="font:700 17px/1 system-ui">あ</span>', enabled ? "Hide the Japanese layer" : "Japanese: read the bubbles", () => {
    enabled = !enabled;
    try { localStorage.setItem(STORE, enabled ? "1" : "0"); } catch (_) {}
    btn?.setTitle?.(enabled ? "Hide the Japanese layer" : "Japanese: read the bubbles");
    if (!enabled) closeCard(); else tokenizer().then(() => render());
    render(); scan();
  });
  const furiBtn = handle.appendNavButton?.('<span style="font:700 15px/1 system-ui">ふ</span>', furi ? "Hide furigana" : "Furigana over the kanji", () => {
    furi = !furi;
    try { localStorage.setItem("roki:jp:furi", furi ? "1" : "0"); } catch (_) {}
    furiBtn?.setTitle?.(furi ? "Hide furigana" : "Furigana over the kanji");
    layer.classList.toggle("furi", furi);
    render();
  });
  layer.classList.toggle("furi", furi);
  // the words need Kuromoji: draw again once it is there
  if (enabled) tokenizer().then(() => render());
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
    downOn = { b, w: e.target instanceof Element ? e.target.closest(".jp-w") : null, x: pt.clientX, y: pt.clientY, t: performance.now() };
    cancelHover(); // a click is not a peek: the hover that led here must not reopen it as one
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
    if (Math.hypot(pt.clientX - d.x, pt.clientY - d.y) < 10 && performance.now() - d.t < 600) {
      if (d.w && d.w.__p) openWord(d.w.__p, d.b.__text, d.w); else openBubble(d.b.__text, d.b);
      peeking = false; clearTimeout(leaveT); // clicked: pinned
      setTimeout(() => card?.querySelector(".jp-ai:not([data-state]) .jp-ai-btn")?.click(), 0); // and explained
    }
  }, { capture: true });
}
window.addEventListener("click", (e) => { if (onBubble(e)) { e.stopImmediatePropagation(); e.preventDefault(); } }, { capture: true });

// With the card open, a tap anywhere else (not on the card, not on a bubble) only closes it — the
// reader never sees that tap, so the page does not turn. A drag still pans: the gesture's start
// goes through, only its end is held back when it was a tap.
let dismiss = null, swallowUntil = 0;
const outside = (e) => {
  const t = e.target instanceof Element ? e.target : null;
  return !!card && card.classList.contains("open") && !(t && (t.closest(".jp-card") || onBubble(e)));
};
for (const type of ["pointerdown", "touchstart"]) {
  window.addEventListener(type, (e) => {
    if (!outside(e)) return;
    const pt = e.touches ? e.touches[0] : e;
    dismiss = { x: pt.clientX, y: pt.clientY, t: performance.now() };
  }, { capture: true, passive: true });
}
for (const type of ["pointerup", "mouseup", "touchend"]) {
  window.addEventListener(type, (e) => {
    if (!dismiss) return;
    const pt = e.changedTouches ? e.changedTouches[0] : e;
    if (Math.hypot(pt.clientX - dismiss.x, pt.clientY - dismiss.y) < 10 && performance.now() - dismiss.t < 600) {
      e.stopImmediatePropagation();
      swallowUntil = performance.now() + 700; // the click (and a touch's emulated mouse events) after it
      closeCard();
    }
    if (type !== "pointerup") dismiss = null;
  }, { capture: true });
}
for (const type of ["click", "mouseup", "mousedown"]) {
  window.addEventListener(type, (e) => {
    if (performance.now() < swallowUntil && !(e.target instanceof Element && e.target.closest(".jp-card"))) { e.stopImmediatePropagation(); if (type === "click") e.preventDefault(); }
  }, { capture: true });
}

if (window.Fresco?.onViewerReady) window.Fresco.onViewerReady(VIEWER_ID, attach);
