from hubdrv import *
h = Helper()
git("reset", "-q", "--hard"); git("clean", "-fdq"); git("switch", "-q", "develop"); git("branch", "-D", "feat/drop-test"); git("switch", "-q", "-c", "feat/drop-test")
write("Docs/new-in-drop.txt", "v1\n"); git("add", "-A"); git("commit", "-qm", "adds new file")
write("Docs/other.txt", "o\n"); git("add", "-A"); git("commit", "-qm", "other")
write("Docs/new-in-drop.txt", "my uncommitted edit\n")
show("drop", h.call("dropCommits", {"hashes": [out("rev-parse", "HEAD~1")]}))
print(state(), open(ROOT / "Docs/new-in-drop.txt").read())
h.close()
