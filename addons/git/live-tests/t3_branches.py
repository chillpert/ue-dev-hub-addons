import hubdrv as H
from hubdrv import *

TM = SCRATCH / "teammate"
if not TM.exists():
    e = dict(os.environ, GIT_LFS_SKIP_SMUDGE="1")
    subprocess.run(["git", "clone", "-q", "https://github.com/chillpert/GitAddonTest.git", str(TM)], env=e, check=True)
    git("config", "user.name", "Ben Designer", cwd=TM)
    git("config", "user.email", "ben.designer@example.com", cwd=TM)
git("fetch", "-q", "origin", cwd=TM)

h = Helper()
import time as _t
_w = write
def write(rel, text, cwd=None):
    if cwd == TM: text = text.rstrip(chr(10)) + " %s" % _t.time() + chr(10)
    return _w(rel, text, cwd=cwd)
git("reset", "-q", "--hard"); git("clean", "-fdq"); git("stash", "clear")
reset_to("develop")
for b in ["feat/changes-test", "feat/push-test", "feat/renamed-push-test", "fix/delete-me"]:
    git("branch", "-D", b)
    git("push", "-q", "origin", "--delete", b)
git("fetch", "-q", "--prune")

print("=== B1 new branch feat/push-test (branch names and where new branches start are the hub's now)")
git("switch", "-q", "--no-track", "-c", "feat/push-test", "develop")

print("=== B2 push new branch, push again, push develop")
write("Docs/push-test.txt", "one\n")
h.call("stage", {"paths": ["Docs/push-test.txt"]})
show("commit", h.call("commit", {"summary": "Push test one", "body": "", "paths": ["Docs/push-test.txt"]}))
show("push (publish)", h.call("push"))
print("upstream:", out("rev-parse", "--abbrev-ref", "@{u}"), "server==local", out("rev-parse", "origin/feat/push-test") == out("rev-parse", "HEAD"))
show("push again", h.call("push"))
ok, ov, _ = h.call("overview")
print({k: ov[k] for k in ["ahead", "onServer", "incoming", "replacesOnServer"]})

print("=== B3 push refused when teammate pushed to the same branch")
git("fetch", "-q", "origin", cwd=TM)
git("switch", "-q", "-c", "feat/push-test", "origin/feat/push-test", cwd=TM)
write("Docs/teammate.txt", "from ben\n", cwd=TM)
git("add", "-A", cwd=TM); git("commit", "-q", "-m", "Teammate adds a note", cwd=TM); git("push", "-q", "origin", "feat/push-test", cwd=TM)
write("Docs/push-test.txt", "two\n")
h.call("stage", {"paths": ["Docs/push-test.txt"]})
h.call("commit", {"summary": "Push test two", "body": "", "paths": ["Docs/push-test.txt"]})
show("push with foreign server commit", h.call("push"))
print(state(), "server head:", out("ls-remote", "origin", "refs/heads/feat/push-test"))
ok, ov, _ = h.call("overview")
print({k: ov[k] for k in ["ahead", "onServer", "incoming", "replacesOnServer"]})

print("=== B4 pull (update) on the feature branch: brings teammate's commit? develop moved too")
git("switch", "-q", "develop", cwd=TM); git("pull", "-q", cwd=TM)
write("Docs/develop-news.txt", "develop moved\n", cwd=TM)
git("add", "-A", cwd=TM); git("commit", "-q", "-m", "Develop moves on", cwd=TM); git("push", "-q", "origin", "develop", cwd=TM)
show("pull push=false", h.call("pull", {"push": False}))
print(git("log", "--oneline", "-6", "--graph").stdout)
print("teammate commit kept locally?", "Teammate adds a note" in out("log", "--format=%s", "-20"))
show("push after update", h.call("push"))
print("server log:", git("log", "--oneline", "-5", "origin/feat/push-test").stdout)

print("=== B5 pushPlan / pushUpTo a middle commit")
for i in (3, 4, 5):
    write("Docs/push-test.txt", f"{i}\n")
    h.call("stage", {"paths": ["Docs/push-test.txt"]})
    h.call("commit", {"summary": f"Push test {i}", "body": "", "paths": ["Docs/push-test.txt"]})
mid = out("rev-parse", "--short", "HEAD~1")
show("pushPlan", h.call("pushPlan", {"hash": mid}))
show("pushUpTo", h.call("pushUpTo", {"hash": mid}))
print("server at", out("ls-remote", "origin", "refs/heads/feat/push-test")[:7], "mid", mid)
show("pushUpTo develop commit", h.call("pushUpTo", {"hash": out("rev-parse", "--short", "develop~3")}))
show("pushUpTo garbage", h.call("pushUpTo", {"hash": "--force"}))

print("=== B6-B8 rename, delete and restore of branches moved to the hub; clean up with git")
git("switch", "-q", "develop")
git("branch", "-D", "feat/push-test"); git("push", "-q", "origin", "--delete", "feat/push-test")
print("server branches:", out("ls-remote", "--heads", "origin"))
print(state())
h.close()
