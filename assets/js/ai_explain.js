// A line explained by an LLM (Roki.AI.Explain on the server, POST /ai/explain) — shared by the manga
// reader's Japanese layer and the study player's word card. Asked only when the person presses
// "✦ AI translate"; the answer has one fixed shape and is drawn the same way everywhere: the
// translation, the line in phrases (reading over, gloss under), the literal rendering, idioms,
// grammar patterns, tone and what is left unsaid. A line is asked once and then kept on the
// server, so asking again is instant.

import { toRomaji } from "./romaji.js"

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")

export async function explainLine({ text, lang, to = "en", kind = "manga", context = [] }) {
  const r = await fetch("/ai/explain", {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, lang, to, kind, context })
  })
  const d = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(d.error || `failed (${r.status})`)
  return d.explanation || {}
}

export function renderExplanation(x) {
  const list = (a) => (Array.isArray(a) ? a : [])
  const phrases = list(x.phrases).map((p) =>
    `<span class="ai-ph"><span class="ai-ph-r">${esc(p.reading || "")}</span><span class="ai-ph-t">${esc(p.text || "")}</span>` +
    (/[ぁ-んァ-ヶ]/.test(p.reading || "") ? `<span class="ai-ph-ro">${esc(toRomaji(p.reading))}</span>` : "") +
    `<span class="ai-ph-g">${esc(p.gloss || "")}</span></span>`).join("")
  const rows = (title, a, k, v) => (list(a).length
    ? `<div class="ai-h">${title}</div>` + list(a).map((i) => `<div class="ai-row"><b>${esc(i[k] || "")}</b> — ${esc(i[v] || "")}</div>`).join("")
    : "")
  return `<div class="ai-h">✦ Translation</div><div class="ai-tr">${esc(x.translation || "")}</div>` +
    (phrases ? `<div class="ai-phs">${phrases}</div>` : "") +
    (x.literal ? `<div class="ai-lit">literally: ${esc(x.literal)}</div>` : "") +
    rows("Idioms", x.idioms, "phrase", "meaning") + rows("Grammar", x.grammar, "pattern", "meaning") +
    ((x.tone || x.note) ? `<div class="ai-note">${x.tone ? `<span class="ai-tone">${esc(x.tone)}</span>` : ""}${x.note ? ` ${esc(x.note)}` : ""}</div>` : "")
}

// The button and the place the answer goes: `onChange` is told when the size changes (to place
// the card again).
export function aiTranslate({ text, lang, kind, context, onChange = () => {} }) {
  const el = document.createElement("div")
  el.className = "ai-x"
  el.innerHTML = `<button type="button" class="ai-btn" title="Translate and explain the whole line with AI">✦ AI translate</button>`
  el.querySelector("button").addEventListener("click", async (e) => {
    e.stopPropagation()
    if (el.dataset.state) return
    el.dataset.state = "loading"
    el.innerHTML = `<div class="ai-dim">✦ translating…</div>`
    onChange()
    try {
      el.innerHTML = `<div class="ai-body">${renderExplanation(await explainLine({ text, lang, kind, context }))}</div>`
      el.dataset.state = "done"
    } catch (err) {
      delete el.dataset.state
      el.innerHTML = `<div class="ai-dim">✦ ${esc(err.message || err)}</div>`
    }
    onChange()
  })
  return el
}
