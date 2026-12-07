"""Art crops from inside panels the rules found on pool pages (shrunk 12%, so no border or
gutter comes with them), grey, kept as PNGs under train/tex/."""
import json, os, struct, numpy as np, cv2, sys
pred = json.load(open(sys.argv[1])); n = 0
for name, v in pred.items():
    b = open(f"/root/panel-bench/pool-rgba/{name}.rgba", "rb").read(); w, h = struct.unpack("<II", b[:8])
    img = cv2.cvtColor(np.frombuffer(b[8:], np.uint8).reshape(h, w, 4), cv2.COLOR_RGBA2GRAY)
    for k, p in enumerate(v["panels"]):
        pts = np.array(p["pts"]); x0, y0 = pts.min(0); x1, y1 = pts.max(0)
        dx, dy = (x1 - x0) * 0.12, (y1 - y0) * 0.12
        x0, y0, x1, y1 = int(x0 + dx), int(y0 + dy), int(x1 - dx), int(y1 - dy)
        if x1 - x0 < 120 or y1 - y0 < 120 or (x1 - x0) * (y1 - y0) > 0.6 * w * h: continue
        cv2.imwrite(f"/root/panel-eval/train/tex/{name}_{k}.png", img[y0:y1, x0:x1]); n += 1
print(n, "textures")
