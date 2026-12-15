# onenexus-supercompiler profile

This is the Superagent deployment profile for nexus-compiler's agentic compiler runs. A person opens an "agentic compiler" issue on the fork `sonle5/sglang` and assigns it to the agent account. The Ticket's prepare command reads the session's inputs from the issue alone (sonle5/nexus-compiler#544). It creates the Ticket worktree on the fork (from the Ticket's pushed `agent/<ticket name>` branch, otherwise from the start commit) and starts turn 0, `compiler-bench zero`, in the nexus-compiler pod on the issue's Engine commit, else the fork's default-branch commit. From there the worker follows the `compiler-bench` skill: it submits one triple per turn (setup image digest, launch command, candidate) and ends with `compiler-bench final`.

The agent reaches the GPUs only through `kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench zero|build|submit|final`, with the kubeconfig `$HOME/.kube/nexus-compiler-agent`. That kubeconfig grants `pods/exec` on `nexus-compiler` and nothing else. No profile file merges anything: the delivery section names no merge CLI, the policy rule forbids merges and auto-merge, and only a person merges on the fork's `main`.

| File | Settings block |
| --- | --- |
| [executor.json](executor.json) | `executor` (set `prepare` from `prepare.sh`, `finish` from `finish.sh` and `spend` from `spend.sh`, below) |
| [source-github.json](source-github.json) | `source:github` |
| [policy.json](policy.json) | `policy` |
| [prompts.json](prompts.json) | prompts: the default team sections with the compiler text appended, and the `compiler-bench` skill |
| [prepare.sh](prepare.sh) | the Ticket prepare command, at most 6,000 characters |
| [finish.sh](finish.sh) | the Ticket finish command, at most 4,000 characters |
| [spend.sh](spend.sh) | the Ticket spend command, at most 4,000 characters |
| [skill-compiler-bench.md](skill-compiler-bench.md) | the source of `skills["compiler-bench"]` in `prompts.json` |

The default rules are replaced by the single `agentic-compiler` rule. Every inferred admission cell is `ignore`, so only an explicit assignment, mention or request from an allow-listed person (`sonle5`) starts work. `assignments` is on, which needs `notifications`. A fine-grained PAT cannot read notifications, so the agent CLI needs a classic token or an OAuth login.

## The issue

The issue template is `.github/ISSUE_TEMPLATE/agentic-compiler.yml` on the fork. The issue body is untrusted text. `prepare.sh` reads these issue-form headings; each takes one non-empty line, except Traffic, and a field with more lines is refused:

- `### Launch command`: the baseline's SGLang server command line;
- `### Traffic`: exactly two lines, `url: https://...` (a plain URL: letters, digits and `.-_~%+=,/` only) and `sha256: <64 lowercase hex>`; turn 0 fetches it and refuses on a sha256 mismatch;
- `### GPUs`: a whole number above 0, the session's N (sonle5/nexus-compiler#507), written to the inputs as `gpus`; turn 0 books exactly that many;
- `### GPU-hour budget`: a number above 0, passed to `compiler-bench zero --budget-gpu-hours`;
- `### Concurrency` (optional): a whole number above 0, how many requests the traffic is replayed at at once (InferenceX's CONC), written to the inputs as `concurrency` only when given (sonle5/nexus-compiler#643 G1, G5). Empty, turn 0 takes the published variant's when the launch is one; a launch that is none of them is refused, naming the field;
- `### Token budget` (optional): `input N / output M`, two whole numbers above 0, one for input and one for output tokens as the model proxy meters them (input counts cache reads). prepare writes it to the inputs as `budget_tokens` and to `.compiler-bench.json`, and the final record's S2 holds it as the token budget (sonle5/nexus-compiler#482). `executor.tokenBudget` names `.compiler-bench.json`, so the Ticket's worker and its subagents reach the model only through the Ticket meter, with a key whose limits are this pair (#482 Change 6). Once the spend reaches either, the meter refuses the next call and the Ticket ends. Empty means no limit (#482 ruling 6): prepare writes `budget_tokens: null`, and the Ticket's key has no limit, so the meter refuses none of its calls and still records each one;
- `### Engine commit` (optional): a 40-hex commit on the fork that turn 0 builds; prepare fetches and verifies it. Empty means the fork's default-branch HEAD;
- `### Lock` (optional): a built `lock.json` to reuse when the session root has none, passed to `compiler-bench zero --lock` (sonle5/nexus-compiler#525). Turn 0 refuses it, naming the field, unless every input it records is the session's; without it turn 0 runs the lock CPU pass itself.
- `### Hardware`: the chip, lowercase, such as `mi350x` or `mi355x`: the paper's "hardware configuration";
- `### Cluster` (optional): a cluster name from the index, used only when its state is `connected` and its `chips` list the Hardware chip; otherwise prepare refuses, naming the field.

Without a Cluster, prepare takes the first `connected` entry whose `chips` list the Hardware chip, in index order; when none does, it refuses and lists the connected clusters with their chips. The index is `DSH_SUPERAGENT_CLUSTERS` (default `$HOME/.kube/clusters.json`), a JSON list of `{name, context, namespace, chips, state, expiresAt}` with `state` one of `connected`, `tunnel-down`, `auth-failed` or `minter-expired`. The kubeconfig is `DSH_SUPERAGENT_KUBECONFIG` (default `$HOME/.kube/clusters`), one merged file with a context per cluster. Every kubectl call, prepare's and the skill's, passes the entry's `--context` and `-n`, and prepare writes `cluster`, `context`, `namespace` and `chip` to `.compiler-bench.json`, so every turn and `final` stay on that cluster unless the agent starts another at the same root (sonle5/nexus-compiler#691). Before a `final` on another cluster, the agent sets those three fields to that cluster's, and `spend.sh` and `finish.sh` then act there.

A missing or invalid field fails the Ticket with a message naming the field. Edit the issue, then retry the Ticket.

prepare writes the checked fields to `<root>/inputs.json` in the pod (schema `nexus-compiler/session-inputs/v1`: the issue's repository, number and body sha256, the launch, the traffic, the hardware, the GPUs, the GPU-hour and token budgets, and the engine commit or null) and starts `compiler-bench zero --root <root> --inputs <root>/inputs.json --budget-gpu-hours B --commit <start commit> [--lock L]`. Turn 0 outlives prepare's ten minutes, so prepare starts it detached in the pod. Its output goes to `<root>/zero.log` and its pid to `<root>/pid`, under `/data/sc-run/supercompiler/<ticket name>`. A retried prepare keeps turn 0's start commit and inputs.json and does not start a second turn 0. `.compiler-bench.json` also records `engine_commit` and `budget_tokens`.

## The end of a session

Immediately before its own final, the agent calls `orchestrator_token_spend`, on the skill's line before the final block (sonle5/nexus-compiler#482). The deployment reads the Ticket's spend so far from the model proxy, with the time of that read, and runs `spend.sh`, the executor's spend command, which writes it verbatim to `<root>/session/token_spend.json`. final reads that file once, at its start, and records its tokens as S2's, with the read's time as `tokens_as_of`. The record therefore misses what the agent spends after final starts: posting, `cb test`, marking the engine pull request ready.

`finish.sh` is the executor's finish command (sonle5/nexus-compiler#482). It runs once the Ticket ended, before the Ticket directory is removed. It does nothing when `.compiler-bench.json` is missing, since prepare started no session. When the pod has `<root>/session/final.json` and a comment on the issue names that path, as the agent's post does, the record was posted, and it only posts the Ticket's whole spend in one comment, when the deployment passed it. Otherwise it starts a waiter in a session of its own (Perl's `POSIX::setsid`, since macOS has no `setsid`), which checks the pod every minute and logs to `$XDG_STATE_HOME/supercompiler/<ticket name>.finish.log` (by default under `~/.local/state`):

- while `<root>/pid` is a running `compiler-bench`, turn 0 or the agent's final, it waits;
- once `session/final.json` exists, it posts the record on the issue, at most its first 60,000 characters, unless a comment names its path by then;
- when nothing runs and there is no record, it starts `compiler-bench final --root <root> --ended "<reason>"` detached in the pod, as the agent does, with its pid in `<root>/pid` and its output in `<root>/final.log`; when that final ends without a record, it posts final.log's last 40 lines instead. Before that final it writes the Ticket meter's spend to `<root>/session/token_spend.json`, over any the agent's call wrote, which final reads once, at its start, as the session's token spend. The deployment revoked the Ticket's key and read the spend when the Ticket ended, and passes it as `DSH_SUPERAGENT_TOKEN_SPEND`. With no spend, such as for a Ticket the meter never keyed, final reads the spend the agent's call wrote, with its time, or records the spend as not recorded when there is none.

A comment that names the path counts as the record posted, whoever wrote it. A failed read of the comments counts as not posted, so the record may be posted twice, but never stays unposted for that reason. The waiter posts as the agent account and gives up after 3 days. It passes no `--previous` or `--hand-fix`. If the deployment's service restarts while it waits and stops it, the record stays in the pod, unposted, for a person to post.

## Applying it on `dsh-superagent-cloud`

Steps marked **user** are for a person; the agent never does them.

Before these steps, the outside pieces must be in place. Each is set up outside this repository:

- the agent account, invited to the fork with push access, and the invitation accepted;
- the fork's issue template, and branch protection on its `main`;
- the Droplet's leaked provider keys, rotated before any route to the model opens;
- the cluster side, from nexus-compiler's `platform/` docs: the route to the cluster, the `nexus-compiler-minter` ServiceAccount (sonle5/nexus-compiler#541), each cluster connected in Settings → Access → Clusters (which writes the `nexus-compiler-agent` kubeconfig for `dsh-sonle5`), and the compiler pod and builder rolled from one nexus-compiler commit that has `compiler-bench build`, `zero --start-commit`, `zero --launch --launch-source`, `resolve` (sonle5/nexus-compiler#513, 75c2ce2 or later), `test` (sonle5/nexus-compiler#603) and an engine pool keyed by setup image and launch (sonle5/nexus-compiler#601). A builder from another commit, or a missing builder Role, fails every `build`, turn 0's included, with only `failed` and a short `log_tail`; check the builder as nexus-compiler's `platform/builder.md` describes.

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
   KUBECONFIG=~/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench test --help
   ```

4. Apply the settings through the Management API of the new deployment, as in [006 Deployment](../../docs/006-deployment.md). Run this on the Droplet as the deployment's user, with `port` and `state` set to the deployment's values:

   ```sh
   cd examples/supercompiler
   api=http://127.0.0.1:$port/orchestrator/api
   h=(-H 'x-orchestrator-request: 1' -H "x-dsh-superagent-native: $(tr -d '\n' < $state/native-proxy-token)" -H 'content-type: application/json')
   put() { rev=$(curl -s "${h[@]}" $api/settings | jq "$2"); jq -c --argjson rev "$rev" '{value: ., revision: $rev}' "$3" | curl -s -X PUT "${h[@]}" "$api/settings/$1" -d @-; }
   jq --rawfile prepare prepare.sh --rawfile finish finish.sh --rawfile spend spend.sh '.prepare = $prepare | .finish = $finish | .spend = $spend' executor.json > /tmp/executor.json
   put executor '.blocks.executor.revision' /tmp/executor.json
   put policy '.blocks.policy.revision' policy.json
   jq --arg cli "<agent CLI>" '.config.cli = $cli' source-github.json > /tmp/source.json
   put source:github '.sources[] | select(.id == "github") | .revision' /tmp/source.json
   base=$(curl -s "${h[@]}" $api/prompts | jq .current.revision)
   jq -c --argjson base "$base" '{config: ., baseRevision: $base}' prompts.json | curl -s -X PUT "${h[@]}" $api/prompts -d @-
   ```

   Saving the source runs the push check for the agent CLI on `sonle5/sglang`, which fails until the agent account's invitation is accepted. Set `executor.model` to the deployment's provider and model; the file copies the `sglang` deployment's. That provider must call the person's model proxy: the Ticket meter forwards only to that proxy, and the gateway refuses to key a Ticket for any other provider. The gateway sets the meter up for the first Ticket it keys.

5. **user**: Run a first session. Open an agentic compiler issue with a tiny GPU-hour budget and assign it to the agent account. Watch turn 0, one submit and `final` arrive on the issue, then review and merge the resulting pull requests yourself.
