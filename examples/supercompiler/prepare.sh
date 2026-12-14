set -eu
fail() { echo "prepare: $*" >&2; exit 1; }
G() { git -C "${SC_FORK_CLONE:-$HOME/worktrees/sglang-fork}" "$@"; }
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters}
I=${DSH_SUPERAGENT_CLUSTERS:-$HOME/.kube/clusters.json}
N=${DSH_SUPERAGENT_GITHUB_NUMBER:-} D=$DSH_SUPERAGENT_DIR A=agent/$DSH_SUPERAGENT_NAME R=$DSH_SUPERAGENT_GITHUB_REPOSITORY
[ -n "$N" ] || fail "no GitHub issue"
J=$(gh issue view "$N" -R "$R" --json body) || fail "cannot read issue #$N"
S=$(printf %s "$J" | jq -j .body | sha256sum)
IN=$(printf %s "$J" | jq -c --slurpfile x "$I" --arg r "$R" --argjson n "$N" --arg s "${S%% *}" '
def e(m): "prepare: #\($n): \(m)\n"|halt_error(1);
def f(h;k): [("\n"+.body|gsub("\r";""))|splits("\n### ")|select(startswith(h+"\n"))|.[h|length:]|splits("\n")|gsub("^\\s+|\\s+$";"")|
  select(.>"" and .!="_No response_")]|if length>k then e("\"\(h)\" has too many lines") end;
def c(h;p;m): f(h;1)[0]//""|if test("^"+p+"$")|not then e("\"\(h)\" must be \(m)") end;
c("Hardware";"[a-z0-9._-]+";"a lowercase chip") as $h|c("Cluster";"[a-z0-9._-]*";"lowercase") as $l|
{schema:"nexus-compiler/session-inputs/v1",issue:{repository:$r,number:$n,body_sha256:$s},launch:c("Launch command";".+";"given"),
traffic:(f("Traffic";2)|join(" ")|capture("^url: (?<url>https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9_.~%+=,/-]*)?) sha256: (?<sha256>[0-9a-f]{64})$")
  //e("\"Traffic\" must be url: https://<plain URL>, sha256: <64 hex>")),hardware:$h,
gpus:(c("GPUs";"[1-9][0-9]*";"above 0")|tonumber),
budget_gpu_hours:(c("GPU-hour budget";"([1-9][0-9]*([.][0-9]+)?|0[.][0-9]*[1-9][0-9]*)";"above 0")|tonumber),
budget_tokens:((c("Token budget";"(input [1-9][0-9]* / output [1-9][0-9]*)?";"input N / output M, or empty for no limit")|select(.>"")|[scan("[0-9]+")|tonumber]|{input:.[0],output:.[1]})//null),
engine_commit:(c("Engine commit";"([0-9a-f]{40})?";"40 hex")|select(.>"")//null),lock:c("Lock";"[A-Za-z0-9_./-]*";"a plain path"),
at:($x[0]|map(select(.state=="connected")) as $k|first($k[]|select(any(.chips[];.==$h) and ($l==""or .name==$l)))//e("no connected \"Cluster\"\(" "+$l|rtrimstr(" ")) has the \"Hardware\" \($h); connected: \($k|map("\(.name) (\(.chips|join(" ")))")|join(", "))")|
  {cluster:.name,context,namespace}|if any(.[];(strings|test("^[a-z0-9./-]+$"))//false|not) then e("clusters.json: bad entry") end)}+
((c("Concurrency";"([1-9][0-9]*)?";"above 0, or empty when the launch is a published variant")|select(.>"")|{concurrency:tonumber})//{})') || exit 1
g() { printf %s "$IN" | jq "$@"; }
eval "$(g -r '.at+.|@sh "B=\(.budget_gpu_hours) EC=\(.engine_commit//"") LOCK=\(.lock) HW=\(.hardware) CL=\(.cluster) CTX=\(.context) NS=\(.namespace)"')"
REF=refs/dsh-superagent/$DSH_SUPERAGENT_TICKET U=https://github.com/$R.git
G fetch --no-tags "$U" "+${EC:-HEAD}:$REF-start" || fail "no ${EC:-HEAD} on the fork"
HC=$(G rev-parse --verify "$REF-start^{commit}") || fail "no start commit"
P=1
if ! E=$(G fetch --no-tags "$U" "+refs/heads/$A:$REF" 2>&1); then
  case "$E" in *"couldn't find remote ref"*) P= ;; *) fail "Ticket branch: $E" ;; esac
fi
ROOT=/data/sc-run/supercompiler/$DSH_SUPERAGENT_NAME
C=$(g -c 'del(.at,.lock)' | kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- sh -c '
mkdir -p "$1" && cd "$1" || exit 1
if [ -e zero.log ]; then echo "$1: turn 0 started" >&2; else cat >inputs.json && echo "$3" >start_commit || exit 1
setsid nohup python3 -m nexus_compiler compiler-bench zero --root "$1" \
 --inputs "$1/inputs.json" --budget-gpu-hours "$2" --commit "$3" ${4:+--lock "$4"} >zero.log 2>&1 </dev/null & echo $! >pid; fi; cat start_commit
' sh "$ROOT" "$B" "$HC" ${LOCK:+"$LOCK"}) || fail "turn 0 failed on $CL"
printf %s "$C" | grep -Eqx '[0-9a-f]{40}' || fail "pod start commit: $C"
[ -n "$P" ] || G update-ref "$REF" "$C"
G worktree prune
G worktree add -B "$A" "$D" "$REF"
g -c --arg root "$ROOT" --arg start_commit "$C" '.at+$ARGS.named+{issue:.issue.number,budget_gpu_hours,budget_tokens,chip:.hardware,engine_commit}' >"$D/.compiler-bench.json"
echo .compiler-bench.json >>"$(git -C "$D" rev-parse --path-format=absolute --git-path info/exclude)"
echo "prepare: #$N, $HW on $CL, start $C, turn 0 running in $ROOT"
