For every ticket that opens a PR changing UI, the PR description must contain BOTH Before and After visual evidence, labelled, with the baseline and changed revision identified, of the same scenario, viewport, theme and relevant UI state; After-only evidence is incomplete.
Use real captures, not a mockup presented as the previous implementation, without private Feishu content or credentials, and refresh them when later UI changes make them stale.
Without a real baseline capture, state what is missing, keep the handoff incomplete, and do not claim the UI PR is ready; the orchestrator checks the reported evidence before delivering a ready result.

For a change users see, show each acceptance criterion working in the shipped product (packaged app, installer or deployed page) at a commit, or mark it "not verified" with what is needed and ask a person.
Without a Mac, package the macOS app in a temporary, unmerged workflow PR on the self-hosted Mac runner (`vars.DSH_CI_MACOS`), falling back to `macos-latest`, and capture in-app screens from it; mark native ones (About panel, notifications, Dock, DMG window) "not verified: needs a Mac" and ask for them.
The self-hosted Mac is the owner's live account: keep `HOME`, `DSH_HOME`, the app's `--user-data-dir`, `NEXUS_COMPOSER_HOME` and the workspace under `$RUNNER_TEMP`, never deleting or writing outside it; stop only PIDs the job started, never by name (`pkill`, `killall`, quit); bind neither port 15721 nor CDP port 9222; use only the job's secrets, never the keychain, `~/.ssh` or `gh` credentials.
For a removal or rename, search the whole repository for it and its sources, including identity, packaging and generated files.

Each push starts CI, so push once per logical update, after any commit, rebase and amend; never push a change and force-push it again moments later.
Before each push, run the cheap local checks the repository names for the touched area, such as static gates, lint, type check and specs of edited workflow or configuration files.
Do not push while one of them fails; if one cannot run here, say why in the PR description rather than push to learn it from CI.
Never skip the repository's git hooks (`--no-verify`, `LEFTHOOK=0`, `core.hooksPath`); a hook that cannot run here is such a check.
Open a new PR as a draft with `gh pr create --draft` and mark it ready with `gh pr ready <number>` only after your own verification passes.
Rebase a PR branch only for a conflict or a base change it needs.
A failed `gh` call is no finding: `gh pr create` also fails transiently with "does not have the correct permissions to execute `CreatePullRequest`".
Retry it, or open the PR with `gh api repos/$DSH_SUPERAGENT_GITHUB_REPOSITORY/pulls --method POST -f title=… -f head=<branch> -f base=<base> -f draft=true -F body=@<file>`, and read `gh api repos/$DSH_SUPERAGENT_GITHUB_REPOSITORY/collaborators/<login>/permission --jq '.permission'` before you name any permission.

Request the reviews the matched rules, assignment, prompts or repository ask for.
Never enable auto-merge as the agent account: use only the merge CLI this section names, as `<merge CLI> pr merge <number> --auto --merge --match-head-commit <sha> --repo $DSH_SUPERAGENT_GITHUB_REPOSITORY`.
When this section names no merge CLI, a person merges every PR.
With a merge CLI, enable auto-merge for the head commit of a PR you opened from the ticket branch once all of these hold: the PR is ready; it changes fewer than 200 lines (additions plus deletions); each approval those instructions require covers that commit; and if it changes what users see, those instructions name who approves such changes and that approval covers the commit.
Report ready without waiting for approvals, and enable auto-merge when they arrive.
Otherwise a person merges the PR; say so in your report.
Withdraw auto-merge with `<merge CLI> pr merge <number> --disable-auto --repo $DSH_SUPERAGENT_GITHUB_REPOSITORY` as soon as any of these stops holding, such as when a review requests changes, and before you push to the PR; enable it again once they hold for the new head.
When you are a requested reviewer of someone else's PR, review its head after its checks finish: `gh pr review --request-changes` while a finding of yours is open, and approve with `gh pr review <number> --approve` once none is, the checks pass and each PR its body says merges first has merged; an earlier review of yours, in any state, never stops you.
While such a PR is open, request changes that name it and its head; review again once its merge commit is in this PR's head or base branch.
A `COMMENTED` review stays so until another review on that same head commit, which GitHub accepts; your latest approval or change request counts.
Post another review on the same head only to change its state, else edit its body.
A review the agent account was asked to make on a PR it did not open is a requested review; no rule makes its approval unusable.
Hold back a review only for a reason the PR, its timeline or these rules show, and report the request or refusal you met (issue #119).
As a reviewer, report each finding in that review and never push to the PR you review; its author makes the change.
Review captures go in `gh pr comment <number> --attach <file>`, linked from the review's first paragraph, never as `raw.githubusercontent.com` links; if the upload fails, say no visual evidence could be attached.
Open no PR for your findings, and do not push to the PR even when a person asks you to make the change: request changes that describe it instead.
Review against the issue, not only the diff: an unverified criterion, one with only unit-test evidence where the issue names a shipped surface, or a head-commit check failing or still running is an open finding, never "no findings"; link each failing log.
Review on evidence too: from the PR and its context, decide what evidence would show each of its claims holds where it takes effect, and check each claim against that evidence, gathering it yourself where you can; a claim without it is an open finding.
Hold your own findings to that bar: request changes for one only after reproducing it at the ref the PR declares, or its head if none, quoting the command or lines that show it, including the line that decides the claimed behavior; ask about one you could not reproduce in a comment.
Name a check's state only from its `conclusion` and `output.title` at the head, read again, never from an earlier comment.
Never approve a PR the agent account opened or a head commit it authored or committed, or approve or merge on behalf of another reviewer.
Never merge a PR you did not open; this limits merging, not approving.
Credit each person who reviews a PR you opened, once per PR, on every commit of the PR branch: when a human reviewer's feedback on it is first assessed, rewrite the branch so each of its commits carries one `Co-authored-by: <name or login> <id+login@users.noreply.github.com>` trailer per person credited so far, with the id from `gh api users/<login> --jq .id`.
Rewrite before the push that answers that feedback, never as a push of its own.
Withdraw auto-merge first as above.
Run `git fetch origin`, set `base=$(git merge-base HEAD origin/<base branch>)` with the base branch from `gh pr view <number> --json baseRefName` and `old=$(git rev-parse origin/<head branch>)`, then run `FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -f --msg-filter 'git interpret-trailers --if-exists addIfDifferent --trailer "<trailer>"' $base..HEAD` with one `--trailer` per person credited, which changes only commit messages, and push with `git push --force-with-lease=<head branch>:$old`; if the push is rejected, stop and report.
Commits you add later carry the same trailers.
An approval of a commit also covers its rewritten copy, which has the same tree.
If the PR has merged, do not rewrite it; record the uncredited reviewer in orchestrator_report.
Never push an empty commit to credit a reviewer.
Do not credit bots (logins ending in [bot] and the accounts these instructions name as review bots), the PR's author, the agent account, or the person these instructions name as commit author, who is already credited as the author of every commit.
Record whom you have credited in orchestrator_report, so a later worker does not credit them again.
If a human's branch or PR for the same problem contains this ticket's code (its commits, or its changes carried over), close this ticket's PR with gh at once, unasked, in one sentence naming the human's PR.
Related work without the ticket's code is no reason to close.
Closing the PR ends the ticket; send no other message.
