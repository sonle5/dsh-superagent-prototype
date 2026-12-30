set -eu
# Each Ticket has one root and one cursor per cluster: time-spent/budget.
M=$DSH_SUPERAGENT_DIR/.compiler-bench.json SINCE=${DSH_SUPERAGENT_WAKE_SINCE:-}
[ -f "$M" ] || { printf 'cursor:%s\n' "${SINCE:+ $SINCE}"; exit 0; }
ROOT=$(jq -r .root "$M")
[ "$ROOT" = "/data/sc-run/supercompiler/$DSH_SUPERAGENT_NAME" ] || { echo 'wake: wrong Ticket root' >&2; exit 1; }
T=$(mktemp -d "${TMPDIR:-/tmp}/wake.XXXXXX") n=0
trap 'rm -rf "$T"' EXIT
[ -n "$SINCE" ] || SINCE='{}'
# Each cluster is given up after a minute, so one that hangs keeps back no other's; compiler-bench.sh says why by perl.
LIMIT='$t = shift; $p = fork // die; exec @ARGV unless $p; $SIG{ALRM} = sub { kill KILL => $p }; alarm $t; waitpid $p, 0; exit($? != 0)'
# In the pod: the spend is put in place whole, as final refuses half of one, and `changes` runs at the lowest priority, beside
# engines that are timed.
POD='S=$1/session/token_spend.json; [ -z "$2" ] || { printf %s "$2" >"$S.new" && mv "$S.new" "$S"; }; '\
'shift 2; exec nice -n 19 python3 -m nexus_compiler compiler-bench changes "$@"'
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters}
jq -r '.[] | [.name, .state, .context, .namespace] | @tsv' "${DSH_SUPERAGENT_CLUSTERS:-$HOME/.kube/clusters.json}" >"$T/index"
while read -r name state context namespace; do
  n=$((n + 1)); : >"$T/$n"
  [ "$state" = connected ] || continue
  at=$(printf %s "$SINCE" | jq -r --arg name "$name" '.[$name] // 0')
  { perl -e "$LIMIT" 60 kubectl exec --context "$context" -n "$namespace" nexus-compiler -- sh -c "$POD" sh "$ROOT" \
      "${DSH_SUPERAGENT_TOKEN_SPEND:-}" --root "$ROOT" --since "$at" </dev/null >"$T/$n" 2>/dev/null || : >"$T/$n"; } &
done <"$T/index"
wait
n=0
while read -r name _; do
  n=$((n + 1)); jq -Rsc --arg name "$name" 'split("\n") | {name: $name, cursor: .[0], changes: .[1:-1]}' "$T/$n"
done <"$T/index" | jq -rs --argjson since "$SINCE" '
  def at: split("-")[0] | tonumber;
  def silent: at + 600;
  def hours: [.[] | split("-")[1] | split("/")[0] | tonumber];
  (map(select(.cursor) | {(.name): .cursor}) | add) as $read
  | if $read then . else "wake: no connected cluster could be read; `compiler-bench view` says why\n" | halt_error(1) end
  # A cluster that was not read keeps its last cursor, so its changes come once it answers, and is told once after ten minutes.
  | (map({(.name): null}) | add + $since + $read | with_entries(select(.value))) as $new
  | ([$since[] | at] | max) as $before | ([$read[] | at] | max) as $now
  | [(.[] | .name as $name | $since[$name] as $last | "- \($name): " + (
        if .cursor | not then select($last and ($last | silent > $before and silent <= $now))
          | "not read since \($last | at | strftime("%H:%M")); `compiler-bench view` says why"
        else (if $before and ($last | not) then "connected since the last look"
              elif $last and ($last | silent) <= $before then "read again" else empty end),
          # On first read recover queued replies, not historical cluster events.
          (.changes[] | select($last or test(" \\[sender=[A-Za-z0-9_.:@-]+\\]$")) | ltrimstr("- ")
            | sub("; compiler-bench (?=where-time --turn [0-9]+ \\[turns\\.jsonl\\]( \\[sender=[A-Za-z0-9_.:@-]+\\])?$)"; "; compiler-bench --cluster \($name) ")) end)),
     # The marks of the budget that several clusters passed together; one alone tells its own.
     (([$new[] | split("/")[1] | select(.) | tonumber] | unique) as $budget | ($new | hours) as $spent
        | select(($budget | length) == 1 and ($spent | map(select(. > 0)) | length) > 1)
        | ($since | hours | add // 0) as $was | ($spent | add) as $is
        | [50, 75, 90, 100] | map(select($was < . * $budget[0] / 100 and $is >= . * $budget[0] / 100)) | select(length > 0)
        | "- all clusters: past \(last)% of the budget: \($is * 10 | round / 10) of \($budget[0]) GPU-hours spent")]
  | "cursor: \($new | tojson)", .[], (select(length > 0) | "The page as it is now: `compiler-bench view`")'
