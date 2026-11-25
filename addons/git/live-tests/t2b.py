import hashlib
import hubdrv as H
from hubdrv import *

h = Helper()
# continue on feat/changes-test from t1 (dirty: SM_Crate deleted, Test Level 01 deleted, Neue Datei untracked)
print(state())

def sha(rel):
    p = ROOT / rel
    return hashlib.sha256(p.read_bytes()).hexdigest()[:12] if p.exists() else None

git("reset", "-q", "--hard"); git("clean", "-fdq")
print("=== D8 index.lock blocks mutations; removeIndexLock clears it")
(git_dir() / "index.lock").write_text("")
import time; old = time.time() - 120; os.utime(git_dir() / "index.lock", (old, old))
write("Docs/Plan1.txt", "d\n")
show("stage w/ lock", h.call("stage", {"paths": ["Docs/Plan1.txt"]}))
show("overview w/ lock", (lambda r: (r[0], {k: r[1].get(k) for k in ["repoBusy", "files"]} if r[0] else r[1], r[2]))(h.call("overview")))
show("removeIndexLock", h.call("removeIndexLock"))
print("lock exists", (git_dir() / "index.lock").exists())
git("checkout", "--", "Docs/Plan1.txt")

print("=== S1 stash all incl. untracked, LFS, unicode")
asset("Content/Characters/Hero/M_Hero.uasset", 24)
write("Docs/Plan1.txt", "stash me\n")
write("Docs/Unicode Ä stash.txt", "untracked\n")
asset("Content/New Stuff/SM_Rock.uasset", 12)
git("add", "Docs/Plan1.txt")
before = {r: sha(r) for r in ["Content/Characters/Hero/M_Hero.uasset", "Docs/Plan1.txt", "Docs/Unicode Ä stash.txt", "Content/New Stuff/SM_Rock.uasset"]}
show("stashPush all", h.call("stashPush", {"name": "Hero material WIP", "paths": None}))
print(state())
ok, st, _ = show("stashes", h.call("stashes"))
sid = st["stashes"][0]["id"] if isinstance(st, dict) else st[0]["id"]
show("stashPush nothing", h.call("stashPush", {"name": "empty", "paths": None}))

print("=== S2 pop refused when the same file changed since")
asset("Content/Characters/Hero/M_Hero.uasset", 24)
show("stashPop conflict", h.call("stashPop", {"id": sid}))
print(state())
git("checkout", "--", "Content/Characters/Hero/M_Hero.uasset")
print("=== S3 pop works and restores every file byte-exact")
show("stashPop", h.call("stashPop", {"id": sid}))
after = {r: sha(r) for r in before}
print("same:", before == after, before, after)
print(state())

print("=== S4 stash only ticked paths, incl. untracked unicode")
show("stashPush paths", h.call("stashPush", {"name": "only two", "paths": ["Docs/Unicode Ä stash.txt", "Content/Characters/Hero/M_Hero.uasset"]}))
print(state())
ok, st, _ = h.call("stashes")
print(json.dumps(st, ensure_ascii=False)[:800])

print("=== S5 pop a stash on another branch")
git("stash", "push", "-u", "-m", "rest")  # move the rest out of the way with plain git
show("switch develop", h.call("switchBranch", {"name": "develop"}))
ok, st, _ = h.call("stashes")
ids = [s["id"] for s in (st["stashes"] if isinstance(st, dict) else st)]
print("ids", ids)
show("stashPop on develop", h.call("stashPop", {"id": ids[-1]}))
print(state())

print("=== S6 drop unknown / drop real")
show("stashDrop bogus", h.call("stashDrop", {"id": "stash@{99}"}))
show("stashDrop bogus2", h.call("stashDrop", {"id": "--all"}))
h.close()
