import time
import hubdrv as H
from hubdrv import *
TM = SCRATCH / "teammate"
h = Helper()
import time as _t
_w = write
def write(rel, text, cwd=None):
    if cwd == TM: text = text.rstrip(chr(10)) + " %s" % _t.time() + chr(10)
    return _w(rel, text, cwd=cwd)
def tm(*a): return git(*a, cwd=TM, check=True)
def tm_commit(f, msg, branch):
    tm("fetch", "-q"); tm("switch", "-q", "-C", branch, f"origin/{branch}")
    write(f, f"{msg} {time.time()}\n", cwd=TM); tm("add", "-A"); tm("commit", "-q", "-m", msg); tm("push", "-q", "origin", branch)
def commit_file(text, msg, f="Docs/push-test.txt"):
    write(f, text); h.call("stage", {"paths": [f]})
    r = h.call("commit", {"summary": msg, "body": "", "paths": [f]}); assert r[0], r
reset_to("feat/push-test")
print("=== B3 teammate pushes to my branch; I commit; push")
tm_commit("Docs/teammate2.txt", "Teammate pushes to feat/push-test", "feat/push-test")
srv = out("ls-remote", "origin", "refs/heads/feat/push-test")[:40]
commit_file("three\n", "Push test three")
ok, ov, _ = h.call("overview"); print("overview before fetch", {k: ov[k] for k in ["ahead", "onServer", "incoming", "replacesOnServer"]})
git("fetch", "-q"); print("feat/push-test here", out("rev-parse", "--short", "feat/push-test"), "server", out("rev-parse", "--short", "origin/feat/push-test"), "ahead/behind", out("rev-list", "--left-right", "--count", "feat/push-test...origin/feat/push-test"))
ok, ov, _ = h.call("overview"); print("overview after fetch", {k: ov[k] for k in ["ahead", "onServer", "incoming", "replacesOnServer"]})
show("push", h.call("push"))
print("server unchanged:", out("ls-remote", "origin", "refs/heads/feat/push-test")[:40] == srv)
show("pushPlan HEAD", h.call("pushPlan", {"hash": out("rev-parse", "--short", "HEAD")}))
show("pull", h.call("pull", {"push": False}))
print("teammate commit now local:", "Teammate pushes to feat/push-test" in out("log", "--format=%s", "-10"))
show("push after pull", h.call("push"))
print("=== B4 develop moves; pull with dirty tree; push=true")
tm_commit("Docs/develop-news.txt", "Develop moves on again", "develop")
write("Docs/dirty.txt", "uncommitted\n"); asset("Content/Characters/Hero/M_Hero.uasset", 20)
git("add", "Docs/dirty.txt")
show("pull push=true", h.call("pull", {"push": True}))
print(state()); print(out("log", "--oneline", "-5"))
print("server==local", out("ls-remote", "origin", "refs/heads/feat/push-test")[:40] == out("rev-parse", "HEAD"))
ok, ov, _ = h.call("overview"); print({k: ov[k] for k in ["ahead", "onServer", "incoming", "replacesOnServer", "landed"]})
git("reset", "-q", "--hard"); git("clean", "-fdq")
h.close()
