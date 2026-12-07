# Panel detector benchmark

Scores `priv/static/lab/panel_detect.js` (the manga lab's panel finder). The plan this serves is
`dev_docs/panel-detection-plan.md`.

## Where things are

- **Pages:** `/root/panel-bench/pages/` — per page `<name>.img` (the picture) and `<name>.rgba`
  (`<u32 w><u32 h>` then RGBA: the browser's decoded pixels, what the detector reads). `/root` is a
  bind mount, so they survive a container recreate. They are raws and never go into the repo.
  `/root/panel-bench/pages.json` records where pages added from the lab came from;
  `/root/panel-bench/scratch/` holds the earlier sessions' crops, masks and contact sheets.
- **Truths (shapes):** `test/panels/truth/<name>.json` — `{w, h, panels: [{pts: [[x, y]…]}], tags,
  note, by, at}`, panels in reading order, in the picture's own pixels. Drawn in the labeller.
- **Counts (old):** `test/panels/truth.json`, name → number of panels; kept for continuity.

## Adding and labelling pages

- In the OCR lab (`/lab/manga-ocr.html`), open a page and press **+ Bench**: the picture and the
  browser's pixels go into the bench under `<series>_c<chapter>_p<page>` (editable). A picture
  already in the bench under another name is refused.
- `/lab/panel-label.html` (signed in) lists the bench; a page without a truth opens with the
  detector's panels as a dashed draft — drawn by the model engine by default (`Draft by:` switches
  to the rules, per device in `roki:label:engine`; the rules draw it if the model fails to load).
  A model draft is right more often, so there is less to correct — but check it as carefully: a
  truth that copies the model's mistakes would flatter the model in `pd_eval`. Correct it — drag points, draw (R rect, P polygon), split
  (S, two clicks across), merge (M), delete, order (O, click in reading order), tags — and save
  (Ctrl+S, or Enter to save and open the next unlabelled page). Saving writes the truth file
  into the repo; commit them.
- `grab_px.js` still grabs a page's pixels by script (`NAME=… PAGE=… CH=<chapter url>`).

## Scoring

```
node test/panels/pd_eval.mjs                          # shapes: every page with a truth file
node test/panels/pd_eval.mjs kenja2_15                # one page, with what went wrong
PD_OUT=before.json node test/panels/pd_eval.mjs       # keep per-page results…
PD_BASE=before.json node test/panels/pd_eval.mjs      # …and list pages mended / broken since
PD_VARIANT='{"restLine":false}' node test/panels/pd_eval.mjs   # detector options
node test/panels/pd_bench.mjs                         # the old count score (truth.json)
node test/panels/pd_dump.mjs out.json                 # hulls, for drawing over the pages
```

`pd_eval` matches found panels to true ones at IoU ≥ 0.75 (`PD_IOU`); a page is correct when every
true panel is matched and nothing extra was found. It reports page-correct, panel precision /
recall / F1, mean IoU, reading order on the correct pages, and each by tag and by series.

Shapes, 39 pages (2026-12-07): before approach A 23/39 page-correct, F1 0.751
(`/root/panel-bench/eval-baseline.json`); with A 24/39, F1 0.771 (`eval-A.json`).

`PD_VARIANT` is the options object `detectFromImage` takes; `{"trace": true}` logs what the
flood, the cut search, the frame finder and the corner-rectangle search decide on each page.

The 39-page count set of 2026-12-07 (Kenja no Mago ch. 1 pp. 3–42 and six of ch. 2, Spy×Family,
One-Punch Man, Berserk): the defaults `exact 24/39, within ±1 34/39, mean |err| 0.59` (ch. 2 p. 15,
black gutters inside white margins, reads 2 for 5)
(plain, on the 35 before ch. 2 p. 4: `exact 15/35, within ±1 26/35, mean |err| 1.11`), ≈570 ms a page in Node. The pages are the
browser's decoded pixels where it mattered (`kenja2_2` was grabbed from the lab page: PIL and
Chromium decode a JPEG a little differently, and a page can read differently in the two).
What still misses:
Berserk's 4–6 px gutters (the escalation pass gets some), a borderless panel between framed
ones whose caption box opens the frame to the page (Kenja 7), a framed panel whose border is
covered by the borderless neighbour's art (Kenja 30: the boy's face stays with the grandfather),
and a few counts that are a matter of opinion (a caption strip on its own or not).

The score counts panels only. A page can have the right count and the wrong panels (Kenja ch. 2
p. 6: four before and after the fix), so for a change to how pieces are shaped, dump the hulls
with the option on and off (`pd_dump.mjs`) and compare the JSON page by page.
