import hubdrv as H
from hubdrv import *

h = Helper()
git("reset", "-q", "--hard"); git("clean", "-fdq"); git("stash", "clear")
reset_to("develop")
git("branch", "-D", "feat/rewrite-test"); git("push", "-q", "origin", "--delete", "feat/rewrite-test")

def c(msg, files):
    for f, v in files.items():
        if v is None:
            asset(f, 24)
        else:
            write(f, v)
    git("add", "-A"); git("commit", "-q", "-m", msg)
    return out("rev-parse", "HEAD")

def subjects(n=10):
    return out("log", "--format=%s", f"-{n}").splitlines()

def tree():
    return out("rev-parse", "HEAD^{tree}")

ok, hist, _ = h.call("history", {"limit": 100})
print("=== H1 history paging on feat/long-branch")
git("switch", "-q", "feat/long-branch")
ok, p1, _ = h.call("history", {"limit": 100})
ok, p2, _ = h.call("history", {"skip": 100, "limit": 100})
print("page1", len(p1["commits"]), p1["more"], "own", len(p1["own"]), "page2", len(p2["commits"]), p2["more"], "own2", len(p2["own"]))
print("p1 last", p1["commits"][-1]["subject"], "| p2 first", p2["commits"][0]["subject"], "| overlap", set(x["full"] for x in p1["commits"]) & set(x["full"] for x in p2["commits"]))
ok, q, _ = h.call("history", {"query": "Balance pass 7", "limit": 100}); print("query hits", [x["subject"] for x in q["commits"]][:5], len(q["commits"]))
ok, fh, _ = h.call("fileHistory", {"path": "Content/Data/DT_Balance.uasset"}); print("fileHistory", len(fh) if ok else fh)
ok, ph, _ = h.call("history", {"path": "Content/Maps/Test Level 01.umap", "limit": 100}); print("path history (renamed file)", ok, [x["subject"] for x in ph["commits"]] if ok else ph)

git("switch", "-q", "develop")
git("switch", "-q", "-c", "feat/rewrite-test")
A = c("A: add weather doc", {"Docs/weather.md": "line1\nline2\nline3\n"})
B = c("B: rain asset", {"Content/Environment/Weather/NS_Storm.uasset": None})
C = c("C: edit weather doc line1", {"Docs/weather.md": "LINE1\nline2\nline3\n"})
D = c("D: code tweak", {"Source/UE59/UE59.cpp": (ROOT / "Source/UE59/UE59.cpp").read_text(encoding="utf-8") + "// tweak\n"})
git("push", "-q", "-u", "origin", "feat/rewrite-test")
E = c("E: edit weather doc line1 again", {"Docs/weather.md": "LINE1 again\nline2\nline3\n"})
F = c("F: storm asset v2", {"Content/Environment/Weather/NS_Storm.uasset": None})
print(subjects(7))
ok, hh, _ = h.call("history", {"limit": 20}); print("own", len(hh["own"]), "unpushed", len(hh["unpushed"]))

print("=== H2 reword an unpushed commit")
t0 = tree()
show("reword E", h.call("reword", {"hash": E, "summary": "E: second edit of the weather doc", "body": "With a body."}))
print(subjects(3), "tree same", tree() == t0)
show("reword multi-line summary", h.call("reword", {"hash": out("rev-parse", "HEAD"), "summary": "a\nb"}))
show("reword empty", h.call("reword", {"hash": out("rev-parse", "HEAD"), "summary": "  "}))
show("reword develop commit", h.call("reword", {"hash": out("rev-parse", "develop"), "summary": "nope"}))

print("=== H3 reword a pushed commit, then push")
B2 = out("rev-parse", "HEAD~4")
show("reword B (pushed)", h.call("reword", {"hash": B2, "summary": "B: storm particle asset"}))
print(subjects(6), "tree same", tree() == t0)
ok, ov, _ = h.call("overview"); print({k: ov[k] for k in ["ahead", "onServer", "replacesOnServer"]})
show("pushPlan", h.call("pushPlan", {"hash": out("rev-parse", "HEAD")}))
show("push", h.call("push"))
print("server == local", out("ls-remote", "origin", "refs/heads/feat/rewrite-test")[:40] == out("rev-parse", "HEAD"))

print("=== H4 squash non-adjacent commits (B and F, both touch NS_Storm, D between)")
heads = out("log", "--format=%H", "-6").splitlines()  # F E D C B A
Fh, Eh, Dh, Ch, Bh, Ah = heads
show("squash B+F", h.call("squash", {"hashes": [Bh, Fh], "summary": "Storm asset", "body": ""}))
print(subjects(6), "tree same", tree() == t0)

print("=== H5 squash that conflicts (A and E with C between, all edit line1 of weather.md)")
heads = out("log", "--format=%H%x09%s", "-5").splitlines(); print(heads)
hs = {l.split("\t")[1][:2]: l.split("\t")[0] for l in heads}
before = out("rev-parse", "HEAD")
show("squash A+E", h.call("squash", {"hashes": [hs["A:"], hs["E:"]], "summary": "Weather doc", "body": ""}))
print("head unchanged", out("rev-parse", "HEAD") == before, state())

print("=== H6 reorder: conflicting order, then a harmless one")
order = out("log", "--format=%H", "-5").splitlines()  # newest first
subj = dict(l.split("\t") for l in out("log", "--format=%H\t%s", "-5").splitlines())
# E and C both edit line 1 of weather.md, so putting E before C can't apply
iE = [i for i, x in enumerate(order) if subj[x].startswith("E:")][0]
iC = [i for i, x in enumerate(order) if subj[x].startswith("C:")][0]
before = out("rev-parse", "HEAD")
conflicting = list(order); conflicting[iE], conflicting[iC] = conflicting[iC], conflicting[iE]
show("reorder conflicting (E before C)", h.call("reorder", {"order": conflicting}))
print("head unchanged", out("rev-parse", "HEAD") == before)
show("reorder same", h.call("reorder", {"order": order}))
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
