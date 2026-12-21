#!/usr/bin/env bash
# Fork: weekly upstream sync check (FORK.md). Test-merges upstream/main into origin/main in a
# throwaway worktree, runs typecheck and the tests, and prints a report. Never pushes, never
# deploys: a green merge is left as a local branch sync/upstream-<date> for a person to take.
#
#   scripts/fork-sync.sh           # full run, report on stdout
#   scripts/fork-sync.sh --check   # exit 0 when upstream has commits origin/main lacks, 1 otherwise
#   BASE=<ref> UPSTREAM=<ref> scripts/fork-sync.sh   # other refs, to try the script itself
set -uo pipefail
base=${BASE:-origin/main}
up=${UPSTREAM:-upstream/main}

repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel) || exit 2
cd "$repo" || exit 2
git fetch -q origin main && git fetch -q upstream main || {
	echo "SYNC: could not fetch origin/upstream"
	exit 2
}

new=$(git rev-list --count "$base..$up")
if [[ ${1:-} == --check ]]; then
	[[ $new -gt 0 ]]
	exit
fi

echo "# Upstream sync $(date +%F)"
echo "$base $(git rev-parse --short "$base"), $up $(git rev-parse --short "$up"): $new new upstream commit(s)"
if [[ $new -eq 0 ]]; then
	echo "VERDICT: nothing new upstream"
	exit 0
fi
git log --oneline --no-merges "$base..$up" | sed 's/^/  /' | head -40

branch="sync/upstream-$(date +%F)"
dir="${TMPDIR:-/tmp}/mailroom-sync-$$"
logs="$(git rev-parse --git-common-dir)/fork-sync"
mkdir -p "$logs" && logs=$(cd "$logs" && pwd)
drop=0
fail=0
cleanup() {
	git -C "$repo" worktree remove --force "$dir" >/dev/null 2>&1
	[[ $drop -eq 1 ]] && git -C "$repo" branch -D "$branch" >/dev/null 2>&1
}
trap cleanup EXIT
git branch -D "$branch" >/dev/null 2>&1
git worktree add -q -b "$branch" "$dir" "$base" || exit 2
cd "$dir" || exit 2

if ! git merge -q --no-ff --no-edit -m "Merge $up $(git rev-parse --short "$up")" "$up" >/dev/null 2>&1; then
	echo "VERDICT: CONFLICTS"
	git diff --name-only --diff-filter=U | sed 's/^/  conflict: /'
	git merge --abort
	drop=1
	exit 1
fi

# What is still ours after the merge (shrinks as upstream takes our PRs).
echo "Fork diff after merge vs $up:"
stat=$(git diff --stat "$up" HEAD | tail -1)
echo "  ${stat:-none: the fork is upstream}"

# The structure sensor's ratchet (scripts/entropy.toml) records today's long files and crowded
# folders. Growth a merge brings in is upstream's code, not ours: re-record it inside the merge
# commit, so the ratchet keeps guarding only what the fork writes. Rustam, 2026-12-21.
if ! python3 scripts/entropy.py --check >/dev/null 2>&1; then
	python3 scripts/entropy.py --check 2>&1 | python3 -c '
import re, sys
p = "scripts/entropy.toml"
t = open(p).read()
for line in sys.stdin:
    m = re.search(r"LONG FILE\s+(\S+): (\d+) lines \(at most \d+(?:, recorded (\d+))?", line)
    if m:
        f, n, rec = m.groups()
        if rec:
            t = t.replace(f"\"{f}\" = {rec}", f"\"{f}\" = {n}", 1)
        else:
            i = t.index("\n", t.index("[repo.long]"))
            t = t[: i + 1] + f"\"{f}\" = {n}\n" + t[i + 1 :]
    m = re.search(r"CROWDED\s+(\S+)/: (\d+) files", line)
    if m:
        d, n = m.groups()
        t = re.sub(r"\{ dir = \"" + re.escape(d) + r"\", allowed = \d+ \}", f"{{ dir = \"{d}\", allowed = {n} }}", t)
open(p, "w").write(t)
'
	if python3 scripts/entropy.py --check >/dev/null 2>&1; then
		git commit -q --amend --no-edit scripts/entropy.toml >/dev/null 2>&1
		echo "entropy: upstream's growth re-recorded in the merge commit"
	else
		echo "entropy: FAIL beyond upstream's growth"
		python3 scripts/entropy.py --check 2>&1 | grep -vE "^ +ok|^$" | head -10 | sed 's/^/  /'
		fail=1
	fi
fi

bun install --frozen-lockfile >/dev/null 2>&1 || {
	echo "VERDICT: RED (bun install failed)"
	exit 1
}
if bun run typecheck >"$logs/typecheck.log" 2>&1; then echo "typecheck: pass"; else
	echo "typecheck: FAIL"
	grep -E "error TS" "$logs/typecheck.log" | head -15 | sed 's/^/  /'
	fail=1
fi
bun run test >"$logs/test.log" 2>&1
summary=$(grep -E "^ +Tests " "$logs/test.log" | tail -1 | sed 's/^ *//')
echo "test: ${summary:-no summary} (log: $logs/test.log)"
# bash 3.2 (macOS) has no mapfile: a newline-separated list instead.
failed=$(grep -E "^ FAIL " "$logs/test.log" | awk '{print $2}' | sort -u)
if [[ -n $failed || $summary != *passed* || $summary == *failed* ]]; then
	fail=1
	for f in $failed; do
		# Reported, not hidden: a file that fails in the suite but passes alone is still a finding.
		if bunx vitest run "$f" >/dev/null 2>&1; then
			echo "  FAIL $f (passes alone: flaky in the full suite)"
		else
			echo "  FAIL $f (fails alone too)"
		fi
	done
fi

if [[ $fail -eq 0 ]]; then
	echo "VERDICT: GREEN. Merge is on local branch $branch; to take it: git checkout main && git merge --ff-only $branch && git push"
else
	echo "VERDICT: RED. Merge kept on local branch $branch for a look; nothing pushed"
fi
exit "$fail"
