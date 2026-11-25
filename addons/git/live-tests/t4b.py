import hubdrv as H
from hubdrv import *

h = Helper()

def c(msg, files):
    for f, v in files.items():
        if v is None: asset(f, 24)
        else: write(f, v)
    git("add", "-A"); git("commit", "-q", "-m", msg)
    return out("rev-parse", "HEAD")
def subjects(n=10): return out("log", "--format=%s", f"-{n}").splitlines()
def tree(): return out("rev-parse", "HEAD^{tree}")
print("=== H6 reorder: conflicting order, then a harmless one")
t0 = tree()
order = out("log", "--format=%H", "-5").splitlines()  # newest first
subj = dict(l.split("	") for l in out("log", "--format=%H	%s", "-5").splitlines())
print([subj[x] for x in order])
iE = [i for i, x in enumerate(order) if subj[x].startswith("E:")][0]
iC = [i for i, x in enumerate(order) if subj[x].startswith("C:")][0]
before = out("rev-parse", "HEAD")
conf = list(order); conf[iE], conf[iC] = conf[iC], conf[iE]
show("reorder conflicting (E before C)", h.call("reorder", {"order": conf}))
print("head unchanged", out("rev-parse", "HEAD") == before, state())
show("reorder same", h.call("reorder", {"order": order}))
subj = dict(l.split("\t") for l in out("log", "--format=%H\t%s", "-5").splitlines())
print([subj[x] for x in order])
# swap D (code) and the storm squash: they touch different files
iD = [i for i, x in enumerate(order) if subj[x].startswith("D:")][0]
iS = [i for i, x in enumerate(order) if subj[x].startswith("Storm")][0]
o2 = list(order); o2[iD], o2[iS] = o2[iS], o2[iD]
show("reorder harmless", h.call("reorder", {"order": o2}))
print(subjects(5), "tree same", tree() == t0)
show("reorder stale list", h.call("reorder", {"order": order[:-1]}))

print("=== H7 undo, undo again, then restore the first point")
pts0 = h.call("restorePoints")[1]
top = out("rev-parse", "HEAD")
show("undo newest", h.call("undoCommits", {"hash": top}))
print(subjects(4), state()["status"])
show("undo again (next)", h.call("undoCommits", {"hash": out("rev-parse", "HEAD")}))
print(subjects(4), state()["status"])
ok, pts, _ = show("restorePoints", h.call("restorePoints"))
first_undo = [p for p in pts if p not in pts0][-1]
print("restoring", first_undo)
show("restore before first undo", h.call("restore", {"id": first_undo["id"]}))
print("back at top", out("rev-parse", "HEAD") == top, state()["status"])

print("=== H8 restore with uncommitted changes (unrelated file kept; conflicting file set aside)")
write("Docs/unrelated-wip.txt", "keep me\n")
p_before = h.call("restorePoints")[1][0]["id"]
show("undo", h.call("undoCommits", {"hash": out("rev-parse", "HEAD")}))
show("restore with unrelated wip", h.call("restore", {"id": p_before}))
print("top", out("rev-parse", "HEAD") == top, state())
show("undo 2", h.call("undoCommits", {"hash": out("rev-parse", "HEAD~1")}))
write("Docs/weather.md", "edited while undone\n")
pts = h.call("restorePoints")[1]
show("restore with conflicting wip", h.call("restore", {"id": pts[1]["id"]}))
print("top", out("rev-parse", "HEAD") == top, state(), open(ROOT / "Docs/weather.md", encoding="utf-8").read())

print("=== H9 drop one commit, then all")
git("stash", "clear"); git("reset", "-q", "--hard", top); git("clean", "-fdq")
dh = [l.split("\t")[0] for l in out("log", "--format=%H\t%s", "-5").splitlines() if "\tD:" in l][0]
show("drop D", h.call("dropCommits", {"hashes": [dh]}))
print(subjects(5), "UE59.cpp tweak gone", "// tweak" not in (ROOT / "Source/UE59/UE59.cpp").read_text(encoding="utf-8"))
own = h.call("history", {"limit": 20})[1]["own"]
show("drop all own", h.call("dropCommits", {"hashes": own}))
print("now at develop", out("rev-parse", "HEAD") == out("rev-parse", "develop"), state())
show("restore after drop all", h.call("restore", {"id": h.call("restorePoints")[1][0]["id"]}))
print(subjects(5))
h.close()
