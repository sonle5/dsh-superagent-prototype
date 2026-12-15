/** Model-route and GitHub-token holds: a failing shared limit pauses the work that needs it until the route works again. */
import type { Context } from '@deepseek-ai/cordis'
import type { Settings } from '../policy.ts'
import type { Health } from '../sources/host.ts'
import type { HealthEntry } from '../infra/health.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

const now = (): string => new Date().toISOString()
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** The spare Session that probes a held route `key`: a Session of the deployment's own, never a Ticket's or a person's. */
export const probeSessionId = (key: string): string => `probe-${key.replace(/[^A-Za-z0-9_-]+/g, '-')}`

/** A model route as the settings name it: a provider and a model, with the reasoning effort a Session runs it at. */
export interface RouteIdentity { provider: string; model: string; reasoningEffort?: string }
/**
 * A model route or GitHub token whose latest call failed a shared limit. `key` makes it unique and names the route, never a
 * secret; `label` is what the panel shows.
 */
export interface Hold {
  kind: 'model' | 'github'
  key: string
  label: string
  provider: string
  /** The model the call failed on (a GitHub login for a token); empty when the provider failed as a whole. */
  model: string
  /** The error, one line, without a secret. */
  error: string
  /** When the route first failed in this run of failures, or when its latest probe failed. */
  at: string
  /** The latest failed probe of the route, which schedules the next. */
  probedAt?: string
  /** The earliest the provider said the route might work again, from `Retry-After`, a cooldown or `x-ratelimit-reset`. */
  resetAt?: string
  /** Failed probes so far; the next runs `min(PROBE_FIRST_MS * 2 ** probes, PROBE_MAX_MS)` after `probedAt ?? at`. */
  probes: number
}
/** A GitHub token's budget, as its rate-limit headers state it. */
export interface Budget { remaining: number; limit: number; resetAt?: string; at: string }
/** First probe delay, its ceiling, and the part of a GitHub budget kept for queued writes, which reads never spend. */
export const PROBE_FIRST_MS = 2 * 60_000, PROBE_MAX_MS = 15 * 60_000, GITHUB_RESERVE = 200
/**
 * What a probe asks its Session: one model call on the held route, so it shows whether the route works again. The Session
 * is no Ticket's and no person's, so nothing said here reaches a worker's conversation.
 */
export const PROBE_TEXT = 'Spare turn for dsh-superagent: it checks that the model route the settings name works after a failing '
  + 'call. Take no action and record no work; end the turn at once.'

/** When the next probe of a held route runs: on backoff from the last failure, or at a stated reset if that is later. */
export function nextProbe(hold: Pick<Hold, 'at' | 'probedAt' | 'resetAt' | 'probes'>, first = PROBE_FIRST_MS, max = PROBE_MAX_MS): string {
  const last = Date.parse(hold.probedAt ?? hold.at), delay = Math.min(first * 2 ** hold.probes, max)
  const reset = hold.resetAt ? Date.parse(hold.resetAt) : NaN
  // The stated reset time never keeps a hold alive: it only adds one probe at that moment.
  return new Date(Number.isFinite(reset) && reset > last + delay ? reset : last + delay).toISOString()
}
/** True when a budget is down to the reserve kept for queued writes and, by the time GitHub stated, is not reset yet. */
export function readPaused(budget: Budget | undefined, at = now()): boolean {
  if (!budget || budget.remaining >= GITHUB_RESERVE) return false
  return !budget.resetAt || new Date(budget.resetAt).toISOString() > at
}
/**
 * Provider codes for a route that is not there as configured: a model the provider does not serve, or one with no healthy
 * upstream behind it. Waiting changes nothing, so such a failure is tried no further, and its route is held until the settings
 * name another one or a person resumes it.
 */
export const HARD_ROUTE_CODES = /^(?:MODEL_NOT_FOUND|NO_AVAILABLE_WORKERS)$/i
/** The refusal text of a hard route failure, which providers also send without their code. */
const HARD_ROUTE_TEXT = /model_not_found|no_available_workers|not found or no router available|no available workers|circuits? (?:open|unhealthy)/i
/**
 * True when `error` names a hard failure of the model route itself: a model the provider does not serve, or no healthy worker
 * behind it. Such a failure is no passing retry, and its route is held like a spent limit.
 */
export function hardRoute(error: unknown): boolean {
  const failure = record(error) ? error : {}
  if (typeof failure.code === 'string' && HARD_ROUTE_CODES.test(failure.code)) return true
  return typeof failure.status === 'number' && (failure.status === 404 || failure.status === 503)
    && HARD_ROUTE_TEXT.test(`${failure.code ?? ''} ${failure.message ?? ''}`)
}
/**
 * True when the error is a rejection of the model route itself that waiting may lift: an HTTP 429, a rate limit, a cooldown,
 * an exhausted quota, or a hard route failure (see `hardRoute`). A 401 or a credential that cannot be used is no such limit —
 * waiting does not renew it — so it fails the Ticket and shows as Failing instead.
 */
export function limited(error: unknown): boolean {
  if (hardRoute(error)) return true
  const failure = record(error) ? error : {}
  if (typeof failure.status === 'number') return failure.status === 429
  if (typeof failure.code === 'string' && /RATE_LIMIT|COOLDOWN|QUOTA/i.test(failure.code)) return true
  const text = error instanceof Error ? `${error.name} ${error.message}` : record(error) && typeof error.message === 'string' ? error.message : String(error)
  return /\b429\b|rate[ _-]?limit|cooldown|quota|too many requests/i.test(text) || HARD_ROUTE_TEXT.test(text)
}
/**
 * True when the failure is a refusal of a request that spends nothing: a model cooldown or a rate limit refuses before the
 * provider serves it. Any other failure, such as a 5xx or a timeout, may have spent what it sent.
 */
export function costsCredits(error: unknown): boolean {
  const failure = record(error) ? error : {}
  if (failure.status === 429) return true
  return typeof failure.code === 'string' && /RATE_LIMIT|COOLDOWN|QUOTA/i.test(failure.code)
}
/** The soonest future time `error` or its causes state for a route: `Retry-After`, a cooldown, or a numeric reset time. */
export function statedReset(error: unknown, at: number): string | undefined {
  const times: number[] = []
  for (let item: unknown = error, depth = 0; item !== undefined && item !== null && depth < 5; depth++) {
    const failure = record(item) ? item : {}
    const after = failure.providerRetryAfterMs
    if (typeof after === 'number' && after > 0) times.push(at + after)
    const retryAfter = typeof failure.retryAfter === 'string' && /^\d+(?:\.\d+)?$/.test(failure.retryAfter.trim())
      ? Number(failure.retryAfter) : failure.retryAfter
    if (typeof retryAfter === 'number' && retryAfter > 0) times.push(at + retryAfter * 1000)
    for (const value of [failure.cooldownEndsAt, failure.cooldownUntil, failure.resetAt, failure.resetsAt]) {
      const time = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN
      if (Number.isFinite(time)) times.push(time < 1e12 ? time * 1000 : time)
    }
    item = failure.cause
  }
  const latest = Math.max(...times)
  return Number.isFinite(latest) && latest > at ? new Date(latest).toISOString() : undefined
}
/** The budget a GitHub response states in its headers (lowercase names), or undefined when it states no remaining count. */
export function budgetOf(headers: Record<string, string | undefined>, at = now()): Budget | undefined {
  const remaining = Number(headers['x-ratelimit-remaining']), limit = Number(headers['x-ratelimit-limit']), reset = Number(headers['x-ratelimit-reset'])
  if (headers['x-ratelimit-remaining'] === undefined || !Number.isInteger(remaining) || remaining < 0) return undefined
  return { remaining, limit: Number.isInteger(limit) && limit > 0 ? limit : 0,
    ...Number.isInteger(reset) && reset > 0 ? { resetAt: new Date(reset * 1000).toISOString() } : {}, at }
}

/** Host dependencies used by `LimitHolds`. */
export interface LimitHoldsHost {
  readonly store: Pick<Store, 'get' | 'set' | 'settings'>
  /** The `limits` health entry, which reports the held routes and tokens. */
  readonly health: HealthEntry
  /** DSH Cordis context: one warning per held route. */
  readonly context: Context
  /** The main Session, which probes a held route on the Eval route while it is idle. */
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** When the deployment's main Session is busy with work of its own, so no spare turn of it is free to probe in. */
  mainBusy(): boolean
  /**
   * Probes `route` with one spare turn of `sessionId`, which runs on it: the promise resolves once that turn completed and
   * rejects with the failure it ended on. An error of starting the probe is no result of the route. A Session the
   * deployment has not yet, such as a spare probe Session, is created on the way.
   */
  probe(sessionId: string, route: RouteIdentity, text: string): Promise<void>
  /**
   * Reads `login`'s GitHub token once, whatever its hold, as `gh api rate_limit` does, and settles with whether the token
   * works: a resolved call shows its budget again, and a refusal rejects. A read a hold keeps back is no probe.
   */
  probeGithub(login: string): Promise<void>
  /** The open tickets any hold keeps from their next turn, as this process knows them. */
  waiting(): { ticketId: string }[]
  /** Starts a ticket that waited under a hold again, on whatever route the settings name now. */
  resumed(ticketId: string): void
}

/**
 * Keeps the stored record of model routes and GitHub tokens whose latest call failed a shared limit and probes a held route
 * on its backoff, at a stated reset and when a person resumes it. A hold ends on whichever comes first: a probe turn that
 * works, a settings change that names another provider or model for the route, a new meter key for the Ticket whose profile
 * the route is on, or a person's Resume now, which lifts every hold. Once it ends, the tickets that waited on the route go
 * on by themselves, on whatever route the settings name then.
 */
export class LimitHolds {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** GitHub token budgets, which every response updates; a token linked again starts a new budget. */
  private readonly budgets = new Map<string, Budget>()
  /** Whether a probe turn runs, so one Session runs one spare turn at a time. */
  private probing = false
  /** The probe turn that runs, until its end or its next check settles it, and the timers of its next check. */
  private turn?: { key: string; sessionId: string; route: RouteIdentity }
  private readonly missed = new Set<ReturnType<typeof setTimeout>>()
  /** The tickets a hold's end started again, which a person's Resume now reports. */
  private lastStarted: string[] = []
  private disposed = false
  constructor(private readonly host: LimitHoldsHost) {
    host.lifetime.addEventListener('abort', () => { this.disposed = true; this.stop() }, { once: true })
  }
  /** Every hold, oldest first. */
  list(): Hold[] { return (this.host.store.get(KV.limits.holds) ?? []).slice().sort((a, b) => a.at.localeCompare(b.at)) }
  /** The hold on `provider`'s route to `model`. */
  modelHold(provider: string, model?: string): Hold | undefined {
    return this.list().find(hold => hold.kind === 'model' && hold.provider === provider
      // A provider that failed as a whole holds every model behind it.
      && (hold.model === '' || hold.model === model))
  }
  /** The hold on the GitHub token of `login`. */
  githubHold(login: string | undefined): Hold | undefined {
    return login ? this.list().find(hold => hold.kind === 'github' && hold.model === login) : undefined
  }
  /** Whether GitHub reads pause: the token is held, or its budget is down to the reserve kept for the queued writes. */
  githubWaiting(login: string | undefined): boolean {
    return !!this.githubHold(login) || readPaused(login === undefined ? undefined : this.budgets.get(login))
  }
  /**
   * Whether an Executor turn must wait. Without a configured route, the deployment runs no worker on a held route of its own,
   * so every hold keeps it back; a configured route waits for its own hold alone.
   */
  executorWaiting(): boolean {
    const route = this.host.store.settings().executor.model
    return route ? !!this.modelHold(route.provider, route.model) : this.list().some(hold => hold.kind === 'model')
  }
  /** The GitHub budget this process knows for `login`. */
  budget(login: string): Budget | undefined { return this.budgets.get(login) }
  /**
   * Records a failed call on a model route and holds it. `route.provider` is the provider, or a `provider/model` as a failure
   * names it, which holds that model; a failure that names no model holds every model behind its provider.
   */
  holdModel(route: { provider?: string; model?: string }, error: unknown, at = now()): Hold | undefined {
    const named = route.provider ?? ''
    if (!named) return undefined
    const slash = named.indexOf('/'), provider = slash >= 0 ? named.slice(0, slash) : named
    const model = route.model ?? (slash >= 0 ? named.slice(slash + 1) : '')
    return this.record({ kind: 'model', key: `model:${provider}:${model || '*'}`, label: `${provider} / ${model || 'all models'}`, provider, model }, error, at)
  }
  /** Ends a model route's hold once a call on it worked. */
  clearedModel(provider: string, model?: string): void {
    const hold = this.modelHold(provider, model)
    if (hold) this.clear(hold)
  }
  /**
   * Records a failed GitHub call on `login`'s token — a secondary rate limit or a 429 — and probes it on backoff: nothing
   * else would tell when the limit lifted, since every read the hold keeps back waits for a response it never sees.
   */
  holdGithub(login: string, error: unknown, at = now()): Hold {
    return this.record({ kind: 'github', key: `github:${login}`, label: `github / @${login}`, provider: 'github', model: login }, error, at)
  }
  /** A person's Resume now: lifts every hold, and starts the tickets that waited on one on the route the settings name now. */
  resumeAll(): { resumed: number; tickets: string[] } {
    const holds = this.list()
    if (!holds.length) return { resumed: 0, tickets: [] }
    this.clear(...holds)
    return { resumed: holds.length, tickets: this.lastStarted }
  }
  /**
   * A settings save. Switching the deployment's provider or model ends the holds on the old route at once, and the tickets
   * that waited on it start again on the route the settings name now. A credential rotated through the provider's own profile
   * is picked up by the next call, whose failure holds the route again.
   */
  settingsChanged(settings: Settings): void {
    // A deployment that names no route leaves its holds to their probes: no settings route can be the one they failed on.
    const routes = [settings.executor.model, settings.eval.model].filter((route): route is { provider: string; model: string } => !!route)
    const stale = this.list().filter(hold => !this.named(hold, routes))
    if (stale.length) this.clear(...stale)
  }
  /**
   * A Ticket keyed again: its meter profile `provider` now copies the provider it was keyed for, so a route held on the
   * profile before is one it no longer serves, and a probe of it could never work. Those holds end, as a settings switch
   * away from them would end them.
   * @param provider - The Ticket's meter profile, as `ticketProviderId` names it.
   */
  ticketKeyed(provider: string): void {
    const stale = this.list().filter(hold => hold.kind === 'model' && hold.provider === provider)
    if (stale.length) this.clear(...stale)
  }
  /** Whether the deployment still names the model `hold` failed on, through the same provider. */
  private named(hold: Hold, routes: readonly { provider: string; model: string }[]): boolean {
    if (hold.kind !== 'model' || !routes.length) return true
    return routes.some(route => route.provider === hold.provider && (hold.model === '' || hold.model === route.model))
  }
  /** After a restart: its probes run again, and its health entry shows the holds it kept. */
  restore(): void {
    for (const hold of this.list()) this.schedule(hold)
    this.report()
  }
  /** Reads the GitHub budgets the Source reports: every response it makes updates its token's budget there. */
  readBudgets(started: number): void {
    for (const item of this.host.store.get(KV.github.budgets) ?? []) if (item.started === started) this.noteBudget(item.login, item.budget)
  }
  /** The budget a GitHub response stated, which every response of the token updates; a token over its budget holds it. */
  noteBudget(login: string, budget: Budget, started?: number): void {
    // A budget written down for another token, such as one linked again, is not this token's.
    if (started !== undefined && this.started !== started) return
    this.budgets.set(login, budget)
    const hold = this.githubHold(login)
    if (hold && !readPaused(budget)) this.clear(hold)
  }
  /** The moment the GitHub token in use was linked, which a budget from after that belongs to. */
  set started(value: number | undefined) { this.linked = value }
  private linked?: number
  dispose(): void { this.disposed = true; this.stop() }
  private stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.replace()
  }
  /** Stores a failed call as a hold; a route already held keeps its first failure and takes the new reset time. */
  private record(route: Omit<Hold, 'error' | 'at' | 'probes'>, error: unknown, at: string): Hold {
    const previous = this.list().find(hold => hold.key === route.key)
    const reset = statedReset(error, Date.parse(at))
    const hold: Hold = { ...route, ...previous ? { at: previous.at, probes: previous.probes } : { at, probes: 0 }, error: this.shown(error),
      ...reset === undefined ? {} : { resetAt: reset } }
    this.put(hold)
    // One warning per held route, not one per ticket that failed on it.
    if (!previous) this.host.context.logger.warn('dsh-superagent: %s is held after a failing call: %s', hold.label, hold.error)
    this.schedule(hold)
    return hold
  }
  private put(hold: Hold): void {
    if (this.disposed) return
    this.host.store.set(KV.limits.holds, [...this.list().filter(item => item.key !== hold.key), hold])
    this.report()
  }
  /** Ends holds, and starts the tickets that waited on their routes again, on whatever route the settings name now. */
  private clear(...holds: Hold[]): void {
    if (!holds.length || this.disposed) return
    const gone = new Set(holds.map(hold => hold.key))
    for (const key of gone) {
      const timer = this.timers.get(key)
      if (timer) clearTimeout(timer)
      this.timers.delete(key)
    }
    this.host.store.set(KV.limits.holds, this.list().filter(hold => !gone.has(hold.key)))
    this.report()
    // Only a ticket whose own route is free goes on: another route's hold, or the GitHub token's, starts nothing.
    const route = this.host.store.settings().executor.model, free = !route || !this.modelHold(route.provider, route.model)
    const started: string[] = []
    if (free) for (const item of this.host.waiting()) {
      this.host.resumed(item.ticketId)
      started.push(item.ticketId)
    }
    this.lastStarted = started
  }
  private report(): void {
    const holds = this.list()
    // A model route says when the provider expected it back and when the next check runs; a GitHub token is checked by its reads.
    const lines = holds.map(hold => {
      const parts = [`${hold.label} is held since ${hold.at}: ${hold.error}`]
      if (hold.resetAt) parts.push(`the provider said it may work again at ${hold.resetAt}`)
      parts.push(`the next check runs at ${nextProbe(hold)}`)
      return parts.join('; ')
    })
    const entry: Health = holds.length
      ? { state: 'paused', at: holds.at(-1)!.probedAt ?? holds.at(-1)!.at, detail: lines.join('; ') }
      : { state: 'ready', detail: 'No model route or GitHub token is held' }
    this.host.health.set(entry)
  }
  /** The error a hold keeps: one line, at most 300 characters, with anything that looks like a secret taken out. */
  private shown(error: unknown): string {
    const name = error instanceof Error && error.name !== 'Error' ? `${error.name}: ` : ''
    // The failure a turn's end carries is a plain object with its own message, not an Error.
    const message = error instanceof Error ? error.message : record(error) && typeof error.message === 'string' ? error.message : String(error)
    return `${name}${message}`.replace(/\s+/g, ' ').trim().slice(0, 300)
  }
  /**
   * Schedules the next probe of a held route on its backoff, and one more at a stated reset beyond it. Each wait is one
   * timeout the platform holds itself, since a stated reset days away cannot be held exactly; every fired timeout is cleared
   * again before the next, and the probe goes out once the next check time has come.
   */
  private schedule(hold: Hold): void {
    const previous = this.timers.get(hold.key)
    if (previous) clearTimeout(previous)
    const timer = setTimeout(() => {
      if (this.timers.get(hold.key) !== timer) return
      this.timers.delete(hold.key)
      if (Date.now() < Date.parse(nextProbe(hold))) { this.schedule(hold); return }
      this.probe(hold.key)
    }, Math.min(Math.max(PROBE_FIRST_MS, Date.parse(nextProbe(hold)) - Date.now()), PROBE_MAX_MS))
    this.timers.set(hold.key, timer)
  }
  /**
   * Probes a held route with one spare turn on that route: in the Session of the first Ticket whose Session sits on it, or in
   * the main Session, which runs on the deployment's Eval route, when no Ticket waits on it. The turn's own end settles the
   * probe — a turn that failed holds the route again with the failure it ended on — so a probe that merely reached its
   * Session proves nothing. A GitHub token is probed by the Source's own reads instead.
   */
  private probe(key: string): void {
    const hold = this.list().find(item => item.key === key)
    if (!hold || this.disposed || this.host.closing()) return
    // A token is probed with a read of its own, which the hold does not keep back: a response that works shows its budget.
    if (hold.kind === 'github') { this.probeGithub(hold); return }
    // One spare turn at a time, since a failing route would fail concurrent probes all the same: the wait for this one's check
    // stays as it was, and the turn starts when it comes.
    if (this.probing) return
    const target = this.probeSession(hold)
    // A route with no Session to probe in, such as an Eval route the deployment no longer names, keeps until a person resumes it.
    if (!target) { this.failedProbe(hold); return }
    const { sessionId, route } = target
    this.probing = true
    this.turn = { key, sessionId, route }
    // A turn still running after the next check's time settles nothing: the check goes on without it. An error of starting
    // the probe is no result of the route either — only the turn's own end is.
    const missed = setTimeout(() => {
      if (this.turn?.key !== key) return
      this.replace()
      const current = this.list().find(item => item.key === key)
      if (current) this.failedProbe(current)
    }, Math.max(Date.parse(nextProbe(hold)) - Date.now(), PROBE_FIRST_MS))
    this.missed.add(missed)
    void this.host.probe(sessionId, route, PROBE_TEXT).catch(() => {
      if (this.turn?.key !== key) return
      this.replace()
      const current = this.list().find(item => item.key === key)
      if (current) this.failedProbe(current)
    })
  }
  /**
   * Records how the probe turn in Session `sessionId` ended: a turn that completed proves its route works and ends the hold;
   * one that failed holds the route again with its failure. A turn of another Session settles nothing, such as one of the
   * main Session that an earlier probe was still waiting in while this one runs in a spare Session.
   */
  probeEnded(sessionId: string, failure?: unknown): void {
    const turn = this.turn
    if (!turn || turn.sessionId !== sessionId) return
    this.replace()
    const current = this.list().find(item => item.key === turn.key)
    if (!current) return
    if (failure === undefined) this.clear(current)
    else this.failedProbe(current, failure)
  }
  /** Takes the running probe, if any, out of the way, with its next-check timer. */
  private replace(): void {
    this.turn = undefined
    this.probing = false
    for (const timer of this.missed) clearTimeout(timer)
    this.missed.clear()
  }
  /**
   * The Session and route to probe a held route with: a spare probe Session of the deployment's own, so that neither a
   * Ticket's worker nor a person's main Session ever sees the probe; or the main Session, when it is idle and runs on the
   * held route, which then needs no new Session.
   */
  private probeSession(hold: Hold): { sessionId: string; route: RouteIdentity } | undefined {
    const evalRoute = this.host.store.settings().eval.model
    const route = hold.model ? { provider: hold.provider, model: hold.model } : evalRoute ? { ...evalRoute } : undefined
    if (!route) return undefined
    if (evalRoute && evalRoute.provider === route.provider && evalRoute.model === route.model && !this.host.mainBusy()) {
      return { sessionId: this.host.masterId, route }
    }
    return { sessionId: probeSessionId(hold.key), route }
  }
  /**
   * Probes a held GitHub token with one read of its own: a call that works shows the token back within its budget and ends the
   * hold; a refusal counts as a failed probe and the next one waits on the backoff. The host's probe bypasses the hold, so a
   * held token can always be told when its limit lifted.
   */
  private probeGithub(hold: Hold): void {
    const key = hold.key
    void this.host.probeGithub(hold.model).then(() => {
      const current = this.list().find(item => item.key === key)
      if (current) this.clear(current)
    }, () => {
      const current = this.list().find(item => item.key === key)
      if (current) this.failedProbe(current)
    })
  }
  /** Counts a failed probe and schedules the next on the backoff, which a stated reset time only postpones past. */
  private failedProbe(hold: Hold, error?: unknown): void {
    const at = now(), reset = error === undefined ? undefined : statedReset(error, Date.parse(at))
    const next: Hold = { ...hold, probes: hold.probes + 1, probedAt: at, error: error === undefined ? hold.error : this.shown(error),
      ...reset === undefined ? {} : { resetAt: reset } }
    this.put(next)
    this.schedule(next)
  }
}
