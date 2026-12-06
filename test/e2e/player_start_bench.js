// Start-up benchmark for the device player (assets/js/study/local_player.js): from "source known"
// to the first frame, per variant of its tuning (`opts.tune`), on two network profiles and two
// containers. Medians and minimums of N runs; the minimum is the honest cost on a busy machine.
const http = require("http"), fs = require("fs"), path = require("path")
// The test films (env BENCH_MP4 / BENCH_MKV; ~150 MB each, so a start never comes from a cache):
//   ffmpeg -f lavfi -i "testsrc2=size=1280x720:rate=25" -f lavfi -i "sine=frequency=440:sample_rate=48000" -t 300 \
//     -c:v libx264 -preset ultrafast -b:v 4M -minrate 4M -maxrate 4M -bufsize 8M -g 50 -pix_fmt yuv420p -c:a aac -b:a 96k -movflags +faststart big.mp4
//   ffmpeg -i big.mp4 -c copy big.mkv     (the cues at the tail, as a release's)
// Run: TMPDIR=/tmp NODE_PATH=$(npm root -g) node test/e2e/player_start_bench.js [runs] [variants,comma] [fast|mobile]
// against the dev server on :4000 (the lab page /lab/local.html).
const FILES = { mp4: process.env.BENCH_MP4 || "/tmp/lab/big.mp4", mkv: process.env.BENCH_MKV || "/tmp/lab/big.mkv" }
const VENDOR = "/www/app/priv/static/vendor"
const PROFILES = { fast: { rate: 20e6, latency: 5 }, mobile: { rate: 1.5e6, latency: 150 } }
let profile = PROFILES.fast, stats = { requests: 0, bytes: 0, list: [], t0: Date.now() }
const srv = http.createServer((req, res) => {
  const cors = { "access-control-allow-origin": "*", "access-control-expose-headers": "Content-Range, Content-Length, Accept-Ranges", "accept-ranges": "bytes" }
  if (req.method === "OPTIONS") { res.writeHead(204, { ...cors, "access-control-allow-headers": "range" }); return res.end() }
  const u = new URL(req.url, "http://x"); const name = path.basename(u.pathname)
  const file = FILES[name.replace(/^big\./, "")] || path.join(VENDOR, name)
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end() }
  const size = fs.statSync(file).size, m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "")
  const a = m ? +m[1] : 0, z = m && m[2] ? Math.min(+m[2], size - 1) : size - 1
  stats.requests++
  const entry = { a, z: m && m[2] ? z : "open", at: Date.now() - stats.t0, name }
  stats.list.push(entry)
  const type = name.endsWith(".mjs") || name.endsWith(".js") ? "text/javascript" : name.endsWith(".wasm") ? "application/wasm" : "video/mp4"
  setTimeout(() => {
    res.writeHead(m ? 206 : 200, { ...cors, "content-type": type, "content-length": String(z - a + 1), ...(m ? { "content-range": `bytes ${a}-${z}/${size}` } : {}) })
    const rs = fs.createReadStream(file, { start: a, end: z, highWaterMark: 64 * 1024 }); let sent = 0; const t0 = Date.now()
    let timed = false
  rs.on("data", (c) => { sent += c.length; stats.bytes += c.length; entry.sent = sent; entry.last = Date.now() - stats.t0; const due = t0 + (sent / profile.rate) * 1000; const ok = res.write(c); if (due > Date.now()) { timed = true; rs.pause(); setTimeout(() => { timed = false; rs.resume() }, due - Date.now()) } else if (!ok) rs.pause() })
  res.on("drain", () => { if (!timed) rs.resume() }); rs.on("end", () => res.end()); req.on("close", () => rs.destroy())
  }, profile.latency)
})
const VARIANTS = {
  baseline: {},
  "net-prefetch": { prefetch: "network" },
  "small-bites": { chunkKB: 128, fragment: 1 },
  "defer-length": { deferDuration: true },
  // libraries ahead: the same player, with the libraries already in the browser (measured by not throttling them)
  "libs-ahead": { libsWarm: true },
  "combo-a": { deferDuration: true, chunkKB: 128, fragment: 1 },
  "combo-b": { deferDuration: true, chunkKB: 256, fragment: 1 },
  "combo-c": { deferDuration: true, chunkKB: 128, fragment: 0.5 },
  "combo-a-warm": { deferDuration: true, chunkKB: 128, fragment: 1, libsWarm: true },
  "old": { chunkKB: 512, fragment: 2, deferDuration: false, libsWarm: true },
  "new": { libsWarm: true },
  "defer-only": { deferDuration: true },
  "chunk128": { chunkKB: 128 },
  "frag1": { fragment: 1 },
}
const { chromium } = require("playwright")
const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN }
;(async () => {
  await new Promise((r) => srv.listen(4777, r))
  const b = await chromium.launch({ args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"] })
  const RUNS = +(process.argv[2] || 3), only = process.argv[3], onlyProfile = process.argv[4]
  const results = []
  for (const [vname, tune] of Object.entries(VARIANTS)) {
    if (only && !only.split(",").includes(vname)) continue
    for (const [pname, prof] of Object.entries(PROFILES)) for (const ext of ["mp4", "mkv"]) {
      if (onlyProfile && pname !== onlyProfile) continue
      const runs = []
      for (let i = 0; i < RUNS; i++) {
        profile = prof; stats = { requests: 0, bytes: 0, list: [], t0: Date.now() }
        const ctx = await b.newContext({ viewport: { width: 1000, height: 700 } }); const p = await ctx.newPage()
        // The player's libraries: through the throttle (a first visit), unless the variant has them ahead.
        if (!tune.libsWarm) await p.route("**/vendor/*.{mjs,wasm}", (route) => route.continue({ url: "http://localhost:4777/" + path.basename(new URL(route.request().url()).pathname) }))
        await p.goto("http://localhost:4000/lab/local.html?controls=0"); await p.waitForTimeout(300)
        const r = await p.evaluate(async ({ url, tune }) => {
          const v = document.getElementById("v"); const t0 = performance.now(); const m = { tracks: null, libs: null, append: null, frame: null, logs: [] }
          const poll = () => { if (m.append === null && v.buffered.length) m.append = performance.now() - t0
            const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0 }
            if (m.frame === null && q.totalVideoFrames > 0 && v.currentTime > 0.05) m.frame = performance.now() - t0
            if (m.frame !== null || performance.now() - t0 > 60000) clearInterval(timer) }
          const timer = setInterval(poll, 10)
          const ctl = await window.rokiLocalPlayer(v, url, { tune: { ...tune, libsWarm: undefined }, durationHint: 300, onLog: (l) => { m.logs.push(l); const mm = /tracks read in (\d+) ms/.exec(l); if (mm) m.tracks = performance.now() - t0 }, onFail: (w) => m.logs.push("FAIL " + w) })
          v.play().catch(() => {})
          const lib = performance.getEntriesByType("resource").find((e) => e.name.includes("mediabunny")); m.libs = lib ? Math.round(lib.responseEnd - lib.startTime) : null
          while (m.frame === null && performance.now() - t0 < 60000) await new Promise((r) => setTimeout(r, 50))
          const st = ctl && ctl.stats ? ctl.stats() : {}
          return { ...m, bytesRead: st.bytes || null, dur: v.duration }
        }, { url: `http://localhost:4777/big.${ext}`, tune })
        runs.push({ ...r, requests: stats.requests, served: stats.bytes, list: stats.list.map((e) => ({ ...e })) })
        if (process.env.BENCH_TRACE) console.log(`  run frame=${Math.round(r.frame)} append=${Math.round(r.append)} tracks=${Math.round(r.tracks)} ::`, r.list ? "" : "", stats.list.filter((e) => !/mjs|wasm/.test(e.name)).map((e) => `${e.a}-${e.z}@${e.at}ms(${e.sent || 0}B by ${e.last || "-"}ms)`).join("  "))
        await ctx.close()
      }
      const mn = (xs) => Math.min(...xs.filter((x) => x !== null))
      const row = { variant: vname, profile: pname, ext, libs: med(runs.map((r) => r.libs)), tracks: med(runs.map((r) => r.tracks)), tracksMin: mn(runs.map((r) => r.tracks)), append: med(runs.map((r) => r.append)), appendMin: mn(runs.map((r) => r.append)), frame: med(runs.map((r) => r.frame)), frameMin: mn(runs.map((r) => r.frame)), frames: runs.map((r) => Math.round(r.frame)), requests: med(runs.map((r) => r.requests)), fails: runs.filter((r) => r.frame === null).length }
      results.push(row); console.log(JSON.stringify(row))
    }
  }
  fs.writeFileSync((process.env.TMPDIR || "/tmp") + "/player-start-bench-" + (only || "all") + ".json", JSON.stringify(results, null, 1))
  await b.close(); srv.close()
})()
