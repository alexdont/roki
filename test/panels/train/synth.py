"""Synthetic manga pages with exact panel labels (phase 4 of dev_docs/panel-detection-plan.md).

A page is a layout of polygon panels — rows split into columns, the cuts sometimes slanted —
filled with art cropped from inside real panels (so no real gutter hides inside a synthetic
panel), on white, black or mixed gutters (white margins, black gutters: Kenja no Mago ch. 2
p. 15), framed by lines of varying weight or not at all (borderless), sometimes bleeding off the
page, with balloons and art laid across the borders, then degraded like a scan.

    make_page(textures, rng) → (rgb uint8 H×W×3, [polygon [[x, y], …], …] in reading order)

Textures: a list of uint8 grey or RGB arrays — crops from inside panels of real pages.
"""
import numpy as np, cv2, math

def _clip(poly, a, b, keep_left):
    """Sutherland–Hodgman against the half-plane on one side of the line a→b."""
    out = []
    side = lambda p: ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) * (1 if keep_left else -1)
    for i in range(len(poly)):
        p, q = poly[i], poly[(i + 1) % len(poly)]
        sp, sq = side(p), side(q)
        if sp >= 0: out.append(p)
        if (sp >= 0) != (sq >= 0):
            t = sp / (sp - sq); out.append((p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t))
    return out

def _split(poly, horizontal, at, slope, gutter):
    """Cut a convex polygon along a line (horizontal: y = at + slope·(x − cx)); each side shrunk
    by half the gutter."""
    xs = [p[0] for p in poly]; ys = [p[1] for p in poly]
    cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
    far = 10 * (max(xs) - min(xs) + max(ys) - min(ys) + 1)
    if horizontal:
        n = 1 / math.hypot(1, slope); off = gutter / 2 / n if n else gutter / 2
        line = lambda d: ((cx - far, at + d + slope * (-far)), (cx + far, at + d + slope * far))
        a1, b1 = line(-off / 1); a2, b2 = line(off / 1)
        top = _clip(poly, a1, b1, False)       # above the upper line
        bot = _clip(poly, a2, b2, True)        # below the lower line
        return top, bot
    else:
        n = 1 / math.hypot(1, slope); off = gutter / 2 / n if n else gutter / 2
        line = lambda d: ((at + d + slope * (-far), cy - far), (at + d + slope * far, cy + far))
        a1, b1 = line(-off); a2, b2 = line(off)
        left = _clip(poly, a1, b1, True)
        right = _clip(poly, a2, b2, False)
        return right, left                     # right to left: the right one first

def _layout(W, H, rng):
    """Panels as polygons, in reading order (right to left, top to bottom)."""
    m = rng.uniform(0.03, 0.07)
    l, t, r, b = W * m, H * m * rng.uniform(0.8, 1.3), W * (1 - m), H * (1 - m * rng.uniform(0.8, 1.3))
    # some pages bleed off one or more edges
    if rng.random() < 0.25: l = 0
    if rng.random() < 0.25: r = W
    if rng.random() < 0.15: t = 0
    if rng.random() < 0.15: b = H
    page = [(l, t), (r, t), (r, b), (l, b)]
    if rng.random() < 0.05: return [page], m
    # gutter: none at all (two panels sharing one ruled line — round 2 merged most of these),
    # thin, or ordinary
    g = W * rng.choice([0.0, rng.uniform(0.002, 0.006), rng.uniform(0.006, 0.012), rng.uniform(0.012, 0.035)], p=[0.15, 0.15, 0.2, 0.5])
    rows = int(rng.choice([1, 2, 3, 3, 4, 4, 5]))
    if rows == 1: rows = 2
    cuts = sorted(rng.uniform(0.15, 0.85, rows - 1)) if rows > 1 else []
    # keep rows from getting too thin
    cuts = [t + (b - t) * c for c in np.linspace(0, 1, rows + 1)[1:-1] + rng.uniform(-0.08, 0.08, rows - 1)]
    panels, rest = [], page
    row_polys = []
    for y in cuts:
        slope = rng.uniform(-0.08, 0.08) if rng.random() < 0.25 else 0.0
        top, rest = _split(rest, True, y, slope, g)
        row_polys.append(top)
    row_polys.append(rest)
    for row in row_polys:
        if len(row) < 3: continue
        cols = int(rng.choice([1, 1, 2, 2, 2, 3, 3, 4]))
        xs = [p[0] for p in row]
        x0, x1 = min(xs), max(xs)
        vcuts = sorted(x0 + (x1 - x0) * c for c in np.linspace(0, 1, cols + 1)[1:-1] + rng.uniform(-0.1, 0.1, cols - 1)) if cols > 1 else []
        cur, pieces = row, []
        for x in reversed(vcuts):  # cut from the right: right pieces come out first
            slope = rng.uniform(-0.25, 0.25) if rng.random() < 0.3 else 0.0
            right, cur = _split(cur, False, x, slope, g)
            pieces.append(right)
        pieces.append(cur)
        panels += [p for p in pieces if len(p) >= 3]
    # drop slivers
    def area(p): return abs(sum(p[i][0] * p[(i + 1) % len(p)][1] - p[(i + 1) % len(p)][0] * p[i][1] for i in range(len(p)))) / 2
    panels = [p for p in panels if area(p) > 0.012 * W * H]
    return panels, m

def _fill(canvas, poly, tex, rng):
    """Art cropped and scaled into the polygon."""
    H, W = canvas.shape[:2]
    pts = np.array(poly, np.float32)
    x0, y0 = np.floor(pts.min(0)).astype(int); x1, y1 = np.ceil(pts.max(0)).astype(int)
    x0, y0, x1, y1 = max(0, x0), max(0, y0), min(W, x1), min(H, y1)
    bw, bh = x1 - x0, y1 - y0
    if bw < 4 or bh < 4: return
    th, tw = tex.shape[:2]
    # a random window of the texture with the panel's aspect, scaled to it
    s = rng.uniform(0.5, 1.0)
    cw = int(min(tw, th * bw / bh) * s); ch = int(cw * bh / bw)
    if cw < 8 or ch < 8: cw, ch = tw, th
    ox = rng.integers(0, max(1, tw - cw + 1)); oy = rng.integers(0, max(1, th - ch + 1))
    crop = cv2.resize(tex[oy:oy + ch, ox:ox + cw], (bw, bh), interpolation=cv2.INTER_AREA)
    if crop.ndim == 2: crop = cv2.cvtColor(crop, cv2.COLOR_GRAY2RGB)
    mask = np.zeros((bh, bw), np.uint8)
    cv2.fillPoly(mask, [np.round(pts - [x0, y0]).astype(np.int32)], 1)
    region = canvas[y0:y1, x0:x1]
    region[mask == 1] = crop[mask == 1]

def _balloon(canvas, cx, cy, rx, ry, rng):
    cv2.ellipse(canvas, (int(cx), int(cy)), (int(rx), int(ry)), rng.uniform(0, 30), 0, 360, (255, 255, 255), -1, cv2.LINE_AA)
    cv2.ellipse(canvas, (int(cx), int(cy)), (int(rx), int(ry)), 0, 0, 360, (0, 0, 0), max(1, int(rx / 40)), cv2.LINE_AA)
    # some "text": short vertical strokes
    for k in range(int(rng.integers(2, 6))):
        x = cx + rx * 0.5 - k * rx * 0.25
        cv2.line(canvas, (int(x), int(cy - ry * 0.5)), (int(x), int(cy + ry * rng.uniform(0.1, 0.5))), (20, 20, 20), max(1, int(rx / 25)))

def make_page(textures, rng, size=(1129, 1600)):
    W = int(size[0] * rng.uniform(0.85, 1.15)); H = int(W * rng.uniform(1.38, 1.5))
    style = rng.choice(["white", "black", "mixed"], p=[0.72, 0.12, 0.16])
    bg = (255, 255, 255) if style != "black" else (0, 0, 0)
    canvas = np.full((H, W, 3), bg, np.uint8)
    panels, m = _layout(W, H, rng)
    if style == "mixed":
        # white margins, the panels' block black: black gutters between the panels
        allp = np.concatenate([np.array(p) for p in panels])
        x0, y0 = allp.min(0).astype(int); x1, y1 = allp.max(0).astype(int)
        canvas[max(0, y0 - 2):y1 + 2, max(0, x0 - 2):x1 + 2] = 0
    border_w = int(rng.choice([0, 1, 2, 3, 4, 6], p=[0.12, 0.13, 0.3, 0.25, 0.12, 0.08]) * W / 1129 + 0.5)
    shared = all(len(p) >= 3 for p in panels) and len(panels) > 1 and min(
        min(abs(a[0] - b[0]) + abs(a[1] - b[1]) for a in p for q in panels if q is not p for b in q) for p in panels) < 2
    if shared and border_w == 0: border_w = max(1, int(2 * W / 1129 + 0.5))
    for poly in panels:
        _fill(canvas, poly, textures[rng.integers(len(textures))], rng)
        borderless = border_w == 0 or rng.random() < 0.08
        if not borderless:
            col = (0, 0, 0) if style == "white" or rng.random() < 0.5 else (255, 255, 255)
            if style != "white": col = (255, 255, 255) if rng.random() < 0.3 else (0, 0, 0)
            cv2.polylines(canvas, [np.round(np.array(poly)).astype(np.int32)], True, col, max(1, border_w), cv2.LINE_AA)
    # things across the borders: balloons, and art pasted over a gutter
    if len(panels) > 1:
        for _ in range(int(rng.integers(0, 4))):
            p = panels[rng.integers(len(panels))]; k = rng.integers(len(p)); a, b = p[k], p[(k + 1) % len(p)]
            t = rng.uniform(0.2, 0.8); cx, cy = a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t
            _balloon(canvas, cx, cy, W * rng.uniform(0.04, 0.09), W * rng.uniform(0.06, 0.13), rng)
        for _ in range(int(rng.integers(0, 3))):
            p = panels[rng.integers(len(panels))]; k = rng.integers(len(p)); a, b = p[k], p[(k + 1) % len(p)]
            t = rng.uniform(0.2, 0.8); cx, cy = a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t
            tex = textures[rng.integers(len(textures))]
            r = int(W * rng.uniform(0.03, 0.08))
            patch = cv2.resize(tex, (2 * r, 2 * r))
            if patch.ndim == 2: patch = cv2.cvtColor(patch, cv2.COLOR_GRAY2RGB)
            mask = np.zeros((2 * r, 2 * r), np.uint8)
            cv2.ellipse(mask, (r, r), (r, int(r * rng.uniform(0.4, 1.0))), rng.uniform(0, 180), 0, 360, 1, -1)
            x0, y0 = int(cx - r), int(cy - r)
            if x0 < 0 or y0 < 0 or x0 + 2 * r > W or y0 + 2 * r > H: continue
            region = canvas[y0:y0 + 2 * r, x0:x0 + 2 * r]; region[mask == 1] = patch[mask == 1]
    # scan: grey, a little blur, noise, JPEG
    img = cv2.cvtColor(canvas, cv2.COLOR_RGB2GRAY)
    if rng.random() < 0.5: img = cv2.GaussianBlur(img, (3, 3), rng.uniform(0.3, 0.9))
    if rng.random() < 0.4: img = np.clip(img.astype(np.int16) + rng.normal(0, rng.uniform(2, 8), img.shape), 0, 255).astype(np.uint8)
    q = int(rng.uniform(45, 95)); img = cv2.imdecode(cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, q])[1], cv2.IMREAD_GRAYSCALE)
    return img, [[(float(x), float(y)) for x, y in p] for p in panels]

def targets(polys, W, H, band):
    """Per-pixel classes: 0 gutter / page, 1 inside a panel, 2 a panel's edge band (inside it,
    `band` px deep) — the band keeps touching panels apart."""
    y = np.zeros((H, W), np.uint8)
    for p in polys:
        m = np.zeros((H, W), np.uint8)
        cv2.fillPoly(m, [np.round(np.array(p)).astype(np.int32)], 1)
        inner = cv2.erode(m, np.ones((2 * band + 1, 2 * band + 1), np.uint8))
        y[(m == 1) & (y == 0)] = 2
        y[inner == 1] = 1
    return y
