/** Concurrent runtime behavior across overlapping triggers, deliveries, and worker launches. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { latestAssignment, waitsForPerson, type Ticket, type Trigger } from '../src/core/index.ts'
import { guides } from '../src/app/context.ts'
import { Later } from '../src/app/effects.ts'
import { boundedResultText, briefFailure, fallbackResultText, reportRelay } from '../src/app/notices.ts'
import { WorkerSlots, coolingDown, inputMessage, mandateInstructions, ticketExecution, transient, triggerMessage } from '../src/executor/dsh.ts'
import { SettingsSchema } from '../src/policy.ts'
import { Commands } from '../src/infra/commands.ts'
import { IM_WORDS, checkedImText, wordCount } from '../src/infra/text.ts'
import { probeSessionId } from '../src/app/limit-holds.ts'
import { deferred, waitUntil } from './fixtures/async.ts'
import { CHAT, MEMBER, feishu, startRuntime, type Host } from './helpers/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
const lark = { users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false }
const linkLookedUp = (messageId: string) =>
  vi.mocked(Commands.prototype.lark).mock.calls.some(([args]) => args.includes('+messages-mget') && args.includes(messageId))
/** Hold the first resolution of a Session until `gate` resolves; `held()` says whether it began. */
function holdSession(sessionId: string, gate: Promise<void>) {
  let held = false
  h.controller.resolveAgent.mockImplementation(async (id: string) => { if (id === sessionId && !held) { held = true; await gate } return h.resolveDefault(id) })
  return () => held
}
/** The turn of a Session's agent ends, and DSH says so. */
const idle = (sessionId: string) => {
  const agent = h.agents.get(sessionId)!
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}

it('evaluates a message that arrives on a thread while an earlier candidate\'s card waits for its link, in the thread\'s next Eval', async () => {
  const gate = deferred()
  // The first candidate's source link lookup is slow; Feishu allows it up to linkTimeoutMs.
  vi.mocked(Commands.prototype.lark).mockImplementation(async args => { if (args.includes('+messages-mget') && args.includes('om_1')) await gate.promise; return lark })
  await h.runtime.settings.pause(true, 'panel')
  const a1 = feishu('1', '@bot 修 A'), b1 = feishu('2', '@bot 修 B'), b2 = feishu('3', '@bot B 还有这个', { root_id: 'om_2' })
  h.runtime.receive(a1); h.runtime.receive(b1)
  await h.runtime.settings.pause(false, 'panel')
  await waitUntil(() => linkLookedUp('om_1'))
  h.runtime.receive(b2)
  gate.resolve(); await h.runtime.idle()
  const threadB = `feishu:${CHAT}:om_2`
  expect(h.runtime.store.threads.get(threadB)).toMatchObject({ evaluating: { triggerIds: [b1.id] }, pending: [b2.id] })
  await h.route({ kind: 'ignore', trigger_id: b1.id, reason: 'duplicate' })
  await h.runtime.idle()
  expect(h.runtime.store.threads.get(threadB)).toMatchObject({ evaluating: { triggerIds: [b2.id] }, pending: [] })
  // A slow link lookup holds only its own candidate's card.
  expect(h.candidates()).toEqual([b1.id, a1.id, b2.id])
})

it('reminds the main Session once per Eval of a delivered candidate its turn left undecided, and not after a Decision', async () => {
  const a1 = feishu('1', '@bot 修 A')
  const undecided = () => h.runtime.engine.undecided().map(candidate => candidate.triggers.at(-1)!.id)
  h.runtime.receive(a1)
  await waitUntil(() => undecided().includes(a1.id))
  const nudges = () => h.relays(h.runtime.masterId).filter(item => item.kind === 'candidate_undecided')
  idle(h.runtime.masterId)
  await waitUntil(() => nudges().length === 1)
  expect(nudges()[0]).toMatchObject({ trigger_id: a1.id, next_action: expect.stringContaining('orchestrator_route') })
  idle(h.runtime.masterId)
  await h.runtime.idle()
  expect(nudges()).toHaveLength(1)
  await h.route({ kind: 'ignore', trigger_id: a1.id, reason: 'duplicate' })
  const b1 = feishu('2', '@bot 修 B')
  h.runtime.receive(b1)
  await waitUntil(() => undecided().includes(b1.id))
  idle(h.runtime.masterId)
  await waitUntil(() => nudges().length === 2)
  expect(nudges().map(item => item.trigger_id)).toEqual([a1.id, b1.id])
})

it('delivers nothing to a ticket a person stopped while an earlier ticket\'s delivery waited', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
  await h.runtime.settings.pause(true, 'panel')
  h.runtime.receive(feishu('2', '一的补充', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' }))
  h.runtime.receive(feishu('6', '二的补充', { mentions: [], root_id: 'om_5', sender_id: 'ou_guest' }))
  // Tickets are processed newest-first, so holding ticket two pauses the pass before ticket one is delivered.
  const gate = deferred()
  const held = holdSession(two.sessionId, gate.promise)
  const resumed = h.runtime.settings.pause(false, 'panel')
  await waitUntil(held)
  await h.runtime.engine.stopTicket(one.ticket.id)
  const before = h.deliveries.mock.calls.length
  gate.resolve(); await resumed; await h.runtime.idle()
  expect(h.deliveries.mock.calls.slice(before).map(([call]) => call.sessionId)).not.toContain(one.sessionId)
  expect(h.runtime.store.tickets.get(one.ticket.id)).toMatchObject({ ended: { by: 'human' }, undelivered: [] })
})

it('drops a delivery whose ticket a person stopped while it waited for the worker Session', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  await h.runtime.settings.pause(true, 'panel')
  h.runtime.receive(feishu('2', '一的补充', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' }))
  const gate = deferred()
  const held = holdSession(one.sessionId, gate.promise)
  const resumed = h.runtime.settings.pause(false, 'panel')
  await waitUntil(held)
  await h.runtime.engine.stopTicket(one.ticket.id)
  const before = h.deliveries.mock.calls.length
  gate.resolve(); await resumed; await h.runtime.idle()
  expect(h.deliveries.mock.calls.slice(before).map(([call]) => call.sessionId)).not.toContain(one.sessionId)
  expect(h.runtime.store.tickets.get(one.ticket.id)).not.toHaveProperty('delivery')
})

it('runs prepare commands in the background, side by side, while accepts, intake and passes go on', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'git -C /srv/widgets worktree add "$DSH_SUPERAGENT_DIR"' } })
  const prepare = deferred()
  h.hooks.prepare = prepare.promise
  const prepares = () => h.subprocess.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh').length
  const first = [feishu('1', '@bot 修一'), feishu('2', '@bot 修二')]
  for (const trigger of first) h.runtime.receive(trigger)
  await h.runtime.idle()
  for (const [index, trigger] of first.entries()) {
    const accepted = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: `fix-${index}`, acknowledgement: '收到。' })
    expect(accepted).toMatchObject({ decision: 'accept', ticket: { state: 'working/queued' } })
  }
  await waitUntil(() => prepares() === 2)
  // A Source loop's next message is stored at once, and a pass relays it while both prepare commands still run.
  const later = feishu('3', '@bot 修三')
  expect(h.runtime.receive(later)).toBe('stored')
  await h.runtime.pump()
  expect(h.candidates()).toEqual([...first, later].map(trigger => trigger.id))
  prepare.resolve()
  await h.runtime.idle()
  expect(h.runtime.store.tickets.list().map(ticket => ticket.assignments.at(-1)!.state)).toEqual(['running', 'running'])
})

it('keeps a launch that a pause cut short queued, and finishes it once processing resumes', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'make worktree' } })
  const prepare = deferred()
  h.hooks.prepare = prepare.promise
  const trigger = feishu('1', '@bot 修一')
  h.runtime.receive(trigger); await h.runtime.idle()
  await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: 'fix-one', acknowledgement: '收到。' })
  await waitUntil(() => h.subprocess.spawn.mock.calls.some(([spec]) => spec.argv[0] === 'sh'))
  await h.runtime.settings.pause(true, 'panel')
  prepare.resolve(); await h.runtime.idle()
  const [ticket] = h.runtime.store.tickets.list()
  expect(ticket!.assignments).toEqual([expect.objectContaining({ state: 'pending' })])
  expect(h.runtime.effects.pending('launch')).toBe(true)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6000 })
  try { await h.runtime.settings.pause(false, 'panel'); await h.runtime.idle() } finally { vi.useRealTimers() }
  expect(h.runtime.store.tickets.get(ticket!.id)!.assignments).toEqual([expect.objectContaining({ state: 'running' })])
})

const botMessage = () => feishu('2', 'CI 失败', { mentions: [], root_id: 'om_1', sender_id: 'cli_ci', sender_type: 'bot' })
it('wakes an idle worker for a bot\'s Input only when a worker slot is free, and creates a worker Session someone deleted again', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  h.agents.get(one.sessionId)!.status = 'idle'
  const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
  expect(h.agents.get(two.sessionId)!.status).toBe('running')
  h.runtime.receive(botMessage()); await h.runtime.idle()
  // Ticket two's worker takes the only slot, so ticket one's Input waits.
  expect(h.runtime.store.tickets.get(one.ticket.id)!.undelivered).toHaveLength(1)
  h.agents.get(two.sessionId)!.status = 'idle'
  h.agents.delete(one.sessionId)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6000 })
  try { await h.runtime.pump(); await h.runtime.idle() } finally { vi.useRealTimers() }
  expect(h.runtime.store.tickets.get(one.ticket.id)!.undelivered).toEqual([])
  expect(h.agents.get(one.sessionId)!.status).toBe('running')
})

it('gives a freed worker slot to a waiting wake before a queued launch', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  h.agents.get(one.sessionId)!.status = 'idle'
  const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
  h.runtime.receive(botMessage()); await h.runtime.idle()
  const three = await h.acceptedTicket(feishu('6', '@bot 修三'))
  await h.runtime.idle()
  expect(latestAssignment(h.runtime.store.tickets.get(three.ticket.id)!)).toMatchObject({ state: 'pending' })
  // Ticket two's worker frees the only slot once both retries are due: ticket one's Input takes it, and ticket three still waits.
  h.agents.get(two.sessionId)!.status = 'idle'
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6000 })
  try { await h.runtime.pump(); await h.runtime.idle() } finally { vi.useRealTimers() }
  expect(h.runtime.store.tickets.get(one.ticket.id)!.undelivered).toEqual([])
  expect(h.agents.get(one.sessionId)!.status).toBe('running')
  expect(latestAssignment(h.runtime.store.tickets.get(three.ticket.id)!)).toMatchObject({ state: 'pending' })
})

it('wakes an idle worker for a person\'s message at once, in the slot kept beyond the limit', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  h.agents.get(one.sessionId)!.status = 'idle'
  const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
  expect(h.agents.get(two.sessionId)!.status).toBe('running')
  h.runtime.receive(feishu('2', '一的补充', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' })); await h.runtime.idle()
  expect(h.runtime.store.tickets.get(one.ticket.id)!.undelivered).toEqual([])
  expect(h.agents.get(one.sessionId)!.status).toBe('running')
})

it('counts a launch under way against maxWorkers, so a bot\'s Input for an idle worker waits for the slot', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1, prepare: 'make worktree' } })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  h.agents.get(one.sessionId)!.status = 'idle'
  // Ticket two's launch holds the only slot while its prepare command runs, before its worker's Session does.
  const prepare = deferred()
  h.hooks.prepare = prepare.promise
  h.runtime.receive(feishu('5', '@bot 修二')); await h.runtime.idle()
  await h.route({ kind: 'accept', trigger_id: feishu('5', '').id, title: 'two', worktree_name: 'fix-two', acknowledgement: '收到。' })
  await waitUntil(() => h.subprocess.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh').length === 2)
  h.runtime.receive(botMessage()); await h.runtime.pump()
  expect(h.runtime.store.tickets.get(one.ticket.id)!.undelivered).toHaveLength(1)
  expect(h.agents.get(one.sessionId)!.status).toBe('idle')
  prepare.resolve(); await h.runtime.idle()
  const two = h.runtime.store.tickets.list().find(ticket => ticket.id !== one.ticket.id)!
  expect(h.agents.get(`worker-${two.id}`)!.status).toBe('running')
  // The slot is ticket two's now, so ticket one's Input still waits.
  expect(h.runtime.store.tickets.get(one.ticket.id)!.undelivered).toHaveLength(1)
})

it('records on the ticket that its worker Session could not be created again', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  h.agents.get(one.sessionId)!.status = 'idle'
  h.agents.delete(one.sessionId)
  h.controller.resolveAgent.mockImplementation(async (id: string) => {
    if (id === one.sessionId) throw new Error('The Session store is offline')
    return h.resolveDefault(id)
  })
  h.runtime.receive(feishu('2', '一的补充', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' })); await h.runtime.idle()
  expect(h.runtime.store.tickets.get(one.ticket.id)).toMatchObject({ delivery: { error: expect.stringContaining('The Session store is offline') } })
})

it('lets a worker go on after a passing provider failure, three times, before its ticket fails', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  const fail = (error: unknown) => { h.ctx.emit('agent/error', { agent: h.agents.get(one.sessionId), turn: 1, step: 1, error } as never) }
  const busy = Object.assign(new Error('Service Unavailable'), { status: 503 })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    fail(busy)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === one.sessionId).at(-1)!.text)
      .toContain('Your last turn failed for a passing reason')
    expect(latestAssignment(ticket())?.report).toBeUndefined()
  } finally { vi.useRealTimers() }
  fail(busy); fail(busy)
  expect(latestAssignment(ticket())?.report).toBeUndefined()
  // The fourth passing failure fails the ticket, as any other failure does at once.
  fail(busy)
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report).toMatchObject({ state: 'failed', summary: expect.stringContaining('Service Unavailable') }))
})
it('continues after normalized provider retries exhaust following a completed tool step', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const agent = h.agents.get(one.sessionId)!
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  const session = (agent as unknown as { session: { requestHeader: () => unknown; snapshotEvents: () => unknown[] } }).session
  Object.assign(session, {
    requestHeader: () => ({ config: { provider: 'one-nexus', model: 'glm-5.3' } }),
    snapshotEvents: () => [
      { type: 'tool/result', data: { turn: 2, step: 1 } },
      { type: 'llm/retry', data: { turn: 2, step: 2, retry: 5, maxRetries: 5 } },
    ],
  })
  const timeout = Object.assign(new Error('Request timed out.'), { name: 'LlmError', code: 'TIMEOUT' })
  const fail = () => {
    h.ctx.emit('agent/error', { agent, turn: 2, step: 2, error: timeout } as never)
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    fail()
    await vi.advanceTimersByTimeAsync(15_000)
    fail()
    await vi.advanceTimersByTimeAsync(30_000)
    fail()
    await vi.advanceTimersByTimeAsync(60_000)
  } finally {
    vi.useRealTimers()
  }
  expect(h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === one.sessionId && call.text.includes('Your last turn failed for a passing reason'))).toHaveLength(3)
  expect(latestAssignment(ticket())?.report).toBeUndefined()
  fail()
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report).toMatchObject({
    state: 'failed',
    summary: 'LlmError: Request timed out.',
    failure: {
      stage: 'timeout',
      provider: 'one-nexus',
      model: 'glm-5.3',
      attempt: 4,
      maxAttempts: 4,
      providerRetries: 5,
      providerRetryLimit: 5,
    },
  }))
})
it('continues an output-token exhaustion under the same bounded recovery policy, then fails with diagnostics', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const agent = h.agents.get(one.sessionId)!
  const session = (agent as unknown as { session: { requestHeader: () => unknown } }).session
  Object.assign(session, {
    requestHeader: () => ({ config: { provider: 'claude', model: 'claude-opus-5-5' } }),
  })
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  let turn = 1
  const exhausted = () => {
    h.ctx.emit('session/event', session as never,
      { type: 'turn/end', data: { turn: turn++, reason: { kind: 'max-tokens' } } } as never)
    agent.status = 'idle'
    h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    exhausted()
    await vi.advanceTimersByTimeAsync(15_000)
    exhausted()
    await vi.advanceTimersByTimeAsync(30_000)
    exhausted()
    await vi.advanceTimersByTimeAsync(60_000)
  } finally {
    vi.useRealTimers()
  }
  expect(h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === one.sessionId && call.text.includes('Your last turn failed for a passing reason'))).toHaveLength(3)
  expect(latestAssignment(ticket())?.report).toBeUndefined()
  exhausted()
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report).toMatchObject({
    state: 'failed',
    summary: expect.stringContaining('Model output token limit reached'),
    failure: { stage: 'max-tokens', provider: 'claude', model: 'claude-opus-5-5', attempt: 4, maxAttempts: 4 },
  }))
})
describe('a worker that goes on after a passing failure', () => {
  const busy = () => Object.assign(new Error('Service Unavailable'), { status: 503 })
  const told = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === sessionId && call.text.includes('Your last turn failed for a passing reason'))
  it('starts the count of passing failures again once its turn ends as turns do', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const agent = h.agents.get(one.sessionId)!
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const fail = () => { h.ctx.emit('agent/error', { agent, turn: 1, step: 1, error: busy() } as never) }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try { fail(); fail(); fail(); await vi.advanceTimersByTimeAsync(60_000) } finally { vi.useRealTimers() }
    expect(told(one.sessionId)).toHaveLength(3)
    // Once the resumed turn ends normally, a later passing failure starts a new retry count rather than counting as the fourth in a row.
    agent.status = 'idle'
    h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
    fail()
    await h.runtime.idle()
    expect(latestAssignment(ticket())?.report?.state).toBe('waiting')
  })
  it('waits while processing is paused, and goes on once it resumes', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const agent = h.agents.get(one.sessionId)!
    agent.status = 'idle'
    await h.runtime.settings.pause(true, 'panel')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      h.ctx.emit('agent/error', { agent, turn: 1, step: 1, error: busy() } as never)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(told(one.sessionId)).toEqual([])
      await h.runtime.settings.pause(false, 'panel')
      await vi.advanceTimersByTimeAsync(5000)
    } finally { vi.useRealTimers() }
    expect(told(one.sessionId)).toHaveLength(1)
  })
  it('drops its timer when the host stops within the backoff', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      h.ctx.emit('agent/error', { agent: h.agents.get(one.sessionId), turn: 1, step: 1, error: busy() } as never)
      await h.runtime.stop()
      // Its timer is cleared with the Executor, so nothing reads the closed database.
      await vi.advanceTimersByTimeAsync(60_000)
    } finally { vi.useRealTimers() }
    expect(told(one.sessionId)).toEqual([])
  })
})
describe('a worker whose work runs in the background', () => {
  /** The worker's last words, as its Session holds them. */
  const said = (sessionId: string, text: string) => {
    (h.agents.get(sessionId) as unknown as { session: { snapshotEvents: () => unknown[] } }).session.snapshotEvents =
      () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }]
  }
  const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000)
  it('stays busy while its shell job runs, holding its slot, and reports waiting once the job ended and its turn ends', async () => {
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const job = h.jobs.run(one.sessionId)
    idle(one.sessionId); await h.runtime.idle()
    // No waiting report and nothing relayed while the job runs; the next ticket waits for the slot the job holds.
    expect(latestAssignment(ticket())?.report).toBeUndefined()
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    expect(latestAssignment(h.runtime.store.tickets.get(two.ticket.id)!)).toMatchObject({ state: 'pending' })
    // The job ends, which wakes the worker with its result; its turn ends, and it reports waiting.
    h.jobs.end(job)
    expect(h.agents.get(one.sessionId)!.status).toBe('running')
    idle(one.sessionId)
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
  })
  it('stays busy while a subagent of it works, and reports waiting once the turn its end woke it for ends', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const child = h.subagents.spawn(one.sessionId)
    idle(one.sessionId); await h.runtime.idle()
    expect(latestAssignment(ticket())?.report).toBeUndefined()
    h.subagents.settle(child)
    expect(h.agents.get(one.sessionId)!.status).toBe('running')
    idle(one.sessionId)
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
  })
  it('kills its shell jobs and interrupts its subagents when its ticket stops, whose ends wake no one, and lets it start new ones', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const agent = h.agents.get(one.sessionId)!
    const job = h.jobs.run(one.sessionId), child = h.subagents.spawn(one.sessionId)
    h.runtime.engine.stopTicket(one.ticket.id)
    await vi.waitFor(() => expect(h.jobs.service.kill).toHaveBeenCalledWith(job, one.sessionId, expect.any(String)))
    await vi.waitFor(() => expect(h.subagents.service.interrupt).toHaveBeenCalledWith(child, { kind: 'ancestor', agent }))
    // The kill's end released the stop's own wait, which is how DSH tells the worker's job tools it was collected; the
    // interrupted subagent's end, which DSH delivers before the tree's work ends, is dropped with the turn it woke.
    expect(h.jobs.released).toBe(1)
    await vi.waitFor(() => expect(agent.cancel.mock.invocationCallOrder.at(-1)).toBeGreaterThan(h.subagents.service.interrupt.mock.invocationCallOrder[0]!))
    expect(agent.cancel).toHaveBeenLastCalledWith({ kind: 'user' }, { keepInbox: false })
    // Its Session still admits subagents, as when the ticket resumes.
    expect(() => h.subagents.spawn(one.sessionId)).not.toThrow()
  })
  it('reports waiting for the Assignment that replaced one whose idle still waited for its subagents', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    // The first Assignment's turn ends while a subagent of it works.
    const child = h.subagents.spawn(one.sessionId)
    idle(one.sessionId); await h.runtime.idle()
    // Delivering a person's message fails, and a person retries: the subagent is released, and a second Assignment starts.
    h.runtime.engine.deliveryFailed(one.ticket.id, latestAssignment(ticket())!.id, 'Session busy')
    h.runtime.engine.retryTicket(one.ticket.id); await h.runtime.idle()
    await vi.waitFor(() => expect(latestAssignment(ticket())).toMatchObject({ state: 'running' }))
    expect(h.subagents.live(child)).toBe(false)
    // The second Assignment's turn ends: it is reported waiting.
    idle(one.sessionId)
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
    expect(ticket().assignments).toHaveLength(2)
  })
  /**
   * A worker that hands off to a person, with `report`, frees its slot and stops its subagents; its job, a server for the
   * person, runs on, and its end wakes no one.
   */
  async function handsOff(report: Record<string, unknown>, before?: (ticketId: string) => void) {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    before?.(one.ticket.id)
    const job = h.jobs.run(one.sessionId, 'pnpm dev'), child = h.subagents.spawn(one.sessionId)
    await h.runTool(one.sessionId, 'orchestrator_report', report); await h.runtime.idle()
    const relayed = h.relays(h.runtime.masterId).length
    idle(one.sessionId); await h.runtime.idle()
    // The subagent stops, and the turn its end woke is cancelled; the job's end is collected.
    await vi.waitFor(() => expect(h.subagents.live(child)).toBe(false))
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.status).toBe('idle'))
    expect(h.jobs.service.wait).toHaveBeenCalledWith(job, expect.any(Number), one.sessionId, expect.anything())
    expect(h.runtime.executor.activeCount()).toBe(0)
    expect(h.jobs.service.kill).not.toHaveBeenCalled()
    h.jobs.end(job)
    expect(h.agents.get(one.sessionId)!.status).toBe('idle')
    expect(h.jobs.released).toBe(1)
    // The worker reads of the end at its next turn.
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.inject).toHaveBeenCalledWith(expect.objectContaining({
      content: [expect.objectContaining({ text: `Your background job ${job} (pnpm dev) ended: completed.` })] })))
    await h.runtime.idle()
    expect(h.runtime.executor.activeCount()).toBe(0)
    expect(h.relays(h.runtime.masterId)).toHaveLength(relayed)
    expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report).toMatchObject({ state: report.state })
    return one
  }
  it('frees the slot of a worker that reports blocked, stopping its subagents and leaving its jobs, whose end wakes no one', async () => {
    await handsOff({ state: 'blocked', summary: 'Which color?' })
  })
  it('keeps a failed worker from being woken by a job it left, and from failing again', async () => {
    await handsOff({ state: 'failed', summary: 'The build broke.' })
  })
  it('frees the slot of a worker that reports ready on a ticket that follows its pull request', async () => {
    await handsOff({ state: 'ready', summary: 'PR ready' }, ticketId => { h.runtime.engine.bindThread(ticketId, { source: 'github', id: '7' }, true) })
  })
  it('frees the slot of a worker that asks a person a question with a progress report', async () => {
    await handsOff({ state: 'progress', summary: 'The server runs.', human_action: 'Does the button look right?' })
  })
  it('wakes a restarted worker, whose ticket keeps an earlier question, when its background job ends before it reports', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'progress', summary: 'Waiting.', human_action: 'Which color?' })
    await h.runtime.idle()
    // The host restarts: a new Assignment gets the recovery note and has not reported, while the question stays open.
    await new Promise(resolve => setTimeout(resolve, 5))
    h.runtime.engine.assignmentInterrupted(one.ticket.id, latestAssignment(ticket())!.id); await h.runtime.idle()
    await vi.waitFor(() => expect(latestAssignment(ticket())?.deliveredAt).toBeDefined())
    expect(ticket().attention).toBeDefined()
    const job = h.jobs.run(one.sessionId)
    idle(one.sessionId); await h.runtime.idle()
    // The worker's turn waits for its job, whose end wakes it.
    expect(h.runtime.executor.activeCount()).toBe(1)
    h.jobs.end(job)
    expect(h.agents.get(one.sessionId)!.status).toBe('running')
  })
  it('marks the ticket steered by a person\'s message typed into its worker\'s Session, and not by its own messages', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const agent = h.agents.get(one.sessionId)!
    h.ctx.emit('agent/inbox/claimed', { agent, message: { id: 'own', role: 'user', content: [], source: { kind: 'dsh-superagent' } }, turn: 2 } as never)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(one.ticket.id)!.steered).toBeUndefined()
    h.ctx.emit('agent/inbox/claimed', { agent, message: { id: 'typed', role: 'user', content: [], source: { kind: 'user' } }, turn: 3 } as never)
    await vi.waitFor(() => expect(h.runtime.store.tickets.get(one.ticket.id)!.steered).toMatchObject({ session: true }))
    expect(h.runtime.store.tickets.get(one.ticket.id)!.steered!.thread).toBeUndefined()
  })
  it('leaves the background work of a turn a person started in the worker\'s Session after a hand-off to that turn', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const agent = h.agents.get(one.sessionId)!
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Which color?' }); await h.runtime.idle()
    // A person answers in the worker's Session, which the ticket does not record; the turn starts a subagent and a job.
    await new Promise(resolve => setTimeout(resolve, 5))
    h.ctx.emit('agent/inbox/claimed', { agent, message: { id: 'typed', role: 'user', content: [], source: { kind: 'user' } }, turn: 2 } as never)
    const child = h.subagents.spawn(one.sessionId), job = h.jobs.run(one.sessionId)
    idle(one.sessionId); await h.runtime.idle()
    await new Promise(resolve => setTimeout(resolve, 10))
    // They keep the worker busy, as any turn's background work does.
    expect(h.subagents.live(child)).toBe(true)
    expect(h.jobs.service.wait).not.toHaveBeenCalled()
    expect(h.runtime.executor.activeCount()).toBe(1)
    h.subagents.settle(child); h.jobs.end(job)
    expect(agent.status).toBe('running')
  })
  it('leaves the jobs a worker left to a person out of a later turn\'s background work, and does not kill them at the limit', async () => {
    const one = await handsOff({ state: 'ready', summary: 'PR ready' }, ticketId => { h.runtime.engine.bindThread(ticketId, { source: 'github', id: '7' }, true) })
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    // A second server, left too; then a note from the orchestrator wakes the worker, whose turn ends without a report.
    const server = h.jobs.run(one.sessionId, 'pnpm preview')
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Preview up' }); await h.runtime.idle()
    idle(one.sessionId); await h.runtime.idle()
    await vi.waitFor(() => expect(h.jobs.service.wait).toHaveBeenCalledWith(server, expect.any(Number), one.sessionId, expect.anything()))
    await new Promise(resolve => setTimeout(resolve, 5))
    h.runtime.engine.note(one.ticket.id, 'CI passed on the pull request.'); await h.runtime.idle()
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.status).toBe('running'))
    idle(one.sessionId)
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
    expect(h.jobs.service.kill).not.toHaveBeenCalled()
    expect(h.runtime.executor.activeCount()).toBe(0)
  })
  it('records each end of a worker\'s turn on its Assignment, also after its ready report', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'PR ready' }); await h.runtime.idle()
    const report = latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)!.report!
    await new Promise(resolve => setTimeout(resolve, 5))
    idle(one.sessionId); await h.runtime.idle()
    await vi.waitFor(() => expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)!.idleAt! > report.at).toBe(true))
  })
  it('shows no turn end on a running Assignment whose worker works again, whatever turn ends were recorded', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    idle(one.sessionId)
    await vi.waitFor(() => expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report?.state).toBe('waiting'))
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'progress', summary: 'On it again' })
    const page = await h.api('GET', `tickets/${one.ticket.id}`)
    expect((page.body as { assignments: Record<string, unknown>[] }).assignments[0]).not.toHaveProperty('turnEndedAt')
  })
  it('keeps a ticket open at a merge while its worker does in the background a message it acknowledged', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'PR ready' }); await h.runtime.idle()
    idle(one.sessionId); await h.runtime.idle()
    // A person asks for more; the worker acknowledges it, starts the work in the background and its turn ends.
    await new Promise(resolve => setTimeout(resolve, 5))
    const more = feishu('2', '再加个测试', { mentions: [], root_id: 'om_1' })
    h.runtime.receive(more); await h.runtime.idle()
    await vi.waitFor(() => expect(ticket().undelivered).toEqual([]))
    await h.runTool(one.sessionId, 'orchestrator_ack', { trigger_id: more.id, text: '收到' })
    h.jobs.run(one.sessionId)
    idle(one.sessionId); await h.runtime.idle()
    h.runtime.engine.threadClosed({ source: 'github', id: '7' }, 'merged', new Date().toISOString())
    expect(ticket().ended).toBeUndefined()
    expect(h.jobs.service.kill).not.toHaveBeenCalled()
  })
  it('keeps a worker busy with what it started after a message reached its ready ticket', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    // The ticket follows its pull request, so a ready report leaves it open.
    h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'PR ready' })
    idle(one.sessionId); await h.runtime.idle()
    expect(h.runtime.executor.activeCount()).toBe(0)
    // A person asks for more; the worker starts the tests in the background and ends its turn.
    await new Promise(resolve => setTimeout(resolve, 5))
    h.runtime.receive(feishu('2', '再加个测试', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
    await vi.waitFor(() => expect(latestAssignment(ticket())?.deliveredAt! >= latestAssignment(ticket())!.report!.at).toBe(true))
    const job = h.jobs.run(one.sessionId)
    idle(one.sessionId); await h.runtime.idle()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(h.jobs.service.kill).not.toHaveBeenCalled()
    expect(h.runtime.executor.activeCount()).toBe(1)
    h.jobs.end(job); idle(one.sessionId)
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
  })
  it('gives each idle of a worker its own 60 minutes, not counting the turns that ends of its background work wake it for', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const first = h.jobs.run(one.sessionId)
    let second = ''
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      idle(one.sessionId)
      await minutes(20)
      // The job ends and wakes the worker, which starts another and ends its turn 5 minutes later.
      h.jobs.end(first)
      second = h.jobs.run(one.sessionId)
      await minutes(5)
      idle(one.sessionId)
      // 65 minutes after the first idle, 40 after the second.
      await minutes(40)
      expect(h.jobs.service.kill).not.toHaveBeenCalled()
      expect(latestAssignment(ticket())?.report).toBeUndefined()
      await minutes(20)
    } finally { vi.useRealTimers() }
    await vi.waitFor(() => expect(h.jobs.service.kill).toHaveBeenCalledWith(second, one.sessionId, expect.any(String)))
    await vi.waitFor(() => expect(h.deliveries).toHaveBeenCalledWith(expect.objectContaining({ sessionId: one.sessionId, mode: 'queue',
      text: expect.stringContaining(`were killed: ${second}`) })))
  })
  it('kills the jobs that run 60 minutes after the turn ended, leaving its subagents, and wakes the worker once with the killed jobs', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    said(one.sessionId, 'The tests run in the background.')
    const job = h.jobs.run(one.sessionId, 'pnpm test\n  --watch=false'), child = h.subagents.spawn(one.sessionId)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      idle(one.sessionId)
      await minutes(59)
      expect(latestAssignment(ticket())?.report).toBeUndefined()
      await minutes(1)
    } finally { vi.useRealTimers() }
    const wake = expect.objectContaining({ sessionId: one.sessionId, mode: 'queue', text: `Your background jobs ran 60 minutes after your turn `
      + `ended and were killed: ${job} (pnpm test). Check what they were doing and continue the assignment.` })
    await vi.waitFor(() => expect(h.deliveries).toHaveBeenCalledWith(wake))
    expect(h.jobs.service.kill).toHaveBeenCalledWith(job, one.sessionId, expect.any(String))
    // Its prompt says so before it leaves a job running.
    expect(guides.work).toContain('60 minutes after the turn it is killed')
    // The woken turn reports; the ticket is not reported waiting meanwhile.
    expect(latestAssignment(ticket())?.report).toBeUndefined()
    expect(h.relays(h.runtime.masterId).some(relay => relay.kind === 'worker_report')).toBe(false)
    expect(h.subagents.live(child)).toBe(true)
    // Once the woken turn ends with nothing in the background, the ticket is reported waiting after the worker's words.
    said(one.sessionId, 'CI passed; the PR is up to date.')
    h.subagents.settle(child)
    idle(one.sessionId)
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report).toMatchObject({ state: 'waiting', summary: 'CI passed; the PR is up to date.' }))
    expect(h.deliveries.mock.calls.filter(([call]) => call.text.includes('were killed'))).toHaveLength(1)
  })
  it('reports waiting instead of waking the worker again when the jobs of the turn a kill woke run past the limit too', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    said(one.sessionId, 'Watching CI.')
    const first = h.jobs.run(one.sessionId, 'gh run watch 1')
    let second = ''
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      idle(one.sessionId)
      await minutes(60)
      await vi.waitFor(() => expect(h.deliveries).toHaveBeenCalledWith(expect.objectContaining({ mode: 'queue',
        text: expect.stringContaining(`were killed: ${first}`) })))
      // The woken worker starts another watcher and ends its turn; that watcher also runs past the limit.
      second = h.jobs.run(one.sessionId, 'gh run watch 2')
      idle(one.sessionId)
      await minutes(60)
    } finally { vi.useRealTimers() }
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report).toMatchObject({ state: 'waiting', summary: 'Watching CI.\n\n'
      + `Background jobs ran 60 minutes after the worker's turn ended and were killed: ${second} (gh run watch 2).` }))
    expect(h.jobs.service.kill).toHaveBeenCalledWith(second, one.sessionId, expect.any(String))
    // The second kill is told at the worker's next turn, without waking it.
    expect(h.deliveries.mock.calls.filter(([call]) => call.mode === 'queue' && call.text.includes('were killed'))).toHaveLength(1)
    expect(h.agents.get(one.sessionId)!.inject).toHaveBeenCalledWith(expect.objectContaining({ content: [expect.objectContaining({
      text: `Your background jobs ran 60 minutes after your turn ended and were killed: ${second} (gh run watch 2).` })] }))
    expect(h.relays(h.runtime.masterId).at(-1)).toMatchObject({ kind: 'worker_report', state: 'waiting' })
  })
  it('says a worker\'s subagents still run when only they ran 60 minutes after the turn ended', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.subagents.spawn(one.sessionId)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try { idle(one.sessionId); await minutes(60) } finally { vi.useRealTimers() }
    await vi.waitFor(() => expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report).toMatchObject({ state: 'waiting',
      summary: 'Subagents still ran 60 minutes after the worker\'s turn ended.' }))
  })
  it('holds a delivery that reached a worker while a hand-off stopped its subagents until the stop ended', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const agent = h.agents.get(one.sessionId)!
    h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
    h.subagents.spawn(one.sessionId)
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'PR ready' }); await h.runtime.idle()
    // A person's message is on its way into the worker's Session, held there, as the worker hands off; the stop is slow.
    const session = deferred(), drain = deferred()
    h.subagents.service.interrupt.mockImplementationOnce((id: string) => { void drain.promise.then(() => { h.subagents.settle(id) }) })
    await new Promise(resolve => setTimeout(resolve, 5))
    const held = holdSession(one.sessionId, session.promise)
    h.runtime.receive(feishu('2', '按钮再大一点', { mentions: [], root_id: 'om_1' }))
    await vi.waitFor(() => expect(held()).toBe(true))
    idle(one.sessionId)
    await vi.waitFor(() => expect(h.subagents.service.interrupt).toHaveBeenCalled())
    session.resolve()
    await new Promise(resolve => setTimeout(resolve, 20))
    drain.resolve()
    // The message reaches the worker after the stop's cancel, which would have dropped it.
    const message = expect.objectContaining({ sessionId: one.sessionId, text: expect.stringContaining('按钮再大一点') })
    await vi.waitFor(() => expect(h.deliveries).toHaveBeenCalledWith(message), { timeout: 5000 })
    const delivered = h.deliveries.mock.calls.findIndex(([call]) => call.sessionId === one.sessionId && call.text.includes('按钮再大一点'))
    expect(h.deliveries.mock.invocationCallOrder[delivered]).toBeGreaterThan(agent.cancel.mock.invocationCallOrder.at(-1)!)
  })
  it('keeps an Input a restart found handed over to a settled worker, and delivers a waiting one once its subagents stopped', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const agent = h.agents.get(one.sessionId)!, ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    idle(one.sessionId)
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
    // A subagent still runs, whose stop is slow; one Input waits in the Session's inbox, another in the ticket.
    h.subagents.spawn(one.sessionId)
    const gate = deferred()
    h.subagents.service.interrupt.mockImplementationOnce((id: string) => { void gate.promise.then(() => { h.subagents.settle(id) }) })
    agent.inbox.nextStep.push({ id: 'taken-later', role: 'user', content: [{ type: 'text', text: 'Handed over' }], source: { kind: 'user' } } as never)
    const stored = ticket()
    stored.inputs.push({ id: 'input-late', kind: 'text', text: 'One more thing', at: new Date().toISOString() })
    stored.undelivered.push('input-late')
    h.runtime.store.tickets.save(stored)
    // The delivery waits for the stop, so the effects are not idle until it ends.
    h.runtime.executor.resume()
    await new Promise(resolve => setTimeout(resolve, 20))
    const late = expect.objectContaining({ sessionId: one.sessionId, text: expect.stringContaining('One more thing') })
    expect(h.deliveries).not.toHaveBeenCalledWith(late)
    const reports = () => h.relays(h.runtime.masterId).filter(item => item.kind === 'worker_report').length
    const reported = reports()
    gate.resolve()
    await vi.waitFor(() => expect(h.deliveries).toHaveBeenCalledWith(late))
    expect(agent.cancel).not.toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
    expect(agent.inbox.nextStep.map(message => message.id)).toContain('taken-later')
    // The turn the subagent's end woke and the stop cancelled reports nothing.
    await h.runtime.idle()
    expect(reports()).toBe(reported)
  })
  it('collects the end of a job left to a person until dsh-superagent stopped its workers', async () => {
    const one = await handsOff({ state: 'blocked', summary: 'Which color?' })
    const agent = h.agents.get(one.sessionId)!
    const server = h.jobs.run(one.sessionId, 'pnpm dev')
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Which size?' }); await h.runtime.idle()
    idle(one.sessionId)
    await vi.waitFor(() => expect(h.jobs.service.wait).toHaveBeenCalledWith(server, expect.any(Number), one.sessionId, expect.anything()))
    // The server ends while the host stops, after it cancelled the workers.
    const cancel = agent.cancel.getMockImplementation()!
    agent.cancel.mockImplementationOnce((...args: unknown[]) => { h.jobs.end(server); return cancel(...args as [unknown, { keepInbox?: boolean }]) })
    const woken = agent.followup.mock.calls.length
    await h.stop()
    expect(agent.followup.mock.calls.length).toBe(woken)
    expect(agent.status).toBe('idle')
  })
  it('stops every worker\'s jobs and subagents when dsh-superagent stops, before it releases their tool limits', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const job = h.jobs.run(one.sessionId), child = h.subagents.spawn(one.sessionId)
    await h.stop()
    expect(h.jobs.service.kill).toHaveBeenCalledWith(job, one.sessionId, expect.any(String))
    expect(h.subagents.live(child)).toBe(false)
  })
  it('cancels no worker for a subagent that ended before, and cancels the turn a stop woke also when the interrupt fails', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const agent = h.agents.get(one.sessionId)!
    h.subagents.settle(h.subagents.spawn(one.sessionId))
    // Its ready report ends the ticket, and it ends its own turn.
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
    await h.runtime.idle(); await new Promise(resolve => setTimeout(resolve, 10))
    expect(agent.cancel).not.toHaveBeenCalled()
    // An interrupt that fails after the end woke the worker still cancels that turn.
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    const other = h.agents.get(two.sessionId)!
    const child = h.subagents.spawn(two.sessionId)
    h.subagents.service.interrupt.mockImplementationOnce((id: string) => { h.subagents.settle(id); throw new Error('UNAUTHORIZED') })
    h.runtime.engine.stopTicket(two.ticket.id)
    await vi.waitFor(() => expect(h.subagents.service.interrupt).toHaveBeenCalledWith(child, expect.anything()))
    await vi.waitFor(() => expect(other.cancel.mock.invocationCallOrder.at(-1)).toBeGreaterThan(h.subagents.service.interrupt.mock.invocationCallOrder.at(-1)!))
  })
  it('stops the jobs and the turn of a worker a restart in this process left running, before its Assignment starts again', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const job = h.jobs.run(one.sessionId)
    h.runtime.executor.resume()
    expect(h.agents.get(one.sessionId)!.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
    await vi.waitFor(() => expect(h.jobs.service.kill).toHaveBeenCalledWith(job, one.sessionId, expect.any(String)))
    expect(h.runtime.store.tickets.get(one.ticket.id)!.inputs).toEqual([expect.objectContaining({ kind: 'text', text: expect.stringContaining('host restarted') })])
  })
  it('stops a ticket whose worker Session was never created without a health error, and goes on past a failing kill', async () => {
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
    await h.acceptedTicket(feishu('1', '@bot 修一'))
    const queued = await h.acceptedTicket(feishu('5', '@bot 修二'))
    expect(h.agents.has(queued.sessionId)).toBe(false)
    // DSH cannot list the children of a Session that does not exist.
    const list = h.subagents.service.listDescendants.getMockImplementation()!
    h.subagents.service.listDescendants.mockImplementation(async (id: string) => {
      if (id === queued.sessionId) throw new Error('SESSION_QUERY_SESSION_NOT_FOUND')
      return list(id)
    })
    h.runtime.engine.stopTicket(queued.ticket.id); await h.runtime.idle()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(h.runtime.health.worker?.state).not.toBe('error')
    // A kill that throws leaves the other jobs to be killed.
    const one = h.runtime.store.tickets.list().find(ticket => ticket.id !== queued.ticket.id)!
    const sessionId = `worker-${one.id}`
    const [first, second] = [h.jobs.run(sessionId), h.jobs.run(sessionId)]
    h.jobs.service.kill.mockImplementationOnce(() => { throw new Error('No such process') })
    h.runtime.engine.stopTicket(one.id)
    await vi.waitFor(() => expect(h.jobs.service.kill).toHaveBeenCalledWith(second, sessionId, expect.any(String)))
    expect(h.jobs.service.kill).toHaveBeenCalledWith(first, sessionId, expect.any(String))
  })
})
describe('the wake of an open ticket (#224, sonle5/nexus-compiler#869)', () => {
  const WAKE = 'sh wake.sh'
  /**
   * What the wake command the settings name reads: a log of changes, up to which its cursor counts. A run prints the lines after
   * the cursor it was given, or none at the first, once `gate` resolves; it fails while `error` is set. `since` keeps the cursor
   * each run was given.
   */
  const check = { log: [] as string[], since: [] as (string | undefined)[], gate: undefined as Promise<void> | undefined, error: '' }
  /** The wakes the worker of `sessionId` was sent, in order: how each reached it, and what it said. */
  const wakes = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === sessionId && /executor\.wake/.test(call.text)).map(call => [call.mode, call.text])
  const found = (time: string, ...lines: string[]) => `The deployment's wake check (executor.wake) found, at ${new Date(time).toISOString()}:\n${lines.join('\n')}`
  /** Moves the clock to `time` and lets the effects that are due by then run. */
  const at = async (time: string) => { vi.setSystemTime(Date.parse(time)); await h.runtime.idle() }
  const report = (ticketId: string) => latestAssignment(h.runtime.store.tickets.get(ticketId)!)?.report
  /** The worker's turn ends with nothing running at `time`, and it is reported waiting: returns when, as the wait for it moves the clock on. */
  const turnEnds = async (sessionId: string, ticketId: string, time: string) => {
    vi.setSystemTime(Date.parse(time))
    idle(sessionId)
    await vi.waitFor(() => expect(report(ticketId)?.state === 'waiting' && report(ticketId)!.at >= new Date(time).toISOString()).toBe(true))
    await h.runtime.idle()
    return report(ticketId)!.at
  }
  /** The worker's last words, as its Session holds them. */
  const said = (sessionId: string, text: string) => {
    (h.agents.get(sessionId) as unknown as { session: { snapshotEvents: () => unknown[] } }).session.snapshotEvents =
      () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }]
  }
  const wakeOn = (wake: string, wakeMinutes: number, rest: object = {}) => {
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, wake, wakeMinutes, ...rest } })
  }
  const FOOTER = 'The page as it is now: `compiler-bench view`'
  const cold = (sessionId: string, text = 'Submitted turn 6.') => {
    const writer = h.subagents.spawn(sessionId, 'writer')
    h.subagents.remember(writer, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
    h.subagents.settle(writer, false)
    return writer
  }
  const result = (writer: string, turn = 6) => `- work: turn ${turn}: banked +1.25% [turns.jsonl] [sender=${writer}]`
  const minute = (n: number) => new Date(Date.parse('2026-12-17T15:31:00Z') + n * 60_000).toISOString()
  const pause = (ms = 15) => new Promise(resolve => setTimeout(resolve, ms))
  const heard = (sessionId: string, text: string) => h.deliveries.mock.calls.filter(([call]) => call.sessionId === sessionId && call.text.includes(text)).length
  /** Fails the first wake cursor write after a writer was told, as a disk error would. */
  const failCursorOnce = () => {
    const set = h.runtime.store.set.bind(h.runtime.store)
    let failed = false
    vi.spyOn(h.runtime.store, 'set').mockImplementation(((key: string, value: never) => {
      if (!failed && String(key).startsWith('wake-cursor:') && h.subagents.messages.length) { failed = true; throw new Error('disk full') }
      return set(key as never, value)
    }) as never)
    return () => failed
  }
  /** Fails the first deletion of `key`, as a durable store error would. */
  const failDeleteOnce = (key: string) => {
    const remove = h.runtime.store.delete.bind(h.runtime.store)
    let failed = false
    vi.spyOn(h.runtime.store, 'delete').mockImplementation(((name: string) => {
      if (!failed && name === key) { failed = true; throw new Error('delete failed') }
      return remove(name as never)
    }) as never)
    return () => failed
  }
  /** One idle ticket waits for a slot with `lines`, one runs, and 3 launches wait: which ticket each freed slot goes to. */
  const freedSlotGoesTo = async (lines: (writer: string) => string[]) => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const others = [await h.acceptedTicket(feishu('50', '@bot 修'))]
    check.log.push(...lines(writer), FOOTER)
    await at(minute(4))
    for (let n = 1; n <= 3; n++) others.push(await h.acceptedTicket(feishu(String(50 + n), '@bot 修')))
    const order: string[] = []
    for (const [n, other] of others.entries()) {
      h.runtime.engine.stopTicket(other.ticket.id); await h.runtime.idle()
      await at(minute(8 + 4 * n))
      const reached = h.subagents.messages.length > 0 || wakes(one.sessionId).length > 0
      order.push(reached ? 'first ticket' : 'a new launch')
      if (reached) break
    }
    return order
  }
  /** A ticket whose worker handed off a preview server, and a writer that has since submitted a result. */
  const previewAndWriter = async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
    const server = h.jobs.run(one.sessionId, 'pnpm preview')
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Preview up' }); await h.runtime.idle()
    idle(one.sessionId); await h.runtime.idle()
    await vi.waitFor(() => expect(h.jobs.service.wait).toHaveBeenCalledWith(server, expect.any(Number), one.sessionId, expect.anything()))
    await pause()
    h.runtime.engine.note(one.ticket.id, 'CI passed on the pull request.'); await h.runtime.idle()
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.status).toBe('running'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(1))
    check.log.push(result(writer), FOOTER)
    return { one, writer }
  }
  /** A look whose writer lookup and whose ticket's delivery prompt are held apart. */
  const gatedLook = async (one: { sessionId: string; ticket: { id: string } }, writer: string) => {
    h.subagents.forget(writer)
    const listed = deferred(), prompted = deferred()
    h.subagents.service.listDescendants.mockImplementationOnce(async () => { await listed.promise; return [] })
    const prompt = h.runtime.sessions.prompt.bind(h.runtime.sessions)
    vi.spyOn(h.runtime.sessions, 'prompt').mockImplementation((async (...args: Parameters<typeof prompt>) => {
      if (args[0] === one.sessionId && !/executor\.wake/.test(args[2])) await prompted.promise
      return prompt(...args)
    }) as never)
    return { listed, prompted }
  }
  beforeEach(() => {
    Object.assign(check, { log: [], since: [], gate: undefined, error: '' })
    const spawn = h.subprocess.spawn.getMockImplementation()!
    h.subprocess.spawn.mockImplementation(spec => {
      if (spec.argv.join(' ') !== `sh -c ${WAKE}`) return spawn(spec)
      const since = (spec as { env?: Record<string, string> }).env?.DSH_SUPERAGENT_WAKE_SINCE
      check.since.push(since)
      const output = [`cursor: ${check.log.length}`, ...since ? check.log.slice(Number(since)) : []].join('\n')
      const exited = { exitCode: check.error ? 1 : 0, signal: null }
      const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
      return { done: check.gate ? check.gate.then(() => exited) : Promise.resolve(exited),
        collected: { stdout: reader(output), stderr: reader(check.error) } }
    })
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-17T15:30:00Z') })
  })
  afterEach(() => { vi.useRealTimers() })
  it('tells a worker what changed, once, at its next step while it works, and in a new turn while only its subagent works or nothing does', async () => {
    // One slot for all: a worker with a subagent or a job at work holds it, so its wake needs no other.
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    // The first look, at the launch, sets the cursor.
    expect([check.since, wakes(one.sessionId)]).toEqual([[''], []])
    check.log.push('turn 0: build done')
    await at('2026-12-17T15:33:00Z')
    expect(wakes(one.sessionId)).toEqual([['steer', found('2026-12-17T15:33:00Z', 'turn 0: build done')]])
    // Its turn ends while a subagent and a shell job work.
    const child = h.subagents.spawn(one.sessionId), job = h.jobs.run(one.sessionId)
    idle(one.sessionId); await h.runtime.idle()
    check.log.push('turn 3 judged', 'turn 3 banked')
    await at('2026-12-17T15:36:00Z')
    expect(wakes(one.sessionId).slice(1)).toEqual([['queue', found('2026-12-17T15:36:00Z', 'turn 3 judged', 'turn 3 banked')]])
    expect(h.agents.get(one.sessionId)!.status).toBe('running')
    // Nothing of it runs any more, and a look that finds nothing wakes no one.
    h.subagents.settle(child); h.jobs.end(job)
    await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T15:40:00Z')
    await at('2026-12-17T15:43:00Z'); await at('2026-12-17T16:10:00Z')
    expect(h.agents.get(one.sessionId)!.status).toBe('idle')
    check.log.push('final done')
    await at('2026-12-17T16:13:00Z')
    expect(wakes(one.sessionId).slice(2)).toEqual([['queue', found('2026-12-17T16:13:00Z', 'final done')]])
    await at('2026-12-17T16:16:00Z')
    expect(wakes(one.sessionId)).toHaveLength(3)
    expect(new Set(check.since)).toEqual(new Set(['', '0', '1', '3', '4']))
  })
  it('does not look while its worker has handed off to a person, and sends what changed after the person\'s message', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('10', '@bot 修一'))
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'No credentials' }); await h.runtime.idle()
    idle(one.sessionId); await h.runtime.idle()
    const looks = check.since.length, cursor = h.runtime.store.get(`wake-cursor:${one.ticket.id}`), start = Date.now()
    check.log.push('first')
    await at(new Date(start + 3 * 60_000).toISOString())
    check.log.push('second')
    await at(new Date(start + 6 * 60_000).toISOString())
    expect([check.since.length - looks, wakes(one.sessionId), h.runtime.store.get(`wake-cursor:${one.ticket.id}`),
      h.runtime.store.get(`wake-held:${one.ticket.id}`)]).toEqual([0, [], cursor, undefined])
    h.runtime.receive(feishu('20', '用 A', { mentions: [], root_id: 'om_10' })); await h.runtime.idle()
    const time = new Date(start + 9 * 60_000).toISOString()
    await at(time)
    expect(check.since.length - looks).toBe(1)
    expect(wakes(one.sessionId)).toEqual([['steer', found(time, 'first', 'second')]])
    expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('2')
    expect(h.runtime.store.get(`wake-held:${one.ticket.id}`)).toBeUndefined()
    h.runtime.engine.stopTicket(one.ticket.id); await h.runtime.idle()
  })
  it('does not look after a question or a ready report, and after the person\'s message routes everything, writers\' lines included', async () => {
    wakeOn(WAKE, 0)
    const cases = [
      { args: { state: 'progress' as const, summary: 'Which one?', human_action: 'A or B?' }, followed: false },
      { args: { state: 'ready' as const, summary: 'PR ready' }, followed: true },
    ]
    for (const [index, item] of cases.entries()) {
      check.log.length = 0
      const id = String(30 + index), one = await h.acceptedTicket(feishu(id, '@bot 修一'))
      if (item.followed) h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
      const writer = h.subagents.spawn(one.sessionId, 'writer')
      h.subagents.remember(writer, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Submitted turn 6.' }] } } })
      await h.runTool(one.sessionId, 'orchestrator_report', item.args); await h.runtime.idle()
      idle(one.sessionId); await h.runtime.idle()
      await vi.waitFor(() => expect(h.subagents.live(writer)).toBe(false))
      const writerLine = `- work: turn 6: banked +1.25% [turns.jsonl] [sender=${writer}]`
      const leadLine = `- work: turn 7: page changed ${index}`
      const footer = 'The page as it is now: `compiler-bench view`'
      const looks = check.since.length, cursor = h.runtime.store.get(`wake-cursor:${one.ticket.id}`), start = Date.now()
      check.log.push(writerLine, leadLine, footer)
      await at(new Date(start + 3 * 60_000).toISOString())
      expect({ looks: check.since.length - looks, wakes: wakes(one.sessionId),
        writerMessages: h.subagents.messages.filter(each => each.target === writer).length, writerLive: h.subagents.live(writer),
        cursor: h.runtime.store.get(`wake-cursor:${one.ticket.id}`), held: h.runtime.store.get(`wake-held:${one.ticket.id}`) })
        .toEqual({ looks: 0, wakes: [], writerMessages: 0, writerLive: false, cursor, held: undefined })
      h.runtime.receive(feishu(String(40 + index), '用 A', { mentions: [], root_id: `om_${id}` })); await h.runtime.idle()
      const time = new Date(start + 6 * 60_000).toISOString()
      await at(time)
      expect(check.since.length - looks).toBe(1)
      expect(h.subagents.messages.filter(each => each.target === writer))
        .toEqual([{ sender: one.sessionId, target: writer, text: found(time, writerLine, footer) }])
      expect(h.subagents.live(writer)).toBe(true)
      expect(wakes(one.sessionId)).toEqual([['steer', found(time, leadLine, footer)]])
      expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('3')
      h.runtime.engine.stopTicket(one.ticket.id); await h.runtime.idle()
    }
  })
  it('keeps the cursor while a wake it sent waits for a slot, and sends what changed meanwhile in one message after it', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T15:31:00Z')
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    check.log.push('a')
    await at('2026-12-17T15:35:00Z')
    check.log.push('b')
    await at('2026-12-17T15:38:00Z')
    check.log.push('c')
    await at('2026-12-17T15:41:00Z')
    expect(wakes(one.sessionId)).toEqual([])
    h.runtime.engine.stopTicket(two.ticket.id); await h.runtime.idle()
    await at('2026-12-17T15:50:00Z'); await at('2026-12-17T15:53:00Z')
    expect(wakes(one.sessionId).map(([, text]) => text!.split('\n').slice(1))).toEqual([['a'], ['b', 'c']])
  })
  it('keeps a turn only a wake opened from people, and tells them of one a person\'s message reached too', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const told = () => h.relays(h.runtime.masterId).filter(item => item.kind === 'worker_report').map(item => item.summary)
    said(one.sessionId, 'Turn 0 runs.')
    await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T15:31:00Z')
    expect(told()).toEqual(['Turn 0 runs.'])
    check.log.push('turn 0: build done')
    await at('2026-12-17T15:34:00Z')
    said(one.sessionId, 'Nothing to do yet.')
    await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T15:35:00Z')
    expect(told()).toEqual(['Turn 0 runs.'])
    expect(report(one.ticket.id)?.summary).toBe('Nothing to do yet.')
    // A wake, then a person's message in the same turn.
    check.log.push('turn 0: golden done')
    await at('2026-12-17T15:38:00Z')
    h.runtime.receive(feishu('2', '进度？', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
    h.step(one.sessionId)
    said(one.sessionId, 'Turn 0 measures now.')
    await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T15:40:00Z')
    expect(told()).toEqual(['Turn 0 runs.', 'Turn 0 measures now.'])
    // So does what a person typed into its Session.
    check.log.push('turn 0: lock done')
    await at('2026-12-17T15:43:00Z')
    h.ctx.emit('agent/inbox/claimed', { agent: h.agents.get(one.sessionId), message: { source: { kind: 'user' } }, turn: 1 } as never)
    said(one.sessionId, 'As you typed.')
    await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T15:45:00Z')
    expect(told()).toEqual(['Turn 0 runs.', 'Turn 0 measures now.', 'As you typed.'])
  })
  it('tells the worker once when its check failed for 10 minutes, and people through its health, and again after it worked', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    check.error = 'Unable to connect to the server'
    const minute = async (n: number) => { await at(new Date(Date.parse('2026-12-17T15:30:00Z') + n * 60_000).toISOString()) }
    for (const n of [3, 6, 9]) await minute(n)
    expect(wakes(one.sessionId)).toEqual([])
    expect(h.runtime.health.wake).toMatchObject({ state: 'error', detail: expect.stringContaining('Unable to connect to the server') })
    for (const n of [13, 16, 19]) await minute(n)
    const failed = (since: string, error: string) => ['steer', `The deployment's wake check (executor.wake) has failed since ${since}, so nothing tells you what changed: ${error}`]
    expect(wakes(one.sessionId)).toEqual([failed('2026-12-17T15:33:00.000Z', 'Unable to connect to the server')])
    check.error = ''; check.log.push('turn 3 judged')
    await minute(22)
    expect(wakes(one.sessionId).slice(1)).toEqual([['steer', found('2026-12-17T15:52:00Z', 'turn 3 judged')]])
    expect(h.runtime.health.wake).toMatchObject({ state: 'ready' })
    // A command written for the earlier contract, which printed one line to compare, fails rather than waking no one.
    const spawn = h.subprocess.spawn.getMockImplementation()!
    const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
    h.subprocess.spawn.mockImplementation(spec => spec.argv.join(' ') !== `sh -c ${WAKE}` ? spawn(spec)
      : { done: Promise.resolve({ exitCode: 0, signal: null }), collected: { stdout: reader('status: {"turn0":null}\n'), stderr: reader('') } })
    for (const n of [25, 28, 31, 36]) await minute(n)
    expect(wakes(one.sessionId).slice(2)).toEqual([failed('2026-12-17T15:55:00.000Z', 'Its output does not start with a "cursor:" line: status: {"turn0":null}')])
  })
  it('wakes on the timer once its minutes passed since a waiting report with nothing of the worker\'s running, and none before', async () => {
    wakeOn('', 60)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await at('2026-12-17T16:45:00Z')
    const reportAt = await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T17:00:00Z')
    await at('2026-12-17T17:58:00Z')
    expect(wakes(one.sessionId)).toEqual([])
    const job = h.jobs.run(one.sessionId)
    await at('2026-12-17T18:01:00Z')
    expect(wakes(one.sessionId)).toEqual([])
    // Nobody waits for the job's end here, which would open a turn of its own.
    h.jobs.service.list.mockImplementation(() => [])
    await at('2026-12-17T18:04:00Z'); await at('2026-12-17T18:07:00Z')
    expect([job, wakes(one.sessionId)]).toEqual([expect.any(String), [['queue', `60 minutes (executor.wakeMinutes) have passed since your last turn ended, `
      + `by ${reportAt}; no subagent or shell job of yours runs now.`]]])
  })
  for (const send of [false, true]) it(`takes an elapsed timer from the writer state left by the same look: ${send}`, async () => {
    wakeOn(WAKE, 60, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    if (send) check.log.push(result(writer))
    await at(minute(62))
    expect([h.subagents.live(writer), h.subagents.messages.length]).toEqual([send, Number(send)])
    expect([heard(one.sessionId, 'no subagent or shell job of yours runs now'), h.agents.get(one.sessionId)!.status])
      .toEqual(send ? [0, 'idle'] : [1, 'running'])
    if (send) {
      h.subagents.settle(writer, false); await waitUntil(() => h.runtime.executor.activeCount() === 0)
      await at(minute(65))
      expect(heard(one.sessionId, 'no subagent or shell job of yours runs now')).toBe(1)
    }
  })
  it('runs one look of a ticket\'s wake at a time, so a look whose check is slow sends what it found once', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const gate = deferred()
    check.gate = gate.promise; check.log.push('slow')
    vi.setSystemTime(Date.parse('2026-12-17T15:33:00Z'))
    h.runtime.effects.kick()
    await vi.waitFor(() => expect(check.since).toHaveLength(2))
    vi.setSystemTime(Date.parse('2026-12-17T15:37:00Z'))
    h.runtime.effects.kick()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect([check.since.length, wakes(one.sessionId)]).toEqual([2, []])
    gate.resolve()
    await h.runtime.idle()
    expect(wakes(one.sessionId)).toEqual([['steer', found('2026-12-17T15:37:00Z', 'slow')]])
    // Its worker asks a person while the check runs: nothing is routed, and the cursor stays for the first look after the person's message.
    const later = deferred()
    check.gate = later.promise; check.log.push('late')
    vi.setSystemTime(Date.parse('2026-12-17T15:40:00Z'))
    h.runtime.effects.kick()
    await vi.waitFor(() => expect(check.since).toHaveLength(3))
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'progress', summary: 'Which one?', human_action: 'A or B?' })
    later.resolve()
    await h.runtime.idle()
    expect([wakes(one.sessionId).length, h.runtime.store.get(`wake-cursor:${one.ticket.id}`), h.runtime.store.get(`wake-held:${one.ticket.id}`)])
      .toEqual([1, '1', undefined])
    h.runtime.receive(feishu('20', 'A', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
    await at('2026-12-17T15:43:00Z')
    expect([wakes(one.sessionId).length, h.runtime.store.get(`wake-cursor:${one.ticket.id}`)]).toEqual([2, '2'])
    expect(wakes(one.sessionId).map(([, text]) => text!.split('\n').slice(1))).toEqual([['slow'], ['late']])
    expect(h.runtime.store.get(`wake-held:${one.ticket.id}`)).toBeUndefined()
  })
  it('arms no wake while neither the check nor the timer is set, one set since at the next waiting report, and drops it with its ticket', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const armed = () => h.runtime.effects.pending('wake', one.ticket.id)
    const cursors = () => h.runtime.store.keys('wake-cursor:')
    await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T15:39:00Z')
    expect(armed()).toBe(false)
    wakeOn(WAKE, 0)
    h.runtime.engine.note(one.ticket.id, 'CI passed on the pull request.'); await h.runtime.idle()
    await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T15:45:00Z')
    expect([armed(), cursors()]).toEqual([true, [`wake-cursor:${one.ticket.id}`]])
    h.runtime.engine.stopTicket(one.ticket.id)
    check.log.push('late')
    await at('2026-12-17T16:00:00Z')
    expect([wakes(one.sessionId), armed(), cursors()]).toEqual([[], false, []])
  })
  const shellResult = (id: string, command: string, text: string, isError = false) => {
    const agent = h.agents.get(id)!
    h.ctx.emit(scopeTarget(h.tools, agent) as never, 'tools/result', { name: 'bash', agent, arguments: { command } } as never,
      { isError, content: [{ type: 'text', text }] } as never)
  }
  const detached = (id: string, attempt: number) => shellResult(id, 'compiler-bench --cluster work submit --forward -',
    `[compiler-bench] submit ${attempt}-1797930000000000000 runs detached`)
  it('reads a recorded refusal on a detached writer acknowledgement and returns the revision to its author', async () => {
    wakeOn(WAKE, 0, { commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const author = h.subagents.spawn(one.sessionId, 'author'), peer = cold(one.sessionId)
    const receipt = async (second: number, line: string, attempt: number) => {
      const time = `2026-12-17T15:30:${second}Z`
      vi.setSystemTime(Date.parse(time))
      check.log.push(line, FOOTER)
      detached(author, attempt)
      h.subagents.settle(author, false)
      await h.runtime.idle()
      expect(h.subagents.messages.at(-1)).toEqual({ sender: one.sessionId, target: author, text: found(time, line, FOOTER) })
    }
    await receipt(11, `- work: attempt 9 refused: busy [refusals.jsonl] [sender=${author}]`, 9)
    expect(h.subagents.live(author)).toBe(true)
    await receipt(49, result(author, 17), 10)
    expect([check.since, h.subagents.messages.length, h.subagents.live(peer), wakes(one.sessionId)]).toEqual([['', '0', '2'], 2, false, []])
    await at('2026-12-17T15:31:59Z')
    expect(check.since).toHaveLength(3)
  })
  for (const overlap of [false, true]) it(`returns a later measurement to a settled writer after an empty read; overlapping author and revision: ${overlap}`, async () => {
    wakeOn(WAKE, 0, { commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const start = Date.now(), time = (second: number) => new Date(start + second * 1000).toISOString()
    const sent: number[] = [], send = h.subagents.service.sendMessage.getMockImplementation()!
    h.subagents.service.sendMessage.mockImplementation(async (...args) => { sent.push(Date.now()); return send(...args) })
    const receipt = async (author: string, line: string, recorded: number, expected: number) => {
      const count = h.subagents.messages.length
      expect(h.subagents.live(author)).toBe(false)
      vi.setSystemTime(Date.parse(time(recorded)))
      check.log.push(line, FOOTER)
      for (let second = Math.ceil(recorded / 2) * 2; second <= expected; second += 2) await at(time(second))
      expect(sent[count]).toBe(start + expected * 1000)
      expect(h.subagents.messages.slice(count)).toEqual([{ sender: one.sessionId, target: author, text: found(time(expected), line, FOOTER) }])
      expect(h.subagents.live(author)).toBe(true)
    }
    const meter = vi.spyOn(h.runtime.meters, 'read')
    const submit = (author: string, attempt: number) => { detached(author, attempt); h.subagents.settle(author, false) }
    const other = overlap ? h.subagents.spawn(one.sessionId, 'first') : undefined
    if (other) submit(other, 11)
    const writer = h.subagents.spawn(one.sessionId, 'writer')
    submit(writer, 12)
    await h.runtime.idle()
    expect([check.since, h.subagents.messages]).toEqual([['', '0'], []])
    for (let second = 2; second < 59; second += 2) await at(time(second))
    expect(h.subagents.messages).toEqual([])
    await receipt(writer, result(writer, 12), 59, 60)
    h.subagents.settle(writer, false)
    if (other) {
      await receipt(other, `- work: attempt 11 refused [refusals.jsonl] [sender=${other}]`, 66, 70)
      submit(other, 13)
      await h.runtime.idle()
      await receipt(other, result(other, 13), 78, 80)
      h.subagents.settle(other, false)
    }
    expect(wakes(one.sessionId)).toEqual([])
    const looks = check.since.length
    await at(time(119))
    expect(check.since).toHaveLength(looks)
    expect(meter).not.toHaveBeenCalled()
    await at(time(120))
    expect(meter).toHaveBeenCalledOnce()
    expect([check.since.length, h.subagents.messages.length]).toEqual([looks + 1, overlap ? 3 : 1])
  })
  it('bounds unanswered submits to one ordinary interval and leaves the unhinted check at two minutes', async () => {
    wakeOn(WAKE, 0, { commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const author = h.subagents.spawn(one.sessionId, 'author')
    const start = Date.now(), tick = (second: number) => at(new Date(start + second * 1000).toISOString())
    await tick(59)
    check.log.push(result(author, 1))
    await tick(119)
    expect([check.since, h.subagents.messages]).toEqual([[''], []])
    await tick(120)
    expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: author, text: found(new Date(start + 120_000).toISOString(), result(author, 1)) }])
    await tick(134)
    detached(author, 2)
    for (let second = 134; second <= 254; second += 2) await tick(second)
    const looks = check.since.length
    expect(looks).toBe(15) // Two pre-submit checks, eleven through 234s, the regular one at 240s and one at 250s.
    await tick(260)
    await tick(359)
    expect(check.since).toHaveLength(looks)
    await tick(360)
    expect([check.since.length, h.subagents.messages.length]).toEqual([looks + 1, 1])
  })
  it('keeps a second submission by the same writer outstanding and respects command failure backoff', async () => {
    wakeOn(WAKE, 0, { commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const author = h.subagents.spawn(one.sessionId, 'author')
    detached(author, 2); detached(author, 3)
    const counter = `- work: 09:01 Turn 2: GPU counters: read 900 GB/s; compiler-bench --cluster work where-time --turn 2 [turns.jsonl] [sender=${author}]`
    check.log.push(result(author, 2), counter)
    await h.runtime.idle()
    check.error = 'temporary failure'
    await at('2026-12-17T15:30:10Z')
    expect(check.since).toEqual(['', '0', '2'])
    check.error = ''
    detached(author, 4)
    check.log.push(result(author, 3), result(author, 4))
    await at('2026-12-17T15:32:09Z')
    expect(check.since).toEqual(['', '0', '2'])
    await at('2026-12-17T15:32:10Z')
    expect(h.subagents.messages.map(message => message.text)).toEqual([
      found('2026-12-17T15:30:00Z', result(author, 2), counter), found('2026-12-17T15:32:10Z', result(author, 3), result(author, 4))])
  })
  it('coalesces repeated acknowledgements without losing an unprefixed submit in the same shell', async () => {
    wakeOn(WAKE, 0, { commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = h.subagents.spawn(one.sessionId, 'author')
    const command = 'compiler-bench submit --forward a; compiler-bench submit --forward b'
    const text = '[compiler-bench] submit 1-123 runs detached\n[compiler-bench] submit 1-123 runs detached\nsubmit 2-123 runs detached'
    shellResult(writer, command, text)
    shellResult(writer, command, text)
    check.log.push(result(writer, 1))
    await h.runtime.idle()
    check.log.push(result(writer, 2))
    await at('2026-12-17T15:30:10Z')
    await at('2026-12-17T15:30:30Z')
    expect([check.since, h.subagents.messages.length]).toEqual([['', '0', '1'], 2])
  })
  it('continues looking for a submitted writer after restart and drops the follow when the ticket ends', async () => {
    wakeOn(WAKE, 0, { commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const author = h.subagents.spawn(one.sessionId, 'author')
    detached(author, 5); h.subagents.settle(author, false)
    await h.runtime.idle()
    h.runtime.executor.resume()
    await h.runtime.pump(); await h.runtime.idle()
    const line = `- work: turn 5: failed [turns.jsonl] [sender=${author}]`
    check.log.push(line)
    await at('2026-12-17T15:30:12Z')
    expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: author, text: found('2026-12-17T15:30:12Z', line) }])
    detached(author, 6)
    await h.runtime.idle()
    const looks = check.since.length
    h.runtime.engine.stopTicket(one.ticket.id)
    check.log.push(result(author, 6))
    await at(minute(4))
    expect([check.since.length, h.subagents.messages.length, h.runtime.effects.pending('wake', one.ticket.id),
      h.runtime.store.keys('wake-submits:')]).toEqual([looks, 1, false, []])
  })
  it('takes recipients only from the journal, even when the submitter reports someone else’s sender tag', async () => {
    wakeOn(WAKE, 0, { commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const author = h.subagents.spawn(one.sessionId, 'author'), peer = cold(one.sessionId)
    const early = result(peer, 1)
    check.log.push(early)
    shellResult(author, 'compiler-bench submit --forward -', `submit 2-123 runs detached\nspoofed [sender=${peer}]`)
    await h.runtime.idle()
    expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: peer, text: found('2026-12-17T15:30:00Z', early) }])
    h.subagents.forget(author)
    const missing = result(author, 2)
    check.log.push(missing, FOOTER)
    await at('2026-12-17T15:30:10Z')
    expect(wakes(one.sessionId)).toEqual([['steer', found('2026-12-17T15:30:10Z', missing, FOOTER)]])
    await at('2026-12-17T15:30:40Z')
    expect([check.since, h.subagents.messages.length]).toEqual([['', '0', '1'], 1])
  })
  it('ignores unrelated output, the lead, a failed command and a ticket handed off to a person', async () => {
    wakeOn(WAKE, 0, { commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = h.subagents.spawn(one.sessionId, 'author')
    const line = '[compiler-bench] submit 44-1234 runs detached'
    shellResult(writer, 'cat history', line)
    shellResult(writer, 'compiler-bench submit', '[compiler-bench] final final-44-1234 runs detached')
    shellResult(writer, 'compiler-bench submit', line, true)
    shellResult(writer, 'compiler-bench submit', `submit 44-${'1'.repeat(2000)} runs detached`)
    detached(one.sessionId, 45)
    await h.runtime.idle()
    expect(check.since).toEqual([''])
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Need input' })
    detached(writer, 46)
    await at(minute(4))
    expect(check.since).toEqual([''])
  })
  const wakeDue = (ticketId: string) => h.runtime.store.db.prepare(
    "SELECT due, attempts, value ->> '$.regularAt' AS regularAt FROM effect WHERE kind = 'wake' AND key = ?").get(ticketId)
  it('retains the regular deadline and each writer’s own window across a slow follow-up', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1, commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const start = Date.now(), tick = (ms: number) => at(new Date(start + ms).toISOString())
    const due = () => wakeDue(one.ticket.id)
    const first = h.subagents.spawn(one.sessionId, 'first'), later = h.subagents.spawn(one.sessionId, 'later')
    const meter = vi.spyOn(h.runtime.meters, 'read')
    // A newly armed wake has no regularAt yet, even if a writer acknowledges before it runs.
    h.runtime.effects.enqueue('wake', one.ticket.id, { ticketId: one.ticket.id })
    detached(first, 1); h.subagents.settle(first, false)
    expect(due()).toEqual({ due: start, regularAt: null, attempts: 0 })
    await h.runtime.idle()
    expect(meter).toHaveBeenCalledOnce()
    expect(due()).toMatchObject({ due: start + 10_000, regularAt: start + 120_000 })
    await tick(9_999)
    expect(check.since).toEqual(['', '0'])
    const gate = deferred()
    check.gate = gate.promise
    vi.setSystemTime(start + 10_000); h.runtime.effects.kick()
    try {
      await waitUntil(() => check.since.length === 3)
      vi.setSystemTime(start + 15_000)
      detached(later, 2); h.subagents.settle(later, false)
      check.log.push(result(first, 1))
      vi.setSystemTime(start + 20_000)
    } finally { gate.resolve() }
    await h.runtime.idle()
    expect(check.since).toEqual(['', '0', '0', '0'])
    expect(h.subagents.messages.map(message => message.target)).toEqual([first])
    for (let ms = 30_000; ms <= 100_000; ms += 10_000) {
      expect(due()).toMatchObject({ due: start + ms, regularAt: start + 120_000 })
      await tick(ms)
    }
    const slow = deferred(), reads = check.since.length
    check.gate = slow.promise
    vi.setSystemTime(start + 110_000); h.runtime.effects.kick()
    try {
      await waitUntil(() => check.since.length === reads + 1)
      vi.setSystemTime(start + 122_000)
    } finally { slow.resolve() }
    await h.runtime.idle()
    expect(check.since).toHaveLength(reads + 2)
    expect(meter).toHaveBeenCalledTimes(2)
    expect(due()).toMatchObject({ due: start + 132_000, regularAt: start + 242_000 })
    check.log.push(result(later, 2))
    await tick(131_999)
    expect(h.subagents.messages).toHaveLength(1)
    await tick(132_000)
    expect(h.subagents.messages.map(message => message.target)).toEqual([first, later])
    expect(due()).toMatchObject({ due: start + 242_000, regularAt: start + 242_000 })
  })
  it('keeps the normal slot retry when another submit arrives after a deferred writer look', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1, commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const first = h.subagents.spawn(one.sessionId, 'first')
    detached(first, 1); h.subagents.settle(first, false)
    await h.runtime.idle()
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    const due = Number(wakeDue(one.ticket.id)?.due), tick = (ms: number) => at(new Date(due + ms).toISOString())
    check.log.push(result(first, 1))
    await tick(0)
    expect(wakeDue(one.ticket.id)).toMatchObject({ due: due + 120_000, attempts: 0 })
    const later = h.subagents.spawn(one.sessionId, 'later')
    detached(later, 2); h.subagents.settle(later, false)
    check.log.push(result(later, 2))
    h.runtime.engine.stopTicket(two.ticket.id); await h.runtime.idle()
    await tick(119_999)
    expect([h.subagents.messages, h.runtime.store.get(`wake-cursor:${one.ticket.id}`)]).toEqual([[], '0'])
    await tick(120_000)
    expect(h.subagents.messages.map(message => message.target)).toEqual([first, later])
    expect(h.runtime.executor.activeCount()).toBe(1)
  })
  for (const reply of [false, true]) it.each([240_999, 242_000])(`catches up once across expiry, queued at %i ms; reply: ${reply}`, async finish => {
    wakeOn(WAKE, 0, { maxWorkers: 1, commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const first = cold(one.sessionId), later = h.subagents.spawn(one.sessionId, 'later')
    const start = Date.now(), gate = deferred(), entered = deferred(), release = deferred()
    const send = h.subagents.service.sendMessage.getMockImplementation()!
    h.subagents.service.sendMessage.mockImplementationOnce(async (...args) => {
      entered.resolve(); await release.promise; return send(...args)
    })
    check.log.push(result(first, 1)); check.gate = gate.promise
    vi.setSystemTime(start + 120_000); h.runtime.effects.kick()
    try {
      await waitUntil(() => check.since.length === 2)
      vi.setSystemTime(start + 121_000)
      detached(later, 2); h.subagents.settle(later, false)
      vi.setSystemTime(start + 179_000); gate.resolve()
      await entered.promise
      if (reply) { vi.setSystemTime(start + 185_000); check.log.push(result(later, 2)) }
      vi.setSystemTime(start + finish)
      if (finish === 240_999) {
        const enqueue = h.runtime.effects.enqueue.bind(h.runtime.effects)
        vi.spyOn(h.runtime.effects, 'enqueue').mockImplementationOnce((...args) => {
          enqueue(...args)
          if (args[0] === 'wake' && args[3] === 0) vi.setSystemTime(start + 241_000)
        })
      }
    } finally { gate.resolve(); release.resolve() }
    await h.runtime.idle()
    expect(Date.now()).toBe(start + Math.max(finish, 241_000))
    expect(check.since).toEqual(['', '0', '1'])
    expect(h.subagents.messages.map(message => message.target)).toEqual(reply ? [first, later] : [first])
    expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe(reply ? '2' : '1')
    const next = start + finish + 120_000
    expect(wakeDue(one.ticket.id)).toMatchObject({ due: next, regularAt: next })
  })
  it('does not overwrite an acknowledgement that arrived during a slow wake read', async () => {
    wakeOn(WAKE, 0, { commands: { 'compiler-bench': 'fixture' } })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const author = h.subagents.spawn(one.sessionId, 'author')
    const gate = deferred()
    check.gate = gate.promise
    vi.setSystemTime(Date.parse(minute(2)))
    h.runtime.effects.kick()
    await waitUntil(() => check.since.length === 2)
    vi.setSystemTime(Date.parse(minute(2)))
    const line = result(author, 6)
    check.log.push(line)
    detached(author, 11)
    detached(author, 12)
    h.subagents.settle(author, false)
    gate.resolve()
    await h.runtime.idle()
    expect(check.since).toEqual(['', '0', '0'])
    expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: author, text: found(minute(2), line) }])
    await at(minute(5))
    expect(h.subagents.messages).toHaveLength(1)
  })
  it('gives a writer its own result after its turn ended, resuming it with its history, and sends no copy to the lead', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = h.subagents.spawn(one.sessionId, 'writer')
    h.subagents.remember(writer, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Submitted turn 6.' }] } } })
    h.subagents.settle(writer)
    expect([h.subagents.live(writer), h.agents.has(writer)]).toEqual([false, false])
    const line = `- work: turn 6: banked +1.25% [turns.jsonl] [sender=${writer}]`
    const footer = 'The page as it is now: `compiler-bench view`'
    check.log.push(line, footer)
    await at('2026-12-17T15:34:00Z')
    const told = found('2026-12-17T15:34:00Z', line, footer)
    expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: writer, text: told }])
    expect(wakes(one.sessionId)).toEqual([])
    expect([h.subagents.live(writer), h.agents.has(writer)]).toEqual([true, true])
    const resumed = h.agents.get(writer) as unknown as { status: string; session: { snapshotEvents: () => unknown[] } }
    expect(resumed.status).toBe('running')
    expect(resumed.session.snapshotEvents()).toEqual([
      expect.objectContaining({ type: 'assistant/message' }),
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: told }] } },
    ])
    expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('2')
  })
  it('gives two writers with crossed results each its own, with neither result sent to the other or the lead', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const first = h.subagents.spawn(one.sessionId, 'first'), second = h.subagents.spawn(one.sessionId, 'second')
    h.subagents.remember(first, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Submitted turn 1.' }] } } })
    h.subagents.remember(second, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Submitted turn 2.' }] } } })
    h.subagents.settle(first); h.subagents.settle(second)
    const line2 = `- work: turn 2: banked +0.50% [turns.jsonl] [sender=${second}]`
    const line1 = `- work: turn 1: banked +1.50% [turns.jsonl] [sender=${first}]`
    const footer = 'The page as it is now: `compiler-bench view`'
    check.log.push(line2, line1, footer)
    await at('2026-12-17T15:34:00Z')
    expect(h.subagents.messages).toEqual([
      { sender: one.sessionId, target: second, text: found('2026-12-17T15:34:00Z', line2, footer) },
      { sender: one.sessionId, target: first, text: found('2026-12-17T15:34:00Z', line1, footer) },
    ])
    expect(wakes(one.sessionId)).toEqual([])
    const saidTo = (id: string) => h.subagents.history(id).filter(event => event.type === 'user/message')
      .map(event => (event.data as { content: { text: string }[] }).content.map(block => block.text).join(''))
    expect(saidTo(first)).toEqual([found('2026-12-17T15:34:00Z', line1, footer)])
    expect(saidTo(second)).toEqual([found('2026-12-17T15:34:00Z', line2, footer)])
  })
  it('gives a writer its result after a host restart between its submit and the result, resuming it with its history', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = h.subagents.spawn(one.sessionId, 'writer')
    h.subagents.remember(writer, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Submitted turn 4.' }] } } })
    h.subagents.settle(writer)
    // The host restarts in this process, while the writer is cold and its result has not arrived.
    h.runtime.executor.resume()
    await h.runtime.pump(); await h.runtime.idle()
    expect(h.agents.has(writer)).toBe(false)
    const line = `- work: turn 4: banked +0.75% [turns.jsonl] [sender=${writer}]`
    const footer = 'The page as it is now: `compiler-bench view`'
    check.log.push(line, footer)
    await at('2026-12-17T15:36:00Z')
    const told = found('2026-12-17T15:36:00Z', line, footer)
    expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: writer, text: told }])
    expect(wakes(one.sessionId)).toEqual([])
    expect(h.subagents.live(writer)).toBe(true)
    const resumed = h.agents.get(writer) as unknown as { status: string; session: { snapshotEvents: () => unknown[] } }
    expect(resumed.status).toBe('running')
    expect(resumed.session.snapshotEvents()).toEqual([
      expect.objectContaining({ type: 'assistant/message' }),
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: told }] } },
    ])
  })
  it('sends the lead lines without a sender and results whose writer is gone, while another writer still gets its own', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const present = h.subagents.spawn(one.sessionId, 'present'), gone = h.subagents.spawn(one.sessionId, 'gone')
    h.subagents.settle(present); h.subagents.settle(gone)
    h.subagents.forget(gone)
    const presentLine = `- work: turn 8: banked +0.75% [turns.jsonl] [sender=${present}]`
    const plainLine = '- work: turn 7: the page changed'
    const goneLine = `- work: turn 7: failed [turns.jsonl] [sender=${gone}]`
    const footer = 'The page as it is now: `compiler-bench view`'
    check.log.push(presentLine, plainLine, goneLine, footer)
    await at('2026-12-17T15:34:00Z')
    expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: present, text: found('2026-12-17T15:34:00Z', presentLine, footer) }])
    expect(wakes(one.sessionId)).toEqual([['steer', found('2026-12-17T15:34:00Z', plainLine, goneLine, footer)]])
    expect(h.subagents.live(gone)).toBe(false)
  })
  it('sends a writer its result only after a person\'s message when its worker has handed off to that person', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'No credentials' }); await h.runtime.idle()
    idle(one.sessionId); await h.runtime.idle()
    const writer = h.subagents.spawn(one.sessionId, 'writer')
    h.subagents.remember(writer, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Submitted turn 6.' }] } } })
    h.subagents.settle(writer)
    const line = `- work: turn 6: banked +1.25% [turns.jsonl] [sender=${writer}]`
    const leadLine = '- work: turn 7: page changed'
    const footer = 'The page as it is now: `compiler-bench view`'
    const looks = check.since.length, cursor = h.runtime.store.get(`wake-cursor:${one.ticket.id}`)
    check.log.push(line, leadLine, footer)
    await at('2026-12-17T15:34:00Z')
    expect({ looks: check.since.length - looks, wakes: wakes(one.sessionId), writerMessages: h.subagents.messages.length,
      cursor: h.runtime.store.get(`wake-cursor:${one.ticket.id}`), held: h.runtime.store.get(`wake-held:${one.ticket.id}`) })
      .toEqual({ looks: 0, wakes: [], writerMessages: 0, cursor, held: undefined })
    h.runtime.receive(feishu('20', '用 A', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
    await at('2026-12-17T15:37:00Z')
    expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: writer, text: found('2026-12-17T15:37:00Z', line, footer) }])
    expect(wakes(one.sessionId)).toEqual([['steer', found('2026-12-17T15:37:00Z', leadLine, footer)]])
    expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('3')
  })
  it('defers a writer\'s result while an input for the worker waits and the ticket holds no slot, then sends it once', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T15:31:00Z')
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    check.log.push('a')
    await at('2026-12-17T15:35:00Z')
    expect(h.runtime.store.tickets.get(one.ticket.id)!.undelivered.length).toBeGreaterThan(0)
    const writer = h.subagents.spawn(one.sessionId, 'writer')
    h.subagents.remember(writer, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Submitted turn 6.' }] } } })
    h.subagents.settle(writer, false)
    const line = `- work: turn 6: banked +1.25% [turns.jsonl] [sender=${writer}]`
    const leadLine = '- work: turn 7: page changed'
    const footer = 'The page as it is now: `compiler-bench view`'
    check.log.push(line, leadLine, footer)
    await at('2026-12-17T15:38:00Z')
    expect(h.runtime.executor.activeCount()).toBe(1)
    expect(h.agents.get(two.sessionId)?.status).toBe('running')
    expect(h.subagents.live(writer)).toBe(false)
    expect(h.subagents.messages).toEqual([])
    expect(wakes(one.sessionId)).toEqual([])
    expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('1')
    h.runtime.engine.stopTicket(two.ticket.id); await h.runtime.idle()
    await at('2026-12-17T15:50:00Z'); await at('2026-12-17T15:53:00Z')
    expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: writer, text: found('2026-12-17T15:50:00Z', line, footer) }])
    expect(wakes(one.sessionId).map(([, text]) => text!.split('\n').slice(1))).toEqual([['a'], [leadLine, footer]])
    expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('4')
  })
  it('defers a sender-only wake while its ticket holds no slot, then holds the slot while the writer works and sends once', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await turnEnds(one.sessionId, one.ticket.id, '2026-12-17T15:31:00Z')
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    const writer = h.subagents.spawn(one.sessionId, 'writer')
    h.subagents.remember(writer, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Submitted turn 6.' }] } } })
    h.subagents.settle(writer, false)
    const line = `- work: turn 6: banked +1.25% [turns.jsonl] [sender=${writer}]`
    const footer = 'The page as it is now: `compiler-bench view`'
    check.log.push(line, footer)
    await at('2026-12-17T15:35:00Z')
    expect(h.runtime.executor.activeCount()).toBe(1)
    expect(h.agents.get(two.sessionId)?.status).toBe('running')
    expect(h.subagents.live(writer)).toBe(false)
    expect(h.subagents.messages).toEqual([])
    expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('0')
    expect(h.runtime.store.get(`wake-held:${one.ticket.id}`)).toBeUndefined()
    h.runtime.engine.stopTicket(two.ticket.id); await h.runtime.idle()
    await at('2026-12-17T15:38:00Z')
    expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: writer, text: found('2026-12-17T15:38:00Z', line, footer) }])
    expect(h.subagents.live(writer)).toBe(true)
    expect(h.agents.get(one.sessionId)?.status).toBe('idle')
    expect(h.runtime.executor.activeCount()).toBe(1)
    expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('2')
    await at('2026-12-17T15:41:00Z'); await at('2026-12-17T15:44:00Z')
    expect(h.subagents.messages).toHaveLength(1)
    expect(h.runtime.executor.activeCount()).toBe(1)
    h.subagents.settle(writer, false)
    await vi.waitFor(() => expect(h.runtime.executor.activeCount()).toBe(0))
    expect(h.subagents.messages).toHaveLength(1)
    expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('2')
  })
  it('sends a writer its result while the worker waits for its model provider, and holds the worker\'s own lines until it can hear', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const timers: (() => void)[] = []
    const executor = h.runtime.executor as unknown as { after: (ms: number, then: () => void) => void }
    const original = executor.after
    executor.after = function (this: unknown, ms: number, then: () => void) {
      if (ms === 15_000) timers.push(then)
      else original.call(this, ms, then)
    }
    try {
      const refusal = () => Object.assign(new Error('All credentials for model claude-opus-5-5 are cooling down'),
        { name: 'LlmError', code: 'model_cooldown', status: 429, provider: 'claude-sonle161290' })
      const refusedAt = Date.parse('2026-12-17T15:33:00Z')
      h.ctx.emit('session/event', h.session(one.sessionId) as never, { type: 'llm/retry', time: refusedAt, seq: 1,
        data: { turn: 1, step: 1, retry: 1, provider: 'claude-sonle161290', failure: refusal() } } as never)
      h.ctx.emit('agent/error', { agent: h.agents.get(one.sessionId), turn: 1, step: 1, error: refusal() } as never)
      await h.runtime.idle()
      const writer = h.subagents.spawn(one.sessionId, 'writer')
      h.subagents.remember(writer, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Submitted turn 6.' }] } } })
      h.subagents.settle(writer)
      const line = `- work: turn 6: banked +1.25% [turns.jsonl] [sender=${writer}]`
      const leadLine = '- work: turn 7: page changed'
      const footer = 'The page as it is now: `compiler-bench view`'
      check.log.push(line, leadLine, footer)
      await at('2026-12-17T15:34:00Z')
      expect(h.subagents.messages).toEqual([{ sender: one.sessionId, target: writer, text: found('2026-12-17T15:34:00Z', line, footer) }])
      expect(wakes(one.sessionId)).toEqual([])
      for (const then of timers.splice(0)) then()
      await h.runtime.idle()
      await at('2026-12-17T15:37:00Z')
      expect(wakes(one.sessionId)).toEqual([['steer', found('2026-12-17T15:37:00Z', leadLine, footer)]])
    } finally { executor.after = original }
  })
  it('keeps the newest held lines and the page footer, says how many older ones were left out, and keeps wakeHeld bounded', async () => {
    wakeOn(WAKE, 0)
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const timers: (() => void)[] = []
    const executor = h.runtime.executor as unknown as { after: (ms: number, then: () => void) => void }
    const original = executor.after
    executor.after = function (this: unknown, ms: number, then: () => void) {
      if (ms === 15_000) timers.push(then)
      else original.call(this, ms, then)
    }
    try {
      const refusal = () => Object.assign(new Error('All credentials for model claude-opus-5-5 are cooling down'),
        { name: 'LlmError', code: 'model_cooldown', status: 429, provider: 'claude-sonle161290' })
      const refusedAt = Date.parse('2026-12-17T15:33:00Z')
      h.ctx.emit('session/event', h.session(one.sessionId) as never, { type: 'llm/retry', time: refusedAt, seq: 1,
        data: { turn: 1, step: 1, retry: 1, provider: 'claude-sonle161290', failure: refusal() } } as never)
      h.ctx.emit('agent/error', { agent: h.agents.get(one.sessionId), turn: 1, step: 1, error: refusal() } as never)
      await h.runtime.idle()
      const footer = 'The page as it is now: `compiler-bench view`'
      const line = (look: number, n: number) => `- work: look ${look} line ${n}: ${'x'.repeat(130)}`
      const start = Date.parse('2026-12-17T15:34:00Z')
      for (let look = 0; look < 40; look++) {
        check.log.push(line(look, 0), line(look, 1), footer)
        await at(new Date(start + look * 2 * 60_000 + 1000).toISOString())
      }
      const held = h.runtime.store.get(`wake-held:${one.ticket.id}`) as { lines: string[]; older?: number; footer?: string } | undefined
      expect(held).toBeDefined()
      expect(held!.footer).toBe(footer)
      expect(held!.lines.at(-1)).toBe(line(39, 1))
      expect((held!.older ?? 0) + held!.lines.length).toBe(80)
      expect(held!.older).toBeGreaterThan(0)
      expect(JSON.stringify(held).length).toBeLessThan(8500)
      for (const then of timers.splice(0)) then()
      await h.runtime.idle()
      const time = new Date(start + 90 * 60_000).toISOString()
      await at(time)
      const last = h.runtime.store.tickets.get(one.ticket.id)!.inputs.flatMap(input => input.kind === 'wake' ? [input.text] : []).at(-1)!
      const [head, ...rest] = last.split('\n')
      expect(head).toBe(`The deployment's wake check (executor.wake) found, at ${time}:`)
      expect(rest.at(-1)).toBe(footer)
      expect(rest[0]).toBe(`- ${held!.older} older changes are left out; the page has the state now`)
      expect(rest.slice(1, -1)).toEqual(held!.lines)
      expect(h.runtime.store.get(`wake-held:${one.ticket.id}`)).toBeUndefined()
    } finally { executor.after = original }
  })
  it('does not hold a writer wake\'s slot for a job the worker left to a person', async () => {
    const { writer } = await previewAndWriter()
    await at(minute(4)); await at(minute(7))
    expect(h.subagents.messages).toHaveLength(1)
    h.subagents.settle(writer, false)
    await pause(50)
    expect(h.runtime.executor.activeCount()).toBe(0)
  })
  it('frees a writer wake\'s slot when its writer ends and the writer\'s end wakes the lead', async () => {
    const { one, writer } = await previewAndWriter()
    await at(minute(4))
    h.subagents.settle(writer)
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.status).toBe('running'))
    idle(one.sessionId); await pause(50)
    expect(h.runtime.executor.activeCount()).toBe(0)
  })
  it('takes the next freed slot for a lead line before new launches', async () => {
    expect(await freedSlotGoesTo(() => ['- work: turn 7: page changed'])).toEqual(['first ticket'])
  })
  it('takes the next freed slot for a sender line before new launches', async () => {
    expect(await freedSlotGoesTo(writer => [result(writer)])).toEqual(['first ticket'])
  })
  it('keeps a lead line beside a sender line in the queue for the next freed slot', async () => {
    expect(await freedSlotGoesTo(writer => [result(writer), '- work: the final paused, answer by 16:00 [final_pause.json]'])).toEqual(['first ticket'])
  })
  it('defers a sender line while its ticket runs only in a person\'s extra slot', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    h.runtime.receive(feishu('20', '进展?', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.status).toBe('running'))
    expect([h.agents.get(two.sessionId)?.status, h.runtime.executor.activeCount()]).toEqual(['running', 2])
    check.log.push(result(writer), FOOTER)
    await at(minute(4))
    const told = h.subagents.messages.length
    idle(one.sessionId); await h.runtime.idle(); await pause(30)
    expect([told, h.runtime.executor.activeCount()]).toEqual([0, 1])
  })
  it('tells a writer once when storing the cursor fails after it was told', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    check.log.push(result(writer), FOOTER)
    const set = h.runtime.store.set.bind(h.runtime.store)
    let failed = false
    vi.spyOn(h.runtime.store, 'set').mockImplementation(((key: string, value: never) => {
      if (!failed && String(key).startsWith('wake-cursor:') && h.subagents.messages.length) { failed = true; throw new Error('disk full') }
      return set(key as never, value)
    }) as never)
    await at(minute(4)); await at(minute(7)); await at(minute(10))
    expect([failed, h.subagents.messages.length]).toEqual([true, 1])
  })
  it('keeps a writer it already told across a host restart until the cursor is stored', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    check.log.push(result(writer), FOOTER)
    const set = h.runtime.store.set.bind(h.runtime.store)
    let failed = false
    vi.spyOn(h.runtime.store, 'set').mockImplementation(((key: string, value: never) => {
      if (!failed && String(key).startsWith('wake-cursor:') && h.subagents.messages.length) { failed = true; throw new Error('disk full') }
      return set(key as never, value)
    }) as never)
    await at(minute(4))
    h.runtime.executor.resume(); await h.runtime.pump(); await h.runtime.idle()
    for (const n of [8, 12, 16]) await at(minute(n))
    expect([failed, h.subagents.messages.length]).toEqual([true, 1])
  })
  it('tells a writer a new identical result after the cursor is stored', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    check.log.push(result(writer))
    const set = h.runtime.store.set.bind(h.runtime.store)
    let failed = false
    vi.spyOn(h.runtime.store, 'set').mockImplementation(((key: string, value: never) => {
      if (!failed && String(key).startsWith('wake-cursor:') && h.subagents.messages.length) { failed = true; throw new Error('disk full') }
      return set(key as never, value)
    }) as never)
    await at(minute(4))
    check.log.push(result(writer))
    await at(minute(7)); await at(minute(10))
    const afterRetry = h.subagents.messages.length
    check.log.push(result(writer))
    await at(minute(13)); await at(minute(16))
    expect([failed, afterRetry, h.subagents.messages.length]).toEqual([true, 2, 3])
  })
  it('frees a stopped ticket\'s slot and its deferred sender line for a retry', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const gate = deferred()
    h.subagents.service.sendMessage.mockImplementationOnce(async () => { await gate.promise; return 'message-1' })
    check.log.push(result(writer), FOOTER)
    vi.setSystemTime(Date.parse(minute(4))); h.runtime.effects.kick()
    await vi.waitFor(() => expect(h.subagents.service.sendMessage).toHaveBeenCalled())
    const slots = (h.runtime.executor as unknown as { slots: WorkerSlots }).slots
    expect([slots.used(), slots.launches()]).toEqual([1, 0])
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    try {
      h.runtime.engine.deliveryFailed(one.ticket.id, latestAssignment(ticket())!.id, 'Session busy')
      h.runtime.engine.retryTicket(one.ticket.id)
      await vi.waitFor(() => expect(h.agents.get(one.sessionId)?.status).toBe('running'))
    } finally { gate.resolve(); await h.runtime.idle() }
  })
  it('frees a delivery\'s slot when its message was already taken and starts no turn', async () => {
    wakeOn('', 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    const recorded = h.runtime.engine.inputsDelivered.bind(h.runtime.engine)
    let failed = false
    vi.spyOn(h.runtime.engine, 'inputsDelivered').mockImplementation((...args) => {
      if (args[0] === one.ticket.id && !failed) { failed = true; throw new Error('disk full') }
      return recorded(...args)
    })
    h.runtime.receive(feishu('20', '进展?', { mentions: [], root_id: 'om_1' })); await pause(60)
    expect(h.agents.get(one.sessionId)!.status).toBe('running')
    idle(one.sessionId); await pause(30)
    for (const n of [3, 5, 9]) { await at(minute(n)); await pause(10) }
    const slots = (h.runtime.executor as unknown as { slots: WorkerSlots }).slots
    expect([failed, h.agents.get(one.sessionId)!.status, slots.used()]).toEqual([true, 'idle', 1])
    h.runtime.engine.stopTicket(two.ticket.id); await h.runtime.idle(); await pause(30)
    const three = await h.acceptedTicket(feishu('9', '@bot 修三'))
    await at(minute(12))
    await vi.waitFor(() => expect(h.agents.get(three.sessionId)?.status).toBe('running'))
  })
  it('keeps the look\'s slot while a delivery that came during the look waits to start its worker', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const { listed, prompted } = await gatedLook(one, writer)
    check.log.push(result(writer), FOOTER)
    vi.setSystemTime(Date.parse(minute(4))); h.runtime.effects.kick()
    await vi.waitFor(() => expect(h.subagents.service.listDescendants).toHaveBeenCalled())
    h.runtime.engine.note(one.ticket.id, 'CI passed on the pull request.')
    await pause(); listed.resolve(); await pause(30)
    h.runtime.receive(feishu('5', '@bot 修二')); await pause(30)
    const slots = (h.runtime.executor as unknown as { slots: WorkerSlots }).slots
    const used = slots.used()
    prompted.resolve(); await h.runtime.idle()
    expect(used).toBe(1)
  })
  it('lets another person\'s message start after a sender line was deferred from the first person\'s extra slot', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const three = await h.acceptedTicket(feishu('9', '@bot 修三'))
    await turnEnds(three.sessionId, three.ticket.id, minute(1))
    await h.acceptedTicket(feishu('5', '@bot 修二'))
    h.runtime.receive(feishu('20', '进展?', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.status).toBe('running'))
    check.log.push(result(writer), FOOTER)
    await at(minute(4))
    idle(one.sessionId); await h.runtime.idle(); await pause(30)
    h.runtime.receive(feishu('21', '进展呢?', { mentions: [], root_id: 'om_9' })); await h.runtime.idle(); await pause(30)
    expect(h.agents.get(three.sessionId)!.status).toBe('running')
  })
  it('keeps one worker slot when another ticket\'s input waits during a look and its delivery', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const three = await h.acceptedTicket(feishu('9', '@bot 修三'))
    await turnEnds(three.sessionId, three.ticket.id, minute(1))
    const { listed, prompted } = await gatedLook(one, writer)
    check.log.push(result(writer), FOOTER)
    vi.setSystemTime(Date.parse(minute(4))); h.runtime.effects.kick()
    await vi.waitFor(() => expect(h.subagents.service.listDescendants).toHaveBeenCalled())
    h.runtime.engine.note(one.ticket.id, 'CI passed on the pull request.')
    await pause(); listed.resolve(); await pause(30)
    h.runtime.engine.note(three.ticket.id, 'CI failed on the other pull request.'); await pause(40)
    prompted.resolve(); await h.runtime.idle(); await pause(30)
    expect(h.runtime.executor.activeCount()).toBe(1)
  })
  it('gives a woken writer\'s slot to another ticket once the writer ends', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    check.log.push(result(writer), FOOTER)
    await at(minute(4))
    expect(h.subagents.messages).toHaveLength(1)
    h.subagents.settle(writer, false)
    await vi.waitFor(() => expect(h.runtime.executor.activeCount()).toBe(0))
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    await at(minute(20))
    expect(h.agents.get(two.sessionId)?.status).toBe('running')
  })
  it('leaves a ticket\'s delivery slot held when a wake look finds it already taken', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    h.subagents.forget(writer)
    const prompted = deferred()
    const prompt = h.runtime.sessions.prompt.bind(h.runtime.sessions)
    vi.spyOn(h.runtime.sessions, 'prompt').mockImplementation((async (...args: Parameters<typeof prompt>) => {
      if (args[0] === one.sessionId && !/executor\.wake/.test(args[2])) await prompted.promise
      return prompt(...args)
    }) as never)
    h.runtime.engine.note(one.ticket.id, 'CI passed on the pull request.'); await pause(30)
    const slots = (h.runtime.executor as unknown as { slots: WorkerSlots }).slots
    expect(slots.used()).toBe(1)
    const looks = check.since.length
    check.log.push(result(writer), FOOTER)
    vi.setSystemTime(Date.parse(minute(4))); h.runtime.effects.kick()
    await vi.waitFor(() => expect(check.since.length).toBeGreaterThan(looks)); await pause(30)
    const used = slots.used()
    prompted.resolve(); await h.runtime.idle()
    expect(used).toBe(1)
  })
  it('keeps a deferred sender line across a host restart and tells its writer once', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    check.log.push(result(writer), FOOTER)
    await at(minute(4))
    expect(h.subagents.messages).toHaveLength(0)
    h.runtime.executor.resume(); await h.runtime.pump(); await h.runtime.idle()
    h.runtime.engine.stopTicket(two.ticket.id); await h.runtime.idle()
    for (const n of [8, 12, 16, 20]) await at(minute(n))
    expect(h.subagents.messages).toHaveLength(1)
  })
  it('clears a sender-line waiting mark when its worker hands off to a person', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    await h.acceptedTicket(feishu('5', '@bot 修二'))
    h.runtime.receive(feishu('20', '进展?', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.status).toBe('running'))
    check.log.push(result(writer), FOOTER)
    await at(minute(4))
    const waiting = (h.runtime.executor as unknown as { wakeWaiting: Set<string> }).wakeWaiting
    expect(waiting.has(one.ticket.id)).toBe(true)
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' })
    idle(one.sessionId); await h.runtime.idle()
    await vi.waitFor(() => expect(waiting.has(one.ticket.id)).toBe(false))
    expect(h.runtime.store.tickets.get(one.ticket.id)!.ended).toBeUndefined()
  })
  it('keeps a resumed writer\'s slot after a failed cursor write until the writer ends', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const failed = failCursorOnce()
    check.log.push(result(writer), FOOTER)
    await at(minute(4))
    expect([failed(), h.runtime.store.get(`wake-cursor:${one.ticket.id}`), h.subagents.live(writer), h.agents.get(one.sessionId)!.status,
      h.runtime.executor.activeCount()]).toEqual([true, '0', true, 'idle', 1])
    h.subagents.settle(writer, false); await at(minute(8))
    expect([h.runtime.executor.activeCount(), h.subagents.messages.length]).toEqual([0, 1])
  })
  it('gives a resumed writer\'s failed-cursor slot no other ticket until the writer ends', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    wakeOn('', 0, { maxWorkers: 1 })
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    await turnEnds(two.sessionId, two.ticket.id, minute(1))
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const failed = failCursorOnce()
    check.log.push(result(writer), FOOTER)
    await at(minute(4))
    expect([failed(), h.subagents.live(writer)]).toEqual([true, true])
    h.runtime.engine.note(two.ticket.id, 'other ticket CI'); await h.runtime.idle()
    expect([heard(two.sessionId, 'other ticket CI'), h.agents.get(two.sessionId)!.status]).toEqual([0, 'idle'])
    h.subagents.settle(writer, false); await at(minute(9)); await at(minute(12))
    expect(heard(two.sessionId, 'other ticket CI')).toBe(1)
  })
  for (const end of ['stop', 'handoff'] as const) it(`cancels a sender lookup before delivery after ${end}`, async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
    const writer = cold(one.sessionId)
    await at(minute(1))
    const gate = deferred(), entered = deferred(), service = h.subagents.service
    const original = service.listDescendants.getMockImplementation()!
    service.listDescendants.mockImplementationOnce(async id => { const list = await original(id); entered.resolve(); await gate.promise; return list })
    check.log.push(result(writer), FOOTER)
    vi.setSystemTime(Date.parse(minute(4))); h.runtime.effects.kick(); await entered.promise
    try {
      if (end === 'stop') h.runtime.engine.stopTicket(one.ticket.id)
      else { await h.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Which file?' }); idle(one.sessionId) }
      await waitUntil(() => h.agents.get(one.sessionId)?.status === 'idle' && h.runtime.executor.activeCount() === 0 && service.listDescendants.mock.calls.length >= 2)
      await new Promise<void>(resolve => setImmediate(resolve))
    } finally { gate.resolve() }
    await h.runtime.idle()
    expect([h.subagents.messages.length, h.subagents.live(writer)]).toEqual([0, false])
    if (end === 'handoff') {
      h.runtime.receive(feishu('30', 'continue please', { mentions: [], root_id: 'om_1' })); await at(minute(6)); await at(minute(9))
      expect(h.subagents.messages).toHaveLength(1)
    }
  })
  it('keeps cursor and receipt together when deleting a told receipt fails, so the next identical result is told', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    const failed = failCursorOnce()
    check.log.push(result(writer), FOOTER)
    await at(minute(4))
    expect([failed(), h.runtime.store.get(`wake-cursor:${one.ticket.id}`), h.subagents.messages.length]).toEqual([true, '0', 1])
    const deleteFailed = failDeleteOnce(`wake-told:${one.ticket.id}`)
    await at(minute(7))
    expect(deleteFailed()).toBe(true)
    check.log.push(result(writer))
    await at(minute(11)); await at(minute(15))
    expect([h.runtime.store.get(`wake-cursor:${one.ticket.id}`), h.subagents.messages.length]).toEqual(['3', 2])
  })
  it('still cancels the worker, subagents and jobs on stop when clearing a wake receipt fails', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await at(minute(1))
    const job = h.jobs.run(one.sessionId, 'unit test')
    const failed = failCursorOnce()
    check.log.push(result(writer), FOOTER)
    await at(minute(4))
    expect([failed(), h.subagents.live(writer), h.agents.get(one.sessionId)!.status]).toEqual([true, true, 'running'])
    const deleteFailed = failDeleteOnce(`wake-told:${one.ticket.id}`)
    h.runtime.engine.stopTicket(one.ticket.id)
    await vi.waitFor(() => expect(h.jobs.service.list(one.sessionId).find(item => item.id === job)?.status).toBe('killed'))
    await h.runtime.idle(); await new Promise<void>(resolve => setImmediate(resolve))
    expect(deleteFailed()).toBe(true)
    expect(h.runtime.store.tickets.get(one.ticket.id)!.ended?.by).toBe('human')
    expect([h.agents.get(one.sessionId)!.status, h.subagents.live(writer)]).toEqual(['idle', false])
  })
  for (const end of ['stop', 'handoff'] as const) it(`cancels a cold writer before inbox admission after ${end}`, async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
    const writer = cold(one.sessionId)
    await at(minute(1))
    const service = h.subagents.service, gate = deferred(), entered = deferred()
    const original = service.sendMessage.getMockImplementation()!
    service.sendMessage.mockImplementationOnce(async (...args) => {
      const signal = (args as unknown as [unknown, unknown, unknown, { signal: AbortSignal }])[3].signal
      entered.resolve(); await gate.promise; signal.throwIfAborted()
      return original(...args)
    })
    check.log.push(result(writer), FOOTER)
    vi.setSystemTime(Date.parse(minute(4))); h.runtime.effects.kick(); await entered.promise
    try {
      if (end === 'stop') h.runtime.engine.stopTicket(one.ticket.id)
      else { await h.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Which file?' }); idle(one.sessionId) }
      await waitUntil(() => h.agents.get(one.sessionId)?.status === 'idle' && h.runtime.executor.activeCount() === 0 && service.listDescendants.mock.calls.length >= 2)
      await new Promise<void>(resolve => setImmediate(resolve))
    } finally { gate.resolve() }
    await h.runtime.idle()
    expect([h.subagents.messages.length, h.subagents.live(writer)]).toEqual([0, false])
    if (end === 'handoff') {
      expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('0')
      h.runtime.receive(feishu('30', 'continue please', { mentions: [], root_id: 'om_1' })); await at(minute(6)); await at(minute(9))
      expect(h.subagents.messages).toHaveLength(1)
    }
  })
  it('keeps a first writer\'s result already told when a handoff cancels the second, and retries only the rest', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
    const first = h.subagents.spawn(one.sessionId, 'first'), second = h.subagents.spawn(one.sessionId, 'second')
    for (const writer of [first, second]) {
      h.subagents.remember(writer, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Submitted turn 6.' }] } } })
      h.subagents.settle(writer, false)
    }
    await at(minute(1))
    const service = h.subagents.service, gate = deferred(), entered = deferred()
    const original = service.sendMessage.getMockImplementation()!
    service.sendMessage.mockImplementationOnce((...args) => original(...args))
    service.sendMessage.mockImplementationOnce(async (...args) => {
      const signal = (args as unknown as [unknown, unknown, unknown, { signal: AbortSignal }])[3].signal
      entered.resolve(); await gate.promise; signal.throwIfAborted()
      return original(...args)
    })
    const firstLine = result(first), secondLine = result(second)
    check.log.push(firstLine, secondLine, FOOTER)
    vi.setSystemTime(Date.parse(minute(4))); h.runtime.effects.kick(); await entered.promise
    try {
      await h.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Which file?' }); idle(one.sessionId)
      await waitUntil(() => h.agents.get(one.sessionId)?.status === 'idle' && h.runtime.executor.activeCount() === 0 && !h.subagents.live(first))
      await new Promise<void>(resolve => setImmediate(resolve))
    } finally { gate.resolve() }
    await h.runtime.idle()
    expect([h.subagents.messages.length, h.subagents.live(second), h.runtime.store.get(`wake-cursor:${one.ticket.id}`)]).toEqual([1, false, '0'])
    h.runtime.receive(feishu('30', 'continue please', { mentions: [], root_id: 'om_1' })); await at(minute(6)); await at(minute(9))
    expect(h.subagents.messages.map(({ target, text }) => [target, text.split('\n').slice(1)])).toEqual([
      [first, [firstLine, FOOTER]],
      [second, [secondLine, FOOTER]],
    ])
    expect(h.runtime.store.get(`wake-cursor:${one.ticket.id}`)).toBe('3')
  })
  it('keeps a writer lookup\'s normal slot when its lead goes idle before another ticket\'s CI delivery', async () => {
    wakeOn('', 0, { maxWorkers: 1 })
    const other = await h.acceptedTicket(feishu('5', '@bot 修二'))
    await turnEnds(other.sessionId, other.ticket.id, minute(0))
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await at(minute(1))
    const gate = deferred(), entered = deferred(), service = h.subagents.service
    const original = service.listDescendants.getMockImplementation()!
    service.listDescendants.mockImplementationOnce(async id => { const list = await original(id); entered.resolve(); await gate.promise; return list })
    check.log.push(result(writer), FOOTER)
    vi.setSystemTime(Date.parse(minute(4))); h.runtime.effects.kick(); await entered.promise
    try {
      idle(one.sessionId)
      await waitUntil(() => report(one.ticket.id)?.state === 'waiting')
      h.runtime.engine.note(other.ticket.id, 'other ticket CI'); await h.runtime.effects.idle('delivery')
    } finally { gate.resolve() }
    await h.runtime.idle()
    expect([h.subagents.live(writer), h.agents.get(other.sessionId)!.status, h.runtime.executor.activeCount()]).toEqual([true, 'idle', 1])
    h.subagents.settle(writer, false); await at(minute(8)); await at(minute(11))
    expect(heard(other.sessionId, 'other ticket CI')).toBe(1)
  })
  for (const ends of [false, true]) it(`rechecks a writer lookup's slot when a direct turn ends during it: ${ends}`, async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    wakeOn('', 0, { maxWorkers: 1 })
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const agent = h.agents.get(one.sessionId)!
    agent.status = 'running'
    h.ctx.emit('agent/status', { agent, status: 'running' } as never)
    h.ctx.emit('agent/inbox/claimed', { agent, message: { id: 'typed', role: 'user', content: [], source: { kind: 'user' } }, turn: 2 } as never)
    expect(h.runtime.executor.activeCount()).toBe(2)
    const gate = deferred(), entered = deferred(), service = h.subagents.service
    const list = service.listDescendants.getMockImplementation()!
    service.listDescendants.mockImplementationOnce(async id => { const rows = await list(id); entered.resolve(); await gate.promise; return rows })
    check.log.push(result(writer)); vi.setSystemTime(Date.parse(minute(3))); h.runtime.effects.kick(); await entered.promise
    try {
      if (ends) { idle(one.sessionId); await waitUntil(() => h.runtime.executor.activeCount() === 1 && agent.status === 'idle') }
    } finally { gate.resolve() }
    await h.runtime.idle()
    expect([h.agents.get(two.sessionId)?.status, h.subagents.live(writer), h.runtime.executor.activeCount()]).toEqual(['running', !ends, ends ? 1 : 2])
    h.runtime.engine.stopTicket(two.ticket.id); await at(minute(7)); await at(minute(10))
    expect(h.subagents.messages.map(v => v.target)).toEqual([writer])
  })
  it('defers a writer whose direct turn ends while DSH delays cold admission', async () => {
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const writer = cold(one.sessionId)
    await turnEnds(one.sessionId, one.ticket.id, minute(0))
    wakeOn('', 0, { maxWorkers: 1 })
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    wakeOn(WAKE, 0, { maxWorkers: 1 })
    const agent = h.agents.get(one.sessionId)!
    agent.status = 'running'
    h.ctx.emit('agent/status', { agent, status: 'running' } as never)
    h.ctx.emit('agent/inbox/claimed', { agent, message: { id: 'typed', role: 'user', content: [], source: { kind: 'user' } }, turn: 2 } as never)
    const gate = deferred(), entered = deferred(), service = h.subagents.service
    const send = service.sendMessage.getMockImplementation()!
    service.sendMessage.mockImplementationOnce(async (...args) => {
      const signal = (args as unknown as [unknown, unknown, unknown, { signal: AbortSignal }])[3].signal
      entered.resolve(); await gate.promise; signal.throwIfAborted()
      return send(...args)
    })
    const cursor = h.runtime.store.get(`wake-cursor:${one.ticket.id}`)
    check.log.push(result(writer)); vi.setSystemTime(Date.parse(minute(3))); h.runtime.effects.kick(); await entered.promise
    try {
      idle(one.sessionId)
      await waitUntil(() => h.runtime.executor.activeCount() === 1 && agent.status === 'idle')
    } finally { gate.resolve() }
    await h.runtime.idle()
    expect([h.agents.get(two.sessionId)?.status, h.subagents.live(writer), h.subagents.messages.length,
      h.runtime.store.get(`wake-cursor:${one.ticket.id}`), wakes(one.sessionId)]).toEqual(['running', false, 0, cursor, []])
    h.runtime.engine.stopTicket(two.ticket.id); await at(minute(7)); await at(minute(10))
    expect([h.subagents.messages.map(v => v.target), h.runtime.store.get(`wake-cursor:${one.ticket.id}`)]).toEqual([[writer], '1'])
  })
})
describe('what a worker read', () => {
  const later = () => new Promise(resolve => setTimeout(resolve, 5))
  /** A ticket its worker completed, and a person's thanks on its thread, which resumes it once received. */
  async function completed() {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done' }); await h.runtime.idle()
    idle(one.sessionId)
    await later()
    return { one, thanks: feishu('2', '@bot 谢谢', { root_id: 'om_1' }), ticket: () => h.runtime.store.tickets.get(one.ticket.id)! }
  }
  /** Deliveries to a Session of a message with `text` fail until the returned function lets them through. */
  function failing(sessionId: string, text: string) {
    const agent = h.agents.get(sessionId)!, steer = agent.steer.getMockImplementation()!
    let fail = true
    agent.steer.mockImplementation(message => {
      if (fail && message.content.some(block => block.type === 'text' && block.text.includes(text))) throw new Error('Session busy')
      steer(message)
    })
    return () => { fail = false }
  }
  /** Runs `then` after the delivery retry, two seconds on; the clock moves on only by `vi.setSystemTime`. */
  async function retried(then: () => Promise<void>) {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2000 })
    try { await h.runtime.pump(); await h.runtime.idle(); await then(); await h.runtime.pump(); await h.runtime.idle() }
    finally { vi.useRealTimers() }
  }
  it('sends to Eval a message that woke a ticket and that a retry delivered after a progress report, at a dropped report', async () => {
    const { one, thanks, ticket } = await completed()
    const pass = failing(one.sessionId, '谢谢')
    h.runtime.receive(thanks); await h.runtime.idle()
    expect(ticket().delivery).toBeDefined()
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'progress', summary: 'Looking' })
    pass()
    // The retry steers the message in while the worker writes that nothing is left, and no step takes it before.
    await retried(async () => {
      expect(ticket().undelivered).toEqual([])
      await h.runTool(one.sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Nothing to do' })
    })
    expect(h.candidates()).toContain(thanks.id)
  })
  it('counts a delivered message as read only once its step took it into the Session, not when a cut-off step claimed it', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const more = feishu('2', '再改一下', { mentions: [], root_id: 'om_1' })
    h.runtime.receive(more); await h.runtime.idle()
    const input = () => h.runtime.store.tickets.get(one.ticket.id)!.inputs.find(item => item.kind === 'trigger' && item.triggerId === more.id) as
      { readAt?: string | null }
    await vi.waitFor(() => expect(input().readAt).toBe(null))
    // A step claims it and is cut off before the Session took it, as a cancel in its pre-step does, which drops the message.
    h.claim(one.sessionId); await h.runtime.idle(); await later()
    expect(input().readAt).toBe(null)
  })
  it('keeps a note waiting in a worker\'s Session across an in-process restart, for the next Assignment\'s first step', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.engine.note(one.ticket.id, 'Ticket B changes the same page.'); await h.runtime.idle()
    const copies = () => h.deliveries.mock.calls.filter(([call]) => call.sessionId === one.sessionId && call.text.includes('Ticket B changes the same page.'))
    await vi.waitFor(() => expect(copies()).toHaveLength(1))
    const claimed: string[] = []
    h.ctx.on('agent/inbox/claimed', ({ message }) => { claimed.push(message.id) })
    // The restart cancels the worker's turn and keeps its inbox, where the note waits.
    h.runtime.executor.resume()
    await vi.waitFor(() => expect(claimed).toContain(copies()[0]![0].id))
    expect(copies()).toHaveLength(1)
  })
  it('delivers once a message a crash left waiting in a worker\'s Session, which the restart puts back for the next Assignment', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.receive(feishu('2', '再改一下', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
    const copies = () => h.deliveries.mock.calls.filter(([call]) => call.sessionId === one.sessionId && call.text.includes('再改一下'))
    await vi.waitFor(() => expect(copies()).toHaveLength(1))
    // The process dies: the worker's agent is not loaded when the restart runs, and its inbox, which holds the message,
    // persists for the launch that loads it.
    const agent = h.agents.get(one.sessionId)!
    h.agents.delete(one.sessionId); agent.status = 'idle'
    h.controller.resolveAgent.mockImplementation(async (id: string) => { if (id === one.sessionId) h.agents.set(id, agent); return h.resolveDefault(id) })
    const waiting: string[][] = [], launch = agent.followup.getMockImplementation()!
    agent.followup.mockImplementation(message => { waiting.push([...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(item => item.id)); launch(message) })
    h.runtime.executor.resume()
    await vi.waitFor(() => expect(copies()).toHaveLength(2))
    // The launch's message found no copy of it waiting, which its step would take beside the copy delivered after.
    expect(waiting[0]).not.toContain(copies()[0]![0].id)
  })
  it('gives the Assignment an in-process restart starts a message a cut-off step had claimed, once', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    h.runtime.receive(feishu('2', '再改一下', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
    const sent = () => h.deliveries.mock.calls.filter(([call]) => call.sessionId === one.sessionId && call.text.includes('再改一下')).length
    await vi.waitFor(() => expect(sent()).toBe(1))
    // A step claims it and the restart cuts the step off before the Session took it, which drops it.
    h.claim(one.sessionId)
    h.runtime.executor.resume()
    await vi.waitFor(() => expect(sent()).toBe(2))
    await h.runtime.idle(); await later()
    expect(sent()).toBe(2)
  })
  it('counts a message that woke a ticket as read by a later dropped report once a step of its worker took it', async () => {
    const { one, thanks } = await completed()
    // The resumed Assignment's message wakes the worker; its next step takes the note that it resumed and the message.
    h.runtime.receive(thanks); await h.runtime.idle()
    h.step(one.sessionId)
    await later()
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Nothing to do' })
    await h.runtime.pump(); await h.runtime.idle()
    expect(h.candidates()).not.toContain(thanks.id)
  })
  it('counts a message a retry delivered to its idle worker as read by the report of the turn it woke', async () => {
    const { one, thanks, ticket } = await completed()
    const pass = failing(one.sessionId, '谢谢')
    h.runtime.receive(thanks); await h.runtime.idle()
    idle(one.sessionId)
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
    pass()
    // The retry wakes the worker, whose first step takes the message.
    await retried(async () => {
      expect(h.agents.get(one.sessionId)!.status).toBe('running')
      vi.setSystemTime(Date.now() + 1000)
      await h.runTool(one.sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Nothing to do' })
    })
    expect(h.candidates()).not.toContain(thanks.id)
  })
  it('sends to Eval at a merge a message that reached the worker after its last step, which no step took before its turn ended', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    h.runtime.engine.bindThread(one.ticket.id, { source: 'github', id: '7' }, true)
    await h.runTool(one.sessionId, 'orchestrator_report', { state: 'ready', summary: 'PR ready' }); await h.runtime.idle()
    // A person's thanks reaches the worker after the step of its report, and its turn ends with no step taking it.
    await later()
    const thanks = feishu('2', '@bot 谢谢', { root_id: 'om_1' })
    h.runtime.receive(thanks); await h.runtime.idle()
    idle(one.sessionId)
    await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
    await later()
    h.runtime.engine.threadClosed({ source: 'github', id: '7' }, 'merged', new Date().toISOString())
    await h.runtime.pump(); await h.runtime.idle()
    expect(ticket().ended).toMatchObject({ outcome: 'merged' })
    expect(h.candidates()).toContain(thanks.id)
  })
})
it('reports nothing for a worker whose turn ends while it waits out the backoff of a passing failure', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const agent = h.agents.get(one.sessionId)!
  const relayed = h.relays(h.runtime.masterId).length
  h.ctx.emit('agent/error', { agent, turn: 1, step: 1, error: Object.assign(new Error('Service Unavailable'), { status: 503 }) } as never)
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  await h.runtime.idle()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report).toBeUndefined()
  expect(h.relays(h.runtime.masterId)).toHaveLength(relayed)
})
it('wakes an idle worker for a status request in the slot kept for a person, while every other slot is taken', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  // Its worker ended its turn without a report, so it waits.
  h.agents.get(one.sessionId)!.status = 'idle'
  h.ctx.emit('agent/status', { agent: h.agents.get(one.sessionId), status: 'idle' } as never)
  await vi.waitFor(() => expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report?.state).toBe('waiting'))
  const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
  expect(h.agents.get(two.sessionId)!.status).toBe('running')
  expect(h.runtime.engine.requestStatus(one.ticket.id)).toBe(true); await h.runtime.idle()
  expect(h.runtime.store.tickets.get(one.ticket.id)!.undelivered).toEqual([])
  expect(h.agents.get(one.sessionId)!.status).toBe('running')
})
it('tells a passing failure of the provider or the network from one that a later try would meet again', () => {
  for (const error of [Object.assign(new Error('x'), { status: 503 }),
    Object.assign(new Error('connect'), { code: 'ECONNRESET' }), new TypeError('fetch failed'), new Error('getaddrinfo EAI_AGAIN api.example.com'),
    Object.assign(new Error('Request timed out.'), { code: 'TIMEOUT' }), Object.assign(new Error('terminated'), { code: 'TRANSPORT' }),
    Object.assign(new Error('empty'), { code: 'EMPTY_RESPONSE' })]) {
    expect(transient(error)).toBe(true)
  }
  // A 401 or a credential that cannot be used does not come back by waiting: it is no passing failure, and it is no hold either.
  for (const error of [Object.assign(new Error('x'), { status: 400 }), Object.assign(new Error('x'), { status: 401 }), new Error('context too long'),
    'LlmError: offline', Object.assign(new Error('invalid api key'), { code: 'INVALID_CREDENTIAL' })]) {
    expect(transient(error)).toBe(false)
  }
  // A 429 that no route holds keeps its passing retries, as it had before holds existed.
  expect(transient(Object.assign(new Error('x'), { status: 429 }))).toBe(true)
  expect(transient(new Error('429 Too Many Requests'))).toBe(true)
  // A cooldown a route holds is no retry: the route waits for the next check instead.
  expect(transient(new Error('model_cooldown: the Claude credential is cooling down'))).toBe(false)
})
it('reports a worker waiting when its turn ends after a person answered its blocked report', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  await h.runTool(one.sessionId, 'orchestrator_report', { state: 'blocked', summary: 'Which color?' })
  // The person answers later than the report.
  await new Promise(resolve => setTimeout(resolve, 5))
  h.runtime.receive(feishu('2', '蓝色', { mentions: [], root_id: 'om_1' })); await h.runtime.idle()
  const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
  expect(waitsForPerson(ticket())).toBe(false)
  h.agents.get(one.sessionId)!.status = 'idle'
  h.ctx.emit('agent/status', { agent: h.agents.get(one.sessionId), status: 'idle' } as never)
  await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
})

it('resumes an ended ticket a person wrote to during a pause once it lifts, under the Policy then', async () => {
  const pass = async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6000 })
    try { await h.runtime.pump(); await h.runtime.idle() } finally { vi.useRealTimers() }
  }
  const ended = async (id: string) => {
    const { ticket, sessionId } = await h.acceptedTicket(feishu(id, `@bot 修${id}`, { root_id: `om_${id}` }))
    await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
    return ticket.id
  }
  const first = await ended('1'), second = await ended('3')
  const followUp = async (id: string, root: string) => {
    await h.runtime.settings.pause(true, 'panel')
    h.runtime.receive(feishu(id, '再改一下', { mentions: [], root_id: root })); await h.runtime.idle()
  }
  // While processing is paused, the message waits on the ended ticket; the first pass after the pause resumes it.
  await followUp('2', 'om_1')
  expect(h.runtime.store.tickets.get(first)).toMatchObject({ ended: expect.anything(), undelivered: [expect.any(String)] })
  await h.runtime.settings.pause(false, 'panel'); await pass()
  expect(h.runtime.store.tickets.get(first)).toMatchObject({ assignments: [expect.anything(), expect.objectContaining({ state: 'running' })] })
  expect(h.runtime.store.tickets.get(first)).not.toHaveProperty('ended')
  // A Mandate the Policy no longer holds when the pause lifts does not resume: its sender left the list meanwhile.
  await followUp('4', 'om_3')
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: { ...settings.policy.sources, feishu: { ...settings.policy.sources.feishu!, allowed: [] } } } })
  await h.runtime.settings.pause(false, 'panel'); await pass()
  expect(h.runtime.store.tickets.get(second)).toMatchObject({ ended: expect.anything(), undelivered: [] })
})

it('ends a worker\'s turn only when the stop that ended its Assignment commits', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const worker = h.agents.get(one.sessionId)! as unknown as { cancel: ReturnType<typeof vi.fn> }
  expect(() => h.runtime.store.atomic(() => { h.runtime.engine.stopTicket(one.ticket.id); throw new Error('rolled back') })).toThrow('rolled back')
  expect(worker.cancel).not.toHaveBeenCalled()
  expect(h.runtime.store.tickets.get(one.ticket.id)!.ended).toBeUndefined()
  h.runtime.engine.stopTicket(one.ticket.id)
  expect(worker.cancel).toHaveBeenCalledOnce()
})

describe('worker slots at the limits (#869)', () => {
  const configure = () => {
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, wake: '', wakeMinutes: 0, maxWorkers: 1 } })
  }
  const table = () => (h.runtime.executor as unknown as { slots: WorkerSlots }).slots
  const person = (id: string, root: string, text = '进展?') => {
    h.runtime.receive(feishu(id, text, { mentions: [], root_id: root }))
  }
  const turnEnds = async (sessionId: string, ticketId: string) => {
    idle(sessionId)
    await vi.waitFor(() => expect(latestAssignment(h.runtime.store.tickets.get(ticketId)!)?.report?.state).toBe('waiting'))
    await h.runtime.idle()
  }
  const typed = (sessionId: string) => {
    const agent = h.agents.get(sessionId)!
    agent.status = 'running'
    h.ctx.emit('agent/status', { agent, status: 'running' } as never)
    h.ctx.emit('agent/inbox/claimed', { agent, message: { id: 'typed', role: 'user', content: [], source: { kind: 'user' } }, turn: 2 } as never)
  }
  const pause = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms))
  const deliveries = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)

  it('delivers a person\'s message ahead of a CI note queued before it', async () => {
    configure()
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    await turnEnds(one.sessionId, one.ticket.id)
    await h.runtime.settings.pause(true, 'panel')
    h.runtime.engine.note(one.ticket.id, 'CI passed on the pull request.')
    person('20', 'om_1', '进展?')
    h.deliveries.mockClear()
    await h.runtime.settings.pause(false, 'panel')
    await h.runtime.idle()
    await vi.waitFor(() => expect(deliveries(one.sessionId)).toHaveLength(2))
    expect(deliveries(one.sessionId).map(call => call.text)).toEqual([
      expect.stringContaining('进展?'),
      expect.stringContaining('CI passed on the pull request.'),
    ])
  })
  it('drops an unloaded worker\'s turn when slots are next reconciled', async () => {
    configure()
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    const slots = table()
    expect(slots.turn(one.ticket.id)).toBe(true)
    h.agents.delete(one.sessionId)
    expect(slots.turn(one.ticket.id)).toBe(false)
    expect(slots.launches()).toBeGreaterThan(0)
    expect(h.agents.get(two.sessionId)).toBeUndefined()
  })
  it('releases a worker\'s slot as soon as DSH disposes its Session', async () => {
    configure()
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const slots = table() as unknown as { holds: Map<string, unknown>; turns: Set<string> }
    expect(slots.turns.has(one.ticket.id)).toBe(true)
    const agent = h.agents.get(one.sessionId)!
    h.agents.delete(one.sessionId)
    h.ctx.emit('agent/disposed', { agent } as never)
    expect([slots.holds.has(one.ticket.id), slots.turns.has(one.ticket.id)]).toEqual([false, false])
  })
  it('records a turn a person types into a full Session without giving it a slot', async () => {
    configure()
    const one = await h.acceptedTicket(feishu('1', '@bot 修一')); await turnEnds(one.sessionId, one.ticket.id)
    const three = await h.acceptedTicket(feishu('9', '@bot 修三')); await turnEnds(three.sessionId, three.ticket.id)
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    person('20', 'om_1'); await h.runtime.idle()
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)?.status).toBe('running'))
    expect([table().slotOf(one.ticket.id), table().slotOf(two.ticket.id)]).toEqual(['extra', 'normal'])
    typed(three.sessionId)
    expect([table().turn(three.ticket.id), table().slotOf(three.ticket.id), h.runtime.executor.activeCount()]).toEqual([true, undefined, 3])
  })
  it('keeps a CI note queued beside a person\'s message out of the person\'s extra slot', async () => {
    configure()
    const one = await h.acceptedTicket(feishu('1', '@bot 修一')); await turnEnds(one.sessionId, one.ticket.id)
    await h.acceptedTicket(feishu('5', '@bot 修二'))
    await h.runtime.settings.pause(true, 'panel')
    h.runtime.engine.note(one.ticket.id, 'CI passed on the pull request.')
    person('20', 'om_1', '进展?')
    h.deliveries.mockClear()
    await h.runtime.settings.pause(false, 'panel'); await h.runtime.idle()
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)?.status).toBe('running'))
    await pause(40)
    expect(table().extraOnly(one.ticket.id)).toBe(true)
    expect(deliveries(one.sessionId).filter(call => call.text.includes('CI passed'))).toHaveLength(0)
    expect(h.runtime.store.tickets.get(one.ticket.id)!.undelivered).toHaveLength(1)
  })
  it('releases a person\'s extra slot when a host restart interrupts its turn', async () => {
    configure()
    const one = await h.acceptedTicket(feishu('1', '@bot 修一')); await turnEnds(one.sessionId, one.ticket.id)
    await h.acceptedTicket(feishu('5', '@bot 修二'))
    person('20', 'om_1'); await h.runtime.idle()
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)?.status).toBe('running'))
    expect(table().extraOnly(one.ticket.id)).toBe(true)
    h.runtime.executor.resume()
    const internal = table() as unknown as { holds: Map<string, { slot: string }>; turns: Set<string> }
    expect([internal.holds.get(one.ticket.id)?.slot ?? null, internal.turns.has(one.ticket.id)]).toEqual([null, false])
    expect(table().extraOnly(one.ticket.id)).toBe(false)
  })
  it('does not start a slotless running worker\'s delayed CI turn once it has gone idle with no normal slot', async () => {
    configure()
    const one = await h.acceptedTicket(feishu('1', '@bot 修一')); await turnEnds(one.sessionId, one.ticket.id)
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    typed(one.sessionId)
    expect(h.runtime.executor.activeCount()).toBe(2)
    const gate = deferred(), entered = deferred()
    h.controller.resolveAgent.mockImplementationOnce(async id => { entered.resolve(); await gate.promise; return h.resolveDefault(id) })
    h.runtime.engine.note(one.ticket.id, 'CI after typed'); await entered.promise
    try {
      idle(one.sessionId)
      await waitUntil(() => h.runtime.executor.activeCount() === 1 && h.agents.get(one.sessionId)!.status === 'idle')
    } finally { gate.resolve() }
    await h.runtime.idle()
    expect([h.agents.get(one.sessionId)!.status, h.agents.get(two.sessionId)!.status,
      deliveries(one.sessionId).filter(call => call.text.includes('CI after typed')).length]).toEqual(['idle', 'running', 0])
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6000 })
    try { h.runtime.engine.stopTicket(two.ticket.id); await h.runtime.pump(); await h.runtime.idle() } finally { vi.useRealTimers() }
    expect(deliveries(one.sessionId).filter(call => call.text.includes('CI after typed'))).toHaveLength(1)
  })
})
describe('the Executor\'s parts', () => {
  it('holds one worker slot per ticket that runs or starts, and lets launches take the slots no worker or wake holds', () => {
    const slots = new WorkerSlots(() => 3)
    slots.holdTurn('t1')
    slots.reserve('t2', 'launch')
    const look = slots.reserve('t3', 'wake')
    const shared = slots.reserve('t3', 'wake')
    expect(slots.used()).toBe(3)
    // launches() excludes 'launch' reservations because the launch queue tracks active launches separately.
    expect(slots.launches()).toBe(1)
    expect(() => slots.reserve('t4', 'wake')).toThrow(Later)
    slots.release(look)
    expect(slots.used()).toBe(3)
    slots.release(shared)
    expect(slots.used()).toBe(2)
    slots.reserve('t4', 'launch')
    expect(slots.used()).toBe(3)
  })
  it('wakes a worker for a person\'s message in the one slot beyond the limit, and ahead of launches once a slot frees up', () => {
    const slots = new WorkerSlots(() => 3)
    for (const ticketId of ['t1', 't2', 't3']) slots.holdTurn(ticketId)
    expect(() => slots.reserve('t4', 'launch')).toThrow(Later)
    expect(() => slots.reserve('t4', 'wake')).toThrow(Later)
    slots.reserve('t5', 'person')
    expect(slots.used()).toBe(4)
    // A person's extra slot is not a normal slot for a writer wake.
    expect(slots.reservedNormal('t5')).toBe(false)
    expect(slots.extraOnly('t5')).toBe(true)
    expect(() => slots.reserve('t5', 'wake')).toThrow(Later)
    expect(() => slots.reserve('t5', 'launch')).toThrow(Later)
    expect(slots.launches()).toBeLessThanOrEqual(0)
    // No second person's wake fits beyond the limit; once a worker ends, it does, while a launch still waits.
    expect(() => slots.reserve('t6', 'person')).toThrow(Later)
    slots.releaseTurn('t1')
    expect(() => slots.reserve('t7', 'launch')).toThrow(Later)
    slots.reserve('t6', 'person')
    expect(slots.used()).toBe(4)
  })
  it('releases only the lease its operation owns, so a stale release cannot free another operation\'s reservation', () => {
    const slots = new WorkerSlots(() => 1)
    const first = slots.reserve('t1', 'wake')
    const second = slots.reserve('t1', 'wake')
    expect(slots.used()).toBe(1)
    slots.release(first)
    slots.release(first)
    expect(slots.used()).toBe(1)
    slots.release(second)
    expect(slots.used()).toBe(0)
    const later = slots.reserve('t2', 'wake')
    slots.release(first)
    expect(slots.used()).toBe(1)
    slots.release(later)
    expect(slots.used()).toBe(0)
  })
  it('keeps a person\'s extra slot from standing in for a normal wake or launch reservation', () => {
    const slots = new WorkerSlots(() => 1)
    slots.holdTurn('t1')
    const extra = slots.reserve('t2', 'person')
    expect(slots.extraOnly('t2')).toBe(true)
    expect(() => slots.reserve('t2', 'wake')).toThrow(Later)
    expect(() => slots.reserve('t2', 'launch')).toThrow(Later)
    expect(() => slots.share('t2', 'wake')).toThrow(Later)
    expect(() => slots.share('t2', 'launch')).toThrow(Later)
    slots.release(extra)
    expect(slots.used()).toBe(1)
  })
  it('records a turn that starts without a normal slot, without giving it one', () => {
    const slots = new WorkerSlots(() => 1)
    expect(slots.holdTurn('t1')).toBeDefined()
    expect(slots.holdTurn('t2')).toBeUndefined()
    expect([slots.turn('t1'), slots.turn('t2'), slots.slotOf('t2'), slots.used()]).toEqual([true, true, undefined, 1])
    slots.releaseTurn('t1')
    expect([slots.turn('t1'), slots.turn('t2'), slots.slotOf('t2')]).toEqual([false, true, undefined])
    slots.releaseTurn('t2')
    expect(slots.turn('t2')).toBe(false)
  })
  it('moves an extra hold to a normal slot as soon as one is free', () => {
    const slots = new WorkerSlots(() => 1)
    slots.holdTurn('t1')
    slots.reserve('t2', 'person')
    expect(slots.extraOnly('t2')).toBe(true)
    slots.releaseTurn('t1')
    expect(slots.slotOf('t2')).toBe('normal')
    expect(() => slots.reserve('t2', 'wake')).not.toThrow(Later)
  })
  it('words an assignment, and the limits an inferred mandate sets, from the ticket alone', () => {
    const settings = SettingsSchema.parse({ policy: { rules: [{ id: 'copy', name: 'Copy fixes', enabled: true,
      instruction: 'Fix typos only.' }] } })
    const ticket = { id: 'ticket-0123456789abcdef', origin: { triggerId: 'tr1', triggerIds: [] },
      mandate: { strength: 'inferred', policyVersion: 'v1', basis: { rules: ['copy'] }, actor: { source: 'github', id: 'alice' },
        scope: '' } } as unknown as Ticket
    const execution = ticketExecution(ticket, { kind: 'accept', title: 'Fix', scope: 'the typo', reason: 'r', name: 'fix-typo' } as never,
      settings, '/state')
    expect(execution).toEqual(expect.objectContaining({ name: 'fix-typo-ticket-01234' }))
    expect(execution).not.toHaveProperty('session')
    // The source Trigger goes with the assignment, so the text does not point at it.
    expect(execution.assignment).toContain('Scope: the typo.')
    expect(execution.assignment).not.toContain('trigger/tr1')
    expect(ticketExecution({ ...ticket, mandate: { ...ticket.mandate, strength: 'explicit' } } as Ticket,
      { kind: 'accept', title: 'Fix', scope: 'Fix', reason: 'r', name: 'fix-login', note: 'the login page' } as never, settings, '/state').assignment)
      .toBe('Routing note (not the source request): the login page')
    // The worker's system prompt holds the limits an inferred Mandate sets, so the assignment does not repeat them.
    expect(execution.assignment).not.toContain(mandateInstructions(ticket.mandate))
    expect(execution.assignment).toContain('- Copy fixes (copy): Fix typos only.')
    expect(mandateInstructions({ strength: 'explicit' })).toBe('')
  })
  it('renders each kind of Input as its worker reads it, inline, and no reopen Input', () => {
    const asked = { id: 'tr1', source: 'feishu', threads: [{ source: 'feishu', id: 'oc:om_1' }], actor: { source: 'feishu', id: 'ou_a' }, human: true,
      at: '2026-09-01T00:00:00Z', text: 'Which page?', meta: {} } as Trigger
    const reply = { ...asked, id: 'tr2', text: 'The login page. '.repeat(50) }
    const card = triggerMessage(reply, { source_url: 'https://x' }, 'see the log', asked)
    expect(card).toEqual({ trigger_id: 'tr2', from: 'ou_a', thread: 'feishu:oc:om_1', at: '2026-09-01T00:00:00Z', text: expect.stringMatching(/^The login page\./),
      chars: reply.text.length, read: 'trigger/tr2', source_url: 'https://x', routing_note: 'see the log', replies_to: { trigger_id: 'tr1', preview: 'Which page?' } })
    expect(card.text).toHaveLength(601)
    expect(triggerMessage(asked, {})).toEqual({ trigger_id: 'tr1', from: 'ou_a', thread: 'feishu:oc:om_1', at: asked.at, text: 'Which page?' })
    expect(JSON.parse(inputMessage({ id: 'i1', kind: 'trigger', triggerId: 'tr2', at: '' }, card)!)).toEqual(card)
    expect(JSON.parse(inputMessage({ id: 'i1', kind: 'trigger', triggerId: 'gone', at: '' })!)).toEqual({ trigger_id: 'gone', read: 'trigger/gone' })
    expect(inputMessage({ id: 'i2', kind: 'text', at: '', text: 'Please also update the docs' })).toBe('Please also update the docs')
    // A Policy change says what it means for the ticket, without version hashes.
    const changed = inputMessage({ id: 'i3', kind: 'policy-changed', at: '', from: 'v1', to: 'v2', effect: { requesterAllowed: false,
      requester: { source: 'github', id: 'ci-bot' },
      rules: [{ id: 'copy', name: 'Copy fixes', change: 'changed', instruction: 'Fix typos only.' }, { id: 'visual', name: 'Visual', change: 'disabled' }] } })!
    expect(changed).toContain('Rule Copy fixes (copy), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: Fix typos only.')
    expect(changed).toContain('Rule Visual (visual), which this ticket was accepted under, no longer applies')
    // The sender is named, a bot as a person.
    expect(changed).toContain('The sender this ticket is for, ci-bot on github, may no longer start work here')
    expect(changed).not.toContain('person')
    expect(changed).not.toContain('v2')
    const mode = inputMessage({ id: 'i6', kind: 'policy-changed', at: '', from: 'v1', to: 'v2', effect: { proactive: false } })!
    expect(mode).toContain('Work inferred from a rule is no longer accepted, as the accept mode is no longer auto')
    expect(mode).not.toContain('sender')
    expect(inputMessage({ id: 'i5', kind: 'resumed', at: '', triggerId: 'tr2' })).not.toContain('tr2')
    expect(inputMessage({ id: 'i4', kind: 'reopen', at: '' } as never)).toBeUndefined()
  })
  it('relays a worker\'s question, result or answer to the main Session, and keeps its progress internal', () => {
    const ticket = { id: 't1', title: 'Fix', updatedAt: '2026-09-01T00:00:00Z', attention: { id: 'a1', question: 'Which color?' }, assignments: [], inputs: [],
      mandate: { strength: 'explicit' }, origin: { triggerId: 'tr1' } } as unknown as Ticket
    expect(reportRelay(ticket, { state: 'progress', summary: 'halfway' })).toBeUndefined()
    expect(reportRelay(ticket, { state: 'blocked', summary: 'need input', question: 'Which color?' }))
      .toMatchObject({ id: 'attention:t1:a1', text: expect.stringContaining('"kind":"worker_attention"') })
    const ready = reportRelay({ ...ticket, attention: undefined } as unknown as Ticket, { state: 'ready', summary: 'Done',
      answers: 'tr9' })!
    expect(ready.id).toMatch(/^report:/)
    expect(JSON.parse(ready.text)).toMatchObject({ kind: 'worker_report', ticket: { ticket_id: 't1' }, trigger_id: 'tr1', state: 'ready', answer_to: 'tr9', summary: 'Done' })
    for (const state of ['ready', 'blocked', 'failed', 'dropped'] as const) {
      const at = `2026-09-01T00:00:0${['ready', 'blocked', 'failed', 'dropped'].indexOf(state)}Z`
      const reported = {
        ...ticket,
        attention: undefined,
        assignments: [{ report: { state, summary: `${state} report`, at } }],
      } as unknown as Ticket
      const relayed = reportRelay(reported, { state, summary: `${state} report` })
      // A dropped ticket ends without a message: the orchestrator hears of it, but no fallback result is published.
      expect(relayed?.id).toMatch(/^report:/)
      expect(relayed?.result).toEqual(state === 'dropped' ? undefined : { ticketId: 't1', reportAt: at, state, summary: `${state} report` })
    }
    const longest = Array.from({ length: IM_WORDS + 20 }, () => 'evidence').join(' ')
    expect(wordCount(fallbackResultText({ state: 'failed', summary: longest }, 'feishu'))).toBeLessThanOrEqual(IM_WORDS)
    const markdown = `## Verification\n\n- ${longest}\n\nFINAL_SENTINEL`
    expect(fallbackResultText({ state: 'ready', summary: markdown }, 'github')).toBe(`Ready. ${markdown}`)
    // A turn that went quiet has no lead, and its own words are bounded on Feishu, which refuses a longer reply outright;
    // a settlement it refuses is retried without end, so this bound is what keeps a quiet turn's report from failing.
    const quiet = Array.from({ length: IM_WORDS + 20 }, () => 'evidence').join(' ')
    expect(boundedResultText({ state: 'waiting', summary: 'PR #7 is open.' }, 'github')).toBe('PR #7 is open.')
    expect(wordCount(boundedResultText({ state: 'waiting', summary: quiet }, 'feishu'))).toBeLessThanOrEqual(IM_WORDS)
    expect(boundedResultText({ state: 'waiting', summary: quiet }, 'feishu')).toMatch(/^evidence evidence /)
    expect(() => checkedImText(quiet)).toThrow(/maximum is 100/)
    // A failed prepare command's output, as sonle5/deepseek-harness#31 posted it, becomes a few lines without its progress redraws.
    const progress = Array.from({ length: 60 }, (_, index) => `Updating files:  ${index + 30}% (${index * 300}/22949)`).join('\r')
    const errors = Array.from({ length: 40 }, (_, index) => `error: unable to create file scripts/file-${index}.ts: No space left on device`)
    const output = `Error: The prepare command failed: Preparing worktree (detached HEAD 4b399c39a6)\n${progress}\r${errors.join('\n')}\n`
      + 'fatal: cannot create directory at \'scripts/snapshots\': No space left on device'
    const posted = fallbackResultText({ state: 'failed', summary: output }, 'github')
    expect(posted.split('\n').length).toBeLessThanOrEqual(4)
    expect(posted).not.toContain('Updating files')
    expect(posted).toContain('Could not complete: Error: The prepare command failed: Preparing worktree')
    expect(posted).toMatch(/fatal: cannot create directory at 'scripts\/snapshots': No space left on device$/)
    expect(briefFailure('one\ntwo')).toBe('one\ntwo')
  })
})

describe('a spent shared limit', () => {
  // A spent shared limit on the route: a 429 no cooldown claims, which holds the route rather than retrying in place.
  const cooldown = () => Object.assign(new Error('429 Too Many Requests: rate limit for this model'), { status: 429, providerRetryAfterMs: 93 * 3_600_000 })
  /** The worker's Session reports the model route it runs on, as DSH's does for each request. */
  const route = (sessionId: string, provider: string, model: string) => {
    const session = (h.agents.get(sessionId) as unknown as { session: { requestHeader: () => unknown } }).session
    Object.assign(session, { requestHeader: () => ({ config: { provider, model } }) })
  }
  const fail = (sessionId: string, error: unknown) => h.ctx.emit('agent/error', { agent: h.agents.get(sessionId), turn: 1, step: 1, error } as never)
  it('holds the route and keeps the ticket open and claimed instead of failing it', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const assignment = latestAssignment(ticket())!
    route(one.sessionId, 'one-nexus', 'dsv41f')
    fail(one.sessionId, cooldown())
    await waitUntil(() => h.runtime.limits.list().length === 1)
    // The turn the hold cut off ends after the event's own handling.
    await waitUntil(() => h.agents.get(one.sessionId)!.status === 'idle')
    await h.runtime.idle()
    const resetAt = Date.parse(h.runtime.limits.list()[0]!.resetAt ?? '')
    expect(h.runtime.limits.list()[0]).toMatchObject({ kind: 'model', provider: 'one-nexus', model: 'dsv41f' })
    // The cooldown the route stated is kept as the reset the next check counts from.
    expect(resetAt - Date.now()).toBeGreaterThan(92 * 3_600_000)
    expect(h.runtime.limits.executorWaiting()).toBe(true)
    // Open and claimed: the same Assignment runs, with no Report, so no retry action and no failure for anyone to read.
    expect(latestAssignment(ticket())).toMatchObject({ id: assignment.id, state: 'running' })
    expect(latestAssignment(ticket())?.report).toBeUndefined()
    expect(ticket().ended).toBeUndefined()
    expect(waitsForPerson(ticket())).toBe(false)
    expect(h.runtime.health.limits).toMatchObject({ state: 'paused', detail: expect.stringContaining('one-nexus / dsv41f') })
    // The state view reports the hold, and no turn is retried meanwhile: nothing was told to the worker.
    expect((await h.api('GET', 'state')).body).toMatchObject({ holds: [expect.objectContaining({ provider: 'one-nexus', model: 'dsv41f' })] })
    expect(h.deliveries.mock.calls.map(([call]) => call.text).filter(text => text.includes('Your last turn failed for a passing reason'))).toEqual([])
    // The cut-off turn's end leaves the ticket waiting for the hold, which resumes it.
    expect(h.runtime.executor.heldTickets()).toEqual([{ ticketId: one.ticket.id }])
  })
  it('ends the hold when the settings switch the provider, and starts the ticket again on the new route', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    route(one.sessionId, 'one-nexus', 'dsv41f')
    fail(one.sessionId, cooldown())
    await waitUntil(() => h.runtime.limits.list().length === 1)
    await h.runtime.idle()
    const assignment = latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)!
    expect(h.runtime.effects.pending('relay')).toBe(false)
    await h.runtime.settings.save('executor', { ...h.runtime.store.settings().executor, model: { provider: 'claude', model: 'claude-opus-5-5' } },
      h.runtime.store.blockRevision('executor'), 'panel')
    expect(h.runtime.limits.list()).toEqual([])
    // The worker goes on by itself in a new turn, without a manual retry, though the cut-off turn left no Input undelivered.
    await vi.waitFor(() => expect(h.deliveries.mock.calls.some(([call]) => call.sessionId === one.sessionId
      && call.text.includes('the model route it waited for works again'))).toBe(true))
    expect(h.agents.get(one.sessionId)!.status).toBe('running')
    await h.runtime.idle()
    const assignments = h.runtime.store.tickets.get(one.ticket.id)!.assignments
    expect(assignments.at(-1)).toMatchObject({ id: assignment.id })
    expect(h.runtime.store.tickets.get(one.ticket.id)!.ended).toBeUndefined()
  })
  it('holds a hard route failure without retrying it, so no ticket hears of the provider body per turn', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    route(one.sessionId, 'one-nexus', 'dsv41f')
    const missing = Object.assign(new Error("LlmError: 404 Model 'dsv41f' not found or no router available"),
      { name: 'LlmError', status: 404, code: 'model_not_found', provider: 'one-nexus', model: 'dsv41f' })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      fail(one.sessionId, missing)
      await waitUntil(() => h.runtime.limits.list().length === 1)
      // No passing retry follows a hard route failure: nothing is told to the worker, and no report names it failed.
      await vi.advanceTimersByTimeAsync(120_000)
      await h.runtime.idle()
    } finally { vi.useRealTimers() }
    expect(h.runtime.limits.list()[0]).toMatchObject({ provider: 'one-nexus', model: 'dsv41f' })
    expect(h.deliveries.mock.calls.map(([call]) => call.text).filter(text => text.includes('Your last turn failed for a passing reason'))).toEqual([])
    expect(latestAssignment(ticket())?.report?.state).not.toBe('failed')
    expect(h.runtime.health.limits).toMatchObject({ state: 'paused', detail: expect.stringContaining('one-nexus / dsv41f') })
    expect(h.runtime.health.limits!.detail).toContain('not found or no router available')
  })
  it('fails a 401 or a credential that cannot be used instead of holding it', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    route(one.sessionId, 'one-nexus', 'dsv41f')
    fail(one.sessionId, Object.assign(new Error('invalid api key'), { status: 401, code: 'INVALID_CREDENTIAL' }))
    await vi.waitFor(() => expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report?.state).toBe('failed'))
    // Waiting does not renew a credential: no hold keeps the ticket, and the failure names the stage for the panel.
    expect(h.runtime.limits.list()).toEqual([])
    expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report?.summary).toContain('invalid api key')
    expect(h.runtime.limits.executorWaiting()).toBe(false)
  })
  it('retries a 429 no route names as a passing failure, where it did before', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    // No provider is named anywhere: the Session reports no route, and the failure names none either.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      fail(one.sessionId, Object.assign(new Error('Too Many Requests'), { status: 429 }))
      await vi.advanceTimersByTimeAsync(15_000)
      await h.runtime.idle()
    } finally { vi.useRealTimers() }
    expect(h.runtime.limits.list()).toEqual([])
    expect(latestAssignment(h.runtime.store.tickets.get(one.ticket.id)!)?.report).toBeUndefined()
    expect(h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === one.sessionId)
      .some(call => call.text.includes('Your last turn failed for a passing reason'))).toBe(true)
  })
  it('brings a held ticket back into the wait from the stored hold after a restart', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    route(one.sessionId, 'one-nexus', 'dsv41f')
    fail(one.sessionId, cooldown())
    await waitUntil(() => h.runtime.limits.list().length === 1)
    await h.runtime.idle()
    const held = h.runtime.executor.heldTickets().map(item => item.ticketId)
    expect(held).toEqual([one.ticket.id])
    // A restart of this process holds the same workers again from the stored hold, so their tickets keep waiting.
    h.runtime.executor.resume()
    await h.runtime.idle()
    expect(h.runtime.executor.heldTickets().map(item => item.ticketId)).toEqual([one.ticket.id])
    expect(h.runtime.limits.executorWaiting()).toBe(true)
    expect(h.runtime.effects.pending('delivery', one.ticket.id)).toBe(false)
  })
  it('ends a hold once its probe turn in a spare Session works, though that Session runs no Ticket', async () => {
    // A route the Eval route is not, so the probe takes a spare Session of its own rather than the main Session.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      h.runtime.limits.holdModel({ provider: 'held-provider', model: 'held-model' }, Object.assign(new Error('429 Too Many Requests'), { status: 429 }))
      const spare = probeSessionId(h.runtime.limits.list()[0]!.key)
      // The first check goes out after two minutes, as one spare turn in that Session.
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      await vi.waitFor(() => expect(h.deliveries.mock.calls.filter(([call]) => call.sessionId === spare)).toHaveLength(1))
      // The turn ends without a failure: the route works again, and the hold ends.
      h.ctx.emit('session/event', h.session(spare) as never, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } as never)
      await vi.waitFor(() => expect(h.runtime.limits.list()).toEqual([]))
    } finally { vi.useRealTimers() }
  })
  it('keeps a hold through a turn of the probe Session that neither completes nor fails, until the probe\'s own turn does', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      h.runtime.limits.holdModel({ provider: 'held-provider', model: 'held-model' }, Object.assign(new Error('429 Too Many Requests'), { status: 429 }))
      const spare = probeSessionId(h.runtime.limits.list()[0]!.key)
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      await vi.waitFor(() => expect(h.deliveries.mock.calls.filter(([call]) => call.sessionId === spare)).toHaveLength(1))
      // The turn the probe cancelled can end after the probe arrived, and says nothing of the route: the hold stays.
      h.ctx.emit('session/event', h.session(spare) as never, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } } as never)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(h.runtime.limits.list()).toMatchObject([{ probes: 0 }])
      // DSH then runs the probe as a turn of its own, which completes: the route works again, and the hold ends.
      h.ctx.emit('session/event', h.session(spare) as never, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } } as never)
      await vi.waitFor(() => expect(h.runtime.limits.list()).toEqual([]))
    } finally { vi.useRealTimers() }
  })
  it('counts a probe turn that fails before the probe waits for it as a failed check, with no unhandled rejection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      h.runtime.limits.holdModel({ provider: 'held-provider', model: 'held-model' }, Object.assign(new Error('429 Too Many Requests'), { status: 429 }))
      const spare = probeSessionId(h.runtime.limits.list()[0]!.key)
      // The probe's turn fails while its delivery is still being flushed, which takes the process past one event-loop turn.
      const { flush } = (h.ctx as unknown as { sessionPersistence: { flush: ReturnType<typeof vi.fn> } }).sessionPersistence
      let failed = false
      flush.mockImplementation(async () => {
        if (failed || !h.deliveries.mock.calls.some(([call]) => call.sessionId === spare)) return
        failed = true
        h.ctx.emit('session/event', h.session(spare) as never,
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: '429 Too Many Requests', code: 'UNKNOWN' } } } } as never)
        await new Promise<void>(resolve => setImmediate(resolve))
      })
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      await vi.waitFor(() => expect(h.runtime.limits.list()).toMatchObject([{ probes: 1 }]))
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(unhandled).not.toHaveBeenCalled()
    } finally { process.off('unhandledRejection', unhandled); vi.useRealTimers() }
  })
  it('Resume now lifts every hold at once', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    route(one.sessionId, 'one-nexus', 'dsv41f')
    fail(one.sessionId, cooldown())
    await waitUntil(() => h.runtime.limits.list().length === 1)
    await h.runtime.idle()
    const resumed = (await h.api('POST', 'limits/resume')).body as unknown as { resumed: number; tickets: string[] }
    expect(resumed).toMatchObject({ resumed: 1, tickets: [one.ticket.id] })
    expect(h.runtime.limits.list()).toEqual([])
    expect(h.runtime.limits.executorWaiting()).toBe(false)
    // The held worker starts a new turn of its own.
    await vi.waitFor(() => expect(h.deliveries.mock.calls.some(([call]) => call.sessionId === one.sessionId
      && call.text.includes('the model route it waited for works again'))).toBe(true))
    expect(h.agents.get(one.sessionId)!.status).toBe('running')
  })
  it('fails a probe it cannot start, such as one of a model the provider no longer serves, and the process goes on', async () => {
    const llm = (h.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm
    const gone = Object.assign(new Error('pi-ai provider "dsh-ticket-1" has no configured model "onenexus13/claude-opus-5-5"'),
      { code: 'UNKNOWN_MODEL' })
    llm.resolveCallConfig.mockImplementation(async (value: { model?: string }) => {
      if (value.model === 'onenexus13/claude-opus-5-5') throw gone
      return value
    })
    const unhandled: unknown[] = []
    const record = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', record)
    try {
      await expect(h.runtime.sessions.probe('probe-model-gone', { provider: 'dsh-ticket-1', model: 'onenexus13/claude-opus-5-5' },
        'spare turn')).rejects.toBe(gone)
      // A rejection no one handles surfaces once the event loop turns.
      for (let tick = 0; tick < 3; tick++) await new Promise<void>(resolve => setImmediate(resolve))
    } finally { process.off('unhandledRejection', record) }
    expect(unhandled).toEqual([])
  })
})
