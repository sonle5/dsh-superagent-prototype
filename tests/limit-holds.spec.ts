/** Holds on model routes and GitHub tokens: their record, probes on backoff, a settings switch, Resume now, and the GitHub budget. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LimitHolds, budgetOf, costsCredits, hardRoute, limited, nextProbe, readPaused, statedReset, type RouteIdentity } from '../src/app/limit-holds.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema } from '../src/policy.ts'
import { rateLimitHeaders } from '../src/infra/commands.ts'

let directory: string
let store: Store
let limits: LimitHolds
let health: HealthBoard
/** The probes asked for, each a spare turn to settle: resolving it works, rejecting it fails. */
let probes: { sessionId: string; route: RouteIdentity; text: string; done: PromiseWithResolvers<void> }[]
/** Whether the main Session is busy with work of its own, so no spare turn of it probes. */
let busy: boolean
/** A held GitHub token's probe: a working read, unless a test makes it fail. */
let githubProbe: ReturnType<typeof vi.fn<() => Promise<void>>>
let resumed: string[]
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'limits-'))
  store = new Store(join(directory, 'db.sqlite'))
  health = new HealthBoard()
  probes = []
  busy = false
  githubProbe = vi.fn(async () => {})
  resumed = []
  store.saveSettings(SettingsSchema.parse({ ...store.settings(), eval: { model: { provider: 'one-nexus', model: 'dsv41f' } } }))
  limits = new LimitHolds({ store, health: health.claim('limits'), context: { logger: { warn: () => {} } } as never,
    lifetime: new AbortController().signal, closing: () => false, masterId: 'master',
    probe: (sessionId: string, route: RouteIdentity, text: string) => {
      const done = Promise.withResolvers<void>()
      probes.push({ sessionId, route, text, done })
      return done.promise
    },
    mainBusy: () => busy, waiting: () => [], probeGithub: () => githubProbe(),
    resumed: ticketId => { resumed.push(ticketId) } })
})
afterEach(() => { limits.dispose(); vi.useRealTimers(); store.close(); rmSync(directory, { recursive: true, force: true }) })
/** A numeric reset time, as the headers state it. */
const RESET = String(Math.floor(Date.now() / 1000) + 3_600)
/** A time relative to now, such as a failure's; a fake timer makes real time stand still while a probe waits. */
const before = (ms: number): string => new Date(Date.now() - ms).toISOString()
/** The software clock and its timers alone, which each probe test installs before it starts a hold. */
const hardTimers = (): void => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }) }
/**
 * Runs the holds' next timer, whatever its wait, and the probe turn it may start. A fake clock cannot see a timer a Session
 * took before it was installed, so a by-time walk skips those; the next-timer walk runs them one at a time, which is how the
 * route's waits are counted out here.
 */
const settleTurn = async (): Promise<void> => {
  await vi.advanceTimersToNextTimerAsync()
  for (let tick = 0; tick < 3; tick++) await new Promise<void>(resolve => setImmediate(resolve))
}
/** Runs `count` of the holds' waits, for a stated reset that a single next-timer walk only shortens. */
const settleTurns = async (count: number): Promise<void> => { for (let turn = 0; turn < count; turn++) await settleTurn() }
/** The route one-nexus serves, and a failure of it: a 429 with a model cooldown. */
const route = { provider: 'one-nexus', model: 'dsv41f' }
const failure = (): Error => Object.assign(new Error('429 model_cooldown'), { status: 429 })

it('records a failed model call as a hold on its route, with the stated cooldown and one entry per route', () => {
  const error = Object.assign(new Error('model_cooldown: the Claude credential is cooling down'), { status: 429, providerRetryAfterMs: 93 * 3_600_000 })
  const at = before(5 * 60_000), reset = new Date(Date.parse(at) + 93 * 3_600_000).toISOString()
  expect(limits.holdModel(route, error, at)).toMatchObject({ kind: 'model', provider: 'one-nexus', model: 'dsv41f', at, resetAt: reset, probes: 0 })
  limits.holdModel(route, error, at)
  expect(limits.list()).toHaveLength(1)
  expect(limits.list()[0]).toMatchObject({ at, error: expect.stringContaining('model_cooldown') })
  // The health entry names the route, its last error, the cooldown the provider stated and the next check.
  expect(health.all.limits).toMatchObject({ state: 'paused', detail: expect.stringContaining(`one-nexus / dsv41f is held since ${at}`) })
  expect(health.all.limits!.detail).toContain(`the provider said it may work again at ${reset}`)
  expect(health.all.limits!.detail).toContain(`the next check runs at ${nextProbe(limits.list()[0]!)}`)
})

it('keeps holds separate per route, so a held worker route leaves another route alone', () => {
  limits.holdModel(route, failure(), before(5 * 60_000))
  store.saveSettings(SettingsSchema.parse({ ...store.settings(),
    executor: { model: { provider: 'one-nexus', model: 'dsv41f' } }, eval: { model: { provider: 'claude', model: 'claude-opus-5-5' } } }))
  expect(limits.executorWaiting()).toBe(true)
  expect(limits.modelHold('claude', 'claude-opus-5-5')).toBeUndefined()
})

it('probes the held route in a spare Session of its own, never a worker\'s, and only the turn\'s end clears the hold', async () => {
  hardTimers()
  // The main Session is busy with the deployment's own work, so the probe takes a spare Session on the held route.
  busy = true
  limits.holdModel(route, failure(), new Date().toISOString())
  // The first probe goes out after two minutes, and its turn works.
  await settleTurn()
  expect(probes).toHaveLength(1)
  // The probe Session is the deployment's own, made for the probe rather than a Ticket's, and runs the held route.
  expect(probes[0]).toMatchObject({ sessionId: 'probe-model-one-nexus-dsv41f', route: { provider: 'one-nexus', model: 'dsv41f' } })
  // A probe sent, and a Session that took it, prove nothing: the hold is still there until the turn ends.
  expect(limits.list()).toHaveLength(1)
  probes[0]!.done.resolve()
  limits.probeEnded(probes[0]!.sessionId)
  await settleTurn()
  expect(limits.list()).toEqual([])
  // Nothing probes a route that is no longer held.
  await vi.runOnlyPendingTimersAsync()
  await settleTurns(3)
  expect(probes).toHaveLength(1)
})
it('keeps the turn that failed a hold, and backs off, until a later probe works', async () => {
  hardTimers()
  limits.holdModel(route, failure(), new Date().toISOString())
  // The first probe goes out on the first wait, and its turn fails: the hold keeps that failure and counts the probe.
  await settleTurn()
  expect(probes).toHaveLength(1)
  const failureOfTurn = Object.assign(new Error('still cooling down'), { status: 429 })
  probes[0]!.done.reject(failureOfTurn)
  limits.probeEnded(probes[0]!.sessionId, failureOfTurn)
  expect(limits.list()[0]).toMatchObject({ probes: 1, error: expect.stringContaining('still cooling down') })
  // The next probe waits twice as long, and its turn ends without a failure: the route works, and the hold ends.
  await settleTurn()
  expect(probes).toHaveLength(2)
  probes[1]!.done.resolve()
  limits.probeEnded(probes[1]!.sessionId)
  expect(limits.list()).toEqual([])
  // Nothing probes a route that is no longer held.
  await settleTurns(3)
  expect(probes).toHaveLength(2)
})
it('keeps the message of a probe turn that failed as DSH reports it, a plain failure rather than an Error', async () => {
  hardTimers()
  limits.holdModel(route, failure(), new Date().toISOString())
  await settleTurn()
  expect(probes).toHaveLength(1)
  // A turn's end carries its failure as facts, a message and a code, with no Error around them.
  const failureOfTurn = { message: '429 rate_limit_error: still cooling down', code: 'UNKNOWN', status: 429 }
  probes[0]!.done.reject(failureOfTurn)
  limits.probeEnded(probes[0]!.sessionId, failureOfTurn)
  expect(limits.list()[0]).toMatchObject({ probes: 1, error: '429 rate_limit_error: still cooling down' })
})

it('settles a probe only by a turn of the Session it runs in', async () => {
  hardTimers()
  busy = true
  limits.holdModel(route, failure(), new Date().toISOString())
  await settleTurn()
  expect(probes).toHaveLength(1)
  // The probe runs in its spare Session: a turn that ends in the main Session, such as one an earlier probe was still
  // waiting in, says nothing of it.
  limits.probeEnded('master')
  expect(limits.list()).toMatchObject([{ probes: 0 }])
  probes[0]!.done.resolve()
  limits.probeEnded(probes[0]!.sessionId)
  expect(limits.list()).toEqual([])
})

it('counts a probe it could not start as a failed check and checks again on the backoff, until a later probe works', async () => {
  hardTimers()
  limits.holdModel(route, failure(), new Date().toISOString())
  await settleTurn()
  expect(probes).toHaveLength(1)
  // The probe failed before its turn started: the hold keeps the route's own failure and counts the check.
  probes[0]!.done.reject(new Error('pi-ai provider "one-nexus" has no configured model "dsv41f"'))
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(limits.list()[0]).toMatchObject({ probes: 1, error: expect.stringContaining('429 model_cooldown') })
  // The next check still goes out, and a route that works again ends the hold.
  await settleTurn()
  expect(probes).toHaveLength(2)
  probes[1]!.done.resolve()
  limits.probeEnded(probes[1]!.sessionId)
  expect(limits.list()).toEqual([])
})

it('probes the Eval route from an idle main Session, and a turn DSH never ends is no result', async () => {
  hardTimers()
  // The Eval route, which the main Session runs on, failed: while that Session is idle, its own spare turn probes it.
  store.saveSettings(SettingsSchema.parse({ ...store.settings(), eval: { model: { provider: 'claude', model: 'claude-opus-5-5' } } }))
  limits.holdModel({ provider: 'claude', model: 'claude-opus-5-5' }, failure(), new Date().toISOString())
  await settleTurn()
  expect(probes[0]).toMatchObject({ sessionId: 'master', route: { provider: 'claude', model: 'claude-opus-5-5' } })
  // The turn never ends, as a hung Session's would not: once its next check time passed, the check goes on without it, and
  // its turn no longer blocks the next probe, which the hold needs: the route is still held, and its probe is counted.
  await vi.advanceTimersByTimeAsync(4 * 60_000)
  await settleTurn()
  expect(probes).toHaveLength(2)
  expect(limits.list()[0]).toMatchObject({ probes: 1 })
})

it('measures a cooldown the provider states in the failure it sends', () => {
  const cooling = Object.assign(new Error('All credentials for model claude-opus-5-5 are cooling down'), { status: 429, code: 'model_cooldown',
    cooldownUntil: new Date(Date.now() + 93 * 3_600_000).toISOString() })
  const hold = limits.holdModel({ provider: 'claude', model: 'claude-opus-5-5' }, cooling)!
  expect(hold.resetAt).toBe(cooling.cooldownUntil)
  expect(health.all.limits!.detail).toContain(`the provider said it may work again at ${cooling.cooldownUntil}`)
})

it('ends the holds of a provider the settings switch away from, and keeps those of the route they name now', () => {
  // The deployment runs its Eval on one-nexus, which is the route both holds below are measured against.
  store.saveSettings(SettingsSchema.parse({ ...store.settings(), eval: { model: null } }))
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, Object.assign(new Error('429'), { status: 429 }), before(5 * 60_000))
  limits.holdModel({ provider: 'claude', model: 'claude-opus-5-5' }, Object.assign(new Error('503 overloaded'), { status: 503 }), before(5 * 60_000))
  const was = store.settings()
  const settings = SettingsSchema.parse({ ...was, executor: { ...was.executor, model: { provider: 'claude', model: 'claude-opus-5-5' } } })
  limits.settingsChanged(settings)
  expect(limits.list().map(hold => hold.label)).toEqual(['claude / claude-opus-5-5'])
  // A model the settings no longer name on a provider they still use does not wait for that hold either.
  expect(limits.modelHold('one-nexus', 'dsv41f')).toBeUndefined()
})

it('starts the tickets that waited once the switch leaves no route of theirs held', () => {
  store.saveSettings(SettingsSchema.parse({ ...store.settings(), eval: { model: null } }))
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, Object.assign(new Error('429'), { status: 429 }), before(5 * 60_000))
  const was = store.settings()
  const settings = SettingsSchema.parse({ ...was, executor: { ...was.executor, model: { provider: 'claude', model: 'claude-opus-5-5' } } })
  limits.settingsChanged(settings)
  expect(limits.list()).toEqual([])
  // No Ticket waits in this deployment's own record, so no ticket hears of the end; the runtime test covers the tickets.
  expect(resumed).toEqual([])
})

it('Resume now lifts every hold, and a route that still fails holds again on its next call', () => {
  const error = Object.assign(new Error('429 rate limit'), { status: 429 })
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, error, before(5 * 60_000))
  limits.holdGithub('onenexus-superagent', error, before(5 * 60_000))
  // No Ticket waits in this deployment's own record, so Resume now reports the holds it lifted and start no ticket.
  expect(limits.resumeAll()).toEqual({ resumed: 2, tickets: [] })
  expect(limits.list()).toEqual([])
  expect(health.all.limits).toMatchObject({ state: 'ready' })
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, error, before(60_000))
  expect(limits.modelHold('one-nexus', 'dsv41f')).toBeDefined()
})

it('follows the GitHub token: a budget down to the reserve pauses reads, and a response with budget back ends the hold', () => {
  const at = new Date().toISOString()
  store.saveSettings(SettingsSchema.parse({ ...store.settings(), executor: { model: { provider: 'github', model: 'x' } } }))
  limits.noteBudget('onenexus-superagent', budgetOf({ 'x-ratelimit-remaining': '120', 'x-ratelimit-limit': '5000',
    'x-ratelimit-reset': String(Math.floor(Date.parse(at) / 1000) + 3600) }, at)!)
  expect(limits.githubWaiting('onenexus-superagent')).toBe(true)
  expect(limits.budget('onenexus-superagent')).toMatchObject({ remaining: 120, limit: 5000 })
  limits.noteBudget('onenexus-superagent', budgetOf({ 'x-ratelimit-remaining': '4800', 'x-ratelimit-limit': '5000' }, at)!)
  expect(limits.githubWaiting('onenexus-superagent')).toBe(false)
  // A token without headers is not paused.
  expect(limits.githubWaiting('someone-else')).toBe(false)
})

it('reads a GitHub budget and a reset only from the headers that state them', () => {
  const at = new Date().toISOString()
  expect(budgetOf({}, at)).toBeUndefined()
  expect(budgetOf({ 'x-ratelimit-remaining': '199', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': String(Math.floor(Date.parse(at) / 1000) + 3_600) }, at))
    .toEqual({ remaining: 199, limit: 5000, resetAt: new Date((Math.floor(Date.parse(at) / 1000) + 3_600) * 1000).toISOString(), at })
  expect(readPaused({ remaining: 199, limit: 5000, at }, at)).toBe(true)
  expect(readPaused({ remaining: 200, limit: 5000, at }, at)).toBe(false)
  // A stated reset that has come and gone no longer pauses reads.
  expect(readPaused({ remaining: 0, limit: 5000, resetAt: before(60 * 60_000), at }, at)).toBe(false)
})

it('tells a spent shared limit from another failure and reads its stated reset from the error or its cause', () => {
  expect(limited(Object.assign(new Error('x'), { status: 429 }))).toBe(true)
  expect(limited(Object.assign(new Error('x'), { status: 403 }))).toBe(false)
  expect(limited(Object.assign(new Error('x'), { code: 'RATE_LIMIT' }))).toBe(true)
  expect(limited({ message: 'model_cooldown until later' })).toBe(true)
  // A 401 or a credential that cannot be used does not come back by waiting: it is no hold, and the ticket fails instead.
  expect(limited(Object.assign(new Error('x'), { status: 401 }))).toBe(false)
  expect(limited(Object.assign(new Error('invalid api key'), { code: 'INVALID_CREDENTIAL' }))).toBe(false)
  // A cooldown or a rate limit refuses the request before spending it; a 5xx may have spent what it sent.
  expect(costsCredits({ status: 429 })).toBe(true)
  expect(costsCredits({ code: 'QUOTA' })).toBe(true)
  expect(costsCredits({ status: 503 })).toBe(false)
  expect(limited(new Error('context window exceeded'))).toBe(false)
  const at = Date.now()
  expect(statedReset(Object.assign(new Error('x'), { providerRetryAfterMs: 90_000 }), at)).toBe(new Date(at + 90_000).toISOString())
  expect(statedReset(Object.assign(new Error('x'), { retryAfter: '120' }), at)).toBe(new Date(at + 120_000).toISOString())
  expect(statedReset(new Error('x', { cause: { resetAt: new Date(at + 3_600_000).toISOString() } }), at)).toBe(new Date(at + 3_600_000).toISOString())
  expect(statedReset(new Error('x'), at)).toBeUndefined()
})

it('keeps the rate-limit headers an included response printed, and skips the request echo and bodies', () => {
  const printed = ['* Request at time', '> GET /repos/acme/widgets', '> x-ratelimit-remaining: 7', '', 'HTTP/2.0 200 OK', 'x-ratelimit-limit: 5000',
    'x-ratelimit-remaining: 4999', `x-ratelimit-reset: ${RESET}`, 'retry-after: 30', '', '{"ok":true}', '', 'HTTP/2.0 200 OK',
    'x-ratelimit-remaining: 4998', ''].join('\n')
  expect(rateLimitHeaders(printed)).toMatchObject({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4998', 'x-ratelimit-reset': RESET,
    'retry-after': '30' })
})

it('holds a hard route failure, which waiting cannot change, and keeps no retry for it', () => {
  const missing = Object.assign(new Error("Model 'dsv41f' not found or no router available"), { status: 404, code: 'model_not_found' })
  const workers = Object.assign(new Error('No available workers (all circuits open or unhealthy)'), { status: 503, code: 'no_available_workers' })
  expect(hardRoute(missing)).toBe(true)
  expect(hardRoute(workers)).toBe(true)
  expect(limited(missing)).toBe(true)
  expect(limited(workers)).toBe(true)
  // The same refusals without their status or code still name the route's failure in the text.
  expect(limited(new Error("404: Model 'dsv41f' not found or no router available"))).toBe(true)
  // Another 404 is no route: a path the agent may not read fails as it always did.
  expect(hardRoute(Object.assign(new Error('Not Found'), { status: 404 }))).toBe(false)
  expect(limited(Object.assign(new Error('Service Unavailable'), { status: 503 }))).toBe(false)
  // The hold covers the route's provider, and its detail keeps the provider's refusal.
  expect(limits.holdModel({ provider: 'one-nexus' }, missing)).toMatchObject({ provider: 'one-nexus', model: '',
    error: expect.stringContaining('not found or no router available') })
  expect(limits.modelHold('one-nexus', 'dsv41f')).toBeDefined()
})

it('starts no ticket while the Executor route itself is still held', () => {
  // The Executor route is held, and the GitHub token too: lifting the token's hold starts nothing.
  limits.holdModel(route, Object.assign(new Error('429 rate limit'), { status: 429 }), before(5 * 60_000))
  limits.holdGithub('onenexus-superagent', Object.assign(new Error('429 rate limit'), { status: 429 }), before(5 * 60_000))
  expect(limits.resumeAll()).toMatchObject({ resumed: 2, tickets: [] })
})

it('probes a held GitHub token on backoff, so its hold ends without a person resuming it', async () => {
  hardTimers()
  limits.holdGithub('agent-bot', Object.assign(new Error('403 secondary rate limit'), { status: 403 }), new Date().toISOString())
  expect(limits.githubWaiting('agent-bot')).toBe(true)
  githubProbe.mockRejectedValueOnce(Object.assign(new Error('still limited'), { status: 429 }))
  // The first probe is refused: the token is still held, and its probe is counted for the next one.
  await settleTurn()
  expect(githubProbe).toHaveBeenCalledTimes(1)
  expect(limits.list()[0]).toMatchObject({ kind: 'github', probes: 1 })
  expect(limits.githubWaiting('agent-bot')).toBe(true)
  // The next probe reads the token again and works: the hold ends, and reads go on without Resume now.
  await settleTurn()
  expect(githubProbe).toHaveBeenCalledTimes(2)
  expect(limits.list()).toEqual([])
  expect(limits.githubWaiting('agent-bot')).toBe(false)
})
