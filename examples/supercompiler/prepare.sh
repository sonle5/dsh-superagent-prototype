set -eu
# Supercompiler Ticket prepare: read the agentic-compiler issue, create the Ticket worktree on the fork, start compiler-bench turn 0.
fail() { echo "prepare: $*" >&2; exit 1; }
FORK=${SC_FORK_CLONE:-$HOME/worktrees/sglang-fork}
KUBECONFIG=$HOME/.kube/nexus-compiler-agent; export KUBECONFIG
N=${DSH_SUPERAGENT_GITHUB_NUMBER:-}
[ -n "$N" ] || fail "the Ticket has no GitHub issue; open one from the agentic compiler template"
BODY=$(gh issue view "$N" -R "$DSH_SUPERAGENT_GITHUB_REPOSITORY" --json body --jq .body) || fail "cannot read issue #$N"
# An issue-form field: the first non-empty line under its "### <label>" heading; "_No response_" is missing.
field() {
  printf '%s\n' "$BODY" | tr -d '\r' | awk -v h="### $1" '
    $0 == h { on = 1; next } on && /^### / { exit } on && NF { sub(/^[ \t]+/, ""); sub(/[ \t]+$/, ""); print; exit }' |
    grep -v '^_No response_$' || true
}
BUDGET=$(field 'GPU-hour budget')
START=$(field 'Start root')
ALLOC=$(field 'Template allocation')
[ -n "$BUDGET" ] || fail "issue #$N has no GPU-hour budget; edit its \"GPU-hour budget\" field, then retry the Ticket"
printf '%s' "$BUDGET" | grep -Eq '^(0|[1-9][0-9]*)([.][0-9]+)?$' || fail "issue #$N: the GPU-hour budget \"$BUDGET\" is not a number"
awk -v b="$BUDGET" 'BEGIN { exit !(b > 0) }' || fail "issue #$N: the GPU-hour budget must be above 0"
[ -n "$START" ] || fail "issue #$N has no start root (the lock.json directory)"
[ -n "$ALLOC" ] || fail "issue #$N has no template allocation (allocation.json)"
case "$START$ALLOC" in *[!A-Za-z0-9._/-]*) fail "issue #$N: the start root and allocation must be plain paths" ;; esac
# The Ticket worktree on the branch the Ticket's pull request binds to: the fork's copy when a resumed Ticket pushed it,
# the fork's default branch otherwise.
REF=refs/dsh-superagent/$DSH_SUPERAGENT_TICKET URL=https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git
git -C "$FORK" fetch --no-tags "$URL" "+refs/heads/agent/$DSH_SUPERAGENT_NAME:$REF" 2>/dev/null ||
  git -C "$FORK" fetch --no-tags "$URL" "+HEAD:$REF"
git -C "$FORK" worktree prune
git -C "$FORK" worktree add -B "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "$REF"
# Turn 0 boots the engine and outlives this command's ten minutes, so it runs detached in the pod; its log is zero.log.
ROOT=/data/sc-run/supercompiler/$DSH_SUPERAGENT_NAME
kubectl exec -i -n supercompiler nexus-compiler -- sh -c '
  mkdir -p "$1" && cd "$1" || exit 1
  [ ! -e zero.log ] || { echo "$1: turn 0 already started; see zero.log" >&2; exit 0; }
  setsid nohup python3 -m nexus_compiler compiler-bench zero --root "$1" --allocation "$2" \
    --start-root "$3" --budget-gpu-hours "$4" >zero.log 2>&1 </dev/null &
' sh "$ROOT" "$ALLOC" "$START" "$BUDGET" || fail "could not start compiler-bench zero in the pod"
printf '{"root": "%s", "issue": %s, "budget_gpu_hours": %s}\n' "$ROOT" "$N" "$BUDGET" >"$DSH_SUPERAGENT_DIR/.compiler-bench.json"
echo .compiler-bench.json >>"$(git -C "$DSH_SUPERAGENT_DIR" rev-parse --path-format=absolute --git-path info/exclude)"
echo "prepare: issue #$N, budget $BUDGET GPU-hours, compiler-bench root $ROOT (turn 0 running; see zero.log)"
