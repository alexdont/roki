"""Pool pages → .rgba (what the JS detector reads), once each."""
import glob, os, struct, numpy as np
from PIL import Image
for f in sorted(glob.glob("/root/panel-bench/pool/*")):
    name = os.path.splitext(os.path.basename(f))[0]; out = f"/root/panel-bench/pool-rgba/{name}.rgba"
    if os.path.exists(out): continue
    im = np.asarray(Image.open(f).convert("RGBA")); h, w = im.shape[:2]
    open(out, "wb").write(struct.pack("<II", w, h) + im.tobytes())
print(len(os.listdir("/root/panel-bench/pool-rgba")), "pages")
