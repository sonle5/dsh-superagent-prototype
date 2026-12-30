/** A Ticket's live page as the deployment reads and serves it: one read for every viewer, what each gets, failures and the last read. */
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LivePageView } from '../src/app/live-page.ts'
import { feishu, startRuntime, type Host } from './helpers/host.ts'

const COMMAND = 'print the page'
const START = Date.parse('2026-12-22T10:00:00Z')
/** One run of the page command, which ends once the test says how. */
interface Run { cwd: string; env: Record<string, string>; print(output: unknown): Promise<void>; fail(stderr: string): Promise<void> }
let h: Host
let runs: Run[]
/** Every shell command the host ran, in order. */
let scripts: string[]

const executor = (change: { page?: string; finish?: string; maxWorkers?: number }) => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, ...change } })
}
const view = async (id: string, seen: Record<string, string> = {}) => {
  const query = new URLSearchParams(seen).toString()
  const { status, body } = await h.api('GET', `tickets/${id}/live-page${query ? `?${query}` : ''}`)
  expect(status).toBe(200)
  return body as unknown as LivePageView
}
const after = (seconds: number) => { vi.setSystemTime(START + seconds * 1000) }

beforeEach(async () => {
  h = await startRuntime()
  runs = []; scripts = []
  const spawn = h.subprocess.spawn.getMockImplementation()!
  h.subprocess.spawn.mockImplementation((spec: { argv: readonly string[]; cwd?: string; env?: Record<string, string> }) => {
    if (spec.argv[0] === 'sh') scripts.push(spec.argv[2]!)
    if (spec.argv[2] !== COMMAND) return spawn(spec)
    const done = Promise.withResolvers<{ exitCode: number; signal: null }>()
    let stdout = '', stderr = ''
    const reader = (text: () => string) => ({ readFrom: () => ({ text: text(), nextOffset: 0, lossy: false }) })
    const end = async (exitCode: number) => { done.resolve({ exitCode, signal: null }); await new Promise(resolve => { setImmediate(resolve) }) }
    runs.push({ cwd: spec.cwd!, env: spec.env!, fail: async error => { stderr = error; await end(1) },
      print: async output => { stdout = typeof output === 'string' ? output : JSON.stringify(output); await end(0) } })
    return { done: done.promise, collected: { stdout: reader(() => stdout), stderr: reader(() => stderr) } }
  })
  vi.useFakeTimers({ toFake: ['Date'], now: START })
  executor({ page: COMMAND })
})
afterEach(async () => { vi.useRealTimers(); await h.stop() })

const cadence = { cluster: 'west', session: 'd'.repeat(32), revision: 2, fast: 4, slow: 2 }
const policy = { session: cadence.session, revision: 2, fast: 9, slow: 1, editable: true, choices: { fast: [1, 2, 4, 9], slow: [1, 2, 4] } }
const printed = (state = 'connected', current = policy) => ({ title: 'Compiler', html: '<p>tiers</p>', data: {
  clusters: [{ name: 'west', state, error: null, facts: { null_cadence: current } }] } })
const signed = (ticket: string, change: object = {}) => ({
  payload: Buffer.from(JSON.stringify({ purpose: 'null-check-cadence/v1', actor: 'member', ...cadence, ticket,
    issued: Math.floor(Date.now() / 1000), ...change })).toString('base64'), signature: '0'.repeat(128),
})

it('relays the signed cadence only at the current Ticket and refreshes the live page after a confirmed edit', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下标题'))
  await view(ticket.id)
  await runs[0]!.print(printed())
  const envelope = signed(ticket.id)
  const edit = () => h.runtime.livePages.changeCadence(ticket.id, envelope)
  const answer = edit()
  await vi.waitFor(() => expect(runs).toHaveLength(2))
  expect(runs[1]!.env).toMatchObject({ DSH_SUPERAGENT_NAME: ticket.execution!.name, DSH_SUPERAGENT_CADENCE: 'west',
    CADENCE_PAYLOAD: envelope.payload, CADENCE_PROOF: envelope.signature })
  await expect(edit()).rejects.toThrow(/refresh/i)
  after(1)
  await runs[1]!.print({ ...cadence, revision: 3, actor: 'member', issued: START / 1000, epochs: { fast: 3, slow: 3 }, signature: 'never returned' })
  expect(await answer).toEqual({ ...cadence, revision: 3 })
  expect(runs).toHaveLength(3)
  expect(runs[2]!.env).not.toHaveProperty('CADENCE_PROOF')
  await runs[2]!.print(printed('connected', { ...policy, revision: 3, fast: 4, slow: 2 }))
  await expect(edit()).rejects.toThrow(/refresh/i)
  expect(runs).toHaveLength(3)
})

it('rejects a stale, unavailable, foreign or unchanged cadence without running the profile', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下标题'))
  const edit = (change = {}) => h.runtime.livePages.changeCadence(ticket.id, signed(ticket.id, change))
  await expect(edit()).rejects.toThrow()
  await view(ticket.id)
  await runs[0]!.print(printed())
  for (const change of [{ ticket: 'a'.repeat(32) }, { cluster: 'east' }, { revision: 3 }, { session: 'b'.repeat(32) },
    { fast: 9, slow: 1 }, { fast: true }, { issued: 1 }, { issued: Math.floor(Date.now() / 1000) + 30 },
    { root: 'other' }]) await expect(edit(change)).rejects.toThrow()
  expect(runs).toHaveLength(1)
  after(60); await view(ticket.id)
  await runs[1]!.print(printed('unavailable'))
  await expect(edit()).rejects.toThrow()
  after(120); await view(ticket.id)
  await runs[2]!.print(printed('connected', { ...policy, editable: false }))
  await expect(edit()).rejects.toThrow()
  after(180); await view(ticket.id)
  await runs[3]!.print(printed())
  after(240); await view(ticket.id)
  await runs[4]!.fail('unavailable')
  await expect(edit()).rejects.toThrow()
  expect(runs).toHaveLength(5)
})

it('does not trust a cached cadence after an empty refresh, a changed profile or an ended Ticket', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下标题'))
  const edit = () => h.runtime.livePages.changeCadence(ticket.id, signed(ticket.id))
  await view(ticket.id)
  await runs[0]!.print(printed())
  after(60); await view(ticket.id)
  await runs[1]!.print('')
  expect((await view(ticket.id)).canEditCadence).toBe(false)
  const attempt = edit().catch(error => error)
  expect(runs).toHaveLength(2)
  expect(await attempt).toMatchObject({ message: expect.stringMatching(/refresh/i) })
  after(120); await view(ticket.id)
  await runs[2]!.print(printed())
  executor({ page: 'different command' })
  await expect(edit()).rejects.toThrow(/refresh/i)
  expect(scripts).not.toContain('different command')
  executor({ page: COMMAND })
  h.runtime.engine.stopTicket(ticket.id)
  await vi.waitFor(() => expect(runs).toHaveLength(4))
  await runs[3]!.print(printed())
  await expect(edit()).rejects.toThrow(/refresh/i)
  expect(runs).toHaveLength(4)
})

it.each(['wrong response', 'command failure'])('never reports a cadence save on %s, and rereads before another attempt', async mode => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下标题'))
  await view(ticket.id)
  await runs[0]!.print(printed())
  const edit = h.runtime.livePages.changeCadence(ticket.id, signed(ticket.id))
  const rejected = expect(edit).rejects.toThrow(/not confirmed/i)
  await vi.waitFor(() => expect(runs).toHaveLength(2))
  if (mode === 'wrong response') await runs[1]!.print({ ...cadence, revision: 5, actor: 'member', issued: START / 1000 })
  else await runs[1]!.fail('private error must not reach the editor')
  await rejected
  expect(runs).toHaveLength(3)
  await runs[2]!.print(printed())
})

it('answers every viewer at once from one read, and starts the next one a minute after it ended', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下标题'))
  // The first answer waits for no command: it says that a page may come.
  expect(await view(ticket.id)).toEqual({ live: true })
  expect(await view(ticket.id)).toEqual({ live: true })
  expect(runs).toEqual([expect.objectContaining({ cwd: join(h.directory, 'work'),
    env: expect.objectContaining({ DSH_SUPERAGENT_DIR: ticket.execution!.directory, DSH_SUPERAGENT_TICKET: ticket.id }) })])
  after(20)
  await runs[0]!.print({ title: 'Widgets', html: '<p>one</p>', data: { made: 1 } })
  const first = await view(ticket.id)
  expect(first).toEqual({ live: true, page: { title: 'Widgets', at: '2026-12-22T10:00:00.000Z', drawing: expect.any(String), html: '<p>one</p>', data: { made: 1 } } })
  // A viewer who has this read gets neither its drawing nor its data again.
  const { at, drawing } = first.page!
  expect(await view(ticket.id, { at, drawing })).toEqual({ live: true, page: { title: 'Widgets', at, drawing } })
  after(79); await view(ticket.id)
  expect(runs).toHaveLength(1)
  // The read that is due starts for the first who asks, who gets the last one meanwhile.
  after(80)
  expect(await view(ticket.id, { at, drawing })).toEqual({ live: true, page: { title: 'Widgets', at, drawing } })
  after(200); await view(ticket.id)
  expect(runs).toHaveLength(2)
  await runs[1]!.print({ title: 'Widgets', html: '<p>one</p>', data: { made: 2 } })
  expect(await view(ticket.id, { at, drawing })).toEqual({ live: true, page: { title: 'Widgets', at: '2026-12-22T10:01:20.000Z', drawing, data: { made: 2 } } })
  after(260); await view(ticket.id)
  await runs[2]!.print({ title: 'Widgets', html: '<p>two</p>', data: { made: 2 } })
  expect((await view(ticket.id, { at, drawing })).page).toMatchObject({ drawing: expect.not.stringMatching(drawing), html: '<p>two</p>', data: { made: 2 } })
})

it('keeps the last page when a read fails or prints something else, and says why until one works again', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下标题'))
  await view(ticket.id)
  await runs[0]!.fail('the machine is gone\n')
  expect(await view(ticket.id)).toEqual({ live: true, error: 'the machine is gone' })
  after(60); await view(ticket.id)
  await runs[1]!.print({ title: 'Widgets', html: '<p>one</p>', data: {} })
  expect(await view(ticket.id)).toMatchObject({ page: { html: '<p>one</p>' } })
  expect(await view(ticket.id)).not.toHaveProperty('error')
  for (const [index, [output, reason]] of ([['no page here', 'not JSON'], ['[]', 'expected object'], [{ title: 'Widgets', html: '', data: {} }, 'html:'],
    [{ title: 'Widgets', html: '<p>two</p>' }, 'data:'], [{ title: 'W'.repeat(101), html: '<p>two</p>', data: {} }, 'title:']] as const).entries()) {
    after(120 + index * 60); await view(ticket.id)
    await runs[index + 2]!.print(output)
    expect(await view(ticket.id), reason).toMatchObject({ live: true, error: expect.stringContaining(reason), page: { html: '<p>one</p>' } })
  }
})

it('has no page without a command, and none while the command prints nothing', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下标题'))
  await view(ticket.id)
  await runs[0]!.print('\n')
  expect(await view(ticket.id)).toEqual({ live: true })
  after(60); await view(ticket.id)
  await runs[1]!.print({ title: 'Widgets', html: '<p>one</p>', data: {} })
  // A run that prints nothing takes no page away.
  after(120); await view(ticket.id)
  await runs[2]!.print('')
  expect(await view(ticket.id)).toMatchObject({ live: true, page: { at: '2026-12-22T10:01:00.000Z' } })
  // The page goes with its command.
  executor({ page: ' ' })
  after(180)
  expect(await view(ticket.id)).toEqual({ live: false })
  expect(runs).toHaveLength(3)
  expect(await h.api('GET', 'tickets/unknown/live-page')).toMatchObject({ status: 404 })
})

it('reads once more when the Ticket ended, after its finish command and before its workspace goes, and keeps that page', async () => {
  executor({ finish: 'post the record' })
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下标题'))
  await view(ticket.id)
  scripts.length = 0
  h.runtime.engine.stopTicket(ticket.id)
  await vi.waitFor(() => expect(scripts).toEqual(['post the record']))
  // The read under way ends first: there is never more than one.
  await runs[0]!.print({ title: 'Widgets', html: '<p>one</p>', data: { made: 1 } })
  await vi.waitFor(() => expect(runs).toHaveLength(2))
  expect(scripts).toEqual(['post the record', COMMAND])
  after(30)
  await runs[1]!.print({ title: 'Widgets', html: '<p>one</p>', data: { made: 2 } })
  await vi.waitFor(() => expect(scripts.at(-1)).toContain('rm -rf'))
  after(600)
  expect(await view(ticket.id)).toMatchObject({ live: false, page: { data: { made: 2 } } })
  expect(runs).toHaveLength(2)
  // The store has it, so a restart keeps it.
  expect(h.runtime.store.get(`live-page:${ticket.id}`)).toMatchObject({ data: { made: 2 } })
})

it('lets an ended Ticket\'s workspace go when its last read fails, and shows no failure where there never was a page', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下标题'))
  h.runtime.engine.stopTicket(ticket.id)
  await vi.waitFor(() => expect(runs).toHaveLength(1))
  await runs[0]!.fail('the machine is gone')
  await vi.waitFor(() => expect(scripts.at(-1)).toContain('rm -rf'))
  expect(h.runtime.health.worker?.state).not.toBe('error')
  expect(await view(ticket.id)).toEqual({ live: false })
})

it('reads nothing for a Ticket whose worker never started, as while it waits for a free slot', async () => {
  executor({ maxWorkers: 1 })
  await h.acceptedTicket(feishu('1', '@bot 修一下标题'))
  const { ticket } = await h.acceptedTicket(feishu('2', '@bot 修一下首页', { root_id: undefined }))
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)).toMatchObject({ state: 'pending' })
  expect(await view(ticket.id)).toEqual({ live: true })
  const last = vi.spyOn(h.runtime.livePages, 'last')
  h.runtime.engine.stopTicket(ticket.id)
  await vi.waitFor(() => expect(last).toHaveBeenCalledWith(ticket.id))
  await last.mock.results[0]!.value
  expect(await view(ticket.id)).toEqual({ live: false })
  expect(runs).toEqual([])
})
