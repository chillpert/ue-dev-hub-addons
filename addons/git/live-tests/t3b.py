import hubdrv as H
from hubdrv import *
TM = SCRATCH / "teammate"
h = Helper()
import time as _t
_w = write
def write(rel, text, cwd=None):
    if cwd == TM: text = text.rstrip(chr(10)) + " %s" % _t.time() + chr(10)
    return _w(rel, text, cwd=cwd)
_g = git
def git(*a, cwd=None, **k):
    r = _g(*a, cwd=cwd, **k)
    if cwd == TM and r.returncode != 0: print("TEAMMATE GIT FAILED:", a, r.stderr.strip()[:300])
    return r
reset_to("develop")
for b in ["push-test", "hotfix/x", "feat/Big-Thing", "feat/push-test", "fix/delete-me"]:
    git("branch", "-D", b); git("push", "-q", "origin", "--delete", b)
git("fetch", "-q", "--prune"); git("fetch", "-q", "--prune", cwd=TM)

def commit_file(text, msg, f="Docs/push-test.txt"):
    write(f, text); h.call("stage", {"paths": [f]})
    r = h.call("commit", {"summary": msg, "body": "", "paths": [f]}); assert r[0], r

git("switch", "-q", "--no-track", "-c", "feat/push-test", "develop")
commit_file("one\n", "Push test one")
show("B2 push publish", h.call("push"))
print("server==local", out("ls-remote", "origin", "refs/heads/feat/push-test")[:40] == out("rev-parse", "HEAD"), "upstream", out("rev-parse", "--abbrev-ref", "@{u}"))

print("=== B3 teammate pushes to my branch; I commit; push")
git("fetch", "-q", cwd=TM); git("switch", "-q", "-C", "feat/push-test", "origin/feat/push-test", cwd=TM)
write("Docs/teammate.txt", "from ben\n", cwd=TM); git("add", "-A", cwd=TM); git("commit", "-q", "-m", "Teammate adds a note", cwd=TM); git("push", "-q", "origin", "feat/push-test", cwd=TM)
commit_file("two\n", "Push test two")
show("push", h.call("push"))
ok, ov, _ = h.call("overview"); print({k: ov[k] for k in ["ahead", "onServer", "incoming", "replacesOnServer", "landed"]})
git("fetch", "-q"); print("feat/push-test here", out("rev-parse", "--short", "feat/push-test"), "server", out("rev-parse", "--short", "origin/feat/push-test"), "ahead/behind", out("rev-list", "--left-right", "--count", "feat/push-test...origin/feat/push-test"))
print("=== B3b pull: does it bring the teammate's server commit?")
show("pull", h.call("pull", {"push": False}))
print("has teammate commit:", "Teammate adds a note" in out("log", "--format=%s", "-10"))
show("push after pull", h.call("push"))
print("server log:", out("log", "--oneline", "-4", "origin/feat/push-test"))

show("getServerCommits", h.call("getServerCommits")); show("push after get", h.call("push"))
print("=== B4 develop moves; pull with dirty tree; push=true (force with lease)")
git("switch", "-q", "develop", cwd=TM); git("reset", "-q", "--hard", "origin/develop", cwd=TM)
write("Docs/develop-news.txt", "develop moved\n", cwd=TM); git("add", "-A", cwd=TM); git("commit", "-q", "-m", "Develop moves on", cwd=TM); git("push", "-q", "origin", "develop", cwd=TM)
write("Docs/dirty.txt", "uncommitted\n"); asset("Content/Characters/Hero/M_Hero.uasset", 20)
show("pull push=true", h.call("pull", {"push": True}))
print(state()); print(out("log", "--oneline", "-5"))
print("server==local", out("ls-remote", "origin", "refs/heads/feat/push-test")[:40] == out("rev-parse", "HEAD"))
ok, ov, _ = h.call("overview"); print({k: ov[k] for k in ["ahead", "onServer", "incoming", "replacesOnServer", "landed"]})
git("reset", "-q", "--hard"); git("clean", "-fdq")

print("=== B5 pull with a rebase conflict (same text file on develop and on branch)")
write("Docs/Plan1.txt", "teammate version\n", cwd=TM); git("add", "-A", cwd=TM); git("commit", "-q", "-m", "Develop edits Plan1", cwd=TM); git("push", "-q", "origin", "develop", cwd=TM)
commit_file("my version\n", "Branch edits Plan1", "Docs/Plan1.txt")
before = out("rev-parse", "HEAD")
show("pull conflict", h.call("pull", {"push": False}))
print(state(), "head unchanged:", out("rev-parse", "HEAD") == before)

print("=== B6 pull with an LFS asset conflict")
git("reset", "-q", "--hard", "HEAD~1")  # drop B5's Plan1 commit, or its conflict comes first again
git("lfs", "pull", "-I", "Content/Blueprints/BP_Chest.uasset", cwd=TM)
asset("Content/Blueprints/BP_Chest.uasset", 30, cwd=TM); git("add", "-A", cwd=TM); git("commit", "-q", "-m", "Develop edits BP_Chest", cwd=TM); git("push", "-q", "origin", "develop", cwd=TM)
asset("Content/Blueprints/BP_Chest.uasset", 30); h.call("stage", {"paths": ["Content/Blueprints/BP_Chest.uasset"]})
h.call("commit", {"summary": "Branch edits BP_Chest", "body": "", "paths": ["Content/Blueprints/BP_Chest.uasset"]})
before = out("rev-parse", "HEAD")
show("pull lfs conflict", h.call("pull", {"push": False}))
print(state(), "head unchanged:", out("rev-parse", "HEAD") == before)

print("=== B7 pull on develop (behind)")
git("switch", "-q", "develop"); git("reset", "-q", "--hard", "HEAD~1")
show("pull develop", h.call("pull", {"push": False}))
print(state(), "== origin", out("rev-parse", "HEAD") == out("rev-parse", "origin/develop"))
show("push on develop", h.call("push"))
h.close()
