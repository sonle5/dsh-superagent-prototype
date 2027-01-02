# 003 Execution

This document follows an accepted Ticket through execution, delivery and recovery. It builds on [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| person / review | The latest Report is `ready` | Awaiting review |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since | Blocked · Failed |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting`, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

## The Executor

Each Ticket gets an Executor Session named `worker-<ticket id>` and a directory named after the Ticket's short name. Directories are created under the configured execution root, which defaults to `<stateDir>/work`.

When a Ticket ends, the finish command, if one is set, runs once with `sh` in the execution root, after the worker's background work stopped and before its directory is removed. It has ten minutes, so longer work, such as collecting a record the worker did not write, starts detached. A failed finish command sets a `worker` health error, and the directory is removed as usual. A metered Ticket's finish command runs after its spend is read, and receives it (see Token budget below).

An ended Ticket's directory is removed only when neither it nor a git repository nested in it holds uncommitted changes, untracked files or a commit that no ref of its remotes, as `git ls-remote` lists them, holds. Otherwise the directory stays and the main Session receives an `unpushed_work` notice that names it and lists the work; a kept directory is a notice, not a `worker` health error, which only a failing check or removal sets. A sweep at startup and every 10 minutes checks kept directories again, removes those that hold nothing a remote lacks any more, and sends a `workspace_removed` notice. The Ticket's temporary directory, which its shell commands use as `TMPDIR`, is removed before the check, whether the directory then goes or stays; a failure to remove it fails the removal like a failed check.

Executor Sessions run commands without approval as the operator's OS user. Their `dsh-superagent-worker` preset contains the tools needed for work and moves foreground shell commands to background jobs after 5 seconds. This lets a worker receive new messages at the next step instead of waiting for a long command to finish.

The main Session uses `dsh-superagent-router`, with the same 5-second shell and job-wait limits and a smaller tool set for routing. Sessions retain the preset selected at creation. Worker subagents use DeepSeek Harness's `standard` preset.

### Background work and worker slots

When a turn ends with shell jobs or subagents still running, the Ticket stays working and keeps its worker slot if it has one. It is not reported as waiting, and the main Session receives no waiting report. A completed job or subagent wakes the Executor with its result in the same turn and slot. Once a turn ends with no background work, the Executor reports waiting normally.

After each turn, background work has at most 60 minutes to finish. At that limit, shell jobs are killed and subagents are allowed to continue. The first time jobs are killed, the Executor is woken once with the list of killed jobs, so it can check what they were doing, such as a CI run its watcher was following, and continue. If jobs are killed again before one of its turns ends with no background work, or only subagents remain at the limit, the Ticket is reported waiting instead. The report includes the Executor's last words and which jobs were killed or subagents remain active, and the Executor reads killed-job results on its next turn.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after any `blocked` or `failed` Report.

At handoff, subagents stop. Shell jobs, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the 60-minute limit, including after later turns. Their completion does not wake the Executor; it reads the results on its next turn.

A person can also start a turn by writing directly in the Executor Session. It is counted as running even when every normal slot is taken, and then runs without a slot. Its background work follows the same rules.

### Telling a worker what changed

Two settings, both off by default, tell the Executor of an open Ticket what changed around its work. When either is set, each launch and each waiting Report arms a wake for the Ticket. It is kept in the effect queue, so a restart keeps it, and it looks every two minutes until the Ticket ends. A Supercompiler writer whose shell reports a detached `compiler-bench submit` brings the same check forward. While a reply is outstanding it checks again after ten seconds, for up to two minutes per submit. Only the wake command's output is routed.

- **The wake check (`executor.wake`):** a command run with `sh` in the execution root and the execution variables, as the finish command runs, for at most two minutes. The first line of its output is `cursor: <text>`, the point it read up to, and each line after it is a change. `DSH_SUPERAGENT_WAKE_SINCE` gives it the cursor of its last look that routed its lines, empty at the first, so it prints what changed since. With no change it prints its cursor alone, and nothing is sent.
- **The wake timer (`executor.wakeMinutes`):** once that many minutes passed since a waiting Report, with no turn, subagent or shell job of the Executor's running.

What a look finds is an Input of the Ticket (`wake`): a line ending with ` [sender=<id>]` whose sender is a subagent of the Ticket's worker goes to that subagent instead, through DSH, resuming it with its history; every other line is the worker's Input. Resuming a finished subagent takes one of the 8 active subagent slots; when all 8 are in use, DSH refuses the resume and the line is the worker's Input instead. A worker at work reads its Input at its next step. An idle one is woken by it, also while its subagents or shell jobs still run, in the slot they hold. The message states what changed, never what to do.

The wake does not look at a handoff to a person: after a `ready` Report, a question, or a `blocked` or `failed` Report waiting for a person, the cursor stays as it was, and the first look after the person's message sends everything since, writers' lines included. It looks while an Input is on its way, or while the Executor's turn waits for its model provider or a transient backoff: sender lines still go to their agents then, and only the worker's own lines and footer wait in durable `wakeHeld`. They come in one message once it can hear an Input; held lines keep the newest that fit with the footer in 8,000 characters, say how many older lines were left out, and `wakeHeld` holds only those. The cursor moves with every look that routed its lines, including ones it held; when storing it fails after a writer was told, the retry does not tell that writer the same lines again. A sender line needs the Ticket's normal worker slot: when its worker is idle and the Ticket holds none, the look reserves one and holds it while the resumed subagent works, or defers the whole look without changing state until a normal slot is free, taking that slot before a new launch; it never uses the extra slot of a person's message, and waits while the Ticket runs only in that extra slot. A check that fails shows in the `wake` health entry, and the Executor is told once it failed for ten minutes.

The end of a turn that only wakes opened relays nothing to the main Session: what the Executor last said stays as the Ticket's latest Report. To tell people something, the Executor reports it.

When an Assignment ends, its shell jobs are killed without waking the Session. Its subagents are released, and any completion turns they wake are dropped. The replacement Assignment and its waiting Inputs start after that shutdown finishes.

Stopping or restarting the plugin inside the DeepSeek Harness process uses the same shutdown path. Inputs not yet taken into Session history are retained. Shutdown waits up to 10 seconds for each worker's background work; a process restart ends that work outright. An Assignment interrupted while busy restarts with a recovery note.

Worker subagents, including nested ones, use DeepSeek Harness's `standard` preset with the worker's permissions. They retain only the worker's allowed work tools, and lose those tools when the Ticket ends. Their prompt adds the goal the team wrote for its Tickets. A Ticket that a GitHub review request started may not run `git push` in a bash or pwsh command, in its worker or its subagents, since its deliverable is the review. The check reads the command text, and the `git` shim also refuses a push that a script runs in the Ticket directory or below it: each launch of such a Ticket records its directory under `<stateDir>/review-tickets`, and the workspace's removal deletes the record. Under `standard`, a shell command moves to the background after 60 seconds. A subagent's jobs are killed when it ends.

The review `git` shim refuses a `git push` run through it in the Ticket directory, a subdirectory or a symlink to either, also when `-C`, `--git-dir` or `--work-tree` names that directory. It guards against mistakes and is not a security boundary: programs that git runs itself, such as hooks under `core.hooksPath` and the `core.fsmonitor` command, run git without the shim and can still push, and so can a git started by its absolute path. Enforcing the rule needs a review credential that cannot push.

### Preparing a Ticket directory

Before the first Assignment, if the Ticket directory does not exist, the prepare command runs once with `sh` in the execution root. It has ten minutes to finish. Without a prepare command, the worker starts in an empty directory.

A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries preparation again. A typical command uses `git worktree` to create a checkout. A pull request belongs to the Ticket when its branch's last path segment matches the Ticket's short name.

### Token budget

With `executor.tokenBudget` set to a path inside the Ticket directory, every Ticket is metered. After preparation, a launch reads that file's `budget_tokens`, `{input, output}` or null for no limit, and asks the gateway, which alone can mint keys, for a meter key with those limits, or with none. The gateway adds a provider profile `dsh-ticket-<ticket id>` that copies the provider of the Executor model and calls the person's meter with the key. The Ticket's worker and every subagent it starts take that profile, whatever route they name; the Executor model's provider must call the person's model proxy, the only upstream the meter forwards to. A missing or invalid file, an Executor without a model, or a key the gateway refuses fails the launch; a key that does not come within two minutes, as on a deployment no gateway serves, is a passing failure the launch tries again. No worker starts unmetered.

The meter refuses a call once the Ticket's spend reaches either limit; a Ticket with no limit is never refused, and its spend is still recorded. That refusal ends the Ticket as `dropped`; it is no shared limit to hold the route for. When a metered Ticket ends, the gateway revokes its key, then reads its spend and removes its profile. The finish command receives the spend, `{ticket, state, inputTokens, outputTokens, requests, models, limit, asOf}` with `asOf` the UTC time of the read and `models` the same spend per model with each model's first and last call, as `DSH_SUPERAGENT_TOKEN_SPEND`, left unset when the meter knew no key for the Ticket. A Ticket started again gets a new key with the limits its file then states, and its earlier spend still counts.

While the Ticket runs, each regular look of its wake check (`executor.wake`, above) has the gateway read the spend so far, which keeps the key, and gets it in `DSH_SUPERAGENT_TOKEN_SPEND` too, so a profile can write it where the Ticket's worker and its records read it. A look whose spend the gateway does not read within 20 seconds runs without it.

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. A running turn is always counted against the limit, and holds its slot while it has one; a turn a person starts directly in its Session may run without a slot when every normal slot is taken. The limits decide only what may start.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot and never use the extra slot kept for a person. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket.

### Execution variables

The prepare, finish, wake and page commands, the shell commands of the Executor and its subagents, and Executor instructions receive the same execution variables. A command reads environment variables; the Executor reads their values and descriptions in its prompt. The main Session's prompt and shell commands have those that do not depend on a Ticket. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | The Ticket's directory, short name and id |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `DSH_SUPERAGENT_GITHUB_REPOSITORY` | GitHub | The repository the Source watches, `owner/name` |
| `DSH_SUPERAGENT_GITHUB_ACCOUNT`, `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | The agent account and its commit email |
| `DSH_SUPERAGENT_GITHUB_NUMBER`, `DSH_SUPERAGENT_GITHUB_PR_HEAD` | GitHub | The Issue or pull request that started the Ticket, and its head ref when it is a pull request |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |

Worker git takes its author and committer from the environment, set to the agent account and its no-reply email; `git commit --author` names another author, an amend keeps the commit's author, and the committer stays the agent account. Ticket-specific values come from its directory and originating Trigger. Other values come from the current deployment settings. Only the panel can change execution environment settings; text sent to the main Session cannot change the configured shell command.

Workers reach GitHub through the agent account's `gh` and Feishu through the bot's `lark-cli`. Blocked commands fail when invoked by name.

A deployment can give its agents commands of its own: `executor.commands` holds an `sh` script under each command's name, and an Executor, its subagents, the main Session, and the prepare, finish, wake and page commands run it by that name, with the arguments and standard input of the call and the execution variables of whoever runs it, which for the main Session leave out a Ticket's. A command cannot take the name `gh`, `git` or `lark-cli`.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path.

### The live page

`executor.page`, off by default, is a command that prints a page about a Ticket for the people who look at it, such as what its work does on other machines. The page shows on the Ticket's page in the panel, and beside the conversation of its Executor Session, in a tab of the right Sidebar that a button in the conversation's header opens. Without a command, or before it printed a first page, there is neither.

The command runs with `sh` in the execution root and the execution variables, as the finish command runs, for at most two minutes. It prints one JSON object of at most 1 MiB:

```json
{"title": "Build", "html": "<!doctype html>…", "data": {"done": 3}}
```

`title` names the tab and the section, in at most 100 characters. `html` is the whole page, with its script, styles and fonts in it. `data` is an object with what the page shows, which dsh-superagent hands over unread. Any other output fails the read.

Everybody who looks at a Ticket shares one read. A request gets the last page at once, and starts the next read when the latest one ended 60 seconds ago; while nobody looks, nothing is read. The first read waits until a worker of the Ticket started. When a read fails or the deployment cannot be reached, the last page stays, greyed, under a line that says why. After the finish command of an ended Ticket the page is read once more, and the store keeps it as it was then.

The page is a command's output, so the panel does not trust it. It runs in two sandboxed frames without an origin: the inner one runs it, and the outer one, the panel's own, refuses every request. So the page reaches neither the panel nor its storage nor the person's Session, and cannot load anything, open a window, submit a form or save a file. A browser still does three things for it that are no requests: a name look-up, a connection without content (`preconnect`) and WebRTC. With those, script on the page could send out what the command printed, so a page inserts `data` as text, never as HTML. A link takes the page out of its frame and leaves the frame empty, so a page has none.

The page and the panel speak MCP Apps, JSON-RPC messages over `window.parent.postMessage`, so a self-contained page made for an MCP App works unchanged:

- The page asks `ui/initialize` and learns the theme, `light` or `dark`, and the app's colours and fonts under that protocol's names, such as `--color-text-primary`.
- After its `ui/notifications/initialized` it gets `data` as the `structuredContent` of `ui/notifications/tool-result`, then again after every read. A new theme comes as `ui/notifications/host-context-changed`.
- Its frame takes the `height` that `ui/notifications/size-changed` states.
- Every other request is refused, so nothing on the page can act.

A page declares `color-scheme: light dark` in its own styles, or the browser paints it on white in the dark theme.

## Merging

Auto-merge is governed by the **Delivery requirements** prompt, unless the repository declares its merge (below); apart from that declaration, the host has no merge-specific decision logic.

By default, the Executor never enables auto-merge as the agent account: GitHub attributes the merge to whoever enabled it. Delivery requirements must name another account's CLI for merging. Without one, people merge the pull request.

The default instructions allow auto-merge only for a pull request opened for the Ticket, when it is ready, the required approvals cover the head commit, and additions plus deletions total fewer than 200 lines. Before pushing another revision, the Executor withdraws auto-merge.

Reviews without a body, such as approvals, also arrive as Triggers and can wake an Executor waiting for review. These instructions govern the agent, not GitHub's merge rules. To enforce approvals, require them in branch protection and dismiss stale approvals. Omit the merge CLI or remove the auto-merge paragraph to require manual merging.

### A declared review and merge workflow

A repository can instead declare its review and merge workflow in `.github/superagent.yml` on its default branch. The GitHub Source reads it on every poll round; the repository needs no workflow scripts for it. Every section is optional:

```yaml
review:
  reviewers: [onenexus-superagent, onenexus-superagent-hdt98]   # peer-routed, never the author
merge:
  base: develop
  require_checks: [all checks passed, windows checks passed, python checks passed, cloudflare pages preview]
  close_linked_issues: true
  # Optional, with their defaults:
  check_app: github-actions      # the App whose check runs count for require_checks
  require_statuses: []           # commit status contexts that must succeed, such as weighted approval
  method: merge                  # or squash or rebase
  allow_workflow_changes: false  # true lets it merge changes to .github/workflows/ and this file
evidence:
  areas: [area/desktop, area/client]   # needs packaged-build screenshots
  heading: '## User-visible evidence'  # optional; the section the screenshots belong in
```

The workflow runs in the deployment whose account is listed first under `review.reviewers`, or in every deployment of the repository when there is no review section. It leaves drafts alone and, each round, acts on every other open pull request into `merge.base`:

- **Review.** It requests the first listed reviewer other than the author. It asks again after that reviewer's review is dismissed, or after they requested changes on an older head commit, but not while a request is outstanding, once they reviewed the head, or after an approval.
- **Merge.** It merges a pull request, pinned to its head commit, once all of these hold:
  - An account with write access other than the author approved that commit.
  - Nobody's latest review requests changes.
  - Each check in `require_checks` succeeded on that commit, as a check run of `check_app`. A same-named run of another App, or a same-named commit status, does not count.
  - Each context in `require_statuses` succeeded on that commit, as a commit status.

  Only the latest run of each check counts, except that a skipped run never replaces one that ran. A missing or skipped check has no result yet. Other checks do not count. When a required check failed on an approved head, it posts that once per head commit. A merge GitHub refuses is reported once per head commit. Branch protection still applies.
- **Guarded files.** It does not merge a pull request that changes `.github/workflows/` or `.github/superagent.yml` itself, whatever the merging token may push, and posts once per head commit that a person merges it. A change to those files could loosen the gate that merges it. `allow_workflow_changes: true` turns this off.
- **Linked Issues.** With `close_linked_issues`, it closes as completed each open Issue of the repository that the merged pull request's description names with a closing keyword, such as `Fixes #12`, and links the merge on it. GitHub does not apply closing keywords to every merge, so the Source closes them itself, and retries a close that failed on the next round.
- **Evidence.** A pull request labelled with one of `evidence.areas` gets one notice per head commit unless the section of its description under `evidence.heading` holds an image or starts a line with `N/A — no user-visible change`. Images elsewhere in the description do not count.

The Source's sweep then posts no "approved, but not merging" notice on the agent's own pull requests: the declared workflow merges them or says why not. A file that does not validate fails the poll round and shows in the Source's health. Review agents still never approve while a required check is red or still running on the head commit. A review agent reports its findings by requesting changes and does not push to the pull request it reviews, even when a person asks it to make the change. A review agent reviews a head commit once its checks finish, and posts another review of that commit only to change its state: it approves a review it left `COMMENTED` there once no finding of its own is open and the checks pass, and GitHub counts its latest approval or change request, never an earlier review in any state. It reports a finding that does not change the state by editing that review's body. The worker `gh` shim refuses an approval, through `gh pr review` or `gh api`, of a commit the agent account authored or committed, or on which a check run or commit status other than a `reviewGates` entry failed or still runs, or a second review of a commit that keeps the state of the agent's review there. A check run that concluded `action_required` does not count: that is GitHub's conclusion for a run waiting on a person, and the approval is that person's action, so such a run never blocks the review it waits for — a name left out of `reviewGates` still would.

## How a Ticket ends

- **Ready without a pull request:** a `ready` Report ends the Ticket as completed.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends without a message, unless a matched rule asks for one, and a person's later message on its Threads resumes it.
### Pull requests

A Ticket follows the pull request it started from once its Executor reports it. It also follows each pull request opened from its branch once reported by the Executor or found by the GitHub Source. Reopened pull requests are followed again.

The Ticket is done when none of the pull requests it opened remain open. If it opened none, all pull requests it follows must be closed. It then ends with the outcome of the last relevant close and keeps its Subscriptions, allowing a later human comment to resume it.

A close does not end the Ticket while resumed, retried or recovered work is unfinished. It also waits if the Executor acknowledged or answered a follow-up it owns but has not since made a non-progress Report or ended a turn after reading that message. A later `ready` Report ends the Ticket once the same pull-request completion rule is satisfied.

Chat Channels receive one final notice about the pull-request outcome. GitHub already displays the outcome on the pull request itself. Removing a Ticket's Subscription to a pull request also stops it following that pull request.

"Awaiting review" therefore means a `ready` Report with a pull request.

### Follow-ups and context Threads

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request.

An Input counts as read after the Session takes it into a step and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [002 Authorization](002-authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

A Ticket a person spoke into after it started is marked `steered`, with the first such time and its path: `thread` for a person's message that reached it on one of its own Threads, `session` for a message a person typed into its worker's Session. Messages on Threads followed only for context, and bots' messages, do not mark it. The mark is stored with the Ticket, is kept after it ends, and shows in the Ticket's summary, detail and card, so a record can tell a run no person steered from one a person did.

Sources poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. The GitHub Source reads a Thread without a live Ticket at most once per `idlePollSeconds` (default 600), starting from its read cursor. Afterwards, messages arrive only through ordinary intake: GitHub notifications or Feishu live events.

A subscribed pull request's CI is a Trigger when its failing checks change, and once per head commit when its checks finish. Checks and commit statuses named in the GitHub Source's `reviewGates`, such as a `weighted approval` status that waits on a review, do not hold back that finished report, because the review they wait on may need it to wake.

The GitHub Source also sweeps each open pull request the agent opened for a live Ticket, at most once per `sweepSeconds` (default 3600). A conflict with the base branch is a Trigger asking the worker to merge or rebase the base and resolve it, once per head commit. A draft whose Ticket last reported `ready`, `waiting` or `dropped` at least `staleDraftSeconds` (default 3600) ago is a Trigger asking the worker to finish it or close it with a reason, once per report. A pull request approved at least `approvedSeconds` (default 3600) ago that is not merging, because auto-merge is off, the branch rules block it, or CI failed or is running without auto-merge, gets one notice naming why per head commit and approval; the sweep reports CI and does not retry it. The Source marks a draft pull request's Thread with `draft`, and a Ticket's result posts no completion notice on it.

With `reviewRequests` or `assignments` on, the GitHub Source also lists, at most once per `sweepSeconds`, the open Issues and pull requests assigned to the agent and the open pull requests that request its review, and reads each one's request events whatever their age. A request GitHub sent no notification for, such as a review request made with a workflow's `GITHUB_TOKEN`, therefore still arrives. Trigger IDs make requests already taken in duplicates. A failed listing or read fails the round and is retried in the next round.

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input.

A passing failure of the model provider or the network, an HTTP 408 or 5xx, a refused, reset or timed-out connection, or the normalized
`TIMEOUT`, `TRANSPORT`, `SERVER` or `EMPTY_RESPONSE` code, is tried again first, three times with a growing backoff: a launch
runs again, and a worker whose turn failed is told to go on. A turn that exhausts its output-token ceiling follows the same continuation
policy, up to the same three retries. A failed prepare command, such as one that ran out of disk space, clears the Ticket directory and runs again after 5 seconds, doubling up to 5 minutes, up to `executor.prepareRetries` times (20 by default, 0 to 100); a run that could not clear the directory is not tried again.

A provider-wide cooldown, an HTTP 429 whose body names `model_cooldown` (such as `All credentials for model … are cooling down`), is the provider's, not
the Ticket's: the turn is held and resumed in place, its backoff doubling from 15 seconds up to 5 minutes, up to twelve times (about an hour) before
the failure is reported as any other, with stage `provider-cooldown`. The Ticket keeps its state and claim meanwhile, and the silent-worker look below
counts no such wait. The deployment tells the orchestrator of the outage once, in its Session, and no Ticket, Issue or pull request hears of it; its
`models` health entry stays `error` while a Session waits for the provider and until a managed Session calls the provider successfully, and the first
cooldown of an outage (none within a day before it, and no successful call since) starts a new one. A hold lives in the service process: after a
restart, the Assignment starts again and a provider still cooling down is recognized and held afresh, while the silent-worker look starts its timer
over. The report that ends a run whose waits ran out counts the waits: `attempt` is the number allowed, and `maxAttempts` the same.
The deployment does not re-route the turn to another provider on its own; a person changes the Eval or Executor model on the Settings page, or the
deployment's default model, to end an outage sooner. A conversation that follows a pull request is told `Ready; a person takes it from here. Canonical
result and verification details: …` by a run that reported `ready`, went quiet (`waiting`) or left no report while its Ticket is open, sharing one
notice per head, and `Completed.` with the same pointer only once the Ticket ended; any other report is named (`Did not complete.`, `Blocked.`,
`Not completed yet: <report>.`).

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session.

Its tools stay available, so a person can continue in the Session directly.

Apart from those retries, a launch that failed is not tried again on its own. A failed Ticket retains the provider and model route, the failed stage, the Executor
attempt and the provider retry count, so the panel can distinguish a provider outage from work that needs a different decision.

### Shared limits hold work instead of failing it

A provider cooldown (`429 model_cooldown`) is still held in place where the provider names it, as above, and its route is reported in the holds below. Any other spent shared limit — an HTTP 429, a rate limit or an exhausted quota — does not fail its Ticket. The Executor records a **hold** on the route that failed (provider and model, or the GitHub token), and the Ticket stays open and claimed. A held Executor route keeps launches and Input delivery back, and the worker's turn is cut off without a Report. The silence rule does not count time spent under a hold.

A hard failure of the route itself is held the same way, and is not retried: a model the provider does not serve (`404 model_not_found`, such as `Model 'dsv41f' not found or no router available`) or no healthy worker behind it (`503 no_available_workers`, such as `No available workers (all circuits open or unhealthy)`). Waiting cannot change either, so the route is held until the settings name another one, a probe turn works, or a person resumes it, and no Ticket posts the provider's body per turn. Any other 404, such as a path the agent may not read, keeps its ordinary failure.

A 401, or a credential that cannot be used, is no such limit: waiting does not renew it, so it fails the Ticket and shows on its account as **Failing**. A 429 that names no route keeps the passing retries below, as it had before holds existed.

A hold ends on whichever comes first:

1. **The settings change the route.** A save that switches the deployment's provider or model ends the holds on the old route at once through `Settings`' save listeners. A credential rotated through the provider's own profile is picked up by the next call, whose failure holds the route again.
2. **A probe turn works.** The held route is probed with one spare turn that runs on it, in a spare probe Session of the deployment's own — never a Ticket's worker Session or a person's main Session, so nothing the probe says reaches them — or in the main Session while that one is idle and runs on the held route. The turn goes out on a backoff of 2 minutes doubling to 15, one spare turn at a time; a stated reset (`Retry-After`, a cooldown, `x-ratelimit-reset`) names one more check at that time and never keeps a hold alive. Only a turn of the probe's Session that completes or fails settles the probe: a turn that fails holds the route again with its failure (`Sessions.probe` rejects with the failure; `LimitHolds.probeEnded` records it), and any other end, such as that of a turn cancelled before the probe's own turn ran, settles nothing, as does a turn DSH never reports the end of. A probe that cannot start its turn, such as one of a model its provider no longer serves, counts as a failed check: the hold keeps its failure and the next check goes out on the backoff.
3. **The Ticket is keyed again.** A launch that gives a metered Ticket a new key, such as the first launch after the settings switched the Executor to another provider, ends the holds on the Ticket's profile (`dsh-ticket-<id>`): the profile now copies the provider it was keyed for, so the route held on it before is one it no longer serves.
4. **A person resumes it.** `POST limits/resume`, or **Resume now** in the panel, lifts every hold.

The `limits` health entry names each held route, its last error, the reset the provider stated and the next check. When a hold ends, the tickets that waited go on by themselves, on whatever route the settings name then.

GitHub follows the same rule for the deployment's own calls. Every response's rate-limit headers and the status of a refused one — a 429, or GitHub's secondary rate limit — update and can hold its token; a 401 is no hold, since waiting does not renew a credential, so it fails the read and shows as **Failing** on the account. A held token is probed on the same backoff with one read of its own, `gh api rate_limit`, which the hold never keeps back: a working answer shows the token's budget again and ends the hold, and a refusal counts as a failed probe. On the reading side: the deployment keeps that budget in the state directory for the GitHub Source's reads, and a token down to the 200 requests kept for queued writes, or held, pauses GitHub reads, which the Source reports as a paused state and ends its round at once without failing it, while comments, reviews and merges still go out. A worker's own `gh` is not wrapped, so what it spends of the token does not reach that budget; linking a token again starts a new one.

A message to people about a failure keeps at most four lines of it: progress lines that commands such as `git checkout` redraw are dropped, and the full text stays in the Ticket's result.

An Assignment whose Executor Session stopped without handing off, with no Report, only `progress` Reports, or no Report since its last delivered Input, no open question for a person, no waiting Input and no wait for a provider cooldown, fails its Ticket `executor.silenceMinutes` after its launch or the last such look (60 by default, 0 to 1440; 0 turns the check off), and its people hear of the failure, together with any work in its directory that no remote has. The check runs in the service process, so it waits while the service is down; a restart launches the Assignment again and starts the check over.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Available while an open Ticket is in `person / delivery`, `person / blocked` or `person / failed`: a new Assignment, which starts its worker again and takes the Inputs that wait, is the remedy for each.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and pull request.

The configured Executor model is applied before the next request of every managed Executor Session, including an existing idle
worker persisted for an open Ticket. An explicit later model selection in a Session still wins until the role model is applied
again.
### Restart

Running Assignments end with "host restarted" and new ones start, oldest Ticket first, with the restart's facts and that the Executor continues its assignment (#249): its Session resumes with its history; what ran before the stop may have completed, and the directory, git history and GitHub hold what did; and what the stop ended of its background work.

A host stop records, for each loaded worker that runs an Assignment, the shell jobs its Session ran and its subagents that worked or ran shell jobs, with theirs (at the bundle's default subagent depth of 1, the worker's own children) (`stopped-work:<ticket>` in the store), before it stops them. The restart's Input names them. Each of those subagents is sent its own facts from the worker once the worker launches again, which resumes it with its history (DSH's cold resume); a refused resume marks the `worker` health entry. A host that ended without its shutdown records nothing, and the Input says so.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, or the stop ended their worker's shell jobs or subagents, in which case they start again too. A Ticket's wake, with its cursor, waits on in the effect queue.

Sessions, directories, Subscriptions, pending messages and the stored work below survive a restart, and so does the record of which messages each Executor Session took into its history, which a step does once it claimed them and before its model call: a message taken by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one a step claimed but a cancel or error cut off before the history counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Executor Session did not take, which a cancel or a cut-off step may have dropped; a copy still waiting in the Session, kept by a restart or persisted across a crash, is taken out before the new Assignment's first message, so the new delivery is the only copy.
### Stored work

What dsh-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one or a failed prepare command, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The GitHub Source reads each Issue, pull request and Thread on its own: a failed read keeps its error on its Thread, is read again on the next poll, and counts towards an error of the Source, which it reports after three failed polls in a row by default; any successful poll resets the count.

GitHub answers 404 also when the agent lost access to a private repository, so a 404 is retried.

A notified Issue or pull request whose reads keep failing is dropped a day after its first failed read, and at once when GitHub reports it as deleted; it then no longer fails the poll, its Thread keeps the error, and the Source's state names it.

Its read position stays where it was, so a later notification or a poll of its Thread reads what the failed reads missed.

The Feishu event consumer reports every failure, and polling of subscribed topics keeps each failure on its Thread.

A malformed item in a GitHub list or a Feishu page is skipped, and the Source's state counts it.
### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

The Sources answer that for a deleted Issue or a locked conversation on GitHub, and for a recalled message or one Feishu no longer finds on Feishu.

A reply to a review comment that no longer exists goes to the pull request's conversation instead.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message to an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then.

An Eval in progress does not expire during a pause; its deadline moves later by the pause's length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.
