import time
from hubdrv import *
TM = SCRATCH / "teammate"
def tm(*a): return git(*a, cwd=TM, check=True)
h = Helper()
git("reset", "-q", "--hard"); git("clean", "-fdq"); git("switch", "-q", "develop"); git("pull", "-q")
for b in ["feat/get-test", "feat/evict"]:
    git("branch", "-D", b); git("push", "-q", "origin", "--delete", b)
print("=== BUG-3")
git("switch", "-q", "--no-track", "-c", "feat/get-test", "develop")
def cm(f, msg):
    write(f, f"{msg} {time.time()}\n"); h.call("stage", {"paths": [f]}); assert h.call("commit", {"summary": msg, "body": "", "paths": [f]})[0]
cm("Docs/get1.txt", "get one"); h.call("push")
tm("fetch", "-q"); tm("switch", "-q", "-C", "feat/get-test", "origin/feat/get-test")
asset("Content/Maps/MainMenu.umap", 20, cwd=TM); tm("add", "-A"); tm("commit", "-qm", "Teammate edits MainMenu"); tm("push", "-q", "origin", "feat/get-test")
theirs = out("rev-parse", "HEAD", cwd=TM)
cm("Docs/get2.txt", "get two"); write("Docs/wip.txt", "uncommitted\n")
show("push", h.call("push"))
ok, ov, _ = h.call("overview"); print("serverOnly", ov["serverOnly"], "replaces", ov["replacesOnServer"])
show("getServerCommits", h.call("getServerCommits"))
print(out("log", "--oneline", "-4"), "| has theirs:", git("merge-base", "--is-ancestor", theirs, "HEAD").returncode == 0, state()["status"])
show("push", h.call("push")); print("server==local", out("ls-remote", "origin", "refs/heads/feat/get-test")[:40] == out("rev-parse", "HEAD"))
git("clean", "-fdq")
h.close()
