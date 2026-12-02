/** Holds on model routes and GitHub tokens: their record, probes on backoff, a settings switch, Resume now, and the GitHub budget. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LimitHolds, budgetOf, limited, nextProbe, readPaused, statedReset } from '../src/app/limit-holds.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema } from '../src/policy.ts'
import { rateLimitHeaders } from '../src/infra/commands.ts'

let directory: string
let store: Store
let limits: LimitHolds
let health: HealthBoard
let probe: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>
let waiting: { ticketId: string; role: 'executor' | 'eval' }[]
let resumed: string[]
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'limits-'))
  store = new Store(join(directory, 'db.sqlite'))
  health = new HealthBoard()
  probe = vi.fn(async () => {})
  waiting = []
  resumed = []
  limits = new LimitHolds({ store, health: health.claim('limits'), context: { logger: { warn: () => {} } } as never,
    lifetime: new AbortController().signal, closing: () => false, probe, waiting: () => waiting, resumed: ticketId => { resumed.push(ticketId) } })
})
afterEach(() => { limits.dispose(); vi.useRealTimers(); store.close(); rmSync(directory, { recursive: true, force: true }) })
/** A numeric reset time, as the headers state it. */
const RESET = String(Math.floor(Date.now() / 1000) + 3_600)
/** A time relative to now, such as a failure's; a fake timer makes real time stand still while a probe waits. */
const before = (ms: number): string => new Date(Date.now() - ms).toISOString()
/** Lets a probe's own promise run, which a fake timer's advance leaves for the next turn. */
const settle = async (): Promise<void> => { for (let tick = 0; tick < 3; tick++) await new Promise<void>(resolve => setImmediate(resolve)) }


it('records a failed model call as a hold on its route, with the stated cooldown and one entry per route', () => {
  const error = Object.assign(new Error('model_cooldown: the Claude credential is cooling down'), { status: 429, providerRetryAfterMs: 93 * 3_600_000 })
  const at = before(5 * 60_000), reset = new Date(Date.parse(at) + 93 * 3_600_000).toISOString()
  expect(limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, error, at)).toMatchObject({ kind: 'model', provider: 'one-nexus', model: 'dsv41f',
    at, resetAt: reset, probes: 0, error: expect.stringContaining('model_cooldown') })
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, error, before(1))
  expect(limits.list()).toHaveLength(1)
  expect(limits.list()[0]).toMatchObject({ at, error: expect.stringContaining('model_cooldown') })
  expect(health.all.limits).toMatchObject({ state: 'paused', detail: expect.stringContaining('one-nexus / dsv41f') })
  expect(limits.modelHold('one-nexus', 'dsv41f')).toBeDefined()
})

it('keeps holds separate per route, so a held worker route leaves another route alone', () => {
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, Object.assign(new Error('429'), { status: 429 }), before(5 * 60_000))
  store.saveSettings(SettingsSchema.parse({ ...store.settings(),
    executor: { model: { provider: 'one-nexus', model: 'dsv41f' } }, eval: { model: { provider: 'claude', model: 'claude-opus-5-5' } } }))
  expect(limits.executorWaiting()).toBe(true)
  expect(limits.modelHold('claude', 'claude-opus-5-5')).toBeUndefined()
  // A credential that failed holds every model behind its provider.
  limits.holdModel({ provider: 'claude' }, Object.assign(new Error('auth expired'), { status: 401 }), before(5 * 60_000))
  expect(limits.modelHold('claude', 'claude-opus-5-5')).toBeDefined()
})

it('probes a held route before a stated cooldown ends, and ends the hold once the probe works', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  // A cooldown 93 hours long: the backoff probes before it, and the probe that works ends the hold well before the reset.
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, Object.assign(new Error('429'), { status: 429, providerRetryAfterMs: 93 * 3_600_000 }),
    new Date().toISOString())
  waiting = [{ ticketId: 'ticket-a', role: 'executor' }]
  let probes = 0
  probe.mockImplementation(async () => { probes++ })
  // The holds' waits run to the probe that works, and end: a probe that cleared the route leaves no wait behind.
  await vi.runAllTimersAsync()
  expect(probes).toBe(1)
  expect(probe).toHaveBeenCalledTimes(1)
  expect(limits.list()).toEqual([])
  expect(resumed).toEqual(['ticket-a'])
  // Nothing probes a route that is no longer held.
  await vi.advanceTimersByTimeAsync(60 * 60_000); await settle()
  expect(probe).toHaveBeenCalledTimes(1)
})

it('keeps probing a held route on backoff while its probe fails, ending a hold only once a probe works', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const failure = Object.assign(new Error('still cooling down'), { status: 429 })
  let probes = 0
  probe.mockImplementation(async () => { probes++; throw failure })
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, Object.assign(new Error('429'), { status: 429 }), new Date().toISOString())
  /** Lets the probe run, and sets the next wait, without the run of waits that never ends while the probe fails. */
  const turn = async (minutes: number): Promise<void> => {
    await vi.advanceTimersByTimeAsync(minutes * 60_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  await turn(2)
  // The failed probe is counted, and the same route failing again while it waits does not start its count over.
  expect(limits.list()[0]).toMatchObject({ probes: 1 })
  expect(probes).toBe(1)
  // The next probe waits twice as long, and then no longer than 15 minutes.
  await turn(4)
  expect(probes).toBe(2)
  await turn(8)
  expect(probes).toBe(3)
  await turn(15)
  expect(probes).toBe(4)
  await turn(15)
  expect(probes).toBe(5)
  expect(limits.list()[0]).toMatchObject({ probes: 5 })
  // Once a probe works, the hold ends and nothing probes again.
  probe.mockImplementation(async () => { probes++ })
  await turn(15)
  expect(probes).toBe(6)
  expect(limits.list()).toEqual([])
  await turn(60)
  expect(probes).toBe(6)
})

it('ends the holds of a provider the settings switch away from, and keeps those of the route they name now', () => {
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, Object.assign(new Error('429'), { status: 429 }), before(5 * 60_000))
  limits.holdModel({ provider: 'claude', model: 'claude-opus-5-5' }, Object.assign(new Error('430 overloaded'), { status: 430 }), before(5 * 60_000))
  const was = store.settings()
  const settings = SettingsSchema.parse({ ...was, executor: { ...was.executor, model: { provider: 'claude', model: 'claude-opus-5-5' } } })
  limits.settingsChanged(settings)
  expect(limits.list().map(hold => hold.label)).toEqual(['claude / claude-opus-5-5'])
  // A model the settings no longer name on a provider they still use does not wait for that hold either.
  expect(limits.modelHold('one-nexus', 'dsv41f')).toBeUndefined()
})

it('starts the tickets that waited once the switch leaves no route of theirs held', () => {
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, Object.assign(new Error('429'), { status: 429 }), before(5 * 60_000))
  waiting = [{ ticketId: 'ticket-a', role: 'executor' }]
  const was = store.settings()
  const settings = SettingsSchema.parse({ ...was, executor: { ...was.executor, model: { provider: 'claude', model: 'claude-opus-5-5' } } })
  limits.settingsChanged(settings)
  expect(limits.list()).toEqual([])
  expect(resumed).toEqual(['ticket-a'])
})

it('Resume now lifts every hold, and a route that still fails holds again on its next call', () => {
  const error = Object.assign(new Error('429 rate limit'), { status: 429 })
  limits.holdModel({ provider: 'one-nexus', model: 'dsv41f' }, error, before(5 * 60_000))
  limits.holdGithub('onenexus-superagent', error, before(5 * 60_000))
  waiting = [{ ticketId: 'ticket-a', role: 'executor' }]
  expect(limits.resumeAll()).toEqual({ resumed: 2, tickets: ['ticket-a'] })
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
