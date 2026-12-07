# Panel detector benchmark

Scores `priv/static/lab/panel_detect.js` (the manga lab's panel finder) against hand-counted
pages. The pages themselves are not in the repo (they are raws); the counts are (`truth.json`).

Set up a page directory (`PD_DIR`, default the session scratchpad used on 2026-12-07) holding,
per page, `<name>.img` (the picture, any format PIL reads) and `<name>.rgba` (`<u32 w><u32 h>`
then RGBA bytes — made with PIL: `np.asarray(im.convert("RGBA")).tobytes()`), and `truth.json`
mapping name → panel count. Then:

```
PD_DIR=/path/to/pages node test/panels/pd_bench.mjs                 # the shipped defaults
PD_DIR=… PD_VARIANT='{"plain":true}' node test/panels/pd_bench.mjs   # the detector as taken over
PD_DIR=… PD_ROWS=1 node test/panels/pd_bench.mjs                     # a row per page
PD_DIR=… node test/panels/pd_bench.mjs kenja_9 kenja_7               # only those pages
PD_DIR=… node test/panels/pd_dump.mjs out.json                       # hulls, for drawing over the pages
```

`PD_VARIANT` is the options object `detectFromImage` takes; `{"trace": true}` logs what the
flood, the cut search, the frame finder and the corner-rectangle search decide on each page.

The 38-page set of 2026-12-07 (Kenja no Mago ch. 1 pp. 3–42 and five of ch. 2, Spy×Family,
One-Punch Man, Berserk): the defaults `exact 24/38, within ±1 34/38, mean |err| 0.53`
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
