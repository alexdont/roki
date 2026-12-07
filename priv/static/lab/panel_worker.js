// The panel detector off the main thread (a module worker): the page's full-size pixels come in,
// the panels in reading order go back. From the smart-panels takeout (panel_detect.js).
import {detectFromImage} from "./panel_detect.js"

self.onmessage = ({data: {id, px, nw, nh, direction}}) => {
  try {
    self.postMessage({id, result: detectFromImage(px, nw, nh, direction)})
  } catch (err) {
    self.postMessage({id, error: String((err && err.message) || err)})
  }
}
