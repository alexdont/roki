// The device player's cost per release format, in Chromium: for each test film (h264 with AAC /
// E-AC-3 / AC-3 / DTS / FLAC / Opus audio, AV1 with AAC) and each tuning variant, 30 s of
// playback from a local range server (fast link, 60 ms a request), measuring
//   first frame (ms), dropped / decoded frames, main-thread time (CDP Performance: task and
//   script seconds), JS heap (MB), and the CPU seconds of every Chromium process (/proc, utime +
//   stime over the whole tree) — "the weight on the device", which in device mode is the whole
//   weight: the server only hands out the link.
//
//   BENCH_DIR=/path/with/the/mkvs TMPDIR=/tmp NODE_PATH=$(npm root -g) node test/e2e/player_codec_bench.js [seconds] [variants] [files]
//   files: h264_aac h264_eac3 h264_ac3 h264_dts h264_flac h264_opus av1_aac (made with ffmpeg
//   from testsrc2 + sine, 720p 2.5 Mbps 60 s; see the session notes in CLAUDE.md)
//   variants: base passthrough frag05 frag2 chunk512 cache32 bitrate96
const http = require("http"), fs = require("fs"), path = require("path"), {chromium} = require("playwright")

const DIR = process.env.BENCH_DIR || "/tmp/codec", LAT = 60, RATE = 12e6
const SECONDS = +(process.argv[2] || 30)
const VARIANTS = {
  base: {},
  passthrough: {passthrough: ["ac3", "eac3", "dts", "flac"]},
  nopass: {passthrough: []},
  frag05: {fragment: 0.5},
  frag2: {fragment: 2},
  chunk512: {chunkKB: 512},
  cache32: {cacheMB: 32},
  bitrate96: {bitrate: 96000},
}
const variants = (process.argv[3] || Object.keys(VARIANTS).join(",")).split(",")
const files = (process.argv[4] || "h264_aac,h264_eac3,h264_ac3,h264_dts,h264_flac,h264_opus,av1_aac").split(",")

let served = 0
const srv = http.createServer((req, res) => {
  const f = path.join(DIR, decodeURIComponent(req.url.split("?")[0]))
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end() }
  const size = fs.statSync(f).size, m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "")
  if (!m) { res.writeHead(400); return res.end() }
  const a = +m[1], z = m[2] ? Math.min(+m[2], size - 1) : size - 1
  setTimeout(() => {
    res.writeHead(206, {"content-type": "video/x-matroska", "content-range": `bytes ${a}-${z}/${size}`, "content-length": z - a + 1, "accept-ranges": "bytes", "access-control-allow-origin": "*", "access-control-expose-headers": "*"})
    const rs = fs.createReadStream(f, {start: a, end: z}); let sent = 0; const t0 = Date.now(); let timed = false
    rs.on("data", (c) => { sent += c.length; served += c.length; const due = t0 + (sent / RATE) * 1000; const ok = res.write(c); if (due > Date.now()) { timed = true; rs.pause(); setTimeout(() => { timed = false; rs.resume() }, due - Date.now()) } else if (!ok) rs.pause() })
    res.on("drain", () => { if (!timed) rs.resume() }); rs.on("end", () => res.end()); req.on("close", () => rs.destroy())
  }, LAT)
})

// CPU seconds of a process tree (the browser and every child), from /proc.
function cpuOf(rootPid) {
  const ticks = 100
  let total = 0
  const kids = {}
  for (const d of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, "utf8")
      const m = /\) (\S) (\d+) /.exec(st); if (!m) continue
      ;(kids[+m[2]] = kids[+m[2]] || []).push(+d)
    } catch (e) {}
  }
  const walk = (pid) => {
    try { const f = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" "); total += (+f[11] + +f[12]) / ticks } catch (e) {}
    for (const k of kids[pid] || []) walk(k)
  }
  walk(rootPid)
  return total
}

;(async () => {
  await new Promise((r) => srv.listen(4780, r))
  const out = []
  for (const file of files) {
    if (!fs.existsSync(path.join(DIR, file + ".mkv"))) { console.log(`(no ${file}.mkv)`); continue }
    for (const variant of variants) {
      const tune = VARIANTS[variant]; if (!tune) { console.log(`(unknown variant ${variant})`); continue }
      // Launched through launchServer so the browser's PID is known (for the CPU accounting).
      const server = await chromium.launchServer({args: ["--autoplay-policy=no-user-gesture-required"]})
      const pid = server.process().pid
      const br = await chromium.connect(server.wsEndpoint())
      const p = await br.newPage({viewport: {width: 1280, height: 800}})
      await p.goto("http://localhost:4000/lab/local.html", {waitUntil: "networkidle"})
      const cdp = await p.context().newCDPSession(p)
      await cdp.send("Performance.enable")
      const metrics = async () => { const {metrics: m} = await cdp.send("Performance.getMetrics"); return Object.fromEntries(m.map((x) => [x.name, x.value])) }
      await p.waitForTimeout(500)
      const cpu0 = cpuOf(pid), m0 = await metrics(), served0 = served
      const r = await p.evaluate(async ({url, tune, seconds}) => {
        const v = document.getElementById("v") || document.querySelector("video"); v.muted = true
        const t0 = performance.now(); const log = []
        const ctl = await window.rokiLocalPlayer(v, url, {tune, fileKey: "codec:" + Math.random(), onLog: (l) => log.push(l), onFail: (w) => log.push("FAIL " + w)})
        v.play().catch(() => {})
        const first = await new Promise((res) => { const i = setInterval(() => { const q = v.getVideoPlaybackQuality(); if (q.totalVideoFrames > 0 && v.currentTime > 0.05) { clearInterval(i); res(performance.now() - t0) } if (performance.now() - t0 > 20000) { clearInterval(i); res(null) } }, 10) })
        await new Promise((res) => setTimeout(res, seconds * 1000))
        const q = v.getVideoPlaybackQuality(), st = ctl.stats() || {}
        const mem = performance.memory ? performance.memory.usedJSHeapSize / 1e6 : null
        return {first: first && Math.round(first), played: +v.currentTime.toFixed(1), frames: q.totalVideoFrames, dropped: q.droppedVideoFrames, bytes: st.bytes, reads: st.starts, audio: st.audio, video: st.video, heap: mem && +mem.toFixed(0), log: log.filter((l) => /FAIL|local:|audio|decod|error/i.test(l)).slice(0, 6)}
      }, {url: `http://localhost:4780/${file}.mkv`, tune, seconds: SECONDS})
      const cpu = cpuOf(pid) - cpu0, m1 = await metrics()
      const row = {file, variant, ...r, cpu_s: +cpu.toFixed(2), task_s: +(m1.TaskDuration - m0.TaskDuration).toFixed(2), script_s: +(m1.ScriptDuration - m0.ScriptDuration).toFixed(2), mb_served: +((served - served0) / 1e6).toFixed(0)}
      delete row.log
      out.push(row)
      console.log(`${file.padEnd(10)} ${variant.padEnd(11)} first ${String(r.first).padStart(5)} ms  played ${r.played}s  frames ${r.frames} dropped ${r.dropped}  cpu ${cpu.toFixed(2)}s  task ${row.task_s}s script ${row.script_s}s  heap ${r.heap} MB  ${r.video} / ${r.audio}${r.log.length && (r.first == null || /FAIL/.test(r.log.join())) ? "  " + r.log.join(" | ") : ""}`)
      await br.close(); await server.close()
    }
  }
  console.log(JSON.stringify(out))
  srv.close()
})()
