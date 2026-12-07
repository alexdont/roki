// Load a chapter page in the lab and save the browser's decoded pixels as <u32 w><u32 h><rgba>.
const {chromium, devices} = require("playwright"); const fs = require("fs")
const PAGE = +(process.env.PAGE || 2), CH = process.env.CH, OUT = process.env.OUT || `/root/panel-bench/pages/${process.env.NAME}.rgba`
;(async () => {
  const br = await chromium.launch(); const ctx = await br.newContext({...devices["iPhone 13"], hasTouch: true}); const p = await ctx.newPage()
  await p.goto("http://localhost:4000/phoenix_kit/users/log-in")
  await p.fill('input[name="user[email_or_username]"]', "test"); await p.fill('input[name="user[password]"]', "testtest"); await p.click('form[action="/phoenix_kit/users/log-in"] button[type=submit]')
  await p.waitForTimeout(1200)
  await p.goto(`http://localhost:4000/lab/manga-ocr.html#p${PAGE}`, {waitUntil: "networkidle"})
  await p.waitForFunction(() => document.querySelectorAll("#pages button").length > 0, null, {timeout: 60000})
  if (CH) { await p.fill("#url", CH); await p.click("#load"); await p.waitForTimeout(2500); await p.evaluate((n) => document.querySelectorAll("#pages button")[n - 1].click(), PAGE); await p.waitForTimeout(1500) }
  await p.waitForFunction(() => document.getElementById("img").complete && document.getElementById("img").naturalWidth > 0, null, {timeout: 60000})
  const b64 = await p.evaluate(() => {
    const img = document.getElementById("img"); const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight
    const g = c.getContext("2d"); g.drawImage(img, 0, 0); const d = g.getImageData(0, 0, c.width, c.height).data
    const head = new Uint8Array(8); new DataView(head.buffer).setUint32(0, c.width, true); new DataView(head.buffer).setUint32(4, c.height, true)
    const all = new Uint8Array(8 + d.length); all.set(head); all.set(d, 8)
    let s = ""; for (let i = 0; i < all.length; i += 0x8000) s += String.fromCharCode.apply(null, all.subarray(i, i + 0x8000)); return btoa(s)
  })
  fs.writeFileSync(OUT, Buffer.from(b64, "base64")); console.log("wrote", OUT)
  await br.close()
})()
