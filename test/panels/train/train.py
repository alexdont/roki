"""Train the panel segmenter (phase 4 of dev_docs/panel-detection-plan.md, approach D).

A small U-Net (timm MobileNetV3-large encoder, ImageNet weights; segmentation_models_pytorch,
MIT; timm, Apache-2.0) predicting per pixel: 0 gutter/page, 1 inside a panel, 2 a panel's edge
band. Panels are the connected pieces of class 1, grown back over 1 ∪ 2 (`panels_from`).

Data, mixed per batch: synthetic pages (synth.py, exact labels) and real pool pages where our
rules and chiqui7's model agree (agree.py — 18/18 such bench pages were right). The 40
hand-labelled bench pages are never trained on: every EVAL_EVERY steps they are scored with
test/panels/pd_eval.mjs (PD_PRED), the same metric as every other detector.

    nice -n 19 venv/bin/python train/train.py run_name [steps]

Paths come from the environment so the same script runs elsewhere (a Mac: see mac_bundle.sh):
PE_BASE (/root/panel-eval), PE_POOL (/root/panel-bench/pool-rgba), PE_BENCH
(/root/panel-bench/pages), PE_TRUTH (/www/app/test/panels/truth), PE_PDEVAL
(/www/app/test/panels/pd_eval.mjs). DEVICE: cuda / mps (Apple GPU) / cpu, the first available.
"""
import sys, os, json, glob, struct, time, math, subprocess, random
import numpy as np, cv2, torch, torch.nn.functional as F
import segmentation_models_pytorch as smp
sys.path.insert(0, os.path.dirname(__file__))
from synth import make_page, targets

RUN = sys.argv[1]; STEPS = int(sys.argv[2]) if len(sys.argv) > 2 else 3000
BASE = os.environ.get("PE_BASE", "/root/panel-eval"); POOL = os.environ.get("PE_POOL", "/root/panel-bench/pool-rgba")
BENCHDIR = os.environ.get("PE_BENCH", "/root/panel-bench/pages"); TRUTH = os.environ.get("PE_TRUTH", "/www/app/test/panels/truth")
PDEVAL = os.environ.get("PE_PDEVAL", "/www/app/test/panels/pd_eval.mjs")
DEV = os.environ.get("DEVICE") or ("cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu")
OUT = f"{BASE}/runs/{RUN}"; os.makedirs(OUT, exist_ok=True)
IN_W, IN_H, BAND = 352, 512, 3
BATCH, LR, EVAL_EVERY = 8, 1e-3, 500
REAL_SHARE = float(os.environ.get("REAL_SHARE", 0.5))  # round 2 used 0.3
torch.set_num_threads(int(os.environ.get("THREADS", 6)))
rng = np.random.default_rng(int(os.environ.get("SEED", 0))); random.seed(0); torch.manual_seed(0)

textures = [cv2.imread(f, cv2.IMREAD_GRAYSCALE) for f in sorted(glob.glob(f"{BASE}/train/tex/*.png"))]
agree = json.load(open(f"{BASE}/agree-pool.json"))
pool_pred = json.load(open(f"{BASE}/preds/chiqui7-pool-nest.json"))
def rgba(path):
    b = open(path, "rb").read(); w, h = struct.unpack("<II", b[:8])
    return cv2.cvtColor(np.frombuffer(b[8:], np.uint8).reshape(h, w, 4), cv2.COLOR_RGBA2GRAY)
real = [(rgba(f"{POOL}/{n}.rgba"), [p["pts"] for p in pool_pred[n]["panels"]]) for n in agree]
# round 3: review pages the owner marked good (their panels: roki's model's draft, checked)
REVIEW = os.environ.get("PE_REVIEW", "/root/panel-bench/review"); REVIEW_TRUTH = os.environ.get("PE_REVIEW_TRUTH", "/www/app/test/panels/review")
for f in sorted(glob.glob(f"{REVIEW_TRUTH}/*.json")):
    t = json.load(open(f))
    if t.get("status") != "accepted" or not t.get("panels"): continue
    name = os.path.basename(f)[:-5]
    pic = next((f"{REVIEW}/{name}.{e}" for e in ("jpg", "jpeg", "png", "webp") if os.path.exists(f"{REVIEW}/{name}.{e}")), None)
    if not pic: continue
    g = cv2.imdecode(np.fromfile(pic, np.uint8), cv2.IMREAD_GRAYSCALE)
    if g is None or g.shape != (t["h"], t["w"]): continue
    real.append((g, [p["pts"] for p in t["panels"]]))
print(f"{len(textures)} textures, {len(real)} agreed real pages, device {DEV}", flush=True)

def to_input(gray):
    x = cv2.resize(gray, (IN_W, IN_H), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
    x = (x - 0.45) / 0.25
    return np.repeat(x[None], 3, 0)

def sample():
    if real and rng.random() < REAL_SHARE:
        img, polys = real[rng.integers(len(real))]
        if rng.random() < 0.5: img = cv2.flip(img, 1); W = img.shape[1]; polys = [[[W - x, y] for x, y in p] for p in polys]
        q = int(rng.uniform(50, 95)); img = cv2.imdecode(cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, q])[1], cv2.IMREAD_GRAYSCALE)
    else:
        img, polys = make_page(textures, rng)
    H, W = img.shape
    sp = [[[x * IN_W / W, y * IN_H / H] for x, y in p] for p in polys]
    return to_input(img), targets(sp, IN_W, IN_H, BAND)

def batch():
    xs, ys = zip(*(sample() for _ in range(BATCH)))
    return torch.from_numpy(np.stack(xs)), torch.from_numpy(np.stack(ys)).long()

def panels_from(prob, W, H):
    """Class map → panels as polygons in the page's pixels."""
    cls = prob.argmax(0).astype(np.uint8)
    inner = (cls == 1).astype(np.uint8)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(inner, connectivity=4)
    keep = [i for i in range(1, n) if stats[i, cv2.CC_STAT_AREA] >= 0.004 * IN_W * IN_H]
    markers = np.zeros_like(lab, np.int32)
    for k, i in enumerate(keep): markers[lab == i] = k + 1
    allowed = (cls > 0).astype(np.uint8)
    for _ in range(2 * BAND + 2):  # grow the pieces back over their edge band
        grown = cv2.dilate(markers.astype(np.float32), np.ones((3, 3), np.uint8)).astype(np.int32)
        markers = np.where((markers == 0) & (allowed == 1), grown, markers)
    out = []
    for k in range(1, len(keep) + 1):
        m = (markers == k).astype(np.uint8)
        cs, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        if not cs: continue
        c = max(cs, key=cv2.contourArea).reshape(-1, 2).astype(np.float32)
        c[:, 0] *= W / IN_W; c[:, 1] *= H / IN_H
        ap = cv2.approxPolyDP(c.reshape(-1, 1, 2), 0.006 * max(W, H), True).reshape(-1, 2)
        if len(ap) >= 3: out.append({"pts": [[round(float(x)), round(float(y))] for x, y in ap]})
    if not out: out = [{"pts": [[0, 0], [W, 0], [W, H], [0, H]]}]
    return out

BENCH = sorted(os.path.basename(f)[:-5] for f in glob.glob(f"{TRUTH}/*.json"))
def evaluate(model, step):
    model.eval(); preds = {}
    with torch.no_grad():
        for n in BENCH:
            g = rgba(f"{BENCHDIR}/{n}.rgba"); H, W = g.shape
            t0 = time.perf_counter()
            prob = torch.softmax(model(torch.from_numpy(to_input(g))[None].to(DEV)), 1)[0].cpu().numpy()
            preds[n] = {"panels": panels_from(prob, W, H), "ms": round((time.perf_counter() - t0) * 1000)}
    f = f"{OUT}/preds-{step}.json"; json.dump(preds, open(f, "w"))
    r = subprocess.run(["node", PDEVAL], env={**os.environ, "PD_PRED": f, "PD_DIR": BENCHDIR, "PD_TRUTH": TRUTH, "PD_OUT": f"{OUT}/score-{step}.json"}, capture_output=True, text=True)
    line = " · ".join(l.strip() for l in r.stdout.splitlines()[1:3])
    print(f"[eval {step}] {line}", flush=True)
    model.train()

model = smp.Unet(encoder_name="tu-mobilenetv3_large_100", encoder_weights="imagenet", classes=3, decoder_channels=(128, 64, 48, 32, 16))
opt = torch.optim.AdamW(model.parameters(), lr=LR, weight_decay=1e-4)
sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda s: min(1, (s + 1) / 100) * 0.5 * (1 + math.cos(math.pi * min(s, STEPS) / STEPS)))
dice = smp.losses.DiceLoss("multiclass")
model.to(DEV)
cw = torch.tensor([1.0, 1.0, 3.0]).to(DEV)
model.train(); t0 = time.time(); run = 0
for step in range(1, STEPS + 1):
    x, y = batch(); x, y = x.to(DEV), y.to(DEV)
    logits = model(x)
    loss = F.cross_entropy(logits, y, weight=cw) + dice(logits, y)
    opt.zero_grad(); loss.backward(); opt.step(); sched.step()
    run = 0.98 * run + 0.02 * loss.item() if step > 1 else loss.item()
    if step % 50 == 0: print(f"step {step} loss {run:.3f} lr {sched.get_last_lr()[0]:.2e} {(time.time() - t0) / step:.2f}s/step", flush=True)
    if step % EVAL_EVERY == 0 or step == STEPS:
        torch.save(model.state_dict(), f"{OUT}/model-{step}.pt"); evaluate(model, step)
print("done", flush=True)
