// node test/panels/eval/ort_bench.js  (TMPDIR=/tmp NODE_PATH=$(npm root -g); MODELS=a.onnx,b.onnx from /root/panel-eval/models; H/WD the input size)
// onnxruntime-web speed for the panel model in Chromium: the model files are served by route
// interception on the dev server's origin; the input is a page letterboxed to 1024 × 736.
const {chromium} = require("playwright"); const fs = require("fs")
;(async () => {
  const br = await chromium.launch({args: ["--enable-features=SharedArrayBuffer"]})
  const p = await (await br.newContext()).newPage()
  for (const f of ["chiqui7-fp32.onnx", "chiqui7-int8.onnx"])
    await p.route(`**/__pe/${f}`, (r) => r.fulfill({body: fs.readFileSync(`/root/panel-eval/models/${f}`), contentType: "application/octet-stream"}))
  await p.route("**/__pe/blank.html", (r) => r.fulfill({body: "<!doctype html><title>x</title>", contentType: "text/html"}))
  await p.goto("http://localhost:4000/__pe/blank.html")
  const res = await p.evaluate(async () => {
    const ort = await import("https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.min.mjs")
    const out = {isolated: self.crossOriginIsolated, cores: navigator.hardwareConcurrency}
    const H = +(process.env.H || 1024), Wd = +(process.env.WD || 736); const input = new ort.Tensor("float32", new Float32Array(3 * H * Wd).fill(0.5), [1, 3, H, Wd])
    for (const f of (process.env.MODELS || "chiqui7-int8.onnx").split(",")) {
      for (const threads of [1]) {
        ort.env.wasm.numThreads = threads
        const t0 = performance.now()
        const s = await ort.InferenceSession.create(`/__pe/${f}`, {executionProviders: ["wasm"]})
        const load = performance.now() - t0
        const runs = []
        for (let k = 0; k < 4; k++) { const t = performance.now(); await s.run({[s.inputNames[0]]: input}); runs.push(Math.round(performance.now() - t)) }
        out[`${f} threads ${threads}`] = {load: Math.round(load), runs}
        await s.release()
      }
    }
    return out
  })
  console.log(JSON.stringify(res, null, 1))
  await br.close()
})()
