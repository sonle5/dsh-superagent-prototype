/** A model provider refusing every turn for its credentials' cooldown, as DSH hands the refusal to the Executor. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { latestAssignment, waitsForPerson } from '../src/core/index.ts'
import { coolingDown } from '../src/executor/dsh.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './helpers/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

describe('a model provider cooling down', () => {
  /** The proxy's refusal while every credential for a model is in cooldown, as DSH hands it to the Executor. */
  const refusal = () => Object.assign(new Error('All credentials for model claude-opus-5-5 are cooling down'),
    { name: 'LlmError', code: 'model_cooldown', status: 429, provider: 'claude-sonle161290' })
  /**
   * Every message the deployment queued for a Channel, as its outbox receipts keep them, sent or still waiting. DSH records
   * what a worker report says in memory, so the receipts are the record of what a conversation was told.
   */
  const receipts = () => (h.runtime.store.db.prepare('SELECT value FROM outbox ORDER BY rowid').all() as { value: string }[])
    .map(row => JSON.parse(row.value) as { text: string; ticketId?: string })
  /** The outage notices the main Session was injected with: the deployment's one board for an outage, and no ticket's. */
  const outages = () => h.agents.get(h.runtime.masterId)!.injected()
    .map(({ message }) => JSON.parse(message.content.map(block => block.type === 'text' ? block.text : '').join('')) as
      { provider_cooldown?: { provider: string; model?: string; since: string }; note?: string })
    .filter(item => item.provider_cooldown)
  /**
   * The proxy schedules a retry for the Session's worker, which DSH hands to the Executor as a refusal of the turn. A real
   * Session is entered through its agent's scope, from which DSH hands its events to the deployment; the fake one has none.
   */
  const refuse = (sessionId: string, seq: number, at = Date.parse('2026-12-02T01:00:00Z') + seq * 1000) => {
    h.ctx.emit('session/event', h.session(sessionId) as never, { type: 'llm/retry', time: at, seq,
      data: { turn: 1, step: seq, retry: 1, provider: 'claude-sonle161290', failure: refusal() } } as never)
    h.ctx.emit('agent/error', { agent: h.agents.get(sessionId), turn: 1, step: seq, error: refusal() } as never)
  }
  /** A model message the Session's worker produced at `at`, as DSH hands it to the deployment. */
  const answered = async (sessionId: string, at = Date.parse('2026-12-02T03:01:00Z')) => h.message(sessionId, at)
  /**
   * Runs `body` with the Executor's backoffs short enough to wait for: each timer it sets is due a thousandth of its delay,
   * so a turn resumes within a test rather than after 15 seconds and up to five minutes of waiting for the provider.
   */
  const quickly = async (body: () => Promise<void>) => {
    const executor = h.runtime.executor as unknown as { after: (ms: number, then: () => void) => void }
    const original = executor.after
    executor.after = function (this: unknown, ms: number, then: () => void) { original.call(this, Math.max(1, Math.round(ms / 1000)), then) }
    try { await body() } finally { executor.after = original }
  }
  const resumed = (sessionId: string) => h.deliveries.mock.calls.map(([call]) => call)
    .filter(call => call.sessionId === sessionId && call.text.includes('model provider was cooling down'))
  it('recognizes the cooldown refusal of the model proxy only, not another failure of a turn', () => {
    const cooldown = { status: 429, code: 'model_cooldown', message: 'All credentials for model claude-opus-5-5 are cooling down',
      provider: 'claude-sonle161290' }
    expect(coolingDown(cooldown)).toEqual({ provider: 'claude-sonle161290', model: 'claude-opus-5-5' })
    expect(coolingDown({ ...cooldown, status: 503 })).toBeUndefined()
    expect(coolingDown(refusal())).toEqual({ provider: 'claude-sonle161290', model: 'claude-opus-5-5' })
    expect(coolingDown(Object.assign(new Error('Too many requests'), { code: 'RATE_LIMIT', status: 429 }))).toBeUndefined()
    expect(coolingDown(Object.assign(new Error('Service Unavailable'), { status: 503 }))).toBeUndefined()
    expect(coolingDown('model_cooldown')).toBeUndefined()
  })
  it('holds the turn and retries in place, without the ticket or a conversation hearing of the outage, until the provider takes it', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const started = latestAssignment(ticket())!.startedAt, told = receipts().length
    await quickly(async () => {
      // Three refusals, each holding the turn until its backoff passed, then resuming it in place.
      for (const seq of [1, 2, 3]) {
        h.agents.get(one.sessionId)!.status = 'idle'
        refuse(one.sessionId, seq, Date.parse('2026-12-02T02:00:00Z') + seq * 1000)
        await vi.waitFor(() => expect(resumed(one.sessionId)).toHaveLength(seq))
        // The backoff ends the turn DSH failed, which the Executor resumed under the same Assignment.
        expect(latestAssignment(ticket())).toMatchObject({ state: 'running', startedAt: started })
        h.agents.get(one.sessionId)!.status = 'idle'
      }
      await h.runtime.idle()
    })
    expect(resumed(one.sessionId)).toHaveLength(3)
    expect(ticket().assignments).toHaveLength(1)
    expect(latestAssignment(ticket())?.report).toBeUndefined()
    expect(waitsForPerson(ticket())).toBe(false)
    expect(waitsForPerson(h.runtime.store.tickets.get(two.ticket.id)!)).toBe(false)
    // One outage for the whole deployment, told to the main Session alone, and nothing on either ticket's conversation.
    expect(outages()).toHaveLength(1)
    expect(outages()[0]).toMatchObject({ provider_cooldown: { provider: 'claude-sonle161290', model: 'claude-opus-5-5' } })
    // The note tells the main Session what a cooldown means for the tickets.
    expect(outages()[0]!.note).toContain('retry in place')
    // Neither ticket's conversation heard of it: no comment, no result, beyond the words said before it.
    expect(receipts().slice(told)).toEqual([])
    // The second worker's refusal joins that outage rather than starting another.
    refuse(two.sessionId, 9, Date.parse('2026-12-02T02:10:00Z'))
    await h.runtime.idle()
    expect(outages()).toHaveLength(1)
  })
  it('keeps the outage on the model health entry while no call succeeds, and ends it on the first model message', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const two = await h.acceptedTicket(feishu('5', '@bot 修二'))
    // A refusal of a turn that started in 2026 for the test, later than any message the fake host recorded.
    const at = (minutes: number) => Date.parse('2026-12-03T23:00:00Z') + minutes * 60_000
    refuse(one.sessionId, 1, at(0))
    await h.runtime.idle()
    expect(h.runtime.health.models).toMatchObject({ state: 'error', detail: expect.stringContaining('claude-sonle161290/claude-opus-5-5') })
    // Another worker waits for the same provider and model: the entry says how many Sessions wait.
    refuse(two.sessionId, 2, at(1))
    await h.runtime.idle()
    expect(h.runtime.health.models).toMatchObject({ state: 'error', detail: expect.stringMatching(/^2 Sessions are waiting for claude-sonle161290\/claude-opus-5-5 to cool down$/) })
    // A model message either worker produces is a call that succeeded: the outage is over.
    await answered(two.sessionId, at(5))
    await h.runtime.idle()
    expect(h.runtime.health.models).toMatchObject({ state: 'ready' })
    // A cooldown after a success starts a new outage, however soon after the last one: its notice names a new outage.
    const before = outages().length
    refuse(one.sessionId, 3, at(10))
    await h.runtime.idle()
    expect(h.runtime.health.models).toMatchObject({ state: 'error' })
    expect(outages()).toHaveLength(before + 1)
    expect(outages().at(-1)).toMatchObject({ provider_cooldown: { since: new Date(at(10)).toISOString() } })
  })
  it('treats a cooldown more than a day after the last one as a new outage, and one inside the day as the same', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const first = Date.parse('2026-12-03T23:00:00Z')
    // The outage notices the main Session was told, in their order: one per outage.
    const notices = () => outages().map(item => item.provider_cooldown!.since)
    refuse(one.sessionId, 1, first)
    await h.runtime.idle()
    expect(notices()).toEqual([new Date(first).toISOString()])
    // A cooldown while the worker still waits for the provider joins the outage it waits for: it is no second notice.
    refuse(one.sessionId, 2, first + 60_000)
    await h.runtime.idle()
    expect(notices()).toHaveLength(1)
    // More than a day after it, a cooldown is a new outage, with its own notice.
    refuse(one.sessionId, 3, first + 48 * 60 * 60_000)
    await h.runtime.idle()
    expect(notices()).toHaveLength(2)
  })
  it('ends one request per worker on the provider failure once the waits run out, and posts no completed result', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const agent = h.agents.get(one.sessionId)!, main = h.agents.get(h.runtime.masterId)!
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // DSH's retries go on inside the turn, so its later refusals join the one resumption the Executor already holds.
      for (const seq of [1, 2, 3]) refuse(one.sessionId, seq, Date.parse('2026-12-02T03:00:00Z') + seq)
      await vi.advanceTimersByTimeAsync(16_000)
      expect(resumed(one.sessionId)).toHaveLength(1)
      // The turn ends as DSH ends one whose retries ran out, after the resumption reached the worker: it waits.
      agent.status = 'idle'
      h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
      await vi.waitFor(() => expect(latestAssignment(ticket())?.report?.state).toBe('waiting'))
      // The provider stays down: each refusal that the worker takes up holds the turn until the next backoff, and after the
      // twelfth wait the run ends on the provider failure, named as such, whatever the worker said meanwhile.
      for (const seq of Array.from({ length: 13 }, (_, index) => index + 10)) {
        refuse(one.sessionId, seq, Date.parse('2026-12-02T04:00:00Z') + seq * 60_000)
        await h.runtime.idle()
        await vi.advanceTimersByTimeAsync(60 * 60_000)
        await h.runtime.idle()
        if (latestAssignment(ticket())?.report?.state === 'failed') break
        agent.status = 'idle'
        await h.runtime.idle()
      }
      // Its people hear of the failure through the result the orchestrator leaves unposted when it finishes its turn: its
      // idle settles one for the report, here inside these timers, and waits for the orchestrator while it processes it.
      void h.runtime.idle()
      const idle = () => h.ctx.emit('agent/status', { agent: main, status: 'idle' } as never)
      idle()
      await vi.advanceTimersByTimeAsync(1)
      main.status = 'idle'
    } finally { vi.useRealTimers() }
    // Its people hear of it through the result the orchestrator finishes its turn without posting, which the Executor
    // publishes for the report, and DSH's retry of that waits for the orchestrator: with it idle, soon after.
    await vi.waitFor(() => expect(receipts().map(message => message.text).some(text => /^Could not complete:/.test(text))).toBe(true), { timeout: 5000 })
    // The failure names the provider route DSH ran the Session with, and the model the provider refused for.
    expect(latestAssignment(ticket())?.report).toMatchObject({ state: 'failed', failure: { stage: 'provider-cooldown', attempt: 12, maxAttempts: 12 } })
    expect(latestAssignment(ticket())?.report?.summary).toContain('All credentials for model claude-opus-5-5 are cooling down')
    // The one notice it told the main Session of is the outage's, no result of the run either.
    expect(receipts().map(message => message.text).filter(text => /Completed|Did not complete/.test(text))).toEqual([])
    expect(outages()).toHaveLength(1)
  })
  it('does not let the silent-worker look blame a ticket while its worker waits for the provider', async () => {
    const silent = (ms: number) => ms === h.runtime.store.settings().executor.silenceMinutes * 60_000
    const looks: (() => void)[] = []
    vi.spyOn(h.runtime.executor as unknown as { after: (ms: number, then: () => void) => void }, 'after')
      .mockImplementation((ms, then) => { if (silent(ms)) looks.push(then) })
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    refuse(one.sessionId, 1, Date.parse('2026-12-02T05:00:00Z'))
    // The worker shows no turn of its own while it waits for the provider; the look finds it cooling, not stopped.
    h.agents.get(one.sessionId)!.status = 'idle'
    for (const then of looks.splice(0)) then()
    await h.runtime.idle()
    expect(latestAssignment(ticket())?.report).toBeUndefined()
    expect(waitsForPerson(ticket())).toBe(false)
    // A worker that stopped on its own is still looked at, and its ticket told to retry.
    const other = await h.acceptedTicket(feishu('5', '@bot 修二'))
    h.agents.get(other.sessionId)!.status = 'idle'
    for (const then of looks.splice(0)) then()
    await vi.waitFor(() => expect(latestAssignment(h.runtime.store.tickets.get(other.ticket.id)!)?.report).toMatchObject({
      state: 'failed', summary: expect.stringContaining('The worker stopped without reporting for 60 minutes. Retry the ticket') }))
  })
})
