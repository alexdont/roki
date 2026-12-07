"""Run a YOLO panel model over every labelled bench page; write its panels as polygons.
   venv/bin/python run_yolo.py <name> <weights> [imgsz] [conf]
   Pages: the .rgba pixels (what the browser and our detector see); output preds/<name>.json
   {page: {"panels": [[[x,y]…]…], "ms": …}}. Segmentation masks become polygons (largest
   contour, simplified); detection boxes become rectangles. Only panel classes are kept."""
import sys, json, glob, os, time, struct
import numpy as np, cv2
from ultralytics import YOLO

name, weights = sys.argv[1], sys.argv[2]
imgsz = int(sys.argv[3]) if len(sys.argv) > 3 else 1024
conf = float(sys.argv[4]) if len(sys.argv) > 4 else 0.25
PAGES, TRUTH = "/root/panel-bench/pages", "/www/app/test/panels/truth"
model = YOLO(weights, task=None)
names = model.names if isinstance(model.names, dict) else dict(enumerate(model.names))
panel_ids = [int(x) for x in os.environ["PANEL_IDS"].split(",")] if os.environ.get("PANEL_IDS") else [k for k, v in names.items() if any(t in str(v).lower() for t in ("panel", "frame"))]
USE_BOX = os.environ.get("USE_BOX") == "1"
print(name, "classes", names, "panel ids", panel_ids, file=sys.stderr)
out = {}
for f in sorted(glob.glob(f"{TRUTH}/*.json")):
    page = os.path.basename(f)[:-5]
    b = open(f"{PAGES}/{page}.rgba", "rb").read()
    w, h = struct.unpack("<II", b[:8])
    img = np.frombuffer(b[8:], np.uint8).reshape(h, w, 4)[:, :, :3][:, :, ::-1].copy()  # BGR
    t0 = time.perf_counter()
    r = model.predict(img, imgsz=imgsz, conf=conf, verbose=False, retina_masks=True)[0]
    ms = (time.perf_counter() - t0) * 1000
    polys = []
    cls = r.boxes.cls.cpu().numpy().astype(int) if r.boxes is not None else []
    scores = r.boxes.conf.cpu().numpy() if r.boxes is not None else []
    for k, c in enumerate(cls):
        if c not in panel_ids: continue
        poly = None
        if r.masks is not None and not USE_BOX:
            m = (r.masks.data[k].cpu().numpy() > 0.5).astype(np.uint8)
            if m.shape != (h, w): m = cv2.resize(m, (w, h), interpolation=cv2.INTER_NEAREST)
            cs, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            if cs:
                c0 = max(cs, key=cv2.contourArea)
                ap = cv2.approxPolyDP(c0, 0.004 * max(w, h), True).reshape(-1, 2)
                if len(ap) >= 3: poly = ap.tolist()
        if poly is None:
            x0, y0, x1, y1 = r.boxes.xyxy[k].cpu().numpy().tolist()
            poly = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
        polys.append({"pts": [[round(x), round(y)] for x, y in poly], "score": round(float(scores[k]), 3)})
    out[page] = {"panels": polys, "ms": round(ms)}
    print(page, len(polys), f"{ms:.0f} ms", file=sys.stderr)
json.dump(out, open(f"/root/panel-eval/preds/{name}.json", "w"))
