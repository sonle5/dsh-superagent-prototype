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
