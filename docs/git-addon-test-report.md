# Git add-on test report

Tested: Git add-on 1.4.2 (`addons/git`, helper built from the working tree on 2026-11-25), against
`https://github.com/chillpert/GitAddonTest` with `C:\Users\chillpert\Repos\UE59` as the working copy.

## Verdict

**Not production ready when tested; all 20 bugs below are fixed since (see Fix status). The 1.5.0
retest confirms 19 of the fixes and found two more bugs (BUG-21, BUG-22), both fixed since.** The everyday path works and is safe: commit, stash,
discard, branch, push, update, reword, squash, reorder, undo and restore points. Bad input is
refused, LFS assets survive every operation byte for byte, and no case lost committed work. Of
104 cases, 82 passed (2 of them with a note), 16 failed and 6 are notes.

The failures cluster in recovery paths, which matter most for artists who can't drop to a terminal:

1. A rewrite that is cut off (hub Cancel, crash, power loss) leaves a half-finished rebase that the page can't show, so its "Go back" bar never appears (BUG-1).
2. Removing a commit can report success while leaving the repo in a conflict, with the user's edit parked in a hidden autostash (BUG-2).
3. Two situations end with **both Push and Update blocked** and nothing in the page to get out: a teammate pushed to your branch (BUG-3), or 20 history edits pushed the update backup out (BUG-4).

## Fix status (2026-11-25)

All 20 bugs are fixed, one commit per bug or per tightly linked pair, on `feat/git-locks` in
ue-dev-hub-addons and on `main` in ue-dev-hub (not pushed). The Git add-on is version 1.5.0.
Each fix has a helper test, and each was checked again against GitAddonTest with the fake hub.

| Bug | Commit | What changed |
|---|---|---|
| 1 | `35c9fc3` | The overview loads mid-rebase; `interrupted` also covers another program's rebase, and "Go back" aborts it. "Keep as it is" is hidden while Git is mid-rebase. |
| 2 | `b343ae8` | Removing commits refuses when uncommitted changes touch their files; every history change checks for unmerged files after the rebase. |
| 3, 4 | `b22c70e`, hub `6571fae` | New "Get them" banner and `getServerCommits` step: restore point, then your commits rebased onto `origin/<branch>`, refusing if any server commit would be lost. Backups that still mark server commits as yours are never pruned, in the helper and in the hub. |
| 5, 6 | `a00bbc8`, hub `c8b1b1b` | Backup folders escape slashes (`feat%2Fx`) in both; points in the older dash folder still count, and move over, while no branch has that folder's name. |
| 7 | `7328a5b` | `rm --cached -f` for a renamed-and-edited file. |
| 8 | `493be10` | Commits squashed into the base branch count as landed (`merge-tree` changes nothing); Update first puts the commits above them on the base branch; Branches shows such a branch as merged. |
| 9 | `37e39ad` | Until the base branch is on the server, it takes its first commit and first push from the page. |
| 10 | `69f024e` | The owner of an existing lock is looked up by path when GitHub leaves it out. |
| 11 | `508e4e9` | Lock refuses files that don't exist or aren't lockable. |
| 12 | `b79f3df` | Unlock makes the file from GitHub's answer read-only; the page's path only as a fallback, and only if lockable. |
| 13 | `11d8dda` | "Go back" on another branch says which branch to switch to and keeps the note. |
| 14 | `118d938` | All `-z` lists are read untrimmed. Fixed in the helper, not in the SDK: the SDK's trimming is relied on across the hub. |
| 15 | `35e71a5` | `--` after the hash in commit details. |
| 16 | `107c6cb` | Restore only pops a stash it just made. |
| 17 | `5325a28` | Rename refuses names of branches on the server. |
| 18 | `5a1d0bb` | `stash pop --index`, falling back to a plain pop. |
| 19 | `7f262bc` | The lock file counts as in use only if it's held open (Windows) or a Git process works in this repository (elsewhere), plus the 30-second age check. |
| 20 | `6a481b6` | When `branch_prefixes` is set (local file wins), new and renamed branches need one of them. |

## Retest with 1.5.0 (2026-11-25)

All test scripts (`t1`–`t7`, `r_bug*`) were run again against the 1.5.0 helper built from
`feat/git-locks` at `dcd22b2`, on GitAddonTest with its leftover test branches removed first. Extra
cases were added for steps the first run did by hand (D6 both names, B23, BUG-5/6 without
`branch_prefixes`, BUG-19 against Git in another repository, P8/P9 with a fresh PR #3).

**Result: 19 of the 20 fixes hold. The BUG-8 fix worked only by luck of branch length (BUG-22),
and one new dead end turned up (BUG-21). Both are fixed since, with helper tests, and checked
again on GitAddonTest.** Of the 104 cases, 103 pass or are notes; P8 fails.
One new case, H25, fails.

| Bug | Retest | Evidence |
|---|---|---|
| 1 | Fixed | Overview loads mid-rebase; another program's rebase shows `foreign: true`, "Go back" aborts it; a cut-off rewrite shows its bar and goes back to the server's commit. |
| 2 | Fixed | Dropping a commit whose file has uncommitted edits is refused, listing the file; edit kept. |
| 3 | Fixed | Push blocked with "Get them first"; `getServerCommits` brings the teammate's commit in, then push works, server = local. |
| 4 | Fixed | Push after an update without push and 22 rewords works. |
| 5 | Fixed | `feat/pts` → `feat-pts` (with `branch_prefixes = []` in a local file): 1 point before, 1 after. With the team prefixes the rename is refused anyway (BUG-20). |
| 6 | Fixed | `feat-shared` lists none of `feat/shared`'s points. Older dash-folder points still count for `feat/rewrite-test` (19). |
| 7 | Fixed | Renamed and edited file (`RM`): discard leaves a clean tree, new name gone. |
| 8 | **Partly**, now fixed | Worked only with 2 commits on top of the squashed ones (BUG-22). After `0028e74`: found with 0, 1 and 2, and Update drops them. |
| 9 | Fixed | First commit on `develop` in an empty repo works; `createBranch` there explains why it can't. |
| 10–12 | Fixed | "You already hold this lock."; text and missing files refused; unlock with a wrong path leaves `Plan1.txt` writable. |
| 13 | Fixed | Go back on another branch names the branch and keeps the note; back on the right branch it restores. |
| 14 | Fixed | `" Readme leading.txt"` commits. |
| 15 | Fixed | Commit details work with a file named like the hash. |
| 16 | Fixed | Failed restore says "Couldn't go back. Nothing changed."; the user's own stash stays. |
| 17 | Fixed | Rename to `fix/crash-on-load` refused: "There's a branch called … on the server already." |
| 18 | Fixed | Popped stash keeps `Docs/Plan1.txt` ticked. |
| 19 | Fixed | Old lock removed while `git cat-file --batch` runs in another repository; refused while the lock is held open. |
| 20 | Fixed | `push-test`, `hotfix/x`, `develop` refused with the team's prefixes; accepted without them. |

Other changes since the first run: popping a stash on another branch whose files differ (S6) is now
refused with "Switch to feat/changes-test and bring it back there" instead of landing on `develop`.
C8, H12 and the notes below are unchanged.

### New bugs

**BUG-21. A kept "Go back" note hides another program's rebase, and the page has no way out.** (Medium) *Fixed in `ccfd972`: a rebase of another branch than the note's shows as another program's; Go back aborts it and the note's bar comes back. Rewrites on other branches stay blocked while the note is kept, since there's one note file.*
- Repro: cut off a rewrite on `feat/long-branch` (H22), abort it outside and switch to `feat/stale2`
  (H23: the note is kept, as BUG-13's fix intends). Later another program leaves a rebase on
  `feat/stale2` (`git rebase -i` stopped at `break`).
- Then: `overview.interrupted` shows the old note (`branch: feat/long-branch`, `midRebase: true`)
  instead of the foreign rebase. Keep: "Git is still in the middle of that step… Go back instead."
  Go back: "That change was on feat/long-branch… Switch back first." Switching is refused while the
  rebase runs. Before BUG-13's fix the note was dropped, so this didn't happen.
- Also seen: while the note is kept, every history change on every branch is refused with "An
  earlier step didn't finish", even on a detached HEAD (X1).
- Fix idea: when a rebase is running whose `head-name` isn't the note's branch, report it as foreign
  (Go back = abort) and keep the note for later.

**BUG-22. Squash-merge detection misses branches whose commits edit the same lines.** (High: undoes BUG-8's fix in common cases) *Fixed in `0028e74`: looks for the newest commit whose state is all on the base branch, in one pass over the branch's changes (merge-tree from the top when the branch has merges).*
- Repro: PR #3 from `feat/push-test` (3 commits; the first two write `Docs/push-test.txt` and the third
  rewrites it), merged with "squash". Branches at the PR's head plus 0, 1 or 2 new commits:

  | Commits on top | `merged` | `landed` | Update |
  |---|---|---|---|
  | 0 | false | 0 | — |
  | 1 | false | 0 | "Your commits conflict with the latest changes from the team" (rebases all 4) |
  | 2 | false | 3 | Squashed commits dropped, only the 2 new ones rebased |

- Cause: `squashed_into` (`helper/src/rewrite.rs`) binary-searches for the longest contained run,
  assuming that if commit k merges into `develop` without change, so does every older one. Per commit
  (oldest first) the check gives `[false, false, true, …]`: the older commits conflict with their own
  later edit in the squash. The search lands on the true one only for some lengths.
- Fix idea: look for the newest contained commit from the top (linear, or binary search over
  "is everything up to k in develop" using the tree of k), not for a prefix of contained commits.

### Fake hub changes for this run

- Backup folders use the hub's `%2F` names and older dash folders (`backup_dirs`).
- `checkUpdates` now fast-forwards local `develop` like the hub's `check`; the first version only
  fetched, which hid the squash detection from `pull`.
- Teammate edits get unique text, because `develop` already had the first run's text and the
  teammate commits came out empty. t3b gets the new "Get them" step before B8–B10.
- Not covered again: the Locks demo UI (L8), the installed hub, Linux.

## How it was tested

| What | How |
|---|---|
| Test repo | `UE59` made the working copy of GitAddonTest. Base branch **`develop`** (like Marmortal); GitHub's default branch set to `develop`. |
| History | 37 commits on `develop` by 5 authors (4 fake `@example.com` ones plus the user), spread over June–July 2026. Three feature branches merged with `--no-ff` (`feat/inventory`, `fix/door-collision`, `feat/main-menu`). Folder move (`Content/Props` → `Content/Environment/Props`), asset rename, C++ class rename with edits, asset rename with new content, deletions. Unicode and space paths (`Content/Characters/Größe/SK_Ünïcödé.uasset`, `Content/Maps/Test Level 01.umap`, `Docs/Notizen über Größen.md`), plus `Docs/Plan[1].txt` next to `Docs/Plan1.txt` for pathspec globbing. |
| Open branches | `feat/weather-system` (4 commits), `fix/crash-on-load` (1), `wip/lighting-test` (1), `feat/long-branch` (130 commits, for paging past 100). |
| LFS | `.gitattributes`: `*.uasset`, `*.umap`, `*.psd`, `*.fbx`, `*.blend` are LFS **and lockable**; `png/jpg/tga/wav/bnk` are LFS. Fake assets are random bytes behind Unreal's package magic. About 10 MB of LFS objects in total. |
| Source | `Source/UE59` module: `.Build.cs`, two targets, `UE59Character`, `UE59GameMode`, `InteractableBase`, `InventoryComponent`, `HealthComponent`, `WeatherManager`. |
| `.gitignore` | Binaries, DerivedDataCache, Intermediate, Saved, Build(s), `.vs`, `.idea`, `*.sln`, `Content/Developers`, `Content/Collections`, `ue-dev-hub.local.toml`. The user's folders (DDC, Intermediate, Saved, Content/Developers, Content/Collections) were kept and are ignored. |
| Hub settings | `UE59/ue-dev-hub.toml`: `base_branch = "develop"`, `[git] update = "rebase"`, `push = "ask"`, `[addons] default = ["git"]`, `[addons.git] branch_prefixes = ["feat", "fix", "chore", "wip", "junk"]`. Committed in the first commit. |
| Driver | **Helper over its JSON protocol** (most cases): a Python fake hub (`hubdrv.py`) starts `ue-dev-hub-git.exe`, sends `call` messages as steps where the hub would, and answers host calls the way `ue-dev-hub/src-tauri/src/git.rs` does: `repoBusy` checks the same files; `foreignServerCommits` uses the same `rev-list --glob=backups`; `applyUpdate` is a **simplified copy** of `apply_update` with the same blockers, stash, backup, rebase, abort and lease push. Results that depend on that copy are marked *(fake hub)*. Real GitHub was used for push, LFS locks and pull requests. |
| Teammate | A second clone (`teammate`) pushed to `develop` and to feature branches to create conflicts and foreign server commits. |
| UI | The Locks demo (`npx vite addons/git/demo`) in the browser pane for the commit guard on locked files. Other UI-only behaviour was checked by reading `ui/src/git.ts` and is marked *(code)*. The installed hub wasn't driven. |
| Check | Plain `git status`/`log`/`ls-remote`/`lfs locks` after every case. Test scripts: `addons/git/live-tests/` (`hubdrv.py`, `build_history.py`, `t1`–`t9`, `r_bug*`, `run_all.sh`). |

## Test cases

P = pass, F = fail, N = note (works, but worth a look). The bug numbers point to the list below.

### Changes: stage, commit, diff, discard

| # | Case | Steps | Expected | Actual | |
|---|---|---|---|---|---|
| C1 | Commit on base | On `develop`, edit, stage, commit | Refused | "You can't commit to develop… Make a branch first; your changes come with you." | P |
| C2 | New branch carries changes | `createBranch feat/changes-test` with a staged edit | Branch from `develop`, change kept | As expected | P |
| C3 | Bad branch name | `createBranch "My Branch"` | Refused | "No spaces…" | P |
| C4 | Overview with mixed changes | `git mv` umap with spaces, modify unicode asset, delete asset, untracked unicode text, untracked asset with `[v2]` and spaces, edit `Plan[1].txt` | All listed with the right kind, LFS marked binary, rename with `origPath` | As expected | P |
| C5 | Diffs | text, untracked text, unicode asset, renamed umap, deleted asset | Text diff or binary placeholder | As expected; `Plan[1].txt` not confused with `Plan1.txt` | P |
| C6 | Path guards | stage `../outside.txt`, `C:\Windows\win.ini`, `[]`, missing file | Refused | First three refused; the missing file gives raw `fatal: pathspec … did not match` | P |
| C7 | Untick half a rename | unstage the new name of a staged rename | Both halves unticked | `D old` + `?? new` | P |
| C8 | Re-tick only the new name | stage only the new name | Rename or a clear split | Commit would hold an add (a copy) while the old file's deletion stays unticked. The rows are separate, so it's what was ticked | N |
| C9 | Stale ticks | commit with a `paths` list different from the index | Refused | "The ticked files changed since the page last looked…" | P |
| C10 | Empty summary | `summary: "   "` | Refused | As expected | P |
| C11 | Commit LFS + unicode + brackets + body | stage 3 files with odd names, commit with a 2-paragraph body | LFS pointers in the commit, body kept | As expected | P |
| C12 | Leading-space file name | create `" Readme leading.txt"`, stage, commit | Committed | **Refused every time** with "ticked files changed" | F (BUG-14) |
| D1 | Discard a deleted LFS asset | delete `SM_Crate.uasset`, discard | Real content back, not the pointer | As expected | P |
| D2 | Discard the old half of a split rename | discard `Test Level 01.umap` | Restored | As expected | P |
| D3 | Discard an untracked unicode file | discard | Moved to the Recycle Bin | As expected | P |
| D4 | Discard a modified LFS asset | overwrite `SK_Hero.uasset`, discard | Same bytes as HEAD (SHA-256 checked) | As expected | P |
| D5 | Discard a staged new file | `git add`, discard | Gone from the index and disk | As expected | P |
| D6 | Discard a renamed **and edited** file | `git mv` + edit (status `RM`), discard | Both names back to HEAD | **Fails**: `git rm --cached` refuses ("staged content different from both the file and the HEAD"). Rolled back cleanly | F (BUG-7) |
| D7 | Glob-named file | edit `Plan[1].txt` and `Plan1.txt`, discard `Plan[1].txt` | Only that file | As expected | P |
| D8 | Editor running | discard asset, discard text, stash, switch | Asset discard and stash refused, text allowed | As expected | P |
| D9 | Stale `index.lock` | create a lock (fresh, then 2 min old), stage, `removeIndexLock` | Stage refused; fresh lock kept, old lock removed | As expected. Any `git.exe` anywhere on the PC also blocks removal | P / N (BUG-19) |

### Stashes

| # | Case | Steps | Expected | Actual | |
|---|---|---|---|---|---|
| S1 | Stash everything | modified LFS asset, staged text, untracked unicode text, untracked asset | All stashed; listed with name and files | As expected | P |
| S2 | Empty stash | stash with no changes | Refused | "There are no changes to stash." | P |
| S3 | Pop over a changed file | change the stashed asset again, pop | Refused, nothing overwritten | Refused, listing the file | P |
| S4 | Pop | pop | Every file byte for byte | As expected, but the staged (ticked) file came back unticked | P / N (BUG-18) |
| S5 | Stash ticked files only | 2 of 4 files incl. untracked unicode | Only those 2 | As expected | P |
| S6 | Pop on another branch | stash on a feature branch, switch to `develop`, pop | Allowed or warned | Allowed; the changes land on `develop` (committing there is refused) | N |
| S7 | Bad ids | drop `stash@{99}`, `--all` | Refused | "That stash doesn't exist anymore." | P |

### Branches, push, update

| # | Case | Steps | Expected | Actual | |
|---|---|---|---|---|---|
| B1 | New branch from a feature branch | on `feat/weather-system`, create a branch | Starts at `develop` | As expected | P |
| B2 | Duplicate names | existing name, `develop` | Refused | As expected | P |
| B3 | Names outside `branch_prefixes` | `push-test`, `hotfix/x`, `feat/Big-Thing` | Refused or warned | **Accepted** by the helper; only the UI dialog offers prefixes | N (BUG-20) |
| B4 | Publish | first push of a branch | `-u` set, server = local | As expected | P |
| B5 | Push again | nothing new | No-op | `{commits: 0}` | P |
| B6 | Teammate pushed to my branch | teammate pushes, I commit, push | Blocked, server untouched | Blocked with a clear message; server unchanged | P |
| B7 | …then update | `pull` | Teammate's commit comes in, or a way forward | **Dead end**: update is blocked (hub refuses while the server has commits you don't), push is blocked, and the page has no action to get them | F (BUG-3) |
| B8 | Update with dirty tree, push | develop moved, staged and unstaged changes, `pull {push:true}` | Rebased, changes back, force-with-lease push | As expected *(fake hub)* | P |
| B9 | Update conflict, text | same line on develop and branch | Aborted, nothing changed | As expected *(fake hub)* | P |
| B10 | Update conflict, LFS asset | both changed `BP_Chest.uasset` | Aborted, nothing changed | As expected *(fake hub)* | P |
| B11 | Update on `develop` | behind by 1 | Fast-forward | As expected | P |
| B12 | Push on `develop` | push | Refused | As expected | P |
| B13 | Push up to a middle commit | `pushPlan`, `pushUpTo` | Only up to it; newer stay local | As expected | P |
| B14 | Push up to an older commit | `pushUpTo` a commit below the server's | Warned | Plan reports `removes`; the UI asks "Push and replace" | P |
| B15 | Garbage hash | `pushUpTo "--force"` | Refused | "That isn't a commit." | P |
| B16 | Rename a pushed branch | `renameBranch` | Local rename; old server branch stays; next push publishes | As expected | P |
| B17 | Rename guards | rename `develop`, rename to `develop`, rename to existing | Refused | As expected | P |
| B18 | Rename onto a teammate's server branch | rename to `fix/crash-on-load` (on server only), push | Warned at rename time | Rename allowed; push then blocked with "pushed from another computer" | N (BUG-17) |
| B19 | Delete current / base | delete | Refused | As expected | P |
| B20 | Delete with unpushed work | no `allowLoss`, then `allowLoss` | Refused, then deleted with a backup | As expected | P |
| B21 | Restore a deleted branch | `deletedBranches`, `restoreBranch` | Back at the same commit | As expected | P |
| B22 | Server delete with a stale sha | `expectServer` wrong, then right | Refused, then deleted | As expected | P |
| B23 | Case-variant delete | on `feat/stale`, delete `Feat/Stale` | Refused, current branch kept | "That branch isn't there anymore." Branch kept | P |

### History: rewrite, undo, restore points

| # | Case | Steps | Expected | Actual | |
|---|---|---|---|---|---|
| H1 | Paging past 100 | `feat/long-branch` (130 own commits), pages of 100 | 100 + 67, no overlap, `more` right, all 130 marked own | As expected | P |
| H2 | Search and file history | query, `fileHistory` of an LFS asset, path history | Matches | As expected | P |
| H3 | Reword unpushed | reword with body | Message changed, tree the same, restore point added | As expected | P |
| H4 | Reword guards | multi-line summary, empty, a `develop` commit | Refused | As expected | P |
| H5 | Reword a pushed commit, push | reword, `pushPlan`, push | Plan says 3 replaced; lease push | As expected; server = local | P |
| H6 | Squash non-adjacent | 2 asset commits with a code commit between | One commit, tree the same | As expected | P |
| H7 | Squash that conflicts | squash A and E with C between, all on line 1 | Aborted, nothing changed | As expected | P |
| H8 | Reorder that conflicts | move E below C | Aborted, nothing changed | As expected | P |
| H9 | Reorder, harmless or no-op | swap 2 independent commits; same order | Done, tree the same; no-op refused | As expected | P |
| H10 | Undo, undo again, restore | undo top, undo next, restore the first point | Back at the old top, tree clean | As expected | P |
| H11 | Restore with unrelated changes | uncommitted new file, restore | File kept | As expected | P |
| H12 | Restore with conflicting changes | edit a file the restore changes | Changes set aside safely | Went back; changes in a stash "Set aside before going back…". Reported as an error, though it worked | P |
| H13 | Remove commits | drop one; drop all; restore | Done; branch at `develop`; back again | As expected | P |
| H14 | Remove a commit whose new file you edited | commit adds a file, edit it, drop that commit | Refused or clean | **Reports success** but leaves `DU` (unmerged) and an `autostash` stash; `repoBusy` is null | F (BUG-2) |
| H15 | Merge commit on the branch | branch with a merge, squash, reword, undo the top | Refused | All refused, including undo of the newest commit | P |
| H16 | Rename `feat/pts` → `feat-pts` | 1 restore point, rename | Points move | **All restore points deleted** | F (BUG-5) |
| H17 | `feat/shared` and `feat-shared` | point on one, list and restore on the other | Separate | `feat-shared` lists `feat/shared`'s point; restoring it **resets `feat-shared` to the other branch's commits** | F (BUG-6) |
| H18 | Restore fails on a clean tree | hold a file open so Git can't replace it, restore | Clear error, nothing changed | Nothing changed, but the message says "Your changes are in the Stashes tab" (nothing was stashed). The suspected pop of an unrelated stash wasn't reproduced | N (BUG-16) |
| H19 | Editor running | reword, squash, restore, undo | First three refused; undo allowed | As expected | P |
| H20 | Stale list after an outside commit | commit outside, then reorder/squash/reword with old hashes | Refused or safe | Reorder refused; squash of still-present commits worked; reword of an amended-away commit refused | P |
| H21 | Rebase left by another program | `git rebase -i` stopped at `break`, then overview, stage, switch, pull | Page shows the state and a way out | **`overview` errors**, so the page can't load; everything else refused ("probably in another Git program") | F (BUG-1) |
| H22 | Rewrite cut off | kill the helper during a 130-commit reword | Bar "An earlier change didn't finish" with Go back | Note and `rebase-merge` left, but **`overview` errors**, so the bar never shows. Calling `resolveInterrupted(goBack)` by hand restores correctly | F (BUG-1) |
| H23 | Cut off, then switched outside | kill, `rebase --abort`, switch branch, Go back | Points to the right branch | Note silently dropped | F (BUG-13) |
| H24 | 21 rewrites after an update | push, update without push, reword 21 times, push | Push | **Blocked**: "has 3 commit(s) that aren't on this computer". The update backup was pruned | F (BUG-4) |

### Detached HEAD, empty repo, odd names

| # | Case | Steps | Expected | Actual | |
|---|---|---|---|---|---|
| X1 | Look at an old commit | dirty → refused; clean → `checkoutCommit` | LFS files smudged, `detached.backTo` set | As expected | P |
| X2 | Detached guards | commit, push, reword | Refused | As expected | P |
| X3 | Branch from detached | `createBranch` | New branch from `develop`, staged change kept | As expected | P |
| X4 | Leave detached | `leaveDetached` (also after re-checkout from detached) | Back on `feat/weather-system` | As expected | P |
| X5 | Commit details and diffs | text, asset, merge commit | Files and diffs | As expected | P |
| X6 | File named like the hash | add a file named `23a5606`, details of commit `23a5606` | Details | **Error**: "ambiguous argument … both revision and filename" | F (BUG-15) |
| X7 | Empty repo | `git init`, overview, history, stage, unstage, first commit | A way to the first commit | Overview, history, stage and unstage work; **no first commit possible**: committing on `develop` is refused, and `createBranch` fails with "fatal: invalid reference: refs/heads/develop" | F (BUG-9) |
| X8 | Empty repo stash/pull/push | stash, pull, push | Clear refusals | stash: raw "You do not have the initial commit yet"; pull: "already up to date"; push: refused on base | N |
| X9 | Orphan branch | `switch --orphan` | Empty lists | As expected | P |

### Locks (real GitHub LFS locking)

| # | Case | Steps | Expected | Actual | |
|---|---|---|---|---|---|
| L1 | Lockable list | `lockableFiles` | All 21 `.uasset`/`.umap` incl. unicode and spaces | As expected | P |
| L2 | Read-only until locked | check after checkout | Lockable files read-only | As expected | P |
| L3 | Lock 3 files | MainMenu, unicode asset, spaced map | Locked, writable | As expected; `git lfs locks` agrees | P |
| L4 | Lock again (mine) | lock MainMenu again | "You already hold it" | "**Someone locked it a moment ago.**" | F (BUG-10) |
| L5 | Lock non-lockable / missing | `Docs/Plan1.txt`, `Content/Nope.uasset` | Refused | **Both locked** on the server | F (BUG-11) |
| L6 | Path outside | `../x.uasset` | Refused | As expected | P |
| L7 | Commit a file I hold | edit, commit | Committed | As expected | P |
| L8 | Commit a file someone else holds | tick it in the UI | Commit blocked with a reason | Button disabled, "…is locked by adamtgarde. It can't be committed…" *(demo UI)* | P |
| L9 | Unlock, force unlock | unlock; force unlock | Released; read-only again | As expected when the page passes the path | P |
| L10 | Unlock with a wrong path | `paths` maps the id to `Docs/Plan1.txt` | Ignored | **`Docs/Plan1.txt` made read-only** | F (BUG-12) |
| L11 | Unlock unknown id | `999999` | Error or no-op | `ok: true` (GitHub 404 counts as already released) | P |
| — | Lock held by another person | — | — | **Not tested** with a real second account (only one GitHub login); covered by the demo UI (L8) | — |

### Pull requests (real GitHub API)

| # | Case | Steps | Expected | Actual | |
|---|---|---|---|---|---|
| P1 | Create a draft with emoji/umlaut title | `prCreate` | PR #1 | As expected | P |
| P2 | Details, edit, ready for review | `prDetails`, `prEdit`, `prSetDraft false` | Done | As expected | P |
| P3 | Approve own PR | `prReview approve` | Clear refusal | "GitHub says: … Can not approve your own pull request" | P |
| P4 | Comment, close, reopen | review comment, `prSetOpen` | Done | As expected | P |
| P5 | Duplicate PR, bad base | `prCreate` | Refused | "A pull request already exists…", "Validation Failed" (terse) | P |
| P6 | Check out PR | from `develop`, `prCheckout` | On the PR branch | As expected | P |
| P7 | Bad merge method | `prMerge octopus` | Refused | "Unknown way to merge: octopus." | P |
| P8 | Squash-merge, then update the branch | `prMerge squash`, `pull`, `branches` | Branch shown as merged or landed, update offers to clean up | Branch shows `merged: false`, `landed: 0`; update fails with "Your commits conflict with the latest changes from the team" | F (BUG-8) |
| P9 | Delete the merged branch | delete here + server | Deleted | As expected | P |

## Bugs, ranked by severity

### High

**BUG-1. A half-finished rebase locks the page; the "Go back" bar never shows.** *Fixed in `35c9fc3`.*
- Repro: start a rewrite with many commits (reword the oldest of `feat/long-branch`) and kill the helper (the hub's Cancel does this) while `rebase -i` runs. Or leave a rebase from another program (`git rebase -i` with `break`).
- Then: `.git/rebase-merge` and `.git/ue-dev-hub/step-running.json` exist. `overview` returns `Err("A rebase was started earlier and never finished, probably in another Git program.")`. The UI draws the bar only from `o.interrupted`, so the artist sees an error that blames another program and has no button.
- Code: `helper/src/gitui.rs:486-490`: when `current_branch` fails and `repo_busy` is set, overview returns the busy text instead of an Overview with `repoBusy` and `interrupted`. UI: `ui/src/git.ts:1010`. `resolveInterrupted(goBack)` itself works (`rewrite.rs:572-593`). For rebases from other programs there's no in-app abort at all.

**BUG-2. Removing a commit can "succeed" into a conflict.** *Fixed in `b343ae8`.*
- Repro: on a branch, commit "adds Docs/new-in-drop.txt", then another commit; edit `Docs/new-in-drop.txt` without committing; remove the first commit.
- Then: `dropCommits` returns a restore point (success). Status is `DU Docs/new-in-drop.txt` (unmerged), the edit sits in a stash called `autostash`, and `repoBusy` is null, so nothing warns. The next commit or switch fails with Git errors.
- Code: `helper/src/rewrite.rs:503-517` calls `replay(…, false)`, which skips the tree check. `replay` (`rewrite.rs:361-408`) uses `rebase -i --autostash` and treats exit 0 as success, though Git reports an autostash conflict with exit 0. It should check for unmerged entries or a new `autostash` after the rebase, or refuse when uncommitted files overlap the dropped commits.

**BUG-3. A teammate's push to your branch is a dead end.** *Fixed in `b22c70e`.*
- Repro: push `feat/x`. A teammate pushes a commit to `feat/x`. You commit and press Push, then Update.
- Then: Push is blocked: "has 1 commit(s) that aren't on this computer…" (correct, nothing is overwritten). Update is blocked by the hub for the same reason (`ue-dev-hub/src-tauri/src/git.rs:423-427`). The page only tags the branch "1 only on the server" (`ui/src/git.ts:2632`). Nothing brings the commits in, so the artist needs another Git program.
- Code: `helper/src/gitui.rs:986-993`, with no counterpart action. Fix idea: offer "Get them" (rebase your commits onto `origin/<branch>`, then onto the base) when `serverOnly > 0`.

**BUG-4. 20 history edits make your own pushed commits "foreign", and Push stays blocked.** *Fixed in `b22c70e` and ue-dev-hub `6571fae`.*
- Repro: push 3 commits on `feat/evict`, update from `develop` without pushing (rebase), then reword 21 times. Push.
- Then: "Your branch 'feat/evict' on the server has 3 commit(s) that aren't on this computer, probably pushed from another computer or by a teammate." The commits are yours. Update is blocked the same way, so it's BUG-3's dead end.
- Code: restore points and the hub's update backups share one folder and one limit of 20 (`helper/src/rewrite.rs:30`, `prune` at `224-236`). `foreignServerCommits` only recognises your old commits through those backups (`--glob=refs/ue-dev-hub/backups/<b>/*`). Prune the helper's points separately, or never prune a backup that still holds commits on the server.

### Medium

**BUG-5. Renaming `feat/x` to `feat-x` deletes every restore point.** *Fixed in `a00bbc8` and ue-dev-hub `c8b1b1b`.*
- Repro: on `feat/pts` with a restore point, rename to `feat-pts`. `restorePoints` is now empty and the refs are gone.
- Code: `helper/src/rewrite.rs:239-255` (`move_points`). Both names map to `backups/feat-pts/`, so each ref is "moved" onto itself and then deleted at line 248. Skip when `from == to`.

**BUG-6. `feat/x` and `feat-x` share restore points, and a restore can swap a branch's contents.** *Fixed in `a00bbc8` and ue-dev-hub `c8b1b1b`.*
- Repro: make a restore point on `feat/shared`, create `feat-shared`, open its restore points: `feat/shared`'s point is listed. Restore it: `feat-shared` now holds `feat/shared`'s commits.
- Code: `helper/src/rewrite.rs:35-37` (`backup_dir` replaces `/` with `-`; same in the hub, `git.rs:673-674`). `restore` only checks the prefix (`rewrite.rs:538`). Pruning and `foreignServerCommits` are shared too. The same happens after deleting a branch and creating one with the same name. Use an unambiguous escape (for example `%2F`) or store the branch in the label file and check it.

**BUG-7. Discarding a renamed file that was also edited fails.** *Fixed in `7328a5b`.*
- Repro: `git mv Source/UE59/HealthComponent.h Source/UE59/Health/HealthComponent.h`, edit the new file (status `RM`), Discard.
- Then: "Couldn't remove … from the commit. error: the following file has staged content different from both the file and the HEAD". Rolled back properly, but the file can't be discarded from the page.
- Code: `helper/src/gitui.rs:752`: `rm --cached -q --ignore-unmatch` needs `-f` (the working copy was already saved aside).

**BUG-8. After a squash merge, the branch looks unmerged and updating it fails with a misleading conflict.** *Fixed in `493be10`.*
- Repro: PR from `feat/push-test`, merged with the page's own "squash" method. On the branch: `branches` says `merged: false`, overview `landed: 0`. Update: "Your commits conflict with the latest changes from the team" (add/add).
- Code: landed detection uses `git cherry` (`helper/src/branches.rs:51-53`), which can't match a squash commit. Use the PR state (the page knows it merged #1), or compare trees, and offer to delete or reset the branch instead of updating it.

**BUG-9. An empty repository can never get its first commit from the page.** *Fixed in `37e39ad`.*
- Repro: `git init -b develop`, a `.uproject`, open it. Committing on `develop` is refused ("Make a branch first"); `createBranch feat/first` fails with "Couldn't make the branch. fatal: invalid reference: refs/heads/develop". Stash also gives raw Git text.
- Code: `helper/src/gitui.rs:1081-1108` starts every branch from the base branch, which doesn't exist yet; `commit_with` (`gitui.rs:806-809`) refuses the base. Allow the first commit on the base, or create the branch with `switch --orphan`/`-c` on an unborn HEAD.

### Low

**BUG-10. Locking a file you already hold says someone else did.** *Fixed in `69f024e`.* `lock` on a file locked by you: "Someone locked it a moment ago." Code: `helper/src/locks.rs:359` and the mapping at `locks.rs:520`. Check the owner against `me`.

**BUG-11. `lock` accepts files that aren't lockable or don't exist.** *Fixed in `508e4e9`.* `Docs/Plan1.txt` and `Content/Nope.uasset` were locked on GitHub. Code: `helper/src/locks.rs:454-469` only checks `safe_path`. Refuse paths outside `lockableFiles`.

**BUG-12. `unlock` makes any caller-given path read-only.** *Fixed in `b79f3df`.* `unlock {ids:[id], paths:{id:"Docs/Plan1.txt"}}` made `Docs/Plan1.txt` read-only. Code: `helper/src/locks.rs:484-489`. Use the lock's own path from the server.

**BUG-13. "Go back" on another branch silently drops the interrupted note.** *Fixed in `11d8dda`.* Code: `helper/src/rewrite.rs:584-591`. Only remove the note after going back, or say which branch it belongs to.

**BUG-14. Files whose names start with a space can't be committed.** *Fixed in `118d938`.* `" Readme leading.txt"` stages fine; commit always says "The ticked files changed…". Code: the SDK trims all Git output (`ue-dev-hub/addon-sdk/src/cmd.rs:75,96`), which eats the leading space of the first `-z` entry in `gitui.rs:815`. Use untrimmed output (`git_raw`) for `-z` lists.

**BUG-15. Commit details fail when a file is named like the hash.** *Fixed in `35e71a5`.* `commitDetails` of `23a5606` with a file `23a5606` at the root: "ambiguous argument". Code: `helper/src/gitui.rs:1569-1574`. Add `--` / `^{commit}`.

**BUG-16. A failed restore claims your changes are in the Stashes tab when nothing was stashed.** *Fixed in `107c6cb`.* Code: `helper/src/rewrite.rs:552-559`. Also count stashes before `stash push`. Otherwise a later `stash pop` (line ~561) could take an unrelated stash (B5 in the reference; not reproduced, because the held file also made `reset --hard` fail).

**BUG-17. Renaming onto an existing server branch isn't caught.** *Fixed in `5325a28`.* Rename to `fix/crash-on-load` (a teammate's): allowed; push then blocked with "pushed from another computer". If the teammate's commits were in your HEAD, push would fast-forward your work onto their branch. Code: `helper/src/gitui.rs:217-221` checks local names only; `createBranch` also checks `origin/<name>` (`gitui.rs:1087`).

**BUG-18. Bringing back a stash unticks everything.** *Fixed in `5a1d0bb`.* Code: `helper/src/gitui.rs:1374`: `stash pop` without `--index`.

**BUG-19. "Remove lock file" is refused while any Git runs anywhere on the PC.** *Fixed in `7f262bc`.* IDEs and other sessions poll Git all the time. Code: `helper/src/gitui.rs:1601` (`is_running("git.exe")`). Narrow it to processes in this repository, or rely on the 30-second age check.

**BUG-20. `branch_prefixes` isn't enforced by the helper.** *Fixed in `6a481b6`.* `createBranch "hotfix/x"` and `"push-test"` are accepted. The UI dialog offers the prefixes; if the team setting is meant as a rule, the helper should check it. Design question, not strictly a bug.

### Notes (not bugs)

- Restore points save uncommitted changes as `…-uncommitted` refs (`withChanges: true`), but neither `restore` nor the UI ever uses them (`rewrite.rs:535-568`; `withChanges` isn't read in `ui/src/git.ts`).
- Undo of the newest commit is refused on any branch that contains a merge commit (H15). Safe, but artists who merged `develop` in another tool lose undo.
- `stage` of a missing file and stash on an unborn branch show raw Git text.
- Hub `applyUpdate` (not the add-on) returns success with nothing to do even while the repo is busy. From reading `git.rs:795-803`; not run against the real hub.
- One bug in my own fake hub, not the add-on: its first version force-pushed over a teammate's commit. The real hub blocks this (`git.rs:423-427`); fixed in `hubdrv.py` before the B6–B10 runs.

## Not covered

- The installed hub's own update flow and its Cancel button; updates ran through the simplified fake (*fake hub*).
- Locks held by a second GitHub account (only one login); the UI side was checked in the demo.
- Drag-and-drop reorder and other UI gestures (the helper's `reorder` was tested).
- Submodules, linked worktrees, Linux.

## State left behind

- GitAddonTest: `develop` (now 44 commits, incl. teammate and squash-merge commits), `feat/long-branch`, `feat/weather-system`, `fix/crash-on-load`, `wip/lighting-test`, plus test leftovers `feat/rewrite-test` and `feat/evict`. PR #1 merged. No LFS locks held.
- `UE59`: on a clean `develop`; local test branches are left in place.
