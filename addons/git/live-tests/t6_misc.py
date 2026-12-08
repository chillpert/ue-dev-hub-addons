import time
import hubdrv as H
from hubdrv import *
h = Helper()
d = git_dir()
git("reset", "-q", "--hard"); git("clean", "-fdq")
def c(msg, files):
    for f, v in files.items():
        if v is None: asset(f, 16)
        else: write(f, v)
    git("add", "-A"); git("commit", "-q", "-m", msg)
    return out("rev-parse", "HEAD")
def fresh(name):
    git("reset", "-q", "--hard"); git("clean", "-fdq"); git("switch", "-q", "develop"); git("branch", "-D", name); git("switch", "-q", "-c", name)

print("=== X1 detached HEAD: checkoutCommit, guards, leaveDetached")
git("switch", "-q", "feat/weather-system")
old = out("rev-parse", "HEAD~2")
write("Docs/dirty-detach.txt", "x\n")
show("checkoutCommit dirty", h.call("checkoutCommit", {"hash": old}))
git("clean", "-fdq")
show("checkoutCommit", h.call("checkoutCommit", {"hash": old}))
ok, ov, _ = h.call("overview"); print("detached:", ov.get("detached"), "branch:", ov.get("branch"))
print("LFS content smudged at old commit:", (ROOT / "Content/Environment/Weather/NS_Rain.uasset").read_bytes()[:4].hex())
write("Docs/detached.txt", "d\n"); h.call("stage", {"paths": ["Docs/detached.txt"]})
show("commit detached", h.call("commit", {"summary": "x", "body": "", "paths": ["Docs/detached.txt"]}))
show("push detached", h.call("push"))
show("reword detached", h.call("reword", {"hash": old, "summary": "x"}))
print(state())
git("switch", "-q", "--detach", old); git("reset", "-q", "--hard"); git("clean", "-fdq")
(d / "ue-dev-hub").mkdir(exist_ok=True)
show("checkoutCommit again (from detached)", h.call("checkoutCommit", {"hash": old}))
show("leaveDetached", h.call("leaveDetached"))
print(state())
show("checkoutCommit branch name", h.call("checkoutCommit", {"hash": "develop"}))
show("checkoutCommit short 4", h.call("checkoutCommit", {"hash": old[:4]}))
show("leaveDetached", h.call("leaveDetached"))

print("=== X2 commitDetails / commitDiff; file named like the hash (B13)")
fresh("feat/details")
hsh = c("details commit", {"Docs/details.txt": "a\n", "Content/Maps/Details.umap": None})
short = hsh[:7]
show("commitDetails", h.call("commitDetails", {"hash": short}))
show("commitDiff text", h.call("commitDiff", {"hash": short, "path": "Docs/details.txt"}))
show("commitDiff asset", h.call("commitDiff", {"hash": short, "path": "Content/Maps/Details.umap"}))
c("add file named like the hash", {short: "trap\n"})
show("commitDetails with same-named file", h.call("commitDetails", {"hash": short}))
show("commitDetails merge commit", h.call("commitDetails", {"hash": out("rev-parse", "develop~9")}))

print("=== X3 leading-space file name (B1) and trailing-space folder")
fresh("feat/spaces")
write(" Readme leading.txt", "lead\n")
ok, ov, _ = h.call("overview"); print([f["path"] for f in ov["files"]])
show("stage", h.call("stage", {"paths": [" Readme leading.txt"]}))
show("commit", h.call("commit", {"summary": "leading space", "body": "", "paths": [" Readme leading.txt"]}))
print(state())
git("reset", "-q", "--hard"); git("clean", "-fdq")

print("=== X4 branch 'Develop' vs base 'develop' (B11)")
if out("config", "--bool", "core.ignorecase") == "true":
    # Develop and develop share one ref file here, so deleting Develop deletes develop
    print("skipped: this file system ignores case, so Develop can't exist next to develop")
else:
    git("switch", "-q", "develop"); git("branch", "-D", "Develop")
    r = git("branch", "Develop"); print("create Develop:", r.returncode, r.stderr.strip())

print("=== X5 rename onto a teammate's existing server branch (B9) moved to the hub")

print("=== X6 unborn repo / empty branch")
E = SCRATCH / "emptyrepo"
if E.exists():
    subprocess.run(["cmd", "/c", "rmdir", "/s", "/q", str(E)])
E.mkdir()
git("init", "-q", "-b", "develop", cwd=E)
(E / "Empty.uproject").write_text("{}")
he = Helper(E)
show("overview empty", he.call("overview"))
show("history empty", he.call("history", {}))
show("stage in empty", he.call("stage", {"paths": ["Empty.uproject"]}))
show("unstage in empty", he.call("unstage", {"paths": ["Empty.uproject"]}))
show("pull with no commits", he.call("pull", {"push": False}))
git("symbolic-ref", "HEAD", "refs/heads/feat/first", cwd=E)  # commits on develop are refused; the hub makes branches now
show("stage again", he.call("stage", {"paths": ["Empty.uproject"]}))
show("commit first", he.call("commit", {"summary": "First", "body": "", "paths": ["Empty.uproject"]}))
show("stashPush on unborn", he.call("stashPush", {"name": "x", "paths": None}))
show("restorePoints", he.call("restorePoints"))
show("pull", he.call("pull", {"push": False}))
show("push (no origin)", he.call("push"))
he.close()

print("=== X7 orphan branch inside UE59")
git("switch", "-q", "--orphan", "junk/orphan"); git("rm", "-rq", "--cached", ".");
ok, ov, _ = h.call("overview"); print("overview orphan ok", ok, (ov if not ok else {k: ov[k] for k in ["branch", "ahead"]}), "files:", len(ov["files"]) if ok else "-")
show("history orphan", h.call("history", {}))
git("checkout", "-q", "-f", "develop"); git("branch", "-D", "junk/orphan")
h.close()
