/**
 * A worker's background work in DSH: the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`). They
 * keep the worker busy after its turn ended, and they stop with its Assignment. A profile without either service has none.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { StoppedWork } from '../core/index.ts'

/** What the Executor uses of DSH's job registry: the jobs a Session can see, their events, a wait for one and a kill. */
interface Jobs {
  list(caller: string): readonly { id: string; owner?: string; status: string; label?: string }[]
  wait(id: string, timeoutMs: number, caller: string, signal?: AbortSignal): Promise<{ status: string }>
  kill(id: string, caller: string, reason?: string): unknown
  readonly events: { subscribe(filter: { owner: string }, listener: (event: { type: string }) => void): () => void }
}
/**
 * What the Executor uses of DSH's subagents: joining a worker's subagent tree that works, its descendants with their names,
 * interrupting one, and a message from the worker to one, which resumes one that is not loaded with its history (#249).
 */
interface Subagents {
  waitForTreeWork(root: Agent): Promise<boolean>
  listDescendants(rootSessionId: SessionId): Promise<readonly { id: string; name?: string; label?: string }[]>
  interrupt(targetSessionId: SessionId, authority: { kind: 'ancestor'; agent: Agent }): void
  sendMessage(sender: Agent, targetId: SessionId, content: { type: 'text'; text: string }[], options: { signal: AbortSignal }): Promise<unknown>
}
/** How long a stop waits for a killed job to end, collecting its end so the worker is not woken to hear of it. */
const KILL_WAIT_MS = 10_000
/** How long a stop of subagents may take; it can hold up a shutdown, so DSH's own callers bound it too. */
const DRAIN_LIMIT_MS = 10_000
/** How long one wait that collects a job's end runs; one that ends with the job running is followed by the next. */
const COLLECT_WAIT_MS = 10 * 60_000

const registry = (ctx: Context): Jobs | undefined => ctx.get('jobs') as Jobs | undefined
const subagentsOf = (ctx: Context): Subagents | undefined => ctx.get('subagents') as Subagents | undefined
const running = (status: string) => status === 'running' || status === 'stopping'
/** The jobs the Session owns that run, but those in `except`, such as the ones left to a person. */
const owned = (jobs: Jobs, sessionId: string, except?: ReadonlySet<string>) =>
  jobs.list(sessionId).filter(job => job.owner === sessionId && running(job.status) && !except?.has(job.id))
/** `work`, or false once `signal` aborts or `ms` pass first. */
export function until<T>(work: Promise<T>, signal?: AbortSignal, ms?: number): Promise<T | false> {
  if (signal?.aborted) return Promise.resolve(false)
  let stop!: () => void
  const stopped = new Promise<false>(resolve => { stop = () => { resolve(false) } })
  signal?.addEventListener('abort', stop, { once: true })
  const timer = ms === undefined ? undefined : setTimeout(stop, ms)
  timer?.unref?.()
  return Promise.race([work, stopped]).finally(() => { signal?.removeEventListener('abort', stop); clearTimeout(timer) })
}
/** The workers whose turn a stop of their subagents cancelled, whose next idle ends that turn rather than one of their own. */
export const cancelled = new WeakSet<Agent>()
/** The pending join of each worker's subagent tree, which DSH cannot cancel, so a later look joins the same one. */
const joins = new WeakMap<Agent, Promise<boolean>>()
function childrenEnd(subagents: Subagents, agent: Agent): Promise<boolean> {
  let join = joins.get(agent)
  if (!join) {
    join = subagents.waitForTreeWork(agent).finally(() => { joins.delete(agent) })
    joins.set(agent, join)
  }
  return join
}

/** A job by its id and the first line of its label. */
const named = (job: { id: string; label?: string }) => { const line = job.label?.split('\n')[0]?.trim(); return line ? `${job.id} (${line})` : job.id }
/** The shell jobs the Session owns that still run, but those in `except`, with their names. */
export const runningJobs = (ctx: Context, sessionId: string, except?: ReadonlySet<string>): { id: string; name: string }[] => {
  const jobs = registry(ctx)
  return jobs ? owned(jobs, sessionId, except).map(job => ({ id: job.id, name: named(job) })) : []
}

/**
 * Wait until no shell job the Session owns runs; false at once when none ran, or when `signal` aborts first. The wait is
 * no waiter on any job, so each job's end still reaches the worker.
 */
function jobsEnd(ctx: Context, sessionId: string, signal: AbortSignal, except?: ReadonlySet<string>): Promise<boolean> {
  const jobs = registry(ctx)
  if (!jobs || !owned(jobs, sessionId, except).length) return Promise.resolve(false)
  return new Promise(resolve => {
    let settled = false
    const done = (value: boolean) => {
      if (settled) return
      settled = true; unsubscribe(); signal.removeEventListener('abort', aborted); resolve(value)
    }
    const aborted = () => { done(false) }
    // Only an end can leave no job running; a job's output does not.
    const unsubscribe = jobs.events.subscribe({ owner: sessionId }, event => {
      if ((event.type === 'settled' || event.type === 'removed') && !owned(jobs, sessionId, except).length) done(true)
    })
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
  })
}

/**
 * Wait until nothing runs for a worker that went idle: its shell jobs, but those in `except`, and its subagents. A job's or a
 * subagent's end wakes the worker with its result, which ends this look: the turn it starts ends with an idle of its own,
 * which looks afresh.
 * @returns true once all of it ended with the worker idle; false when the worker runs again, or when `signal` aborts first,
 * as when the host stops or the look's time is up.
 */
export async function untilQuiet(ctx: Context, agent: Agent, signal: AbortSignal, except?: ReadonlySet<string>): Promise<boolean> {
  for (;;) {
    const subagents = subagentsOf(ctx)
    if (subagents) await until(childrenEnd(subagents, agent), signal)
    const jobs = await jobsEnd(ctx, agent.id, signal, except)
    if (signal.aborted || agent.status !== 'idle') return false
    if (!jobs) return true
  }
}

/**
 * Kill the shell jobs the Session owns, but those in `except`, collecting each end so the worker is not woken to hear of it.
 * One failure stops none other.
 */
export async function killJobs(ctx: Context, sessionId: string, reason: string, except?: ReadonlySet<string>): Promise<void> {
  const jobs = registry(ctx)
  const live = jobs ? owned(jobs, sessionId, except) : []
  const failures: unknown[] = []
  // The waits start before the kills, so each end counts as collected.
  const collected = live.map(job => jobs!.wait(job.id, KILL_WAIT_MS, sessionId).catch(() => undefined))
  for (const job of live) try { jobs!.kill(job.id, sessionId, reason) } catch (error) { failures.push(error) }
  await Promise.all(collected)
  if (failures.length) throw new AggregateError(failures, `Killing the shell jobs of ${sessionId} failed`)
}

/**
 * Collect the end of a shell job the Session owns, so it wakes no one, until `signal` aborts.
 * @returns the job's name and status once it ended; undefined when `signal` aborted first.
 */
export async function collectJob(ctx: Context, sessionId: string, job: { id: string; name: string }, signal: AbortSignal):
  Promise<{ name: string; status: string } | undefined> {
  const jobs = registry(ctx)
  while (jobs && !signal.aborted) {
    const view = await jobs.wait(job.id, COLLECT_WAIT_MS, sessionId, signal).catch(() => undefined)
    if (!view) return undefined
    if (!running(view.status)) return { name: job.name, status: view.status }
  }
  return undefined
}

/** The worker's subagents at every depth that work now. */
async function working(ctx: Context, subagents: Subagents, agent: Agent): Promise<SessionId[]> {
  // The catalogs list every subagent the tree had; one that ended has no agent, and an idle one has no work to stop.
  return (await subagents.listDescendants(agent.id)).map(entry => entry.id as SessionId)
    .filter(id => { const child = ctx.agents.get(id); return child !== undefined && child.status !== 'idle' })
}

/**
 * What a stop of the worker's background work would end (#249): the shell jobs its Session runs, and its subagents that work
 * now or run shell jobs, each with its name and its jobs: those DSH lists in the worker's tree, its own children at the
 * bundle's default subagent depth of 1. None for a profile without subagents.
 */
export async function runningWork(ctx: Context, agent: Agent): Promise<Omit<StoppedWork, 'at'>> {
  const subagents = subagentsOf(ctx)
  const rows = subagents ? await subagents.listDescendants(agent.id) : []
  const stopped = rows.map(row => ({ row, jobs: runningJobs(ctx, row.id).map(job => job.name) })).filter(({ row, jobs }) => {
    const child = ctx.agents.get(row.id as SessionId)
    return jobs.length > 0 || (child !== undefined && child.status !== 'idle')
  })
  return { jobs: runningJobs(ctx, agent.id).map(job => job.name), subagents: stopped.map(({ row, jobs }) => {
    const name = row.name ?? row.label
    return { id: row.id, ...(name ? { name } : {}), jobs }
  }) }
}

/** The message that resumes a subagent a host stop stopped (#249): what the stop ended of it, and that it continues. */
export function resumeMessage(stopped: StoppedWork, subagent: StoppedWork['subagents'][number]): string {
  const jobs = subagent.jobs.length ? ` It ended your shell jobs: ${subagent.jobs.join('; ')}. A job's command does not run again by itself.` : ''
  return `dsh-superagent: the host restarted, and its stop (${stopped.at}) ended your turn. Your Session resumes with its history.`
    + `${jobs} Continue your work.`
}

/**
 * Send each subagent a host stop stopped its own facts (`resumeMessage`) from the worker, which resumes one that is not loaded
 * with its history (DSH's cold resume). One failure stops none other.
 * @returns each subagent DSH refused to resume, with why.
 */
export async function resumeSubagents(ctx: Context, agent: Agent, stopped: StoppedWork, signal: AbortSignal):
  Promise<{ id: string; error: string }[]> {
  const subagents = subagentsOf(ctx)
  if (!subagents) return []
  const failed: { id: string; error: string }[] = []
  for (const subagent of stopped.subagents) {
    try {
      await subagents.sendMessage(agent, subagent.id as SessionId, [{ type: 'text', text: resumeMessage(stopped, subagent) }], { signal })
    } catch (error) { failed.push({ id: subagent.id, error: String(error) }) }
  }
  return failed
}

/**
 * Send one subagent of the worker a message from the worker, as `resumeSubagents` does, resuming one that is not loaded with
 * its history (DSH's cold resume). `admit` runs after the lookup and before sending; its throw stops the send instead of
 * reading the subagent as unreachable. False when no subagents or worker agent is at hand, or DSH refuses it.
 */
export async function tellSubagent(ctx: Context, agent: Agent | undefined, targetId: string, text: string, signal: AbortSignal, admit?: () => void): Promise<boolean> {
  const subagents = subagentsOf(ctx)
  if (!subagents || !agent || targetId === agent.id) return false
  let descendants
  try {
    signal.throwIfAborted()
    descendants = await subagents.listDescendants(agent.id as SessionId)
    signal.throwIfAborted()
  } catch (error) {
    if (signal.aborted) throw error
    return false
  }
  if (!descendants.some(row => row.id === targetId)) return false
  admit?.()
  try {
    await subagents.sendMessage(agent, targetId as SessionId, [{ type: 'text', text }], { signal })
    return true
  } catch (error) {
    if (signal.aborted) throw error
    return false
  }
}

/** Whether a subagent of the worker, at any depth, works now; false for a profile without subagents. */
export async function subagentsWork(ctx: Context, agent: Agent): Promise<boolean> {
  const subagents = subagentsOf(ctx)
  return !!subagents && (await working(ctx, subagents, agent)).length > 0
}

/**
 * Interrupt the worker's running subagents at every depth and wait, for a bounded time, until the tree's work ends. An interrupted
 * subagent's end can wake the worker, so the worker's turn is cancelled after, keeping its inbox when `keepInbox`, and the
 * stop ends with that turn. The subagents stay resident and the Session still admits subagents: DSH's `drainDescendants`
 * would refuse new ones until the worker is unloaded, and the worker goes on after a hand-off and in the ticket's next
 * Assignment.
 */
export async function stopSubagents(ctx: Context, agent: Agent, keepInbox = false): Promise<void> {
  const subagents = subagentsOf(ctx)
  if (!subagents) return
  const live = await working(ctx, subagents, agent)
  if (!live.length) return
  // One failure interrupts none other, as one job's kill stops none other.
  const failures: unknown[] = []
  for (const id of live) {
    try { subagents.interrupt(id, { kind: 'ancestor', agent }) } catch (error) { failures.push(error) }
  }
  try {
    if (live.length > failures.length) await until(childrenEnd(subagents, agent), undefined, DRAIN_LIMIT_MS)
  } finally {
    if (agent.status !== 'idle') cancelled.add(agent)
    agent.cancel({ kind: 'user' }, { keepInbox })
    await until(agent.whenIdle(), undefined, DRAIN_LIMIT_MS)
  }
  if (failures.length) throw new AggregateError(failures, `Interrupting the subagents of ${agent.id} failed`)
}

/**
 * Stop what a worker runs in the background once its Assignment ends: kill its shell jobs and release its subagents (see
 * `stopSubagents`). A Session not loaded has no subagent at work. One failure stops nothing else.
 */
export async function stopBackground(ctx: Context, sessionId: string, reason: string, keepInbox = false): Promise<void> {
  const failures: unknown[] = []
  await killJobs(ctx, sessionId, reason).catch((error: unknown) => { failures.push(error) })
  const agent = ctx.agents.get(sessionId as SessionId)
  if (agent) await stopSubagents(ctx, agent, keepInbox).catch((error: unknown) => { failures.push(error) })
  if (failures.length) throw new AggregateError(failures, `Stopping the background work of ${sessionId} failed`)
}
