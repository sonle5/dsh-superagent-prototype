/**
 * The review and merge workflow a repository declares in `.github/superagent.yml`: peer review routing, the merge of an approved
 * pull request whose required checks passed on its head commit, and the close of the Issues it names.
 */
import { parse } from 'yaml'
import { z } from 'zod'
import { key, type Trigger } from '../core/index.ts'
import { CliError, validItems, type Commands, type Tally } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { CommentSchema, githubChannel, githubPage, isHumanLogin, SOURCE, UserSchema, type GithubComment } from './github-trigger.ts'
import type { SourceContext } from './host.ts'

export const FLOW_PATH = '.github/superagent.yml'
/** Files whose change alters CI or this workflow's own gate, which the workflow leaves to a person to merge. */
const GUARDED = (path: string): boolean => path.startsWith('.github/workflows/') || path === FLOW_PATH
const Login = z.string().regex(/^[A-Za-z0-9-]+$/)
/** The declaration; each section switches on its part of the workflow. */
export const FlowSchema = z.object({
  review: z.object({ reviewers: z.array(Login).min(1) }).strict().optional(),
  merge: z.object({ base: z.string().min(1), require_checks: z.array(z.string().min(1)).default([]),
    require_statuses: z.array(z.string().min(1)).default([]), check_app: z.string().min(1).default('github-actions'),
    close_linked_issues: z.boolean().default(false), method: z.enum(['merge', 'squash', 'rebase']).default('merge'),
    allow_workflow_changes: z.boolean().default(false) }).strict().optional(),
  evidence: z.object({ areas: z.array(z.string().min(1)).min(1), heading: z.string().min(1).default('## User-visible evidence') }).strict().optional(),
}).strict()
export type Flow = z.infer<typeof FlowSchema>
/** An open pull request as `pulls?state=open` lists it; `mergeable` is only in a single pull request's read. */
const OpenPullSchema = z.looseObject({
  number: z.number(), title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema, body: z.string().nullish(), draft: z.boolean().nullish(),
  base: z.looseObject({ ref: z.string() }), head: z.looseObject({ sha: z.string() }),
  labels: z.array(z.looseObject({ name: z.string() })).default([]),
  requested_reviewers: z.array(z.looseObject({ login: z.string() })).default([]),
  mergeable: z.boolean().nullish(), mergeable_state: z.string().nullish(),
})
type OpenPull = z.infer<typeof OpenPullSchema>
const CheckRunSchema = z.looseObject({ id: z.number(), name: z.string(), status: z.string(), conclusion: z.string().nullable(),
  app: z.looseObject({ slug: z.string() }).nullish() })
const StatusSchema = z.looseObject({ context: z.string(), state: z.string() })
/** A commit's check runs, and its commit statuses newest first, as GitHub lists them. */
export interface CommitChecks { runs: z.infer<typeof CheckRunSchema>[]; statuses: z.infer<typeof StatusSchema>[] }
const MergeSchema = z.looseObject({ sha: z.string().nullish() })
const IssueStateSchema = z.looseObject({ state: z.string(), pull_request: z.unknown().optional() })
/** Review associations of accounts with write access, whose approval counts. */
const WRITERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
/** States in which GitHub merges a pull request now; `unstable` means only checks the declaration does not require fail. */
const MERGEABLE = new Set(['clean', 'unstable', 'has_hooks'])

/**
 * Reads and validates the declaration on the default branch.
 * @returns the declaration, or undefined when the repository has none.
 * @throws Error naming the file when it is not valid.
 */
export async function readFlow(commands: Commands): Promise<Flow | undefined> {
  let text: string
  try { text = await commands.api(`contents/${FLOW_PATH}`, '-H', 'Accept: application/vnd.github.raw') }
  catch (error) { if (error instanceof CliError && error.code === 404) return undefined; throw error }
  const parsed = FlowSchema.safeParse(parse(text))
  if (!parsed.success) throw new Error(`${FLOW_PATH} is not valid: ${z.prettifyError(parsed.error)}`)
  return parsed.data
}

/** The routed reviewer: the first listed for an author outside the list, otherwise the first listed other than the author. */
export function reviewerFor(author: string, reviewers: readonly string[]): string | undefined {
  return reviewers.find(login => !sameName(login, author))
}
/**
 * Whether to request the routed reviewer on `head`: not while a request is outstanding, nor once they reviewed `head` or their
 * latest decision approves; a dismissal or a request for changes on an older head asks again.
 */
export function needsReview(reviewer: string, requested: readonly string[], reviews: readonly GithubComment[], head: string): boolean {
  if (requested.some(login => sameName(login, reviewer))) return false
  const own = reviews.filter(review => sameName(review.user.login, reviewer))
  if (own.some(review => review.commit_id === head)) return false
  const decision = own.filter(review => review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED' || review.state === 'DISMISSED').at(-1)
  return decision?.state !== 'APPROVED'
}

/** Reads a commit's check runs and commit statuses. */
export async function readChecks(commands: Commands, head: string, tally?: Tally): Promise<CommitChecks> {
  const pages = await commands.api(z.array(z.looseObject({ check_runs: z.array(z.unknown()) })), `commits/${head}/check-runs?per_page=100`,
    '--paginate', '--slurp')
  return { runs: validItems(CheckRunSchema, pages.flatMap(page => page.check_runs), tally),
    statuses: await commands.pages(StatusSchema, `commits/${head}/statuses?per_page=100`, tally) }
}
/** Required checks on a commit: those that concluded other than `success`, and those without a verdict yet. */
export interface Gate { failing: string[]; pending: string[] }
const skipped = (run: { conclusion: string | null }): boolean => run.conclusion === 'skipped'
/**
 * Classifies the required checks. A required check is a check run of `check_app` by that name, and a required status is a commit
 * status by that context: a same-named run of another App, or a same-named status, does not count. Each counts by its latest
 * run, except that a skipped run never replaces one that ran, since a run started while the pull request was a draft can finish
 * after the run of its ready state. A missing check is pending, and so is a skipped one: a check that skips itself on a draft has
 * no verdict until the pull request is ready.
 */
export function gateOf(checks: CommitChecks, merge: Pick<NonNullable<Flow['merge']>, 'require_checks' | 'require_statuses' | 'check_app'>): Gate {
  const gate: Gate = { failing: [], pending: [] }
  const latest = new Map<string, CommitChecks['runs'][number]>()
  for (const run of checks.runs) {
    if (run.app?.slug !== merge.check_app || !merge.require_checks.includes(run.name)) continue
    const kept = latest.get(run.name)
    if (!kept || (skipped(run) === skipped(kept) ? kept.id < run.id : skipped(kept))) latest.set(run.name, run)
  }
  for (const name of merge.require_checks) {
    const run = latest.get(name)
    const verdict = !run || run.status !== 'completed' || skipped(run) ? 'pending' : run.conclusion === 'success' ? 'success' : 'failing'
    if (verdict !== 'success') gate[verdict].push(name)
  }
  for (const context of merge.require_statuses) {
    const status = checks.statuses.find(item => item.context === context)
    const verdict = !status || status.state === 'pending' ? 'pending' : status.state === 'success' ? 'success' : 'failing'
    if (verdict !== 'success') gate[verdict].push(context)
  }
  return gate
}

/** Each reviewer's latest decision other than the author's, where an approval counts only from an account with write access. */
function decisions(reviews: readonly GithubComment[], author: string): Map<string, GithubComment> {
  const latest = new Map<string, GithubComment>()
  for (const review of reviews) {
    if (review.state !== 'APPROVED' && review.state !== 'CHANGES_REQUESTED' && review.state !== 'DISMISSED') continue
    if (sameName(review.user.login, author)) continue
    if (review.state === 'APPROVED' && !WRITERS.has(String(review.author_association ?? ''))) continue
    latest.set(review.user.login.toLowerCase(), review)
  }
  return latest
}
/**
 * What keeps an open pull request from merging now: `wait` while something may still change without anyone acting (no
 * approval of the head yet, required checks running, mergeability not computed), `refuse` with reasons while a required check
 * failed or a reviewer requests changes. An empty result merges.
 */
export function mergeDecision(pr: Pick<OpenPull, 'draft' | 'user' | 'head' | 'mergeable' | 'mergeable_state'>, reviews: readonly GithubComment[],
  gate: Gate): { refuse: string[]; wait: string[] } {
  const latest = [...decisions(reviews, pr.user.login).values()]
  const refuse = [...gate.failing.length ? [`required checks failed: ${gate.failing.join(', ')}`] : [],
    ...latest.filter(review => review.state === 'CHANGES_REQUESTED').map(review => `@${review.user.login} requests changes`)]
  const wait = [...pr.draft ? ['it is a draft'] : [],
    ...!latest.some(review => review.state === 'APPROVED' && review.commit_id === pr.head.sha) ? [`no approval covers ${pr.head.sha.slice(0, 7)}`] : [],
    ...gate.pending.length ? [`required checks have no result yet: ${gate.pending.join(', ')}`] : [],
    ...pr.mergeable !== true || !MERGEABLE.has(pr.mergeable_state ?? '') ? ['GitHub does not report it as mergeable'] : []]
  return { refuse, wait }
}

/** Issues of the same repository a pull request body closes with a GitHub closing keyword, such as `Fixes #12`. */
export function closingIssues(body: string | null | undefined, repository: string): number[] {
  const numbers = new Set<number>()
  const pattern = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([\w.-]+\/[\w.-]+)#|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|#)(\d+)\b/gi
  for (const match of (body ?? '').matchAll(pattern)) {
    const named = match[1] ?? match[2]
    if (!named || sameName(named, repository)) numbers.add(Number(match[3]))
  }
  return [...numbers]
}

/** The lines under `heading` up to the next `## ` heading, without HTML comments, or undefined when the body has no such heading. */
function section(body: string, heading: string): string | undefined {
  const lines = body.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)
  const start = lines.findIndex(line => line.trim() === heading)
  if (start < 0) return undefined
  const rest = lines.slice(start + 1)
  const end = rest.findIndex(line => /^## /.test(line))
  return (end < 0 ? rest : rest.slice(0, end)).join('\n')
}
/**
 * The notice for a pull request labelled with an evidence area whose evidence section, under `heading`, shows no image and does
 * not start a line with `N/A — no user-visible change`; undefined when it needs none. Images elsewhere in the body do not count.
 */
export function missingEvidence(pr: Pick<OpenPull, 'labels' | 'body'>, evidence: NonNullable<Flow['evidence']>): string | undefined {
  const areas = evidence.areas.filter(area => pr.labels.some(label => label.name === area))
  const found = section(pr.body ?? '', evidence.heading)
  if (!areas.length || found !== undefined && (/^\s*N\/A\s+—\s+no user-visible change\b/m.test(found) || /!\[[^\]]*\]\([^)]+\)|<img\b/i.test(found))) return undefined
  const where = found === undefined ? `has no \`${evidence.heading}\` section` : `has no image in its \`${evidence.heading}\` section`
  return `This pull request carries ${areas.map(area => `\`${area}\``).join(' and ')} but its description ${where}. Add before and after `
    + 'screenshots from a packaged build there, or state `N/A — no user-visible change` with a reason.'
}
/**
 * The files of a pull request that alter CI or the workflow declaration, by their new or previous path. Only the paths are
 * read: the file list with its patches can outgrow the command's output buffer.
 */
export async function guardedFiles(commands: Commands, number: number): Promise<string[]> {
  const paths = await commands.api(`pulls/${number}/files?per_page=100`, '--paginate', '--jq', '.[] | .filename, (.previous_filename // empty)')
  return [...new Set(paths.split('\n').filter(GUARDED))]
}

/**
 * Runs the declared workflow on each open pull request that is not a draft: requests the routed reviewer, posts once per head
 * commit which required checks failed and which evidence is missing, merges a pull request that may merge pinned to its head
 * commit, and closes the Issues its merges name. With a review section it runs only in the deployment whose account is listed
 * first, so one account merges; the other listed reviewers only review.
 */
export async function runFlow(ctx: SourceContext, commands: Commands, flow: Flow, tally?: Tally): Promise<void> {
  const { repository, github: { login } } = ctx.deployment
  if (flow.review && !sameName(flow.review.reviewers[0]!, login)) return
  await closePending(ctx, commands, repository)
  const base = flow.merge ? `&base=${encodeURIComponent(flow.merge.base)}` : ''
  const pulls = await commands.pages(OpenPullSchema, `pulls?state=open&per_page=100${base}`, tally)
  for (const pr of pulls) {
    if (pr.draft) continue
    const reviews = await commands.pages(CommentSchema, `pulls/${pr.number}/reviews?per_page=100`, tally)
    if (flow.review) await route(ctx, commands, pr, reviews, flow.review.reviewers)
    const evidence = flow.evidence && missingEvidence(pr, flow.evidence)
    if (evidence) notice(ctx, pr, 'evidence', evidence)
    if (flow.merge) await gateAndMerge(ctx, commands, pr, reviews, flow.merge, tally)
  }
}
async function route(ctx: SourceContext, commands: Commands, pr: OpenPull, reviews: GithubComment[], reviewers: string[]): Promise<void> {
  const reviewer = reviewerFor(pr.user.login, reviewers)
  const asked = KV.github.flowReview(pr.number)
  if (!reviewer || ctx.state.get(asked) === pr.head.sha) return
  if (!needsReview(reviewer, pr.requested_reviewers.map(user => user.login), reviews, pr.head.sha)) return
  try { await commands.api(z.unknown(), `pulls/${pr.number}/requested_reviewers`, '--method', 'POST', '-f', `reviewers[]=${reviewer}`) }
  catch (error) {
    // GitHub refuses a reviewer without access to the repository with a 4xx, which no retry changes.
    if (!(error instanceof CliError) || !error.code || error.code >= 500) throw error
    notice(ctx, pr, 'review', `Requesting a review from @${reviewer} failed: ${error.message}. Request a reviewer by hand.`)
    ctx.state.set(asked, pr.head.sha)
    return
  }
  // The Source skips the agent's own events, so a request the workflow makes of its own account reaches it here.
  if (sameName(reviewer, ctx.deployment.github.login)) await ctx.receive(routedReview(pr))
  ctx.state.set(asked, pr.head.sha)
}
async function gateAndMerge(ctx: SourceContext, commands: Commands, listed: OpenPull, reviews: GithubComment[], merge: NonNullable<Flow['merge']>,
  tally?: Tally): Promise<void> {
  // Checks are read only once an approval covers the head and nobody requests changes, which keeps a round's reads few.
  const reviewed = mergeDecision(listed, reviews, { failing: [], pending: [] })
  if (reviewed.refuse.length || reviewed.wait.some(reason => reason.startsWith('no approval'))) return
  const gate = gateOf(await readChecks(commands, listed.head.sha, tally), merge)
  if (gate.failing.length) {
    notice(ctx, listed, 'failing', `Approved, but not merging ${listed.head.sha.slice(0, 7)} while these required checks fail on it: `
      + `${gate.failing.join(', ')}. An approval does not override them. Push a fix, or re-run a check that failed for an unrelated reason.`)
    return
  }
  if (gate.pending.length) return
  // A change to CI or to this declaration could loosen the gate that merges it, whatever the token may push.
  if (!merge.allow_workflow_changes) {
    const guarded = await guardedFiles(commands, listed.number)
    if (guarded.length) {
      notice(ctx, listed, 'guarded', `Approved, but not merging ${listed.head.sha.slice(0, 7)}: it changes CI or the workflow declaration `
        + `(${guarded.map(path => `\`${path}\``).join(', ')}), so a person merges it.`)
      return
    }
  }
  // Only a single pull request's read reports mergeability.
  const pr = { ...listed, ...await commands.api(OpenPullSchema, `pulls/${listed.number}`) }
  if (pr.head.sha !== listed.head.sha) return
  const { refuse, wait } = mergeDecision(pr, reviews, gate)
  const tried = KV.github.flowMerge(pr.number)
  if (refuse.length || wait.length || ctx.state.get(tried) === pr.head.sha) return
  ctx.state.set(tried, pr.head.sha)
  let merged: z.infer<typeof MergeSchema>
  try {
    merged = await commands.api(MergeSchema, `pulls/${pr.number}/merge`, '--method', 'PUT', '-f', `sha=${pr.head.sha}`, '-f', `merge_method=${merge.method}`)
  } catch (error) {
    // GitHub refuses a merge its rules do not allow with a 4xx, which no retry changes; anything else is retried next round.
    if (!(error instanceof CliError) || !error.code || error.code >= 500) { ctx.state.set(tried, undefined); throw error }
    notice(ctx, pr, 'merge', `Merging ${pr.head.sha.slice(0, 7)} failed: ${error.message}. A person with merge rights can merge it.`)
    return
  }
  if (!merge.close_linked_issues) return
  ctx.state.set(KV.github.flowClose, { ...ctx.state.get(KV.github.flowClose), [pr.number]: { sha: merged.sha ?? pr.head.sha,
    issues: closingIssues(pr.body, ctx.deployment.repository) } })
  await closePending(ctx, commands, ctx.deployment.repository)
}
/** Closes the open Issues the workflow's merges name, as completed with a link to the merge; a failed close is retried next round. */
async function closePending(ctx: SourceContext, commands: Commands, repository: string): Promise<void> {
  const pending = { ...ctx.state.get(KV.github.flowClose) }
  for (const [number, { sha, issues }] of Object.entries(pending)) {
    for (const issue of issues) {
      // An Issue that is gone (404, 410) has nothing to close.
      const state = await commands.api(IssueStateSchema, `issues/${issue}`)
        .catch((error: unknown) => { if (error instanceof CliError && (error.code === 404 || error.code === 410)) return undefined; throw error })
      if (!state || state.pull_request || state.state !== 'open') continue
      await commands.api(z.unknown(), `issues/${issue}`, '--method', 'PATCH', '-f', 'state=closed', '-f', 'state_reason=completed')
      ctx.notify({ id: key('github-flow', 'closed', String(issue), number), channel: githubChannel(issue), kind: 'notice',
        text: `Closed by [#${number}](${githubPage(repository, Number(number), true)}), merged as ${sha}.` })
    }
    delete pending[number]
    ctx.state.set(KV.github.flowClose, pending)
  }
}
/**
 * The Trigger of a review the workflow routed to its own account, sent by the pull request's author, whom the Policy gates as
 * for any request that addresses the agent; one per head commit.
 */
export function routedReview(pr: Pick<OpenPull, 'number' | 'title' | 'body' | 'user' | 'html_url' | 'head'>): Trigger {
  return { id: key('github-flow', String(pr.number), 'review', pr.head.sha), source: SOURCE, threads: [{ source: SOURCE, id: String(pr.number) }],
    actor: { source: SOURCE, id: pr.user.login }, human: isHumanLogin(pr.user), at: new Date().toISOString(), addressed: 'mention',
    text: `This repository's review routing (${FLOW_PATH}) requested your review of this pull request by @${pr.user.login}.\n\n${pr.title ?? ''}\n\n${pr.body ?? ''}`.trimEnd(),
    channel: githubChannel(pr.number, pr.html_url), url: pr.html_url, meta: { number: pr.number, isPr: true, prAuthor: pr.user.login, kind: 'review_request' } }
}
/** Posts a notice on the pull request once per head commit and finding. */
function notice(ctx: SourceContext, pr: Pick<OpenPull, 'number' | 'head'>, finding: string, text: string): void {
  ctx.notify({ id: key('github-flow', String(pr.number), finding, pr.head.sha), channel: githubChannel(pr.number), kind: 'notice', text })
}
