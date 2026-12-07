// ENGINE=model|roki NAMES=$(json list of bench pages) OUT=preds.json SHOT=shot.png TMPDIR=/tmp NODE_PATH=$(npm root -g) node test/panels/eval/model_lab.js
// The model engine end to end in Chromium: (1) the lab page, chapter 2 p. 15, Model → Detect;
// (2) every labelled bench page through panel_model.js → a predictions file for pd_eval.
const {chromium} = require("playwright"); const fs = require("fs")
;(async () => {
  const br = await chromium.launch(); const ctx = await br.newContext({viewport: {width: 1200, height: 1000}}); const p = await ctx.newPage()
  const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => m.type() === "error" && errs.push(m.text()))
  await p.goto("http://localhost:4000/phoenix_kit/users/log-in")
  await p.fill('input[name="user[email_or_username]"]', "test"); await p.fill('input[name="user[password]"]', "testtest"); await p.click('form[action="/phoenix_kit/users/log-in"] button[type=submit]')
  await p.waitForTimeout(1200)
  await p.goto("http://localhost:4000/lab/manga-ocr.html")
  await p.waitForFunction(() => document.querySelectorAll("#pages button").length > 0, null, {timeout: 60000})
  await p.fill("#url", "https://rawkuma.net/manga/kenja-no-mago/chapter-2.102880/"); await p.click("#load")
  await p.waitForFunction(() => document.title.includes("2"), null, {timeout: 60000}); await p.waitForTimeout(500)
  await p.evaluate(() => document.querySelectorAll("#pages button")[14].click())
  await p.waitForFunction(() => document.getElementById("img").complete && document.getElementById("img").naturalWidth > 0, null, {timeout: 60000})
  const ENGINE = process.env.ENGINE || "model", LABEL = {model: "chiqui7", roki: "Roki model"}[ENGINE]
  for (let k = 0; k < 3 && (await p.textContent("#engine")) !== LABEL; k++) await p.click("#engine")
  await p.waitForFunction((l) => document.getElementById("stat").textContent.includes(`by ${l}`) || /panels failed/.test(document.getElementById("stat").textContent), LABEL, {timeout: 120000})
  console.log("lab:", await p.textContent("#stat"))
  await p.click("#debug"); await p.waitForTimeout(500); await p.screenshot({path: process.env.SHOT})
  // the bench pages, through the module directly
  const names = JSON.parse(process.env.NAMES)
  const preds = await p.evaluate(async ([names, engine]) => {
    const m = engine === "roki" ? await import("/lab/panel_unet.js") : await import("/lab/panel_model.js"); const out = {}
    for (const n of names) {
      const img = new Image(); img.src = "/lab/panels/img/" + n; await img.decode()
      const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight
      const g = c.getContext("2d"); g.drawImage(img, 0, 0)
      const px = g.getImageData(0, 0, c.width, c.height).data
      const t0 = performance.now(); const r = await (engine === "roki" ? m.detectWithUnet : m.detectWithModel)(px, c.width, c.height, {direction: "rtl"})
      out[n] = {panels: r.panels.map((q) => ({pts: q.hull})), ms: Math.round(performance.now() - t0), parts: r.ms}
    }
    return out
  }, [names, ENGINE])
  fs.writeFileSync(process.env.OUT, JSON.stringify(preds))
  console.log("errors:", errs)
  await br.close()
})()
