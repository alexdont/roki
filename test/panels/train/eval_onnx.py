"""Score an exported panel segmenter (ONNX) on the bench, with train.py's own pre/post-processing.
   venv/bin/python train/eval_onnx.py models/x.onnx preds/x.json"""
import sys, json, glob, os, struct, time, numpy as np, cv2, onnxruntime as ort
IN_W, IN_H, BAND = 352, 512, 3
def rgba(path):
    b = open(path, "rb").read(); w, h = struct.unpack("<II", b[:8])
    return cv2.cvtColor(np.frombuffer(b[8:], np.uint8).reshape(h, w, 4), cv2.COLOR_RGBA2GRAY)
def to_input(gray):
    x = cv2.resize(gray, (IN_W, IN_H), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
    return np.repeat(((x - 0.45) / 0.25)[None], 3, 0)
exec(open(os.path.join(os.path.dirname(__file__), "train.py")).read().split("def panels_from")[1].split("BENCH = ")[0].join(["def panels_from", ""]))
s = ort.InferenceSession(sys.argv[1], providers=["CPUExecutionProvider"])
out = {}
for f in sorted(glob.glob("/www/app/test/panels/truth/*.json")):
    n = os.path.basename(f)[:-5]; g = rgba(f"/root/panel-bench/pages/{n}.rgba"); H, W = g.shape
    t0 = time.perf_counter(); lg = s.run(None, {"image": to_input(g)[None]})[0][0]
    e = np.exp(lg - lg.max(0)); prob = e / e.sum(0)
    out[n] = {"panels": panels_from(prob, W, H), "ms": round((time.perf_counter() - t0) * 1000)}
json.dump(out, open(sys.argv[2], "w"))
