"""A fake UE Dev Hub that drives the Git add-on's helper over its JSON-lines protocol.

Host calls mimic ue-dev-hub/src-tauri/src/git.rs (repo_busy, foreign_server_commits,
apply_update simplified) and addon_host.rs.
"""
import json, os, subprocess, threading, queue, datetime, pathlib, shutil, sys

HERE = pathlib.Path(__file__).parent
# Scratch folder for the teammate clone, the empty repo and results. Ignored by Git.
SCRATCH = pathlib.Path(os.environ.get("GIT_TEST_WORK", HERE / "work"))
SCRATCH.mkdir(parents=True, exist_ok=True)
HELPER = pathlib.Path(os.environ.get("GIT_TEST_HELPER", HERE.parent / "helper" / "target" / "debug" / "ue-dev-hub-git.exe"))
# The working copy of GitAddonTest.
ROOT = pathlib.Path(os.environ.get("GIT_TEST_REPO", r"C:\Users\chillpert\Repos\UE59"))
BASE = "develop"

EDITOR_RUNNING = False


def git(*args, cwd=None, check=False, input=None, env=None):
    r = subprocess.run(["git", *args], cwd=cwd or ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", input=input, env=env)
    if check and r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {r.stderr}")
    return r


def out(*args, cwd=None):
    return git(*args, cwd=cwd).stdout.strip()


def git_dir(cwd=None):
    return pathlib.Path(out("rev-parse", "--absolute-git-dir", cwd=cwd))


def repo_busy(cwd=None):
    d = git_dir(cwd)
    if (d / "rebase-merge").exists() or (d / "rebase-apply").exists():
        return "A rebase was started earlier and never finished, probably in another Git program."
    if any((d / f).exists() for f in ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]):
        return "A merge or cherry-pick was started earlier and never finished, probably in another Git program."
    if (d / "index.lock").exists():
        return "Another program is using Git right now (index.lock exists)."
    return None


def branch_name(cwd=None):
    # Like the hub: symbolic-ref also names a branch with no commits yet; detached gives "HEAD"
    return out("symbolic-ref", "--short", "-q", "HEAD", cwd=cwd) or out("rev-parse", "--abbrev-ref", "HEAD", cwd=cwd)


def backup_dir(branch):
    return "refs/ue-dev-hub/backups/" + branch.replace("%", "%25").replace("/", "%2F").replace("\\", "%5C") + "/"


def backup_globs(branch, cwd=None):
    """Like the hub's backup_dirs: own folder, plus the older dash folder while no branch owns it."""
    d = backup_dir(branch)
    owner = branch.replace("/", "-").replace("\\", "-")
    legacy = "refs/ue-dev-hub/backups/" + owner + "/"
    taken = git("rev-parse", "--verify", "--quiet", "refs/heads/" + owner, cwd=cwd).returncode == 0
    dirs = [d] if legacy == d or taken else [d, legacy]
    return [f"--glob={x}*" for x in dirs]


def apply_update(push, log):
    """Simplified apply_update from the hub's git.rs (rebase strategy)."""
    br = branch_name()
    if br == "HEAD":
        raise HostError("You're not on a branch right now (detached HEAD), so the hub can't update.")
    if git("rev-parse", "--verify", "-q", "HEAD").returncode != 0:
        raise HostError(f"'{br}' has no commits yet, so there's nothing to update. Make the first commit, then update.")
    on_base = br == BASE
    if on_base:
        git("fetch", "origin", BASE)
    else:
        r = git("fetch", "origin", f"{BASE}:{BASE}")
        if r.returncode != 0:
            raise HostError("Couldn't fast-forward develop: " + r.stderr)
        git("fetch", "origin")
    target = f"refs/remotes/origin/{BASE}" if on_base else f"refs/heads/{BASE}"
    if out("rev-list", "--count", f"HEAD..{target}") == "0":
        log.append("Already up to date.")
        return {"backup": "", "pushed": False, "commits": 0, "warnings": []}
    busy = repo_busy()
    if busy:
        raise HostError(busy)
    if EDITOR_RUNNING:
        raise HostError("Unreal Editor is open. Save your work and close it first.")
    server = out("rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{br}") if not on_base else ""
    if server:
        foreign = int(out("rev-list", "--count", server, "--not", "HEAD", *backup_globs(br)) or 0)
        if foreign:
            raise HostError(f"Your branch '{br}' on the server has {foreign} commit(s) you don't have here, probably pushed from another computer or by a teammate. Updating would rebase and force push over them, so it's blocked until those commits are on this computer too.")
    local = set(out("-c", "core.quotePath=false", "status", "--porcelain", "-uall").replace('"', "").splitlines())
    local = {l[3:] for l in local}
    incoming = set(out("-c", "core.quotePath=false", "diff", "--name-only", f"HEAD...{target}").splitlines())
    clash = sorted(local & incoming)
    if clash:
        raise HostError("You have uncommitted changes to files that the team also changed:\n" + "\n".join(clash))
    dirty = out("status", "--porcelain") != ""
    stashed = False
    stash_sha = None
    if dirty:
        before = len(out("stash", "list").splitlines())
        git("stash", "push", "-m", "ue-dev-hub: before update")
        if len(out("stash", "list").splitlines()) > before:
            stashed, stash_sha = True, out("rev-parse", "stash@{0}")
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = backup_dir(br) + stamp
    git("update-ref", backup, "HEAD", check=True)
    if stash_sha:
        git("update-ref", backup + "-changes", stash_sha)
    r = git("-c", "rebase.autoStash=false", "rebase", target)
    if r.returncode != 0:
        started = repo_busy() is not None
        if started:
            git("rebase", "--abort")
        if stashed:
            git("stash", "pop", "--index")
        raise HostError(("Your commits conflict with the latest changes from the team." if started else "Git couldn't start the update.") + " Nothing was changed.\n\nGit said:\n" + r.stdout + r.stderr)
    if stashed:
        p = git("stash", "pop", "--index")
        if p.returncode != 0:
            raise HostError("Updated, but your uncommitted changes couldn't be put back automatically.")
    pushed = False
    if push and server:
        lease = f"--force-with-lease=refs/heads/{br}:{server}" if server else "--force-with-lease"
        r = git("push", lease, "origin", f"HEAD:refs/heads/{br}")
        if r.returncode != 0:
            raise HostError("Updated your branch here, but couldn't force push it. " + r.stderr)
        pushed = True
    return {"backup": backup, "pushed": pushed, "commits": int(out("rev-list", "--count", f"{backup}..HEAD") or 0), "warnings": []}


class HostError(Exception):
    pass


def host(name, params, log):
    if name == "repoBusy":
        return repo_busy()
    if name == "editorRunning":
        return EDITOR_RUNNING
    if name == "foreignServerCommits":
        b, s = params["branch"], params["server"]
        r = git("rev-list", "--count", s, "--not", "HEAD", *backup_globs(b))
        if r.returncode != 0:
            raise HostError("Couldn't compare your branch with the server.\n\n" + r.stderr)
        return int(r.stdout.strip() or 0)
    if name == "updateSubmodules":
        git("submodule", "update", "--init", "--recursive")
        return []
    if name == "checkUpdates":
        if branch_name() == BASE: git("fetch", "origin", BASE)
        else: git("fetch", "origin", f"{BASE}:{BASE}"); git("fetch", "origin", branch_name())
        return {}
    if name == "applyUpdate":
        return apply_update(params.get("push", False), log)
    raise HostError(f"The hub doesn't offer '{name}'.")


class Helper:
    def __init__(self, root=ROOT):
        self.root = pathlib.Path(root)
        self.p = subprocess.Popen([str(HELPER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=str(SCRATCH))
        self.next = 1
        self.lock = threading.Lock()
        self.stderr = []
        threading.Thread(target=lambda: [self.stderr.append(l.decode("utf-8", "replace")) for l in self.p.stderr], daemon=True).start()

    def project(self):
        up = next(self.root.glob("*.uproject"), self.root / "UE59.uproject")
        return {"root": str(self.root), "uproject": str(up), "name": "UE59", "baseBranch": BASE, "gitUpdate": "rebase", "gitPush": "ask"}

    def send(self, msg):
        self.p.stdin.write((json.dumps(msg) + "\n").encode())
        self.p.stdin.flush()

    def call(self, method, params=None, step=None, timeout=900):
        """Returns (ok, value_or_error, logs). Steps are set automatically for mutating calls."""
        from_main = ["stage", "unstage", "discard", "commit", "push", "pull", "stashPush", "stashPop", "stashDrop", "removeIndexLock", "reorder", "squash", "reword", "dropCommits", "undoCommits", "restore", "resolveInterrupted", "pushUpTo", "checkoutCommit", "leaveDetached", "getServerCommits"]
        if step is None:
            step = method in from_main
        with self.lock:
            cid = self.next
            self.next += 1
            self.send({"type": "call", "id": cid, "method": method, "params": params or {}, "project": self.project(), "step": step})
            logs = []
            while True:
                line = self.p.stdout.readline()
                if not line:
                    return False, "HELPER DIED: " + "".join(self.stderr[-20:]), logs
                m = json.loads(line)
                t = m["type"]
                if t == "log":
                    logs.append(m["text"])
                elif t == "host":
                    # Host calls work on this helper's project, like the hub's do
                    global ROOT
                    saved, ROOT = ROOT, self.root
                    try:
                        v = host(m["name"], m.get("params"), logs)
                        self.send({"type": "hostResult", "id": m["id"], "value": v, "error": None})
                    except HostError as e:
                        self.send({"type": "hostResult", "id": m["id"], "value": None, "error": str(e)})
                    finally:
                        ROOT = saved
                elif t == "result" and m["id"] == cid:
                    return True, m.get("value"), logs
                elif t == "error" and m["id"] == cid:
                    return False, m["error"], logs

    def close(self):
        try:
            self.p.stdin.close()
            self.p.wait(5)
        except Exception:
            self.p.kill()


# ---------------- state helpers

def state(cwd=None):
    """A compact snapshot of the repo for the report."""
    return {
        "branch": branch_name(cwd),
        "head": out("rev-parse", "--short", "HEAD", cwd=cwd),
        "status": out("status", "--porcelain=v1", "-uall", cwd=cwd).splitlines(),
        "busy": repo_busy(cwd),
        "stashes": out("stash", "list", cwd=cwd).splitlines(),
    }


def reset_to(branch, cwd=None):
    """Bring the work tree to a clean copy of origin's branch."""
    d = git_dir(cwd)
    for f in ["rebase-merge", "rebase-apply"]:
        if (d / f).exists():
            git("rebase", "--abort", cwd=cwd)
    if (d / "MERGE_HEAD").exists():
        git("merge", "--abort", cwd=cwd)
    if (d / "CHERRY_PICK_HEAD").exists():
        git("cherry-pick", "--abort", cwd=cwd)
    if (d / "index.lock").exists():
        (d / "index.lock").unlink()
    git("checkout", "-f", "-B", branch, f"origin/{branch}", cwd=cwd, check=True)
    git("clean", "-fdq", cwd=cwd)
    git("branch", "--set-upstream-to", f"origin/{branch}", cwd=cwd)


def write(rel, text, cwd=None):
    p = pathlib.Path(cwd or ROOT) / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    if p.exists():
        os.chmod(p, 0o666)
    p.write_text(text, encoding="utf-8", newline="\n")


def asset(rel, kb=32, cwd=None):
    p = pathlib.Path(cwd or ROOT) / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    if p.exists():
        os.chmod(p, 0o666)
    p.write_bytes(bytes.fromhex("C1832A9E") + os.urandom(kb * 1024 - 4))


RESULTS = SCRATCH / "results.jsonl"


def record(case, **kw):
    kw["case"] = case
    with open(RESULTS, "a", encoding="utf-8") as f:
        f.write(json.dumps(kw, ensure_ascii=False) + "\n")


def show(label, r):
    ok, v, logs = r
    s = json.dumps(v, ensure_ascii=False) if not isinstance(v, str) else v
    print(f"--- {label}: {'OK' if ok else 'ERR'}\n{s[:1500]}")
    return r
