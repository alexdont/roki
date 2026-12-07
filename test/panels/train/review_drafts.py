"""Roki's model drafts every review page (round 3): /root/panel-bench/review/* →
/root/panel-bench/review-drafts.json {name: {"roki": [[[x, y], …], …], "w", "h"}}. Light: ~30 ms a page."""
import sys, os, glob, json, numpy as np, cv2, onnxruntime as ort
sys.argv = sys.argv[:1]
IN_W, IN_H, BAND = 352, 512, 3
def to_input(gray):
    x = cv2.resize(gray, (IN_W, IN_H), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
    return np.repeat(((x - 0.45) / 0.25)[None], 3, 0)
exec(open(os.path.join(os.path.dirname(__file__), "train.py")).read().split("def panels_from")[1].split("BENCH = ")[0].join(["def panels_from", ""]))
s = ort.InferenceSession("/root/panel-bench/models/roki-unet-5000.onnx", providers=["CPUExecutionProvider"])
out = {}
for f in sorted(glob.glob("/root/panel-bench/review/*")):
    name = os.path.splitext(os.path.basename(f))[0]
    buf = np.fromfile(f, np.uint8)
    g = cv2.imdecode(buf, cv2.IMREAD_GRAYSCALE) if buf.size else None
    if g is None: continue
    H, W = g.shape
    lg = s.run(None, {"image": to_input(g)[None]})[0][0]
    e = np.exp(lg - lg.max(0)); prob = e / e.sum(0)
    out[name] = {"roki": [p["pts"] for p in panels_from(prob, W, H)], "w": W, "h": H}
json.dump(out, open("/root/panel-bench/review-drafts.json", "w"))
print(len(out), "pages drafted")
