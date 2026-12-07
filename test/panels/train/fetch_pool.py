"""Fetch raw chapters into the unlabelled pool, once, slowly (1 request a second).
   python fetch_pool.py series:chapter_no [...]   → /root/panel-bench/pool/<series>_c<ch>_p<n>.<ext>"""
import sys, re, time, os, urllib.request
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
OUT = os.environ.get("POOL_OUT", "/root/panel-bench/pool")
def get(url, ref=None):
    h = {"User-Agent": UA}
    if ref: h["Referer"] = ref
    with urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=30) as r: return r.read()
for arg in sys.argv[1:]:
    series, ch = arg.split(":")
    page = get(f"https://rawkuma.net/manga/{series}/").decode("utf8", "replace")
    m = re.search(rf"https://rawkuma\.net/manga/{re.escape(series)}/chapter-{re.escape(ch)}\.\d+/", page)
    if not m: print(arg, "chapter not found"); continue
    time.sleep(1)
    html = get(m.group(0)).decode("utf8", "replace")
    imgs = sorted({u for u in re.findall(r"https://cdn\.rawkuma\.com/[^\"'\s)]+?/\d+\.(?:jpe?g|webp|png)", html)}, key=lambda u: int(re.search(r"/(\d+)\.\w+$", u).group(1)))
    n = 0
    for u in imgs:
        no = int(re.search(r"/(\d+)\.\w+$", u).group(1)); ext = u.rsplit(".", 1)[1]
        dst = f"{OUT}/{series}_c{ch}_p{no}.{ext}"
        if os.path.exists(dst): continue
        time.sleep(1)
        try: data = get(u, "https://rawkuma.net/"); open(dst, "wb").write(data); n += 1
        except Exception as e: print(" ", u, e)
    print(arg, len(imgs), "pages,", n, "fetched", flush=True)
