import time, threading
import hubdrv as H
from hubdrv import *
h = Helper()
d = git_dir()
git("reset", "-q", "--hard"); git("clean", "-fdq")
def killed_reword(hash_, summary):
    h2 = Helper()
    th = threading.Thread(target=lambda: h2.call("reword", {"hash": hash_, "summary": summary}), daemon=True); th.start()
    t = time.time()
    while not (d / "rebase-merge").exists() and time.time() - t < 120:
        time.sleep(0.02)
    time.sleep(0.3)
    subprocess.run(["taskkill", "/F", "/T", "/PID", str(h2.p.pid)], capture_output=True); time.sleep(2)
    print("killed after", round(time.time() - t, 1), "s; rebase-merge:", (d / "rebase-merge").exists(), "| busy:", repo_busy(), "| note:", (d / "ue-dev-hub/step-running.json").read_text() if (d / "ue-dev-hub/step-running.json").exists() else None)

print("=== E9 helper killed mid-rewrite")
git("switch", "-q", "feat/long-branch"); git("reset", "-q", "--hard", "origin/feat/long-branch")
own = h.call("history", {"limit": 200})[1]["own"]
killed_reword(own[-1], "Balance pass 1 (reworded)")
print(out("status")[:150])
show("overview after kill", h.call("overview"))
show("reword while interrupted", h.call("reword", {"hash": own[0], "summary": "x"}))
show("resolveInterrupted goBack=false", h.call("resolveInterrupted", {"goBack": False}))
show("resolveInterrupted goBack", h.call("resolveInterrupted", {"goBack": True}))
print(state(), "head==server", out("rev-parse", "HEAD") == out("rev-parse", "origin/feat/long-branch"))

print("=== E10 killed, user aborts and switches outside, then goBack on another branch (B15)")
git("reset", "-q", "--hard", "origin/feat/long-branch")
killed_reword(own[-1], "again")
git("rebase", "--abort"); git("switch", "-q", "feat/stale")
ok, ov, _ = h.call("overview"); print("overview ok:", ok, "interrupted:", ov.get("interrupted") if ok else ov)
show("resolveInterrupted goBack on other branch", h.call("resolveInterrupted", {"goBack": True}))
print("note exists:", (d / "ue-dev-hub/step-running.json").exists(), state())
git("switch", "-q", "feat/long-branch"); ok, ov, _ = h.call("overview"); print("back on long-branch interrupted:", ov.get("interrupted"), "head==server", out("rev-parse", "HEAD") == out("rev-parse", "origin/feat/long-branch"))
show("cleanup goBack", h.call("resolveInterrupted", {"goBack": True}))  # leave no note for the next script
h.close()
