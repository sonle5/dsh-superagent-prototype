set -eu
# compiler-bench for the Ticket's agent and its subagents (executor.commands, sonle5/nexus-compiler#869): one command of
# compiler-bench in a connected cluster's nexus-compiler pod, at the Ticket's session root, with this call's standard input,
# output and exit status. A submit gives the pod the calling agent's DSH_SESSION_ID and returns once its detached run starts.
# Without --cluster it runs on the cluster .compiler-bench.json records, and `view` prints the page of every connected cluster,
# with the budget pool summed over them on top.
fail() { echo "compiler-bench: $*" >&2; exit 2; }
M=${DSH_SUPERAGENT_DIR:-}/.compiler-bench.json I=${DSH_SUPERAGENT_CLUSTERS:-$HOME/.kube/clusters.json} NAME=
[ -f "$M" ] || fail "no .compiler-bench.json: this shell is of no Ticket with a session"
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters}
[ "${1:-}" != --cluster ] || [ $# -lt 3 ] || { NAME=$2; shift 2; }
case ${1:-} in ''|--cluster) fail "usage: compiler-bench [--cluster NAME] COMMAND [ARGUMENT...]";; esac
eval "$(jq -r '@sh "ROOT=\(.root) CTX=\(.context//"") NS=\(.namespace//"") ON=\(.cluster//"")"' "$M")"
COMMAND=$1; shift

if [ "$COMMAND" = view ] && [ -z "$NAME" ]; then
  # Another session's root (--root) has that session's budget.
  case " $*" in *" --root"*) OF=' of that session';; *) OF=;; esac
  T=$(mktemp -d "${TMPDIR:-/tmp}/compiler-bench.XXXXXX"); trap 'rm -rf "$T"' EXIT
  TAB=$(printf '\t') n=0 pages=0
  jq -r '.[] | [.name, .state, .context, .namespace, (.chips | join(", "))] | @tsv' "$I" >"$T/index"
  # Every page at once, each given up after a minute, so a cluster that hangs keeps back no other's. Perl kills kubectl then,
  # as macOS has no `timeout` and a Go program ignores an alarm.
  LIMIT='$t = shift; $p = fork // die; exec @ARGV unless $p; $SIG{ALRM} = sub { kill KILL => $p }; alarm $t; waitpid $p, 0; exit($? != 0)'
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
        sed -E 's/(([0-9]{1,3}\.){3}[0-9]{1,3}|\[[0-9A-Fa-f:]+\])(:[0-9]+)?/<address>/g; s/ $//' | cut -c1-400)"
      printf '%s\tnot read\n' "$name" >>"$T/spent"
    fi
  done <"$T/index" >"$T/pages"
  # What a cluster not read has spent is unknown, so the rest is the least the pool has.
  awk -F '\t' -v of="$OF" '{ spent += $2; each = each (NR > 1 ? ", " : "") $1 " " $2 } $2 ~ /^not / { unread++ }
    $3 && !seen[$3]++ { budget = budget (budgets++ ? " and " : "") $3 }
    END {
      if (unread == NR) printf "Budget pool%s: no spend was read", of
      else printf "Budget pool%s: %s%.1f", of, unread ? "at least " : "", spent
      if (budgets == 1) printf " of %s GPU-hours spent, %s%.1f left", budget, unread ? "at most " : "", budget - spent
      else if (unread < NR) printf " GPU-hours spent, %s", budgets ? "the pages name budgets of " budget : "the budget not recorded"
      print "; by cluster: " each ". A page\47s own budget line counts its cluster alone."
    }' "$T/spent"
  if [ -n "$ON" ]; then printf 'A command runs on %s, or' "$ON"; else printf 'No turn 0 was started: a command runs'; fi
  echo ' on the cluster that `compiler-bench --cluster NAME COMMAND` names.'
  cat "$T/pages"
  [ "$pages" -gt 0 ]
  exit
fi

NAMES=$(jq -r '[.[].name] | join(", ")' "$I")
at() { eval "$(jq -r --arg name "$NAME" "first(.[] | select($1)) | @sh \"CTX=\(.context) NS=\(.namespace)\"" "$I")"; }
if [ -n "$NAME" ]; then
  CTX=; at '.name == $name'
  [ -n "$CTX" ] || fail "no cluster is named $NAME; there are $NAMES"
elif [ -z "$CTX" ]; then
  # The reference and the help read no session, so any connected cluster answers them.
  case $COMMAND in doc|--help|-h) at '.state == "connected"';; esac
  [ -n "$CTX" ] || fail "no turn 0 was started, so name a cluster: compiler-bench --cluster NAME $COMMAND, NAME one of $NAMES"
fi
case $COMMAND in test|capacity) ;; *) set -- --root "$ROOT" "$@";; esac  # those two take no session root
SUBMIT='S=$1; shift; if [ -n "$S" ]; then NEXUS_COMPILER_SENDER=$S; export NEXUS_COMPILER_SENDER; fi; NEXUS_COMPILER_NO_FOLLOW=1; export NEXUS_COMPILER_NO_FOLLOW; exec "$@"'
if [ "$COMMAND" = submit ]; then exec kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- sh -c "$SUBMIT" sh "${DSH_SESSION_ID:-}" python3 -m nexus_compiler compiler-bench "$COMMAND" "$@"; fi
exec kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- python3 -m nexus_compiler compiler-bench "$COMMAND" "$@"
