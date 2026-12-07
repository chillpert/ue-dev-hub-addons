import time, threading
from hubdrv import *
h = Helper(); d = git_dir()
def c(msg, files):
    for f, v in files.items(): write(f, v)
    git("add", "-A"); git("commit", "-q", "-m", msg); return out("rev-parse", "HEAD")
def fresh(name):
    git("reset", "-q", "--hard"); git("clean", "-fdq"); git("switch", "-q", "develop"); git("branch", "-D", name); git("switch", "-q", "-c", name)
git("reset", "-q", "--hard"); git("clean", "-fdq")

print("=== D6b discard renamed+edited: both names back")
fresh("feat/discard-rm")
git("mv", "Source/UE59/HealthComponent.h", "Source/UE59/HealthComponent2.h"); write("Source/UE59/HealthComponent2.h", "edited\n")
print(out("status", "--porcelain"))
show("discard RM", h.call("discard", {"paths": ["Source/UE59/HealthComponent2.h"]}))
print("status after:", repr(out("status", "--porcelain")), "new exists:", (ROOT / "Source/UE59/HealthComponent2.h").exists())

print("=== B23 case-variant delete moved to the hub; feat/stale2 is still made for BUG-21")
fresh("feat/stale2"); c("s2", {"Docs/s2.txt": "s\n"})

print("=== BUG-19 old index.lock while git runs in ANOTHER repo")
other = subprocess.Popen(["git", "-C", str(HERE.parent), "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
time.sleep(1)
(d / "index.lock").write_text(""); old = time.time() - 120; os.utime(d / "index.lock", (old, old))
show("removeIndexLock (other repo busy)", h.call("removeIndexLock")); print("lock exists", (d / "index.lock").exists())
other.kill()
print("=== BUG-19 old index.lock held open here")
(d / "index.lock").write_text(""); os.utime(d / "index.lock", (old, old)); fh = open(d / "index.lock", "rb")
show("removeIndexLock (held open)", h.call("removeIndexLock")); print("lock exists", (d / "index.lock").exists())
fh.close(); (d / "index.lock").unlink(missing_ok=True)

print("=== BUG-5/6 with no branch_prefixes moved to the hub: it owns branch_prefixes, renames and new branches now")

print("=== BUG-21? kept note on branch A + another program's rebase on branch B")
git("switch", "-q", "feat/long-branch"); git("reset", "-q", "--hard", "origin/feat/long-branch")
own = h.call("history", {"limit": 200})[1]["own"]
h2 = Helper()
threading.Thread(target=lambda: h2.call("reword", {"hash": own[-1], "summary": "cut"}), daemon=True).start()
t = time.time()
while not (d / "rebase-merge").exists() and time.time() - t < 120: time.sleep(0.02)
time.sleep(0.3); subprocess.run(["taskkill", "/F", "/T", "/PID", str(h2.p.pid)], capture_output=True); time.sleep(2)
git("rebase", "--abort"); git("switch", "-q", "feat/stale2")
print("note kept:", (d / "ue-dev-hub/step-running.json").exists())
c("x1", {"Docs/x1.txt": "1\n"}); c("x2", {"Docs/x2.txt": "2\n"})
git("-c", "sequence.editor=sed -i -e '1a break'", "rebase", "-i", "HEAD~2")
ok, ov, _ = h.call("overview"); print("overview:", ok, ov.get("interrupted") if ok else ov)
show("keep", h.call("resolveInterrupted", {"goBack": False}))
show("go back", h.call("resolveInterrupted", {"goBack": True}))
print(state())
git("rebase", "--abort"); git("switch", "-q", "feat/long-branch"); show("cleanup goBack", h.call("resolveInterrupted", {"goBack": True}))
git("switch", "-q", "develop"); git("branch", "-D", "feat/stale2"); git("branch", "-D", "feat/discard-rm")
print(state())
h.close()
