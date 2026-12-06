// The subtitles read out of a release by the device player: plays a Matroska with an SRT and
// an ASS track from a local range server (4 MB/s, 60 ms a request), counts the cues the scanner
// has yielded every two seconds, seeks far ahead and back, counts again. The count must keep
// growing while it plays and must follow a seek — it stopped at the first window's end and,
// one time in two, at a seek (2026-12-06). `WIN=0` runs with the bounded window off.
//
//   ffmpeg -f lavfi -i testsrc2=size=1280x720:rate=24:duration=300 -f lavfi -i sine=duration=300 \
//     -i subs.srt -i subs.srt -map 0:v -map 1:a -map 2 -map 3 -c:v libx264 -b:v 4M -c:a aac \
//     -c:s:0 srt -c:s:1 ass -metadata:s:s:0 language=eng -metadata:s:s:1 language=jpn subs.mkv
//   (subs.srt: a line every three seconds)
//   BENCH_SUBS_MKV=/path/subs.mkv TMPDIR=/tmp NODE_PATH=$(npm root -g) node test/e2e/player_subs.js
const http = require("http"), fs = require("fs"), {chromium} = require("playwright")
const FILE = process.env.BENCH_SUBS_MKV || "/tmp/subs.mkv", size = fs.statSync(FILE).size, RATE = 4e6, LAT = 60
const reqs = []
const srv = http.createServer((req, res) => {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || ""); if (!m) { res.writeHead(400); return res.end() }
  const a = +m[1], z = m[2] ? Math.min(+m[2], size - 1) : size - 1
  reqs.push(`${a}-${m[2] ? z : "open"}`)
  setTimeout(() => {
    res.writeHead(206, {"content-type": "video/x-matroska", "content-range": `bytes ${a}-${z}/${size}`, "content-length": z - a + 1, "accept-ranges": "bytes", "access-control-allow-origin": "*", "access-control-expose-headers": "*"})
    const rs = fs.createReadStream(FILE, {start: a, end: z}); let sent = 0; const t0 = Date.now(); let timed = false
    rs.on("data", (c) => { sent += c.length; const due = t0 + (sent / RATE) * 1000; const ok = res.write(c); if (due > Date.now()) { timed = true; rs.pause(); setTimeout(() => { timed = false; rs.resume() }, due - Date.now()) } else if (!ok) rs.pause() })
    res.on("drain", () => { if (!timed) rs.resume() }); rs.on("end", () => res.end()); req.on("close", () => rs.destroy())
  }, LAT)
})
;(async () => {
  await new Promise((r) => srv.listen(4778, r))
  const br = await chromium.launch({args: ["--autoplay-policy=no-user-gesture-required"]})
  const p = await br.newPage({viewport: {width: 1000, height: 700}})
  await p.goto("http://localhost:4000/lab/local.html", {waitUntil: "networkidle"})
  const win = process.env.WIN === "0" ? 0 : 6 * 1024 * 1024
  await p.evaluate(async (win) => {
    window.__log = []; try { localStorage.setItem("rokiScannerTrace", "1") } catch (e) {}
    const v = document.getElementById("v") || document.querySelector("video"); window.__v = v; v.muted = true
    window.__ctl = await window.rokiLocalPlayer(v, "http://localhost:4778/subs.mkv", {tune: {window: win}, fileKey: "subs:" + Math.random(), onLog: (l) => window.__log.push(l), onFail: (w) => window.__log.push("FAIL " + w)})
    v.play().catch(() => {})
  }, win)
  const snap = () => p.evaluate(() => { const c = window.__ctl, v = window.__v, st = c.stats() || {}; return {t: +v.currentTime.toFixed(1), read: Math.round(st.processed || 0), tracks: c.subtitleTracks.map((s) => `${s.lang}/${s.codec.replace("S_TEXT/", "")}:${s.cues.length}${s.cues.length ? " " + s.cues[0].start.toFixed(1) + "–" + s.cues[s.cues.length - 1].start.toFixed(1) : ""}`), subs: st.subtitles} })
  const counts = {}
  const line = async (l) => { const s = await snap(); counts[l] = s; console.log(l.padEnd(14), `t=${s.t} read=${s.read}`, s.tracks.join("  "), JSON.stringify(s.subs)) }
  const cues = (l) => counts[l] ? counts[l].tracks.map((x) => +(/:(\d+)/.exec(x) || [0, 0])[1]) : []
  const last = (l) => counts[l] ? counts[l].tracks.map((x) => +(/–([\d.]+)$/.exec(x) || [0, 0])[1]) : []
  for (let i = 0; i < 6; i++) { await p.waitForTimeout(2000); await line(`play ${(i + 1) * 2}s`) }
  await p.evaluate(() => { window.__ctl.scanner.trace.length = 0; window.__v.currentTime = 200 }); await p.waitForTimeout(4000); await line("seek 200 +4s")
  if (process.env.TRACE) console.log("trace after seek:\n  " + (await p.evaluate(() => window.__ctl.scanner.trace.slice(0, 40))).join("\n  "))
  await p.waitForTimeout(4000); await line("seek 200 +8s")
  await p.evaluate(() => { window.__v.currentTime = 100 }); await p.waitForTimeout(5000); await line("seek 100 +5s")
  console.log("requests:", reqs.length, reqs.slice(0, 14).join(" "))
  console.log("log:", (await p.evaluate(() => window.__log)).filter((l) => /local:|window|FAIL|scanner/.test(l)))
  await br.close(); srv.close()
  const grew = cues("play 12s").every((n, i) => n > cues("play 4s")[i] && n >= 20)
  const followed = last("seek 200 +8s").every((t) => t > 240) && cues("seek 100 +5s").every((n, i) => n >= cues("seek 200 +8s")[i])
  console.log(grew && followed ? "OK: the cues grew while playing and followed the seeks" : `FAIL: grew=${grew} followed=${followed}`)
  process.exit(grew && followed ? 0 : 1)
})()
