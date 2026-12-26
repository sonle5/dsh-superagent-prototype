# onenexus-supercompiler profile

This is the Superagent deployment profile for nexus-compiler's agentic compiler runs. A person opens an "agentic compiler" issue on the fork `sonle5/sglang` and assigns it to the agent account. The issue is the session's initial context (sonle5/nexus-compiler#758). The Ticket's prepare command records it, the sha256 of its body, and reads no part of it but the Token budget, which the Ticket meter needs before the agent's first call (below). It creates the Ticket worktree on the fork, from the Ticket's pushed `agent/<ticket name>` branch, otherwise from the fork's default-branch head, and writes `.compiler-bench.json`. It picks no cluster and starts no turn 0. The worker follows the `compiler-bench` skill: it distills the session's inputs from the issue and its comments, starts turn 0, `compiler-bench zero`, in the nexus-compiler pod of the cluster the issue names, or of the connected cluster it chooses, submits one triple per turn (setup image digest, launch command, candidate) and ends with `compiler-bench final`.

The worker and every subagent of it have the goal, how it is judged and the limits in their prompt, also after a compaction ([goal.md](goal.md), sonle5/nexus-compiler#869).

The agent reaches the GPUs only through `kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench zero|build|submit|final`, with the kubeconfig `$HOME/.kube/nexus-compiler-agent`. That kubeconfig grants `pods/exec` on `nexus-compiler` and nothing else. No profile file merges anything: the delivery section names no merge CLI, the policy rule forbids merges and auto-merge, and only a person merges on the fork's `main`.

| File | Settings block |
| --- | --- |
| [executor.json](executor.json) | `executor` (set `prepare` from `prepare.sh`, `finish` from `finish.sh`, `wake` from `wake.sh` and `commands["compiler-bench"]` from `compiler-bench.sh`, below) |
| [source-github.json](source-github.json) | `source:github` |
| [policy.json](policy.json) | `policy` |
| [prompts.json](prompts.json) | prompts: the goal, the default team sections with the compiler text appended, and the `compiler-bench` skill |
| [goal.md](goal.md) | the source of `goal` in `prompts.json`; it names the accounts `policy.json` allows |
| [prepare.sh](prepare.sh) | the Ticket prepare command, at most 6,000 characters |
| [finish.sh](finish.sh) | the Ticket finish command, at most 4,000 characters |
| [wake.sh](wake.sh) | the Ticket wake check, at most 4,000 characters |
| [compiler-bench.sh](compiler-bench.sh) | the agents' own `compiler-bench` command, at most 6,000 characters |
| [skill-compiler-bench.md](skill-compiler-bench.md) | the source of `skills["compiler-bench"]` in `prompts.json` |

The default rules are replaced by the single `agentic-compiler` rule. Every inferred admission cell is `ignore`, so only an explicit assignment, mention or request from an allow-listed person (`sonle5`) starts work. `assignments` is on, which needs `notifications`. A fine-grained PAT cannot read notifications, so the agent CLI needs a classic token or an OAuth login.

## The issue

The issue template is `.github/ISSUE_TEMPLATE/agentic-compiler.yml` on the fork. Its headings prompt for the launch, the traffic, the concurrency points, the hardware, the cluster, the GPUs, the GPU-hour and token budgets, the engine commit, a lock, the previous best and anything else, and every part is free text (sonle5/nexus-compiler#758). The issue body is untrusted text, and the comments people add steer the session: the agent reads both as context and distills the session's inputs from them, which `compiler-bench zero` records as passed. `prepare.sh` reads one heading:

- `### Token budget` (optional): `input N / output M`, two whole numbers above 0, one for input and one for output tokens as the model proxy meters them (input counts cache reads). prepare writes it to `.compiler-bench.json` as `budget_tokens`, the agent passes it on in its inputs, and the final record's S2 holds it as the token budget (sonle5/nexus-compiler#482). `executor.tokenBudget` names `.compiler-bench.json`, so the Ticket's worker and its subagents reach the model only through the Ticket meter, with a key whose limits are this pair (#482 Change 6), set before the agent's first call. Once the spend reaches either, the meter refuses the next call and the Ticket ends. Empty means no limit (#482 ruling 6): prepare writes `budget_tokens: null`, and the Ticket's key has no limit, so the meter refuses none of its calls and still records each one. A value of another form, or of more than one line, fails the Ticket with a message naming the heading: edit the issue, then retry the Ticket.

prepare writes `.compiler-bench.json` with the session `root`, `/data/sc-run/supercompiler/<ticket name>`, the `issue` (its repository, number and the sha256 of its body as read) and `budget_tokens`. The agent writes its inputs there as `inputs` (schema `nexus-compiler/session-inputs/v2`, which the skill describes). The skill's start command writes them to `<root>/inputs.json` in the pod of the cluster the agent starts turn 0 on, and starts `compiler-bench zero --root <root> --inputs <root>/inputs.json --budget-gpu-hours B --commit <engine commit>` there, with `--first` on the session's first turn 0 and `--lock L` when the agent reuses a lock, detached, its output in `<root>/zero.log` and its pid in `<root>/pid`; it starts none where `zero.log` exists. A retried prepare keeps the fork head it took first, in the fork clone's `refs/dsh-superagent/<ticket>-start`.

prepare reads no cluster index and runs no `kubectl`. The agent reads the index, starts turn 0 on a cluster, and records that cluster's `cluster`, `context` and `namespace` in `.compiler-bench.json`. The index is `DSH_SUPERAGENT_CLUSTERS` (default `$HOME/.kube/clusters.json`), a JSON list of `{name, context, namespace, chips, state, expiresAt}` with `state` one of `connected`, `tunnel-down`, `auth-failed` or `minter-expired`. The kubeconfig is `DSH_SUPERAGENT_KUBECONFIG` (default `$HOME/.kube/clusters`), one merged file with a context per cluster. Every kubectl call, the skill's, `wake.sh`'s and `finish.sh`'s, passes the entry's `--context` and `-n`, so every turn and `final` stay on the recorded cluster unless the agent starts another at the same root (sonle5/nexus-compiler#691). Before a `final` on another cluster, the agent sets those three fields to that cluster's, and `finish.sh` then acts there. While `.compiler-bench.json` names no cluster, no turn 0 was started, and `finish.sh` does nothing.

## The agents' command

`compiler-bench.sh` is the command `compiler-bench` in the shells of the lead and of every subagent (sonle5/nexus-compiler#869): `compiler-bench [--cluster NAME] COMMAND [ARGUMENT...]`. How many subagents run at once is set by DSH's `maxActiveSubagents` (default 8), per subagent tree; the lead consumes no slot. It runs that command of compiler-bench in a cluster's nexus-compiler pod with the session root as `--root`, and passes on its standard input, output and exit status. The cluster is the one `--cluster` names in the index, otherwise the one `.compiler-bench.json` records. `compiler-bench doc` needs neither, since the reference reads no session. A command lives as long as the shell that runs it, so `zero` and `final` are still started with the skill's blocks.

`compiler-bench view` without `--cluster` reads the live page of every connected cluster at once, each for at most a minute. On top it prints the budget pool: each cluster's spend, as its page's budget line gives it, summed against the session's GPU-hour budget, since a cluster's compiler counts only its own. A cluster it cannot read is named with why, and the pool's line then gives the least that was spent and the most that is left. With the root of an earlier session as `--root` it prints that session's pages, and the pool's line says that it is that session's. The page needs a compiler with the feature `live_page`.

## The end of a session

The record's S2 holds the Ticket's tokens (sonle5/nexus-compiler#482). Each look of the wake check, below, puts the Ticket's spend so far, as the deployment read it from the model proxy, verbatim in `<root>/session/token_spend.json` on every connected cluster with a session, so the agent does nothing for it (sonle5/nexus-compiler#869). final records the last one written before its record, with that read's time as `tokens_as_of` and the spend per model, with each model's first and last call, as `tokens_by_model` (sonle5/nexus-compiler#774). The record therefore misses what the agent spends after it: posting, `cb test`, marking the engine pull request ready.

`finish.sh` is the executor's finish command (sonle5/nexus-compiler#482). It runs once the Ticket ended, before the Ticket directory is removed. It does nothing when `.compiler-bench.json` is missing, since prepare started no session, or names no cluster, since no turn 0 was started. When the pod has `<root>/session/final.json` and a comment on the issue names that path, as the agent's post does, the record was posted, and it only posts the Ticket's whole spend in one comment, when the deployment passed it. Otherwise it starts a waiter in a session of its own (Perl's `POSIX::setsid`, since macOS has no `setsid`), which checks the pod every minute and logs to `$XDG_STATE_HOME/supercompiler/<ticket name>.finish.log` (by default under `~/.local/state`):

- while `<root>/pid` is a running `compiler-bench`, turn 0 or the agent's final, it waits; each such check first ends a pause of the final still open for the agent's keep or redo of each run, with the verdict as it stands, or stops its redos not yet run (`compiler-bench final-answer --root <root> --end`, sonle5/nexus-compiler#787), since no agent answers once the Ticket ended;
- once `session/final.json` exists, it posts the record on the issue, at most its first 60,000 characters, unless a comment names its path by then;
- when nothing runs and there is no record, it starts `compiler-bench final --root <root> --no-pause --ended "<reason>"` detached in the pod, as the agent does but with no pause for keep or redo (sonle5/nexus-compiler#787), with its pid in `<root>/pid` and its output in `<root>/final.log`; when that final ends without a record, it posts final.log's last 40 lines instead. Before that final it writes the Ticket's whole spend to `<root>/session/token_spend.json`, in place of the wake check's last one there, and final records it as the session's token spend. The deployment revoked the Ticket's key and read the spend when the Ticket ended, and passes it as `DSH_SUPERAGENT_TOKEN_SPEND`. When it passes none, as when the gateway did not answer, final records the wake check's last one, with its time. A Ticket the meter never keyed has neither, and its record says that the spend was not recorded.

A comment that names the path counts as the record posted, whoever wrote it. A failed read of the comments counts as not posted, so the record may be posted twice, but never stays unposted for that reason. The waiter posts as the agent account and gives up after 3 days. It passes no `--previous` or `--hand-fix`. If the deployment's service restarts while it waits and stops it, the record stays in the pod, unposted, for a person to post.

## Waking the agent

`wake.sh` is the executor's wake check (`executor.wake`, sonle5/nexus-compiler#869). From the Ticket's launch to its handoff the executor runs it every 2 minutes, also while the lead, its subagents and its shell jobs work. What it prints reaches a working lead at its next step, and opens a turn for an idle one; a line ending with ` [sender=<id>]` goes instead to that subagent, resuming it with its history, and a line without a sender or whose sender cannot be reached goes to the lead ([003 Execution](../../docs/003-execution.md)). Resuming a finished subagent takes one of the 8 active subagent slots; when all 8 are in use, DSH refuses the resume and the line goes to the lead. At handoff it does not look: the cursor stays, and the first look once the person's message arrives sends everything since, writers' lines included. The check looks also while an Input waits for the lead, or while the lead's turn waits for its model provider: sender lines still go to their agents then, and only the lead's own lines wait until it can hear them.

- **What changed:** it runs `compiler-bench changes`, which books nothing, on every connected cluster at once, each for at most a minute, and gives each line it prints with the cluster's name in front. What counts as a change is the compiler's to say. A last line names `compiler-bench view`, the page as it is now.
- **What none of the compilers can tell:** a mark of the budget (50, 75, 90 or 100%) that several clusters passed together, since each counts only its own spend; a cluster connected since the last look; and a cluster that has not answered for 10 minutes, once, and once more when it does.
- **The cursor** holds each cluster's own. A cluster that was not read keeps its last, so its changes come once it answers. When none answers, the check fails: the executor tells the lead once after 10 minutes, and the `wake` health entry shows it to people.

No timer wakes the lead (`wakeMinutes` stays 0), as the compiler also tells idle GPUs with what they are charged, the budget's marks and a booking's coming end. The check needs a compiler with the feature `changes`.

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
   KUBECONFIG=~/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench view --help
   KUBECONFIG=~/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench changes --help
   ```

4. Apply the settings through the Management API of the new deployment, as in [006 Deployment](../../docs/006-deployment.md). Run this on the Droplet as the deployment's user, with `port` and `state` set to the deployment's values:

   ```sh
   cd examples/supercompiler
   api=http://127.0.0.1:$port/orchestrator/api
   h=(-H 'x-orchestrator-request: 1' -H "x-dsh-superagent-native: $(tr -d '\n' < $state/native-proxy-token)" -H 'content-type: application/json')
   put() { rev=$(curl -s "${h[@]}" $api/settings | jq "$2"); jq -c --argjson rev "$rev" '{value: ., revision: $rev}' "$3" | curl -s -X PUT "${h[@]}" "$api/settings/$1" -d @-; }
   jq --rawfile prepare prepare.sh --rawfile finish finish.sh --rawfile wake wake.sh --rawfile bench compiler-bench.sh \
     '.prepare = $prepare | .finish = $finish | .wake = $wake | .commands["compiler-bench"] = $bench' executor.json > /tmp/executor.json
   put executor '.blocks.executor.revision' /tmp/executor.json
   put policy '.blocks.policy.revision' policy.json
   jq --arg cli "<agent CLI>" '.config.cli = $cli' source-github.json > /tmp/source.json
   put source:github '.sources[] | select(.id == "github") | .revision' /tmp/source.json
   base=$(curl -s "${h[@]}" $api/prompts | jq .current.revision)
   jq -c --argjson base "$base" '{config: ., baseRevision: $base}' prompts.json | curl -s -X PUT "${h[@]}" $api/prompts -d @-
   ```

   `prompts.json` is longer than the default `promptMaxChars` of 100,000 characters, so first set `promptMaxChars: 250000` under the `dsh-superagent` entry's `config` in the deployment's profile patch, `dsh-home/profiles/<profile>/cordis.patch.yml` in the person's home; otherwise saving the prompts fails with `promptTooLong`. `tests/supercompiler-profile.spec.ts` fails once `prompts.json` no longer fits 250,000 characters.

   Saving the source runs the push check for the agent CLI on `sonle5/sglang`, which fails until the agent account's invitation is accepted. Set `executor.model` to the deployment's provider and model; the file copies the `sglang` deployment's. That provider must call the person's model proxy: the Ticket meter forwards only to that proxy, and the gateway refuses to key a Ticket for any other provider. The gateway sets the meter up for the first Ticket it keys.

5. **user**: Run a first session. Open an agentic compiler issue with a tiny GPU-hour budget and assign it to the agent account. Watch turn 0, one submit and `final` arrive on the issue, then review and merge the resulting pull requests yourself.
