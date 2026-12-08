# Manga panel detection — plan to a releasable package

Written 2026-12-07 for whoever picks this up next (the detector's history is in `CLAUDE.md`,
"The manga OCR lab", and `test/panels/README.md`). Read those two first.

## Where it stands, honestly

`priv/static/lab/panel_detect.js` is 2,800 lines of hand-written rules: flood the gutter from
the page border, cut fused regions along gutter lines, find drawn frames, then ~20 named
repairs (`cornerRect`, `bandEnds`, `framedCut`, `thinCross`, `fragmented`, `seenCorner`,
`restLine`, …), each added for one page that failed. On the 38 hand-counted pages it gets the
panel **count** right on 24 (63%), within one on 34. Every fix today mended exactly one page
and moved nothing else — which is the sign of a rule set being fitted page by page, not of a
detector converging. It will keep failing on the next unseen page.

Known structural gaps (not tuning problems):

1. **One gutter colour per page.** `bgDark` is decided from a 3 px frame round the page.
   Kenja no Mago ch. 2 p. 15 has white page margins and **black gutters** between panels:
   `bgDark false`, the black is read as ink, the whole page is one region (90%), result 2
   panels instead of 5. The pixels are `kenja2_15.rgba` in `/root/panel-bench/pages`
   (count truth 5 in `truth.json`).
2. **Borderless panels** (no frame, art straight on the page) are only recovered by special
   cases (`restLine`, `frameRest`).
3. **Panels sharing a single ruled line** (no gutter) depend on the frame finder, which wants
   four lines and visible corners.
4. **Art over borders** (heads, hair, balloons across a frame) breaks both the flood and the
   frame finder.
5. **The benchmark counts panels.** A page can score "correct" with wrong panels (ch. 2 p. 6
   did). 38 pages from 4 series is far too few and too narrow to claim anything.

"110% correct on every page" is not a thing any detector reaches; what can be built is a
detector with a **measured** accuracy on a broad set, that **knows when it is unsure**, and a
reader that degrades gracefully then (whole page, or one tap to fix). The plan is built on
that.

## Hard constraints

- Runs **in the browser** (worker), never on the server. No request to our server per page.
- Works without a GPU; a phone must manage a page in well under a second after first load.
- Shipped as a package others can install; licences of every model, weight and dataset must
  allow redistribution (check each — do not assume; see "Licences" below).
- Output stays what the lab uses now: panels in reading order, each a polygon (`hull`), a box,
  `escapes`, plus — new — a **confidence**.

## Step 0 — measurement first (do this before touching the detector)

Nothing below can be judged without it.

1. **Ground truth as shapes, not counts.** Per page: a list of panel polygons (4+ points) in
   reading order. Format: one JSON per page beside the image, `{w, h, panels: [{pts: [[x,y]…]}]}`.
2. **A labelling page** (`/lab/panel-label.html`): shows the page with the current detector's
   panels pre-drawn; drag corners, split, merge, delete, add, reorder; saves the JSON.
   Correcting a prediction takes seconds; this is what makes 500 pages feasible.
3. **The set**: ≥ 500 pages, ≥ 40 series, deliberately covering: white gutters, black gutters,
   mixed (p. 15), borderless panels, slanted layouts, shared-line dividers, splash pages,
   4-koma, double-page spreads, seinen thin gutters (Berserk), shoujo overlapping layouts,
   scans with skew/noise/JPEG mush, colour pages, manhwa/webtoon strips (decide: in scope or
   explicitly out). Split **by series** into dev (tune on) and test (never look at until a
   release candidate) — tuning on test is how today's rules got fitted.
4. **Metric** (script replaces `pd_bench.mjs`): match predicted to true panels by IoU
   (Hungarian or greedy at IoU ≥ 0.75). Report per page: all panels matched and none extra =
   **page correct**. Report: page-correct rate (the headline), panel precision/recall/F1, mean
   IoU of matches, reading-order correctness (Kendall tau or exact), and each by category
   (black gutter, borderless, …). Keep the old count score only for continuity.
5. **Public data for breadth**: Manga109 (frame boxes for 109 volumes; academic licence,
   Manga109-s subset allows commercial use — verify the current terms) for training and as a
   second test set; eBDtheque and DCM772 (comics, for generalisation). Our own labelled pages
   stay the test set that matters, because they are what the reader actually opens.

Deliverable: `test/panels/` holds the labeller's JSON truths, `pd_eval.mjs`, and a baseline
table for the current detector by category. Expect the baseline page-correct rate to be
well under the 63% count score.

## The candidate approaches

Each is a real option; the table at the end says what to take from each.

**A. Polarity-free gutter finding (classical, fixes p. 15's class).** Drop the page-level
`bgDark`. A gutter is a *uniform band* — near-constant colour, low texture, long and thin —
whatever its colour. Compute a flatness map (local variance + gradient magnitude under a
threshold), take connected flat areas that are extreme (near-white or near-black) and
band-shaped or touching the page border, and flood from those. White margins and black
gutters on one page then both count. Cheap, no model, and it removes a whole class of failure.
Risk: solid black panels and night skies are flat and black too — needs the band-shape /
straight-edge test (a gutter has two long parallel straight edges; a sky does not).

**B. Line graph → faces (classical, fixes shared-line and slanted layouts).** Detect long
straight segments (the existing `sweep` in `findFrames`, or LSD), extend them to their
intersections, build a planar graph, enumerate its faces, and score each face as a panel
(sides drawn, content inside, convexity, size). Panels separated by one ruled line, slanted
dividers and black/white gutters are all the same thing to it. Risk: art lines (horizon,
buildings, speed lines) make false faces — needs the face scoring, and benefits a lot from a
model's border-probability map instead of raw edges (see F).

**C. Recursive X-Y cut on a gutter-energy map (classical, the Kumiko family).** Project the
flatness/border map along x and y (and a few slants), cut at the strongest full-span valley,
recurse. Robust and simple on regular grids, gives reading order for free (the cut tree *is*
the order). Fails on L-shaped/overlapping layouts. Worth having as the *ordering* method and
as a sanity check, not as the detector.

**D. Small segmentation network in the browser (learned).** A U-Net-style model with a tiny
encoder (MobileNetV3-small / EfficientNet-lite) at 384–512 px input, three output maps:
*panel interior*, *panel border*, *gutter/background* (the "DeepPanel" idea — look at that
project and its Apache-licensed weights first; it was built for exactly this on phones).
Post-process: threshold interior minus border, connected components (or watershed with
interiors as seeds), polygon per component. 1–5 MB quantised, 50–200 ms a page with
onnxruntime-web (WASM SIMD; WebGPU where there is one). It handles black gutters, borderless
panels and art over borders because it has *seen* them, which rules cannot. Risk: blobby
edges (fix with B/E snapping), needs training data (Step 0 + Manga109).

**E. Instance detector/segmenter (learned).** YOLO-nano/small-seg (or RT-DETR-tiny) trained
on panels: boxes or masks per panel, with scores. ~6–12 MB int8/fp16, 100–400 ms WASM.
Directly gives instances and confidences; boxes handle overlap well. Risk: boxes are wrong for
slanted panels (use the seg head or oriented boxes), and the Ultralytics code/weights are
AGPL — a model trained with it inherits that question (see Licences; prefer an
Apache/MIT-licensed trainer such as RT-DETR, YOLOX, RTMDet, or D-FINE).
Existing weights to *evaluate before training anything*: the comic/manga panel YOLO models on
Hugging Face, and Magi (`ragavsachdeva/magi`, panels + text + characters + reading order; too
big for a browser and check its licence, but an excellent **teacher** for auto-labelling).

**F. Model proposes, geometry refines (hybrid — the recommended core).** The network (D or E)
says *where the panels are*; the classical parts say *exactly where their edges are*: each
proposed polygon's sides are snapped to the nearest strong straight line within a few percent
of the page (from B's segments / D's border map), corners re-intersected, and the result
clipped to the page. Neural recall with pixel-exact edges, which is what the zoom needs.

**G. Text as a constraint (we already have OCR boxes).** mokuro's text boxes are known for the
page (when Detect has run) and a cheap text detector could run in-browser otherwise. Rules: a
panel border never cuts through a text block; every balloon belongs to one panel (attach
strays — today's `restLine` caption rule, generalised); panel order must agree with the
balloons' order. Use it to veto cuts and to break ties, and as an extra confidence signal.

**H. Chapter-level priors.** Within a chapter the gutter colour, gutter width, border
thickness and page margins are constant. Estimate them from the pages the detector is sure
about and apply to the rest (p. 15's black gutters are trivially identified once pp. 14 and
16 are known). Also: a page whose panel count/coverage is an outlier for its chapter is
flagged unsure.

**I. Test-time checks and confidence.** Run the detector on the page and on its mirror (and
±2 % scale); panels that are not stable are low-confidence. Combine with: model scores,
coverage (panels should cover ~all non-gutter ink), agreement between the model's and the
classical reading (A/B). Output a per-page confidence. Below a threshold the reader shows the
whole page (or the coarser, agreed-on split) rather than a wrong zoom.

**J. The person in the loop.** In the reader: a two-finger "this is wrong" gesture → merge /
split / redraw one panel, saved per page (and, opt-in, sent back as a correction). Corrections
are stored by image hash so every reader of that page benefits, and they are free labelled
data for the next training round. This is what turns 97% into "always right for me".

## What to take from each — the combined design

```
page pixels ──► [1] normalise (grey, ≤1024 px long side, skew estimate)
              ├► [2] network (D, seg: interior / border / gutter)        ← learned
              ├► [3] flat-band gutter map, polarity-free (A)            ← classical
              └► [4] straight segments (B's sweep) on image + border map
        [2]+[3] ──► [5] panel proposals: components / watershed
        [5]+[4] ──► [6] refine: snap sides to segments, re-intersect corners (F)
        [6]+text ─► [7] constraints: no cut through text, attach strays (G)
              ──► [8] order: X-Y cut tree over the final panels, rtl/ltr (C)
              ──► [9] confidence: model score × stability × agreement × chapter prior (H, I)
              ──► panels + confidence   (low → whole page / coarse split; fixes via J)
```

- **Core = F**: a small segmentation model (D) for proposals, classical lines for edges.
  Segmentation rather than boxes because manga panels are polygons and often slanted; if the
  evaluation shows instance confusion on touching panels, add E's detector head or switch.
- **A is done regardless, and first**: it is a few days' work, fixes the black-gutter class
  today, and remains the no-model fallback (package usable with zero downloads).
- **The 20 page-specific rules are not carried over.** Keep the old detector in the bench as
  the baseline to beat; port only pieces that survive as general (the segment sweep, the hull
  building, `orderPanels`, the escapes/view logic). A rule that exists for one page is
  re-admitted only if the dev set shows it helps a category.
- **C** supplies reading order; **G, H, I** supply vetoes and the confidence; **J** is the
  product answer to the last few percent.

## Work order (each phase ends with numbers from `pd_eval`)

**Phase 1 — measurement (Step 0).** Labeller, shapes metric, ≥ 150 pages labelled to start
(grow to 500 while the rest proceeds), baseline table. *Gate: nothing else merges without a
before/after table by category.*

**Phase 2 — approach A + cleanup, no model.** Polarity-free gutters; p. 15 → 5 panels; add
the black-gutter and mixed pages to the set. Restructure the file into modules
(`gutter`, `segments`, `proposals`, `refine`, `order`, `confidence`) with the old rules
behind one `legacy` switch. *Gate: page-correct on dev not lower than today anywhere, higher
on black/mixed gutters.*

**Phase 3 — evaluate existing models before training.** In a notebook/Node script (server
side is fine *for evaluation only*): run DeepPanel, the public YOLO panel models and Magi on
the dev set through `pd_eval`. This decides D vs E and tells how far off-the-shelf gets.
Record size, licence, speed in onnxruntime-web on a mid phone and a laptop without GPU.

**Phase 4 — train our own small model.** Data: Manga109(-s) frames + our labelled pages +
Magi-auto-labelled pages from the raws we read (teacher labels, spot-checked in the
labeller). Augment: invert (white↔black gutters — this alone covers p. 15's class), JPEG
noise, skew, scale, crop, screentone moiré. Export ONNX, quantise, target ≤ 5 MB and
≤ 200 ms WASM at 512 px. Training needs a GPU box — not this container (CPU only); a rented
GPU for a few hours or the owner's machine. *Gate: beats Phase 2 on every category of dev.*

**Phase 5 — hybrid refine + constraints + confidence (F, G, H, I).** Then calibrate the
confidence on dev: choose the threshold where "confident" pages are ≥ 99% page-correct, and
report what share of pages falls below it (those get the fallback).

**Phase 6 — the reader's side (J)** in the lab: fallback behaviour for unsure pages, the fix
gesture, corrections stored by image hash.

**Phase 7 — release candidate.** Run the untouched **test** split once. Publish the numbers
by category in the README, including the failures. If a category is under target, it is
listed as a known limitation, not hidden.

**Phase 8 — the package.**
- npm ES module (name to be chosen by the owner), zero dependencies for the classical path;
  the model path lazy-loads onnxruntime-web and the weights (self-hosted by the installer or
  from a CDN; cached). API:
  `detectPanels(imageData | ImageBitmap | HTMLImageElement, {direction, model?, text?, chapter?}) → {panels, confidence, ms}`,
  plus `createWorker()` so it never blocks the page. Typed (`.d.ts`).
- A Hex package that ships the built JS, the worker and the weights as static assets (the way
  the owner's other packages do), for Phoenix apps.
- Demo page (drop an image, see panels, toggle model/classical), the benchmark numbers, the
  labelled-format spec, and the evaluation script so others can test on their own pages.
- Versioned weights; the classical fallback always works offline.

## Targets to hold a release to

| | target |
|---|---|
| page-correct, test split, all categories | ≥ 95% |
| page-correct on pages the detector calls confident | ≥ 99% |
| share of pages called confident | ≥ 90% |
| reading order correct on page-correct pages | ≥ 98% |
| time per page, phone, model warm | ≤ 300 ms |
| download (model + runtime), once | ≤ 10 MB |

These are proposals; the Phase 1 baseline and Phase 3 results will say whether they are
realistic, and they should be revised with numbers, not hope.

## Licences — check before building on anything

- **Manga109**: academic use; the **Manga109-s** subset permits commercial use. Read the
  current terms; a model trained on it and redistributed is the question to settle.
- **Ultralytics YOLO (v8/11/12)**: AGPL-3.0, and they hold that trained weights are covered.
  Prefer an Apache/MIT trainer (RT-DETR, YOLOX, RTMDet, D-FINE, or a plain U-Net in PyTorch).
- **Magi**: check the model card; use only as a teacher for labels if redistribution is not
  allowed (labels it produces on our pages, corrected by hand, are our data).
- **DeepPanel**: Apache-2.0 at last look — verify, and check what its weights were trained on.
- **onnxruntime-web**: MIT.
- The raws themselves are never shipped: truths reference pages by hash; the repo keeps
  polygons only (as now).

## Open decisions for the owner

1. Scope: manga pages only, or webtoon strips and Western comics too? (Changes the data.)
2. Is a one-time ~5–10 MB model download acceptable in the reader? (If not, only A–C/G–J.)
3. Where to train (needs a GPU for a few hours per round).
4. Package name and whether corrections may be shared between users.
5. Labelling time: 500 pages at ~20 s each with the pre-drawn labeller is about three hours —
   the single most valuable thing the owner can do for this.

## Immediate next actions (first session)

1. ~~`kenja2_15` → `truth.json` (5), confirm it fails (2 today).~~ Done.
2. ~~Build the labeller and the shapes metric~~ (done 2026-12-07: `/lab/panel-label.html`,
   `test/panels/pd_eval.mjs`, pages moved to `/root/panel-bench/pages`, the OCR lab's **+ Bench**
   adds pages). Still to do: **label** the 39 bench pages (the owner, in the labeller), then grow
   the set toward the coverage list in Step 0, and decide the dev/test split by series.
3. ~~Implement A~~ (first cut 2026-12-07, `bands` in panel_detect.js; see CLAUDE.md). Shapes
   baseline (39 hand-drawn truths): **23/39 page-correct, panel F1 0.751** → with A **24/39, F1
   0.771**; p. 15 mended, nothing broken. Kept results: `/root/panel-bench/eval-baseline.json`,
   `eval-A.json` (use as `PD_BASE`). Open: the set has ONE black-gutter page — add more
   (black, mixed, white-on-black) before trusting or tuning A further; bands still fire on black
   strips inside panels (One-Punch Man pp. 8, 11, 17) without changing their result. No page in
   the set has tags yet: tag them in the labeller so `pd_eval` reports by category.
   - Kenja no Mago ch. 1 p. 2 (`kenja-no-mago_c1_p2`, added 2026-12-07): the big middle panel is
     cut down a white SFX slash outlined in black (a "sealed" cut, no open gutter along it, score
     0.55). Tried and left out: `sealedCutMin` 0.6 (mends it, `kenja_40`, `spy_12`; breaks
     `kenja2_10`, `kenja2_2` — the cut p. 10 needs scores 0.50) and constant gutter width (the
     slash's accepted samples are steady 7–9 px, p. 10's real gutter 8–17). Nothing the
     classical cut finder measures separates them: a case for the learned proposals (Phase 3–4),
     not another rule. With it the set is 24/40.
4. ~~Phase 3's off-the-shelf evaluation~~ — done 2026-12-07, results below.

## Phase 3 results (2026-12-07): published models on our 40 labelled pages

Same metric (`pd_eval`, IoU ≥ 0.75, a page correct when every panel matches and nothing is
extra); models give no reading order, so their panels are put right to left, top to bottom by
the labeller's rule. Speeds are this server's CPU (16 cores) in Python unless marked.
Scripts and how to re-run: `test/panels/eval/README.md`; everything else in `/root/panel-eval`.

| detector | pages correct | panel F1 | size | licence (as stated → what it really is) |
|---|---|---|---|---|
| **Magi v2** (ragavsachdeva/magiv2) | **31/40 (78%)** | **0.934** | 2 GB, 3 s/page | personal / research / non-commercial only |
| **chiqui7/yolo11-manga-seg** + nested-drop 0.6 | **30/40 (75%)** | 0.922 | 41 MB (11 MB int8) | "MIT" — a fine-tune of Ultralytics' AGPL YOLO11; training data not named |
| same, int8, 1024 px | 30/40 | 0.925 | 11.4 MB, **~1.0 s/page in Chromium** (WASM, 1 thread) | |
| same, int8, 640 px | 27/40 | 0.916 | ~0.42 s/page in Chromium | |
| chiqui7 as published (no post-processing) | 27/40 | 0.907 | | |
| anonimkaq4 yolo11m-seg (synthetic ckpt), boxes + nested-drop | 28/40 | 0.896 | 90 MB | "other" (MangaSeg / Manga109-s) |
| ShadowB yolo26s-seg (Manga109) | 23/40 | 0.892 | 23 MB | "MIT" — Ultralytics + Manga109 terms |
| **ours (classical, with approach A)** | **24/40 (60%)** | 0.769 | 0, ~0.8 s/page in Node | ours |
| inkwell yolov8n | 16/40 | 0.866 | 12 MB | "other" |
| Oliverdsfdsf yolo26n-seg (class ids fixed) | 15/40 | 0.741 | 12 MB | Apache-2.0 (Ultralytics-trained) |
| leoxs22 yolo26n | 9/40 | 0.721 | 15 MB | AGPL-3.0 (its "Apache" ONNX copy is the same AGPL model) |

What this says:
- **Learned models already beat the rules.** Panel F1 0.92–0.93 against our 0.77; the best
  page-correct is 75–78% against 60%. The rule set's ceiling is visible: it gets the counts of
  the easy pages and misses on shapes.
- **They fail on different pages from ours.** Ours or chiqui7 per page (an oracle): 34/40;
  anything at all: 36/40; nobody gets berserk_10, berserk_19, kenja2_bldg, kenja_6. Ours is right
  where chiqui7 is not on kenja_3, kenja_15, kenja_25, spy_25 (chiqui7 splits a panel or draws
  it too small) — the hybrid (F) has something to combine.
- **Their misses** are mostly a panel split in two (an art line read as a border), a nested box
  kept as a panel (the nested-drop fixes most: 27 → 30), and wide gutters merged on Berserk.
- **Confidence threshold barely matters** (0.15–0.55 within one page): the extras are confident.
- **Mask outlines can be worse than boxes** (anonimkaq4's masks trace the border ring: 4/40 →
  28/40 with boxes).
- **Speed** is the gap to the plan's 300 ms target: ~1 s a page at 1024 px int8 on a desktop
  CPU, single-threaded (the lab page is not cross-origin isolated, so WASM threads are off;
  COOP/COEP headers on the reader page would allow them); ~0.4 s at 640 px for three pages less.
  A phone will be 2–4× slower; WebGPU not measured.
- **Caveat:** the nested-drop threshold was chosen on these same 40 pages, and there is no
  held-out split yet — read 30/40 as optimistic until more pages are labelled.

Consequences for the plan:
1. **D vs E: E (an instance segmenter) is the proven shape** — every strong result here is a
   YOLO-style seg model. Train our own small one (phase 4) with an Apache/MIT trainer, because
   none of the strong published weights can be redistributed cleanly (AGPL lineage or
   non-commercial). These numbers are the bar it has to clear.
2. **Magi v2 as teacher** for auto-labelling pages to train on is the strongest option, but its
   licence is non-commercial; whether labels it proposes (corrected by hand in the labeller)
   may train a model that is then published is a question for the owner.
3. For roki itself (not the package), running chiqui7's int8 model in the lab would already
   beat the rule set — under its licence question (AGPL lineage), the owner's call.
4. Next measurements: speed with threads (COOP/COEP) and on a real phone; more labelled pages
   with a held-out split before any further threshold is chosen.

## Phase 4 (started 2026-12-07)

Approach D: a 4.6M-parameter U-Net (MobileNetV3-large, MIT/Apache stack) trained on synthetic
pages plus real pages where our rules and chiqui7's model agree (agreement was right on 18/18
bench pages; 89 of 276 pool pages from 7 other series agree). Everything is in
`test/panels/train/README.md`. **Training happens on the owner's M1 Mac, not the server** (a run
here used ~5 cores for ~2 h; stopped at step 50 on the owner's word). The bundle for the Mac is
`/root/panel-eval/panel-train.tar.gz` (235 MB).

**Round 2 result (6,000 steps on the Mac's GPU, ~2 h):** best at step 5000 — **29/40 page-correct,
F1 0.860** (precision 0.894, recall 0.829, mean IoU 0.960); step 6000 28/40. Scores by step: 500
22 · 1500 22 · 2000 24 · 2500 26 · 3000 25 · 4000 29 · 4500 29 · 5000 29 · 6000 28; recall only
moved once the learning rate came down. In the lab (`panel_unet.js`): the same 29/40 in Chromium,
~350 ms a page. Misses: 8 of 11 are two touching panels merged (thin gutters, a shared ruled line),
the rest a panel split or drawn short. Round 3: the owner reviews ~500 new pages drafted by this
model (✓/✗ fast, the hard ones fixed); more thin-gutter and shared-line synthetic pages.

**Round 3 (2026-12-08):** 180 owner-approved review pages (of 209 judged; 198 more drafted, not yet
reviewed) + the 89 agreed pool pages at half of each batch, shared-line / thin-gutter synthetic
pages added. It did not beat round 2 (best ≤ 29/40). **On the back burner** at the owner's call.
Likely next levers when it resumes: fix (not just reject) the pages the model gets wrong — Good /
Bad keeps only what it already knows — and a held-out split of the review pages.

**In the lab (2026-12-07):** chiqui7 int8 runs in the OCR lab as the **Model** engine
(`panel_model.js`, onnxruntime-web WASM, the model served from `/root/panel-bench/models/`, not
committed). Re-scored in Chromium through the lab's own code: 30/40 page-correct, F1 0.914, reading
order 30/30 (panel_detect.js's `orderPanels`), ~0.97 s a page on this CPU with one thread
(`/root/panel-eval/scores/browser.json`).
