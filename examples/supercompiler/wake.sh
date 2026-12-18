set -eu
# The Ticket's wake check (executor.wake, sonle5/dsh-superagent-prototype#224): one line of what `compiler-bench status`, which
# books nothing, reads of the work the agent waits on. The executor wakes a worker reported waiting when the line reads
# otherwise than at its first read after that report; a failed read wakes nothing.
M=$DSH_SUPERAGENT_DIR/.compiler-bench.json
[ -f "$M" ] || { echo "wake: no .compiler-bench.json: prepare started no session"; exit 0; }
eval "$(jq -r '@sh "ROOT=\(.root) CTX=\(.context//"") NS=\(.namespace//"")"' "$M")"
[ -n "$CTX" ] && [ -n "$NS" ] || { echo "wake: .compiler-bench.json names no cluster: no turn 0 was started"; exit 0; }
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters}
S=$(kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- python3 -m nexus_compiler compiler-bench status --root "$ROOT")
# Each block's status and, once it ended, the turns it judged; turn 0, its failed step, its rest and its points; whether the
# session's booking is held; the final's reservation held now, with its status and window; and the final's pause for your keep
# or redo of each run, with its status, when it opened and when it ends (sonle5/nexus-compiler#787), so a paused final wakes you
# at the next read. Nothing that moves by itself, such as the spend, the idle GPU-hours or other workloads' claims, is in the line.
L=$(printf %s "$S" | jq -ec '{blocks: [.blocks[] | {id, status} + (if .outcome then {judged: .outcome.judged} else {} end)],
  turn0, turn0_failed: [.turn0_steps.steps[]? | select(.state == "failed") | .step], rest: .rest.status, points: .points.status,
  booking: (.booking != null), final: (.final | if . then {id, status, start, end} else null end),
  final_pause: (.final_pause | if . then {status, opened, until} else null end)}')
echo "compiler-bench status: $L"
