set -eu
umask 077
edit=${DSH_SUPERAGENT_CADENCE:-}
M=$DSH_SUPERAGENT_DIR/.compiler-bench.json
[ -f "$M" ] || exit 0
ROOT=$(jq -r .root "$M") I=${DSH_SUPERAGENT_CLUSTERS:-$HOME/.kube/clusters.json} TK=${DSH_SUPERAGENT_TICKET:-}
[ -f "$I" ] || exit 0
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters}
T=$(mktemp -d "${TMPDIR:-/tmp}/page.XXXXXX"); trap 'rm -rf "$T"' EXIT
C="${XDG_STATE_HOME:-$HOME/.local/state}/supercompiler/page/$(printf %s "$TK|$ROOT" | cksum | cut -d' ' -f1).json"
jq -e --arg t "$TK" --arg r "$ROOT" 'type=="object" and .ticket==$t and .root==$r' "$C" >/dev/null 2>&1 && cp "$C" "$T/cache" || echo '{}' >"$T/cache"
TAB=$(printf '\t')
jq -r --arg n "$edit" 'if $n!="" then [.[]|select(.name==$n)]|select(length==1 and .[0].state=="connected") else . end|
  .[]|[.name,.state,.context,.namespace]|@tsv' "$I" >"$T/index"
[ -s "$T/index" ] || exit 0
LIMIT='$t = shift; $p = fork // die; exec @ARGV unless $p; $f = 0; $SIG{ALRM} = sub { $f = 1; kill KILL => $p }; alarm $t; waitpid $p, 0; exit($f ? 124 : $? != 0)'
set -- page --root "$ROOT"
if [ -n "$edit" ]; then
  [ "$ROOT" = "/data/sc-run/supercompiler/$DSH_SUPERAGENT_NAME" ] || exit 1
  set -- null-check-cadence --root "$ROOT" "$CADENCE_PAYLOAD" "$CADENCE_PROOF"
fi
n=0
while IFS=$TAB read -r name state context namespace; do
  n=$((n + 1))
  [ "$state" = connected ] || continue
  { if perl -e "$LIMIT" 60 kubectl exec --context "$context" -n "$namespace" nexus-compiler -- \
      python3 -m nexus_compiler compiler-bench "$@" </dev/null >"$T/$n.out" 2>"$T/$n.err"; then r=0; else r=$?; fi; echo "$r" >"$T/$n.rc"; } &
  if [ -n "$edit" ]; then wait; [ "$(cat "$T/$n.rc")" = 0 ] && cat "$T/$n.out"; exit; fi
done <"$T/index"
wait
n=0; : >"$T/rows"
while IFS=$TAB read -r name state context namespace; do
  n=$((n + 1)); out=$T/$n.out err=$T/$n.err r=$(cat "$T/$n.rc" 2>/dev/null || :)
  if [ "$state" = connected ] && [ "$r" = 0 ] && jq -e 'def text:type=="string" and length>0; (.title|text) and (.html|text) and (.data.clusters|type=="array") and (.data.clusters[0].facts|type=="object")' "$out" >/dev/null 2>&1; then
    jq -c --arg name "$name" '{$name,state:"connected",error:null,facts:.data.clusters[0].facts}' "$out" >>"$T/rows"
    if [ ! -s "$T/html" ]; then jq -jr '.title' "$out" >"$T/title"; jq -jr '.html' "$out" >"$T/html"; fi
  else
    jq -c --arg name "$name" '[.clusters[]? | select(.name == $name) | .facts // empty][0] // null' "$T/cache" >"$T/$n.facts"
    if [ "$state" = connected ]; then
      if [ "$r" = 124 ]; then why='No answer within a minute.'
      elif grep -qiE 'Unable to connect to the server|connection refused|no route to host|i/o timeout|TLS handshake timeout' "$err"; then why='Could not reach the cluster.'
      elif grep -qiE 'Unauthorized|Forbidden' "$err"; then why='The cluster refused access.'
      elif [ "$r" = 0 ]; then why='The compiler returned no valid page.'
      else why='The cluster command failed.'
      fi
      state=unavailable
    else why="The cluster index says its state is $state."
    fi
    jq -nc --arg name "$name" --arg state "$state" --arg error "$why" --slurpfile f "$T/$n.facts" \
      '{$name,$state,$error,facts:$f[0]}' >>"$T/rows"
  fi
done <"$T/index"
if [ ! -s "$T/html" ]; then
  jq -jr '.title // empty' "$T/cache" >"$T/title"
  jq -jr '.html // empty' "$T/cache" >"$T/html"
fi
[ -s "$T/html" ] || exit 0
title=$(cat "$T/title"); [ -n "$title" ] || title=Compiler
jq -s '.' "$T/rows" >"$T/clusters"
mkdir -p "${C%/*}"
jq -nc --arg title "$title" --arg ticket "$TK" --arg root "$ROOT" --rawfile html "$T/html" --slurpfile clusters "$T/clusters" \
  '{$title,$html,$ticket,$root,clusters:($clusters[0]|map({name,facts}))}' >"$T/cache.new" && mv "$T/cache.new" "$C"
jq -nc --arg title "$title" --rawfile html "$T/html" --slurpfile clusters "$T/clusters" \
  '{$title,$html,data:{connect_help:"Connect it in Settings → Access → Clusters.",clusters:$clusters[0]}}'
