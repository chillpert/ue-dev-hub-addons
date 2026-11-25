from hubdrv import *
h = Helper()
git("reset", "-q", "--hard"); git("clean", "-fdq"); git("switch", "-q", "develop")
ro = lambda r: not os.access(ROOT / r, os.W_OK)
show("BUG-10 lock", h.call("lock", {"paths": ["Content/Maps/MainMenu.umap"]}))
show("BUG-10 lock again (mine)", h.call("lock", {"paths": ["Content/Maps/MainMenu.umap"]}))
show("BUG-11 lock text + missing", h.call("lock", {"paths": ["Docs/Plan1.txt", "Content/Nope.uasset"]}))
ids = {l["path"]: l["id"] for l in h.call("locks")[1]}
print("locks:", ids)
os.chmod(ROOT / "Docs/Plan1.txt", 0o666)
show("BUG-12 unlock with wrong mapped path", h.call("unlock", {"ids": [ids["Content/Maps/MainMenu.umap"]], "paths": {ids["Content/Maps/MainMenu.umap"]: "Docs/Plan1.txt"}}))
print("Plan1 read-only:", ro("Docs/Plan1.txt"), "| MainMenu read-only:", ro("Content/Maps/MainMenu.umap"))
print("left:", out("lfs", "locks"))
h.close()
