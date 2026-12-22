set -eu
# compiler-bench for the Ticket's agent and its subagents (executor.commands, sonle5/nexus-compiler#869): one command of
# compiler-bench in a connected cluster's nexus-compiler pod, at the Ticket's session root, with this call's standard input,
# output and exit status. Without --cluster it runs on the cluster .compiler-bench.json records, and `view` prints the page of
# every connected cluster, with the budget pool summed over them on top.
fail() { echo "compiler-bench: $*" >&2; exit 2; }
M=${DSH_SUPERAGENT_DIR:-}/.compiler-bench.json I=${DSH_SUPERAGENT_CLUSTERS:-$HOME/.kube/clusters.json} NAME=
[ -f "$M" ] || fail "no .compiler-bench.json: this shell is of no Ticket with a session"
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters}
[ "${1:-}" != --cluster ] || [ $# -lt 3 ] || { NAME=$2; shift 2; }
case ${1:-} in ''|--cluster) fail "usage: compiler-bench [--cluster NAME] COMMAND [ARGUMENT...]";; esac
eval "$(jq -r '@sh "ROOT=\(.root) AT=\(if .context then "\(.context) \(.namespace)" else "" end) ON=\(.cluster//"")"' "$M")"
COMMAND=$1; shift

if [ "$COMMAND" = view ] && [ -z "$NAME" ]; then
  T=$(mktemp -d "${TMPDIR:-/tmp}/compiler-bench.XXXXXX"); trap 'rm -rf "$T"' EXIT
  TAB=$(printf '\t') n=0 pages=0
  jq -r '.[] | [.name, .state, .context, .namespace, (.chips | join(", "))] | @tsv' "$I" >"$T/index"
  # Every page at once, each given up after a minute, so a cluster that hangs keeps back no other's. Perl kills kubectl then,
  # as macOS has no `timeout` and a Go program ignores an alarm.
  LIMIT='$t = shift; $p = fork // die; exec @ARGV unless $p; $SIG{ALRM} = sub { kill TERM => $p }; alarm $t; waitpid $p, 0; exit($? != 0)'
  while IFS=$TAB read -r name state context namespace _; do
    n=$((n + 1))
    [ "$state" = connected ] || { echo "$state" >"$T/$n.why"; continue; }
    { perl -e "$LIMIT" 60 kubectl exec --context "$context" -n "$namespace" nexus-compiler -- python3 -m nexus_compiler \
        compiler-bench view --root "$ROOT" "$@" </dev/null >"$T/$n" 2>"$T/$n.why" && mv "$T/$n" "$T/$n.page" ||
      [ -s "$T/$n.why" ] || echo "no answer within a minute" >"$T/$n.why"; } &
  done <"$T/index"
  wait
  n=0
  while IFS=$TAB read -r name state context namespace chips; do
    n=$((n + 1))
    printf '\n===== %s (%s)\n' "$name" "$chips"
    if [ -f "$T/$n.page" ]; then
      pages=$((pages + 1))
      cat "$T/$n.page"
      awk -v name="$name" 'NR == 1 && /no session is here/ { said = "no session" } !said && /^- Budget: / { said = $3 "\t" ($5 + 0) }
        END { print name "\t" (said ? said : "not found on its page") }' "$T/$n.page" >>"$T/spent"
    else
      # kubectl's last line only repeats the exit status, and an error may hold a machine's address.
      printf 'Not read: %s\n' "$(grep -v '^command terminated' "$T/$n.why" | tail -n 2 | tr '\n' ' ' |
        sed -E 's/([0-9]{1,3}\.){3}[0-9]{1,3}(:[0-9]+)?/<address>/g; s/ $//' | cut -c1-400)"
      printf '%s\tnot read\n' "$name" >>"$T/spent"
    fi
  done <"$T/index" >"$T/pages"
  awk -F '\t' '{ spent += $2; if ($3 > budget) budget = $3; each = each (NR > 1 ? ", " : "") $1 " " $2 }
    END {
      if (budget) printf "Budget pool: %.1f of %s GPU-hours spent, %.1f left", spent, budget, budget - spent
      else printf "Budget pool: %.1f GPU-hours spent, the budget not recorded", spent
      print "; by cluster: " each ". A page\47s own budget line counts its cluster alone."
    }' "$T/spent"
  if [ -n "$ON" ]; then printf 'A command runs on %s, or' "$ON"; else printf 'No turn 0 was started: a command runs'; fi
  echo ' on the cluster that `compiler-bench --cluster NAME COMMAND` names.'
  cat "$T/pages"
  [ "$pages" -gt 0 ]
  exit
fi

NAMES=$(jq -r '[.[].name] | join(", ")' "$I")
if [ -n "$NAME" ]; then
  AT=$(jq -r --arg name "$NAME" '.[] | select(.name == $name) | "\(.context) \(.namespace)"' "$I")
  [ -n "$AT" ] || fail "no cluster is named $NAME; there are $NAMES"
elif [ -z "$AT" ]; then
  # The reference and the help read no session, so any connected cluster answers them.
  case $COMMAND in doc|--help|-h) AT=$(jq -r 'first(.[] | select(.state == "connected") | "\(.context) \(.namespace)")' "$I");; esac
fi
[ -n "$AT" ] || fail "no turn 0 was started, so name a cluster: compiler-bench --cluster NAME $COMMAND, NAME one of $NAMES"
case $COMMAND in test|capacity) ;; *) set -- --root "$ROOT" "$@";; esac  # those two take no session root
exec kubectl exec -i --context "${AT% *}" -n "${AT#* }" nexus-compiler -- python3 -m nexus_compiler compiler-bench "$COMMAND" "$@"
