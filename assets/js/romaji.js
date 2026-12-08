// Kana → romaji (Hepburn, plain ASCII: long vowels written double — おう "ou", ー repeats the
// vowel), for readers who stumble over kana: the reader's Japanese layer and the study player.
// Pure: `toRomaji("かえったら")` → "kaettara"; `lineRomaji(tokens)` spaces a Kuromoji line into
// words and reads the particles は / へ / を as spoken (wa / e / o).

const BASE = {
  あ: "a", い: "i", う: "u", え: "e", お: "o",
  か: "ka", き: "ki", く: "ku", け: "ke", こ: "ko", が: "ga", ぎ: "gi", ぐ: "gu", げ: "ge", ご: "go",
  さ: "sa", し: "shi", す: "su", せ: "se", そ: "so", ざ: "za", じ: "ji", ず: "zu", ぜ: "ze", ぞ: "zo",
  た: "ta", ち: "chi", つ: "tsu", て: "te", と: "to", だ: "da", ぢ: "ji", づ: "zu", で: "de", ど: "do",
  な: "na", に: "ni", ぬ: "nu", ね: "ne", の: "no",
  は: "ha", ひ: "hi", ふ: "fu", へ: "he", ほ: "ho", ば: "ba", び: "bi", ぶ: "bu", べ: "be", ぼ: "bo",
  ぱ: "pa", ぴ: "pi", ぷ: "pu", ぺ: "pe", ぽ: "po",
  ま: "ma", み: "mi", む: "mu", め: "me", も: "mo",
  や: "ya", ゆ: "yu", よ: "yo",
  ら: "ra", り: "ri", る: "ru", れ: "re", ろ: "ro",
  わ: "wa", ゐ: "wi", ゑ: "we", を: "o", ん: "n", ゔ: "vu",
  ぁ: "a", ぃ: "i", ぅ: "u", ぇ: "e", ぉ: "o", ゎ: "wa"
}
// a consonant kana + small ゃゅょ (and a few loanword pairs)
const PAIRS = {
  きゃ: "kya", きゅ: "kyu", きょ: "kyo", ぎゃ: "gya", ぎゅ: "gyu", ぎょ: "gyo",
  しゃ: "sha", しゅ: "shu", しょ: "sho", じゃ: "ja", じゅ: "ju", じょ: "jo", しぇ: "she", じぇ: "je",
  ちゃ: "cha", ちゅ: "chu", ちょ: "cho", ぢゃ: "ja", ぢゅ: "ju", ぢょ: "jo", ちぇ: "che",
  にゃ: "nya", にゅ: "nyu", にょ: "nyo", ひゃ: "hya", ひゅ: "hyu", ひょ: "hyo",
  びゃ: "bya", びゅ: "byu", びょ: "byo", ぴゃ: "pya", ぴゅ: "pyu", ぴょ: "pyo",
  みゃ: "mya", みゅ: "myu", みょ: "myo", りゃ: "rya", りゅ: "ryu", りょ: "ryo",
  ふぁ: "fa", ふぃ: "fi", ふぇ: "fe", ふぉ: "fo", てぃ: "ti", でぃ: "di", とぅ: "tu", どぅ: "du",
  うぃ: "wi", うぇ: "we", うぉ: "wo", ゔぁ: "va", ゔぃ: "vi", ゔぇ: "ve", ゔぉ: "vo"
}
const toHira = (s) => String(s || "").replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))

export function toRomaji(kana) {
  const s = toHira(kana)
  let out = "", i = 0
  while (i < s.length) {
    const two = s.slice(i, i + 2), ch = s[i]
    if (PAIRS[two]) { out += PAIRS[two]; i += 2; continue }
    if (ch === "っ") {
      // doubles the next consonant (っち → tchi)
      const next = PAIRS[s.slice(i + 1, i + 3)] || BASE[s[i + 1]] || ""
      out += next.startsWith("ch") ? "t" : next[0] && !"aiueon".includes(next[0]) ? next[0] : ""
      i++; continue
    }
    if (ch === "ー") { const v = out.match(/[aiueo]$/); if (v) out += v[0]; i++; continue }
    if (ch === "ん") {
      // n before a vowel or y is n' (けんい ken'i), else n
      const next = BASE[s[i + 1]] || ""
      out += /^[aiueoy]/.test(next) ? "n'" : "n"
      i++; continue
    }
    if (BASE[ch] != null) { out += BASE[ch]; i++; continue }
    // anything else (punctuation, latin, a kanji without reading) as it is
    out += /[。、！？…]/.test(ch) ? ({ "。": ".", "、": ",", "！": "!", "？": "?", "…": "…" })[ch] : ch
    i++
  }
  return out
}

// A line from Kuromoji tokens: each word's reading in romaji, words spaced, particles as spoken,
// punctuation stuck to the word before it.
export function lineRomaji(tokens) {
  // words as kana first (a verb with its endings joined: 帰っ + たら → かえったら, so the small っ
  // doubles the right consonant), turned into romaji at the end
  const words = [] // {kana, ro?, punct}
  let prev = ""
  for (const t of tokens || []) {
    const surface = t.surface_form || ""
    if (/^記号/.test(t.pos || "") || !surface.trim()) {
      const p = toRomaji(surface).trim()
      if (p && words.length) words[words.length - 1].punct = (words[words.length - 1].punct || "") + p
      continue
    }
    const kana = t.reading && t.reading !== "*" ? t.reading : surface
    if (/^助詞/.test(t.pos || "") && ["は", "へ", "を"].includes(surface)) {
      words.push({ ro: { は: "wa", へ: "e", を: "o" }[surface] }); prev = t.pos; continue
    }
    // a verb's or adjective's endings join it (たべ + た → tabeta, さがさ + ない → sagasanai);
    // the copula です / だ after a noun stays a word of its own (gaisen desu)
    if (/^助動詞/.test(t.pos || "") && words.length && /^(動詞|形容詞|助動詞)/.test(prev) && !words[words.length - 1].punct) {
      words[words.length - 1].kana += kana; prev = t.pos; continue
    }
    words.push({ kana }); prev = t.pos || ""
  }
  return words.map((w) => (w.ro || toRomaji(w.kana)) + (w.punct || "")).join(" ")
}
