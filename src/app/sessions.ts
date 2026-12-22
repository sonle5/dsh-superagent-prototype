/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions, ticketOfSession, workerSessionId } from '../executor/dsh.ts'
import { NO_PUSH, TICKET_TMPDIR, ticketTemp } from '../infra/environment.ts'
import type { HealthEntry } from '../infra/health.ts'
import type { RoleModel } from '../policy.ts'
import type { VariableSpec } from '../sources/kind.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects, ResultSettlement } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { applyRoleModel as applyAgentRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, teamSection, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import type { TicketMeters } from './ticket-meter.ts'
import type { LimitHolds, RouteIdentity } from './limit-holds.ts'
import { KV } from '../kv.ts'
import type { ProviderCooldown } from '../core/model.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import { coolingDown } from '../executor/dsh.ts'

/**
 * How long after the last cooldown a failure of the same provider still belongs to the same outage. A successful model call
 * ends the outage sooner, whatever this window says.
 */
const OUTAGE_WINDOW_MS = 24 * 60 * 60_000

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  /** The state directory, in which a spare probe Session keeps its workspace. */
  readonly stateDir: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /**
   * Execution environment variables for `ticket`, rendered into its worker's system prompt and set in its agents' shells;
   * without one, those of the deployment, which the main Session has.
   */
  environment(ticket?: Ticket): Variable[]
  /** Every execution environment variable the Executor and the installed Sources declare. */
  variables(): VariableSpec[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
  /** Records how a probe turn's route stood: a turn that worked ends the route's hold, one that failed holds it again. */
  readonly limits: Pick<LimitHolds, 'probeEnded'>
  /** The route on which a metered Ticket's worker and its subagents reach the model: its meter key's. */
  readonly meters: Pick<TicketMeters, 'route'>
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true }
/** What Sessions uses of DSH's `shellEnv` registry, which sets each registered `DSH_*` variable on every shell tool command. */
interface ShellEnv {
  register(contributor: { name: string; variables: Record<string, { description: string }>; resolve(execution: { agent?: Agent }): Record<string, string> }): () => void
}

/**
 * What a managed Session is for: the main Session (`orchestrator`), a Ticket's Executor Session (`worker`), or a spare probe
 * Session (`probe`), which runs no Ticket and probes a held model route.
 */
export type SessionRole = 'orchestrator' | 'worker' | 'probe'
/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * `git push` at a command position, as `SLEEP` places it, after any `NAME=value` assignments and with git's global options
 * such as `-C <path>` before `push`.
 */
const GIT_PUSH = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:\S*\/)?git(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+push\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  /**
   * The probe turn each Session runs, until a turn of that Session completes or fails: the route it probes, and whether the
   * Session took the message that carries it. The turn's end needs no turn number, which a merged steer or a person's own
   * message would make ambiguous. Another end proves nothing of the route, such as that of the turn `spare` cancels, which
   * can end after the probe arrived; DSH then runs the probe as a turn of its own.
   */
  private readonly probing = new Map<string, { route: RouteIdentity; requestId: string; accepted: boolean; done: PromiseWithResolvers<void>
    ceiling: ReturnType<typeof setTimeout> }>()
  /** Workers currently held for a model provider cooldown, and the provider and model each waits for, until a turn ends. */
  private readonly cooling = new Map<string, { provider: string; model?: string }>()
  /** The time of the latest `models` health write, which DSH records with the entry. */
  private healthAt = 0
  /** When the ongoing outage saw its latest cooldown, and when it began; 0 while no outage is on. */
  private outageAt = 0
  private outageSince = ''
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context, host.masterId)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', async ({ text, result }, requestId) => {
      await this.prompt(host.masterId, requestId, text, 'steer')
      if (result) host.effects.enqueue('result-fallback', requestId, result)
    }, { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
    // One notice per provider cooldown for the whole deployment, however many workers it holds back: the outage is the
    // provider's, so no ticket, Issue or pull request hears of it. A cooldown recorded before the notice ran replaces it,
    // so the main Session hears of the one outage once, with the latest of its refusals.
    host.effects.handle('outage', (value, name) => this.inject(name, value, 'The model provider is cooling down', true), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    // A worker held by a provider cooldown is a pending state of the run, not a ticket failure to report: the deployment
    // notices it once per outage, from the first turn DSH holds for the provider, and reads every Session's events — DSH
    // hands a Session its own events from the Session's scope, which a listener on every Session hears here.
    ctx.on('session/event', (session, event) => this.cooldown(session.id, event))
    ctx.on('session/event', (session, event) => {
      // The turn that carried a probe ends here with what its route did, also in a spare probe Session, which runs no Ticket
      // and so has no binding. Only a turn that completed or failed shows that: the probe waits through any other end.
      const probe = event.type === 'turn/end' && this.probing.get(session.id)?.accepted === true ? this.probing.get(session.id) : undefined
      const reason = probe && (event.data as { reason?: { kind?: unknown; error?: unknown } }).reason
      if (probe && (reason?.kind === 'completed' || reason?.kind === 'error')) {
        this.probing.delete(session.id)
        clearTimeout(probe.ceiling)
        const failure = reason.kind === 'error' ? reason.error ?? new Error('The probe turn failed') : undefined
        this.host.limits.probeEnded(session.id, failure)
        if (failure === undefined) probe.done.resolve()
        else probe.done.reject(failure)
      }
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Each shell command of a ticket's worker, of the subagents under it and of the main Session has the execution variables
    // its prompt lists, as DSH removes every other `DSH_*` variable from a shell's environment. A ticket's also carries the
    // ticket's temporary directory, which the file BASH_ENV names makes its TMPDIR.
    ctx.inject(['shellEnv'], child => {
      const shellEnv = child.get('shellEnv') as ShellEnv, { host } = this
      child.effect(() => shellEnv.register({
        name: 'dsh-superagent',
        // DSH refuses a command that gets a variable not declared here, which it reads at each command: a Source installed
        // since declares its own.
        get variables(): Record<string, { description: string }> {
          return { ...Object.fromEntries(host.variables().map(({ key, description }) => [key, { description: description.en }])),
            [TICKET_TMPDIR]: { description: 'The ticket\'s temporary directory, which TMPDIR names' } }
        },
        resolve: ({ agent }): Record<string, string> => {
          const ticketId = agent && (ticketOfSession(agent.id) ?? this.parentTicketId(agent))
          const ticket = ticketId === undefined ? undefined : host.store.tickets.get(ticketId)
          if (!ticket && agent?.id !== host.masterId) return {}
          const values = Object.fromEntries(host.environment(ticket).map(({ key, value }) => [key, value])), name = ticket?.execution?.name
          return name ? { ...values, [TICKET_TMPDIR]: ticketTemp(host.stateDir, name) } : values
        },
      }))
    })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`. */
  async ensure(id: string, cwd: string, title: string, role: SessionRole): Promise<Agent> {
    const ctx = this.ctx
    // A probe turn the previous process left unanswered does not count as a check of the route.
    this.probing.delete(id)
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'orchestrator' ? ROUTER_PRESET : WORKER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    // A probe Session runs on no role's route of its own: each probe retargets it to the route it checks.
    await applyAgentRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model
      : role === 'worker' ? this.workerModel(id, settings.executor.model) : null)
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    this.agentDelivery.recover(result.agent)
    return result.agent
  }
  /** Retarget every managed Session for `role`, including idle workers persisted for an open Ticket. */
  async applyRoleModel(role: 'orchestrator' | 'worker', model: RoleModel | null): Promise<void> {
    const ctx = this.ctx
    const agents = new Map<string, Agent>()
    if (role === 'orchestrator') {
      const agent = ctx.agents.get(this.host.masterId as SessionId)
      if (agent) agents.set(agent.id, agent)
    } else {
      for (const agent of this.bindings.keys()) if (ticketOfSession(agent.id)) agents.set(agent.id, agent)
      // A worker Session viewed without being activated is only a persisted log and projection. Resolve each worker of an
      // open Ticket before changing its role so the pending route and the visible model selector change together.
      for (const ticket of this.host.store.tickets.open()) {
        const id = workerSessionId(ticket.id)
        if (agents.has(id)) continue
        const result = await ctx.sessionController.resolveAgent(id as SessionId)
        if ('error' in result) {
          if (result.error.code === 'session/not-found') continue
          throw result.error
        }
        agents.set(result.agent.id, result.agent)
      }
    }
    await Promise.all([...agents.values()].map(agent => applyAgentRoleModel(ctx, agent, role === 'worker' ? this.workerModel(agent.id, model)
      : model)))
  }
  /** The route of worker Session `id` for the Executor route `model`: a metered Ticket's goes through its meter key. */
  private workerModel(id: string, model: RoleModel | null): RoleModel | null {
    const ticketId = ticketOfSession(id)
    return ticketId === undefined ? model : this.host.meters.route(ticketId, model)
  }
  /**
   * The spare probe Session `sessionId`, made for its first probe under the same locked-down worker preset as a Ticket's and
   * running no Ticket. Its turn is ended before each probe, so that no turn it left running, such as one DSH never reported
   * the end of, can answer the next probe: the spare Session's turns speak to nobody.
   */
  private async spare(sessionId: string): Promise<Agent> {
    this.ctx.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
    return this.ensure(sessionId, this.host.stateDir, 'dsh-superagent probe', 'probe')
  }
  /** The Agent of the existing Session `sessionId`. */
  private async resolved(sessionId: string): Promise<Agent> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    return result.agent
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /**
   * Probes `route` with one spare turn of `sessionId`: the turn runs on that route, whatever the Session ran on before, and
   * the promise resolves when the turn completes. It rejects with the error the turn failed on, so a route that still fails
   * settles as failed, or with the error of starting the probe, which settles no turn. A turn that ends otherwise, such as a
   * cancelled one, settles nothing.
   */
  async probe(sessionId: string, route: RouteIdentity, text: string): Promise<void> {
    const { context: ctx, masterId } = this.host
    // A spare probe Session is made for its turn, under the same locked-down worker preset as a Ticket's, and runs no Ticket.
    const agent = sessionId === masterId
      ? await this.resolved(sessionId)
      : await this.spare(sessionId)
    const requestId = `probe:${new Date().toISOString()}`
    // A probe no turn completes or fails, such as one DSH never reports the end of, frees the Session's place for the next
    // probe after a conservative while: an hour is longer than a spare turn takes, and the route's own hold keeps the ticket
    // waiting meanwhile.
    const entry = { route: { ...route }, requestId, accepted: false, done: Promise.withResolvers<void>(),
      ceiling: setTimeout(() => { if (this.probing.get(sessionId) === entry) this.probing.delete(sessionId) }, PROBE_CEILING_MS) }
    ;(entry.ceiling as { unref?: () => void }).unref?.()
    // The probe's turn can end, and fail, before this call reaches `await entry.done.promise` below, which still rethrows it.
    entry.done.promise.catch(() => { /* Awaited below; this only keeps an early failure from counting as unhandled. */ })
    // One spare turn per Session: a probe still out, such as one DSH never reported the end of, gives up its place first.
    this.probing.set(sessionId, entry)
    try {
      await applyAgentRoleModel(ctx, agent, probeRole(route))
      await this.prompt(sessionId, requestId, text, 'steer', undefined, () => { entry.accepted = true })
    } catch (error) {
      // The error is this call's own result: no turn started, so nothing awaits `done`, and rejecting it would crash the process.
      if (this.probing.get(sessionId) === entry) this.probing.delete(sessionId)
      throw error
    }
    await entry.done.promise
    // The main Session runs on the deployment's Eval route, which a probe of another route left it on: it goes back.
    if (sessionId === masterId) await applyAgentRoleModel(ctx, agent, this.host.store.settings().eval.model).catch(() => { /* Retargeted at its next turn. */ })
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string, result?: ResultSettlement): void {
    this.host.effects.enqueue('relay', requestId, { text, ...result ? { result } : {} })
  }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /**
   * Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. A `once` notice
   * is named by its name alone, so the main Session hears of it once, as an outage it can only hear of once, however many
   * of its payloads a pass queued.
   */
  private async inject(name: string, value: Record<string, unknown>, summary: string, once = false): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, once ? `notice:${name}` : `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  /**
   * Records a model provider cooldown on the `models` health entry and notifies the main Session of it once per outage: a
   * cooldown more than a day after the last one starts a new outage, whose notice names the provider and model, and so does
   * one after a call any Session made successfully since. A model message any Session produces ends the outage, and the wait
   * of the Session it came from.
   */
  private cooldown(sessionId: string, event: unknown): void {
    const known = event as { type: string; time?: unknown; data?: unknown }
    // DSH records when each event happened; one of no time, such as a Session seed, is no call of the provider's.
    if (typeof known.time !== 'number' || !Number.isFinite(known.time)) return
    const at = new Date(known.time).toISOString()
    if (known.type !== 'llm/retry') {
      if (known.type !== 'assistant/message') return
      // The first model message after the outage started is the call that ended it; until then, one an older log recorded.
      if (known.time <= this.outageAt) return
      const outage = this.outageAt > 0, waiting = [...this.cooling.values()].length > 0
      this.outageAt = 0
      this.cooling.clear()
      if (!outage && !waiting) return
      this.updateModelHealth(Math.max(known.time, this.healthAt))
      return
    }
    const failure = (known.data as { failure?: unknown } | undefined)?.failure, route = coolingDown(failure)
    if (!route) return
    this.cooling.set(sessionId, route)
    // A cooldown inside the day of the last one belongs to the same outage: its notice was already sent.
    const since = this.outageAt > 0 && known.time - this.outageAt < OUTAGE_WINDOW_MS ? this.outageSince : at
    this.outageAt = known.time
    this.outageSince = since
    this.host.store.set(KV.runtime.modelCooldown, { since, at })
    this.updateModelHealth(Math.max(known.time, this.healthAt))
    this.host.effects.enqueue('outage', `outage:${route.provider}:${since}`, {
      provider_cooldown: { ...route, since, at },
      note: 'Workers held by this outage retry in place while the provider cools down, and their tickets keep their state and claim. '
        + 'No ticket, Issue or pull request has been told of it. If the waits run out, their runs report the provider failure.',
    })
  }
  /** The outage at `time`, while it is less than a day old and no call succeeded after it: the latest cooldown. */
  private outage(time: number): ProviderCooldown | undefined {
    return this.outageAt > 0 && time - this.outageAt < OUTAGE_WINDOW_MS ? { since: this.outageSince, at: new Date(this.outageAt).toISOString() } : undefined
  }
  /**
   * The `models` health entry at `time`: the Sessions over their budget, the cooldowns they wait for, and an ongoing outage.
   * Other triggers refresh it at the current time, and the latest write keeps its own time for later refreshes of the same
   * state, so an entry does not go back in time when a Session is decorated after the event that told of it.
   */
  private updateModelHealth(time = Date.now()): void {
    this.healthAt = Math.max(this.healthAt, time)
    const retries = this.retryHealth.list(), cooldowns = [...this.cooling.values()], outage = this.outage(time)
    const detail = [
      ...retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`),
      ...(retries.length > 5 ? [`${retries.length - 5} more Sessions over their budget`] : []),
      ...(cooldowns.length ? [`${cooldowns.length} ${cooldowns.length === 1 ? 'Session is' : 'Sessions are'} waiting for ${[...new Set(cooldowns.map(route => route.model ? `${route.provider}/${route.model}` : route.provider))].join(', ')} to cool down`]
        : outage ? [`The model provider cooled down since ${outage.since}, and no managed Session has called it successfully since`] : []),
    ].join('; ')
    this.host.health.set(detail ? { state: 'error', detail, at: new Date(time).toISOString() }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry or a provider cooldown', at: new Date(time).toISOString() })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const ctx = this.ctx, host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { await this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    // The health entry counts the workers waiting for a provider, which DSH decorates after the event that told of it.
    queueMicrotask(() => { if (!this.host.closing()) this.updateModelHealth() })
    const settings = host.store.settings()
    await applyAgentRoleModel(ctx, agent, master ? settings.eval.model : this.workerModel(agent.id, settings.executor.model))
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, tool.execute)
    if (master) {
      binding.disposers.push(agent.ctx.tools.restrict({ allow: ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill'] }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A ticket that a GitHub review request started may not run `git push` in bash or pwsh, since its deliverable is the
   * review; the check matches the command text, and the `git` shim refuses a push that a script runs in the ticket's directory. A failed or blocked worker keeps its
   * tools, so a person may continue it in its Session; only automated input waits (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    const allow = WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent))
    return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(execution => {
      const current = store.tickets.get(ticketId)
      if (!current || !liveTicket(current)) return 'Ticket ended; new work needs a new authorized ticket'
      const command = (execution.arguments as { command?: unknown } | undefined)?.command
      if ((execution.name !== 'bash' && execution.name !== 'pwsh') || typeof command !== 'string' || !GIT_PUSH.test(command)) return undefined
      const source = store.triggers.get(current.origin.triggerId)
      return source?.source === 'github' && source.meta.kind === 'review_request' ? NO_PUSH : undefined
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. A metered ticket's
   * subagent reaches the model through the ticket's meter key, also one started on another route. Its prompt holds the
   * team's goal, as saved now, at each of its model requests. Any other agent is left as it is.
   */
  private async limitSubagent(agent: Agent): Promise<void> {
    const ticketId = this.parentTicketId(agent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    const goal = agent.ctx.systemPrompt.section({ name: 'dsh-superagent-goal', order: 9999, interpolate: false,
      text: () => teamSection(this.host.prompts.current().config, 'goal') })
    this.bindings.set(agent, { disposers: [...this.workOnly(agent, ticketId), goal], subagent: true })
    const { provider, model, reasoningEffort } = agent.options
    const own = provider && model ? { provider, model, ...reasoningEffort ? { reasoningEffort } : {} } : null
    const route = this.host.meters.route(ticketId, own)
    if (route && route.provider !== own?.provider) await applyAgentRoleModel(this.ctx, agent, route)
  }
  /** The ticket of the Executor Session that `agent` is a subagent of, directly or through up to 8 further subagents. */
  private parentTicketId(agent: Agent): string | undefined {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    return parent === undefined ? undefined : ticketOfSession(parent)
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' || name === 'code-writing' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
/** How long a probe waits for DSH to report its turn's end before the Session is free to probe again. */
const PROBE_CEILING_MS = 60 * 60_000
/** A probe's role model: the route's provider and model, with its reasoning effort when it has one. */
const probeRole = (route: RouteIdentity): RoleModel => ({ provider: route.provider, model: route.model,
  ...route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {} })
