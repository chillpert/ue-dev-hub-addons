import time, msvcrt
import hubdrv as H
from hubdrv import *

h = Helper()
def c(msg, files):
    for f, v in files.items():
        if v is None: asset(f, 16)
        else: write(f, v)
    git("add", "-A"); git("commit", "-q", "-m", msg)
    return out("rev-parse", "HEAD")
def subjects(n=10): return out("log", "--format=%s", f"-{n}").splitlines()
def fresh(name):
    git("reset", "-q", "--hard"); git("clean", "-fdq")
    git("switch", "-q", "develop")
    git("branch", "-D", name)
    git("switch", "-q", "-c", name)

print("=== E1 squash/reorder across a merge commit is refused")
fresh("feat/merge-test")
c("M1", {"Docs/m1.txt": "1\n"})
git("switch", "-q", "-c", "junk/side"); c("side", {"Docs/side.txt": "s\n"}); git("switch", "-q", "feat/merge-test")
c("M2", {"Docs/m2.txt": "2\n"})
git("merge", "-q", "--no-ff", "junk/side", "-m", "Merge side")
c("M3", {"Docs/m3.txt": "3\n"})
hs = out("log", "--format=%H", "-2").splitlines()
ok, hist, _ = h.call("history", {"limit": 10}); print("own", len(hist["own"]), [x["subject"] for x in hist["commits"][:5]], [x["merge"] for x in hist["commits"][:5]])
show("squash across merge", h.call("squash", {"hashes": hs, "summary": "x"}))
show("reword under merge", h.call("reword", {"hash": out("rev-parse", "HEAD~2"), "summary": "x"}))
show("undo top (above merge)", h.call("undoCommits", {"hash": hs[0]}))
print(state())

print("=== E2 drop a commit that added a file which has uncommitted edits (B17)")
fresh("feat/drop-test")
c("adds new file", {"Docs/new-in-drop.txt": "v1\n"})
c("other", {"Docs/other.txt": "o\n"})
write("Docs/new-in-drop.txt", "my uncommitted edit\n")
dropme = out("rev-parse", "HEAD~1")
r = show("drop with autostash conflict", h.call("dropCommits", {"hashes": [dropme]}))
print(state(), "file:", (ROOT / "Docs/new-in-drop.txt").read_text(encoding="utf-8") if (ROOT / "Docs/new-in-drop.txt").exists() else "<missing>")
print(git("status").stdout[:600])

print("=== E3 rename feat/x -> feat-x deletes restore points? (B2)")
fresh("feat/pts")
c("p1", {"Docs/p1.txt": "1\n"}); c("p2", {"Docs/p2.txt": "2\n"})
h.call("reword", {"hash": out("rev-parse", "HEAD"), "summary": "p2 reworded"})
n0 = len(h.call("restorePoints")[1]); refs0 = out("for-each-ref", "refs/ue-dev-hub/backups/feat-pts/")
git("branch", "-D", "feat-pts")
show("rename feat/pts -> feat-pts", h.call("renameBranch", {"name": "feat-pts"}))
ok, pts, _ = h.call("restorePoints"); print("points before", n0, "after", len(pts) if ok else pts, "refs after:", out("for-each-ref", "refs/ue-dev-hub/backups/feat-pts/"))

print("=== E4 feat/a and feat-a share restore points (B8)")
fresh("feat/shared")
c("shared-a", {"Docs/sa.txt": "a\n"}); h.call("reword", {"hash": out("rev-parse", "HEAD"), "summary": "shared-a reworded"})
a_head = out("rev-parse", "HEAD")
fresh("feat-shared")
c("other branch", {"Docs/sb.txt": "b\n"})
ok, pts, _ = show("restorePoints on feat-shared", h.call("restorePoints"))
if ok and pts:
    show("restore other branch's point", h.call("restore", {"id": pts[-1]["id"]}))
    print("feat-shared now has feat/shared's commit:", "shared-a" in " ".join(subjects(3)), subjects(3))

print("=== E5 restore on a clean tree where reset --keep fails pops an unrelated stash (B5)")
fresh("feat/b5")
c("b5 one", {"Docs/b5.txt": "one\n"}); c("b5 two", {"Docs/b5.txt": "two\n"})
h.call("reword", {"hash": out("rev-parse", "HEAD"), "summary": "b5 two reworded"})
# a real stash of the user, unrelated
write("Docs/user-stash.txt", "precious stash\n"); git("stash", "push", "-u", "-m", "user's own stash")
target = h.call("restorePoints")[1][-1]["id"]  # oldest point: before rewording, HEAD = b5 two
h.call("undoCommits", {"hash": out("rev-parse", "HEAD")})  # b5.txt now uncommitted 'two'
git("checkout", "--", "Docs/b5.txt")  # tree clean, HEAD = b5 one
print("stashes before:", out("stash", "list"))
fd = os.open(str(ROOT / "Docs/b5.txt"), os.O_RDONLY)  # hold the file open: Git on Windows can't replace it
try:
    r = show("restore while file held", h.call("restore", {"id": target}))
finally:
    os.close(fd)
print(state(), "user-stash.txt in tree:", (ROOT / "Docs/user-stash.txt").exists())
print("stashes after:", out("stash", "list"))

print("=== E6 editor running: rewrites refused, undo allowed")
fresh("feat/editor")
c("e1", {"Content/Maps/E.umap": None}); c("e2", {"Docs/e2.txt": "e\n"})
H.EDITOR_RUNNING = True
show("reword", h.call("reword", {"hash": out("rev-parse", "HEAD"), "summary": "x"}))
show("squash", h.call("squash", {"hashes": out("log", "--format=%H", "-2").splitlines(), "summary": "x"}))
show("undo", h.call("undoCommits", {"hash": out("rev-parse", "HEAD")}))
show("restore", h.call("restore", {"id": h.call("restorePoints")[1][0]["id"]}))
H.EDITOR_RUNNING = False

print("=== E7 stale state: outside commit, then reorder/squash with the old list")
fresh("feat/stale")
c("s1", {"Docs/s1.txt": "1\n"}); c("s2", {"Docs/s2.txt": "2\n"})
old = out("log", "--format=%H", "-2").splitlines()
c("outside commit", {"Docs/s3.txt": "3\n"})
show("reorder old list", h.call("reorder", {"order": [old[1], old[0]]}))
show("squash old pair", h.call("squash", {"hashes": old, "summary": "s"}))
print(subjects(4))
git("commit", "--amend", "-q", "-m", "outside amend")
show("reword amended-away hash", h.call("reword", {"hash": out("rev-parse", "HEAD@{1}"), "summary": "x"}))

print("=== E8 rebase left unfinished by another program (busy), and overview")
git("switch", "-q", "feat/stale")
seq = "sed -i -e 's/^pick \\(.*\\) s2$/edit \\1 s2/'"
r = git("-c", f"sequence.editor={seq}", "rebase", "-i", "HEAD~3")
print("rebase stopped:", repo_busy())
show("overview mid-rebase", h.call("overview"))
show("commit mid-rebase", h.call("commit", {"summary": "x", "body": "", "paths": []}))
show("reword mid-rebase", h.call("reword", {"hash": old[0], "summary": "x"}))
show("resolveInterrupted (no note)", h.call("resolveInterrupted", {"goBack": True}))
print(state())
git("rebase", "--abort")

print("=== E9 helper killed mid-rewrite (long branch reword of the oldest of 130)")
git("switch", "-q", "feat/long-branch"); git("reset", "-q", "--hard", "origin/feat/long-branch")
own = h.call("history", {"limit": 200})[1]["own"]
oldest = own[-1]
h2 = Helper()
h2.send({"type": "call", "id": 1, "method": "reword", "params": {"hash": oldest, "summary": "Balance pass 1 (reworded)"}, "project": h2.project(), "step": True})
time.sleep(2.5)
subprocess.run(["taskkill", "/F", "/T", "/PID", str(h2.p.pid)], capture_output=True)
time.sleep(1)
print("after kill: busy:", repo_busy(), "note:", (git_dir() / "ue-dev-hub/step-running.json").exists())
print(git("status").stdout[:300])
ok, ov, _ = show("overview after kill", h.call("overview"))
show("resolveInterrupted goBack", h.call("resolveInterrupted", {"goBack": True}))
print(state(), "head==server", out("rev-parse", "HEAD") == out("rev-parse", "origin/feat/long-branch"))
h.close()
