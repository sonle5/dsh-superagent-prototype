# onenexus-supercompiler profile

This is the Superagent deployment profile for nexus-compiler's agentic compiler runs. A person opens an "agentic compiler" issue on the fork `sonle5/sglang` and assigns it to the agent account. The Ticket's prepare command reads the GPU-hour budget and start root from the issue. It creates the Ticket worktree on the fork (from the Ticket's pushed `agent/<ticket name>` branch, otherwise from the fork's default branch) and starts turn 0, `compiler-bench zero`, in the nexus-compiler pod on the fork's default-branch commit. From there the worker follows the `compiler-bench` skill: it submits one triple per turn (setup image digest, launch command, candidate) and ends with `compiler-bench final`.

The agent reaches the GPUs only through `kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench zero|build|submit|final`, with the kubeconfig `$HOME/.kube/nexus-compiler-agent`. That kubeconfig grants `pods/exec` on `nexus-compiler` and nothing else. No profile file merges anything: the delivery section names no merge CLI, the policy rule forbids merges and auto-merge, and only a person merges on the fork's `main`.

| File | Settings block |
| --- | --- |
| [executor.json](executor.json) | `executor` (set `prepare` from `prepare.sh`, below) |
| [source-github.json](source-github.json) | `source:github` |
| [policy.json](policy.json) | `policy` |
| [prompts.json](prompts.json) | prompts: the default team sections with the compiler text appended, and the `compiler-bench` skill |
| [prepare.sh](prepare.sh) | the Ticket prepare command, at most 4,000 characters |
| [skill-compiler-bench.md](skill-compiler-bench.md) | the source of `skills["compiler-bench"]` in `prompts.json` |

The default rules are replaced by the single `agentic-compiler` rule. Every inferred admission cell is `ignore`, so only an explicit assignment, mention or request from an allow-listed person (`sonle5`) starts work. `assignments` is on, which needs `notifications`. A fine-grained PAT cannot read notifications, so the agent CLI needs a classic token or an OAuth login.

## The issue

The issue template is `.github/ISSUE_TEMPLATE/agentic-compiler.yml` on the fork. `prepare.sh` reads these issue-form headings, using the first non-empty line under each:

- `### GPU-hour budget`: a number above 0, passed to `compiler-bench zero --budget-gpu-hours`;
- `### Start root`: the directory holding `lock.json`, such as `/data/sc-run/start/<task>`, or where turn 0 writes the lock it takes;
- `### Lock` (optional): a built `lock.json` to reuse when the start root has none, passed to `compiler-bench zero --lock` (sonle5/nexus-compiler#525). Turn 0 refuses it, naming the field, unless every input it records is the session's; without it turn 0 runs the lock CPU pass itself. The fork's template needs this optional field for issues to name a lock.
- `### Hardware`: the chip, lowercase, such as `mi350x` or `mi355x`: the paper's "hardware configuration";
- `### Cluster` (optional): a cluster name from the index, used only when its state is `connected` and its `chips` list the Hardware chip; otherwise prepare refuses, naming the field.

Without a Cluster, prepare takes the first `connected` entry whose `chips` list the Hardware chip, in index order; when none does, it refuses and lists the connected clusters with their chips. The index is `DSH_SUPERAGENT_CLUSTERS` (default `$HOME/.kube/clusters.json`), a JSON list of `{name, context, namespace, chips, state, expiresAt}` with `state` one of `connected`, `tunnel-down`, `auth-failed` or `minter-expired`. The kubeconfig is `DSH_SUPERAGENT_KUBECONFIG` (default `$HOME/.kube/clusters`), one merged file with a context per cluster. Every kubectl call, prepare's and the skill's, passes the entry's `--context` and `-n`, and prepare writes `cluster`, `context`, `namespace` and `chip` to `.compiler-bench.json`, so every turn and `final` stay on that cluster.

A missing or invalid field fails the Ticket with a message naming the field. Edit the issue, then retry the Ticket.

Turn 0 outlives prepare's ten minutes, so prepare starts it detached in the pod. Its output goes to `<root>/zero.log`, under `/data/sc-run/supercompiler/<ticket name>`. A retried prepare keeps turn 0's start commit and does not start a second turn 0.

## Applying it on `dsh-superagent-cloud`

Steps marked **user** are for a person; the agent never does them.

Before these steps, the outside pieces must be in place. Each is set up outside this repository:

- the agent account, invited to the fork with push access, and the invitation accepted;
- the fork's issue template, and branch protection on its `main`;
- the Droplet's leaked provider keys, rotated before any route to the model opens;
- the cluster side, from nexus-compiler's `platform/` docs: the route to the cluster, the `nexus-compiler-minter` ServiceAccount (sonle5/nexus-compiler#541), each cluster connected in Settings → Access → Clusters (which writes the `nexus-compiler-agent` kubeconfig for `dsh-sonle5`), and the compiler pod and builder rolled from one nexus-compiler commit that has `compiler-bench build`, `zero --start-commit`, `zero --launch --launch-source` and `resolve` (sonle5/nexus-compiler#513, 75c2ce2 or later). A builder from another commit, or a missing builder Role, fails every `build`, turn 0's included, with only `failed` and a short `log_tail`; check the builder as nexus-compiler's `platform/builder.md` describes.

1. **user**: Create the deployment, for example `person-sonle5-supercompiler`, from Desktop onboarding. Give it its own port, its state directory `/var/lib/dsh-superagent/people/sonle5/deployments/supercompiler`, and repository `sonle5/sglang`. In Settings → Access, sign the agent account's GitHub CLI in with a classic token or OAuth. Note the CLI's name for `source-github.json`.
2. **user** or operator: Clone the fork for the worker as `dsh-sonle5`:

   ```sh
   git clone https://github.com/sonle5/sglang.git /var/lib/dsh-superagent/people/sonle5/worktrees/sglang-fork
   ```

   Set `SC_FORK_CLONE` in the prepare command if the clone lives elsewhere. The agent CLI must also be able to push `agent/*` branches to it.
3. **user**: Check, as `dsh-sonle5`, that the compiler pod this profile calls answers the commands it needs:

   ```sh
   KUBECONFIG=~/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench zero --help | grep -- --start-commit
   KUBECONFIG=~/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench zero --help | grep -- --launch-source
   KUBECONFIG=~/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench build --help
   KUBECONFIG=~/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench resolve --help
   ```

4. Apply the settings through the Management API of the new deployment, as in [006 Deployment](../../docs/006-deployment.md). Run this on the Droplet as the deployment's user, with `port` and `state` set to the deployment's values:

   ```sh
   cd examples/supercompiler
   api=http://127.0.0.1:$port/orchestrator/api
   h=(-H 'x-orchestrator-request: 1' -H "x-dsh-superagent-native: $(tr -d '\n' < $state/native-proxy-token)" -H 'content-type: application/json')
   put() { rev=$(curl -s "${h[@]}" $api/settings | jq "$2"); jq -c --argjson rev "$rev" '{value: ., revision: $rev}' "$3" | curl -s -X PUT "${h[@]}" "$api/settings/$1" -d @-; }
   jq --rawfile prepare prepare.sh '.prepare = $prepare' executor.json > /tmp/executor.json
   put executor '.blocks.executor.revision' /tmp/executor.json
   put policy '.blocks.policy.revision' policy.json
   jq --arg cli "<agent CLI>" '.config.cli = $cli' source-github.json > /tmp/source.json
   put source:github '.sources[] | select(.id == "github") | .revision' /tmp/source.json
   base=$(curl -s "${h[@]}" $api/prompts | jq .current.revision)
   jq -c --argjson base "$base" '{config: ., baseRevision: $base}' prompts.json | curl -s -X PUT "${h[@]}" $api/prompts -d @-
   ```

   Saving the source runs the push check for the agent CLI on `sonle5/sglang`, which fails until the agent account's invitation is accepted. Set `executor.model` to the deployment's provider and model; the file copies the `sglang` deployment's.

5. **user**: Run a first session. Open an agentic compiler issue with a tiny GPU-hour budget and assign it to the agent account. Watch turn 0, one submit and `final` arrive on the issue, then review and merge the resulting pull requests yourself.
