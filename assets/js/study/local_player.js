// The player that does the work on this device: the release is read straight from its URL
// with byte ranges (or through the server's byte relay, for a host that forbids cross-origin
// reads), taken apart here, its video copied as it is, its audio carried as it is when the
// media engine takes that codec in MP4, else decoded here — by the browser (FLAC, …) or by
// the Dolby/DTS decoder in WebAssembly — and re-encoded, and written as fragmented MP4 into a
// MediaSource buffer that the <video> plays. The server never touches the bytes.
//
// Mediabunny (MPL-2.0) and the decoder are loaded the first time they are needed, like hls.js.
//
// The timeline is the film's own: fragments are placed at their real time (timestampOffset),
// `duration` is the whole film, so the seek bar is the whole film. A seek into what is buffered
// is the browser's; one outside it ends the current read and begins another from there. The
// buffer is kept a minute ahead of the playhead — a write waits for room, which holds the read
// and so the download — and what is half a minute behind is let go.

import {SubtitleScanner, toVtt} from "./ebml_subs.js"
import {lengths} from "./lengths.js"
import {heads} from "./heads.js"

// Loaded from the site's own files at run time, not bundled: the address is a variable so the
// bundler leaves the import alone.
const load = (url) => import(url)

let libs = null
// Mediabunny now; the Dolby/DTS decoder (a WebAssembly the size of the player) begins loading
// beside it but holds nothing up — a release with such a track waits for it (`dolbyReady`),
// the usual AAC or Opus release plays without it.
function loadLibs() {
  if (!libs) {
    libs = (async () => {
      const MB = await load("/vendor/mediabunny.min.mjs")
      const dolbyReady = (async () => {
        try {
          const {makeDolbyDecoder} = await load("/vendor/dolby-decoder.mjs")
          const Dolby = makeDolbyDecoder(MB)
          await Dolby.ready()
          MB.registerDecoder(Dolby)
          return Dolby
        } catch (e) {
          console.warn("local player: Dolby decoder unavailable", e)
          return null
        }
      })()
      // TrueHD (a Blu-ray remux's lossless track, often the only original-language one): the
      // official extension (@mediabunny/truehd 1.66.5, FFmpeg's decoder in WebAssembly, run in a
      // worker of its own), loaded only when a release carries such a track.
      let trueHd = null
      const trueHdReady = () => (trueHd ||= (async () => {
        try {
          globalThis[Symbol.for("@mediabunny/truehd:workerUrl")] = "/vendor/mediabunny-truehd.worker.js"
          const ext = await load("/vendor/mediabunny-truehd.min.mjs")
          ext.registerTrueHdDecoder()
          return true
        } catch (e) {
          console.warn("local player: TrueHD decoder unavailable", e)
          return false
        }
      })())
      // HEVC where the browser decodes none (Firefox, Chrome on Linux): hevc.js, an HEVC decoder in
      // WebAssembly, as a mediabunny decoder (@hevcjs/mediabunny-plugin 0.1.4, MIT; its worker and
      // wasm under /vendor/hevc). It claims only the profiles WebCodecs refuses, so a device with
      // hardware HEVC never meets it. The frames it yields are re-encoded to H.264 by WebCodecs.
      let hevc = null
      const hevcReady = () => (hevc ||= (async () => {
        try {
          const ext = await load("/vendor/hevc/plugin.js")
          await ext.registerHevcDecoder({workerUrl: "/vendor/hevc/decode-worker.js"})
          return true
        } catch (e) {
          console.warn("local player: HEVC decoder unavailable", e)
          return false
        }
      })())
      return {MB, dolbyReady, trueHdReady, hevcReady}
    })()
  }
  return libs
}
const DOLBY_LIKE = /^(ac-?3|eac-?3|e-ac-3|dts|dca|truehd|mlp)/i

const supportsType = (t) => { const MS = window.ManagedMediaSource || window.MediaSource; return !!(MS && MS.isTypeSupported && MS.isTypeSupported(t)) }
const mime = (kind, codecs) => `${kind}/mp4; codecs="${codecs}"`

async function encoderFor(MB) {
  // AAC where the browser encodes it (Chrome, Safari), else Opus (Firefox).
  try { if (await MB.canEncodeAudio("aac")) return "aac" } catch (e) {}
  try { if (await MB.canEncodeAudio("opus")) return "opus" } catch (e) {}
  return null
}

const AHEAD = 60, BEHIND = 30

/**
 * Start playing `url` in `video`. Returns a controller: `seek(t)`, `audioTracks`, `setAudio(i)`,
 * `subtitleTracks` (each with `read()` giving its WebVTT so far), `stop()`.
 * `opts`: `fileKey` (what identifies the file: its length and the reads of its head are kept on this device), `resume` (seconds), `audioLang` (ISO 639-2 preferred), `onFail(why)`, `onReady(info)`,
 * `onLog(line)`, `onPhase(name)` ("first": the length and tracks are known, the video is being
 * read), `onRead(bytes)` (each read of the file, for the loading overlay).
 */
export async function startLocalPlayer(video, url, opts = {}) {
  const {MB, dolbyReady, trueHdReady, hevcReady} = await loadLibs()
  const log = opts.onLog || (() => {})
  const fail = (why) => { log("local player failed: " + why); if (opts.onFail) opts.onFail(why) }

  const scanner = new SubtitleScanner()
  // `opts.tune`: the knobs the start-up benchmark turns (lab); the defaults are what won it
  // (2026-12-06, Chromium, a 1.5 MB/s link with 150 ms a request): the length read behind the
  // picture rather than before it (an MKV keeps it at its tail — one round trip less before the
  // first frame: 1150 → 850 ms), one-second fragments and 128 KB chunks so the first fragment
  // reaches the buffer sooner (710 → 670 ms for an MP4). The reader's own prefetch profiles
  // changed nothing and are left off.
  // `passthrough`: audio codecs carried as they are when this media engine takes them in MP4
  // (beyond AAC, Opus and MP3, always copied); `encoder`: the re-encode target forced ("aac" or
  // "opus"); `bitrate`: its bitrate; `cacheMB`: the reader's cache. For the benchmarks.
  // `copyOpus`: off — mediabunny's Matroska→MP4 copy of Opus has two open faults (#694: frames in
  // a cluster's last laced block get duration 0 without a DefaultDuration, the sound cutting out at
  // every cluster end on mkvmerge files; #693: one longer frame stretches every frame after it,
  // audio drifting); re-encoded, the frames get their durations back. Back to copy when they close.
  // `hevcWasm`: HEVC the media engine does not take is decoded in WebAssembly and re-encoded to
  // H.264 here (see `hevcReady`); a watchdog hands the play to the server when the device cannot
  // keep up (`hevcWatchdog`).
  const tune = Object.assign({prefetch: "none", chunkKB: 128, fragment: 1, deferDuration: true, window: 6 * 1024 * 1024, passthrough: ["ac3", "eac3", "dts", "flac"], copyOpus: false, encoder: null, bitrate: 160000, cacheMB: 96, hevcWasm: true}, opts.tune || {})
  // Every request the reader makes carries an abort handle of ours, tagged with the run that asked
  // for it: a seek ends the runs before it, and their open-ended streams — which the reader has
  // no way to stop (mediabunny #681) and kept sending until their buffer was full — are cut at
  // once instead of sharing the link with the seek's own reads (one such stream sent 59 MB on a
  // 6 MB/s link, 2.5 s of it after the seek). An aborted request is not retried.
  const inflight = new Map()
  const fetchFn = (input, init) => {
    const ac = new AbortController()
    inflight.set(ac, readGen)
    const p = fetch(input, {...(init || {}), signal: ac.signal})
    p.catch(() => {}).finally(() => { if (ac.signal.aborted) inflight.delete(ac) })
    return p
  }
  const abortBefore = (gen) => { for (const [ac, g] of inflight) if (g < gen) { inflight.delete(ac); try { ac.abort() } catch (e) {} } }
  const getRetryDelay = (attempts, err) => (err && err.name === "AbortError" ? null : attempts < 4 ? Math.min(0.5 * 2 ** attempts, 4) : null)
  const source = new MB.UrlSource(url, {maxCacheSize: tune.cacheMB * 1024 * 1024, prefetchProfile: tune.prefetch, fetchFn, getRetryDelay})
  // Every window the reader fetches is shown to the scanner (it only follows the structure and
  // keeps the subtitle blocks; nothing is read twice).
  // The parts of the file read so far, merged: a read returns its cached window again and again, and
  // only what was not seen before counts towards the loading overlay's bytes.
  let seen = []
  // Bytes fetched from the file so far (new ones only), and bytes served from this device's
  // keep (the head reads, the first window) instead — what the play report calls "read". The
  // run's own `bytes` is what it wrote into the buffer, which at the first frame is next to
  // nothing: the report said "0 MB read" of a play that had read two.
  let fetched = 0, fromDevice = 0
  const fresh = (from, n) => {
    const to = from + n
    let added = n
    for (const [a, b] of seen) added -= Math.max(0, Math.min(b, to) - Math.max(a, from))
    const merged = []
    let cur = [from, to]
    for (const r of seen) {
      if (r[1] < cur[0] || r[0] > cur[1]) merged.push(r)
      else cur = [Math.min(r[0], cur[0]), Math.max(r[1], cur[1])]
    }
    merged.push(cur)
    seen = merged
    return Math.max(0, added)
  }
  const originalRead = source._read.bind(source)
  // Until the tracks are known, every read is the file's head: served from this device when it was
  // kept from a time before, kept when it had to be fetched. After that, the file itself.
  // The very first read always goes to the host: the reader learns the file's size from that
  // response, and asks for it right after (an MKV's index is at the end) — served from the device
  // instead, it has no size and gives up ("reading file size too early").
  let heading = true, primed = false, headReads = 0, headHits = 0
  const key = opts.fileKey || null
  heads.touch(key)

  // ── the first seconds in one read ──────────────────────────────────────────────────────────
  // The reader streams the file in open-ended ranges and opens another whenever the demuxer wants
  // bytes past the one in flight: at the start that was three or four requests in a row (the head,
  // the first samples, then a jump a few megabytes on), each a round trip, and on a slow link one
  // of them decided whether the first frame came in 0.7 s or 0.95 s. So the first read of media in
  // a play (and the first after a seek) opens one bounded window — `WINDOW` bytes from where it
  // begins, a single request — and every read inside it is served from the window as its bytes
  // arrive; reads beyond it are the reader's own. The window of the play's start is kept on this
  // device with the head (Cache storage), so a reload reads nothing before the first frame.
  const WINDOW = 6 * 1024 * 1024
  let win = null, windowArmed = tune.window > 0, firstWindow = true
  // Which run a read belongs to. A read the stopped run asked for can land after the seek, and
  // the scanner — told a jump is coming — took it as "still here" and then dropped the new
  // place's bytes as a look-ahead: the subtitles stopped at the seek (one time in two). Nothing
  // from a run that is over reaches the scanner.
  let readGen = 0
  const wake = () => { const ws = win.waiters; win.waiters = []; for (const w of ws) w() }
  // A read inside the window waits for the window's bytes, however far in: the demuxer's early
  // reads far ahead are lookahead that resolves behind the picture, and fetching them on their own
  // cost the round trips the window is there to save (measured: 670 → 840 ms on an MKV).
  const covers = (w, start, end) => w && start >= w.offset && end <= w.offset + (w.done ? w.got : w.size)
  const fromWindow = async (w, start, end) => {
    while (w.got < end - w.offset && !w.done) await new Promise((r) => w.waiters.push(r))
    if (w.got < end - w.offset) return null
    const bytes = w.buf.subarray(0, w.got)
    return {offset: w.offset, bytes, view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)}
  }
  // One bounded fetch of exactly a read's range, served when it arrives (null when refused).
  const NEAR_WINDOW = 12 * 1024 * 1024, PRE_CHUNK = 512 * 1024
  let pre = null // the last bounded piece fetched before the window
  const bounded = async (start, end, gen) => {
    try {
      const res = await fetch(url, {headers: {Range: `bytes=${start}-${end - 1}`}})
      if (res.status !== 206) return null
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.byteLength !== end - start) return null
      if (gen === readGen) {
        try { scanner.feed(start, bytes) } catch (e) {}
        const f = fresh(start, bytes.byteLength); fetched += f
        if (opts.onRead) opts.onRead(f)
      }
      if (tune.traceReads) log(`bounded ${(start / 1e6).toFixed(2)}-${(end / 1e6).toFixed(2)} MB served`)
      return {offset: start, bytes, view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)}
    } catch (e) { return null }
  }

  const openWindow = async (start, size, gen) => {
    // The window before this one (a seek's): cut off at once, its waiters let go to read on their
    // own — left to notice its replacement at its next chunk, a stalled stream held them for seconds.
    if (win && !win.done) { const old = win; old.done = true; try { old.abort && old.abort.abort() } catch (e) {}; const ws = old.waiters; old.waiters = []; for (const f of ws) f() }
    const w = (win = {offset: start, size, buf: new Uint8Array(size), got: 0, done: false, waiters: [], abort: null})
    const keep = firstWindow && key
    firstWindow = false
    // Kept from a time before (the reader's first read of media begins at much the same place
    // each time, not the very same byte): a kept window that holds this place is the window.
    if (keep) {
      const kept = await heads.get(key, -1, -1).catch(() => null)
      if (kept && kept.offset <= start && start + 1 < kept.offset + kept.bytes.byteLength && kept.bytes.byteLength <= size) {
        w.offset = kept.offset; w.buf.set(kept.bytes, 0); w.got = kept.bytes.byteLength; w.done = true; headHits++; fromDevice += kept.bytes.byteLength
        try { scanner.feed(kept.offset, kept.bytes) } catch (e) {}
        log(`window of ${(w.got / 1e6).toFixed(1)} MB from ${kept.offset}: from this device`)
        wake(); return
      }
    }
    log(`window of ${(size / 1e6).toFixed(1)} MB from ${start}`)
    const ac = new AbortController()
    w.abort = ac
    try {
      const res = await fetch(url, {headers: {Range: `bytes=${start}-${start + size - 1}`}, signal: ac.signal})
      if (res.status !== 206 || !res.body) { w.done = true; wake(); return }
      const reader = res.body.getReader()
      for (;;) {
        const {done, value} = await reader.read()
        if (done || w !== win) break
        const n = Math.min(value.length, size - w.got)
        w.buf.set(value.subarray(0, n), w.got)
        if (gen === readGen) {
          try { scanner.feed(start + w.got, value.subarray(0, n)) } catch (e) {}
          const f = fresh(start + w.got, n)
          fetched += f
          if (opts.onRead) opts.onRead(f)
        }
        w.got += n
        wake()
        if (w.got >= size) { ac.abort(); break }
      }
    } catch (e) {
      if (!ac.signal.aborted) log("window read: " + (e && e.message || e))
    } finally {
      w.done = true; wake()
      if (w !== win) ac.abort()
    }
    if (keep && w.got === size) heads.put(key, -1, -1, {offset: start, bytes: w.buf}).catch(() => {})
  }
  // The next read of media opens a window where it begins (a play's start, a seek's new place).
  const armWindow = () => { windowArmed = tune.window > 0 }

  source._read = (start, end, minPos, maxPos) => {
    const gen = readGen
    if (tune.traceReads) log(`read ${(start / 1e6).toFixed(2)}-${(end / 1e6).toFixed(2)} MB (${((end - start) / 1024).toFixed(0)} KB)${heading ? " head" : ""}${covers(win, start, end) ? " window" : ""}${minPos != null ? ` min ${(minPos / 1e6).toFixed(2)}` : ""}${maxPos != null ? ` max ${(maxPos / 1e6).toFixed(2)}` : ""}`)
    const see = (res) => {
      if (gen !== readGen || !res || !res.bytes || !Number.isFinite(res.offset)) return res
      const n = fresh(res.offset, res.bytes.byteLength)
      fetched += n
      if (opts.onRead) opts.onRead(n)
      try { scanner.feed(res.offset, res.bytes) } catch (e) { console.warn("subtitle scanner", e) }
      return res
    }
    if (!heading && primed) {
      if (windowArmed && end - start <= tune.window / 2) { windowArmed = false; openWindow(start, tune.window, gen) }
      // The window's own bytes went to the scanner as they arrived; the reader's own reads go
      // through `see` — every byte of media read must, or the subtitles stop where the window
      // ended (they did, for a day: two lines and then nothing).
      const own = () => { const r = originalRead(start, end, minPos, maxPos); return r && typeof r.then === "function" ? r.then(see) : see(r) }
      if (covers(win, start, end)) { const w = win; return fromWindow(w, start, end).then((r) => r || own()) }
      // A read just before the window (the demuxer settling a seek reads the cluster before the
      // cue's, then the one between): fetched bounded here, not left to the reader — whose
      // open-ended stream from there would run on through the window's bytes a second time
      // (6 MB twice on every seek of a remux).
      if (win && end <= win.offset && end > win.offset - NEAR_WINDOW && end - start <= tune.window) {
        if (end <= start) return {offset: start, bytes: new Uint8Array(0), view: new DataView(new ArrayBuffer(0))}
        // Served from the last bounded piece when it holds the range: the demuxer reads an
        // element's first bytes (one or two) before the element — each its own round trip
        // otherwise, two per cluster on every seek.
        const hit = pre && start >= pre.offset && end <= pre.offset + pre.bytes.byteLength
        if (hit) { const o = start - pre.offset; const bytes = pre.bytes.subarray(o, o + (end - start)); return {offset: start, bytes, view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)} }
        const upto = Math.max(end, Math.min(start + PRE_CHUNK, win.offset))
        return bounded(start, upto, gen).then((r) => {
          if (!r) return own()
          pre = r
          const bytes = r.bytes.subarray(0, end - start)
          return {offset: start, bytes, view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)}
        })
      }
      return own()
    }
    if (!heading || !key || !primed) {
      const first = !primed && heading && key
      primed = true
      if (first) headReads++
      const r = originalRead(start, end, minPos, maxPos)
      const keep = (res) => { if (first && res && res.bytes && Number.isFinite(res.offset)) heads.put(key, start, end, res); return see(res) }
      return r && typeof r.then === "function" ? r.then(keep) : keep(r)
    }
    headReads++
    return heads.get(key, start, end).then((kept) => {
      // As the reader's own sources return a read: the bytes, where they begin, and a view on them.
      if (kept) { headHits++; fromDevice += kept.bytes.byteLength; return see({offset: kept.offset, bytes: kept.bytes, view: new DataView(kept.bytes.buffer, kept.bytes.byteOffset, kept.bytes.byteLength)}) }
      return Promise.resolve(originalRead(start, end, minPos, maxPos)).then((res) => {
        if (res && res.bytes && Number.isFinite(res.offset) && heading) heads.put(key, start, end, res)
        return see(res)
      })
    })
  }
  const input = new MB.Input({source, formats: MB.ALL_FORMATS})
  const t0 = performance.now()
  // The length: kept from the last time this file was opened here, else worked out (and kept).
  let duration = lengths.get(key)
  let durationLater = false
  if (!duration && tune.deferDuration && opts.durationHint > 0) { duration = opts.durationHint; durationLater = true }
  if (!duration) {
    duration = await input.computeDuration()
    lengths.set(key, duration)
  }
  // A file whose length cannot be read (a stream, a damaged index): the title's running time
  // stands in, so the seek bar is the whole film rather than a live stream's none.
  if (!(duration > 0) && opts.durationHint > 0) duration = opts.durationHint
  const tracks = await input.getTracks()
  log(`tracks read in ${Math.round(performance.now() - t0)} ms: ${headReads} reads, ${headHits} from this device`)
  const picked = await pickVideo(tracks, MB, hevcReady, tune.hevcWasm)
  if (!picked) { fail("no video track this browser can take"); return null }
  const videoTrack = picked.track, videoHow = picked.how
  // Re-encoded video is H.264 High, 1080p at most (a software HEVC decode never keeps up with 4K).
  const videoCodec = videoHow === "copy" ? await videoTrack.getCodecParameterString() : "avc1.640028"
  if (videoHow === "transcode") log(`video ${videoTrack.codec} decoded here and re-encoded to H.264 (${videoTrack.displayWidth}×${videoTrack.displayHeight})`)
  const encoder = tune.encoder || await encoderFor(MB)
  heading = false
  log(`head read in ${Math.round(performance.now() - t0)} ms: ${headReads} reads, ${headHits} from this device`)

  // Audio: every track with how it would be carried; the preferred language first. A track this
  // media engine takes in MP4 is copied — AAC, Opus, MP3 everywhere; Dolby, DTS and FLAC where
  // it says so (Safari plays Dolby itself: no decoder, no re-encode, nothing waited for). A
  // Dolby or DTS track it does not take is judged with the decoder in (waited for only then).
  const audios = []
  for (const t of tracks) {
    if (t.type !== "audio") continue
    const codecString = await t.getCodecParameterString().catch(() => null)
    const copyable = ["aac", "mp3", ...(tune.copyOpus ? ["opus"] : []), ...tune.passthrough].includes(t.codec) && codecString && supportsType(mime("audio", codecString))
    if (!copyable && DOLBY_LIKE.test(String(t.codec || t.internalCodecId || ""))) await dolbyReady
    if (!copyable && t.codec === "truehd") await trueHdReady()
    const canDecode = copyable || await t.canDecode().catch(() => false)
    const how = copyable ? "copy" : canDecode && encoder ? "transcode" : null
    audios.push({track: t, codecString, how, lang: t.languageCode, name: t.name || "", codec: t.codec || String(t.internalCodecId), channels: t.numberOfChannels})
  }
  const playable = audios.filter((a) => a.how)
  let audioIndex = -1
  if (playable.length) {
    const pref = opts.audioLang && playable.find((a) => a.lang === opts.audioLang || a.lang.slice(0, 2) === String(opts.audioLang).slice(0, 2))
    audioIndex = audios.indexOf(pref || playable[0])
  }

  // Subtitles carried in the release: the scanner's tracks (known once the file's header has
  // gone past it, which the reader does first), each a WebVTT that grows as the file is read.
  const subtitleTracks = () =>
    scanner.subtitleTracks.map((t) => ({
      lang: t.lang, name: t.name, codec: t.codec, cues: t.cues, forced: t.forced, sdh: t.sdh,
      label: `${t.lang}${t.name ? " · " + t.name : ""}${t.forced && !/forced/i.test(t.name) ? " (forced)" : ""}`, url: `local:sub:${t.number}`,
      read: () => toVtt(t),
    }))

  const MS = window.ManagedMediaSource || window.MediaSource
  // One MediaSource for the whole play, one SourceBuffer the reads write into at their real time.
  // So a seek keeps the element where it was asked to go (the scrubber never reads 0:00 while the
  // place is fetched), a seek back into what is buffered is the browser's own, and a read from a
  // new place lands exactly there. (A source is made afresh only when the buffer's type changes —
  // another audio codec — and then the element, reset by that, is pinned back to its place.)
  //
  // `seeking`: a read from a new place is under way and has not reached it; `target` where it
  // begins; `pending` a seek waiting for the finger to let go of the scrubber; `busy` a start in
  // flight and `next` the newest place asked for meanwhile (that one is read next, the rest are
  // not).
  const state = {run: null, stopped: false, seeking: false, expect: null, starts: 0, target: null, pending: null, timer: null, busy: false, next: null, mse: null, lastSeek: 0}
  const rangeEnd = (t) => {
    const r = video.buffered
    for (let i = 0; i < r.length; i++) if (t >= r.start(i) - 0.5 && t <= r.end(i) + 0.5) return r.end(i)
    return t
  }
  const buffered = (t) => {
    const r = video.buffered
    for (let i = 0; i < r.length; i++) if (t >= r.start(i) - 0.5 && t <= r.end(i) + 0.5) return true
    return false
  }

  // The source and its buffer, made once for a type (and again for another).
  async function attach(type) {
    const m = state.mse
    if (m && m.type === type && m.ms.readyState !== "closed") return m
    if (m) { try { URL.revokeObjectURL(m.url) } catch (e) {} }
    const ms = new MS()
    const url = URL.createObjectURL(ms)
    // WebKit's ManagedMediaSource attaches only to an element with remote playback off — set
    // before the source, not after.
    if ("disableRemotePlayback" in video) video.disableRemotePlayback = true
    video.src = url
    await new Promise((res) => ms.addEventListener("sourceopen", res, {once: true}))
    let sb
    try { sb = ms.addSourceBuffer(type) } catch (e) { fail(`addSourceBuffer: ${e.message}`); return null }
    sb.mode = "segments"
    // The whole film is the seek bar from the start: a duration left unknown (NaN) reads as a
    // live stream to a native player (iOS shows no scrubber for one).
    try { if (Number.isFinite(duration) && duration > 0) ms.duration = duration } catch (e) {}
    state.mse = {ms, sb, type, url, created: true}
    return state.mse
  }

  // The place to be at (a resume, a source made afresh): asked for now, and — a seek set before
  // the source has its metadata can be dropped (iOS) — again when the metadata is in, and once
  // more if the element is still not there when the place's data has arrived.
  function pin(t) {
    state.expect = t
    const set = () => { if (Math.abs(video.currentTime - t) > 1) video.currentTime = t }
    set()
    if (video.readyState < 1) video.addEventListener("loadedmetadata", () => { if (state.expect === t) set() }, {once: true})
    const check = () => { if (buffered(t)) { video.removeEventListener("progress", check); if (Math.abs(video.currentTime - t) > 1) set() } }
    video.addEventListener("progress", check)
  }

  // One read of the file from `from`: a conversion written into the buffer at `from`.
  async function start(from) {
    state.starts++
    readGen++
    if (state.run) await state.run.stop()
    abortBefore(readGen)
    scanner.seek()
    if (state.starts > 1) armWindow()
    const audio = audioIndex >= 0 ? audios[audioIndex] : null
    let audioOpts = {discard: true}, audioCodec = null
    if (audio && audio.how === "copy") { audioOpts = {}; audioCodec = audio.codecString }
    // Opus is a 48 kHz codec: a 44.1 kHz source (FLAC, mostly) re-encoded at its own rate made a
    // fragment Chromium's demuxer refused ("Opus AudioSampleEntry sample rate mismatches") — the
    // film never started. Resampled to 48 kHz on the way; AAC takes any rate.
    else if (audio && audio.how === "transcode") { audioOpts = {codec: encoder, bitrate: tune.bitrate, forceTranscode: true, ...(encoder === "opus" ? {sampleRate: 48000} : {})}; audioCodec = encoder === "aac" ? "mp4a.40.2" : "opus" }
    const type = mime("video", audioCodec ? `${videoCodec}, ${audioCodec}` : videoCodec)
    if (!supportsType(type)) { fail(`this browser does not play ${type}`); return }

    const wasPaused = video.paused
    const m = await attach(type)
    if (!m) return
    const {ms, sb} = m
    const created = m.created
    m.created = false
    // The buffer takes this read at its real time. Its parser is reset first (`abort`): an append
    // still running is cut short, and a chunked append leaves the parser inside a media segment
    // even when nothing is updating, where the offset may not be changed. A source that had
    // ended reopens with the offset. Should the offset still be refused, the source is made
    // afresh rather than the read landing at the wrong time.
    let placed = false
    for (let attempt = 0; attempt < 2 && !placed; attempt++) {
      try { if (ms.readyState === "open") sb.abort() } catch (e) {}
      try { sb.timestampOffset = from; placed = true } catch (e) { log("timestampOffset: " + e.message); await new Promise((r) => setTimeout(r, 50)) }
    }
    if (!placed) {
      state.mse = null
      const again = await attach(type)
      if (!again) return
      again.created = false
      try { again.sb.timestampOffset = from } catch (e) { fail("timestampOffset: " + e.message); return }
      if (from > 0) pin(from)
      return start_into(again, from, audio, audioOpts, audioCodec, type, wasPaused, true)
    }
    return start_into(m, from, audio, audioOpts, audioCodec, type, wasPaused, created)
  }

  async function start_into(m, from, audio, audioOpts, audioCodec, type, wasPaused, created) {
    const {ms, sb} = m
    const queue = []
    let finished = false, waiting = null, closed = false, bytes = 0
    // How far ahead of the playhead the buffer runs — in the range the playhead is in. (With one
    // buffer for the whole play an earlier read may have left a range far ahead; measured from
    // that, a read held for room would wait for ever.)
    const ahead = () => {
      const r = video.buffered, t = video.currentTime
      for (let i = 0; i < r.length; i++) if (t >= r.start(i) - 0.5 && t <= r.end(i)) return r.end(i) - t
      return 0
    }
    const idle = () => new Promise((res) => (sb.updating ? sb.addEventListener("updateend", () => res(), {once: true}) : res()))
    const release = () => { if (waiting) { const w = waiting; waiting = null; w() } }
    const evict = async () => {
      if (closed || !video.buffered.length || sb.updating) return
      const r = video.buffered, t = video.currentTime
      const start = r.start(0), keepFrom = t - BEHIND
      if (keepFrom - start > 10) { try { sb.remove(start, keepFrom) } catch (e) { return }; await idle(); return }
      // What earlier reads left far ahead (a seek back leaves its range behind): let go beyond
      // twice the look-ahead — never this read's own output (the playhead may be elsewhere for
      // a moment, mid-drag, while this read is still the one wanted).
      const far = Math.max(t + 2 * AHEAD, processed + AHEAD), end = r.end(r.length - 1)
      if (end - far > 10) { try { sb.remove(far, end) } catch (e) { return }; await idle() }
    }
    const pump = async () => {
      if (closed || sb.updating || !queue.length || video.error) {
        // Read to the film's end, everything appended: the source is told (it reopens on a later
        // read). Only then — `endOfStream` sets the duration to what is buffered, so a read that
        // ended early for any other reason must never say it (a seek beyond was clamped to 264).
        if (!closed && finished && !queue.length && !sb.updating && ms.readyState === "open" && state.run === run && (!(duration > 0) || processed >= duration - 1.5)) { try { ms.endOfStream() } catch (e) {} }
        return
      }
      try { sb.appendBuffer(queue[0]); queue.shift() } catch (e) {
        if (e.name === "QuotaExceededError") { await evict(); await new Promise((r) => setTimeout(r, 500)); pump(); return }
        log("appendBuffer failed: " + e.message); queue.shift()
      }
    }
    let firstAppend = true
    const onUpdate = () => {
      onProgress()
      if (closed) return
      // The length is the film's, whatever the buffer went through (an `abort`, an end of stream).
      try { if (duration > 0 && ms.readyState === "open" && !sb.updating && Math.abs(ms.duration - duration) > 1) ms.duration = duration } catch (e) {}
      // The first bytes of a read from a new place are in: the element must be where it was asked
      // to go. Resetting the buffer's parser for the read (`abort`) can make Chromium settle a
      // pending seek on the nearest buffered time instead (264 for a seek to 280, a range left
      // behind), from where the film plays into the gap before the new read and stops.
      // (Only while that is still the place asked for: a finger that has dragged on since must not
      // be pulled back to where the read began.)
      if (firstAppend) {
        firstAppend = false
        if (state.target !== null && state.pending === null && Math.abs(state.lastSeek - state.target) < 1.5 && Math.abs(video.currentTime - state.target) > 1.5 && !buffered(video.currentTime)) video.currentTime = state.target
      }
      pump()
      if (waiting && !queue.length && ahead() < AHEAD) release()
    }
    sb.addEventListener("updateend", onUpdate)
    const room = setInterval(() => { evict(); if (waiting && !queue.length && !sb.updating && ahead() < AHEAD) release() }, 500)

    const writable = new WritableStream({
      async write(chunk) {
        if (closed) return
        bytes += chunk.data.byteLength
        queue.push(chunk.data)
        pump()
        if (queue.length > 0 || ahead() >= AHEAD) await new Promise((res) => { waiting = res })
      },
    })
    const output = new MB.Output({
      format: new MB.Mp4OutputFormat({fastStart: "fragmented", minimumFragmentDuration: tune.fragment}),
      target: new MB.StreamTarget(writable, {chunked: true, chunkSize: tune.chunkKB * 1024}),
    })
    const conversion = await MB.Conversion.init({
      input, output,
      video: (t) =>
        t !== videoTrack ? {discard: true} :
        videoHow === "copy" ? {} :
        {codec: "avc", quality: MB.QUALITY_HIGH, hardwareAcceleration: "no-preference", forceTranscode: true, ...(videoTrack.displayHeight > 1080 ? {height: 1080} : {})},
      audio: (t) => (audio && t === audio.track ? audioOpts : {discard: true}),
      trim: from > 0 ? {start: from} : undefined,
    })
    if (!conversion.isValid) { fail("conversion not valid: " + conversion.discardedTracks.map((d) => `${d.track.type}: ${d.reason}`).join("; ")); return }
    let processed = from
    conversion.onProgress = (_p, time) => { processed = from + time }

    const run = {
      from, type, bytes: () => bytes, processed: () => processed,
      async stop() {
        closed = true
        clearInterval(room)
        release()
        try { conversion.cancel() } catch (e) {}
        sb.removeEventListener("updateend", onUpdate)
      },
    }
    state.run = run
    log(`local: ${type} from ${from.toFixed(0)} s, audio ${audio ? `${audio.codec} ${audio.lang} (${audio.how})` : "none"}${created ? " (new source)" : ""}`)
    // The device re-encoding video must keep ahead of the clock: after six seconds, fewer than
    // seven seconds of film for every ten of wall time is a machine that cannot — the server
    // takes the play over (`onFail`), as for any other failure of this player.
    if (videoHow === "transcode") {
      const t0 = performance.now()
      const dog = setInterval(() => {
        if (closed || state.run !== run || state.stopped) return clearInterval(dog)
        const wall = (performance.now() - t0) / 1000, film = processed - from
        if (wall >= 6 && film < 0.7 * wall) { clearInterval(dog); fail(`hevc decoded here too slowly: ${film.toFixed(1)} s of film in ${wall.toFixed(1)} s`) }
        if (wall > 30) clearInterval(dog)
      }, 1000)
    }
    conversion.execute().then(() => { log(`read from ${from} s done at ${processed.toFixed(0)} s${closed ? " (stopped)" : ""}`); finished = true; pump() }).catch((e) => { const m = String(e && e.message || e); if (!/cancel/i.test(m) && !closed) fail("read failed: " + m) })
    // A source made afresh reset the element: back to the place, and playing if it was.
    if (created && from > 0) pin(from)
    if (created && !wasPaused && state.starts > 1) video.play().catch(() => {})
    return run
  }

  // A seek outside what is buffered: read again from there. A finger dragging the scrubber asks
  // many times a second (iOS fires `seeking` for every step), so the read begins where it lets
  // go — the last place asked for, a moment after the asking stops — not where it first passed.
  function onSeeking() {
    if (!state.run && !state.busy) return
    const t = video.currentTime
    state.lastSeek = t
    // The pin's own seek (a resume, a source made afresh) is not the viewer's.
    if (state.expect !== null && Math.abs(t - state.expect) < 1.5) return
    if (buffered(t)) {
      state.pending = null
      clearTimeout(state.timer)
      // Into a range an earlier read left behind, while the read of the moment is elsewhere: the
      // film plays from the buffer, but would run dry at the range's end — the read goes on from
      // there (quietly: nothing is loading as far as the viewer can see).
      const r = state.run
      if (r && !state.busy && !(r.from - 0.5 <= t && t <= r.processed() + 0.5)) restartAt(rangeEnd(t), true)
      return
    }
    // A read begun at or just before it is on its way there already — when it is close to it:
    // further ahead than the read has got in a few seconds, reading from there is quicker.
    // (`run` is the read of this seek only once it has begun; before that, the one it replaces.)
    const r = state.run && state.run.from === state.target ? state.run : null
    if (state.target !== null && t >= state.target - 0.5 && t < Math.max(state.target, r ? r.processed() : 0) + 15) return
    state.pending = t
    clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      const to = state.pending
      state.pending = null
      if (to !== null && !buffered(to)) restartAt(to)
    }, 220)
  }
  function onProgress() {
    if (state.expect !== null && buffered(state.expect)) state.expect = null
    // The new read has reached where it began: the seek is over.
    if (state.target !== null && buffered(state.target)) {
      state.target = null
      if (state.seeking) { state.seeking = false; if (opts.onSeeking) opts.onSeeking(false) }
    }
  }
  // The page is told (`onSeeking`) from the first ask until the read has something to show at
  // the place: the overlay says where the film is going meanwhile. A seek asked for while a
  // start is in flight is read next, in place of the one before it — the newest wins.
  // `quiet`: a read moved to go on feeding the buffer (nothing to show as loading).
  async function restartAt(t, quiet = false) {
    if (state.busy) { state.next = {t, quiet}; return }
    state.busy = true
    if (!quiet && !state.seeking) { state.seeking = true; if (opts.onSeeking) opts.onSeeking(true) }
    try {
      let from = Math.max(0, Math.floor(t))
      for (;;) {
        state.target = from
        await start(from)
        if (state.next === null) break
        const n = state.next
        state.next = null
        from = Math.max(0, Math.floor(n.t))
        if (!n.quiet && !state.seeking) { state.seeking = true; if (opts.onSeeking) opts.onSeeking(true) }
      }
    } finally {
      state.busy = false
    }
  }
  // Stopped at a range's end with the next range a moment ahead (the gap between what a read left
  // and where the next began): step across it rather than wait for bytes no read will bring.
  let nudged = 0
  const onWaiting = () => {
    if (state.busy || Date.now() - nudged < 1000) return
    const r = video.buffered, t = video.currentTime
    for (let i = 0; i < r.length; i++) {
      if (r.start(i) > t + 0.05 && r.start(i) - t < 3) { nudged = Date.now(); video.currentTime = r.start(i) + 0.05; return }
    }
  }
  // A fragment the media engine refuses (a codec it does not take after all, a muxing fault) is
  // a MediaError on the element: said once, at once, so the page can have the server play it
  // another way — not after the start timer runs out over a black screen.
  let errored = false
  const onError = () => { if (errored || state.stopped || !video.error) return; errored = true; fail(`media error: ${video.error.message || video.error.code}`) }
  video.addEventListener("error", onError)
  video.addEventListener("waiting", onWaiting)
  video.addEventListener("seeking", onSeeking)
  video.addEventListener("progress", onProgress)
  video.addEventListener("timeupdate", onProgress)

  const resume = Math.max(0, Number(opts.resume) || 0)
  if (opts.onPhase) opts.onPhase("first")
  await start(resume)
  // Refused without a fresh gesture (a phone, when finding the release took longer than the tap
  // on Play stays good for): the page is told, so its overlay asks for the tap instead of saying
  // "loading" over a video that is ready — it did, for as long as it took the person to tap.
  video.play().catch(() => { if (opts.onPlayRefused) opts.onPlayRefused() })
  // The length taken from the title's running time for the start: the file's own read once the
  // picture is moving (not beside the first reads), and the seek bar corrected if it differs.
  if (durationLater) {
    let asked = false
    const readLength = () => {
      if (asked || state.stopped) return
      asked = true
      input.computeDuration().then((d) => { if (d > 0) { lengths.set(key, d); duration = d; try { if (state.mse && Math.abs(state.mse.ms.duration - d) > 1) state.mse.ms.duration = d } catch (e) {} } }).catch(() => {})
    }
    video.addEventListener("playing", readLength, {once: true})
    setTimeout(readLength, 4000)
  }

  const ctl = {
    duration,
    get audioTracks() { return audios.map((a, i) => ({i, name: a.name || a.codec, lang: a.lang, codec: a.codec, how: a.how, active: i === audioIndex, playable: !!a.how})) },
    async setAudio(i) {
      if (!audios[i] || !audios[i].how || i === audioIndex) return
      audioIndex = i
      await restartAt(video.currentTime)
    },
    get subtitleTracks() { return subtitleTracks() },
    get scanner() { return scanner }, // for the lab and the tests
    onSubtitleTracks(fn) { scanner.onTracks = () => fn(subtitleTracks()); if (scanner.subtitleTracks.length) fn(subtitleTracks()) },
    // A seek is the element's: into what is buffered it is immediate, outside it `onSeeking`
    // reads from there (the newest place asked for wins).
    seek(t) { video.currentTime = Math.max(0, t) },
    get seeking() { return state.seeking || state.pending !== null },
    // Where the video is going while a read from a new place has not yet reached it.
    get target() { return state.pending !== null ? state.pending : state.target },
    stats() { const r = state.run; const a = audioIndex >= 0 ? audios[audioIndex] : null; return r ? {from: r.from, bytes: fetched, kept: fromDevice, written: r.bytes(), processed: r.processed(), type: r.type, starts: state.starts, subtitles: scanner.stats, audio: a ? `${a.codec} ${a.how}${a.how === "transcode" ? " → " + encoder : ""}` : "none", video: videoHow === "copy" ? videoTrack.codec : `${videoTrack.codec} → avc (device)`} : null },
    async stop() {
      state.stopped = true
      clearTimeout(state.timer)
      video.removeEventListener("seeking", onSeeking)
      video.removeEventListener("error", onError)
      video.removeEventListener("waiting", onWaiting)
      video.removeEventListener("progress", onProgress)
      video.removeEventListener("timeupdate", onProgress)
      if (state.run) await state.run.stop()
      state.run = null
      const m = state.mse
      if (m) { try { if (m.ms.readyState === "open") m.ms.endOfStream() } catch (e) {}; try { URL.revokeObjectURL(m.url) } catch (e) {} }
      try { input.dispose && input.dispose() } catch (e) {}
    },
  }
  ctl.__scanner = scanner // for the trace
  if (opts.onReady) opts.onReady(ctl)
  return ctl
}

// The video track to play and how: `copy` where the media engine takes its codec in MP4 as it is;
// `transcode` for HEVC the engine refuses but WebAssembly decodes (`hevcReady`) and WebCodecs can
// re-encode to H.264; else whatever WebCodecs decodes (re-encoded too).
async function pickVideo(tracks, MB, hevcReady, wasm) {
  let fallback = null
  for (const t of tracks) {
    if (t.type !== "video") continue
    const cs = await t.getCodecParameterString().catch(() => null)
    if (cs && supportsType(mime("video", cs))) return {track: t, how: "copy"}
    if (!fallback && t.codec === "hevc" && wasm && (await hevcReady()) && (await t.canDecode().catch(() => false)) && (await MB.canEncodeVideo("avc").catch(() => false))) fallback = {track: t, how: "transcode"}
    if (!fallback && (await t.canDecode().catch(() => false)) && (await MB.canEncodeVideo("avc").catch(() => false))) fallback = {track: t, how: "transcode"}
  }
  return fallback
}
