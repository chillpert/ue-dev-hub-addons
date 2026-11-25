import hashlib
import hubdrv as H
from hubdrv import *

h = Helper()
# continue on feat/changes-test from t1 (dirty: SM_Crate deleted, Test Level 01 deleted, Neue Datei untracked)
print(state())

def sha(rel):
    p = ROOT / rel
    return hashlib.sha256(p.read_bytes()).hexdigest()[:12] if p.exists() else None

print("=== D1 discard a deleted LFS asset brings back real content, not pointer")
show("discard", h.call("discard", {"path": "Content/Environment/Props/SM_Crate.uasset"}))
p = ROOT / "Content/Environment/Props/SM_Crate.uasset"
print("exists", p.exists(), "size", p.stat().st_size if p.exists() else None, "starts", p.read_bytes()[:20] if p.exists() else None)

print("=== D2 discard deleted old name of split rename")
show("discard", h.call("discard", {"path": "Content/Maps/Test Level 01.umap"}))
print(git("status", "--porcelain").stdout)

print("=== D3 discard untracked unicode file")
show("discard", h.call("discard", {"path": "Docs/Neue Datei mit Ümlaut.txt"}))
print("exists", (ROOT / "Docs/Neue Datei mit Ümlaut.txt").exists())

print("=== D4 discard modified LFS asset -> HEAD content")
head_oid = git("cat-file", "-p", "HEAD:Content/Characters/Hero/SK_Hero.uasset").stdout.split("sha256:")[1][:12]
asset("Content/Characters/Hero/SK_Hero.uasset", 20)
show("discard", h.call("discard", {"path": "Content/Characters/Hero/SK_Hero.uasset"}))
print("restored sha", sha("Content/Characters/Hero/SK_Hero.uasset"), "expected", head_oid)

print("=== D5 discard staged new file + rename (git mv + edit)")
write("Docs/staged-new.txt", "new and staged\n")
git("add", "Docs/staged-new.txt")
(ROOT / "Source/UE59/Health").mkdir(exist_ok=True)
git("mv", "Source/UE59/HealthComponent.h", "Source/UE59/Health/HealthComponent.h")
write("Source/UE59/Health/HealthComponent.h", (ROOT / "Source/UE59/Health/HealthComponent.h").read_text(encoding="utf-8") + "// edited after move\n")
ok, ov, _ = h.call("overview")
for f in ov["files"]:
    print("  ", f)
show("discard staged new", h.call("discard", {"path": "Docs/staged-new.txt"}))
show("discard rename", h.call("discard", {"path": "Source/UE59/Health/HealthComponent.h"}))
print(git("status", "--porcelain").stdout, "old exists", (ROOT / "Source/UE59/HealthComponent.h").exists())

print("=== D6 discard of Plan[1].txt does not touch Plan1.txt")
write("Docs/Plan[1].txt", "a\n"); write("Docs/Plan1.txt", "b\n")
show("discard", h.call("discard", {"path": "Docs/Plan[1].txt"}))
print(git("status", "--porcelain").stdout)
git("checkout", "--", "Docs/Plan1.txt")

print("=== D7 discard asset while editor runs is refused, text allowed")
H.EDITOR_RUNNING = True
asset("Content/Props_tmp/T_Tmp.uasset", 8)
write("Docs/Plan1.txt", "c\n")
show("discard asset w/ editor", h.call("discard", {"path": "Content/Props_tmp/T_Tmp.uasset"}))
show("discard text w/ editor", h.call("discard", {"path": "Docs/Plan1.txt"}))
show("switch w/ editor", h.call("switchBranch", {"name": "develop"}))
show("stashPush w/ editor", h.call("stashPush", {"name": "editor", "paths": None}))
H.EDITOR_RUNNING = False
show("discard asset", h.call("discard", {"path": "Content/Props_tmp/T_Tmp.uasset"}))
print(state())

print("=== D8 index.lock blocks mutations; removeIndexLock clears it")
(git_dir() / "index.lock").write_text("")
write("Docs/Plan1.txt", "d\n")
show("stage w/ lock", h.call("stage", {"paths": ["Docs/Plan1.txt"]}))
show("overview w/ lock", (lambda r: (r[0], {k: r[1].get(k) for k in ["repoBusy", "files"]} if r[0] else r[1], r[2]))(h.call("overview")))
show("removeIndexLock", h.call("removeIndexLock"))
print("lock exists", (git_dir() / "index.lock").exists())
(git_dir() / "index.lock").unlink(missing_ok=True)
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
