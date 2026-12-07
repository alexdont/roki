import sys, glob, numpy as np, cv2
sys.path.insert(0, "/root/panel-eval/train"); from synth import make_page, targets
tex = [cv2.imread(f, cv2.IMREAD_GRAYSCALE) for f in sorted(glob.glob("/root/panel-eval/train/tex/*.png"))]
rng = np.random.default_rng(int(sys.argv[2]) if len(sys.argv) > 2 else 1)
tiles = []
for k in range(8):
    img, polys = make_page(tex, rng)
    vis = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    for i, p in enumerate(polys):
        cv2.polylines(vis, [np.round(np.array(p)).astype(np.int32)], True, (0, 0, 255), 4)
        c = np.array(p).mean(0).astype(int); cv2.putText(vis, str(i + 1), tuple(c), cv2.FONT_HERSHEY_SIMPLEX, 3, (255, 0, 0), 6)
    tiles.append(cv2.resize(vis, (300, 430)))
cv2.imwrite(sys.argv[1], np.vstack([np.hstack(tiles[:4]), np.hstack(tiles[4:])]))
