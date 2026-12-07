# Training our own panel model (phase 4 of `dev_docs/panel-detection-plan.md`)

Copies kept for the record; the working copies and all data live on the bind mount
(`/root/panel-eval/`, `/root/panel-bench/`). **Train on the Mac, not this server** (the owner's
call, 2026-12-07: the server serves roki). The server only prepares the data and the bundle.

- **Model:** U-Net, timm MobileNetV3-large encoder (ImageNet weights, Apache-2.0),
  segmentation_models_pytorch (MIT); 4.6M parameters; input 352×512 grey; classes gutter /
  inside a panel / a panel's edge band; panels = pieces of "inside" grown back over the band
  (`panels_from` in train.py).
- **Data:** synthetic pages (`synth.py`: layouts, slants, white / black / mixed gutters, frames
  of every weight or none, bleeds, balloons and art over borders, scan damage) filled with art
  cropped from *inside* real panels (`textures.py`), plus real pool pages where our rules and
  chiqui7's model agree at IoU ≥ 0.85 (`agree.py`; on the 40 bench pages that agreement was right
  18/18). The pool: 14 chapters of 7 series not in the bench (`fetch_pool.py`, once, 1 request a
  second) — 276 pages, 89 agreed.
- **Test:** the 40 hand-labelled bench pages, never trained on, scored every 500 steps with
  `pd_eval.mjs`. The bar: chiqui7 30/40, our rules 24/40.

On the server, after the pool or the labels change:
```
cd /root/panel-eval && venv/bin/python train/pool_prep.py
node /www/app/test/panels/eval/rules_preds.mjs /root/panel-bench/pool-rgba preds/rules-pool.json
PAGES_DIR=/root/panel-bench/pool-rgba venv/bin/python run_yolo.py chiqui7-pool models/chiqui7-int8.onnx 1024
venv/bin/python post.py preds/chiqui7-pool.json preds/chiqui7-pool-nest.json 0.6
OUT=agree-pool.json venv/bin/python agree.py preds/rules-pool.json preds/chiqui7-pool-nest.json 0.85
rm train/tex/*.png && venv/bin/python train/textures.py preds/rules-pool.json
sh train/mac_bundle.sh        # → /root/panel-eval/panel-train.tar.gz (host: data/roki-ee/root/…)
```
On the Mac: `tar xzf panel-train.tar.gz && cd panel-train && sh setup_mac.sh`, then
`. venv/bin/activate && sh run.sh r2-mac 6000` (Node needed for the scoring). The script uses
the M1's GPU (`mps`) when PyTorch offers it. Untested there yet.

## Round 3: the review (2026-12-07)

About 500 new pages from 13 more series (`fetch_pool.py` with `POOL_OUT=/root/panel-bench/review`)
are drafted by roki's round-2 model (`review_drafts.py` → `/root/panel-bench/review-drafts.json`)
and judged by the owner at **`/lab/panel-review.html`**: ✓ Good keeps the model's panels as the
page's label, ✗ Bad leaves the page out (→ / ← or G / B; U back). Labels go to
`test/panels/review/<name>.json` (`status` accepted / rejected), never into the test set.
`train.py` takes every accepted page as a real page (`PE_REVIEW`, `PE_REVIEW_TRUTH`), real pages
are half of each batch (`REAL_SHARE`, 0.3 in round 2), and the synthetic pages now include panels
sharing a single ruled line and very thin gutters (round 2 merged those). `mac_bundle.sh` carries
the accepted pages. Rebuild the bundle after the review, then download it at
`/lab/panels/bundle` and train as before.
