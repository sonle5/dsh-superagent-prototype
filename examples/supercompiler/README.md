# onenexus-supercompiler profile

This is the Superagent deployment profile for agentic compiler runs (nexus-compiler PROPOSAL Revision 7, build step 6). A person opens an "agentic compiler" issue on the fork `sonle5/sglang` and assigns it to the agent account. The Ticket's prepare command reads the GPU-hour budget and start root from the issue. It then creates the Ticket worktree on the fork (from the agent branch when the Ticket pushed one, otherwise from the fork's default branch) and starts `compiler-bench zero --commit <start commit> --task <start root>/task.json` in the nexus-compiler pod, where the start commit is the default branch's commit it fetched. The pod records it in the session root's `start_commit`; a retried prepare finds zero.log there, keeps that commit and does not restart turn 0. Turn 0 builds that commit into the baseline's setup image and reproduces the baseline on it (nexus-compiler#489). When that commit does not build, the worker fixes it on the Ticket branch and reruns turn 0 on the fix with the same budget. From there the worker follows the `compiler-bench` skill: it submits one triple per turn (setup image digest, launch command, candidate) and ends with `compiler-bench final`.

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
- `### Start root`: the directory holding `lock.json`, such as `/data/sc-run/start/<task>`.

A missing or invalid field fails the Ticket with a message naming the field. Edit the issue, then retry the Ticket.

Turn 0 books the session's GPUs through the platform runner, boots the engine and runs longer than prepare's ten minutes, so prepare starts it detached in the pod. Its output goes to `<root>/zero.log`, under `/data/sc-run/supercompiler/<ticket name>`. A retried prepare does not start a second turn 0.

## Applying it on `dsh-superagent-cloud`

Steps marked **user** are for a person; the agent never does them.

1. **user**: Choose the agent account. `onenexus-supercompiler` does not exist yet; creating it is a person's step. The existing `onenexus-superagent` can stand in once it is invited to the fork with push access. Accept the invitation as that account.
2. Done: issues are on for the fork, and `.github/ISSUE_TEMPLATE/agentic-compiler.yml` is merged (sonle5/sglang#3, #4).
3. Done: the fork's `main` is protected so only a reviewed pull request reaches it (one approving review, stale reviews dismissed, no force-push or deletion; `enforce_admins` is off, so an admin can still merge). Check it with:

   ```sh
   gh api repos/sonle5/sglang/branches/main/protection --jq '{admins: .enforce_admins.enabled, reviews: .required_pull_request_reviews.required_approving_review_count}'
   ```

4. **user**: Rotate the provider keys that leaked on the Droplet before any route to the model opens.
5. **user**: Create the deployment, for example `person-sonle5-supercompiler`, from Desktop onboarding. Give it its own port, its state directory `/var/lib/dsh-superagent/people/sonle5/deployments/supercompiler`, and repository `sonle5/sglang`. In Settings → Access, sign the agent account's GitHub CLI in with a classic token or OAuth. Note the CLI's name for `source-github.json`.
6. **user** or operator: Clone the fork for the worker as `dsh-sonle5`:

   ```sh
   git clone https://github.com/sonle5/sglang.git /var/lib/dsh-superagent/people/sonle5/worktrees/sglang-fork
   ```

   Set `SC_FORK_CLONE` in the prepare command if the clone lives elsewhere. The agent CLI must also be able to push `agent/*` branches to it.
7. **user** (a cluster apply, R22): Roll the `nexus-compiler` compiler pod in namespace `supercompiler`, and apply the cluster record's `builder.pending` (the Role `nexus-compiler-build` and the builder ConfigMap), both from one nexus-compiler commit: f3d8ee3 (#491) or later. The compiler calls `build.sh <repo> <containerfile> <commit> <name>` with the recipe its engine file names, and an older `build.sh` takes `<commit> <name>`; a compiler and a ConfigMap from different commits fail every `build`, turn 0's included, with only a usage line in `log_tail`. An older image such as b1ace32 has `compiler-bench zero|submit|final` but no `build`, and its `zero` refuses `--commit`, `--start-commit` and `--retry`; prepare's detached turn 0 would then fail only inside zero.log. Without the Role a build reads `failed`, with the exec error in `log_tail`. Then check that the pod is named `nexus-compiler`, since the agent's Role names that pod; that the ConfigMap's `build.sh` is that commit's (its sha256 equals that of `build.sh` in `platform/builder*.yaml` at the commit, 0728efd0… at f3d8ee3); and that both `compiler-bench` checks work as `dsh-sonle5`:

   ```sh
   kubectl get configmap -n nexus-compiler-builder nexus-compiler-builder -o jsonpath='{.data.build\.sh}' | sha256sum
   KUBECONFIG=~/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench zero --help | grep -- --commit
   KUBECONFIG=~/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench build --help
   ```

8. Apply the settings through the Management API of the new deployment, as in [006 Deployment](../../docs/006-deployment.md). Run this on the Droplet as the deployment's user, with `port` and `state` set to the deployment's values:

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

   Saving the source runs the push check for the agent CLI on `sonle5/sglang`, which fails until step 1's invitation is accepted. Set `executor.model` to the deployment's provider and model; the file copies the `sglang` deployment's.

9. **user**: Run Stage 1.5. Open an agentic compiler issue with a tiny GPU-hour budget and assign it to the agent account. Watch turn 0, one submit and `final` arrive on the issue, then review and merge the resulting pull requests yourself.
