# Migrating sonle5/deepseek-harness to the declared workflow

sonle5/deepseek-harness runs its review routing and CI-gated merge as the Parity loop, scripts in its own `.github`. The GitHub Source now runs the same workflow from a declaration (see "A declared review and merge workflow" in [003 Execution](003-execution.md)). This note lists what replaces the loop there and what to delete. Until the declaration is merged on `develop`, the loop stays as it is.

## 1. Add the declaration

Add `.github/superagent.yml` on `develop`, the default branch:

```yaml
review:
  reviewers: [onenexus-superagent, onenexus-superagent-hdt98]   # peer-routed, never the author
merge:
  base: develop
  require_checks: [all checks passed, windows checks passed, python checks passed, cloudflare pages preview]
  close_linked_issues: true
  method: squash        # the loop merged with SQUASH
evidence:
  areas: [area/desktop, area/client]   # needs packaged-build screenshots
```

`onenexus-superagent` is listed first, so its deployment runs the workflow and merges; `onenexus-superagent-hdt98` only reviews. Its deployment needs the GitHub Source on, with the repository set to `sonle5/deepseek-harness`.

## 2. What maps to what

| Parity loop | Declaration |
| --- | --- |
| `REVIEWERS` and `reviewerFor` in `policy.mjs` | `review.reviewers`; the same order and peer rule |
| `needsReviewRequest`, which asked again only after a dismissal | Also asks again after changes were requested on an older head (deepseek-harness#145, #146) |
| `GATING_CHECKS`, `ciGate` | `merge.require_checks`; latest run per name, skipped or missing has no result yet |
| `TARGET_BASE`, `baseBranchError` | `merge.base`; pull requests into another base are not touched |
| `enableAutoMerge`, `mergePullRequest` with `expectedHeadOid` | A merge pinned to the approved head commit (`sha`) by the first reviewer's account |
| The failing-checks comment, once per head | One notice per head commit naming the failed required checks |
| `close-issues` job | `merge.close_linked_issues` |
| `EVIDENCE_AREAS`, `missingEvidenceWarning` | `evidence.areas`, posted as a notice instead of a run warning |

Differences to know before switching:

- **The merging account.** The loop merged as `github-actions` through `GITHUB_TOKEN`. The declaration merges as `onenexus-superagent`, which needs write access, and which the branch protection must let merge. Its merges start the `push` workflows, so the `loop-merged` repository dispatch is no longer needed.
- **Approval.** The loop relied on GitHub's `reviewDecision` (one approval, stale ones dismissed). The declaration merges once an account with write access other than the author approved the head commit and nobody's latest review requests changes. Branch protection still applies to the merge.
- **Workflow changes.** The loop left a pull request that changes `.github/workflows/` to a person, because `GITHUB_TOKEN` cannot merge one. The agent account can merge one if its token has the `workflow` scope; leave that scope off to keep such merges for people.
- **Weighted approval** (`review-ownership/`) is a separate policy that publishes the `weighted approval` commit status. The declaration does not replace it. To gate merges on it, add `weighted approval` to `merge.require_checks`; commit statuses count like check runs.

## 3. Delete once the declaration has merged a pull request

Files:

- `.github/parity-loop/policy.mjs`, `.github/parity-loop/policy.test.mjs`, `.github/parity-loop/run.mjs`
- `.github/workflows/parity-loop.yml`
- `.github/review-ownership/` and `.github/workflows/weighted-approval.yml`, `.github/workflows/weighted-approval-review-event.yml`, only if the team drops weighted approval too; the issue lists `review-ownership/` among what goes

References to the deleted files, to edit in the same pull request:

- `package.json`: the `test:parity-loop` script, and `test:approval-policy` with `review-ownership/`
- `scripts/run-gates.ts` and `scripts/run-gates.spec.ts`: the `parity-loop` gate, and the `approval-policy` gate with `review-ownership/`
- `scripts/ci-workflow.spec.ts`: the weighted-approval workflow test, with `review-ownership/`, and the `loop-merged` comment
- `.github/workflows/ci-master.yml`, `e2e.yml`, `release-vendor.yml`, `release.yml`, `sandbox.yml`: the `repository_dispatch: types: [loop-merged]` trigger and its comment, with `scripts/tests/ci-master-platforms.spec.ts` and `scripts/tests/ci-release-selfhosted.spec.ts`, which expect it
- `.github/workflows/ci-python.yml`: the `review-ownership` unit test step, with `review-ownership/`
- `.github/PARITY-REVIEW.md` ("The loop", "Fixing a gap" and the merge sections) and `CONTRIBUTING.md`: name `.github/superagent.yml` instead of the Parity loop
- `scripts/translation-pairing.manifest.json` and `docs/i18n/README*.md`: the `review-ownership/README.md` entry, with `review-ownership/`

Keep the product CI: `ci.yml`, `ci-windows.yml`, `ci-python.yml`, `build-preview-cloudflare.yml` and the jobs whose names `require_checks` lists.
