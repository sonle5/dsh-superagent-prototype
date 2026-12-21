/** A worker's background work in DSH: waiting for its shell jobs and subagents, and stopping them. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { resumeMessage, resumeSubagents, runningWork, stopSubagents, untilQuiet } from '../src/executor/background.ts'
import { jobRegistry, subagentRuntime } from './helpers/host.ts'

/** A context with DSH's job registry and subagents, and an idle worker agent with one live subagent, `child-1`. */
function setup(waitForTreeWork: (agent: Agent) => Promise<boolean>) {
  const jobs = jobRegistry()
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const child = { id: 'child-1', status: 'running' }
  const subagents = { waitForTreeWork: vi.fn(waitForTreeWork), listDescendants: async () => [{ id: 'child-1' }], interrupt: vi.fn() }
  const services: Record<string, unknown> = { jobs: jobs.service, subagents }
  const ctx = { get: (name: string) => services[name], agents: { get: (id: string) => id === 'child-1' ? child : agent } } as unknown as Context
  return { ctx, agent, jobs, subagents }
}

it('is not quiet when an end during the subagent check woke the worker, whose own idle looks again', async () => {
  const { ctx, agent, jobs } = setup(async () => {
    // The job settles meanwhile, and its end wakes the worker.
    jobs.end(id); (agent as { status: string }).status = 'running'
    return false
  })
  const id = jobs.run('worker-t1')
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(false)
})

it('stops waiting for subagents that never settle once the host stops', async () => {
  let joining!: () => void
  const joined = new Promise<void>(resolve => { joining = resolve })
  const { ctx, agent } = setup(() => { joining(); return new Promise(() => {}) })
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  // The host stops while the wait for its subagents runs.
  await joined
  stop.abort()
  expect(await quiet).toBe(false)
})

it('looks at the jobs only when one ends, not at each output of a noisy one', async () => {
  const { ctx, agent, jobs } = setup(async () => false)
  const id = jobs.run('worker-t1')
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  const looked = jobs.service.list.mock.calls.length
  for (let line = 0; line < 100; line++) jobs.output(id)
  expect(jobs.service.list.mock.calls.length).toBe(looked)
  jobs.end(id)
  expect(await quiet).toBe(true)
})

it('joins a worker\'s subagents once for the looks that wait on them, as DSH cannot cancel the join', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  for (let look = 0; look < 3; look++) {
    const stop = new AbortController()
    const quiet = untilQuiet(ctx, agent, stop.signal)
    stop.abort()
    expect(await quiet).toBe(false)
  }
  expect(subagents.waitForTreeWork).toHaveBeenCalledTimes(1)
})

it('gives up a stop of subagents whose work does not end within 10 seconds, and cancels the turn their ends woke', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopSubagents(ctx, agent).then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
  expect(subagents.interrupt).toHaveBeenCalledWith('child-1', { kind: 'ancestor', agent })
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('interrupts every subagent that runs when one interrupt fails, and still cancels the turn their ends woke', async () => {
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { cancel: ReturnType<typeof vi.fn> }
  const children = new Map([['child-1', { id: 'child-1', status: 'running' }], ['child-2', { id: 'child-2', status: 'running' }]])
  const subagents = {
    listDescendants: vi.fn(async () => [...children.keys()].map(id => ({ id }))),
    interrupt: vi.fn(() => { if (children.has('child-1')) throw new Error('UNAUTHORIZED') }),
    waitForTreeWork: vi.fn(async () => false),
  }
  const ctx = { get: () => subagents, agents: { get: (id: 'child-1' | 'child-2') => children.get(id) ?? agent } } as unknown as Context
  await expect(stopSubagents(ctx, agent)).rejects.toThrow('Interrupting the subagents of worker-t1 failed')
  expect(subagents.interrupt).toHaveBeenCalledTimes(2)
  expect(subagents.interrupt).toHaveBeenCalledWith('child-2', { kind: 'ancestor', agent })
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('names what a stop would end: the worker\'s shell jobs, and its subagents that work or run jobs, with theirs (#249)', async () => {
  const jobs = jobRegistry()
  const agents = new Map<string, never>()
  const subagents = subagentRuntime(agents as never)
  const worker = { id: 'worker-t1', status: 'idle' } as unknown as Agent
  const working = subagents.spawn('worker-t1', 'a1'), waiting = subagents.spawn('worker-t1'), ended = subagents.spawn('worker-t1', 'a3')
  const grandchild = subagents.spawn(working, 'a1/w')
  ;(agents.get(waiting) as unknown as { status: string }).status = 'idle'
  subagents.settle(ended)
  jobs.run('worker-t1', 'sleep 575\nsecond line'); jobs.run(waiting, 'cb submit --root /r'); jobs.end(jobs.run('worker-t1', 'done'))
  // A subagent of a subagent is listed under its own parent: the worker's listing reads its tree at every depth.
  const list = subagents.service.listDescendants.getMockImplementation()!
  subagents.service.listDescendants.mockImplementation(async (id: string) => [...await list(id), ...await list(working)])
  const services: Record<string, unknown> = { jobs: jobs.service, subagents: subagents.service }
  const ctx = { get: (name: string) => services[name], agents } as unknown as Context
  expect(await runningWork(ctx, worker)).toEqual({ jobs: ['bash-1 (sleep 575)'], subagents: [
    { id: working, name: 'a1', jobs: [] }, { id: waiting, jobs: ['bash-2 (cb submit --root /r)'] }, { id: grandchild, name: 'a1/w', jobs: [] }] })
  expect(await runningWork({ get: () => undefined, agents } as unknown as Context, worker)).toEqual({ jobs: [], subagents: [] })
})

it('resumes each stopped subagent with its own facts from the worker, and goes on past one DSH refuses (#249)', async () => {
  const agents = new Map<string, never>()
  const subagents = subagentRuntime(agents as never)
  const worker = { id: 'worker-t1', status: 'idle' } as unknown as Agent
  const a1 = subagents.spawn('worker-t1', 'a1'), a4 = subagents.spawn('worker-t1', 'a4')
  for (const id of [a1, a4]) subagents.settle(id)
  const stopped = { at: '2026-12-20T16:45:33.512Z', jobs: [], subagents: [
    { id: 'gone', jobs: [] }, { id: a1, name: 'a1', jobs: [] }, { id: a4, name: 'a4', jobs: ['bash-9 (cb submit)'] }] }
  const ctx = { get: (name: string) => name === 'subagents' ? subagents.service : undefined, agents } as unknown as Context
  const failed = await resumeSubagents(ctx, worker, stopped, new AbortController().signal)
  expect(failed).toEqual([{ id: 'gone', error: expect.stringContaining('NOT_FOUND') }])
  expect(subagents.messages).toEqual([{ sender: 'worker-t1', target: a1, text: resumeMessage(stopped, stopped.subagents[1]!) },
    { sender: 'worker-t1', target: a4, text: resumeMessage(stopped, stopped.subagents[2]!) }])
  expect([subagents.live(a1), subagents.live(a4)]).toEqual([true, true])
  expect(resumeMessage(stopped, stopped.subagents[2]!)).toBe('dsh-superagent: the host restarted, and its stop (2026-12-20T16:45:33.512Z) '
    + 'ended your turn. Your Session resumes with its history. It ended your shell jobs: bash-9 (cb submit). A job\'s command does not '
    + 'run again by itself. Continue your work.')
  expect(resumeMessage(stopped, stopped.subagents[1]!)).not.toContain('shell jobs')
})
