"""Post-processing experiments on saved predictions: drop a panel lying mostly (≥ T) inside a
bigger one (a balloon, an inset, or a duplicate of the same panel).  python post.py in.json out.json [T]"""
import sys, json
from shapely.geometry import Polygon
src, dst = sys.argv[1], sys.argv[2]; T = float(sys.argv[3]) if len(sys.argv) > 3 else 0.8
d = json.load(open(src)); dropped = 0
for page, v in d.items():
    ps = [Polygon(p["pts"]).buffer(0) for p in v["panels"]]
    keep = []
    for i, a in enumerate(ps):
        inside = any(j != i and b.area > a.area and a.area > 0 and a.intersection(b).area / a.area >= T for j, b in enumerate(ps))
        if inside: dropped += 1
        else: keep.append(v["panels"][i])
    v["panels"] = keep
json.dump(d, open(dst, "w")); print(src.split("/")[-1], "dropped", dropped, file=sys.stderr)
