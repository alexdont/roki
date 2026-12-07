#!/bin/sh
# Pack everything a training run needs, for a machine with a GPU (an M1 Mac: PyTorch's "mps").
# On the server:  sh /root/panel-eval/train/mac_bundle.sh   → /root/panel-eval/panel-train.tar.gz
# On the Mac:     tar xzf panel-train.tar.gz && cd panel-train && sh setup_mac.sh
#                 . venv/bin/activate && sh run.sh r2-mac 6000
# Results (runs/<name>/model-*.pt, scores) come back with scp.
set -e
B=/root/panel-eval/panel-train; rm -rf $B; mkdir -p $B/train $B/preds $B/pool $B/bench $B/www/test/panels $B/www/priv/static/lab
cp /root/panel-eval/train/train.py /root/panel-eval/train/synth.py $B/train/
cp -r /root/panel-eval/train/tex $B/train/tex
cp /root/panel-eval/agree-pool.json $B/; cp /root/panel-eval/preds/chiqui7-pool-nest.json $B/preds/
for n in $(python3 -c "import json;print(' '.join(json.load(open('/root/panel-eval/agree-pool.json'))))"); do cp /root/panel-bench/pool-rgba/$n.rgba $B/pool/; done
cp -r /www/app/test/panels/truth $B/www/test/panels/truth
for f in /www/app/test/panels/truth/*.json; do n=$(basename $f .json); cp /root/panel-bench/pages/$n.rgba $B/bench/; done
cp /www/app/test/panels/pd_eval.mjs $B/www/test/panels/; cp /www/app/priv/static/lab/panel_detect.js $B/www/priv/static/lab/
cat > $B/setup_mac.sh <<'EOS'
python3 -m venv venv && . venv/bin/activate && pip install -q torch torchvision segmentation-models-pytorch timm opencv-python-headless numpy pillow
python -c "import torch; print('mps' if torch.backends.mps.is_available() else 'no mps')"
EOS
cat > $B/run.sh <<'EOS'
# sh run.sh <run name> [steps]   (needs node for the scoring: brew install node)
D=$(cd $(dirname $0) && pwd)
PE_BASE=$D PE_POOL=$D/pool PE_BENCH=$D/bench PE_TRUTH=$D/www/test/panels/truth PE_PDEVAL=$D/www/test/panels/pd_eval.mjs python $D/train/train.py "$@"
EOS
cd /root/panel-eval && tar czf panel-train.tar.gz panel-train && rm -rf $B && ls -la panel-train.tar.gz
