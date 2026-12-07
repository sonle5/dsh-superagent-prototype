/** GitHub source kind definition, notification and repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { key, liveTicket, type Thread } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { GithubAccountsSchema } from '../deployment.ts'
import { CommandHeld, CliError, validItems, type Tally } from '../infra/commands.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, githubThreadContext, pullChecks, type CiSnapshot } from './github-read.ts'
import { branchCiTrigger, ciTrigger, commentTrigger, CommentSchema, githubAddress, IssueEventSchema, issueTrigger, IssueSchema, mentions, pullTrigger,
  assignmentTrigger, eventSender, reviewRequestTrigger, SOURCE }
  from './github-trigger.ts'
import { githubLink, sendGithub } from './github-channel.ts'
import type { GithubComment, Opened, PullRef } from './github-trigger.ts'
import { agentPull, observePull, pullsOf, readPull, type Pull } from './github-pull.ts'
import { sweepOwnPull } from './github-sweep.ts'
import { FLOW_PATH, readFlow, runFlow, type Flow } from './github-flow.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, pause, POLL_HORIZON_MS, pollThreads as pollEach } from './poll.ts'
import type { Localized, SourceKind } from './kind.ts'
import { z } from 'zod'

export { commentTrigger, type GithubComment } from './github-trigger.ts'
/** A notification of the agent account; `subject.url` is its Issue or PR and `latest_comment_url` its newest comment. */
const NotificationSchema = z.looseObject({
  repository: z.looseObject({ full_name: z.string() }), reason: z.string().nullish(),
  subject: z.looseObject({ url: z.string().nullish(), latest_comment_url: z.string().nullish() }),
})

const GithubConfigSchema = GithubAccountsSchema.extend({ pollSeconds: z.number().int().min(60).max(3600).default(60),
  idlePollSeconds: z.number().int().min(60).max(86400).default(600), failuresBeforeError: z.number().int().min(1).max(20).default(3),
  notifications: z.boolean().default(true), reviewRequests: z.boolean().default(false), assignments: z.boolean().default(false),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false), observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false), sweepSeconds: z.number().int().min(60).max(86400).default(3600),
  staleDraftSeconds: z.number().int().min(0).max(604800).default(3600), approvedSeconds: z.number().int().min(0).max(604800).default(3600),
  reviewGates: z.array(z.object({ name: z.string().min(1) }).strict()).default([]) }).strict()
export type GithubConfig = z.infer<typeof GithubConfigSchema>
/**
 * Names of the check runs and commit statuses that wait for review approval.
 * @param stored - The GitHub Source's stored configuration, if any.
 * @returns The configured review gate names.
 */
export const reviewGateNames = (stored: Record<string, unknown> | undefined): string[] =>
  GithubConfigSchema.shape.reviewGates.parse(stored?.reviewGates).map(gate => gate.name)
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'pull') return 'pulls'
  return meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review' ? 'comments' : undefined
}
export const githubKind: SourceKind<GithubConfig> = {
  kind: SOURCE,
  title: { zh: 'GitHub', en: 'GitHub' },
  description: { zh: '智能体的 GitHub 账号；接收仓库里发给它的通知、已订阅 Issue 与 PR 的讨论、CI 状态变化和 PR 合并关闭。', en: 'The agent\'s GitHub accounts; receives notifications to it in the repository, discussion on subscribed Issues and PRs, CI changes, and PR merge or close.' },
  schema: GithubConfigSchema,
  fields: [
    { key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+', label: { zh: '监听的仓库', en: 'Repository' },
      hint: { zh: '写作 owner/name。这个来源接收这个仓库的通知和讨论；保存时检查智能体账号能否推送到它，然后重启 dsh-superagent。', en: 'Written owner/name. This Source receives the repository\'s notifications and discussion; saving checks that the agent account can push to it, then restarts dsh-superagent.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitHub CLI', en: 'Agent GitHub CLI' },
      hint: { zh: '命令名或绝对路径，通常是用 GH_CONFIG_DIR 登录智能体账号的 gh 包装脚本。智能体以它登录的账号行事，执行器以 gh 调用它。保存时检查它登录的账号能否推送到仓库，然后重启 dsh-superagent。', en: 'A command name or absolute path, usually a gh wrapper signed in to the agent account through GH_CONFIG_DIR. The agent acts as the account it is signed in to, and the Executor calls it as gh. Saving checks that this account can push to the repository, then restarts dsh-superagent.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' }, hint: { zh: 'GitHub 要求更长间隔时以 GitHub 为准。', en: 'A longer interval requested by GitHub wins.' } },
    { key: 'idlePollSeconds', type: 'number', advanced: true, min: 60, max: 86400, label: { zh: '空闲讨论的轮询间隔 / 秒', en: 'Idle Thread polling interval / seconds' },
      hint: { zh: '没有进行中工单的已订阅 Issue 和 PR 最多每隔这么久读一次；点名智能体的消息仍随通知每轮到达。', en: 'A subscribed Issue or PR with no live Ticket is read at most this often; messages that address the agent still arrive with notifications every round.' } },
    { key: 'sweepSeconds', type: 'number', advanced: true, min: 60, max: 86400, label: { zh: '巡检间隔 / 秒', en: 'Sweep interval / seconds' },
      hint: { zh: '智能体为进行中工单开的 PR 最多每隔这么久检查一次：与目标分支冲突、工作停下后仍是草稿、已批准却没有合并。打开审查请求或指派时，也按这个间隔核对仍在等待智能体的请求。', en: 'A pull request the agent opened for a live Ticket is checked at most this often for a conflict with its base, a draft left after its work stopped, and an approval that does not merge. With review requests or assignments on, open requests to the agent are checked at this interval too.' } },
    { key: 'staleDraftSeconds', type: 'number', advanced: true, min: 0, max: 604800, label: { zh: '草稿 PR 停滞多久后提醒 / 秒', en: 'Draft pull request grace / seconds' },
      hint: { zh: '工单最后报告就绪、等待或放弃这么久后，它的 PR 仍是草稿时，提醒智能体完成或说明原因后关闭。', en: 'When a Ticket last reported ready, waiting or dropped this long ago and its pull request is still a draft, the agent is asked to finish it or close it with a reason.' } },
    { key: 'approvedSeconds', type: 'number', advanced: true, min: 0, max: 604800, label: { zh: '已批准未合并多久后说明 / 秒', en: 'Approved but not merging grace / seconds' },
      hint: { zh: '批准这么久后 PR 仍未在合并时，在 PR 上说明一次原因；每个提交最多一次。', en: 'When a pull request was approved this long ago and is not merging, the reason is posted on it once per commit.' } },
    { key: 'reviewGates', type: 'rows', advanced: true, label: { zh: '等待审查的检查', en: 'Checks that wait on a review' },
      columns: [{ key: 'name', type: 'text', label: { zh: '提交状态或检查名', en: 'Commit status or check name' } }],
      hint: { zh: '每行一个提交状态或检查名，例如 weighted approval。它们等待的审查要由 CI 完成的报告唤醒，所以只剩它们未完成时，PR 的 CI 就算完成。也请把这套策略发布的检查名一并列出，例如 weighted approval decision：它是另一个名字，漏了会因为自己的门禁拒绝智能体的批准。', en: 'One commit status or check name per line, such as weighted approval. The review they wait on is woken by the finished-CI report, so a pull request\'s CI counts as finished when only these are still pending. List every name the policy publishes too, such as weighted approval decision: it is a separate name, and an approval is refused on one left out.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' }, hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'notifications', type: 'switch', advanced: true, label: { zh: '读取账号通知', en: 'Read the account notification inbox' },
      hint: { zh: '回流账号的通知会带来较早的提及和订阅事件。细粒度令牌不支持此接口；关闭时请同时打开仓库级 Issue、PR 和评论轮询。', en: 'The account notification inbox supplies earlier mention and subscription events. Fine-grained tokens do not support this endpoint; when it is off, enable repository Issue, pull request and comment polling.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。', en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments and review comments on Issues and PRs that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。', en: 'Failures of the default branch\'s CI, and its recovery, are received, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'reviewRequests', type: 'switch', label: { zh: '把审查请求当作点名', en: 'Treat review requests as addressed' },
      hint: { zh: '打开后，有人在 PR 上请求智能体审查时，算作点名智能体的请求，请求人是发送者。随通知到达，并且每个巡检间隔核对一次仍在等待的审查请求。', en: 'A request that the agent review a pull request addresses the agent, with the requester as its sender. It arrives with notifications, and open pull requests still requesting the agent\'s review are checked once per sweep interval.' } },
    { key: 'assignments', type: 'switch', label: { zh: '把指派当作点名', en: 'Treat assignments as addressed' },
      hint: { zh: '打开后，有人把 Issue 或 PR 指派给智能体时，算作点名智能体的请求，指派人是发送者。随通知到达，并且每个巡检间隔核对一次指派给智能体的未关闭 Issue 和 PR。', en: 'Assigning the agent to an Issue or pull request addresses the agent, with the assigner as its sender. It arrives with notifications, and open Issues and pull requests assigned to the agent are checked once per sweep interval.' } }],
  // What the Source observes across the repository it receives in full; elsewhere, only what addresses the agent.
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...row ? { row } : {} }
  },
  health: ['github'],
  channel: { send: sendGithub, link: githubLink },
  threadContext: githubThreadContext,
  // `#12`, `12`, or the page of an Issue or PR, of any repository, names Thread 12.
  find: query => {
    const number = (/^#?(\d+)$/.exec(query.trim()) ?? /github\.com\/[^/]+\/[^/]+\/(?:pull|issues)\/(\d+)/.exec(query))?.[1]
    return { threads: number ? [`${SOURCE}:${number}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/) }).strict()).default([]),
      agents: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+(\[bot\])?$/) }).strict()).optional(),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+(\[bot\])?$/) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitHub 账号', en: 'GitHub accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+' }] },
    { key: 'agents', type: 'rows', label: { zh: '可以发起工作的智能体账号', en: 'Agents that may originate work' },
      hint: { zh: '名单里的智能体账号 @ 智能体、请求它审查 PR 或把 Issue、PR 指派给它时，和人一样算作明确的请求；但它不能停止工单，也不能在线程里跟进。', en: 'When an agent account on this list mentions the agent, requests its review or assigns it an Issue or pull request, that is an explicit request, like a person\'s; it cannot stop tickets or make follow-ups.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+(\\[bot\\])?' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: '名单里的机器人账号（例如 dependabot[bot]）的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收仓库里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。', en: 'A comment of a bot account on this list, such as dependabot[bot], becomes an inferred candidate for an assessment when the Source receives it: when it mentions the agent, or with Receive comments in the repository on. Such a comment never makes an explicit request or stops a ticket; other bots\' comments are not admitted.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+(\\[bot\\])?' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = GithubConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('pulls', { zh: '新 PR', en: 'New pull requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '这个来源监听的仓库，owner/name。智能体在这里开的 PR，分支最后一段是 DSH_SUPERAGENT_NAME 时（例如 agent/$DSH_SUPERAGENT_NAME）会关联到工单', en: 'The repository this Source watches, as owner/name. A PR the agent opens here from a branch whose last path segment is DSH_SUPERAGENT_NAME (for example agent/$DSH_SUPERAGENT_NAME) binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', description: { zh: '智能体的 GitHub 账号；gh 以它登录，除自动合并外的 GitHub 操作都用 gh，不用其他账号或凭据', en: 'The agent\'s GitHub account. gh is signed in to it; use gh for every GitHub operation except auto-merge, and never another account or credential' } },
      { key: 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 已经以智能体账号和这个邮箱提交，不要自己设置提交身份', en: 'Commit email of the agent\'s account. git here already commits as the agent\'s account with this email; never set a commit identity yourself' } },
      { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', description: { zh: '接下工单的 Issue 或 PR 编号；工单不是从 GitHub 来的时为空', en: 'Number of the Issue or PR that started the ticket; empty when the ticket did not start on GitHub' } },
      { key: 'DSH_SUPERAGENT_GITHUB_PR_HEAD', description: { zh: '接下工单的 PR 的 head 引用 refs/pull/<编号>/head；不是 PR 时为空', en: 'Head ref refs/pull/<number>/head of the PR that started the ticket; empty when it was not a PR' } },
    ],
    values: ({ deployment, trigger }) => {
      const number = trigger?.threads[0]?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      return { DSH_SUPERAGENT_GITHUB_REPOSITORY: deployment.repository, DSH_SUPERAGENT_GITHUB_ACCOUNT: deployment.github.login, DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: deployment.github.noreply, DSH_SUPERAGENT_GITHUB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITHUB_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/pull/${number}/head` : '' }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment ? {
    cli: { zh: `当前账号 @${deployment.github.login}`, en: `Current account @${deployment.github.login}` },
  } : {},
}
export const name = 'dsh-superagent-github'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(githubKind), 'github: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, githubKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('github', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
/** Returns an error health at once for an HTTP 401, which needs the agent account reconnected, or once `failures` consecutive polls fail; otherwise undefined so a single network interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  if (error instanceof CliError && error.code === 401) return health('error', 'githubUnauthorized')
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let interval = 60
  let failures = 0
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('github', health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<GithubConfig>(SOURCE)
    try {
      const github = ctx.github()
      // A token over its rate limit, or down to the reserve kept for queued writes, pauses reads instead of failing them.
      if (config && github.readsWait) {
        failures = 0
        const budget = github.budget
        ctx.report('github', { state: 'paused', detail: `GitHub reads pause while the token for @${github.login ?? 'the agent'} is rate-limited`
          + `${budget ? ` (${budget.remaining} left${budget.resetAt ? `, resets ${budget.resetAt}` : ''})` : ''}`, at: new Date().toISOString() })
        await pause(interval * 1000, signal)
        continue
      }
      if (config) interval = await pollRound(ctx, signal)
      else ctx.report('github', health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('github', failed)
    }
    await pause(Math.max(interval, ctx.config<GithubConfig>(SOURCE)?.pollSeconds ?? 60) * 1000, signal)
  }
}
interface Round {
  started: string; signal?: AbortSignal | undefined
  pulls: Map<number, Promise<Pull>>; read: Set<number>; failures: string[]; dropped: number[]; abandoned: number[]
  tally: Tally; flow?: Flow | undefined
}
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, pulls: new Map(), read: new Set(),
  failures: [], dropped: [], abandoned: [], tally: { skipped: 0 } })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
interface ExactComment { path: string; kind: 'conversation' | 'inline' | 'review' }
/**
 * A notified Issue or PR to read; `reviewRequested` and `assigned` are set when a notification reported a review request to
 * the agent or its assignment, which `reviewRequests` and `assignments` turn into Triggers.
 */
export interface Retry { since: string; pr: boolean; comment?: ExactComment; reviewRequested?: true; assigned?: true; failedAt?: string; attempts?: number }
const RETRY_WINDOW_MS = 24 * 3600_000
/** GitHub can surface a new Issue's mention after the polling cursor passed its `created_at`. */
const OPENED_GRACE_MS = 5 * 60_000
/** Outbound GitHub messages and worker `gh` writes carry this marker, so a deployment can share its operator's account without reading its own replies. */
const AGENT_MARKER = /<!--\s*dsh-superagent:[^>]+-->/i
/** True when GitHub returns HTTP 410 (Gone); HTTP 404 is retried because it can indicate revoked access to a private repository. */
const deleted = (error: unknown): boolean => error instanceof CliError && error.code === 410
const agentOutput = (login: string, user: { login: string }, body: string | null | undefined): boolean =>
  sameName(user.login, login) && AGENT_MARKER.test(body ?? '')
/**
 * A read GitHub does not answer while the token is over its rate limit: the round ends at once instead of recording the read
 * as failed, and the next round reads it again once the token works.
 */
export class GithubReadsHeld extends Error {}

/**
 * A read GitHub does not answer while the token is held: the step stops there instead of recording the read as failed, and
 * the next round reads it again once the token works. Any other failure is the caller's to record.
 */
export function rethrown(error: unknown): unknown {
  return error instanceof CommandHeld ? new GithubReadsHeld(error.message) : error
}
/** Records a failed read on the Thread and in the round; deleted (410) or abandoned (24h+) threads do not fail the round. */
function failed(ctx: SourceContext, round: Round, number: number, error: unknown, abandoned = false): void {
  if (error instanceof CommandHeld) throw new GithubReadsHeld(error.message)
  if (deleted(error)) round.dropped.push(number)
  else if (abandoned) round.abandoned.push(number)
  else round.failures.push(`#${number}: ${String(error)}`)
  ctx.threads.patch(`github:${number}`, { pollError: String(error) })
}
function included(raw: string): { headers: string; body: string } {
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  return { headers: raw.slice(0, split), body: raw.slice(split).trim() }
}
const ListedSchema = CommentSchema.extend({ issue_url: z.string().nullish(), pull_request_url: z.string().nullish() })
/** Repository-wide event streams; GitHub's `/issues` endpoint includes PRs, and `/issues/comments` covers issue and PR conversation comments (excluding inline review comments). */
const STREAMS = [
  { id: 'issues', observed: (config: GithubConfig) => config.observeIssues || config.observePulls, path: 'issues?state=all' },
  { id: 'comments', observed: (config: GithubConfig) => config.observeComments, path: 'issues/comments?' },
  { id: 'review-comments', observed: (config: GithubConfig) => config.observeComments, path: 'pulls/comments?' },
] as const
/** Polls repository-wide streams (new Issues/PRs, comments, default-branch CI); each stream reads from when it was switched on, resets when switched off, and fails independently. */
async function pollRepository(ctx: SourceContext, round: Round): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config) return
  for (const stream of STREAMS) {
    if (stopped(ctx, round)) return
    if (!stream.observed(config)) { ctx.state.set(KV.github.stream(stream.id), undefined); continue }
    try { await readStream(ctx, round, stream.id, stream.path, config) }
    catch (error) {
      if (stopped(ctx, round)) return
      // A token held mid-round ends the round at once; any other failure is the stream's, and the others still read.
      if (rethrown(error) instanceof GithubReadsHeld) throw rethrown(error)
      round.failures.push(`${stream.id}: ${String(error)}`)
    }
  }
  // When CI observation is turned off, clear the failure baseline but preserve the revision counter so future triggers have unique IDs.
  if (!config.observeCi) {
    const seen = ctx.state.get(KV.github.branchCi)
    ctx.state.set(KV.github.branchCi, seen && { revision: seen.revision })
    return
  }
  try { await pollBranchCi(ctx, round) }
  catch (error) { if (stopped(ctx, round)) return; throw rethrown(error) }
}
/**
 * Polls one repository-wide event stream (oldest first) since its cursor and steps the cursor to five seconds before the
 * newest item (`cursorAt`), relying on Trigger ID deduplication so repeated messages are no-ops. While the cursor stays
 * Repository lists always receive a full response. GitHub can answer a conditional request from an edge cache whose
 * representation predates a newly opened Issue or comment, silently losing the event. Items from before their kind was
 * switched on or beyond the horizon are ignored.
 */
async function readStream(ctx: SourceContext, round: Round, id: string, path: string, config: GithubConfig): Promise<void> {
  const name = KV.github.stream(id)
  const stored = ctx.state.get(name)
  const kinds = id === 'issues' ? [...config.observeIssues ? ['issues'] : [], ...config.observePulls ? ['pulls'] : []] : ['comments']
  const before = typeof stored?.started === 'object' ? stored.started : {}
  const started: Record<string, string> = Object.fromEntries(kinds.map(kind => [kind, before[kind] ?? round.started]))
  const horizon = Math.floor((Date.parse(round.started) - POLL_HORIZON_MS) / 3_600_000) * 3_600_000
  const since = new Date(Math.max(Date.parse(stored?.since ?? round.started), horizon)).toISOString()
  const listed = `${path}&sort=updated&direction=asc&per_page=100&since=${encodeURIComponent(since)}`
  const raw = await ctx.commands.reads().withSignal(round.signal).api(listed, '--include')
  const { headers, body } = included(raw)
  const items = validItems(ListedSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const { login } = ctx.deployment.github
  const fresh = (at: string | null | undefined, kind: string) =>
    kind in started && Date.parse(at ?? '') >= Math.max(Date.parse(started[kind]!), horizon)
  for (const item of items) {
    // Stopping mid-stream aborts before advancing the cursor so unread items are retried.
    if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
    if (id === 'issues') {
      const issue = IssueSchema.safeParse(item)
      const pr = issue.success && !!issue.data.pull_request
      if (!issue.success || !fresh(issue.data.created_at, pr ? 'pulls' : 'issues')) continue
      const trigger = pr ? pullTrigger(issue.data, login) : issueTrigger(issue.data, login)
      if (sameName(issue.data.user.login, login) && trigger.addressed !== 'mention') continue
      await ctx.receive(trigger)
      nameThread(ctx, issue.data.number, issue.data.title)
      continue
    }
    const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec((id === 'comments' ? item.issue_url : item.pull_request_url) ?? '')?.[1])
    if (!number || !fresh(item.updated_at ?? item.created_at, 'comments')) continue
    if (agentOutput(login, item.user, item.body)) continue
    const isPr = id === 'review-comments' || /\/pull\//.test(item.html_url ?? '')
    const ref = { number, isPr, ...item.html_url ? { url: item.html_url } : {} }
    const trigger = commentTrigger(item, ref, id === 'comments' ? 'conversation' : 'inline', login)
    if (trigger.text) await ctx.receive(trigger)
  }
  const newest = Math.max(...items.map(item => Date.parse(item.updated_at ?? '')).filter(Number.isFinite))
  const moved = Number.isFinite(newest) ? cursorAt(new Date(newest).toISOString()) : since
  const next = Date.parse(moved) > Date.parse(since) ? moved : since
  ctx.state.set(name, { since: next, started })
}
/** Polls default-branch CI checks, emitting a trigger only when the set of failing checks changes after the initial baseline. */
async function pollBranchCi(ctx: SourceContext, round: Round): Promise<void> {
  const commands = ctx.commands.reads().withSignal(round.signal)
  const { default_branch: branch } = await commands.api(z.looseObject({ default_branch: z.string() }), '')
  const head = await commands.api(z.looseObject({ sha: z.string() }), `commits/${encodeURIComponent(branch)}`)
  const snapshot = await pullChecks(commands, head.sha, round.tally)
  const previous = ctx.state.get(KV.github.branchCi)
  // The first observation after switching on or renaming the default branch establishes the baseline.
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  // Retain previous failures while checks are still running so recovery is reported only once all checks pass.
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const summary = ciSummary(snapshot, branch, `github/commits/${head.sha}/checks`)
    const url = `https://github.com/${ctx.deployment.repository}/commit/${head.sha}`
    await ctx.receive(branchCiTrigger(branch, head.sha, revision, summary, url))
    ctx.threads.describe(`github:ci:${branch}`, { label: `CI on ${branch}`, facts: { ci: ciFact(counts) } })
  }
  ctx.state.set(KV.github.branchCi, { branch, failures: now, revision })
}
/**
 * One polling round: notifications, then observed repository streams, then open requests to the agent, then the PRs of open
 * tickets with their CI, then
 * subscribed Threads. Each step and each Issue, PR, or Thread fails independently so all steps run before the round fails.
 * Other read failures (including 404) fail the round toward the error threshold, whereas deleted (410) or abandoned
 * (24h+) threads are recorded only on the thread and in health detail.
 * @returns the polling interval requested by GitHub, in seconds.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const round = newRound(signal)
  const config = ctx.config<GithubConfig>(SOURCE)
  const notified = config?.notifications === false
    ? { value: { count: 0, interval: Math.max(60, config.pollSeconds) } }
    : await pollNotifications(ctx, round).then(value => ({ value }), (error: unknown) => ({ error }))
  await pollRepository(ctx, round)
  await reconcileRequests(ctx, round)
  await pollFlow(ctx, round)
  await pollTicketPulls(ctx, signal, round)
  await pollThreads(ctx, signal, round)
  if ('error' in notified) throw notified.error
  const { count, interval } = notified.value
  if (signal?.aborted) return interval
  if (round.failures.length) throw new Error(`${round.failures.length} GitHub reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const named = (numbers: number[]) => [...new Set(numbers)].sort((a, b) => a - b).map(number => `#${number}`).join(', ')
  const dropped = (round.dropped.length ? `; deleted on GitHub: ${named(round.dropped)}` : '')
    + (round.abandoned.length ? `; dropped after their reads kept failing: ${named(round.abandoned)}` : '')
    + (round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : '')
  ctx.report('github', { state: 'ready',
    detail: `${config?.notifications === false ? 'Repository polling' : `${count} notifications`}; next poll ≥ ${interval}s${dropped}`,
    at: round.started })
  return interval
}
/** Reads notifications since the cursor and each Issue or PR they name, advancing the cursor atomically with the retry map for failed reads; deleted (410) Issues are dropped once their error is recorded. */
async function pollNotifications(ctx: SourceContext, round: Round): Promise<{ count: number; interval: number }> {
  const { state } = ctx
  const commands = ctx.commands.reads().withSignal(round.signal)
  const since = state.get(KV.github.since) ?? round.started
  if (state.get(KV.github.since) === undefined) state.set(KV.github.since, since)
  const { repository } = ctx.deployment
  const path = `notifications?all=true&per_page=50&since=${encodeURIComponent(since)}`
  const raw = await commands.api(path, '--include')
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  const headers = raw.slice(0, split)
  const body = raw.slice(split).trim()
  const asked = Number(/x-poll-interval:\s*(\d+)/i.exec(headers)?.[1] ?? 60)
  const interval = Math.max(60, Number.isFinite(asked) ? asked : 60)
  const notifications = /rel="next"/.test(headers)
    ? await commands.pages(NotificationSchema, path, round.tally)
    : validItems(NotificationSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const retries = { ...state.get(KV.github.retries) }
  // Failed items from the previous round run first, followed by newly notified items in chronological order; each is read once.
  const items = new Map(Object.entries(retries).map(([number, retry]) => [Number(number), retry]))
  for (const notification of notifications.reverse()) {
    if (!sameName(notification.repository.full_name, repository)) continue
    const address = githubAddress(notification.subject.url ?? '', repository)
    if (!address || address.discussion) continue
    const { number, pr } = address
    const previous = items.get(number)
    const comment = exactComment(notification.subject.latest_comment_url, repository)
    items.set(number, { ...previous, since: previous?.since ?? [state.get(KV.github.cursor(number)) ?? since, since].sort().at(-1)!,
      pr, ...comment ? { comment } : {}, ...notification.reason === 'review_requested' ? { reviewRequested: true as const } : {},
      ...notification.reason === 'assign' ? { assigned: true as const } : {} })
  }
  for (const [number, item] of items) {
    if (stopped(ctx, round)) return { count: notifications.length, interval }
    round.read.add(number)
    try {
      await readNotified(ctx, round, number, item)
      delete retries[number]
    } catch (error) {
      if (stopped(ctx, round)) return { count: notifications.length, interval }
      const retry = { ...item, failedAt: item.failedAt ?? round.started, attempts: (item.attempts ?? 0) + 1 }
      // Abandon notification retries after 24 hours of failures so a permanently unreadable thread does not hold source health in error; its cursor stays so a later notification or thread poll still reads what was missed.
      const abandoned = Date.parse(round.started) - Date.parse(retry.failedAt) >= RETRY_WINDOW_MS
      failed(ctx, round, number, error, abandoned)
      if (!deleted(error) && !abandoned) { retries[number] = retry; continue }
      delete retries[number]
    }
  }
  ctx.atomic(() => { state.set(KV.github.since, cursorAt(round.started)); state.set(KV.github.retries, retries) })
  return { count: notifications.length, interval }
}
async function readNotified(ctx: SourceContext, round: Round, number: number, item: Retry): Promise<void> {
  const { since } = item
  let isPr = item.pr
  if (!isPr) {
    const issue = await ctx.commands.reads().withSignal(round.signal).api(IssueSchema, `issues/${number}`)
    // `issues/<n>` also returns PRs with `pull_request` set; handle them in the PR branch below.
    isPr = !!issue.pull_request
    if (!isPr) {
      // An Issue opened by someone other than the agent near the cursor brings its body so a mention in it reaches the gate.
      // A mention added by a later edit to the body is not read: only the author can be the actor of the body.
      const { login } = ctx.deployment.github
      const opened = Date.parse(issue.created_at) >= Date.parse(since) - OPENED_GRACE_MS
        && (!sameName(issue.user.login, login) || mentions(issue.body ?? '', login))
      if (opened) await ctx.receive(issueTrigger(issue, login))
      await intakeRequests(ctx, round, issue, false, item)
      const ref = { number, isPr: false, url: issue.html_url }
      await intakeComments(ctx, ref, since, round)
      await intakeExactComment(ctx, round, ref, item.comment)
      nameThread(ctx, number, issue.title)
    }
  }
  if (isPr) {
    const pr = await pull(ctx, round, number)
    // Emit a PR description trigger for PRs opened since the cursor; its ID is the same as the one produced by the repository PR stream.
    const { login } = ctx.deployment.github
    if (pr.created_at && Date.parse(pr.created_at) >= Date.parse(since)
      && (!sameName(pr.user.login, login) || mentions(pr.body ?? '', login))) {
      const opened = { number, title: pr.title ?? '', body: pr.body, user: pr.user, created_at: pr.created_at, html_url: pr.html_url }
      await ctx.receive(pullTrigger(opened, login))
    }
    await intakeRequests(ctx, round, { number, title: pr.title ?? '', body: pr.body, user: pr.user, created_at: pr.created_at ?? '',
      html_url: pr.html_url }, true, item, pr.head.sha)
    const ref = { number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }
    await intakeComments(ctx, ref, since, round)
    await intakeExactComment(ctx, round, ref, item.comment)
    if (pr.title) nameThread(ctx, number, pr.title)
  }
  ctx.state.set(KV.github.cursor(number), cursorAt(round.started))
  ctx.threads.patch(`github:${number}`, { pollError: undefined })
}
/**
 * Takes in each request since the item's cursor that the agent review the PR or take the Issue or PR, with the requester or
 * assigner as its actor, for the notified reasons whose switches are on; the agent's own requests are skipped.
 */
async function intakeRequests(ctx: SourceContext, round: Round, opened: Opened, isPr: boolean, item: Retry, head?: string): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  const review = isPr && !!item.reviewRequested && !!config?.reviewRequests
  const assign = !!item.assigned && !!config?.assignments
  if (!review && !assign) return
  const { login } = ctx.deployment.github
  const events = await ctx.commands.reads().withSignal(round.signal).pages(IssueEventSchema, `issues/${opened.number}/events?per_page=100`, round.tally)
  for (const event of events) {
    if (Date.parse(event.created_at) < Date.parse(item.since) - OPENED_GRACE_MS || sameName(eventSender(event).login, login)) continue
    if (review && event.event === 'review_requested' && event.requested_reviewer && sameName(event.requested_reviewer.login, login)) {
      await ctx.receive(reviewRequestTrigger(opened, event, head))
    } else if (assign && event.event === 'assigned' && event.assignee && sameName(event.assignee.login, login)) {
      await ctx.receive(assignmentTrigger(opened, isPr, event))
    }
  }
}
const OpenRequestSchema = IssueSchema.extend({ requested_reviewers: z.array(z.looseObject({ login: z.string() })).nullish() })
/**
 * At most once per `sweepSeconds`, takes in the open Issues and PRs assigned to the agent and the open PRs requesting its
 * review, for the switches that are on, so a request GitHub delivered no notification for still arrives. Every request
 * event of each is read; Trigger IDs make repeats duplicates. A failed listing fails the round and is retried next round.
 */
async function reconcileRequests(ctx: SourceContext, round: Round): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config || (!config.reviewRequests && !config.assignments)) return
  const now = Date.parse(round.started)
  if (now - Date.parse(ctx.state.get(KV.github.reconcile) ?? '') < config.sweepSeconds * 1000) return
  const { login } = ctx.deployment.github
  const commands = ctx.commands.reads().withSignal(round.signal)
  const since = new Date(0).toISOString()
  const items = new Map<number, { opened: Opened; retry: Retry }>()
  try {
    if (config.assignments) {
      for (const issue of await commands.pages(OpenRequestSchema, `issues?assignee=${encodeURIComponent(login)}&state=open&per_page=100`, round.tally)) {
        items.set(issue.number, { opened: issue, retry: { since, pr: !!issue.pull_request, assigned: true } })
      }
    }
    if (config.reviewRequests) {
      for (const pull of await commands.pages(OpenRequestSchema, 'pulls?state=open&per_page=100', round.tally)) {
        if (!pull.requested_reviewers?.some(reviewer => sameName(reviewer.login, login))) continue
        const retry = items.get(pull.number)?.retry
        items.set(pull.number, { opened: pull, retry: { ...retry, since, pr: true, reviewRequested: true } })
      }
    }
  } catch (error) {
    if (!stopped(ctx, round)) { const held = rethrown(error); if (held instanceof GithubReadsHeld) throw held; round.failures.push(`open requests: ${String(error)}`) }
    return
  }
  let complete = true
  for (const [number, { opened, retry }] of items) {
    if (stopped(ctx, round)) return
    const head = retry.reviewRequested && retry.pr ? await pull(ctx, round, number).then(pr => pr.head.sha).catch((): undefined => undefined) : undefined
    try { await intakeRequests(ctx, round, opened, retry.pr, retry, head) }
    catch (error) { complete = false; if (!stopped(ctx, round)) failed(ctx, round, number, error) }
  }
  if (complete) ctx.state.set(KV.github.reconcile, round.started)
}
/** Reads and observes a PR at most once per polling round. */
function pull(ctx: SourceContext, round: Round, number: number): Promise<Pull> {
  let read = round.pulls.get(number)
  if (!read) {
    read = readPull(ctx, number, round.signal).then(async pr => { await observePull(ctx, pr); return pr })
    round.pulls.set(number, read)
  }
  return read
}
/**
 * Extracts an exact comment endpoint from a notification without allowing another repository.
 * GitHub uses repository-level endpoints for Issue and review comments, and some Enterprise versions use nested forms.
 */
function exactComment(url: string | null | undefined, repository: string): ExactComment | undefined {
  if (!url) return
  let parsed: URL
  try { parsed = new URL(url) }
  catch { return }
  if (parsed.origin !== 'https://api.github.com') return
  const [root, owner, name, ...rest] = parsed.pathname.split('/').filter(Boolean)
  if (root !== 'repos' || !sameName(`${owner ?? ''}/${name ?? ''}`, repository)) return
  const path = rest.join('/')
  if (/^(?:issues\/comments|issues\/\d+\/comments)\/\d+$/.test(path)) return { path, kind: 'conversation' }
  if (/^(?:pulls\/comments|pulls\/\d+\/comments)\/\d+$/.test(path)) return { path, kind: 'inline' }
  if (/^pulls\/\d+\/reviews\/\d+$/.test(path)) return { path, kind: 'review' }
}
/** Reads the exact comment named by a notification, even when its timestamp is older than an already advanced cursor. */
async function intakeExactComment(ctx: SourceContext, round: Round, ref: PullRef, exact?: ExactComment): Promise<void> {
  if (!exact) return
  const commands = ctx.commands.reads().withSignal(round.signal)
  let comment: GithubComment
  try { comment = await commands.api(CommentSchema, exact.path) }
  catch (error) {
    // The notification remains after GitHub deletes its latest comment. Its other discussion was already read above.
    if (error instanceof CliError && (error.code === 404 || error.code === 410)) return
    throw error
  }
  const { login } = ctx.deployment.github
  if (agentOutput(login, comment.user, comment.body)) return
  const trigger = commentTrigger(comment, ref, exact.kind, login)
  if (trigger.text) await ctx.receive(trigger)
}
async function intakeComments(ctx: SourceContext, ref: PullRef, since: string, round: Round): Promise<void> {
  const commands = ctx.commands.reads().withSignal(round.signal)
  const { login } = ctx.deployment.github
  const kinds = ref.isPr ? ['conversation', 'inline', 'review'] as const : ['conversation'] as const
  for (const kind of kinds) {
    const suffix = `&since=${encodeURIComponent(since)}`
    const path = kind === 'conversation' ? `issues/${ref.number}/comments?per_page=100${suffix}` : kind === 'inline' ? `pulls/${ref.number}/comments?per_page=100${suffix}` : `pulls/${ref.number}/reviews?per_page=100`
    const comments = await commands.pages(CommentSchema, path, round.tally)
    for (const comment of comments) {
      // Stopping mid-read throws so the thread's cursor stays where it was.
      if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
      const timestamp = Date.parse(comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? '')
      if (!Number.isFinite(timestamp) || timestamp < Date.parse(since)) continue
      if (agentOutput(login, comment.user, comment.body)) continue
      // A review decision without a body still reaches the ticket: a worker may be waiting for that approval.
      const trigger = commentTrigger(comment, ref, kind, login)
      if (trigger.text) await ctx.receive(trigger)
    }
  }
}
/** Polls the PRs of open tickets with their CI, and sweeps those the agent opened (see `sweepOwnPull`). */
export async function pollTicketPulls(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  const numbers = [...new Set(ctx.tickets.open().flatMap(ticket => pullsOf(ticket, true)))]
  for (const number of numbers) {
    if (stopped(ctx, round)) return
    try {
      const pr = await pull(ctx, round, number)
      if (pr.state === 'closed' || pr.merged) continue
      const ci = await pollChecks(ctx, round, number, pr)
      const owner = ctx.tickets.open().find(ticket => ticket.follows?.some(item => item.own && !item.closed && item.thread === `${SOURCE}:${number}`))
      const config = ctx.config<GithubConfig>(SOURCE)
      if (owner && config && agentPull(pr, ctx.deployment)) {
        await sweepOwnPull(ctx, ctx.commands.reads().withSignal(round.signal), owner, pr, ci, { ...config, declaredMerge: !!round.flow?.merge },
          Date.parse(round.started), round.tally)
      }
    } catch (error) { if (!stopped(ctx, round)) failed(ctx, round, number, rethrown(error)) }
  }
}
/** Runs the review and merge workflow the repository declares, if it declares one; a failure fails the round. */
async function pollFlow(ctx: SourceContext, round: Round): Promise<void> {
  if (stopped(ctx, round)) return
  const commands = ctx.commands.reads().withSignal(round.signal)
  try {
    round.flow = await readFlow(commands)
    if (round.flow) await runFlow(ctx, commands, round.flow, round.tally)
  } catch (error) { if (!stopped(ctx, round)) { const held = rethrown(error); if (held instanceof GithubReadsHeld) throw held; round.failures.push(`${FLOW_PATH}: ${String(error)}`) } }
}
/**
 * Polls a PR's CI checks. After the first observation, a Trigger reports a change in the failing checks, or the checks of a head
 * finishing, once per head even when none failed; progress of running checks is not reported. While checks run and none fail,
 * the failures of the previous observation are kept, so a new head repeats no failure it shares with the previous head until its
 * checks finish.
 * @returns the checks read.
 */
async function pollChecks(ctx: SourceContext, round: Round, number: number, pr: Pull): Promise<CiSnapshot> {
  const snapshot = await pullChecks(ctx.commands.reads().withSignal(round.signal), pr.head.sha, round.tally)
  const fingerprint = key(JSON.stringify(snapshot))
  const previous = ctx.state.get(KV.github.ci(number))
  if (previous?.fingerprint === fingerprint) return snapshot
  const counts = ciCounts(snapshot)
  const failures = ciFailures(snapshot)
  // State written before `failures` was recorded is a baseline, like no state.
  const known = previous?.failures
  const now = failures.length || !counts.running ? failures : known ?? []
  // A head is finished once its checks ran and all passed or failed, so a head first seen with no checks is reported once they finish.
  const total = snapshot.checks.length + snapshot.statuses.length
  const gates = new Set(ctx.config<GithubConfig>(SOURCE)?.reviewGates.map(gate => gate.name))
  const awaited = ciCounts({ ...snapshot, checks: snapshot.checks.filter(check => !gates.has(check.name)),
    statuses: snapshot.statuses.filter(status => !gates.has(status.context)) }).running
  const finished = awaited || total === 0 ? previous?.finished : pr.head.sha
  let revision = previous?.revision ?? 0
  if (known && (JSON.stringify(now) !== JSON.stringify(known) || finished !== previous?.finished)) {
    revision += 1
    await ctx.receive(ciTrigger(pr, revision, ciSummary(snapshot, `PR #${number}`, `github/pulls/${number}/checks`), finished === pr.head.sha))
  }
  ctx.state.set(KV.github.ci(number), { fingerprint, revision, failures: now, ...finished ? { finished } : {} })
  ctx.threads.describe(`github:${number}`, { facts: { ci: ciFact(counts) } })
  return snapshot
}
function nameThread(ctx: SourceContext, number: number, title: string): void {
  ctx.threads.patch(`github:${number}`, { title })
  ctx.threads.describe(`github:${number}`, { label: `#${number} ${title}`, facts: { number: { value: `#${number}` } } })
}
/**
 * True when no live Ticket subscribes `thread` and its last read is under `idlePollSeconds` old. The read cursor makes a
 * skipped round lose nothing: the next read starts from it. Notifications still deliver mentions on every round.
 */
function restingIdle(ctx: SourceContext, thread: Thread, now: number): boolean {
  if (thread.subscriptions.some(id => { const ticket = ctx.tickets.get(id); return !!ticket && liveTicket(ticket) })) return false
  const read = Date.parse(ctx.state.get(KV.github.cursor(Number(thread.ref.id))) ?? '')
  return now - read < (ctx.config<GithubConfig>(SOURCE)?.idlePollSeconds ?? 600) * 1000
}
/**
 * Polls subscribed Issue and PR Threads not already read in this round, reading a Thread without a live Ticket at most once
 * per `idlePollSeconds`; a deleted (410) Issue is still polled within the horizon (costing one read) and does not fail the round.
 */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  const now = Date.parse(round.started)
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    try { await pollThread(ctx, round, thread) }
    catch (error) {
      if (stopped(ctx, round)) throw error
      const held = rethrown(error)
      if (held instanceof GithubReadsHeld) throw held
      if (deleted(error)) round.dropped.push(Number(thread.ref.id)); else round.failures.push(`${thread.key}: ${String(error)}`)
      throw error
    }
  }, thread => round.read.has(Number(thread.ref.id)) || restingIdle(ctx, thread, now))
}
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  // The default branch's CI Thread has no Issue or PR to read; its CI arrives as Triggers.
  if (thread.ref.id.startsWith('ci:')) return
  const number = Number(thread.ref.id)
  if (!number) throw new Error('Subscribed thread has no GitHub issue or PR number')
  round.read.add(number)
  if (typeof thread.meta.isPr !== 'boolean' || typeof thread.meta.title !== 'string') {
    const issue = await ctx.commands.reads().withSignal(round.signal).api(IssueSchema, `issues/${number}`)
    ctx.threads.patch(thread.key, { number, isPr: !!issue.pull_request, url: issue.html_url })
    if (issue.title) nameThread(ctx, number, issue.title)
    thread = ctx.threads.get(thread.key) ?? thread
  }
  const checkpoint = KV.github.cursor(number)
  const since = ctx.state.get(checkpoint) ?? thread.createdAt
  if (thread.meta.isPr === true) {
    const pr = await pull(ctx, round, number)
    await intakeComments(ctx, { number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round)
  } else await intakeComments(ctx, { number, isPr: false }, since, round)
  ctx.state.set(checkpoint, cursorAt(round.started))
}
