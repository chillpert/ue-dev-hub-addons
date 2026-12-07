import stat
import hubdrv as H
from hubdrv import *
h = Helper()
git("reset", "-q", "--hard"); git("clean", "-fdq")
git("switch", "-q", "feat/push-test")
def ro(rel):
    return not os.access(ROOT / rel, os.W_OK)

print("=== L1 lockable files / context / branch lists")
ok, lf, _ = h.call("lockableFiles"); print("lockable", len(lf), [x for x in lf if "Ü" in x or " " in x][:5])
show("lockContext", h.call("lockContext"))
show("branchNames", h.call("branchNames"))
show("branchChanges", h.call("branchChanges"))
show("filesOn feat/weather-system", h.call("filesOn", {"branch": "feat/weather-system"}))
show("filesOn bogus", h.call("filesOn", {"branch": "--all"}))
print("read-only before lock:", ro("Content/Maps/MainMenu.umap"), ro("Content/Characters/Größe/SK_Ünïcödé.uasset"))

print("=== L2 lock several incl. unicode and space path")
paths = ["Content/Maps/MainMenu.umap", "Content/Characters/Größe/SK_Ünïcödé.uasset", "Content/Maps/Test Level 01.umap"]
show("lock", h.call("lock", {"paths": paths}))
ok, locks, _ = show("locks", h.call("locks"))
print("git lfs locks:", out("lfs", "locks"))
print("writable after lock:", [not ro(p) for p in paths])
show("lock again (already mine)", h.call("lock", {"paths": paths[:1]}))
show("lock non-lockable text file", h.call("lock", {"paths": ["Docs/Plan1.txt"]}))
show("lock missing file", h.call("lock", {"paths": ["Content/Nope.uasset"]}))
show("lock outside", h.call("lock", {"paths": ["../x.uasset"]}))

print("=== L3 commit a file I hold the lock on, and a case-variant path")
asset("Content/Maps/MainMenu.umap", 20)
h.call("stage", {"paths": ["Content/Maps/MainMenu.umap"]})
show("commit locked-by-me", h.call("commit", {"summary": "Edit MainMenu under my lock", "body": "", "paths": ["Content/Maps/MainMenu.umap"]}))
ok, ov, _ = h.call("overview")

print("=== L4 unlock: normal, B20 arbitrary path made read-only, force")
ids = {l["path"]: l["id"] for l in h.call("locks")[1]}
show("unlock with mapped unrelated path", h.call("unlock", {"ids": [ids["Content/Maps/Test Level 01.umap"]], "paths": {ids["Content/Maps/Test Level 01.umap"]: "Docs/Plan1.txt"}}))
print("Docs/Plan1.txt read-only now:", ro("Docs/Plan1.txt"))
os.chmod(ROOT / "Docs/Plan1.txt", stat.S_IWRITE | stat.S_IREAD)
show("unlock MainMenu (committed, unpushed)", h.call("unlock", {"ids": [ids["Content/Maps/MainMenu.umap"]]}))
show("unlock bogus id", h.call("unlock", {"ids": ["999999"]}))
show("unlock force", h.call("unlock", {"ids": [ids["Content/Characters/Größe/SK_Ünïcödé.uasset"]], "force": True}))
print("locks left:", out("lfs", "locks"), "| read-only after unlock:", [ro(p) for p in paths])
show("push", h.call("push"))

print("=== P1 PRs")
show("prList", h.call("prList"))
ok, pr, _ = show("prCreate", h.call("prCreate", {"title": "Push test: tüdeldü 🎮", "body": "Created by the add-on test.\n\n- item", "base": "develop", "draft": True}))
num = pr["number"] if ok and isinstance(pr, dict) else None
print("num", num)
if num:
    show("prDetails", h.call("prDetails", {"number": num}))
    show("prEdit", h.call("prEdit", {"number": num, "title": "Push test (edited)", "body": "Edited body"}))
    show("prSetDraft false", h.call("prSetDraft", {"number": num, "draft": False}))
    show("prReview approve own", h.call("prReview", {"number": num, "verdict": "approve", "body": "lgtm"}))
    show("prReview comment", h.call("prReview", {"number": num, "verdict": "comment", "body": "A comment from the test"}))
    show("prSetOpen close", h.call("prSetOpen", {"number": num, "open": False}))
    show("prSetOpen reopen", h.call("prSetOpen", {"number": num, "open": True}))
    show("prCreate duplicate", h.call("prCreate", {"title": "dup", "body": "", "base": "develop", "draft": False}))
    show("prCreate into bogus base", h.call("prCreate", {"title": "dup", "body": "", "base": "nope", "draft": False}))
    git("switch", "-q", "develop")
    git("fetch", "-q", "origin", pr["head"]); git("switch", "-q", pr["head"])  # was prCheckout; the hub switches branches now
    print(state())
    show("prMerge bogus method", h.call("prMerge", {"number": num, "method": "octopus"}))
h.close()
