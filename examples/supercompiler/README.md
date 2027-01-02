# onenexus-supercompiler profile

This is the Superagent deployment profile for nexus-compiler's agentic compiler runs. A person opens an "agentic compiler" issue on the fork `sonle5/sglang` and assigns it to the agent account. The issue is the session's initial context (sonle5/nexus-compiler#758). The Ticket's prepare command records it, the sha256 of its body, and reads no part of it but the Token budget, which the Ticket meter needs before the agent's first call (below). It creates the Ticket worktree on the fork, from the Ticket's pushed `agent/<ticket name>` branch, otherwise from the fork's default-branch head, and writes `.compiler-bench.json`. It picks no cluster and starts no turn 0: the worker distills the session's inputs from the issue and its comments and starts it on the cluster it chooses.

No text of this profile gives an order of work (sonle5/nexus-compiler#874): the compiler measures and judges, and the agents decide what to test, where and when. What they have for it:

- the goal, who decides what, how a turn is judged and the limits, in the prompt of the worker and of every subagent, also after a compaction: the compiler's own text, [goal.md](goal.md), which its other harnesses have too, and this deployment's lines, [goal-ticket.md](goal-ticket.md);
- the live page of every connected cluster, `compiler-bench view`, and the compiler's reference by topic, `compiler-bench doc`;
- for the worker and any writer subagent, a message with what changed ("Waking the agent", below).

The agents reach the GPUs only through `compiler-bench` ("The agents' command", below), with the kubeconfig `$HOME/.kube/clusters`, which grants `pods/exec` on each cluster's `nexus-compiler` pod and nothing else. No profile file merges anything: the delivery section names no merge CLI, the policy rule forbids merges and auto-merge, and only a person merges on the fork's `main`.

| File | Settings block |
| --- | --- |
| [executor.json](executor.json) | `executor` (set `prepare` from `prepare.sh`, `finish` from `finish.sh`, `wake` from `wake.sh`, `page` from `page.sh` and `commands["compiler-bench"]` from `compiler-bench.sh`, below) |
| [source-github.json](source-github.json) | `source:github` |
| [policy.json](policy.json) | `policy` |
| [prompts.json](prompts.json) | prompts: the goal, and the default team sections with the compiler text appended |
| [goal.md](goal.md) | the first part of `goal` in `prompts.json`: a copy of `nexus_compiler/docs/goal.md` in sonle5/nexus-compiler, where it is changed. The prompt has it without its title, and each heading one level lower |
| [goal-ticket.md](goal-ticket.md) | the second part, this deployment's own; it names the accounts `policy.json` allows |
| [prepare.sh](prepare.sh) | the Ticket prepare command, at most 6,000 characters |
| [finish.sh](finish.sh) | the Ticket finish command, at most 6,000 characters |
| [wake.sh](wake.sh) | the Ticket wake check, at most 4,000 characters |
| [page.sh](page.sh) | the Ticket live page command, at most 4,000 characters |
| [compiler-bench.sh](compiler-bench.sh) | the agents' own `compiler-bench` command, at most 6,000 characters |

The default rules are replaced by the single `agentic-compiler` rule. Every inferred admission cell is `ignore`, so only an explicit assignment, mention or request from an allow-listed person (`sonle5`) starts work. `assignments` is on, which needs `notifications`. A fine-grained PAT cannot read notifications, so the agent CLI needs a classic token or an OAuth login.

## The issue

The issue template is `.github/ISSUE_TEMPLATE/agentic-compiler.yml` on the fork. Its headings prompt for the launch, the traffic, the concurrency points, the hardware, the cluster, the GPUs, the GPU-hour and token budgets, the engine commit, a lock, the previous best and anything else, and every part is free text (sonle5/nexus-compiler#758). The issue body is untrusted text, and the comments people add steer the session: the agent reads both as context and distills the session's inputs from them, which `compiler-bench zero` records as passed. `prepare.sh` reads one heading:

- `### Token budget` (optional): `input N / output M`, two whole numbers above 0, one for input and one for output tokens as the model proxy meters them (input counts cache reads). prepare writes it to `.compiler-bench.json` as `budget_tokens`, the agent passes it on in its inputs, and the final record's S2 holds it as the token budget (sonle5/nexus-compiler#482). `executor.tokenBudget` names `.compiler-bench.json`, so the Ticket's worker and its subagents reach the model only through the Ticket meter, with a key whose limits are this pair (#482 Change 6), set before the agent's first call. Once the spend reaches either, the meter refuses the next call and the Ticket ends. Empty means no limit (#482 ruling 6): prepare writes `budget_tokens: null`, and the Ticket's key has no limit, so the meter refuses none of its calls and still records each one. A value of another form, or of more than one line, fails the Ticket with a message naming the heading: edit the issue, then retry the Ticket.

prepare writes `.compiler-bench.json` with the session `root`, `/data/sc-run/supercompiler/<ticket name>`, the `issue` (its repository, number and the sha256 of its body as read) and `budget_tokens`, the last two as turn 0's inputs take them. Nothing writes to it afterwards. A retried prepare keeps the fork head it took first, in the fork clone's `refs/dsh-superagent/<ticket>-start`.

prepare reads no cluster index and runs no `kubectl`. The index is `DSH_SUPERAGENT_CLUSTERS` (default `$HOME/.kube/clusters.json`), a JSON list of `{name, context, namespace, chips, state, expiresAt}` with `state` one of `connected`, `tunnel-down`, `auth-failed` or `minter-expired`. The kubeconfig is `DSH_SUPERAGENT_KUBECONFIG` (default `$HOME/.kube/clusters`), one merged file with a context per cluster. A session may run on several clusters, at the same root on each (sonle5/nexus-compiler#691), so no file records one as the session's.

## The agents' command

`compiler-bench.sh` is the command `compiler-bench` in the shells of the lead and of every subagent (sonle5/nexus-compiler#869): `compiler-bench [--cluster NAME] COMMAND [ARGUMENT...]`. How many subagents run at once is set by DSH's `maxActiveSubagents` (default 8), per subagent tree; the lead consumes no slot. It runs that command of compiler-bench in a cluster's nexus-compiler pod with the session root as `--root`, and passes on its standard input, output and exit status. `--cluster` names the cluster in the index. The marker must name this Ticket's root. Earlier roots can be inspected with `view`, `status`, `snapshot`, `page`, `where-time`, `changes`, `follow` and `lock`. Commands that run work, including `resolve` (which runs a setup image on CPU), `submit` and `booking`, cannot be redirected to them. The marker records no default, even after turn 0. Without a name, `compiler-bench doc` and help use any connected cluster. A command lives as long as the shell that runs it; `zero` and `final` run detached, and this command follows them.

`compiler-bench view` without `--cluster` reads the live page of every connected cluster at once, each for at most a minute. On top it prints the budget pool: each cluster's spend, as its page's budget line gives it, summed against the session's GPU-hour budget, since a cluster's compiler counts only its own. It distinguishes unspent GPU-hours from the approximate unbooked balance after outstanding holds, using the rounded per-cluster figures. Missing or inconsistent booking data makes that balance unknown. If a cluster cannot be read, the line names it and gives a lower bound on spend and an upper bound on what is left. With the root of an earlier session as `--root` it prints that session's pages, and the pool's line says that it is that session's. The page needs a compiler with the feature `live_page`.

## The live page

`page.sh` is the executor's live page command (`executor.page`): it runs the compiler's own `compiler-bench page` on every cluster in the index at once, each for at most a minute, and prints one `{title, html, data}` to DSH. The compiler's page, styles and facts are passed through unchanged: `data.clusters` has one named entry per cluster, with `state`, `error` and `facts`, beside DSH's `connect_help`. A cluster that cannot be read is named with a fixed classification, never raw command output; a nonzero or malformed response counts as unread, and its last facts stay as its previous reading under `$XDG_STATE_HOME/supercompiler/page` (by default under `~/.local/state`), keyed by Ticket and root, marked as not read. The two locked frames can only ask the host to open **Change null check cadence**. The compiler applies changes only to new turns on that cluster and marks the session as steered even if the change is reversed. Only repeats of the same candidate in one slow turn can share a check. A decision always needs a clean check. A failed check invalidates the group.

The signed-in, same-origin Desktop panel reviews the current and proposed settings before confirmation. The controller relays the confirmed Ticket and both prior settings with its saved native gateway session, not a browser cookie. The gateway requires that session to belong to the deployment owner and compares the confirmation with the current page before signing. Confirmation guards against stale settings, not against code acting as the signed-in panel. Local deployments have no gateway signer and remain read-only.

To enable the control, provision a dedicated Ed25519 PKCS#8 PEM under the gateway state directory at `null-cadence/<owner login>/<deployment id>.pem` (gateway-owned, 0600, outside every deployment and worker's access). Before starting the session, mount `/var/run/secrets/supercompiler/null-cadence.json` read-only on each compiler: `cluster` is its exact index name and `operators` maps the authenticated login to the raw public key in hex. Keep the private key on the gateway only. With neither provisioned the page remains read-only. The gateway signs one ticket, cluster, session, revision and pair of intervals; the compiler verifies the signature, expiry and revision before applying it.

## The end of a session

The record's S2 holds the Ticket's tokens (sonle5/nexus-compiler#482). Each regular look of the wake check, below, puts the Ticket's spend so far, as the deployment read it from the model proxy, verbatim in `<root>/session/token_spend.json` on every connected cluster with a session, so the agent does nothing for it (sonle5/nexus-compiler#869). final records the last one written before its record, with that read's time as `tokens_as_of` and the spend per model, with each model's first and last call, as `tokens_by_model` (sonle5/nexus-compiler#774). The record therefore misses what the agent spends after it: posting, `cb test`, marking the engine pull request ready.

`finish.sh` is the executor's finish command (sonle5/nexus-compiler#482, sonle5/nexus-compiler#874). It runs once the Ticket ended, before the Ticket directory is removed. It does nothing when `.compiler-bench.json` is missing, since prepare started no session. Otherwise it starts a waiter in a session of its own (Perl's `POSIX::setsid`, since macOS has no `setsid`), which probes every indexed cluster even when the last connection state was stale, again each minute where one does not answer, and logs to `$XDG_STATE_HOME/supercompiler/<ticket name>.finish.log` (by default under `~/.local/state`):

- **Turn 0 and the baseline:** it stops turn 0, then checks `compiler-bench status` for running baseline parts, even after the first scored repeat. It stops the independent jobs, never the final's own parts; what has scored stays.
- **The session's cluster:** a recorded, live (including waiting) or unfinished final owns it. Conflicting owners stop selection and posting; the waiter logs the conflict and leaves live finals alone. Otherwise the highest eligible banked gain wins, then a cluster with a baseline. `status.final_target` uses all turns, not the last 100 in `snapshot`. An unread status for a known session must recover before selection. After ten looks a cluster never seen to have this session may be omitted; the waiter logs `not read` with its last indexed connection state. A failed probe is not proof the cluster has no final.
- **The final:** it follows a live one directly. Otherwise, without a record, it starts `compiler-bench final --unattended --ended "<reason>"` on the selected cluster. That final runs detached and waits for its GPUs. `compiler-bench follow final` reads its end.
- **The GPUs:** after the comparison cutoff, a separate waiter keeps checking each missing cluster for this session while the final starts. It skips roots with no recorded budget. Every cluster gives back the session's remaining bookings once no job runs there (`compiler-bench booking --release`), until the booking platform confirms none is left.
- **The comment:** it posts what `compiler-bench snapshot` gives of the record, its verdict, score and cost, with the record's path, since the whole record is longer than a comment may be. It skips an already recorded result only when a comment contains the exact outcome line described below. When the final recorded nothing, it posts the last 40 lines of its log instead.

Before it starts a final, it writes the Ticket's whole spend to `<root>/session/token_spend.json`, in place of the wake check's last one there. The deployment revoked the Ticket's key and read the spend when the Ticket ended, and passes it as `DSH_SUPERAGENT_TOKEN_SPEND`. When it passes none, as when the gateway did not answer, final records the wake check's last one, with its time. A Ticket the meter never keyed has neither, and its record says that the spend was not recorded. Under a record posted before, the waiter posts the Ticket's whole spend in one comment.

The waiter recognizes its own exact heading for this cluster and path, or the agent's outcome line ``The final record, `<root>/session/final.json`: S6 passed`` (or `failed`) with the actual path. Merely mentioning a future record does not count. This checks text, not who wrote it. A failed read of the comments counts as not posted, so the outcome may be posted twice, but never stays unposted for that reason. The waiter posts as the agent account, tries again what GitHub did not take, and gives up after 4 days. It passes no `--previous` or `--hand-fix`. If the deployment's service restarts while it waits and stops it, the final goes on in the pod, and its record stays there, unposted, for a person to post.

## Waking the agent

`wake.sh` is the executor's wake check (`executor.wake`, sonle5/nexus-compiler#869). From the Ticket's launch to its handoff the executor runs it every 2 minutes, also while the lead, its subagents and its shell jobs work. What it prints reaches a working lead at its next step, and opens a turn for an idle one; a line ending with ` [sender=<id>]` goes instead to that subagent, resuming it with its history, and a line without a sender or whose sender cannot be reached goes to the lead ([003 Execution](../../docs/003-execution.md)). Resuming a finished subagent takes one of the 8 active subagent slots; when all 8 are in use, DSH refuses the resume and the line goes to the lead. At handoff it does not look: the cursor stays, and the first look once the person's message arrives sends everything since, writers' lines included. The check looks also while an Input waits for the lead, or while the lead's turn waits for its model provider: sender lines still go to their agents then, and only the lead's own lines wait until it can hear them.

- **While writers wait:** a writer's successful `bash` call reporting a detached `compiler-bench submit` brings the Ticket's next check forward. All writers share that check. It looks again after 10 seconds while replies are outstanding, for up to 2 minutes per submit. A sender line other than a separate counter notice counts toward that writer's replies; only the journal, not the shell acknowledgment, supplies the message and recipient. A missing acknowledgment or a longer run still has the ordinary check.
- **What changed:** it runs `compiler-bench changes`, which books nothing, on every connected cluster at once, each for at most a minute, and gives each line it prints with the cluster's name in front. What counts as a change is the compiler's to say. A last line names `compiler-bench view`, the page as it is now.
- **What none of the compilers can tell:** a mark of the budget (50, 75, 90 or 100%) that several clusters passed together, since each counts only its own spend; a cluster connected since the last look; and a cluster that has not answered for 10 minutes, once, and once more when it does.
- **The cursor** holds each cluster's own. The first successful read of a cluster asks for `changes --since 0` at this Ticket's root and forwards only lines naming a sender, so early replies are not lost and old cluster events do not wake the lead. Later reads use the saved cursor, even after a missing marker or cluster index entry. When none answers, the check fails: the executor tells the lead once after 10 minutes, and the `wake` health entry shows it to people.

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
   KUBECONFIG=~/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench page --help
   ```

   Check too that every connected cluster's compiler prints the same goal text as [goal.md](goal.md). A match checks the text only. The finish command requires `final_target` in `compiler-bench status` as well as `compiler-bench stop zero`, `compiler-bench stop <part>`, `compiler-bench final --unattended`, `compiler-bench follow final`, `compiler-bench snapshot` and `compiler-bench booking --release`. Update the shared text in `goal.md` and `prompts.json` together if it differs:

   ```sh
   jq -r '.[] | select(.state == "connected") | [.context, .namespace] | @tsv' ~/.kube/clusters.json | while read -r context namespace; do
     KUBECONFIG=~/.kube/clusters kubectl exec --context "$context" -n "$namespace" nexus-compiler -- python3 -m nexus_compiler compiler-bench doc goal </dev/null | diff examples/supercompiler/goal.md - && echo "$context: the same text"
   done
   ```

4. Apply the settings through the Management API of the new deployment, as in [006 Deployment](../../docs/006-deployment.md). Run this on the Droplet as the deployment's user, with `port` and `state` set to the deployment's values:

   ```sh
   cd examples/supercompiler
   api=http://127.0.0.1:$port/orchestrator/api
   h=(-H 'x-orchestrator-request: 1' -H "x-dsh-superagent-native: $(tr -d '\n' < $state/native-proxy-token)" -H 'content-type: application/json')
   put() { rev=$(curl -s "${h[@]}" $api/settings | jq "$2"); jq -c --argjson rev "$rev" '{value: ., revision: $rev}' "$3" | curl -s -X PUT "${h[@]}" "$api/settings/$1" -d @-; }
   jq --rawfile prepare prepare.sh --rawfile finish finish.sh --rawfile wake wake.sh --rawfile page page.sh --rawfile bench compiler-bench.sh \
     '.prepare = $prepare | .finish = $finish | .wake = $wake | .page = $page | .commands["compiler-bench"] = $bench' executor.json > /tmp/executor.json
   put executor '.blocks.executor.revision' /tmp/executor.json
   put policy '.blocks.policy.revision' policy.json
   jq --arg cli "<agent CLI>" '.config.cli = $cli' source-github.json > /tmp/source.json
   put source:github '.sources[] | select(.id == "github") | .revision' /tmp/source.json
   base=$(curl -s "${h[@]}" $api/prompts | jq .current.revision)
   jq -c --argjson base "$base" '{config: ., baseRevision: $base}' prompts.json | curl -s -X PUT "${h[@]}" $api/prompts -d @-
   ```

   Saving the source runs the push check for the agent CLI on `sonle5/sglang`, which fails until the agent account's invitation is accepted. Set `executor.model` to the deployment's provider and model; the file copies the `sglang` deployment's. That provider must call the person's model proxy: the Ticket meter forwards only to that proxy, and the gateway refuses to key a Ticket for any other provider. The gateway sets the meter up for the first Ticket it keys.

5. **user**: Run a first session. Open an agentic compiler issue with a tiny GPU-hour budget and assign it to the agent account. Watch turn 0, one submit and `final` arrive on the issue, then review and merge the resulting pull requests yourself.
