set -eu
# Supercompiler prepare: issue fields, cluster, Ticket worktree, turn 0.
fail() { echo "prepare: $*" >&2; exit 1; }
FORK=${SC_FORK_CLONE:-$HOME/worktrees/sglang-fork}
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters}
IDX=${DSH_SUPERAGENT_CLUSTERS:-$HOME/.kube/clusters.json}
N=${DSH_SUPERAGENT_GITHUB_NUMBER:-} D=$DSH_SUPERAGENT_DIR A=agent/$DSH_SUPERAGENT_NAME
[ -n "$N" ] || fail "no GitHub issue"
bad() { fail "issue #$N: $*"; }
BODY=$(gh issue view "$N" -R "$DSH_SUPERAGENT_GITHUB_REPOSITORY" --json body --jq .body) || fail "cannot read issue #$N"
# First non-empty line under "### <label>"; "_No response_" is none.
field() {
  printf '%s\n' "$BODY" | tr -d '\r' | awk -v h="### $1" '
    $0==h {on=1; next} on && /^### / {exit} on && NF {sub(/^[ \t]+/, ""); sub(/[ \t]+$/, ""); print; exit}' |
    grep -v '^_No response_$' || true
}
BUDGET=$(field 'GPU-hour budget')
START=$(field 'Start root')
LOCK=$(field Lock)
HW=$(field Hardware)
CL=$(field Cluster)
[ -n "$BUDGET" ] || bad "has no GPU-hour budget"
printf '%s' "$BUDGET" | grep -Eq '^(0|[1-9][0-9]*)([.][0-9]+)?$' || bad "the GPU-hour budget \"$BUDGET\" is not a number"
awk -v b="$BUDGET" 'BEGIN { exit !(b > 0) }' || bad "the GPU-hour budget must be above 0"
[ -n "$START" ] || bad "has no start root"
case "$START" in *[!A-Za-z0-9._/-]*) bad "the start root must be a plain path" ;; esac
case "$LOCK" in *[!A-Za-z0-9._/-]*) bad "the lock must be a plain path" ;; esac
[ -n "$HW" ] || bad "has no \"Hardware\" chip"
case "$HW$CL" in *[!a-z0-9._-]*) bad "\"Hardware\" or \"Cluster\" is not a lowercase name" ;; esac
# The issue's Cluster, else the first connected cluster with the chip.
E=$(jq -r --arg h "$HW" --arg c "$CL" 'map(select(.state=="connected")) as $k|first($k[]|select(any(.chips[];.==$h) and
  ($c==""or .name==$c))|"\(.name) \(.context) \(.namespace)")//"-\($k|map("\(.name) (\(.chips|join(" ")))")|join(", "))"' "$IDX") || fail "cannot read $IDX"
case "$E" in -*) bad "${CL:+the \"Cluster\" $CL or }no connected cluster has the \"Hardware\" $HW; connected: ${E#-}" ;; esac
set -- $E; CLUSTER=$1 CTX=$2 NS=$3
# The Ticket branch: its pushed copy, else the start commit.
REF=refs/dsh-superagent/$DSH_SUPERAGENT_TICKET URL=https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git
git -C "$FORK" fetch --no-tags "$URL" "+HEAD:$REF-start" || fail "cannot fetch the fork"
HC=$(git -C "$FORK" rev-parse --verify "$REF-start^{commit}") || fail "no start commit"
PUSHED=1
if ! E=$(git -C "$FORK" fetch --no-tags "$URL" "+refs/heads/$A:$REF" 2>&1); then
  case "$E" in *"couldn't find remote ref"*) PUSHED= ;; *) fail "fetching the Ticket branch: $E" ;; esac
fi
# Turn 0 runs detached (zero.log); a retry keeps its start commit.
ROOT=/data/sc-run/supercompiler/$DSH_SUPERAGENT_NAME
COMMIT=$(kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- sh -c '
  mkdir -p "$1" && cd "$1" || exit 1
  if [ -e zero.log ]; then echo "$1: turn 0 started" >&2; cat start_commit; exit; fi
  echo "$4" >start_commit
  setsid nohup python3 -m nexus_compiler compiler-bench zero --root "$1" \
    --start-root "$2" --budget-gpu-hours "$3" --commit "$4" --task "$2/task.json" ${5:+--lock "$5"} >zero.log 2>&1 </dev/null &
  echo "$4"
' sh "$ROOT" "$START" "$BUDGET" "$HC" ${LOCK:+"$LOCK"}) || fail "could not start turn 0 on $CLUSTER"
printf '%s' "$COMMIT" | grep -Eqx '[0-9a-f]{40}' || fail "the pod returned no start commit for $ROOT: \"$COMMIT\""
[ -n "$PUSHED" ] || git -C "$FORK" update-ref "$REF" "$COMMIT"
git -C "$FORK" worktree prune
git -C "$FORK" worktree add -B "$A" "$D" "$REF"
printf '{"root":"%s","issue":%s,"budget_gpu_hours":%s,"start_commit":"%s","cluster":"%s","context":"%s","namespace":"%s","chip":"%s"}\n' \
  "$ROOT" "$N" "$BUDGET" "$COMMIT" "$CLUSTER" "$CTX" "$NS" "$HW" >"$D/.compiler-bench.json"
echo .compiler-bench.json >>"$(git -C "$D" rev-parse --path-format=absolute --git-path info/exclude)"
echo "prepare: issue #$N, $HW on $CLUSTER, start $COMMIT, root $ROOT (turn 0 running)"
