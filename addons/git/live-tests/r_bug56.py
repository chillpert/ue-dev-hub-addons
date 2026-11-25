from hubdrv import *
h = Helper()
def fresh(name):
    git("reset", "-q", "--hard"); git("clean", "-fdq"); git("switch", "-q", "develop"); git("branch", "-D", name); git("switch", "-q", "-c", name)
def c(msg, f):
    write(f, msg + "\n"); git("add", "-A"); git("commit", "-qm", msg)
for b in ["feat-pts", "feat/pts", "feat-shared", "feat/shared"]: git("branch", "-D", b)
fresh("feat/pts"); c("p1", "Docs/p1.txt"); c("p2", "Docs/p2.txt")
h.call("reword", {"hash": out("rev-parse", "HEAD"), "summary": "p2 reworded"})
n0 = len(h.call("restorePoints")[1])
git("branch", "-D", "feat/pts-renamed"); show("rename feat/pts -> feat/pts-renamed", h.call("renameBranch", {"name": "feat/pts-renamed"}))
print("points before", n0, "after", len(h.call("restorePoints")[1]))
fresh("feat/shared"); c("shared-a", "Docs/sa.txt"); h.call("reword", {"hash": out("rev-parse", "HEAD"), "summary": "shared-a reworded"})
fresh("feat-shared"); c("other branch", "Docs/sb.txt")
show("restorePoints on feat-shared", h.call("restorePoints"))
print("legacy branch feat/rewrite-test points:", (git("switch", "-q", "feat/rewrite-test"), len(h.call("restorePoints")[1]))[1])
h.close()
