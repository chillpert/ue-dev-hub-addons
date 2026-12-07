# Git add-on live tests

Scripts that drive the Git add-on's helper against a real repository, as the hub would. They
are what `docs/git-addon-test-report.md` was written from. Not part of `cargo test`: they need
GitHub, LFS and a prepared test repository, and they push, lock files and open pull requests.

**Only run them against a throwaway repository.** They reset branches, force push and delete
branches on its server.

## Setup

1. A GitHub repository for testing (the report used `chillpert/GitAddonTest`) with LFS, cloned to
   an empty folder. `build_history.py` fills it with an Unreal-style history (base branch
   `develop`, feature branches, LFS assets, odd file names); push it with all branches.
2. A second clone as the teammate: `git clone <repo> work/teammate`, with its own `user.name`.
3. Build the helper: `cargo build` in `../helper`.

Environment, all optional:

| Variable | Default |
|---|---|
| `GIT_TEST_REPO` | `C:\Users\chillpert\Repos\UE59` |
| `GIT_TEST_HELPER` | `../helper/target/debug/ue-dev-hub-git.exe` |
| `GIT_TEST_WORK` | `work/` here (gitignored) |

## Running

`bash run_all.sh [run-name]` runs every script in order and writes each one's output to
`work/out/<run-name>/`. Scripts can also run alone (`python t4b.py`). Read the output; the
scripts print what happened and rarely assert.

| Script | Covers |
|---|---|
| `hubdrv.py` | The fake hub: starts the helper, answers its host calls like `ue-dev-hub/src-tauri/src/git.rs`. `applyUpdate` is a simplified copy. |
| `t1_changes` | Stage, commit, diffs, path guards |
| `t2_discard_stash`, `t2b` | Discard, index.lock, stashes |
| `t3_branches`, `t3b`, `t3c` | Push and update on a feature branch. Branch names, rename and delete are the hub's now |
| `t4_history`, `t4b` | Paging, reword, squash, reorder, undo, restore points |
| `t5_edges`, `t5b`, `t5c` | Merges, drops, restore point names, cut-off and foreign rebases |
| `t6_misc` | Detached HEAD, commit details, odd names, empty and orphan repos |
| `t7_locks_prs` | LFS locks and pull requests on GitHub |
| `t8_extra` | Cases the first run did by hand, and BUG-19, BUG-21 |
| `t9_squash_pr` | Squash-merge a new pull request and update its branch (deleting it is the hub's now) |
| `r_bug*` | Checks for the fixes of BUG-1 to BUG-6 and BUG-10 to BUG-12, except BUG-5 (restore points across a rename), which is the hub's now |

Scripts later in the list expect branches earlier ones made (`feat/push-test`, `feat/stale`), so
run them in this order. Branch setup the helper no longer offers (new branch, switch) is
done with plain Git. Teammate edits must differ from what's on `develop` already, or the
teammate's commit comes out empty and the case tests nothing.
