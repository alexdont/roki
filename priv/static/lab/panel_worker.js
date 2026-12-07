// The panel detector off the main thread (a module worker): the page's full-size pixels come in,
// the panels in reading order go back. `engine`: "rules" (panel_detect.js, the classical
// detector from the smart-panels takeout) or "model" (panel_model.js, a learned model run by
// onnxruntime-web; loaded the first time it is asked for).
import {detectFromImage} from "./panel_detect.js"
let model = null

self.onmessage = async ({data: {id, px, nw, nh, direction, engine}}) => {
  try {
    if (engine === "model") {
      model ||= await import("./panel_model.js")
      self.postMessage({id, result: await model.detectWithModel(px, nw, nh, {direction})})
    } else {
      self.postMessage({id, result: detectFromImage(px, nw, nh, direction)})
    }
  } catch (err) {
    self.postMessage({id, error: String((err && err.message) || err)})
  }
}
