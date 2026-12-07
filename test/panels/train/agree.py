"""Pages where two detectors draw the same panels (same count, every panel matched at IoU ≥ T).
   python agree.py a.json b.json [T]  → prints the agreeing pages; with truths, their precision."""
import sys, json, os
from shapely.geometry import Polygon
a, b = json.load(open(sys.argv[1])), json.load(open(sys.argv[2])); T = float(sys.argv[3]) if len(sys.argv) > 3 else 0.85
def P(pts): return Polygon(pts).buffer(0)
def same(pa, pb):
    if len(pa) != len(pb) or not pa: return False
    A, B = [P(p["pts"]) for p in pa], [P(p["pts"]) for p in pb]; used = set()
    for x in A:
        best = max(((x.intersection(y).area / (x.union(y).area or 1), j) for j, y in enumerate(B) if j not in used), default=(0, -1))
        if best[0] < T: return False
        used.add(best[1])
    return True
agree = [p for p in a if p in b and same(a[p]["panels"], b[p]["panels"])]
print(f"agree on {len(agree)}/{len(set(a) & set(b))} pages at IoU ≥ {T}")
json.dump(agree, open(os.environ.get("OUT", "/dev/null"), "w"))
