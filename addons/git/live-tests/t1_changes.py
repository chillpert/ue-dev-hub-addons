import hubdrv as H
from hubdrv import *

h = Helper()
reset_to("develop")
git("branch", "-D", "feat/changes-test")
git("push", "origin", "--delete", "feat/changes-test")

print("=== C0 commit on develop is refused")
write("Docs/Plan1.txt", "edit on develop\n")
show("stage", h.call("stage", {"paths": ["Docs/Plan1.txt"]}))
show("commit on develop", h.call("commit", {"summary": "x", "body": "", "paths": ["Docs/Plan1.txt"]}))
print(state())

print("=== C1 createBranch carries the change along")
show("createBranch bad name", h.call("createBranch", {"name": "My Branch"}))
show("createBranch", h.call("createBranch", {"name": "feat/changes-test"}))
print(state())

print("=== C2 overview with unicode, spaces, renames, deletes, untracked")
git("mv", "Content/Maps/Test Level 01.umap", "Content/Maps/Test Level 02.umap")
asset("Content/Characters/Größe/SK_Ünïcödé.uasset", 40)
os.chmod(ROOT / "Content/Environment/Props/SM_Crate.uasset", 0o666); (ROOT / "Content/Environment/Props/SM_Crate.uasset").unlink()
write("Docs/Neue Datei mit Ümlaut.txt", "neu\n")
asset("Content/Neu Ordner/BP_Neu [v2].uasset", 16)
write("Docs/Plan[1].txt", "plan one edited\n")
ok, ov, _ = show("overview", h.call("overview"))
for f in ov["files"]:
    print("  ", f)

print("=== C3 diff variants")
for p in ["Docs/Plan[1].txt", "Docs/Neue Datei mit Ümlaut.txt", "Content/Characters/Größe/SK_Ünïcödé.uasset", "Content/Maps/Test Level 02.umap", "Content/Environment/Props/SM_Crate.uasset"]:
    show(f"diff {p}", h.call("diff", {"path": p}))

print("=== C4 bad paths refused")
show("stage ../", h.call("stage", {"paths": ["../outside.txt"]}))
show("stage abs", h.call("stage", {"paths": [r"C:\Windows\win.ini"]}))
show("stage empty", h.call("stage", {"paths": []}))
show("stage missing", h.call("stage", {"paths": ["Docs/does-not-exist.txt"]}))

print("=== C5 unstage half a rename, then commit mismatch")
show("unstage new name", h.call("unstage", {"paths": ["Content/Maps/Test Level 02.umap"]}))
print(git("status", "--porcelain", "--", "Content/Maps").stdout)
show("stage new name", h.call("stage", {"paths": ["Content/Maps/Test Level 02.umap"]}))
print(git("status", "--porcelain", "--", "Content/Maps").stdout)
show("commit mismatch", h.call("commit", {"summary": "mismatch", "body": "", "paths": ["Docs/Plan1.txt"]}))
show("commit empty summary", h.call("commit", {"summary": "   ", "body": "", "paths": ["Docs/Plan1.txt", "Content/Maps/Test Level 01.umap", "Content/Maps/Test Level 02.umap"]}))

print("=== C6 commit unicode asset + rename + glob-named file")
show("stage", h.call("stage", {"paths": ["Content/Characters/Größe/SK_Ünïcödé.uasset", "Docs/Plan[1].txt", "Content/Neu Ordner/BP_Neu [v2].uasset"]}))
print(git("status", "--porcelain").stdout)
staged = [l for l in out("-c", "core.quotePath=false", "diff", "--cached", "--name-only", "--no-renames").splitlines()]
print("staged:", staged)
show("commit", h.call("commit", {"summary": "Mixed commit: unicode, rename, glob", "body": "Body line one.\n\nBody line two.", "paths": staged}))
print(git("log", "-1", "--stat", "--format=%s%n%b").stdout)
print("pointer:", git("cat-file", "-p", "HEAD:Content/Neu Ordner/BP_Neu [v2].uasset").stdout[:120])
print("Plan1 still modified?", git("status", "--porcelain", "--", "Docs/Plan1.txt").stdout)
print(state())
h.close()
