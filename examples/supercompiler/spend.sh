set -eu
# The agent asked for its token spend so far, right before its final (executor.spend, orchestrator_token_spend,
# sonle5/nexus-compiler#482): write the Ticket meter's spend, DSH_SUPERAGENT_TOKEN_SPEND as the deployment read it from the
# model proxy with its asOf, verbatim to session/token_spend.json, which final reads once, at its start, for S2's tokens.
M=$DSH_SUPERAGENT_DIR/.compiler-bench.json
[ -f "$M" ] || { echo "spend: no .compiler-bench.json: prepare started no session" >&2; exit 1; }
eval "$(jq -r '@sh "ROOT=\(.root) CTX=\(.context//"") NS=\(.namespace//"")"' "$M")"
[ -n "$CTX" ] && [ -n "$NS" ] || { echo "spend: .compiler-bench.json names no cluster: no turn 0 was started" >&2; exit 1; }
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters}
printf %s "$DSH_SUPERAGENT_TOKEN_SPEND" | kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- \
  sh -c 'mkdir -p "$1/session" && cat >"$1/session/token_spend.json"' sh "$ROOT"
echo "spend: wrote $ROOT/session/token_spend.json"
