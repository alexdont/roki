# Off-the-shelf panel models (phase 3 of `dev_docs/panel-detection-plan.md`)

The environment lives on the bind mount: `/root/panel-eval/` (`venv/` with torch CPU,
ultralytics, onnxruntime, transformers 4.49 for Magi; `hf/` the downloaded weights; `models/`
rebuilt checkpoints and ONNX copies; `preds/` each model's panels; `scores/` pd_eval results).
These scripts are copies kept for the record; run them from `/root/panel-eval`.

```
venv/bin/python run_yolo.py <name> <weights> [imgsz] [conf]     # → preds/<name>.json
  PANEL_IDS=1   which classes are panels (default: names containing panel/frame)
  USE_BOX=1     boxes instead of mask outlines
venv/bin/python post.py preds/a.json preds/a-nest.json 0.6     # drop panels ≥ 60% inside a bigger one
venv/bin/python run_magi.py                                     # Magi v2 → preds/magiv2.json
PD_PRED=/root/panel-eval/preds/<name>.json node test/panels/pd_eval.mjs   # score, same metric
```

Three repos ship `.safetensors` Ultralytics will not load: they were rebuilt from the
architecture yaml (`SegmentationModel(cfg, nc)`, `load_state_dict`, 0 keys missing) and saved as
`models/<name>.pt`. Oliverdsfdsf's class names are Panel = 1 (its card lists them the other way).
