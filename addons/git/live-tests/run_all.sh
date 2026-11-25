#!/usr/bin/env bash
# Runs every live test against GitAddonTest. Output per script goes to work/out/<run>/.
cd "$(dirname "$0")"
run="${1:-$(date +%Y%m%d-%H%M%S)}"
mkdir -p "work/out/$run"
for t in t1_changes t2_discard_stash t2b t3_branches t3b t3c t4_history t4b t5_edges t5b t5c t6_misc t7_locks_prs t8_extra t9_squash_pr r_bug1 r_bug2 r_bug3 r_bug34 r_bug56 r_locks; do
  echo "== $t"
  PYTHONIOENCODING=utf-8 timeout 1200 python "$t.py" > "work/out/$run/$t.txt" 2>&1
  echo "exit $?"
done
