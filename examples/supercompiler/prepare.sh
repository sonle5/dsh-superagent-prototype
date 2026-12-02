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
[ -n "$BUDGET" ] || fail "issue #$N has no GPU-hour budget; edit its \"GPU-hour budget\" field, then retry the Ticket"
printf '%s' "$BUDGET" | grep -Eq '^(0|[1-9][0-9]*)([.][0-9]+)?$' || fail "issue #$N: the GPU-hour budget \"$BUDGET\" is not a number"
awk -v b="$BUDGET" 'BEGIN { exit !(b > 0) }' || fail "issue #$N: the GPU-hour budget must be above 0"
[ -n "$START" ] || fail "issue #$N has no start root (the lock.json directory)"
case "$START" in *[!A-Za-z0-9._/-]*) fail "issue #$N: the start root must be a plain path" ;; esac
# The Ticket worktree on the branch the Ticket's pull request binds to: the fork's copy when a resumed Ticket pushed it,
# otherwise the fork's base branch, the baseline engine's SGLang commit (2815eed4) with compiler_adapter (nexus-compiler #487).
REF=refs/dsh-superagent/$DSH_SUPERAGENT_TICKET URL=https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git
BASE=${SC_BASE_BRANCH:-compiler/base-2815eed4}
git -C "$FORK" fetch --no-tags "$URL" "+refs/heads/agent/$DSH_SUPERAGENT_NAME:$REF" 2>/dev/null ||
  git -C "$FORK" fetch --no-tags "$URL" "+refs/heads/$BASE:$REF" || fail "the fork has no base branch $BASE"
git -C "$FORK" worktree prune
git -C "$FORK" worktree add -B "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "$REF"
# Turn 0 books the session's GPUs through the platform runner, boots the engine and outlives this command's ten
# minutes, so it runs detached in the pod; its log is zero.log.
ROOT=/data/sc-run/supercompiler/$DSH_SUPERAGENT_NAME
kubectl exec -i -n supercompiler nexus-compiler -- sh -c '
  mkdir -p "$1" && cd "$1" || exit 1
  [ ! -e zero.log ] || { echo "$1: turn 0 already started; see zero.log" >&2; exit 0; }
  setsid nohup python3 -m nexus_compiler compiler-bench zero --root "$1" \
    --start-root "$2" --budget-gpu-hours "$3" >zero.log 2>&1 </dev/null &
' sh "$ROOT" "$START" "$BUDGET" || fail "could not start compiler-bench zero in the pod"
printf '{"root": "%s", "issue": %s, "budget_gpu_hours": %s}\n' "$ROOT" "$N" "$BUDGET" >"$DSH_SUPERAGENT_DIR/.compiler-bench.json"
echo .compiler-bench.json >>"$(git -C "$DSH_SUPERAGENT_DIR" rev-parse --path-format=absolute --git-path info/exclude)"
echo "prepare: issue #$N, budget $BUDGET GPU-hours, compiler-bench root $ROOT (turn 0 running; see zero.log)"
