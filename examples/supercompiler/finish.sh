set -eu
# The Ticket ended (executor.finish, sonle5/nexus-compiler#482): post the final record, running final when there is none.
M=$DSH_SUPERAGENT_DIR/.compiler-bench.json
[ -f "$M" ] || { echo "finish: no .compiler-bench.json: prepare started no session"; exit 0; }
eval "$(jq -r '@sh "ROOT=\(.root) CTX=\(.context//"") NS=\(.namespace//"") N=\(.issue)"' "$M")"
[ -n "$CTX" ] && [ -n "$NS" ] || { echo "finish: .compiler-bench.json names no cluster: no turn 0 was started"; exit 0; }
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters} R=$DSH_SUPERAGENT_GITHUB_REPOSITORY ROOT CTX NS N
# In the pod: done once final wrote its record, running while turn 0's or final's pid is compiler-bench, else idle; a running
# final's pause ends, as no agent answers now (#787).
export LOOK='cd "$1" || exit 1; if [ -e session/final.json ]; then echo done
elif grep -qs compiler-bench "/proc/$(cat pid 2>/dev/null)/cmdline"; then
python3 -m nexus_compiler compiler-bench final-answer --root . --end >/dev/null 2>&1; echo running; else echo idle; fi'
# Posted once a comment on the issue names the record's path, as the agent's post and the waiter's do; a failed read is not.
export POSTED='gh api --paginate "repos/$R/issues/$N/comments" --jq ".[].body" | grep -qF "$ROOT/session/final.json"'
S=$(kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- sh -c "$LOOK" sh "$ROOT") || S="no answer"
# A posted record holds the spend final read at its start; the Ticket-end total, with what the agent spent after, follows it.
[ "$S" != done ] || ! sh -c "$POSTED" || { echo "finish: #$N names $ROOT/session/final.json"; [ -z "${DSH_SUPERAGENT_TOKEN_SPEND:-}" ] ||
  printf %s "$DSH_SUPERAGENT_TOKEN_SPEND" | jq -r '"The Ticket ended. The model proxy metered \(.inputTokens) input and \(.outputTokens) output tokens for it in all, as of \(.asOf); the final record holds the spend as of its start (sonle5/nexus-compiler#482). Posted by the deployment\u0027s finish command."' |
  gh issue comment "$N" -R "$R" --body-file -; exit 0; }
# Final runs for hours, so a detached waiter lets a running turn 0 or final end, runs final (--no-pause) unless one wrote
# the record, and posts it or final.log's tail. Before its final it writes the Ticket meter's spend (#482 Change 6) to
# session/token_spend.json, which final reads once, at its start.
W=$(cat <<'EOF'
pod() { s=$1; shift; kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- sh -c "$s" sh "$ROOT" "$@"; }
post() { { printf '%s\n\n```%s\n' "$1" "$2"; pod "$3"; printf '\n```\n'; } | gh issue comment "$N" -R "$R" --body-file -; }
ran=
for _ in $(seq 4320); do
  case $(pod "$LOOK" || echo "no answer") in
  (done) sh -c "$POSTED" || post "The record of \`compiler-bench final\`, \`$ROOT/session/final.json\`, posted by the deployment's finish command because the Ticket ended with none posted (sonle5/nexus-compiler#482):" json 'head -c 60000 "$1/session/final.json"'; exit;;
  (idle) if [ -n "$ran" ]; then post "\`compiler-bench final\`, run by the deployment's finish command after the Ticket ended (sonle5/nexus-compiler#482), wrote no record. The end of \`$ROOT/final.log\`:" '' 'tail -n 40 "$1/final.log"'; exit 1; fi
    { [ -z "${DSH_SUPERAGENT_TOKEN_SPEND:-}" ] || printf %s "$DSH_SUPERAGENT_TOKEN_SPEND" | pod 'mkdir -p "$1/session" && cat >"$1/session/token_spend.json"'; } &&
    pod 'cd "$1" && { setsid nohup python3 -m nexus_compiler compiler-bench final --root "$1" --no-pause --ended "$2" >final.log 2>&1 </dev/null & echo $! >pid; }' \
      "the Ticket ended with no final record; the deployment's finish command ran final (sonle5/nexus-compiler#482)" && ran=1;;
  esac
  sleep 60
done
echo "finish: no record after 3 days" >&2; exit 1
EOF
)
L=${XDG_STATE_HOME:-$HOME/.local/state}/supercompiler/$DSH_SUPERAGENT_NAME.finish.log
mkdir -p "${L%/*}"
perl -MPOSIX -e 'setsid; exec @ARGV' sh -c "$W" >"$L" 2>&1 </dev/null &
echo "finish: #$N has no final record posted ($S); a detached waiter posts it, logging to $L"
