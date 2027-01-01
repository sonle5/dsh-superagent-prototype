/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { z } from 'zod'
import { Engine, key, latestAssignment, reasonText, UserError, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { declaredVariables, environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { hostModelCatalog } from './model-catalog.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects, Later } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { boundedResultText, eventNotice, fallbackResultText, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { resultReplyId } from '../core/replies.ts'
import { LimitHolds, budgetOf, readPaused } from './limit-holds.ts'
import { TicketMeters } from './ticket-meter.ts'
import { LivePages } from './live-page.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  /** The model routes and GitHub tokens whose latest call failed a shared limit, until a probe works or a person resumes them. */
  readonly limits: LimitHolds
  /** The meter keys of tickets with a token budget, which the gateway gives and ends. */
  readonly meters: TicketMeters
  /** The pages this deployment's page command prints for the people who look at its tickets. */
  readonly livePages: LivePages
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const board = this.board
      // The token's login comes from the deployment; a GitHub read waits while its hold or its budget keeps reads back, and
      // every response's rate-limit headers show in its budget. Holds exist before the Commands that report to them.
      const limits = this.limits = new LimitHolds({ store, context: ctx, health: board.claim('limits'), lifetime: this.lifetime,
        closing: () => this.closing(), masterId,
        // A probe is one spare turn on the held route, in a waiting worker's own Session or in the main Session.
        probe: (sessionId, route, text) => this.sessions.probe(sessionId, route, text),
        // A held token's probe is a read of its own, which the hold does not keep back: `gh api rate_limit` shows its budget.
        probeGithub: () => this.probeGithubToken(),
        // The main Session probes only while it has no work of its own; otherwise a spare probe Session does.
        mainBusy: () => this.ctx.agents.get(masterId as SessionId)?.status === 'running',
        waiting: () => this.executor.heldTickets(),
        // A hold's end, or a person's Resume now, starts a waiting ticket again on whatever route the settings name then, but
        // only once no Executor route is held: another route's hold, or the GitHub token's, starts nothing.
        resumed: ticketId => { if (!limits.executorWaiting()) this.executor.resumeHeld(ticketId) } })
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime,
        { started: () => setup.configured() ? Date.parse(setup.deployment.github.linked ?? '') || 0 : undefined,
          login: () => setup.configured() ? setup.deployment.github.login : undefined,
          waiting: login => limits.githubWaiting(login), response: headers => this.githubResponse(headers) })
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const meters = this.meters = new TicketMeters(store)
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        stateDir: machine.stateDir, lifetime: this.lifetime, limits, meters,
        closing: () => this.closing(), environment: ticket => ticket ? environment(ticket) : deployed() ?? [],
        variables: () => declaredVariables(sources).flatMap(({ variables }) => variables),
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      const livePages = this.livePages = new LivePages({ context: ctx, store, machine, lifetime: this.lifetime, environment })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger), limits, meters, livePages })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      effects.handle('result-fallback', async result => {
        if (result.state === 'dropped') return
        const agent = ctx.agents.get(masterId as SessionId)
        if (!agent) throw new Later('The orchestrator Session is not available')
        if (agent.status === 'running') throw new Later('The orchestrator is still processing the worker report')
        const ticket = store.tickets.get(result.ticketId)
        const latest = ticket ? latestAssignment(ticket)?.report : undefined
        if (!ticket || !latest || latest.at !== result.reportAt) return
        if (store.replyStatus(resultReplyId(ticket.id, { at: result.reportAt, state: result.state, summary: result.summary }))) return
        // A turn's own words go out as they are, bounded like any result; only a worker's report takes a lead its state gives.
        const source = store.triggers.get(ticket.origin.triggerId)?.channel?.source
        const text = result.state === 'waiting' ? boundedResultText(result, source) : fallbackResultText(result, source)
        try {
          engine.reply({ purpose: 'result', ticketId: ticket.id, text })
        } catch (error) {
          // Replies refuses a result for a ticket it does not deliver, such as one that ended with a closed PR; a retry
          // would be refused the same way.
          if (error instanceof UserError && error.code === 'notReady') return
          throw error
        }
        await outbox.sent()
      }, { retry: [2_000, 60_000], quiet: true })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources,
        github: () => {
          const login = setup.configured() ? setup.deployment.github.login : undefined
          const budget = login === undefined ? undefined : this.limits.budget(login)
          return { ...login === undefined ? {} : { login }, readsWait: this.limits.githubWaiting(login), ...budget === undefined ? {} : { budget } }
        },
        get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /**
   * Records the GitHub token budget one response states, from the rate-limit headers of every `gh` call, in the state
   * directory for the GitHub Source's reads to see. A secondary rate limit or a 429 holds the token; a response that shows it
   * has its budget back ends that hold.
   */
  githubResponse(headers: Record<string, string | undefined>): void {
    const login = this.setup.configured() ? this.setup.deployment.github.login : 'the agent'
    const budget = budgetOf(headers)
    if (budget) {
      if (this.setup.configured()) {
        // A token linked again starts a new budget: what was written down for another one is not this token's.
        const started = Date.parse(this.setup.deployment.github.linked ?? '') || 0
        const budgets = (this.store.get(KV.github.budgets) ?? []).filter(item => item.login !== login && item.started !== started)
        this.store.set(KV.github.budgets, [...budgets, { login, started, budget }])
        this.limits.noteBudget(login, budget, started)
      } else this.limits.noteBudget(login, budget)
      // A token whose budget is spent resets on its own: its reads wait until a response shows the budget again.
      if (readPaused(budget)) return
    }
    // A 429 or a secondary rate limit is no spendable budget, and nothing states when it ends: the token is held, and its
    // probe reads it again on backoff. A 401 is no hold — waiting does not renew a credential — so it fails the read as
    // before, and the account's own status is where a person sees it.
    const status = Number(headers.status ?? 0), message = headers.message ?? ''
    if (status === 429 || (status === 403 && /secondary rate limit|abuse detection|API rate limit exceeded/i.test(message))
      || /secondary rate limit|abuse detection/i.test(message)) {
      this.limits.holdGithub(login, `${status || 403} ${message || 'rate limited'}`)
    }
  }
  /**
   * Probes the agent's GitHub token with one read of its own — `gh api rate_limit` — whatever hold may keep the Source's reads
   * back. A response shows the token's budget again, which ends its hold; a refusal is the probe's failure, and its status
   * and message are recorded as any other response's would be.
   */
  private async probeGithubToken(): Promise<void> {
    if (!this.setup.configured()) throw new Error('The GitHub token is not resolved yet')
    await this.commands.user(z.unknown(), 'rate_limit')
  }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    // A main Session turn that ends with candidates undecided gets one reminder each; a later wake reruns the turn.
    this.disposers.push(this.ctx.on('agent/status', ({ agent, status }) => {
      if (agent.id !== this.masterId || status !== 'idle' || this.closing() || this.paused()) return
      this.assessor.turnEnded().catch(error => { this.ctx.logger.warn('undecided candidate reminder failed: %s', error) })
    }))
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    // Repair workers persisted before their Executor model changed. A cold Session is not decorated until its first request,
    // so without this pass the visible route and next request would retain the prior model after a restart.
    await this.sessions.applyRoleModel('worker', this.store.settings().executor.model)
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    // The holds a restart kept probe again, and a token linked again starts a new budget.
    this.limits.started = Date.parse(this.setup.deployment.github.linked ?? '') || 0
    this.limits.restore()
    this.limits.readBudgets(this.limits.started!)
    // A switch of provider, model or credential ends the holds on the old route at once, and the tickets that waited go on.
    this.settings.listen(settings => this.limits.settingsChanged(settings))
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes,
      meters, livePages } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, meters, livePages,
      get limits() { return runtime.limits },
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => hostModelCatalog(this.ctx) }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
