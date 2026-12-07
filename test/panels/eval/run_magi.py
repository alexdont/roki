"""Magi (ragavsachdeva/magiv2) panels on every labelled bench page → preds/magiv2.json."""
import json, glob, os, time, struct, sys
import numpy as np, torch
from transformers import AutoModel
torch.set_num_threads(16)
model = AutoModel.from_pretrained("ragavsachdeva/magiv2", trust_remote_code=True, cache_dir="/root/panel-eval/hf").eval()
out = {}
for f in sorted(glob.glob("/www/app/test/panels/truth/*.json")):
    page = os.path.basename(f)[:-5]
    b = open(f"/root/panel-bench/pages/{page}.rgba", "rb").read()
    w, h = struct.unpack("<II", b[:8])
    img = np.frombuffer(b[8:], np.uint8).reshape(h, w, 4)[:, :, :3].copy()
    t0 = time.perf_counter()
    with torch.no_grad():
        r = model.predict_detections_and_associations([img])[0]
    ms = (time.perf_counter() - t0) * 1000
    out[page] = {"panels": [{"pts": [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]} for x0, y0, x1, y1 in (map(round, p) for p in r["panels"])], "ms": round(ms)}
    print(page, len(out[page]["panels"]), f"{ms:.0f} ms", file=sys.stderr, flush=True)
json.dump(out, open("/root/panel-eval/preds/magiv2.json", "w"))
