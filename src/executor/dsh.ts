/** DSH executor: manages one persistent worker session and workspace directory per ticket. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { mkdir, rm, rmdir, stat } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { key, latestAssignment, latestReport, liveTicket, runningAssignment, threadKey, UserError, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, AssignmentFailure, EngineForExecutor, Execution, Executor, Mandate, PolicyEffect, StoppedWork,
  Ticket, TicketInput, Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Machine } from '../deployment.ts'
import { markReview, runAsWorker, ticketTemp, unmarkReview, verifyDirectory } from '../infra/environment.ts'
import type { Settings } from '../policy.ts'
import type { Store } from '../app/store.ts'
import { Later, type EffectPayloads, type Effects, type ResultSettlement } from '../app/effects.ts'
import { executionRoot, type Variable } from '../app/execution-environment.ts'
import type { Sessions } from '../app/sessions.ts'
import { WorktreeNameSchema } from '../app/assessment.ts'
import { briefFailure, resultRelay, unpushedWorkNotice, workspaceRemovedNotice } from '../app/notices.ts'
import type { HealthEntry } from '../infra/health.ts'
import { cancelled, collectJob, killJobs, resumeSubagents, runningJobs, runningWork, stopBackground, stopSubagents, subagentsWork,
  tellSubagent, until, untilQuiet } from './background.ts'
import { costsCredits, hardRoute, limited, type LimitHolds } from '../app/limit-holds.ts'
import { readBudget, ticketProviderId, type TicketMeters, type TicketUsage } from '../app/ticket-meter.ts'
import type { LivePages } from '../app/live-page.ts'

const now = (): string => new Date().toISOString()
/** Returns the worker session ID (`worker-<ticketId>`) for a ticket. */
export const workerSessionId = (ticketId: string): string => `worker-${ticketId}`
/** Returns the ticket ID for a worker session ID (`worker-<ticketId>`), or undefined for non-worker sessions. */
export const ticketOfSession = (sessionId: string): string | undefined => sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined
/** Whether `path` exists for the host process. */
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false)
/** Maximum runtime for a workspace prepare command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Maximum runtime for an ended ticket's finish command; it starts longer work detached. */
const FINISH_TIMEOUT_MS = 10 * 60_000
/**
 * How long a launch waits for its ticket's meter key, and an ended ticket for its meter spend, from the gateway, which looks for
 * what Tickets need every few seconds.
 */
const METER_TIMEOUT_MS = 2 * 60_000
/**
 * How often the wake of an open ticket looks (`executor.wake`, `executor.wakeMinutes`): it runs the wake command once a look,
 * and the timer's wake comes at the first look past its minutes.
 */
const WAKE_CHECK_MS = 2 * 60_000
/** While a detached writer awaits a reply, for at most one ordinary check interval per submit. */
const WAKE_WRITER_MS = 10_000
/** Maximum runtime for the wake command. */
const WAKE_TIMEOUT_MS = 2 * 60_000
/**
 * How long a look waits for the gateway to read a metered ticket's spend so far. The gateway asks every few seconds, one deployment
 * and one ticket after another, so a busy one can take longer: that look then runs the wake command without the spend, and the next
 * one asks again.
 */
const WAKE_SPEND_MS = 20_000
/** What the first line of the wake command's output starts with: the point it read up to, which its next look gets back. */
const WAKE_CURSOR = 'cursor:'
/** Character limit for the changes one look of the wake command tells a worker. */
const WAKE_CHARS = 8000
/** The page footer the wake command prints after the changes it lists. */
const WAKE_PAGE = 'The page as it is now: `compiler-bench view`'
/** The marker the compiler ends a change line with, naming the agent that sent it. */
const WAKE_SENDER = / \[sender=([A-Za-z0-9_.:@-]+)\]$/
const DETACHED_SUBMIT = /\bsubmit (\d{1,10}-\d{1,20}) runs detached\b/g
/** Limit stored hints from shell output; the ordinary cursor still covers every submission. */
const WAKE_SUBMIT_HINTS = 256
/** The newest lines one look tells the worker within `WAKE_CHARS`, the footer, and how many older lines it left out. */
type WakeFit = { lines: string[]; older: number; footer?: string }
/** Says how many older change lines a wake left out, as the compiler's `changes` command does. */
const wakeLeftOut = (older: number): string => `- ${older} older changes are left out; the page has the state now`
/**
 * Keeps the newest lines and the page footer that fit with any count line within `WAKE_CHARS`, counting the `older` lines
 * already left out. The footer stays even when no line fits.
 */
function wakeFit(lines: string[], footer?: string, older = 0): WakeFit {
  const joined = (shown: string[], left: number): string =>
    [...(left ? [wakeLeftOut(left)] : []), ...shown, ...(footer ? [footer] : [])].join('\n')
  let kept: string[] = []
  for (let index = lines.length - 1; index >= 0; index--) {
    const shown = [lines[index]!, ...kept]
    if (joined(shown, older + lines.length - shown.length).length > WAKE_CHARS) break
    kept = shown
  }
  return { lines: kept, older: older + lines.length - kept.length, ...(footer ? { footer } : {}) }
}
/** One wake check's message: what it found, any older lines left out, the newest lines, and the footer. */
function wakeText(at: string, fit: WakeFit): string {
  return `The deployment's wake check (executor.wake) found, at ${at}:\n`
    + [...(fit.older ? [wakeLeftOut(fit.older)] : []), ...fit.lines, ...(fit.footer ? [fit.footer] : [])].join('\n')
}
/** How long the wake command fails without a break before its worker, which then hears of no change, is told so. */
const WAKE_FAILED_MS = 10 * 60_000
/** Maximum runtime for the check for unpushed work, whose `git ls-remote` calls reach the network. */
const UNPUSHED_TIMEOUT_MS = 2 * 60_000
/** How often the workspaces that ended tickets kept are checked again. */
const SWEEP_MS = 10 * 60_000
/** Removes the workspace `$1` and, when it is a linked git worktree, prunes its record from the repository it belongs to. */
const REMOVE_WORKSPACE = 'common=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || common=; rm -rf -- "$1" && '
  + 'if [ -n "$common" ] && [ -d "$common" ]; then git --git-dir="$common" worktree prune; fi'
/**
 * Prints, for each git repository in the directory `$1` (its own and nested ones, found by their `.git` entry), the repository
 * path, branch and HEAD, then its uncommitted changes and up to 20 commits of HEAD that no ref of its remotes holds now, as
 * `git ls-remote` lists them; prints nothing when every repository is clean and pushed, or when there is none. A commit pushed
 * and then reset away on the remote counts as unpushed. A failing git command, including an unreachable remote, fails the script.
 */
export const UNPUSHED_WORK = 'export GIT_TERMINAL_PROMPT=0; '
  + 'work() { git -C "$1" status --porcelain || return 1; git -C "$1" rev-parse -q --verify HEAD >/dev/null || return 0; heads=; '
  + 'for remote in $(git -C "$1" remote); do refs=$(git -C "$1" ls-remote "$remote") || return 1; '
  + 'heads="$heads$(printf "%s\\n" "$refs" | cut -f1)\n"; done; '
  + '{ echo HEAD; echo --not; printf "%s" "$heads"; } | git -C "$1" log --ignore-missing --stdin --format="%h %s" -n 20; }; '
  + 'find "$1" -name .git -prune -print | while IFS= read -r git; do repo=${git%/.git}; out=$(work "$repo") || exit 1; '
  + '[ -z "$out" ] || printf "%s on %s at %s:\\n%s\\n" "$repo" "$(git -C "$repo" symbolic-ref -q --short HEAD || echo "a detached HEAD")" '
  + '"$(git -C "$repo" rev-parse -q --short --verify HEAD || echo "no commit")" "$out"; done'
/** Maximum transient retry attempts for a launch or worker turn, and the initial backoff before resuming a turn. */
const TRANSIENT_TRIES = 3, TRANSIENT_BACKOFF_MS = 15_000
/**
 * A worker turn held while its model provider cools down after a `429 model_cooldown` retries this many times in place, its
 * backoff doubling from `COOLDOWN_BACKOFF_MS` up to `COOLDOWN_BACKOFF_LIMIT_MS`, before the failure is reported: the turn
 * goes on by itself once the provider takes it again, and the ticket keeps its state and claim while it waits (about an hour).
 */
const COOLDOWN_TRIES = 12, COOLDOWN_BACKOFF_MS = 15_000, COOLDOWN_BACKOFF_LIMIT_MS = 5 * 60_000
/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
const BACKGROUND_LIMIT_MS = 60 * 60_000
/** How long a host stop waits for the workers' background work to stop. */
const SHUTDOWN_STOP_MS = 10_000
/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
const SLOT_WAIT_MS = 5000
/**
 * Whether a ticket's worker handed off to a person: its last word was its result, a question for a person, or a blocked or
 * failed report. An Input delivered after its result or question, or to an Assignment that has not reported, is new work.
 */
const handedOff = (ticket: Ticket): boolean => {
  const assignment = runningAssignment(ticket), report = assignment?.report
  const since = !!assignment?.deliveredAt && (!report || assignment.deliveredAt >= report.at)
  return ((report?.state === 'ready' || !!ticket.attention) && !since) || waitsForPerson(ticket)
}
/**
 * Whether only wakes reached a ticket's worker since its last turn that left nothing running (`idleAt`): what it ends its turn
 * with is then no news for people, whom it tells with a report.
 * @param typed - when a person's message typed into its Session last started a turn.
 */
const onlyWoken = (ticket: Ticket, typed = ''): boolean => {
  const idleAt = runningAssignment(ticket)?.idleAt
  if (idleAt === undefined || typed > idleAt) return false
  const since = ticket.inputs.filter(input => (input.kind === 'trigger' && input.readAt || input.at) > idleAt)
  return since.length > 0 && since.every(input => input.kind === 'wake')
}
/** True when an input comes from a person (a non-context human trigger or a direct text input such as a status request). */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
/**
 * Internal error thrown when a ticket's workspace prepare command fails during launch. `cleared` is true when nothing of the
 * workspace is left, so a later launch prepares it again instead of taking what the failed command wrote for a prepared workspace;
 * only then does DshExecutor run the launch again on its backoff, up to `executor.prepareRetries` times.
 */
class PrepareFailed extends Error {
  constructor(message: string, readonly cleared: boolean) { super(message) }
}
const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b',
  '\\b(?:EMPTY_RESPONSE|MAX_TOKENS|RATE_LIMIT|SERVER|TIMEOUT|TRANSPORT)\\b'].join('|'), 'i')
/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429 or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host. A spent shared limit on a named route holds
 * that route instead (see `LimitHolds`); one that names no route keeps the passing retries below.
 */
export function transient(error: unknown): boolean {
  // A hard route failure waits for nothing: retrying it only repeats the refusal, which the route's hold records once.
  if (hardRoute(error)) return false
  const status = (error as { status?: unknown } | undefined)?.status
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500
  const text = error instanceof Error ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? '')}` : String(error)
  return PASSING.test(text)
}
/** The model provider and model a response that refused a request for its credentials' cooldown names, or undefined for another response. */
export function coolingDown(error: unknown): { provider: string; model?: string } | undefined {
  const value = record(error) ? error as Record<string, unknown> : undefined
  const named = (part: unknown) => typeof part === 'string' && /model_cooldown/i.test(part)
  if (value?.status !== 429 || ![value.code, value.type, value.message].some(named)) return undefined
  // The body names the model, such as "All credentials for model claude-opus-5-5 are cooling down"; the failure may name both.
  const model = typeof value.model === 'string' ? value.model
    : /All credentials for model ([A-Za-z0-9._:/-]{1,200})/i.exec(String(value.message ?? ''))?.[1]
  return { provider: typeof value.provider === 'string' ? value.provider : 'unknown', ...(model ? { model } : {}) }
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
/** The Ticket meter's refusal of a call once the ticket spent its token budget (`scripts/dsh-superagent-model-meter`). */
const BUDGET_SPENT = /Ticket token limit spent: input \d+\/(?:\d+|no limit), output \d+\/(?:\d+|no limit) tokens/
/** True when `error` is the Ticket meter's refusal of a call past the ticket's token budget, after which none goes through. */
export function budgetSpent(error: unknown): boolean {
  return BUDGET_SPENT.test(error instanceof Error ? error.message : record(error) && typeof error.message === 'string' ? error.message : String(error))
}
/**
 * Rethrows the failure of a wait for the gateway's meter answer. One that ran out of time says what the gateway did not do,
 * such as for a deployment no gateway serves, and stays a passing failure; any other is rethrown as it is.
 */
export function meterTimeout(what: string): (error: unknown) => never {
  return error => {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`${what} before the ${METER_TIMEOUT_MS / 60_000}-minute timeout`, { cause: error })
    }
    throw error
  }
}
const maxTokenError = (): Error => Object.assign(new Error('Model output token limit reached before the turn produced a usable result.'),
  { code: 'MAX_TOKENS' })
/** Stable panel wording for a provider or model failure, preferring its machine code over diagnostic prose. */
function failureStage(error: unknown): string {
  const code = record(error) && typeof error.code === 'string' ? error.code.toUpperCase() : ''
  const stages: Record<string, string> = {
    EMPTY_RESPONSE: 'empty-response',
    MAX_TOKENS: 'max-tokens',
    RATE_LIMIT: 'rate-limit',
    SERVER: 'server',
    TIMEOUT: 'timeout',
    TRANSPORT: 'transport',
  }
  if (stages[code]) return stages[code]
  if (coolingDown(error)) return 'provider-cooldown'
  const status = record(error) && typeof error.status === 'number' ? error.status : undefined
  if (status === 408 || /tim(?:e|ed) out|ETIMEDOUT/i.test(String(error))) return 'timeout'
  if (status === 429) return 'rate-limit'
  if (status !== undefined && status >= 500) return 'server'
  if (/ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR|socket hang up|fetch failed/i.test(String(error))) return 'transport'
  return 'provider'
}
/** Current provider route and model from the Session's latest request header. */
function modelRoute(agent: Agent): { provider?: string; model?: string; reasoningEffort?: string } {
  const config = agent.session.requestHeader()?.config
  const route = {
    ...(typeof config?.provider === 'string' ? { provider: config.provider } : {}),
    ...(typeof config?.model === 'string' ? { model: config.model } : {}),
    ...(typeof config?.reasoningEffort === 'string' ? { reasoningEffort: config.reasoningEffort } : {}),
  }
  // The provider's own refusal may name the route the Session's request does not, such as a model it does not serve.
  return route.provider || route.model ? route : { ...route, ...failureRoute(agent) }
}
/**
 * The route the last failure of `agent` names, for a Session whose request names none: a provider or a model the refusal
 * states, such as a hard route failure's. A hold then covers that route rather than failing the ticket.
 */
function failureRoute(agent: Agent): { provider?: string; model?: string } {
  const events = agent.session.snapshotEvents() as readonly { type: string; data?: unknown }[]
  const data = events.findLast(event => event.type === 'agent/error' && record(event.data) && record(event.data.error))?.data as
    { error?: unknown } | undefined
  const failure = record(data?.error) ? data.error : {}
  const model = typeof failure.model === 'string' ? failure.model : /model '([^']{1,200})'/i.exec(String(failure.message ?? ''))?.[1]
  return { ...typeof failure.provider === 'string' ? { provider: failure.provider } : {}, ...model ? { model } : {} }
}
/** Provider retry counters from the latest model retry event for one failed step. */
function providerRetry(agent: Agent, turn: number | undefined, step: number | undefined) {
  if (turn === undefined || step === undefined) return {}
  const events = agent.session.snapshotEvents() as readonly { type: string; data: unknown }[]
  const event = events.findLast(item => {
    if (item.type !== 'llm/retry' || !record(item.data)) return false
    return item.data.turn === turn && item.data.step === step
  })
  if (!event || !record(event.data)) return {}
  return {
    ...(typeof event.data.retry === 'number' && Number.isInteger(event.data.retry) ? { providerRetries: event.data.retry } : {}),
    ...(typeof event.data.maxRetries === 'number' && Number.isInteger(event.data.maxRetries)
      ? { providerRetryLimit: event.data.maxRetries } : {}),
  }
}
/** Appends a stable 12-character ticket ID suffix to a validated English worktree name. */
const ticketWorktreeName = (name: string, id: string): string => `${WorktreeNameSchema.parse(name)}-${id.slice(0, 12)}`
/** The work in a ticket's workspace, synchronously detectable by the management panel: where it is, and whether it is still there. */
export interface WorkspaceState {
  /** The workspace directory the ticket records. */
  directory: string
  /** True when the workspace directory no longer exists, which leaves a worker Session running in it unable to work. */
  missing: boolean
  /**
   * True when the workspace directory is not directly under the current execution root, such as after `executor.directory` or the
   * state directory moved and the old tree was copied or left behind; its worker still works in the old directory until it is moved.
   */
  outsideRoot: boolean
}
/** What recovering a ticket's workspace did: where `rerooted` left it and whether it had to be prepared again. */
export interface WorkspaceRecovery { directory: string; prepared: boolean }
/** The part of DSH's `workingDirectory` service the Executor uses to move a loaded worker Session to its prepared workspace. */
interface WorkingDirectory {
  set(agent: Agent, path: string, signal?: AbortSignal): Promise<string>
}
/** Host dependencies used by `DshExecutor`. */
export interface ExecutorHost {
  /** DSH Cordis context: agents and their events, and the subprocess service used to run prepare commands. */
  readonly context: Context
  /** Where the Executor reports what happened to Assignments and Inputs. */
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted' | 'steered' | 'note'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'get' | 'set' | 'delete' | 'keys' | 'settings' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'expedite' | 'handle' | 'pending'>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir'>
  readonly lifetime: AbortSignal
  /** Session manager for worker sessions and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'promptedId' | 'relay' | 'notify' | 'holds' | 'parentTicketId'>
  closing(): boolean
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Execution environment variables for `ticket`, passed to its workspace prepare and finish commands. */
  environment(ticket: Ticket): Variable[]
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
  /** The model routes and GitHub tokens whose latest call failed a shared limit, which keep the tickets that need them waiting. */
  readonly limits: Pick<LimitHolds, 'executorWaiting' | 'holdModel' | 'clearedModel' | 'ticketKeyed'>
  /** The meter keys of tickets with a token budget (`executor.tokenBudget`): their launch keys them, and their end ends them. */
  readonly meters: Pick<TicketMeters, 'key' | 'read' | 'end'>
  /** The pages the deployment prints for its tickets, whose last one shows how a ticket ended. */
  readonly livePages: Pick<LivePages, 'last'>
}
/** Looks up a ticket's origin trigger in Store. */
export const sourceTrigger = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger | undefined =>
  host.store.triggers.get(ticket.origin.triggerId)

/**
 * Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively under
 * rules (`strength === 'inferred'`), restricts authorization to small internal changes within the rule scope; returns `''` for explicit requests.
 */
export function mandateInstructions(mandate: Pick<Mandate, 'strength'>): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is a small change '
    + 'internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product '
    + 'decisions or clarification, stop and report dropped; do not expand scope.' : ''
}
/** Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, and assignment text. */
export function ticketExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, settings: Settings,
  stateDir: string): Execution {
  const name = ticketWorktreeName(outcome.name ?? '', ticket.id)
  const source = ticket.origin.triggerId
  const note = outcome.note ? `\nRouting note (not the source request): ${outcome.note}` : ''
  const ruleIds = ticket.mandate.basis.rules
  const rules = settings.policy.rules.filter(rule => ruleIds?.includes(rule.id))
    .map(rule => `\n- ${rule.name} (${rule.id}): ${rule.instruction}`).join('')
  const precedence = rules ? `\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:${rules}` : ''
  // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text.
  const assignment = ticket.mandate.strength === 'inferred' && ruleIds
    ? `Proactively accepted under ${ruleIds.join(', ')}. Scope: ${outcome.scope}.${precedence}${note}`
    : note.trim()
  return { name, directory: join(executionRoot(settings, stateDir), name), assignment }
}
/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600
/** Returns `text` up to `limit` characters, or a truncated preview with total character count and the resource path to read the full text. */
const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }
/** Character limit for the unpushed work a notice or failure report lists. */
const UNPUSHED_CHARS = 2000
/** Returns `text` up to `UNPUSHED_CHARS` characters, marking a cut. */
const capText = (text: string): string => text.length <= UNPUSHED_CHARS ? text : `${text.slice(0, UNPUSHED_CHARS)}…`
/**
 * Formats a Trigger for worker delivery: author, thread, timestamp, text up to `TRIGGER_CHARS`, source message link,
 * optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
 */
export function triggerMessage(trigger: Trigger, link: { source_url?: string; source_url_read?: string }, note?: string, repliesTo?: Trigger) {
  return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at,
    ...capped(trigger.text, TRIGGER_CHARS, `trigger/${trigger.id}`), ...link, ...(note ? { routing_note: note } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: repliesTo.text.replace(/\s+/g, ' ').slice(0, 160) } } : {}) }
}
/** Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview, and read resource path. */
export const batchLine = (trigger: Trigger) => ({ trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at,
  preview: trigger.text.replace(/\s+/g, ' ').slice(0, 160), read: `trigger/${trigger.id}` })
/** Returns the other triggers in a ticket's origin batch (excluding the primary `origin.triggerId`), oldest first. */
export const batchOf = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger[] => ticket.origin.triggerIds
  .filter(id => id !== ticket.origin.triggerId).flatMap(id => host.store.triggers.get(id) ?? [])
const RESUMED = 'This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for '
  + 'more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or '
  + 'for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, '
  + 'report dropped without a message. Report ready when the follow-up is done. Do not repeat completed work.'
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
const RETRY_STEP = 'Your last turn stopped when the model provider was cooling down; it is ready again. Continue the assignment from where you '
  + 'stopped, without repeating work you already did.'
const HOLD_ENDED = 'Your last turn stopped when its model route hit a spent shared limit; the model route it waited for works again. '
  + 'Continue the assignment from where you stopped, without repeating work you already did.'
/** Formats a policy-change input for the worker; inputs recorded before `effect` existed fall back to a general notice. */
function policyMessage(effect?: PolicyEffect): string {
  if (!effect) return 'Policy change: the access or admission rules changed. Check that the remaining work stays within the assignment.'
  return ['Policy change:',
    ...(effect.rules ?? []).map(rule => rule.change === 'disabled'
      ? `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped.`
      : `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: ${rule.instruction}`),
    ...effect.proactive === false ? ['Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only '
      + 'what is in progress within the assignment, or report dropped, and take on nothing new.'] : [],
    ...effect.requesterAllowed === false ? [`The sender this ticket is for, ${effect.requester ? `${effect.requester.id} on ${effect.requester.source}` : 'who '
      + 'asked for it'}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.`] : []].join('\n')
}
/** Resource path under which a worker session reads the full text of a ticket input. */
export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${key(inputId)}`
/**
 * Formats a ticket input for worker delivery: a `trigger` rendered via `trigger` (or by its ID and read path when absent),
 * a `policy-changed` notice, a `resumed` notice, an orchestrator `note`, or a `wake` or `text` input as written.
 * Returns `undefined` for legacy `reopen` inputs, which are historical only because the schema 11 migration converted pending reopen inputs into text inputs.
 */
export function inputMessage(input: TicketInput, trigger?: object): string | undefined {
  // Mark triggers arriving on context-only subscriptions so the worker knows they are not addressed to the ticket.
  if (input.kind === 'trigger') return JSON.stringify({ ...trigger ?? { trigger_id: input.triggerId, read: `trigger/${input.triggerId}` },
    ...input.context ? { context: true } : {} })
  if (input.kind === 'policy-changed') return policyMessage(input.effect)
  if (input.kind === 'resumed') return RESUMED
  if (input.kind === 'note') return `Note from the orchestrator, for context only: ${input.text}`
  return input.kind === 'text' || input.kind === 'wake' ? input.text : undefined
}
/** One operation's or turn's claim on a ticket's worker slot, released only by the operation or turn that took it. */
export interface SlotLease {
  readonly ticketId: string
  readonly by: 'launch' | 'wake' | 'person' | 'turn'
  active: boolean
}
/** The slot a ticket holds now and the claims that keep it held. */
interface SlotHold { slot: 'normal' | 'extra'; leases: Set<SlotLease> }
/**
 * Owns which tickets run turns or background looks and which worker slot each holds. Every running turn or look is recorded
 * in `turns` whatever the limits, while a ticket holds an entry in `holds` only when it occupies a slot. Operations and turns
 * on one ticket share its hold, each releasing only its own lease; a person's message (`by === 'person'`) may take one extra
 * slot beyond the limit so it never waits behind new launches, and no turn or non-person operation may take that extra slot.
 * An extra hold moves to a normal slot as soon as one is free, so non-person work on it can proceed. The limits decide what
 * may start and who receives a free normal slot; a turn that started without one stays recorded and is still counted as running.
 */
export class WorkerSlots {
  private readonly holds = new Map<string, SlotHold>()
  /** Every ticket whose worker runs a turn or background look, including one holding no slot because the limit was full. */
  private readonly turns = new Set<string>()
  private refreshing = false
  /**
   * @param max - Returns the configured maximum number of concurrent worker slots.
   * @param waking - Returns the ticket IDs whose idle worker waits for a slot to be woken for queued Inputs or a sender line.
   * @param prune - Drops holds whose worker or Assignment no longer exists, before slot queries and reservations.
   */
  constructor(private readonly max: () => number, private readonly waking: () => string[] = () => [], private readonly prune: () => void = () => {}) {}
  private refresh(): void {
    if (!this.refreshing) {
      this.refreshing = true
      try { this.prune() } finally { this.refreshing = false }
    }
    this.promote()
  }
  /** Number of holds currently in normal slots. */
  private normalCount(): number {
    let count = 0
    for (const hold of this.holds.values()) if (hold.slot === 'normal') count++
    return count
  }
  /** Moves an extra-slot hold to a normal slot once one is free. */
  private promote(): void {
    if (this.normalCount() >= this.max()) return
    for (const hold of this.holds.values()) if (hold.slot === 'extra') { hold.slot = 'normal'; return }
  }
  /** Number of slots currently held across workers, background looks and starting reservations. */
  used(): number { this.refresh(); return this.holds.size }
  /** How many launches may run concurrently: the slots not held by a worker, a wake reservation, or a worker waiting to be woken. */
  launches(): number {
    this.refresh()
    const occupied = new Set(this.turns)
    for (const [ticketId, hold] of this.holds) {
      if ([...hold.leases].some(lease => lease.by !== 'launch')) occupied.add(ticketId)
    }
    return this.max() - new Set([...occupied, ...this.waking()]).size
  }
  /** Which slot `ticketId` holds now, or undefined when it holds none. */
  slotOf(ticketId: string): 'normal' | 'extra' | undefined { this.refresh(); return this.holds.get(ticketId)?.slot }
  /** Whether `ticketId` holds a normal slot now. */
  reservedNormal(ticketId: string): boolean { return this.slotOf(ticketId) === 'normal' }
  /** Whether `ticketId` currently holds only the extra slot reserved for a person. */
  extraOnly(ticketId: string): boolean { return this.slotOf(ticketId) === 'extra' }
  /** Whether `ticketId`'s active turn or background look runs now, whether or not it holds a slot. */
  turn(ticketId: string): boolean {
    this.refresh()
    return this.turns.has(ticketId)
  }
  /** The tickets that hold a slot now. */
  tickets(): string[] { this.refresh(); return [...this.holds.keys()] }
  /** The tickets whose turn or background look runs now, including those holding no slot. */
  turnTickets(): string[] { this.refresh(); return [...this.turns] }
  /**
   * Reserves a slot for `ticketId` and returns this call's lease. Operations on one ticket share its hold, except that a wake
   * or launch cannot share a person's extra slot. A person's message (`by === 'person'`) may take one extra slot beyond
   * `max()`. The caller releases its lease once the worker turn is running or the launch/wake/delivery attempt ends.
   * @throws Later when no slot is free.
   */
  reserve(ticketId: string, by: Exclude<SlotLease['by'], 'turn'>): SlotLease {
    this.refresh()
    const held = this.holds.get(ticketId)
    if (held) {
      if (held.slot === 'extra' && by !== 'person') throw new Later('No worker slot is free')
      return this.addLease(ticketId, held, by)
    }
    const occupied = new Set([...this.holds.keys(), ...this.turns]).size
    if (occupied >= this.max() + (by === 'person' ? 1 : 0)) throw new Later('No worker slot is free')
    const slot = by === 'person' && occupied >= this.max() ? 'extra' : 'normal'
    return this.create(ticketId, slot, by)
  }
  /**
   * Adds this operation's lease to the slot `ticketId` already holds, or returns undefined when it holds none. Only a person's
   * message may share a person's extra slot; other operations wait for a normal slot instead.
   * @throws Later when the ticket holds only the extra slot and `by` is not `'person'`.
   */
  share(ticketId: string, by: Exclude<SlotLease['by'], 'turn'>): SlotLease | undefined {
    this.refresh()
    const held = this.holds.get(ticketId)
    if (!held) return undefined
    if (held.slot === 'extra' && by !== 'person') throw new Later('No worker slot is free')
    return this.addLease(ticketId, held, by)
  }
  /**
   * Records that `ticketId` runs a turn or background look, adding a turn lease to its existing hold or taking a free normal
   * slot. A turn that starts directly in its Session while every normal slot is taken stays recorded without a slot, and never
   * takes the extra slot reserved for a person; undefined is returned when no normal slot was free for it.
   */
  holdTurn(ticketId: string): SlotLease | undefined {
    this.refresh()
    this.turns.add(ticketId)
    const held = this.holds.get(ticketId)
    if (held) {
      const existing = [...held.leases].find(lease => lease.by === 'turn')
      return existing ?? this.addLease(ticketId, held, 'turn')
    }
    if (this.normalCount() >= this.max()) return undefined
    return this.create(ticketId, 'normal', 'turn')
  }
  /** Releases only the slot claim this lease took, leaving any other operation's or turn's share of the ticket's slot intact. */
  release(lease: SlotLease): void {
    if (!lease.active) return
    lease.active = false
    const hold = this.holds.get(lease.ticketId)
    if (!hold || !hold.leases.delete(lease)) return
    if (!hold.leases.size) this.holds.delete(lease.ticketId)
    this.promote()
  }
  /** Stops recording `ticketId` as running and releases its turn leases, freeing its hold if no operation shares it. */
  releaseTurn(ticketId: string): void {
    this.turns.delete(ticketId)
    const hold = this.holds.get(ticketId)
    if (!hold) return
    for (const lease of [...hold.leases]) {
      if (lease.by !== 'turn') continue
      lease.active = false
      hold.leases.delete(lease)
    }
    if (!hold.leases.size) this.holds.delete(ticketId)
    this.promote()
  }
  /** Releases every lease and hold of `ticketId` and stops recording it as running, as a stop, hand-off or unload does. */
  releaseTicket(ticketId: string): void {
    this.turns.delete(ticketId)
    const hold = this.holds.get(ticketId)
    if (!hold) return
    for (const lease of hold.leases) lease.active = false
    this.holds.delete(ticketId)
    this.promote()
  }
  /** Releases every extra-slot hold, as an in-process restart ends the person's turns it interrupts. */
  releaseExtra(): void { for (const ticketId of [...this.holds.keys()]) if (this.holds.get(ticketId)?.slot === 'extra') this.releaseTicket(ticketId) }
  /** Releases every hold and running-turn record, as the Executor disposes. */
  releaseAll(): void {
    for (const hold of this.holds.values()) for (const lease of hold.leases) lease.active = false
    this.holds.clear()
    this.turns.clear()
  }
  private addLease(ticketId: string, hold: SlotHold, by: SlotLease['by']): SlotLease {
    const lease: SlotLease = { ticketId, by, active: true }
    hold.leases.add(lease)
    return lease
  }
  private create(ticketId: string, slot: 'normal' | 'extra', by: SlotLease['by']): SlotLease {
    const hold: SlotHold = { slot, leases: new Set() }
    this.holds.set(ticketId, hold)
    return this.addLease(ticketId, hold, by)
  }
}

/**
 * Executes ticket assignments in persistent per-ticket DSH worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots, listens for `agent/status`,
 * `agent/inbox/claimed`, `session/event` and `agent/error` events on the Cordis context, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class DshExecutor implements Executor {
  private readonly disposers: (() => void)[] = []
  private readonly slots: WorkerSlots
  /** Open tickets whose sender-line wake waits for a normal worker slot, so launches leave the next free slot to it. */
  private readonly wakeWaiting = new Set<string>()
  /** Sender lines a look already told whose cursor was not stored, by text and occurrence count, so its retry tells only new occurrences. */
  private readonly wakeTold = new Map<string, Map<string, number>>()
  /** Whether a slot query is reconciling holds with the tickets and loaded workers, to avoid re-entering it. */
  private reconciling = false
  /** Tickets whose idle event is being handled before its background look takes over, so a slot query keeps their turn meanwhile. */
  private readonly idleChecks = new Set<string>()
  /**
   * Failure counts tried so far: transient ones keyed by `assignment.id` for worker turns and `launch:<assignment.id>` for
   * launches, and failed prepare commands keyed by `prepare:<assignment.id>`.
   */
  private readonly transient = new Map<string, number>()
  /** Assignment IDs currently waiting on a transient-failure backoff timer before resuming their worker turn. */
  private readonly resuming = new Set<string>()
  /**
   * Assignment IDs whose worker was woken after its background jobs ran past the limit and were killed, until one of its turns
   * ends with nothing left in the background; a second kill in a row reports the ticket waiting instead of waking it again.
   */
  private readonly wokeAfterKill = new Set<string>()
  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  private readonly settling = new Map<string, AbortController>()
  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  private readonly stopping = new Map<string, Promise<void>>()
  /** In-flight wake sender work tied to its live Assignment, by ticket, invalidated by a stop, retry, handoff or restart. */
  private readonly senderStops = new Map<string, Set<{ assignmentId: string; controller: AbortController; admit: () => void }>>()
  /** The jobs workers left to a person when they handed off, by ticket, and the collecting of their ends. */
  private readonly left = new Map<string, { jobs: Set<string>; collect: AbortController }>()
  /** When a person's message typed into a worker's Session last started a turn, by ticket. */
  private readonly personal = new Map<string, string>()
  /** Since when the wake command has failed at every look, by ticket, and whether its worker was told (`WAKE_FAILED_MS`). */
  private readonly wakeFails = new Map<string, { since: string; told?: true }>()
  /**
   * The tickets whose worker's turn a spent shared limit cut off, by ticket, with its assignment: each goes on once no hold
   * keeps its route. Their tickets stay open and claimed, and the silence rule does not count the time they wait.
   */
  private readonly held = new Map<string, string>()
  /** The timers of workers that go on after a passing failure, which dispose clears. */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /** Whether the sweep of kept workspaces runs, which the first `resume()` starts. */
  private sweeping = false
  /**
   * Assignment IDs whose worker turn is held for a model provider cooldown, mapped to the waiting worker's request ID, which
   * the in-place retry ends. The watchdog counts no such wait, and the wait ends with the Assignment's stop. A hold lives in
   * this process: after a restart, the Assignment starts again, and a provider still cooling down is recognized and held afresh.
   */
  private readonly cooling = new Map<string, string>()
  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(private readonly host: ExecutorHost) {
    // An idle worker with a queued delivery counts as waking unless that delivery failed; a failed or handed-off ticket's deferred sender line no longer waits for a slot, so a freed slot goes to it before a new launch.
    this.slots = new WorkerSlots(
      () => host.store.settings().executor.maxWorkers,
      () => host.store.tickets.open().filter(ticket => (this.wakeWaiting.has(ticket.id) && !handedOff(ticket))
        || (!ticket.delivery && host.effects.pending('delivery', ticket.id) && !this.running(ticket))).map(ticket => ticket.id),
      () => this.reconcileSlots())
    // Each launch reserves a worker slot so launches run concurrently while slots are free.
    host.effects.handle('launch', payload => this.launchQueued(payload), { limit: () => host.paused() ? 0 : this.slots.launches(),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
    // A wake whose worker cannot hear of changes now looks again a check later (`Later`); a failed one retries as often.
    host.effects.handle('wake', payload => this.wakeQueued(payload), { limit: () => host.paused() ? 0 : 4,
      retry: [WAKE_CHECK_MS, WAKE_CHECK_MS] })
  }
  /** Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, and assignment text). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir) }
  }
  /**
   * Runs the configured `executor.prepare` command for a new ticket workspace in its parent directory with the ticket's
   * execution environment variables, then verifies the directory as the worker sees it.
   * A failed prepare command throws `PrepareFailed` after removing what it left of the workspace: all of it under the execution
   * root, as `removeWorkspace` does, and only an empty directory outside it.
   * @throws PrepareFailed with the command's output when the prepare command fails.
   */
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    await mkdir(dirname(directory), { recursive: true })
    const command = this.host.store.settings().executor.prepare.trim()
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    if (command) await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], dirname(directory), signal,
      { env, label: `the prepare command for ${directory}`, timeoutMs: PREPARE_TIMEOUT_MS })
      .catch(async (error: unknown) => {
        // Remove what a failed prepare command left so a later launch does not treat it as already prepared.
        const root = executionRoot(this.host.store.settings(), this.host.machine.stateDir)
        if (dirname(directory) === root) {
          await runAsWorker(this.host.context.subprocess, ['sh', '-c', REMOVE_WORKSPACE, 'sh', directory], root, this.host.lifetime,
            { label: `the removal of ${directory}` })
            .catch(() => { /* A failed removal leaves the directory, which `cleared` reports. */ })
        } else await rmdir(directory).catch(() => { /* Absent, or holding what the command wrote, which `cleared` reports. */ })
        const cleared = !await stat(directory).then(() => true, () => false)
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`, cleared)
      })
    await mkdir(directory, { recursive: true })
    await verifyDirectory(directory, this.host.context.subprocess, this.host.lifetime)
  }
  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) }
  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile, or a hold keeps its route. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') return
    // A held route would fail the launch's first call anyway: the launch waits, and the hold's end starts it.
    if (this.host.limits.executorWaiting()) throw new Later('The model route is held after a failing call')
    const lease = this.slots.reserve(ticketId, 'launch')
    try {
      await this.launch(ticket, assignment)
      this.ensureTurn(ticketId)
      this.transient.delete(`launch:${assignmentId}`); this.transient.delete(`prepare:${assignmentId}`)
    } catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // A failed prepare command, such as one that ran out of disk space, runs again on the launch backoff once it left no
      // workspace behind, `executor.prepareRetries` times; then the ticket is marked failed and waits until new human input or
      // an explicit retry arrives.
      if (this.host.closing() || error instanceof Later) throw error
      if (error instanceof PrepareFailed ? error.cleared && this.preparesAgain(assignmentId) : this.retries(`launch:${assignmentId}`, error)) throw error
      this.launchFailed(ticketId, assignmentId, error)
    } finally { this.slots.release(lease) }
  }
  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    // A held route would fail the worker's next step anyway: what waits goes in once the hold ends.
    if (this.host.limits.executorWaiting()) throw new Later('The model route is held after a failing call')
    // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
    await this.stopped(ticketId)
    const first = this.host.store.tickets.get(ticketId)
    const target = first && liveTicket(first) ? runningAssignment(first) : undefined
    if (!first || !target || !first.undelivered.length) return
    let lease: SlotLease | undefined
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const undeliveredId = ticket?.undelivered[0]
        if (!ticket || !assignment || undeliveredId === undefined) return
        // A person's message never waits behind another Input, such as a CI note queued before it.
        const input = ticket.undelivered.map(id => ticket.inputs.find(item => item.id === id)).find(item => fromPerson(item))
          ?? ticket.inputs.find(item => item.id === undeliveredId)
        const inputId = input?.id ?? undeliveredId
        const person = fromPerson(input)
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups); steering a worker
        // whose turn already runs needs no new slot. Other Inputs never use a person's extra slot.
        const sessionId = workerSessionId(ticketId)
        if (this.slots.extraOnly(ticketId) && !person) throw new Later('No worker slot is free')
        // Every delivery holds its own claim on the slot until its queued Inputs are delivered, so a look that ends meanwhile
        // cannot free the slot while the delivery still runs.
        if (!lease?.active) {
          lease = this.slots.share(ticketId, person ? 'person' : 'wake')
            ?? (this.running(ticket) ? undefined : this.slots.reserve(ticketId, person ? 'person' : 'wake'))
        }
        const authorize = () => {
          if (lease?.active) return
          const agent = this.host.context.agents.get(sessionId as SessionId)
          if (agent && agent.status !== 'running') lease = this.slots.reserve(ticketId, person ? 'person' : 'wake')
        }
        try {
          // Recreate the worker session if it was externally deleted.
          if (!this.host.context.agents.get(sessionId as SessionId)) {
            const stored = await this.rerooted(ticket)
            const workspace = stored.execution?.directory ?? ''
            // A workspace that moved with its execution root is prepared here, as a launch prepares it, rather than handed to DSH missing.
            if (!await exists(workspace)) await this.prepareDirectory(stored)
            await this.host.sessions.ensure(sessionId, workspace, ticket.title, 'worker')
          } else if (ticket.execution && !await exists(ticket.execution.directory)) {
            // A loaded worker whose workspace is gone between turns gets it prepared again where its Session runs.
            await this.prepareDirectory(ticket)
          }
          if (input && await this.deliverInput(ticket, assignment, input, authorize)) this.ensureTurn(ticketId)
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) return
          this.host.engine.deliveryFailed(ticketId, assignment.id, String(error))
          throw error
        }
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
      }
    } finally { if (lease) this.slots.release(lease) }
  }
  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput, authorize: () => void): Promise<boolean> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const live = () => {
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) throw new Error('The ticket ended or another Assignment took it over')
      // A stop of the worker's background work that started meanwhile ends with a cancel, which would drop the Input.
      if (this.stopping.has(ticket.id)) throw new Later('The worker\'s background work is stopping')
      authorize()
    }
    live()
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
    const message = inputMessage(input, trigger)
    if (message === undefined) return false
    const text = message.length > ASSIGNMENT_CHARS ? JSON.stringify(capped(message, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : message
    await this.host.sessions.prompt(workerSessionId(ticket.id), input.id, text, 'steer', live)
    return true
  }
  /** Gives a running worker's ticket its turn lease, sharing the hold its launch or delivery already took. */
  private ensureTurn(ticketId: string): void {
    if (this.host.context.agents.get(workerSessionId(ticketId) as SessionId)?.status === 'running') this.slots.holdTurn(ticketId)
  }
  /** Releases a worker's turn lease when it is idle and no background look still holds it; a turn running again keeps its hold. */
  private releaseIdleTurn(ticketId: string, agent: Agent): void {
    if (agent.status === 'running' || this.settling.has(ticketId)) return
    this.idleChecks.delete(ticketId)
    this.slots.releaseTurn(ticketId)
    this.checkSenders(ticketId)
  }
  /** Rechecks in-flight sender admissions after a turn releases its slot, aborting one whose route can no longer take a normal slot. */
  private checkSenders(ticketId: string): void {
    const entries = this.senderStops.get(ticketId)
    if (!entries || this.host.lifetime.aborted) return
    for (const entry of [...entries]) {
      if (entry.controller.signal.aborted) continue
      try { entry.admit() } catch (error) {
        if (!(error instanceof Later)) throw error
        entry.controller.abort(error)
      }
    }
  }
  /** Sender lines told for `ticketId` while its cursor could not be stored, from this process or the stored record. */
  private rememberedTold(ticketId: string): Map<string, number> {
    const cached = this.wakeTold.get(ticketId)
    if (cached) return new Map(cached)
    return new Map(this.host.store.get(KV.executor.wakeTold(ticketId)) ?? [])
  }
  /** Remembers lines a look told before its cursor was stored so a retry, also after a restart, tells only new occurrences. */
  private keepTold(ticketId: string, lines: string[]): void {
    const kept = this.rememberedTold(ticketId)
    for (const line of lines) kept.set(line, (kept.get(line) ?? 0) + 1)
    this.wakeTold.set(ticketId, kept)
    try { this.host.store.set(KV.executor.wakeTold(ticketId), [...kept]) }
    catch { /* The in-process record still prevents telling the same lines again until a restart. */ }
  }
  /** Forgets the told lines of `ticketId` once its cursor was stored, its wake ended, or its ticket ended. */
  private clearTold(ticketId: string): void {
    this.wakeTold.delete(ticketId)
    try { this.host.store.delete(KV.executor.wakeTold(ticketId)) }
    catch { /* A failed receipt deletion must not block teardown or wake cleanup. */ }
  }
  /** Registers in-flight sender work for a live Assignment; `done` removes it and `cancelSenders` aborts it. */
  private startSender(ticketId: string, assignmentId: string, admit: () => void): { signal: AbortSignal; done: () => void } {
    const controller = new AbortController(), entry = { assignmentId, controller, admit }
    const entries = this.senderStops.get(ticketId) ?? new Set()
    entries.add(entry)
    this.senderStops.set(ticketId, entries)
    return {
      signal: AbortSignal.any([this.host.lifetime, controller.signal]),
      done: () => {
        entries.delete(entry)
        if (!entries.size && this.senderStops.get(ticketId) === entries) this.senderStops.delete(ticketId)
      },
    }
  }
  /** Invalidates in-flight sender work for `ticketId`, or only that bound to `assignmentId`, when its route stops. */
  private cancelSenders(ticketId: string, assignmentId?: string): void {
    const entries = this.senderStops.get(ticketId)
    if (!entries) return
    for (const entry of [...entries]) {
      if (assignmentId !== undefined && entry.assignmentId !== assignmentId) continue
      entries.delete(entry)
      entry.controller.abort()
    }
    if (!entries.size) this.senderStops.delete(ticketId)
  }
  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }
  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, cancels its turn unless its last word was a `ready` or `dropped`
   * report with no Input delivered since, and stops its shell jobs and subagents, including jobs it left to a person. An ended
   * ticket then runs its finish command, and its workspace goes.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.transient.delete(assignment.id); this.transient.delete(`launch:${assignment.id}`); this.transient.delete(`prepare:${assignment.id}`)
    // A turn held for a provider cooldown ends with the Assignment: its waiting worker hears nothing more of it.
    const cooling = this.cooling.get(assignment.id)
    this.cooling.delete(assignment.id)
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    const sessionId = workerSessionId(ticket.id)
    this.host.store.afterCommit(() => {
      this.settling.get(ticket.id)?.abort()
      this.idleChecks.delete(ticket.id)
      this.cancelSenders(ticket.id, assignment.id)
      this.slots.releaseTicket(ticket.id)
      this.wakeWaiting.delete(ticket.id)
      this.clearTold(ticket.id)
      if (cooling) this.host.context.agents.get(sessionId as SessionId)?.inbox.remove(MessageId(cooling))
      if (!ownTurn) this.host.context.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
      // Its shell jobs and subagents stop with it, also those of a worker that ends its own turn.
      this.stopWork(ticket.id, reason)
      this.left.get(ticket.id)?.collect.abort(); this.left.delete(ticket.id); this.personal.delete(ticket.id)
      // Once an ended ticket's background work stopped, its meter key ends, its finish command runs and its workspace goes
      // (see `ended`); a resumed ticket's launch prepares a new one.
      if (!liveTicket(ticket) && latestAssignment(ticket)?.id === assignment.id) {
        this.track(ticket.id, (this.stopping.get(ticket.id) ?? Promise.resolve()).then(() => this.ended(ticket.id)))
      }
    })
  }
  /**
   * What an ended ticket does once its background work stopped: its meter key ends, then its finish command runs with the
   * spend, its live page is read for the last time, and its workspace goes. A failed finish command, or a key the gateway did
   * not end in time, which the gateway ends once it can, still lets what follows run; the executor's health reports the failure.
   */
  private async ended(ticketId: string): Promise<void> {
    const spend = await this.spend(ticketId).then(usage => ({ usage }), (error: unknown) => ({ error }))
    await this.finish(ticketId, 'usage' in spend ? spend.usage : undefined).finally(() => this.host.livePages.last(ticketId))
      .finally(() => this.removeWorkspace(ticketId))
    if ('error' in spend) throw spend.error
  }
  /**
   * Ends an ended ticket's meter key and returns its spend as the gateway read it after revoking the key; undefined for a
   * ticket with no key, or one that resumed meanwhile, which keeps its key.
   * @throws Error when the gateway could not end the key, or did not answer within `METER_TIMEOUT_MS`.
   */
  private async spend(ticketId: string): Promise<TicketUsage | undefined> {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || liveTicket(ticket)) return undefined
    return this.host.meters.end(ticketId, AbortSignal.any([this.host.lifetime, AbortSignal.timeout(METER_TIMEOUT_MS)]))
      .catch(meterTimeout('The gateway did not end the ticket\'s meter key, which it ends once it can,'))
  }
  /**
   * Runs the configured `executor.finish` command once for an ended ticket, before its workspace goes: with sh in the execution
   * root and the ticket's execution environment variables, as the prepare command runs, for at most `FINISH_TIMEOUT_MS`. A
   * ticket that resumed meanwhile runs none. A metered ticket's spend, unless the meter knew no key of it, is also in
   * `DSH_SUPERAGENT_TOKEN_SPEND`, as the JSON the gateway read.
   * @throws CliError with the command's output when it fails.
   */
  private async finish(ticketId: string, spend?: TicketUsage): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const command = this.host.store.settings().executor.finish.trim()
    if (!command || !ticket || liveTicket(ticket) || !ticket.execution) return
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    if (spend && spend.state !== 'unknown') env.DSH_SUPERAGENT_TOKEN_SPEND = JSON.stringify(spend)
    await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], this.root(), AbortSignal.any([this.host.lifetime,
      AbortSignal.timeout(FINISH_TIMEOUT_MS)]), { env, label: `the finish command for ${ticket.execution.directory}`, timeoutMs: FINISH_TIMEOUT_MS })
  }
  /**
   * Removes an ended ticket's workspace directory as the worker and prunes the git worktree record it leaves in its repository.
   * First removes the ticket's temporary directory, whether the workspace then goes or stays.
   * Keeps the workspace of a ticket that resumed meanwhile, and a directory outside the execution root that no longer exists.
   * Keeps a workspace on purpose, without failing, when it is an existing directory outside the root (such as one from before
   * the root existed or under a previous root), or when its git repositories, its own or nested, hold uncommitted changes,
   * untracked files or commits that no ref of their remotes holds. With `notify`, a durable notice per ticket names the kept
   * workspace to the main Session; the sweep re-checks without it, and its removal of a kept workspace tells the main Session.
   * @throws The file system's error when the temporary directory cannot be removed, or CliError with the command's output when
   * the check or the removal fails; the workspace stays in the first two cases.
   */
  private async removeWorkspace(ticketId: string, notify = true): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const execution = ticket?.execution
    const directory = execution?.directory
    const root = this.root()
    if (!ticket || liveTicket(ticket) || !execution || !directory) return
    // Temporary files are never work to keep.
    await rm(ticketTemp(this.host.machine.stateDir, execution.name), { recursive: true, force: true })
    const keep = (work: string): void => {
      if (notify) this.host.store.atomic(() => { this.host.sessions.notify(...unpushedWorkNotice(ticketId, directory, capText(work))) })
    }
    if (dirname(directory) !== root) {
      if (await exists(directory)) keep(`It is outside the execution root ${root}.`)
      return
    }
    const unpushed = (await runAsWorker(this.host.context.subprocess, ['sh', '-c', UNPUSHED_WORK, 'sh', directory], root,
      AbortSignal.any([this.host.lifetime, AbortSignal.timeout(UNPUSHED_TIMEOUT_MS)]),
      { label: `the check of ${directory} for work no remote has`, timeoutMs: UNPUSHED_TIMEOUT_MS })).trim()
    if (unpushed) return keep(unpushed)
    // Callers chain this on the ticket's `stopping` entry, which a launch waits for, so checks and removals of one ticket run
    // one at a time and no worker of it runs meanwhile; a ticket that resumed during the check keeps its workspace.
    if (liveTicket(this.host.store.tickets.get(ticketId) ?? ticket)) return
    await runAsWorker(this.host.context.subprocess, ['sh', '-c', REMOVE_WORKSPACE, 'sh', directory], root, this.host.lifetime,
      { label: `the removal of ${directory}` })
    await unmarkReview(this.host.machine.stateDir, execution.name)
    if (!notify) this.host.store.atomic(() => { this.host.sessions.notify(...workspaceRemovedNotice(ticketId, directory)) })
  }
  /**
   * Re-checks the workspaces that ended tickets left on disk, after any stop of their background work, and removes those that
   * hold nothing a remote lacks any more; runs again every `SWEEP_MS` until `dispose()`.
   */
  private sweep(): void {
    for (const ticket of this.host.store.tickets.list()) {
      const directory = ticket.execution?.directory
      if (liveTicket(ticket) || !directory) continue
      void exists(directory).then(found => {
        if (found) this.track(ticket.id, (this.stopping.get(ticket.id) ?? Promise.resolve()).then(() => this.removeWorkspace(ticket.id, false)))
      })
    }
    this.after(SWEEP_MS, () => this.sweep())
  }
  /**
   * The work in a failing ticket's workspace that no remote has, as `UNPUSHED_WORK` prints it with the branch and HEAD of each
   * repository, for the failure report; undefined when there is none or no workspace, and a sentence naming the error when the
   * check fails, so the failure is still reported.
   */
  private async unpushedWork(ticketId: string): Promise<string | undefined> {
    const directory = this.host.store.tickets.get(ticketId)?.execution?.directory
    if (!directory || !await exists(directory)) return undefined
    const out = await runAsWorker(this.host.context.subprocess, ['sh', '-c', UNPUSHED_WORK, 'sh', directory], dirname(directory),
      AbortSignal.any([this.host.lifetime, AbortSignal.timeout(UNPUSHED_TIMEOUT_MS)]),
      { label: `the check of ${directory} for work no remote has`, timeoutMs: UNPUSHED_TIMEOUT_MS })
      .catch((error: unknown) => `Could not check ${directory} for work no remote has: ${String(error)}`)
    return out.trim() ? `Work in ${directory} that no remote has:\n${capText(out.trim())}` : undefined
  }
  /** The current execution root, which `executor.directory` sets. */
  private root(): string { return executionRoot(this.host.store.settings(), this.host.machine.stateDir) }
  /**
   * Where a ticket's workspace is, whether it is missing, and whether it is outside the current execution root, for the ticket
   * page's recovery action, read synchronously from the filesystem so the view stays pure; a ticket with no execution reports nothing.
   */
  workspaceState(ticket: Ticket): WorkspaceState | undefined {
    const directory = ticket.execution?.directory
    if (!directory) return undefined
    return { directory, missing: !(statSync(directory, { throwIfNoEntry: false })?.isDirectory() ?? false),
      outsideRoot: dirname(directory) !== this.root() }
  }
  /**
   * Re-points a live ticket's workspace to the current execution root after its execution root or state directory moved, whether
   * the old directory is gone or still on disk, and prepares the directory when it does not exist there. The old directory, if
   * any, stays on disk untouched. A loaded worker Session whose recorded cwd is the old directory or vanished is moved to the
   * workspace through DSH's `workingDirectory` service, so the next turn runs there instead of in the old tree or failing on a raw
   * missing-directory error.
   * @throws UserError `workspaceAbsent` when the ticket has no execution, `workspaceBusy` when its worker is mid-turn, and
   * `workspacePrepareFailed` or `workspaceSessionStale` when the directory cannot be prepared or the Session cannot be moved.
   */
  async recoverWorkspace(ticketId: string): Promise<WorkspaceRecovery> {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || !ticket.execution) throw new UserError('workspaceAbsent')
    // Moving a Session's directory under a running turn would race the turn's own cwd reads: only a quiet worker is moved.
    if (this.running(ticket)) throw new UserError('workspaceBusy')
    await this.stopped(ticketId)
    const old = ticket.execution.directory
    const stored = this.repointed(ticket)
    const workspace = stored.execution?.directory ?? ''
    const prepared = !await exists(workspace)
    if (prepared) {
      await this.prepareDirectory(stored).catch((error: unknown) => {
        throw new UserError('workspacePrepareFailed', { directory: workspace, error: error instanceof Error ? error.message : String(error) })
      })
    }
    const agent = this.host.context.agents.get(workerSessionId(ticketId) as SessionId)
    if (!agent) return { directory: workspace, prepared }
    const cwd = agent.session.header.cwd
    if (cwd && cwd !== workspace && (cwd === old || !await exists(cwd))) await this.moveSession(agent, workspace)
    return { directory: workspace, prepared }
  }
  /** Returns `ticket` with its workspace directly under the current execution root, stored when that changed the directory. */
  private repointed(ticket: Ticket): Ticket {
    const execution = ticket.execution, root = this.root()
    if (!execution || dirname(execution.directory) === root) return ticket
    const stored = this.host.store.tickets.get(ticket.id) ?? ticket
    const moved = { ...stored, execution: { ...execution, directory: join(root, execution.name) } }
    this.host.store.tickets.save(moved)
    return { ...ticket, execution: moved.execution }
  }
  /**
   * Moves a loaded worker Session to `workspace`, after the directory exists, through DSH's `workingDirectory` service, whose
   * change is durable and injects a notice the next turn reads; refuses with `workspaceSessionStale` when the deployment has no
   * such service, since DSH offers no other way to change a Session's directory.
   */
  private async moveSession(agent: Agent, workspace: string): Promise<void> {
    const service = this.host.context.get('workingDirectory') as WorkingDirectory | undefined
    try {
      if (typeof service?.set === 'function') {
        await service.set(agent, workspace, this.host.lifetime)
        return
      }
    } catch (error) {
      throw new UserError('workspaceSessionStale', { cwd: agent.session.header.cwd ?? '', workspace,
        error: error instanceof Error ? error.message : String(error) })
    }
    // DSH commits a Session's directory durably through its `workingDirectory` service and has no other setter for it.
    throw new UserError('workspaceSessionStale', { cwd: agent.session.header.cwd ?? '', workspace,
      error: 'this deployment has no workingDirectory service' })
  }
  /**
   * Returns `ticket` with its workspace in the current execution root, stored, when its workspace directory no longer exists
   * outside that root, such as after `executor.directory` or the state directory moved; otherwise returns `ticket` unchanged,
   * so an existing directory outside the root, such as one from before the root existed, stays the ticket's workspace.
   */
  private async rerooted(ticket: Ticket): Promise<Ticket> {
    const execution = ticket.execution
    if (!execution || await exists(execution.directory)) return ticket
    return this.repointed(ticket)
  }
  /** Stop what a ticket's worker runs in the background (see `stopBackground`). */
  private stopWork(ticketId: string, reason: string, keepInbox = false): void {
    this.track(ticketId, stopBackground(this.host.context, workerSessionId(ticketId), reason, keepInbox))
  }
  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<void>): void {
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), stop.catch(() => {})]).then(() => {})
      .finally(() => { if (this.stopping.get(ticketId) === entry) this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, entry)
    void this.background(stop)
  }
  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  private async stopped(ticketId: string): Promise<void> {
    const stopping = this.stopping.get(ticketId)
    if (stopping) await until(stopping, this.host.lifetime)
  }
  /**
   * On a host stop, for a bounded time: record what it ends of each loaded worker that runs an Assignment (`runningWork`,
   * #249), which the Assignment the restart starts is told and whose subagents its launch resumes; stop each loaded worker's
   * background work, keeping its inbox; then end the collecting of the jobs left to a person, which were killed, and cancel a
   * worker turn that started meanwhile, keeping its inbox.
   */
  async shutdown(): Promise<void> {
    const workers = this.host.store.tickets.list().map(ticket => ({ ticket, agent: this.host.context.agents.get(workerSessionId(ticket.id) as SessionId) }))
      .filter((worker): worker is { ticket: Ticket; agent: Agent } => worker.agent !== undefined)
    const agents = workers.map(worker => worker.agent)
    const stop = async () => {
      const at = now()
      await Promise.allSettled(workers.filter(({ ticket }) => runningAssignment(ticket)).map(async ({ ticket, agent }) => {
        this.host.store.set(KV.executor.stopped(ticket.id), { at, ...await runningWork(this.host.context, agent) })
      }))
      await Promise.allSettled(agents.map(agent => stopBackground(this.host.context, agent.id, 'dsh-superagent stopped', true)))
      for (const { collect } of this.left.values()) collect.abort()
      const running = agents.filter(agent => agent.status !== 'idle')
      for (const agent of running) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled(running.map(agent => agent.whenIdle()))
    }
    await until(stop(), undefined, SHUTDOWN_STOP_MS)
  }
  /** Number of open tickets whose worker runs a turn or holds a slot for its background work. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Whether a ticket's worker runs a turn or holds a slot for its background work after its turn ended. */
  private running(ticket: Ticket): boolean {
    return runningAssignment(ticket) !== undefined && this.slots.turn(ticket.id)
  }
  /** Drops turn holds of ended tickets and unloaded workers, and records a running loaded worker's turn if its event was missed. */
  private reconcileSlots(): void {
    if (this.reconciling) return
    this.reconciling = true
    try {
      for (const ticketId of new Set([...this.slots.tickets(), ...this.slots.turnTickets()])) {
        const ticket = this.host.store.tickets.get(ticketId)
        if (!ticket || !liveTicket(ticket)) { this.slots.releaseTicket(ticketId); continue }
        const agent = this.host.context.agents.get(workerSessionId(ticketId) as SessionId)
        if (!latestAssignment(ticket) || !agent) { this.slots.releaseTurn(ticketId); continue }
        if (agent.status === 'running') this.slots.holdTurn(ticketId)
        else if (!this.settling.has(ticketId) && !this.idleChecks.has(ticketId)) this.slots.releaseTurn(ticketId)
      }
    } finally { this.reconciling = false }
  }
  /** Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives. */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    this.failed(ticketId, String(error))
  }
  /**
   * Records a `failed` report on the ticket and relays the failure to the main Session in one transaction; `work`, the workspace's
   * unpushed work, follows the summary in both, uncut by `briefFailure`.
   */
  private failed(ticketId: string, summary: string, failure?: AssignmentFailure, work?: string): void {
    this.host.store.atomic(() => {
      const full = work ? `${summary}\n\n${work}` : summary
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary: full, ...(failure ? { failure } : {}) })
      this.relay(resultRelay(updated, 'failed', work ? `${briefFailure(summary)}\n\n${work}` : briefFailure(summary)))
    })
  }
  /** Ends a ticket whose worker the Ticket meter refused at its token budget with a `dropped` report, and tells the main Session. */
  private budgetEnded(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) return
    this.host.store.atomic(() => {
      const summary = `The ticket spent its token budget, so it ends: ${String(error)}`
      this.relay(resultRelay(this.host.engine.report(ticketId, { state: 'dropped', summary }), 'dropped', briefFailure(summary)))
    })
  }
  /**
   * Fails Assignment `assignmentId` of a ticket whose worker stopped or failed, with the work its workspace holds that no remote
   * has, so the branch, HEAD and unpushed commits reach the report even when the worker never pushed or reported them; does
   * nothing when the Assignment stopped running while the workspace was checked.
   */
  private async failedWithWork(ticketId: string, assignmentId: string, summary: string, failure?: AssignmentFailure): Promise<void> {
    const work = await this.unpushedWork(ticketId)
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) return
    this.failed(ticketId, summary, failure, work)
  }
  /** Retains the provider route, recovery attempt, and failure stage with a failed report. */
  private failure(agent: Agent, error: unknown, attempt: number, maxAttempts: number, turn?: number, step?: number): AssignmentFailure {
    return {
      stage: failureStage(error),
      ...modelRoute(agent),
      attempt,
      maxAttempts,
      ...providerRetry(agent, turn, step),
    }
  }
  private relay({ id, text, result }: { id: string; text: string; result?: ResultSettlement }): void {
    this.host.sessions.relay(id, text, result)
  }
  private async launch(ticket: Ticket, assignment: Assignment): Promise<void> {
    const current = () => {
      if (this.host.closing()) throw new Error('dsh-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      const stored = this.host.store.tickets.get(ticket.id)
      return !!stored && liveTicket(stored) && latestAssignment(stored)?.id === assignment.id
    }
    const source = sourceTrigger(this.host, ticket)
    if (!current()) return
    // A removal of the workspace that the ticket's end started finishes before the workspace is checked.
    await this.stopped(ticket.id)
    if (!current()) return
    ticket = await this.rerooted(ticket)
    const workspace = ticket.execution?.directory ?? ''
    // Prepare the workspace directory once; an existing directory counts as already prepared, including worktrees created before `prepare` commands existed.
    if (!await exists(workspace)) {
      await this.prepareDirectory(ticket)
      if (!current()) return
    }
    // A ticket with a token budget reaches the model only through its meter key: without one, its worker does not start.
    await this.meter(ticket, workspace)
    if (!current()) return
    if (source?.source === 'github' && source.meta.kind === 'review_request' && ticket.execution) {
      await markReview(this.host.machine.stateDir, ticket.execution.name, workspace)
    }
    if (!current()) return
    const sessionId = workerSessionId(ticket.id)
    const agent = await this.host.sessions.ensure(sessionId, workspace, ticket.title, 'worker')
    if (!current()) return
    // A worker Session keeps the directory it was created in; one that no longer exists fails the launch instead of running there.
    const cwd = agent.session.header.cwd
    if (cwd && cwd !== workspace && !await exists(cwd)) {
      throw new Error(`The worker Session ${sessionId} runs in ${cwd}, which no longer exists; the execution root is now `
        + `${this.root()}. Delete the Session to recreate it in ${workspace}.`)
    }
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return
    // A message put back for this Assignment may still wait in the Session, kept by a restart's cancel or persisted across a
    // crash, where this launch's message would take it into a step beside the copy delivered next: that copy is the only one.
    for (const id of this.host.store.tickets.get(ticket.id)?.undelivered ?? []) agent.inbox.remove(this.host.sessions.promptedId(id))
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...retried })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...retried })
    const requestId = later ? `assignment:${ticket.id}:${assignment.id}` : first
    await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
      () => { if (!current()) throw new Error('Launch authorization changed before worker delivery') },
      () => { this.host.engine.assignmentStarted(ticket.id, assignment.id) })
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
    this.watch(ticket.id, assignment.id)
    this.armWake(ticket.id)
    const stopped = this.host.store.get(KV.executor.stopped(ticket.id))
    if (stopped?.subagents.length) void this.background(this.resumeStopped(ticket.id, agent, stopped))
  }
  /**
   * Resume the subagents a host stop stopped of the ticket's worker, now loaded (#249): each gets its own facts from the
   * worker, as the restart's Input names them. A refused resume marks the worker health entry, naming the subagent.
   */
  private async resumeStopped(ticketId: string, agent: Agent, stopped: StoppedWork): Promise<void> {
    const failed = await resumeSubagents(this.host.context, agent, stopped, this.host.lifetime)
    this.host.store.delete(KV.executor.stopped(ticketId))
    if (failed.length) throw new Error(`Resuming the subagents a restart stopped of ${ticketId} failed: `
      + failed.map(({ id, error }) => `${id}: ${error}`).join('; '))
  }
  /**
   * Gives a ticket whose directory states a token budget (`executor.tokenBudget`) a meter key with that budget as its
   * limits, and waits until its worker's route goes through the Ticket meter with it. A ticket keyed before with the same
   * budget on the same provider keeps its key; a new key ends the holds on the ticket's profile, whose earlier route it no
   * longer serves.
   * @throws Error when the directory states no budget, no Executor model is set, or the gateway gives no key in time.
   */
  private async meter(ticket: Ticket, workspace: string): Promise<void> {
    const { tokenBudget, model } = this.host.store.settings().executor
    if (!tokenBudget) return
    const limit = await readBudget(join(workspace, tokenBudget))
    if (!model) throw new Error('A token budget needs the Executor model, whose provider the ticket\'s meter key goes through')
    const keyed = await this.host.meters.key(ticket.id, limit, model,
      AbortSignal.any([this.host.lifetime, AbortSignal.timeout(METER_TIMEOUT_MS)])).catch(meterTimeout('No gateway gave the ticket a meter key'))
    if (keyed) this.host.limits.ticketKeyed(ticketProviderId(ticket.id))
  }
  /**
   * Looks at a running Assignment every `executor.silenceMinutes` minutes while it runs, and fails its ticket once its worker
   * stopped without a report that hands off (no report, only `progress`, or one from before its last delivered Input), no
   * question for a person is open, and nothing waits to wake it, so a ticket whose worker died tells its people instead of
   * staying silent. The look is lost when the process ends; a restart relaunches the Assignment, whose launch looks again.
   */
  private watch(ticketId: string, assignmentId: string): void {
    const minutes = this.host.store.settings().executor.silenceMinutes
    if (!minutes) return
    this.after(minutes * 60_000, () => {
      const ticket = this.host.store.tickets.get(ticketId)
      const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
      if (this.host.closing() || !ticket || assignment?.id !== assignmentId) return
      // A report before the last delivered Input is stale: the worker took up new work after it.
      const report = assignment.report, stale = !!report && !!assignment.deliveredAt && assignment.deliveredAt >= report.at
      // Time spent waiting under a hold is not silence: the shared limit, not the worker, keeps the ticket from going on.
      const silent = (!report || report.state === 'progress' || stale) && !ticket.attention && !ticket.undelivered.length
        && !this.held.has(ticketId) && !this.host.limits.executorWaiting()
      // A turn held for a provider cooldown is not a worker that stopped: it waits for the provider, and the look moves on.
      if (this.running(ticket) || this.cooling.has(assignmentId) || this.resuming.has(assignmentId) || this.stopping.has(ticketId) || !silent) {
        this.watch(ticketId, assignmentId); return
      }
      void this.background(this.failedWithWork(ticketId, assignmentId,
        `The worker stopped without reporting for ${minutes} minutes. Retry the ticket or send it a message to continue.`))
    })
  }
  /** Returns the stored ticket for `agent` when it is a worker session, or undefined otherwise. */
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /** Subscribes to worker session events and subagent tool results. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    this.disposers.push(ctx.on('tools/result', ({ agent, name, arguments: args }, result) => {
      if (!agent || agent.session.header.origin !== 'subagent' || name !== 'bash' || result.isError || this.host.closing()) return
      if (!record(args) || typeof args.command !== 'string' || !/\bcompiler-bench\s+(?:--cluster\s+\S+\s+)?submit\b/.test(args.command)) return
      const ticketId = this.host.sessions.parentTicketId(agent)
      if (!ticketId) return
      const { store, effects } = this.host, ticket = store.tickets.get(ticketId), { wake, commands } = store.settings().executor
      if (!ticket || !liveTicket(ticket) || !runningAssignment(ticket) || handedOff(ticket) || !wake.trim() || !commands['compiler-bench']
        || !effects.pending('wake', ticketId)) return
      // The acknowledgement only brings a journal read forward. It never names a recipient or enters the message.
      const key = KV.executor.wakeSubmits(ticketId), pending = store.get(key) ?? [], count = pending.length
      for (const block of result.content) if (block.type === 'text') {
        for (const [, run] of block.text.matchAll(DETACHED_SUBMIT)) {
          if (pending.length >= WAKE_SUBMIT_HINTS) break
          if (run && !pending.some(item => item.sender === agent.id && item.run === run)) {
            pending.push({ sender: agent.id, run, until: Date.now() + WAKE_CHECK_MS })
          }
        }
      }
      if (pending.length > count) store.atomic(() => {
        store.set(key, pending)
        if (!this.wakeWaiting.has(ticketId)) effects.expedite('wake', ticketId)
      })
    }))
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      const ticketId = ticketOfSession(agent.id)
      // A turn that starts ends the look at its worker's background work and holds its worker's slot until that turn ends;
      // the turn's own idle looks afresh.
      if (status === 'running') {
        if (ticketId !== undefined) {
          this.idleChecks.delete(ticketId)
          this.settling.get(ticketId)?.abort()
          const ticket = this.host.store.tickets.get(ticketId)
          if (ticket && liveTicket(ticket) && latestAssignment(ticket)) this.slots.holdTurn(ticketId)
        }
        return
      }
      if (status !== 'idle') {
        if (ticketId !== undefined) this.releaseIdleTurn(ticketId, agent)
        return
      }
      // The turn a stop of the worker's subagents woke and cancelled is no turn of the worker's.
      if (cancelled.delete(agent) || this.host.closing()) {
        if (ticketId !== undefined) this.releaseIdleTurn(ticketId, agent)
        return
      }
      if (ticketId === undefined) return
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (ticket && assignment && liveTicket(ticket)) {
        // Keep the turn recorded while its background look starts, so a slot query in between cannot free its slot.
        this.idleChecks.add(ticketId)
        void this.background(this.workerIdle(ticket, assignment, agent))
      } else this.releaseIdleTurn(ticketId, agent)
    }))
    // An unloaded worker holds no slot: its next Input or launch recreates it.
    this.disposers.push(ctx.on('agent/disposed', ({ agent }) => {
      const ticketId = ticketOfSession(agent.id)
      if (ticketId === undefined) return
      this.idleChecks.delete(ticketId)
      this.settling.get(ticketId)?.abort()
      this.slots.releaseTurn(ticketId)
    }))
    // A person's message typed into a worker's Session, which reaches no Thread: the ticket records only that it was steered.
    this.disposers.push(ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const ticketId = ticketOfSession(agent.id)
      if (ticketId === undefined || message.source.kind !== 'user') return
      const at = now()
      this.personal.set(ticketId, at)
      if (!this.host.store.tickets.get(ticketId)?.steered?.session) void this.background(Promise.resolve().then(() => { this.host.engine.steered(ticketId, at) }))
    }))
    // The Inputs a message of dsh-superagent's carries, which its worker reads once the Session took the message into its
    // history: a step that claimed it may be cancelled or fail before, which drops it.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      const ticketId = ticketOfSession(session.id)
      if (event.type !== 'user/message' || ticketId === undefined || event.data.source.kind !== 'dsh-superagent' || this.host.closing()) return
      const message = event.data
      void this.background(Promise.resolve().then(() => {
        const read = this.host.store.tickets.get(ticketId)?.inputs.filter(input => input.kind === 'trigger' && !input.readAt
          && this.host.sessions.promptedId(input.id) === message.id).map(input => input.id) ?? []
        if (read.length) this.host.engine.inputsRead(ticketId, read)
      }))
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, turn, step, error }) => {
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || !assignment || !liveTicket(ticket) || this.host.closing()) return
      // No call of a ticket that spent its token budget goes through the meter again: the ticket ends, so its finish command
      // can run final from the fixed side, rather than waiting under a hold that would never end.
      if (budgetSpent(error)) { void this.background(Promise.resolve().then(() => { this.budgetEnded(ticket.id, assignment.id, error) })); return }
      // A provider-wide cooldown holds the turn in place, under its own bounded backoff, without the ticket hearing of it.
      if (coolingDown(error)) { this.coolUntil(ticket.id, assignment.id, agent, error); return }
      // Any other spent shared limit holds the route instead of failing the ticket: its turn is cut off, the ticket keeps the
      // assignment, and it goes on by itself once the hold ends.
      if (limited(error) && this.onHold(ticket, assignment, agent, error)) return
      if (this.retries(assignment.id, error)) { this.resumeAfter(ticket.id, assignment.id, error); return }
      const passing = transient(error)
      const failure = this.failure(agent, error, passing ? TRANSIENT_TRIES + 1 : 1, passing ? TRANSIENT_TRIES + 1 : 1, turn, step)
      void this.background(this.failedWithWork(ticket.id, assignment.id, String(error), failure))
    }))
    // Output-token exhaustion closes a turn without `agent/error`. Continue it under the same bounded recovery policy,
    // then make the fourth exhaustion an explicit failed Ticket with diagnostics and the Retry action.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end' || !record(event.data) || !record(event.data.reason)
        || event.data.reason.kind !== 'max-tokens' || this.host.closing()) return
      const ticketId = ticketOfSession(session.id)
      const ticket = ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || !assignment || !liveTicket(ticket)) return
      const agent = this.host.context.agents.get(session.id as SessionId)
      if (!agent) return
      const error = maxTokenError()
      if (this.retries(assignment.id, error)) { this.resumeAfter(ticket.id, assignment.id, error); return }
      const turn = typeof event.data.turn === 'number' ? event.data.turn : undefined
      void this.background(Promise.resolve().then(() => {
        this.failed(ticket.id, String(error), this.failure(agent, error, TRANSIENT_TRIES + 1, TRANSIENT_TRIES + 1, turn))
      }))
    }))
  }
  /** Unsubscribes from host agent events and clears any pending transient-retry timers. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    for (const ticketId of [...this.senderStops.keys()]) this.cancelSenders(ticketId)
    this.slots.releaseAll()
    this.wakeWaiting.clear()
    this.idleChecks.clear()
    this.wakeTold.clear()
  }
  /**
   * Reconciles running and pending assignments across open tickets after a host restart: notifies Engine of interrupted
   * running assignments and re-queues pending launches (which earlier versions may have kept outside the effect queue),
   * while failed launches (`waitsForPerson`) wait for a person's message or a retry.
   */
  resume(): void {
    // A restart in this process invalidates in-flight sender work and every person's extra-slot turn it interrupts.
    for (const ticketId of [...this.senderStops.keys()]) this.cancelSenders(ticketId)
    this.slots.releaseExtra()
    // What the stop ended of a ticket that no longer runs an Assignment has no one to tell (#249).
    for (const name of this.host.store.keys(KV.executor.stopped)) {
      const ticket = this.host.store.tickets.get(name.slice(KV.executor.stopped.prefix.length))
      if (!ticket || !liveTicket(ticket) || !runningAssignment(ticket)) this.host.store.delete(name)
    }
    // Launch pending tickets oldest first (in acceptance order).
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running) {
        // A restart within this process left DSH's Sessions, jobs and subagents running: they stop first. The inbox keeps an
        // Input that was handed over but not yet taken.
        this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
        this.stopWork(ticket.id, 'dsh-superagent restarted', true)
        // #249: what the host stop ended, which the restart's Input names; its subagents are resumed once the worker launches.
        const stopped = this.host.store.get(KV.executor.stopped(ticket.id))
        this.host.engine.assignmentInterrupted(ticket.id, running.id, stopped)
        if (stopped && !stopped.subagents.length) this.host.store.delete(KV.executor.stopped(ticket.id))
        // A worker under a hold has no turn to resume: it goes on once the hold ends. The hold itself is stored, so a
        // restart brings its worker back into the wait too.
        if (this.host.limits.executorWaiting()) this.held.set(ticket.id, running.id)
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
    if (!this.sweeping) { this.sweeping = true; this.sweep() }
  }
  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  private background(work: Promise<void>): Promise<void> {
    const { health } = this.host
    return work.then(() => { if (health.get()?.state === 'error') health.set({ state: 'ready', detail: 'Worker events are handled', at: now() }) },
      (error: unknown) => { health.set({ state: 'error', detail: String(error), at: now() }) })
  }
  /**
   * Checks whether `error` is a transient failure with retry attempts remaining under `key`, mutating `this.transient`:
   * increments the attempt counter and returns `true` when retrying, or deletes `key` from `this.transient` and returns `false` when non-transient or out of tries.
   */
  private retries(key: string, error: unknown): boolean {
    const tries = this.transient.get(key) ?? 0
    if (!transient(error) || tries >= TRANSIENT_TRIES) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }
  /** Counts a failed prepare command of `assignmentId` and returns whether its launch runs again under `executor.prepareRetries`. */
  private preparesAgain(assignmentId: string): boolean {
    const key = `prepare:${assignmentId}`, tries = this.transient.get(key) ?? 0
    if (tries >= this.host.store.settings().executor.prepareRetries) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }
  /**
   * Holds a worker turn whose model provider is cooling down, and wakes it once the provider has had its backoff time: the
   * ticket keeps its state and claim, and nothing of the failure reaches its people. The turn DSH failed goes on there, and
   * a failure of it before that wake joins the wait. After `COOLDOWN_TRIES` waits without the provider taking the request
   * again, the failure is reported as any other.
   */
  private coolUntil(ticketId: string, assignmentId: string, agent: Agent, error: unknown): void {
    const waits = this.transient.get(`cool:${assignmentId}`) ?? 0
    if (waits >= COOLDOWN_TRIES) { this.failed(ticketId, String(error), this.failure(agent, error, waits, COOLDOWN_TRIES)); return }
    this.transient.set(`cool:${assignmentId}`, waits + 1)
    if (!this.cooling.has(assignmentId)) {
      const requestId = `cooldown:${assignmentId}:${waits + 1}`
      this.cooling.set(assignmentId, requestId)
      this.wakeLater(ticketId, assignmentId, requestId, RETRY_STEP, Math.min(COOLDOWN_BACKOFF_MS * 2 ** waits, COOLDOWN_BACKOFF_LIMIT_MS))
    }
  }
  /**
   * Wakes the worker of the running Assignment `assignmentId` with `text` once `backoff` passed, in a wake slot it waits for
   * while processing is paused or no slot is free, and does nothing once the Assignment no longer runs.
   */
  private wakeLater(ticketId: string, assignmentId: string, requestId: string, text: string, backoff: number): void {
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) return
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      // The turn DSH failed may have ended long before its backoff, so waking its worker is no hand-off to a person, whose
      // extra slot a person's own message keeps.
      let lease: SlotLease | undefined
      try { if (!this.running(ticket)) lease = this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      this.cooling.delete(assignmentId)
      const sent = this.host.sessions.prompt(workerSessionId(ticketId), requestId, text, 'queue')
      void this.background(sent.then(() => { this.ensureTurn(ticketId) }).finally(() => { if (lease) this.slots.release(lease) }))
    }
    this.after(backoff, go)
  }
  /** Schedules a worker turn retry with exponential backoff after a transient provider or network error. */
  private resumeAfter(ticketId: string, assignmentId: string, error: unknown): void {
    const tries = this.transient.get(assignmentId)!
    const text = `Your last turn failed for a passing reason (${String(error).slice(0, 200)}). Continue the assignment where it stopped.`
    this.resuming.add(assignmentId)
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) { this.resuming.delete(assignmentId); return }
      // Wait while processing is paused or no wake slot is free.
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      const sessionId = workerSessionId(ticketId)
      let lease: SlotLease | undefined
      try { if (!this.running(ticket)) lease = this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      const sent = this.host.sessions.prompt(sessionId, `retry:${assignmentId}:${tries}`, text, 'queue')
      void this.background(sent.then(() => { this.ensureTurn(ticketId) }).finally(() => { if (lease) this.slots.release(lease); this.resuming.delete(assignmentId) })
        .catch(failure => {
          const agent = this.host.context.agents.get(sessionId as SessionId)
          this.failed(ticketId, String(failure), agent ? this.failure(agent, failure, TRANSIENT_TRIES + 1, TRANSIENT_TRIES + 1) : undefined)
        }))
    }
    this.after(TRANSIENT_BACKOFF_MS * 2 ** (tries - 1), go)
  }
  /**
   * Holds a route after a call failed a spent shared limit: the route is recorded as held, the worker's turn is cut off
   * without a report, and its ticket keeps its assignment, open and claimed, until the hold ends and the ticket goes on. A
   * failure that names no provider is no route to hold, so the ticket fails as any other failure does.
   */
  private onHold(ticket: Ticket, assignment: Assignment, worker: Agent, error: unknown): boolean {
    const route = modelRoute(worker)
    const provider = route.provider ?? (record(error) && typeof error.provider === 'string' ? error.provider : undefined)
    // A limit no route names is no hold: it keeps the passing retries, which a 429 already had.
    if (!provider) return false
    // The route is held for the tickets that need it; this turn spent nothing, so its passing retries start afresh.
    if (costsCredits(error)) this.transient.delete(assignment.id)
    this.held.set(ticket.id, assignment.id)
    this.host.limits.holdModel({ provider, ...route.provider ? { model: route.model } : {} }, error)
    // Later, outside the event's own handling, so the cut-off turn's end is seen as a turn that ended, not as a stop.
    setImmediate(() => { worker.cancel({ kind: 'user' }, { keepInbox: true }) })
    return true
  }
  /** The tickets whose turn a hold cut off, which the next free worker slot resumes. */
  heldTickets(): { ticketId: string }[] {
    return [...this.held.keys()].map(ticketId => ({ ticketId }))
  }
  /** Starts a ticket that waited under a hold again, as its last message in its own Session, on the route the settings name now. */
  resumeHeld(ticketId: string): void {
    if (!this.held.delete(ticketId) || this.host.closing()) return
    // A launch the hold held back starts the ticket; a turn the hold cut off goes on in its Session, its inbox kept.
    const ticket = this.host.store.tickets.get(ticketId), latest = ticket && liveTicket(ticket) ? latestAssignment(ticket) : undefined
    if (!ticket || !latest) return
    if (latest.state === 'pending') this.start(ticket, latest)
    else if (ticket.undelivered.length) this.deliver(ticket, latest)
    // A cut-off turn with nothing waiting to go in has no delivery to wake its worker: the worker is told to go on.
    else this.wakeLater(ticketId, latest.id, `hold:${latest.id}:${new Date().toISOString()}`, HOLD_ENDED, 0)
  }
  /** Schedules `then` to run after `ms` milliseconds unless `dispose()` is called first. */
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); then() }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }
  /**
   * Wakes the worker of the running Assignment `assignmentId` with `text` once `killing` ended its jobs, in a wake slot it
   * waits for while processing is paused or no slot is free; does nothing once the Assignment no longer runs.
   */
  private wakeAfterKill(ticketId: string, assignmentId: string, requestId: string, text: string, killing: Promise<void>): void {
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) return
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      let lease: SlotLease | undefined
      try { if (!this.running(ticket)) lease = this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      const sent = this.host.sessions.prompt(workerSessionId(ticketId), requestId, text, 'queue')
      void this.background(sent.then(() => { this.ensureTurn(ticketId) }).finally(() => { if (lease) this.slots.release(lease) }))
    }
    // The killed jobs' ends are collected first, so none of them wakes the worker as well.
    void this.background(killing.catch(() => {}).then(go))
  }
  /**
   * A worker that handed off to a person frees its slot: its subagents stop, and its shell jobs, such as a server for the
   * person, are left to the person until the Assignment ends. They hold no slot and run past any limit; their ends are
   * collected, so none wakes the worker outside a slot, and the worker reads of each at its next turn.
   */
  private handOff(ticketId: string, agent: Agent): void {
    this.settling.get(ticketId)?.abort()
    this.idleChecks.delete(ticketId)
    this.cancelSenders(ticketId)
    this.slots.releaseTicket(ticketId)
    this.wakeWaiting.delete(ticketId)
    this.track(ticketId, stopSubagents(this.host.context, agent, true))
    const left = this.left.get(ticketId) ?? { jobs: new Set<string>(), collect: new AbortController() }
    this.left.set(ticketId, left)
    for (const job of runningJobs(this.host.context, agent.id, left.jobs)) {
      left.jobs.add(job.id)
      void this.background(collectJob(this.host.context, agent.id, job, left.collect.signal).then(async ended => {
        if (!ended) return
        const note = `Your background job ${ended.name} ended: ${ended.status}.`
        await this.host.sessions.prompt(agent.id, `ended:${job.id}`, note, { inject: 'Background job ended' })
      }))
    }
  }
  private async workerIdle(ticket: Ticket, idle: Assignment, agent: Agent): Promise<void> {
    await agent.whenIdle()
    // A turn that failed for a passing reason goes on after its backoff, and a turn a hold cut off goes on when the hold ends:
    // neither is an end of the turn.
    if (this.resuming.has(idle.id) || this.held.has(ticket.id) || agent.status !== 'idle') {
      this.idleChecks.delete(ticket.id)
      if (agent.status !== 'running') this.releaseIdleTurn(ticket.id, agent)
      return
    }
    // A turn that ended as turns do starts the count of passing failures again.
    this.transient.delete(idle.id)
    // The ticket while the Assignment that went idle runs it.
    const live = () => {
      const stored = this.host.store.tickets.get(ticket.id)
      return stored && liveTicket(stored) && runningAssignment(stored)?.id === idle.id ? stored : undefined
    }
    const before = live()
    if (!before || this.host.closing()) { this.releaseIdleTurn(ticket.id, agent); return }
    // A turn a person started in the Session is the person's work, which goes on in the background as any turn's does.
    const report = runningAssignment(before)?.report, person = this.personal.get(ticket.id)
    // The worker read what reached it before a turn that ended: one it handed off with, or one whose background work ended.
    if (handedOff(before) && !(report && person && person > report.at)) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      this.handOff(ticket.id, agent)
      return
    }
    // Its turn ends once nothing runs for it in the background, which holds its slot meanwhile: at most for the limit from
    // this idle, and until the worker runs again or the Assignment ends.
    this.slots.holdTurn(ticket.id)
    this.settling.get(ticket.id)?.abort()
    const look = new AbortController(), limit = new AbortController()
    this.settling.set(ticket.id, look)
    this.idleChecks.delete(ticket.id)
    const timer = setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
    timer.unref?.()
    let quiet: boolean
    const left = this.left.get(ticket.id)?.jobs
    try { quiet = await untilQuiet(this.host.context, agent, AbortSignal.any([this.host.lifetime, look.signal, limit.signal]), left) }
    finally { clearTimeout(timer); if (this.settling.get(ticket.id) === look) this.settling.delete(ticket.id) }
    try {
      const current = live()
      if (this.host.closing() || look.signal.aborted || (!quiet && !limit.signal.aborted) || !current || this.resuming.has(idle.id)) return
      if (quiet) { this.host.engine.turnEnded(ticket.id, idle.id); this.wokeAfterKill.delete(idle.id) }
      let stopped = ''
      if (!quiet) {
        // Its shell jobs that ran past the limit are killed; its subagents, whose stop would wake it, go on.
        const sessionId = workerSessionId(ticket.id), minutes = BACKGROUND_LIMIT_MS / 60_000
        const jobs = runningJobs(this.host.context, sessionId, left).map(job => job.name)
        if (jobs.length) {
          const killing = killJobs(this.host.context, sessionId, 'The job ran past its limit', left)
          void this.background(killing)
          const note = `Your background jobs ran ${minutes} minutes after your turn ended and were killed: ${jobs.join(', ')}.`
          const requestId = `killed:${idle.id}:${jobs.join(',')}`
          // The worker is woken once to act on the killed jobs, such as checking a watched CI run itself; when that turn's jobs
          // are killed too, it is told at its next turn and reported waiting.
          if (!this.wokeAfterKill.has(idle.id) && !handedOff(current)) {
            this.wokeAfterKill.add(idle.id)
            this.wakeAfterKill(ticket.id, idle.id, requestId, `${note} Check what they were doing and continue the assignment.`, killing)
            return
          }
          void this.background(this.host.sessions.prompt(sessionId, requestId, note, { inject: 'Background jobs killed' }))
        }
        stopped = jobs.length ? `Background jobs ran ${minutes} minutes after the worker's turn ended and were killed: ${jobs.join(', ')}.`
          : `Subagents still ran ${minutes} minutes after the worker's turn ended.`
      }
      // The worker may have reported while its turn ended; a blocked or failed report a person's message has lifted is stale.
      if (handedOff(current)) return
      const last = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
      const text = last?.type === 'assistant/message'
        ? last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
      const said = [text, stopped].filter(Boolean).join('\n\n')
      this.host.store.atomic(() => {
        const before = latestReport(current)?.summary ?? ''
        const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: said || before })
        this.armWake(ticket.id)
        // What it says of a wake alone stays as the ticket's latest report.
        if (!stopped && onlyWoken(current, this.personal.get(ticket.id))) return
        // A quiet final after orchestrator_report is not a new status or an empty handoff.
        if (said) this.relay(resultRelay(updated, 'waiting', said))
        else if (!before.trim()) {
          this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
        }
      })
    } finally { this.releaseIdleTurn(ticket.id, agent) }
  }
  /**
   * Arms the wake of a ticket (see `wakeQueued`) when `executor.wake` or `executor.wakeMinutes` is set: at each launch, and at
   * each waiting report, which arms one set since the launch. It is a durable `wake` effect, so a restart keeps it.
   */
  private armWake(ticketId: string): void {
    const { wake, wakeMinutes } = this.host.store.settings().executor
    if (wake.trim() || wakeMinutes) this.host.effects.enqueue('wake', ticketId, { ticketId })
  }
  /**
   * One look of an open ticket's wake, at `WAKE_CHECK_MS` and sooner for outstanding writer submits: it runs the `executor.wake`
   * command and routes what the command says changed since the last look that routed it (`readWake`). A line ending with
   * ` [sender=<id>]` whose sender it can reach goes to that subagent through DSH, resuming it with its history; the rest is an
   * Input of the worker, which reaches a worker at work at its next step and opens a turn for an idle one, also while its
   * subagents and shell jobs work; it states what changed, never what to do. Once `executor.wakeMinutes` passed since a waiting
   * report with nothing of the worker's running, the Input says that instead.
   *
   * It does not look while the worker handed off to a person: the cursor stays as it was, and the first look after the person's
   * message routes everything since, writers' lines included. It looks while an Input is on its way, or the worker's turn waits
   * for the model provider or a transient backoff: a sender line goes to its writer then, and only the worker's own lines wait
   * in `wakeHeld` while it cannot hear an Input, in one message. A sender line whose ticket holds no normal worker slot while
   * its worker is idle waits for one: the look reserves a normal slot and holds it while the writer works, or defers the whole
   * look until one is free, including while the ticket runs only in a person's extra slot. Held lines keep the newest that fit
   * with the footer in `WAKE_CHARS` and say how many older ones were left out. A command that fails is told to the worker once
   * it failed for `WAKE_FAILED_MS`. A look whose cursor cannot be stored after telling a writer remembers those lines, so its
   * retry does not tell them again.
   */
  private async wakeQueued({ ticketId, regularAt = 0, catchUp }: EffectPayloads['wake']): Promise<void> {
    const cursor = KV.executor.wakeCursor(ticketId), heldKey = KV.executor.wakeHeld(ticketId), submits = KV.executor.wakeSubmits(ticketId)
    const { wake: command, wakeMinutes } = this.host.store.settings().executor
    const open = this.host.store.tickets.get(ticketId)
    if (!open || !liveTicket(open) || (!command.trim() && !wakeMinutes)) {
      this.host.store.delete(cursor); this.host.store.delete(heldKey); this.host.store.delete(submits); this.wakeFails.delete(ticketId)
      this.wakeWaiting.delete(ticketId); this.clearTold(ticketId)
      return
    }
    const hearing = (): { ticket: Ticket; assignment: Assignment; blocked: boolean } => {
      const ticket = this.host.store.tickets.get(ticketId), assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
      if (!ticket || !assignment || this.host.closing() || handedOff(ticket)) throw new Later('The worker hears of no change now')
      const blocked = !!ticket.undelivered.length || this.resuming.has(assignment.id) || this.cooling.has(assignment.id)
      return { ticket, assignment, blocked }
    }
    const first = hearing(), started = Date.now(), regular = started >= regularAt, before = this.host.store.get(submits) ?? []
    // A submit that raced the last read is owed one journal check even if its hint expires before dispatch.
    if (!regular && !catchUp && !before.some(item => item.until > started)) {
      this.host.effects.enqueue('wake', ticketId, { ticketId, regularAt }, regularAt - started)
      return
    }
    const read = command.trim() ? await this.readWake(first.ticket, command, this.host.store.get(cursor) ?? '', regular).catch((error: unknown) =>
      ({ error: (error instanceof Error ? error.message : String(error)).slice(0, 300) })) : undefined
    const { ticket, assignment, blocked } = hearing()
    if (assignment.id !== first.assignment.id) throw new Later('Another Assignment took over the ticket')
    const changes = read && 'changes' in read ? read.changes : undefined
    const senderLines = !!changes && changes.split('\n').some(line => WAKE_SENDER.test(line))
    let lease: SlotLease | undefined
    let sender: { signal: AbortSignal; done: () => void } | undefined
    const told: string[] = []
    try {
      const live = (): Ticket => {
        const current = this.host.store.tickets.get(ticketId)
        if (this.host.closing() || !current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id || handedOff(current)) {
          throw new Later('The worker hears of no change now')
        }
        return current
      }
      // A writer route needs the ticket's own normal slot; share the slot its running worker holds, or admit this look
      // through the normal wake queue when it has none. A slotless direct turn may end while a lookup or cold admission
      // awaits, so recheck admission before sending and defer when no normal slot is free.
      const admit = () => {
        const current = live()
        if (this.slots.extraOnly(ticketId)) throw new Later('No worker slot is free')
        if (lease?.active) return
        lease = this.running(current) ? this.slots.share(ticketId, 'wake') : this.slots.reserve(ticketId, 'wake')
      }
      if (senderLines) {
        this.wakeWaiting.add(ticketId)
        admit()
        sender = this.startSender(ticketId, assignment.id, admit)
      } else this.wakeWaiting.delete(ticketId)
      const alive = () => {
        if ((sender?.signal.aborted ?? this.host.lifetime.aborted) || this.host.closing()) throw new Later('The worker hears of no change now')
        live()
      }
      const at = now(), past = (since: string, ms: number) => Date.parse(at) - Date.parse(since) >= ms
      const failure = read && 'error' in read ? read.error : undefined
      const fails = failure === undefined ? undefined : this.wakeFails.get(ticketId) ?? { since: at }
      if (fails) this.wakeFails.set(ticketId, fails); else this.wakeFails.delete(ticketId)
      const pending = this.host.store.get(heldKey)
      const held = [...(pending?.lines ?? [])]
      let footer = pending?.footer
      if (changes) {
        const routed = await this.tellChanges(ticketId, changes, at, this.rememberedTold(ticketId), sender?.signal ?? this.host.lifetime, told, alive, admit)
        if (routed.lines.length) {
          held.push(...routed.lines)
          footer = routed.footer ?? footer
        }
      }
      alive()
      // Once a sender route is admitted, hold the worker's slot for the resumed background work even if storing the cursor fails.
      if (senderLines && !this.running(ticket)) this.holdBackground(ticketId)
      const fit = wakeFit(held, footer, pending?.older ?? 0)
      const hasHeld = fit.lines.length > 0 || fit.older > 0
      const deliver = !blocked && hasHeld
      let text: string | undefined
      if (deliver) {
        text = wakeText(at, fit)
      } else if (!blocked && fails && !fails.told && past(fails.since, WAKE_FAILED_MS)) {
        fails.told = true
        text = `The deployment's wake check (executor.wake) has failed since ${fails.since}, so nothing tells you what changed: ${failure}`
      } else if (regular && !blocked && wakeMinutes) {
        const current = this.host.store.tickets.get(ticketId)
        const waiting = current ? await this.waitingSince(current) : undefined
        alive()
        if (waiting && past(waiting, wakeMinutes * 60_000)) {
          text = `${wakeMinutes} minutes (executor.wakeMinutes) have passed since your last turn ended, by ${waiting}; no subagent or shell job of yours runs now.`
        }
      }
      this.host.store.atomic(() => {
        if (read && 'cursor' in read) {
          this.host.store.set(cursor, read.cursor)
          this.host.store.delete(KV.executor.wakeTold(ticketId))
        }
        if (!deliver && hasHeld) this.host.store.set(heldKey, { lines: fit.lines, ...(fit.older ? { older: fit.older } : {}),
          ...(fit.footer ? { footer: fit.footer } : {}) })
        else this.host.store.delete(heldKey)
        if (text) this.host.engine.note(ticketId, text, 'wake')
        if (!fails) {
          const now = Date.now(), next = regular ? now + WAKE_CHECK_MS : regularAt
          // Only acknowledgements visible before this read can be answered by it. A new submit may race a slow read or a cold resume.
          const arrived = this.host.store.get(submits)?.slice(before.length) ?? []
          if (before.length && changes) for (const line of changes.split('\n')) {
            // A turn's separate counter notice reaches its author too, but isn't another submit's reply.
            if (/; compiler-bench (?:--cluster \S+ )?where-time --turn \d+ \[turns\.jsonl\] \[sender=/.test(line)) continue
            const sender = WAKE_SENDER.exec(line)?.[1]
            const index = before.findIndex(item => item.sender === sender)
            if (index !== -1) before.splice(index, 1)
          }
          const pending = command.trim() ? [...before, ...arrived].filter(item => item.until > now) : []
          if (pending.length) this.host.store.set(submits, pending)
          else this.host.store.delete(submits)
          if (arrived.length) this.host.effects.enqueue('wake', ticketId, { ticketId, regularAt: next, catchUp: true }, 0)
          else this.host.effects.enqueue('wake', ticketId, { ticketId, regularAt: next },
            Math.max(0, Math.min(pending.length ? WAKE_WRITER_MS : WAKE_CHECK_MS, next - now)))
        }
      })
      if (read && 'cursor' in read) this.wakeTold.delete(ticketId)
      this.wakeWaiting.delete(ticketId)
      // The effect retries after `WAKE_CHECK_MS` too, and its health shows people why the check fails.
      if (fails) throw new Error(failure)
    } catch (error) {
      const deferred = sender?.signal.aborted ? sender.signal.reason : undefined
      const later = deferred instanceof Later ? deferred : undefined
      if (told.length) this.keepTold(ticketId, told)
      if (sender?.signal.aborted && !later) this.wakeWaiting.delete(ticketId)
      if (sender?.signal.aborted && !(error instanceof Later)) throw later ?? new Later('The worker hears of no change now')
      throw error
    } finally {
      sender?.done()
      if (lease) this.slots.release(lease)
    }
  }
  /**
   * Holds `ticketId`'s normal worker slot while subagents or shell jobs a wake resumed run for its idle worker, until that
   * work ends, the worker runs again, or its Assignment ends, as a post-turn look does (at most `BACKGROUND_LIMIT_MS`).
   * Jobs the worker left to a person hold no slot, so they do not extend this look.
   */
  private holdBackground(ticketId: string): void {
    const agent = this.host.context.agents.get(workerSessionId(ticketId) as SessionId)
    if (!agent) return
    this.slots.holdTurn(ticketId)
    this.settling.get(ticketId)?.abort()
    const look = new AbortController()
    this.settling.set(ticketId, look)
    const timer = setTimeout(() => { look.abort() }, BACKGROUND_LIMIT_MS)
    timer.unref?.()
    const left = this.left.get(ticketId)?.jobs
    void this.background((async () => {
      try { await untilQuiet(this.host.context, agent, AbortSignal.any([this.host.lifetime, look.signal]), left) }
      finally {
        clearTimeout(timer)
        if (this.settling.get(ticketId) === look) this.settling.delete(ticketId)
        this.releaseIdleTurn(ticketId, agent)
      }
    })())
  }
  /**
   * Sends each agent named on a change line its own lines through DSH's subagents, resuming one left cold with its history,
   * skips occurrences already told by a look whose cursor could not be stored, and returns the lines the worker still needs:
   * those without a sender and those whose sender it could not reach, with the page footer the wake check gave them, and the
   * lines the subagents accepted.
   */
  private async tellChanges(ticketId: string, changes: string, at: string, already: ReadonlyMap<string, number>, signal: AbortSignal,
    told: string[], alive: () => void, admit: () => void): Promise<{ lines: string[]; footer?: string }> {
    const lines = changes.split('\n')
    const footer = lines.length > 1 && lines.at(-1) === WAKE_PAGE ? lines.pop() : undefined
    const used = new Map<string, number>(), kept: { line: string; sender?: string }[] = [], groups = new Map<string, string[]>()
    for (const line of lines) {
      const seen = used.get(line) ?? 0
      if (seen < (already.get(line) ?? 0)) { used.set(line, seen + 1); continue }
      const sender = WAKE_SENDER.exec(line)?.[1]
      kept.push({ line, ...(sender ? { sender } : {}) })
      if (sender) groups.set(sender, [...groups.get(sender) ?? [], line])
    }
    const worker = this.host.context.agents.get(workerSessionId(ticketId) as SessionId), unreached = new Set<string>()
    for (const [sender, said] of groups) {
      alive()
      try {
        if (await tellSubagent(this.host.context, worker, sender, wakeText(at, wakeFit(said, footer)), signal, admit)) told.push(...said)
        else unreached.add(sender)
      } catch (error) {
        if (signal.aborted) alive()
        throw error
      }
      alive()
    }
    const lead = kept.filter(({ sender }) => !sender || unreached.has(sender)).map(({ line }) => line)
    return { lines: lead, ...(footer ? { footer } : {}) }
  }
  /** When a ticket's worker was reported waiting, while that report stands and neither its turn, a subagent nor a shell job of it runs. */
  private async waitingSince(ticket: Ticket): Promise<string | undefined> {
    const report = runningAssignment(ticket)?.report, sessionId = workerSessionId(ticket.id)
    const agent = this.host.context.agents.get(sessionId as SessionId)
    if (report?.state !== 'waiting' || this.running(ticket) || runningJobs(this.host.context, sessionId, this.left.get(ticket.id)?.jobs).length
      || (agent && await subagentsWork(this.host.context, agent))) return undefined
    return report.at
  }
  /**
   * One run of the wake command for `ticket`, as the finish command runs, for at most `WAKE_TIMEOUT_MS`, with `since`, the cursor
   * its last look that delivered its lines printed, in `DSH_SUPERAGENT_WAKE_SINCE` (empty at the first): its first line gives the
   * cursor it read up to (`WAKE_CURSOR`), and the lines after it what changed since. On regular looks the ticket's spend, which the
   * gateway reads while the key stays, is in `DSH_SUPERAGENT_TOKEN_SPEND`, as the finish command gets the ticket's whole spend; one
   * the gateway cannot read within `WAKE_SPEND_MS` is left unset, as what changed matters without it.
   * @throws Error when the command fails, or its first line gives no cursor.
   */
  private async readWake(ticket: Ticket, command: string, since: string, regular: boolean): Promise<{ cursor: string; changes: string }> {
    const env: Record<string, string> = { ...Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value])), DSH_SUPERAGENT_WAKE_SINCE: since }
    if (regular) {
      const spend = await this.host.meters.read(ticket.id, AbortSignal.any([this.host.lifetime, AbortSignal.timeout(WAKE_SPEND_MS)])).catch(() => undefined)
      if (spend && spend.state !== 'unknown') env.DSH_SUPERAGENT_TOKEN_SPEND = JSON.stringify(spend)
    }
    const output = await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], this.root(), AbortSignal.any([this.host.lifetime,
      AbortSignal.timeout(WAKE_TIMEOUT_MS)]), { env, label: `the wake command for ${ticket.execution?.directory ?? ticket.id}`, timeoutMs: WAKE_TIMEOUT_MS })
    const [first = '', ...changes] = output.trim().split('\n')
    if (!first.startsWith(WAKE_CURSOR)) throw new Error(`Its output does not start with a "${WAKE_CURSOR}" line: ${first.slice(0, 100)}`)
    return { cursor: first.slice(WAKE_CURSOR.length).trim(), changes: changes.join('\n').trim() }
  }
}
