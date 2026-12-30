set -eu
M=$DSH_SUPERAGENT_DIR/.compiler-bench.json
[ -f "$M" ] || { echo "finish: no .compiler-bench.json: prepare started no session"; exit 0; }
ROOT=/data/sc-run/supercompiler/$DSH_SUPERAGENT_NAME
N=$(jq -er --arg r "$ROOT" 'select(.root==$r)|.issue.number' "$M")
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters} INDEX=${DSH_SUPERAGENT_CLUSTERS:-$HOME/.kube/clusters.json}
export R=$DSH_SUPERAGENT_GITHUB_REPOSITORY ROOT N SPEND=${DSH_SUPERAGENT_TOKEN_SPEND:-}
W=$(cat <<'EOF'
NL='
'
END=$(($(date +%s) + 345600))
again() { sleep 60; [ "$(date +%s)" -lt "$END" ] || { echo "finish: given up after 4 days" >&2; exit 1; }; }
LIMIT='$t=shift; $p=fork // die; exec @ARGV unless $p; $SIG{ALRM}=sub { kill KILL => $p }; alarm $t; waitpid $p,0; exit($?!=0)'
pod() {
  t=$1 s=$2; shift 2
  out=$(perl -e "$LIMIT" "$t" kubectl exec --context "$CTX" -n "$NS" nexus-compiler -- \
    sh -c "{ $s; } 2>&1; printf '\nexit %s\n' \$?" sh "$ROOT" "$@" </dev/null) || :
  rc=bad
  case ${out##*"$NL"} in ("exit "*) r=${out##*"exit "}; case $r in (''|*[!0-9]*) ;; (*) rc=$r;; esac;; esac
  [ "$rc" = 0 ]
}
complete() { [ "$rc" != bad ]; }
bench() { t=$1; shift; pod "$t" 'r=$1; shift; python3 -m nexus_compiler compiler-bench "$@" --root "$r"' "$@"; }
said() { printf %s "$out" | jq -Rrne "first(inputs|fromjson?|objects)|$1"; }
probe() {
  bench 600 stop zero; complete || return 1
  while bench 60 snapshot; do
    target=$(said 'select(.usage|has("budget_gpu_hours"))|if .final_available then "recorded" elif .usage.budget_gpu_hours then "" else "absent" end') || return 1
    [ -z "$target" ] || return 0
    missing=retry
    bench 60 status && target=$(said 'select(has("baseline"))|.final_target.state') || return 1
    part=$(said '[.baseline//{}|to_entries[]|select(.value.state=="running" and (.value.job|startswith("final-")|not))|.key][0]//""') || return 1
    [ -n "$part" ] || return 0
    bench 600 stop "$part" || return 1
  done
  return 1
}
release() {
  if [ "$1" = missing ]; then
    until probe; do again; done
    case $target in (absent|live) return;; esac
  fi
  until bench 60 booking && [ "$(said '.bookings == [] and .fault == null')" = true ]; do
    for gpus in $(said '.bookings[].gpus | join(",")' 2>/dev/null || :); do bench 3600 booking --release "$gpus" || :; done
    again
  done
}
comment() { until printf '%s\n' "$1" | gh issue comment "$N" -R "$R" --body-file -; do again; done; }

looks=0 known='[]'
while :; do
  looks=$((looks+1))
  all=$(jq -r '.[]|[.name,.context,.namespace,.state]|@tsv' "$INDEX" | while read -r name CTX NS link; do
    missing=missing
    probe || target=$missing
    export name CTX NS link target
    printf %s "$out" | jq -Rnc '($ENV|{name,CTX,NS,link,state:.target})+
      (first(inputs|fromjson?|objects|{turn0,net:.final_target.net_gain_pct})//{})'
  done)
  rows() { printf %s "$all" | jq -rs "$@"; }
  seen=$(rows -c '[.[]|select(.state!="missing" and .state!="absent")|.name]|unique')
  known=$(printf '%s\n' "$known" "$seen" | jq -cs 'add|unique')
  if [ "$known" = "$seen" ] && rows -e --argjson n "$looks" --argjson s "$seen" 'length>0 and all(.state!="retry") and
    (all(.state!="missing") or ($n>=10 and $s!=[]))' >/dev/null; then break; fi
  again
done
rows '.[]|select(.state=="missing")|"\(.name): not read (\(.link))"' >&2
pick=$(rows -e 'map(select(.state!="absent" and .state!="missing")) |
  map(select(.state!="active")) as $p |
  if length==0 then "MODE=none" elif ($p|length)>1 then "NAME= MODE=conflict"
  else ($p[0]//max_by([.net,.turn0])) | @sh "NAME=\(.name) CTX=\(.CTX) NS=\(.NS) MODE=\(.state)" end') || exit 1
eval "$pick"
[ "$MODE" != none ] || { echo 'finish: no cluster has the session: no turn 0 recorded its inputs'; exit; }
eval "$(rows --arg home "$NAME" '.[]|select(.name!=$home and .state!="absent" and .state!="live")|@sh "{ CTX=\(.CTX) NS=\(.NS); release \(.state); } &"')"
[ "$MODE" != conflict ] || { echo 'finish: conflicting finals' >&2; wait; exit 1; }
if [ "$MODE" != recorded ]; then
  [ -z "$SPEND" ] || until pod 60 'f=$1/session/token_spend.json; printf %s "$2" >"$f.end" && mv "$f.end" "$f"' "$SPEND"; do again; done
  while :; do
    if [ "$MODE" != live ]; then
      bench 3600 final --unattended --ended 'Ticket ended without a final record'
      case "$rc:$out" in
        (0:*|*"runs detached"*|*"runs or waits"*|*"follow final reads it back"*) ;;
        (*) again; continue;;
      esac
    fi
    until bench 3600 follow final || complete; do again; done
    log=$out
    if [ "$MODE" = live ] && [ "$rc" != 0 ]; then MODE=retry; continue; fi
    case $out in (*"no submit"*"final final"*) MODE=retry; again; continue;; esac
    break
  done
fi
release &
p="\`$ROOT/session/final.json\`:"
h="Ticket ended. Final on $NAME: $p" a="The final record, $p S6"
if [ "$MODE" = recorded ] && gh api --paginate "repos/$R/issues/$N/comments" --jq ".[].body" | grep -Fxq -e "$h" -e "$a passed" -e "$a failed"; then
  [ -z "$SPEND" ] || comment "$(printf %s "$SPEND" | jq -r '"The Ticket ended. The model proxy metered \(.inputTokens) input and \(.outputTokens) output tokens for it in all, as of \(.asOf); the final record holds the spend up to its own time. Posted by the deployment\u0027s finish command."')"
else
  until bench 60 snapshot && final=$(said '.final // "none"'); do again; done
  if [ "$final" != none ]; then
    comment "$h$NL$NL\`\`\`json$NL$final$NL\`\`\`"
  else
    comment "\`compiler-bench final\` on $NAME, run by the deployment's finish command after the Ticket ended, wrote no record. The end of its log:$NL$NL\`\`\`$NL$(printf %s "$log" | tail -40 | sed -E 's/(([0-9]{1,3}\.){3}[0-9]{1,3}|\[[0-9A-Fa-f:]+\])(:[0-9]+)?/<address>/g')$NL\`\`\`"
  fi
fi
wait
EOF
)
L=${XDG_STATE_HOME:-$HOME/.local/state}/supercompiler/$DSH_SUPERAGENT_NAME.finish.log
mkdir -p "${L%/*}"
perl -MPOSIX -e 'setsid; exec @ARGV' sh -c "$W" >"$L" 2>&1 </dev/null &
echo "finish: a detached waiter posts what #$N's final recorded and gives back its GPUs, logging to $L"
