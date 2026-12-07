// The panel detector off the main thread (a module worker): the page's full-size pixels come in,
// the panels in reading order go back. `engine`: "rules" (panel_detect.js, the classical
// detector from the smart-panels takeout), "model" (panel_model.js, chiqui7's YOLO11 model) or
// "roki" (panel_unet.js, roki's own model) — the learned ones run by onnxruntime-web, loaded the
// first time they are asked for.
import {detectFromImage} from "./panel_detect.js"
let model = null, unet = null

self.onmessage = async ({data: {id, px, nw, nh, direction, engine}}) => {
  try {
    if (engine === "roki") {
      unet ||= await import("./panel_unet.js")
      self.postMessage({id, result: await unet.detectWithUnet(px, nw, nh, {direction})})
    } else if (engine === "model") {
      model ||= await import("./panel_model.js")
      self.postMessage({id, result: await model.detectWithModel(px, nw, nh, {direction})})
    } else {
      self.postMessage({id, result: detectFromImage(px, nw, nh, direction)})
    }
  } catch (err) {
    self.postMessage({id, error: String((err && err.message) || err)})
  }
}
