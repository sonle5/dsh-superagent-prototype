/**
 * Typed fake management API server for panel tests. Implements every route in `src/app/api.ts` and records any
 * undeclared query parameter or body mismatch in `server.misuse`, which `usePanelServer` asserts is empty after each test.
 */
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { z } from 'zod'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { SUBSCRIPTION_PROVIDERS, type Api, type ApiResponse, type RouteParams, type SubscriptionProvider } from '../../src/app/api.ts'
import type { LivePage, LivePageView } from '../../src/app/live-page.ts'
import { SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInPart, builtInParts, composePrompt, composeSkill, defaultPrompts,
  environmentSection, policySection, promptParts } from '../../src/app/prompts.ts'
import type { DroppedReply, FleetView, HistoryView, Problem, PromptsView, SetupView, SourceStatusRow, SourceView, StateView, ThreadPageView,
  ThreadRow, TicketPageView,
  TicketRow, TicketStage,
  TriggerRow } from '../../src/client/api.ts'
import { SETUP_FIELDS } from '../../src/deployment.ts'
import { EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema } from '../../src/policy.ts'
import { SetupError, type SetupCode } from '../../src/setup.ts'
import { feishuChannel } from '../../src/sources/feishu-trigger.ts'
import { githubChannel } from '../../src/sources/github-trigger.ts'
import { feishuKind } from '../../src/sources/feishu.ts'
import { githubKind } from '../../src/sources/github.ts'
import type { Health } from '../../src/sources/host.ts'
import type { SourceKind } from '../../src/sources/kind.ts'
import { testDeployment } from './deployment.ts'

export const MEMBER = 'ou_alice'
const ALLOWED: Record<string, { id: string; name?: string }[]> = { feishu: [{ id: MEMBER, name: 'Alice' }], github: [{ id: 'alice' }] }
type Actor = TriggerRow['actor']
/** Resolve an actor display label using the fixture policy's allowed list or the source kind's unnamed fallback. */
export function actor(source: string, id: string, human = true): Actor {
  if (!id) return { source, id }
  const entry = ALLOWED[source]?.find(item => item.id.toLowerCase() === id.toLowerCase())
  const unnamed = source === 'feishu' ? feishuKind.policy?.unnamed : undefined
  const name = entry ? entry.name || entry.id : unnamed ? undefined : id
  return { source, id, name: name ? { zh: name, en: name } : human ? unnamed!.person : unnamed!.bot }
}
type TicketFields = Omit<TicketRow, 'stage' | 'action'>
type ProviderControlView = ApiResponse<'GET fleet/:id/providers'>
type ModelProxyView = ApiResponse<'GET gateway/model-proxy'>
const TICKET = {
  id: 't1', title: '修复回归', state: 'open', actions: { retry: false, stop: true }, strength: 'explicit', ended: undefined,
  attention: undefined, assignments: 1, inputs: 2, undelivered: 0, deliveryError: undefined, sessionId: 'worker-t1', directory: '/w/t1',
  summary: 'working on it', createdAt: '2026-09-22T00:00:00Z', updatedAt: '2026-09-23T00:00:00Z',
  threads: [{ key: 'github:42', source: 'github', title: '#42 Fix login', url: 'https://github.com/acme/widgets/pull/42',
    facts: { number: { value: '#42' }, ci: { label: { zh: 'CI 失败', en: 'CI failed' }, value: '1', problem: true } } }],
} satisfies TicketFields
export const ticketSummary = (fields: Partial<TicketFields> = {}, stage: TicketStage = { stage: 'working' }): TicketRow =>
  ({ ...TICKET, ...fields, ...stage })
export const threadSummary = (fields: Partial<ThreadRow> = {}): ThreadRow => ({
  key: 'feishu:oc_1:om_root', source: 'feishu', title: '这个文案好奇怪', stage: 'subscribed', latest: undefined, lastAt: '2026-09-23T00:00:00Z',
  createdAt: '2026-09-22T00:00:00Z', subscriptions: 1, tickets: [{ id: 't1', title: '修复回归', state: 'open' }], evaluating: undefined,
  pending: 0, pollError: undefined, url: undefined, facts: { chat: { value: '团队群' } }, ...fields,
})
type TriggerFields = Partial<Omit<TriggerRow, 'disposition' | 'actions'>> & { disposition?: Partial<TriggerRow['disposition']> }
/** Build a trigger row on the default thread and compute `actions.requeue` using the host's eligibility rules. */
export function trigger(id: string, at: string, { disposition, ...fields }: TriggerFields = {}): TriggerRow {
  const row = { id, source: 'feishu', actor: actor('feishu', MEMBER), human: true, at, text: `message ${id}`, preview: `message ${id}`,
    url: undefined, threads: ['feishu:oc_1:om_root'], ...fields,
    disposition: { queued: false, evaluating: false, delivered: false, filtered: undefined, fanout: [], handbacks: [], decision: undefined,
      ...disposition } }
  return { ...row, actions: { requeue: requeueable(row) } }
}
const requeueable = ({ human, disposition: d }: Pick<TriggerRow, 'human' | 'disposition'>) => human && !d.queued && !d.evaluating
  && (!!d.filtered || d.decision?.outcome === 'unavailable' || d.delivered || (d.fanout.length > 0 && !d.decision))
type SearchItem = ApiResponse<'GET search'>['items'][number]
export function found(id: string, at: string, { threadTitle, filtered,
  ...fields }: TriggerFields & { threadTitle?: string; filtered?: string } = {}): SearchItem {
  const { text: _text, ...result } = trigger(id, at, fields)
  return filtered === undefined ? { ...result, threadTitle } : { ...result, threadTitle: undefined, filtered }
}
export const promptVersion = (revision: number, config: PromptsView['current']['config']): PromptsView['current'] =>
  ({ revision, previousRevision: revision ? revision - 1 : null, savedAt: '', source: 'panel', config })
/** Build a dropped outbound reply fixture (`feishu` replies to `oc_1`/`om_root`; `github` comments on PR #42). */
export const droppedReply = (id: string, hoursAgo: number, source: 'feishu' | 'github', reason: DroppedReply['dropped']['reason'],
  { ticket, thread }: { ticket?: DroppedReply['ticket']; thread?: false } = {}): DroppedReply => ({
  id, preview: `Reply ${id}`, kind: 'reply',
  channel: source === 'feishu' ? feishuChannel('oc_1', 'om_root') : githubChannel(42),
  dropped: { at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), reason }, ...ticket ? { ticket } : {},
  ...thread === false ? {} : { thread: source === 'feishu' ? 'feishu:oc_1:om_root' : 'github:42' },
})
const dayAgo = () => new Date(Date.now() - 86_400_000).toISOString()
export const problemOf = (code: SetupCode, values: Record<string, string> = {}) => new SetupError(code, values).problem
// The kinds' configurations differ, and the fake reads them only as the records the views carry.
const KINDS = [feishuKind, githubKind] as unknown as SourceKind[]
export const MACHINE = { stateDir: '/srv/dsh-superagent', promptMaxChars: 100000, admissionContextMaxPages: 10,
  admissionContextTimeoutMs: 15000 }

type Settings = ReturnType<typeof SettingsSchema.parse>
export interface PanelServer {
  joined?: Record<string, string>; joining?: Record<string, string>
  joinError?: string
  settings: Settings; revisions: Record<string, number>
  prompts: PromptsView
  tickets: { open: TicketRow[]; ended: TicketRow[] }; ticketDetails: Record<string, TicketPageView>
  /** Each Ticket's live page, whole; the answer leaves out what the request names, as the host's does. */
  livePages: Record<string, Omit<LivePageView, 'page'> & { page?: LivePage }>
  threads: ThreadRow[]
  threadPages: (key: string, query: { before?: string; around?: string }) => ThreadPageView | undefined
  person: TicketRow[]; search: Pick<ApiResponse<'GET search'>, 'items' | 'threads'>; history: HistoryView
  requests: { path: string; method: string; body?: unknown }[]
  /** Requests with undeclared query params or invalid body presence; asserted empty after each test. */
  misuse: string[]
  queued: Set<string>
  searching?: (query: string) => Promise<void>
  setup: SetupView
  health: Record<string, Health>
  /** When true, all API requests return an empty 404 to simulate the host plugin being stopped. */
  down: boolean
  /** Return an empty 404 only for routes scoped to this deployment. */
  downDeployment?: string
  /** Count of responses not yet consumed by the client. */
  pending: number
  form?: ConfigForm<Record<string, unknown>> | undefined
  opened: string[]
  dropped: DroppedReply[]
  failing: Extract<Problem, { kind: 'outgoing' }>['outgoing'][]
  fleet: FleetView
  gatewayStatus: ApiResponse<'GET gateway/status'>
  /** Answer to the next agent-account device poll. */
  agentSession: ApiResponse<'POST gateway/deployment/:id/agent-session'>
  /** The person's connected clusters, as the gateway index lists them. */
  clusters: ApiResponse<'GET gateway/deployment/:id/clusters'>['clusters']
  /** Every cluster connect form the panel sent, in order. */
  clusterForms: Api['POST gateway/deployment/:id/clusters']['body'][]
  /** Gateway address of the device sign-in in progress, as the controller remembers it. */
  gatewaySignIn?: string
  modelProxy: ModelProxyView
  /** Each provider's subscription sign-in, as its status route answers. */
  logins: Record<SubscriptionProvider, ApiResponse<'GET gateway/model-proxy/:provider/status'>>
  /** Redacted provider-control views keyed by deployment id. */
  providerControls: Record<string, ProviderControlView>
  /** Replaces the default model catalog, such as an empty one for a deployment without providers. */
  models?: ApiResponse<'GET models'>
  /** Hold the initial Fleet response while a test exercises panel startup. */
  fleetLoading?: Promise<void>
  /** Reject repository-scoped routes that omit their deployment prefix, as the controller does before selection. */
  requiresDeploymentPrefix?: boolean
  /** The model routes and GitHub token the state view reports as held. */
  holds: StateView['holds']
}
export let server: PanelServer

function resolved() {
  const accounts = server.setup.accounts
  return accounts ? testDeployment({ repository: accounts.repository, github: { cli: '/bin/false', login: accounts.agent, noreply: '' },
    ...accounts.feishu ? { feishu: { cli: '/bin/false', ...accounts.feishu } } : { feishu: undefined } }) : undefined
}
/** Default source health: paused during setup; Feishu defaults to `socket closed` unless overridden or paused by setup. */
function healthOf(name: string): Health {
  if (server.setup.problem) return { state: 'paused', detail: 'Waiting for setup', code: 'setupPending' }
  if (server.health[name]) return server.health[name]
  if (name !== 'feishu') return { state: 'ready', detail: '' }
  return server.setup.feishuProblem ? { state: 'paused', detail: server.setup.feishuProblem.detail } : { state: 'error',
    detail: 'socket closed' }
}
const problemOf_ = (id: string) => [server.setup.problem, server.setup.feishuProblem].find(item => item?.place === id) ?? undefined
function sourceSettings(): SourceView[] {
  return KINDS.map(kind => {
    const config = kind.schema.parse(server.settings.sources[kind.kind]?.config ?? {})
    const problem = problemOf_(kind.kind)
    const { admission: _admission, ...part } = server.settings.policy.sources[kind.kind] ?? { allowed: [], admission: {} }
    const sync = kind.policy?.sync && { label: kind.policy.sync.label, ready: kind.policy.sync.ready(kind.policy.schema.parse(part)),
      health: server.health[`sync:${kind.kind}`] }
    const policy = kind.policy && { fields: kind.policy.fields, explicit: kind.policy.explicit, ...kind.policy.rows
      ? { rows: kind.policy.rows(config) } : {}, ...sync ? { sync } : {} }
    return { id: kind.kind, kind: kind.kind, title: kind.title, description: kind.description, installed: true,
      value: { enabled: server.settings.sources[kind.kind]?.enabled ?? true, config },
        revision: server.revisions[`source:${kind.kind}`] ?? 0,
      restarts: SETUP_FIELDS[kind.kind] ?? [], fields: kind.fields, facts: kind.facts?.(resolved()) ?? {},
      labels: kind.kind === 'feishu' ? { oc_team: '团队群', oc_other: '另一个群', ...server.joined } : {}, ...problem ? { problem } : {},
      ...policy ? { policy } : {} }
  })
}
function sourceStatuses(): SourceStatusRow[] {
  return KINDS.map(kind => {
    const enabled = server.settings.sources[kind.kind]?.enabled ?? true
    const health = kind.health.map(name => ({ name, ...healthOf(name) }))
    const problem = problemOf_(kind.kind)
    const state = !enabled ? 'off' : problem || health.some(item => item.state === 'error') ? 'error' : server.setup.problem ? 'setup'
      : health.some(item => item.state === 'starting') ? 'starting' : health.some(item => item.state === 'paused') ? 'paused' : 'ready'
    const feishu = kind.kind === 'feishu'
    return { id: kind.kind, title: kind.title, installed: true, enabled, state, health, ...problem ? { problem } : {},
      stats: { received: feishu ? 12 : 0, filtered: feishu ? 2 : 0, lastAt: '2026-09-23T00:00:00Z' },
      filtered: feishu ? [] : [{ id: 'e9', at: '2026-09-23T00:02:00Z', actor: actor('github', 'someone'), preview: 'looks wrong',
        reason: { code: 'source_disabled' } }],
      dropped: server.dropped.filter(item => item.channel.source === kind.kind && item.dropped.at >= dayAgo()) }
  })
}
const stateView = (): StateView => ({
  setup: server.setup, load: { running: server.setup.problem ? 0 : 2, queued: 0, maxWorkers: server.settings.executor.maxWorkers },
  masterId: 'master', paused: server.settings.paused,
  // The panel does not read health; the service script does.
  health: {}, holds: server.holds, github: { login: 'agent-bot', readsWait: false, budget: { remaining: 4_800, limit: 5_000,
    resetAt: '2026-09-23T14:13:00Z', at: '2026-09-23T14:00:00Z' } },
})
const settingsView = (): ApiResponse<'GET settings'> => ({
  policyVersion: 'abcdef1234567890',
  blocks: { policy: { value: server.settings.policy, revision: server.revisions.policy ?? 0 },
    eval: { value: server.settings.eval, revision: server.revisions.eval ?? 0 },
    executor: { value: server.settings.executor, revision: server.revisions.executor ?? 0 } },
  sources: sourceSettings(),
  environment: { root: '/srv/dsh-superagent/work', variables: [
    { owner: 'executor', enabled: true, variables: [{ key: 'DSH_SUPERAGENT_DIR', description: { zh: '工单的执行目录',
      en: 'The ticket directory' } },
      { key: 'DSH_SUPERAGENT_NAME', description: { zh: '工单短名', en: 'Short name' } }] },
    { owner: 'github', enabled: false, variables: [{ key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '仓库',
      en: 'Repository' } }] }] },
})
const overviewView = (): ApiResponse<'GET overview'> => {
  const { problem, feishuProblem } = server.setup
  const setup = problem ?? feishuProblem
  return {
    problems: [...setup ? [{ kind: 'setup' as const, ...setup }] : [],
      ...KINDS.some(kind => server.settings.sources[kind.kind]?.enabled !== false) ? [] : [{ kind: 'no-source' as const }],
      ...feishuProblem || server.settings.sources.feishu?.enabled === false ? [] : [{ kind: 'source-error' as const, source: { id: 'feishu',
        title: { zh: '飞书', en: 'Feishu' },
        health: { name: 'feishu', state: 'error' as const, detail: 'socket closed' } } }],
      ...server.threads.filter(thread => thread.evaluating && thread.evaluating.deadline < new Date().toISOString())
        .map(thread => ({ kind: 'eval-overdue' as const, thread })),
      { kind: 'eval-unavailable' as const, decisionId: 'u1', thread: threadSummary(), reason: [{ code: 'timeout' }], triggerId: 'e3' },
      ...server.settings.paused ? [{ kind: 'executor-paused' as const }] : [],
      // As on the host, every entry in error that is not a Source's own, a Policy sync, or the individually listed unavailable Evals is a runtime-error.
      ...Object.entries(server.health).filter(([name, item]) => item.state === 'error' && !KINDS.some(kind => kind.health.includes(name))
        && !name.startsWith('sync:') && name !== 'evals')
        .map(([name, item]) => ({ kind: 'runtime-error' as const, name, detail: item.detail })),
      ...Object.values(server.settings.policy.sources).some(part => part.allowed.length) ? [] : [{ kind: 'no-allowed' as const }],
      ...server.failing.map(outgoing => ({ kind: 'outgoing' as const, outgoing }))],
    person: server.person, executor: { running: 2, queued: 0, maxWorkers: server.settings.executor.maxWorkers, idle: 1 },
    flow: { received: 12, filtered: 2, triggers: 10, judged: 5, accepted: 1, evaluating: 0,
      dropped: server.dropped.filter(item => item.dropped.at >= dayAgo()).length },
    policyVersion: 'abcdef1234567890',
  }
}
export const acceptDecision = (): NonNullable<TicketPageView['decision']> => ({ id: 'd1', kind: 'accept', outcome: 'accept',
  reason: [{ code: 'explicitRouted' }], at: '2026-09-22T00:00:00Z', strength: 'explicit', ticketId: undefined,
  triggerIds: ['e1'], thread: 'feishu:oc_1:om_root', rules: [], preview: '@bot 修一下', ticketTitle: undefined })
const ticketDetail = (): TicketPageView => ({
  ...ticketSummary(), paused: false, decision: acceptDecision(), threads: [threadSummary()],
  workspace: { directory: '/w/t1', missing: false, outsideRoot: false },
  mandate: { strength: 'explicit', policyVersion: 'abcdef1234567890', basis: { via: 'addressed', sender: 'Alice', addressed: 'mention' },
    actor: actor('feishu', MEMBER), scope: '修复登录页回归' },
  basis: { facts: [{ name: 'sender', value: 'Alice' }, { name: 'addressed', value: 'mention' }], legacy: false },
  environment: [{ key: 'DSH_SUPERAGENT_DIR', value: '/w/t1', description: { zh: '执行目录', en: 'Directory' }, owner: 'executor' },
    { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', value: '', description: { zh: '编号', en: 'Number' }, owner: 'github' }],
  channels: [{ source: 'feishu', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', label: { zh: '飞书消息',
    en: 'Feishu message' } },
    { source: 'github', url: 'https://github.com/acme/widgets/issues/42', label: { zh: 'GitHub #42', en: 'GitHub #42' } }],
  assignments: [{ id: 'a1', state: 'running', createdAt: '2026-09-22T00:00:00Z',
    startedAt: '2026-09-22T00:01:00Z',
    report: { state: 'progress', summary: 'working', at: '2026-09-22T00:02:00Z' } }],
  inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'e2', at: '2026-09-22T00:03:00Z', delivered: false,
    trigger: { id: 'e2', actor: actor('feishu', MEMBER), human: true, preview: '顺便改标题', thread: 'feishu:oc_1:om_root' } },
  { id: 'i2', kind: 'policy-changed', at: '2026-09-22T00:04:00Z', delivered: true, from: 'aaaaaaaaaaaaaaaa', to: 'bbbbbbbbbbbbbbbb' }],
})
function threadPage(key: string, { before, around }: { before?: string; around?: string }): ThreadPageView | undefined {
  if (key !== threadSummary().key) return undefined
  const base = { ...threadSummary(), tickets: [ticketSummary()], correlated: [{ key: 'github:42', title: 'PR 42' }], decisions: [],
    url: 'https://example.test/thread', context: [] }
  const decision = { id: 'd1', outcome: 'accept' as const, reason: [{ code: 'said', values: { text: 'x' } }], ticketId: 't1' }
  if (before === 'cursor-1' || around === 'e1') return { ...base, timeline: [trigger('e1', '2026-09-20T00:00:00Z',
    { disposition: { decision } })], earlier: null }
  return { ...base, earlier: 'cursor-1', timeline: [trigger('e3', '2026-09-23T00:00:00Z', { disposition: { fanout: ['t1'] } }),
    trigger('e4', '2026-09-23T00:01:00Z', { disposition: { filtered: { code: 'not_a_member' } } })] }
}
function initial(): PanelServer {
  const settings = SettingsSchema.parse({
    policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }], syncChat: 'oc_team' },
      github: { allowed: [{ id: 'alice' }] } },
      rules: [{ id: 'copy', name: '文案修改', enabled: true, instruction: '修正明确的文案错误' }] },
    sources: { feishu: { enabled: true, config: { cli: 'lark-bot', chats: [{ chatId: 'oc_team', listen: 'mentions' }],
      directMessages: true } },
      github: { enabled: true, config: { repository: 'acme/widgets', cli: 'gh-agent' } } },
    executor: { blockedCommands: ['gh-personal'] },
  })
  const ended = ticketSummary({ id: 't0', title: '旧工单', state: 'ended', actions: { retry: false, stop: false },
    ended: { at: '2026-09-21T00:00:00Z', by: 'human', reason: 'Human asked to stop', outcome: 'stopped' } }, { stage: 'ended' })
  const reply = { source: 'feishu', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', label: { zh: '飞书消息',
    en: 'Feishu message' } }
  const defaults = { revision: 0, previousRevision: null, savedAt: '', source: 'defaults' }
  const modelCatalog = {
    default: { provider: 'one-nexus', model: 'glm-5.3', reasoningEffort: 'max' },
    routableProviders: ['one-nexus', 'claude'],
    failures: [],
    groups: [{
      id: 'one-nexus', name: 'One Nexus', models: [{ id: 'glm-5.3', name: 'GLM 5.3',
        reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'max' } },
      { id: 'dsv41f', name: 'DeepSeek V4.1 Flash', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }],
    }, {
      id: 'claude', name: 'Claude', models: [{ id: 'claude-opus-5-5(auto)', name: 'Opus 5.5',
        reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'max' } }],
    }],
  }
  const providerControl = (): ProviderControlView => ({
    writable: true,
    revision: 7,
    providers: [{
      id: 'one-nexus', displayName: 'One Nexus', api: 'openai-completions', baseURL: 'https://onenexus.test/v1',
      credentialRef: 'ONENEXUS_API_KEY', credential: { configured: true, source: 'user', writable: true },
      models: [{ id: 'glm-5.3', name: 'GLM 5.3', contextWindow: 330000, maxTokens: 65000, reasoning: true, image: false },
        { id: 'dsv41f', name: 'DeepSeek V4.1 Flash', reasoning: true, image: false }],
      active: true, configured: true, removable: true,
    }, {
      id: 'claude', displayName: 'Claude', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:8317/v1',
      credentialRef: 'CLAUDE_API_KEY', credential: { configured: true, source: 'user', writable: true },
      models: [{ id: 'claude-opus-5-5(auto)', name: 'Claude Opus 5.5', contextWindow: 200000, maxTokens: 65000,
        reasoning: true, image: true }],
      active: true, configured: true, removable: false,
    }],
    catalog: modelCatalog,
  })
  return {
    health: {}, down: false, pending: 0, opened: [], requests: [], misuse: [], queued: new Set(), dropped: [], failing: [], holds: [],
    fleet: {
      configured: true, registryPath: '/srv/dsh-superagent/fleet.json', updatedAt: '2026-11-02T00:00:00Z',
      deployments: [{
        id: 'inference-support-loop', name: 'onenexus-team/inference-support-loop',
        repository: 'onenexus-team/inference-support-loop', profile: 'superagent-inference-support-loop',
        url: 'http://127.0.0.1:3082', stateDir: '/Users/alice/.dsh/state/superagent',
        workspace: '/Users/alice/src/inference-support-loop',
        status: 'ready', detail: '', health: [{ name: 'runtime', state: 'ready', detail: 'Orchestrator is ready' }],
        load: { running: 2, queued: 0, maxWorkers: 3 },
        tickets: { open: 1, pending: 0, working: 1, idle: 0, recent: [{ id: 't1', title: '修复回归', stage: 'working',
          updatedAt: '2026-09-23T00:00:00Z' }] },
        triggers: { pending: 0, evaluating: 0, recent: [{ key: 'feishu:oc_1:om_root', title: '这个文案好奇怪', source: 'feishu',
          lastAt: '2026-09-23T00:00:00Z', pending: 0, evaluating: false }] },
        remote: false, canControl: true,
      }, {
        id: 'sglang', name: 'onenexus-team/sglang', repository: 'onenexus-team/sglang', profile: 'superagent-sglang',
        url: 'http://127.0.0.1:3083', stateDir: '/Users/alice/.dsh/state/superagent-sglang',
        workspace: '/Users/alice/src/sglang-superagent', status: 'stopped', detail: 'Stopped intentionally', health: [],
        load: { running: 0, queued: 0, maxWorkers: 0 },
        tickets: { open: 0, pending: 0, working: 0, idle: 0, recent: [] },
        triggers: { pending: 0, evaluating: 0, recent: [] }, remote: true, canControl: true,
      }],
    },
    providerControls: { 'inference-support-loop': providerControl(), sglang: providerControl() },
    gatewayStatus: { configured: false },
    agentSession: { pending: 'authorization_pending' },
    clusters: [],
    clusterForms: [],
    modelProxy: {
      status: 'ready',
      baseURL: 'http://127.0.0.1:8317/v1',
      providers: [
        { id: 'claude', label: 'Anthropic', state: 'connected' },
        { id: 'one-nexus', label: 'OneNexus', state: 'configured' },
        { id: 'openai', label: 'OpenAI', state: 'missing' },
        { id: 'codex', label: 'ChatGPT', state: 'missing' },
      ],
      deployments: [
        { id: 'inference-support-loop', keyConfigured: true },
        { id: 'sglang', keyConfigured: true },
      ],
      anthropicAccounts: [
        { id: 'claude-alice@example.com.json', name: 'alice@example.com', state: 'connected', sharedPool: true, prefix: 'alice' },
        { id: 'nexus13-legacy.json', name: 'nexus13-legacy', state: 'connected', sharedPool: false, prefix: 'nexus13' },
      ],
      openaiAccounts: [],
    },
    logins: { claude: { state: 'idle' }, codex: { state: 'idle' } },
    setup: { machine: MACHINE, problem: null, feishuProblem: null,
      accounts: { repository: 'acme/widgets', agent: 'agent-bot', feishu: { appId: 'cli_bot', brand: 'feishu', botId: 'ou_bot',
        name: 'Widgets Bot' } } },
    settings, revisions: { policy: 3, eval: 1, executor: 0 },
    prompts: { masterId: 'master', sections: TEAM_SECTIONS, skillName: SKILL_NAME.source, builtin: ['feishu', 'github', 'code-writing'],
      skillPrefix: SKILL_PREFIX, revision: 0, current: { ...defaults, config: defaultPrompts() },
      defaults: defaultPrompts(), parts: Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) })),
      defaultChanged: [], revisions: [{ ...defaults, changed: [] }], sessions: [], notificationPending: false, next_offset: null },
    tickets: { open: [ticketSummary()], ended: [ended] }, ticketDetails: { t1: ticketDetail() }, livePages: {},
    threads: [threadSummary()], threadPages: threadPage,
    person: [ticketSummary({ attention: { id: 'q1', question: '需要确认按钮颜色' }, note: { text: '需要确认按钮颜色', error: false }, reply },
      { stage: 'person', action: 'answer' }),
      ticketSummary({ id: 't4', title: '截图工具', actions: { retry: true, stop: true }, sessionId: 'worker-t4',
        summary: 'LlmError: no adapter registered for provider "provider-a"',
        note: { text: 'LlmError: no adapter registered for provider "provider-a"', error: true } }, { stage: 'person', action: 'failed' })],
    search: { items: [], threads: [] },
    history: { current: 3, policyVersion: 'abcdef1234567890', items: [
      { revision: 4, savedAt: '2026-09-23T00:00:00Z', source: 'panel', policyVersion: '9876543210fedcba', policyChanged: true, notified: [],
        block: 'source:feishu',
        changes: [{ code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_team'] }] },
      { revision: 3, savedAt: '2026-09-22T00:00:00Z', source: 'panel', policyVersion: 'abcdef1234567890', policyChanged: true,
        notified: [{ id: 't1', title: '修复回归' }], block: 'policy',
        changes: [{ code: 'mode', from: 'off', to: 'observe' }, { code: 'sourceField', source: 'feishu', field: 'directMessages',
          from: true, to: false },
          { code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_other', 'oc_new'] }] }] },
  }
}

/** A refusal response carrying the host's HTTP status code and JSON error body. Returned by route handlers when a request is rejected. */
class Refusal { constructor(readonly status: 400 | 404 | 409 | 500, readonly body: Record<string, unknown>) {} }
const refuse = (status: Refusal['status'], error: string, more: Record<string, unknown> = {}) => new Refusal(status, { error, ...more })
const subscription = (provider: string) => SUBSCRIPTION_PROVIDERS.find(item => item === provider)
type Query<K extends keyof Api> = Api[K] extends { query?: infer Q } ? keyof NonNullable<Q> & string : never
type Body<K extends keyof Api> = Api[K] extends { body: infer B } ? B : undefined
interface Request<K extends keyof Api> { params: RouteParams<K>; query: Partial<Record<Query<K>, string>>; body: Body<K> }
type Answer<K extends keyof Api> = ApiResponse<K> | Refusal
type Route<K extends keyof Api> = { query?: readonly Query<K>[]; answer: (request: Request<K>) => Answer<K> | Promise<Answer<K>> }
  & (Api[K] extends { body: unknown } ? { body: true } : { body?: never })
const page = <T>(items: T[]) => ({ items, total: items.length, next_offset: null })
const ticketOf = (id: string) =>
  [...server.tickets.open, ...server.person, ...server.tickets.ended].find(ticket => ticket.id === id) ?? server.ticketDetails[id]
const SourceSave = z.object({ enabled: z.boolean(), config: z.unknown() })
const controlOf = (id: string) => server.providerControls[id]
const providerControl = (id: string) => {
  const control = controlOf(id)
  return control ? structuredClone(control) : undefined
}

const ROUTES: { [K in keyof Api]: Route<K> } = {
  'GET fleet': { answer: async () => { await server.fleetLoading; return server.fleet } },
  'GET fleet/deployments': { answer: async () => {
    await server.fleetLoading
    const { selected, deployments } = server.fleet
    return { ...selected === undefined ? {} : { selected }, deployments: deployments.map(({ id, name, repository, agentLogin }) => ({
      id, name, repository, ...agentLogin === undefined ? {} : { agentLogin } })) }
  } },
  'GET gateway/status': { answer: () => server.gatewayStatus },
  'POST gateway/device': { body: true, answer: ({ body }) => {
    server.gatewaySignIn = body.url
    return { device_code: 'fixture-device-code', user_code: 'FIX-CODE', verification_uri: 'https://github.com/login/device',
      expires_in: 900, interval: 5 }
  } },
  'POST gateway/session': { body: true, answer: () => {
    server.gatewayStatus = { configured: true, url: server.gatewaySignIn, organization: 'fixture-org', login: 'fixture-user', person: true }
    return { login: 'fixture-user', organization: 'fixture-org', expiresAt: '2099-01-01T00:00:00Z' }
  } },
  'DELETE gateway/session': { answer: () => {
    server.gatewayStatus = { ...server.gatewayStatus, login: undefined, organization: undefined, person: undefined }
    return { signedOut: true }
  } },
  'GET gateway/model-proxy': { answer: () => structuredClone(server.modelProxy) },
  'POST gateway/model-proxy/:provider/connect': { answer: ({ params }) => {
    const provider = subscription(params.provider)
    if (provider === undefined) return refuse(400, `Unknown subscription provider: ${params.provider}`)
    server.logins[provider] = { state: 'waiting' }
    return { url: `https://${provider}.example/authorize`, expiresAt: '2099-01-01T00:05:00Z' }
  } },
  'GET gateway/model-proxy/:provider/status': { answer: ({ params }) => {
    const provider = subscription(params.provider)
    return provider === undefined ? refuse(400, `Unknown subscription provider: ${params.provider}`) : server.logins[provider]
  } },
  'DELETE gateway/model-proxy/:provider/session': { answer: ({ params }) => {
    const provider = subscription(params.provider)
    if (provider === undefined) return refuse(400, `Unknown subscription provider: ${params.provider}`)
    const cancelled = server.logins[provider].state === 'waiting'
    server.logins[provider] = { state: 'idle' }
    return { cancelled }
  } },
  'DELETE gateway/model-proxy/:provider/accounts/:id': { answer: ({ params }) => {
    const list = params.provider === 'claude' ? 'anthropicAccounts' : params.provider === 'codex' ? 'openaiAccounts' : undefined
    if (list === undefined) return refuse(400, `Unknown subscription provider: ${params.provider}`)
    const before = server.modelProxy[list].length
    server.modelProxy[list] = server.modelProxy[list].filter(item => item.id !== params.id)
    if (server.modelProxy[list].length === before) return refuse(404, `Account not found: ${params.id}`)
    return { removed: true as const }
  } },
  'PUT gateway/model-proxy/provider/:provider': { body: true, answer: ({ params }) => {
    const provider = server.modelProxy.providers.find(item => item.id === params.provider)
    if (provider?.id !== 'one-nexus' && provider?.id !== 'openai') return refuse(404, 'Provider not found')
    provider.state = 'configured'
    return { provider: provider.id, configured: true }
  } },
  'POST gateway/person': { answer: () => {
    const created = server.gatewayStatus.person !== true
    server.gatewayStatus = { ...server.gatewayStatus, person: true }
    return { login: 'fixture-user', created }
  } },
  'POST gateway/deployment': { body: true, answer: () => ({
    login: 'fixture-user',
    created: true,
    deployment: {
      id: 'fixture-deployment', profile: 'superagent-fixture-deployment', repository: 'fixture-org/fixture-repository',
      url: 'http://127.0.0.1:3082', stateDir: '/tmp/fixture-deployment', workspace: '/tmp/fixture-workspace',
    },
  }) },
  'DELETE gateway/deployment/:id': { answer: ({ params }) => {
    if (!server.fleet.deployments.some(deployment => deployment.id === params.id)) {
      return refuse(404, `Deployment not found: ${params.id}`)
    }
    server.fleet.deployments = server.fleet.deployments.filter(deployment => deployment.id !== params.id)
    return { id: params.id, removed: true, archive: `/srv/dsh-superagent/archive/${params.id}` }
  } },
  'POST gateway/deployment/:id/credentials': { body: true, answer: () => ({
    saved: true, revision: 1, restarting: true, agentLogin: 'fixture-agent',
  }) },
  'POST gateway/deployment/:id/agent-device': { answer: () => ({
    device_code: 'fixture-agent-device-code', user_code: 'AGNT-CODE', verification_uri: 'https://github.com/login/device',
    expires_in: 900, interval: 1,
  }) },
  'POST gateway/deployment/:id/agent-session': { body: true, answer: () => server.agentSession },
  'GET gateway/deployment/:id/clusters': { answer: () => ({ clusters: server.clusters }) },
  'POST gateway/deployment/:id/clusters': { body: true, answer: ({ body }) => {
    server.clusterForms.push(body)
    const authorizedKey = 'restrict,port-forwarding ssh-ed25519 AAAAfixture'
    if (!body.hostKeyFingerprint) {
      return { name: body.name, context: body.name, state: 'host-key-pending', authorizedKey,
        hostKeyFingerprint: 'SHA256:fixtureFixtureFixtureFixtureFixtureFixture0' }
    }
    const entry = { name: body.name, context: body.name, namespace: body.namespace ?? 'supercompiler', chips: body.chips,
      state: 'connected' as const, expiresAt: '2026-12-05T00:00:00Z' }
    server.clusters = [...server.clusters.filter(item => item.name !== body.name), entry]
    return { ...entry, authorizedKey }
  } },
  'GET gateway/deployment/:id/clusters/:name/status': { answer: ({ params }) =>
    server.clusters.find(item => item.name === params.name) ?? refuse(404, `Cluster not found: ${params.name}`) },
  'POST gateway/deployment/:id/clusters/:name/renew': { answer: ({ params }) => ({ clusters: server.clusters, renewed: [params.name] }) },
  'DELETE gateway/deployment/:id/clusters/:name': { answer: ({ params }) => {
    server.clusters = server.clusters.filter(item => item.name !== params.name)
    return { name: params.name, removed: true, authorizedKey: 'restrict,port-forwarding ssh-ed25519 AAAAfixture' }
  } },
  'POST deployments/:id/select': { answer: ({ params }) => {
    if (!server.fleet.deployments.some(deployment => deployment.id === params.id)) {
      return refuse(404, `Deployment not found: ${params.id}`)
    }
    server.fleet.selected = params.id
    return { selected: params.id }
  } },
  'POST fleet/:id/start': { answer: ({ params }) => {
    const item = server.fleet.deployments.find(deployment => deployment.id === params.id)
    if (!item) return refuse(404, `Deployment not found: ${params.id}`)
    item.status = 'starting'; item.detail = ''
    return { id: params.id, action: 'start', code: 0, output: 'Started' }
  } },
  'POST fleet/:id/stop': { answer: ({ params }) => {
    const item = server.fleet.deployments.find(deployment => deployment.id === params.id)
    if (!item) return refuse(404, `Deployment not found: ${params.id}`)
    item.status = 'stopped'; item.detail = 'Stopped intentionally'
    return { id: params.id, action: 'stop', code: 0, output: 'Stopped' }
  } },
  'POST fleet/:id/restart': { answer: ({ params }) => {
    const item = server.fleet.deployments.find(deployment => deployment.id === params.id)
    if (!item) return refuse(404, `Deployment not found: ${params.id}`)
    item.status = 'starting'; item.detail = ''
    return { id: params.id, action: 'restart', code: 0, output: 'Restarted' }
  } },
  'POST fleet/:id/model-proxy/providers/:provider': { answer: ({ params }) => {
    const control = controlOf(params.id)
    if (!control) return refuse(404, `Deployment not found: ${params.id}`)
    const upstream = server.modelProxy.providers.find(item => item.id === params.provider)
    if (upstream?.state !== 'connected' && upstream?.state !== 'configured') {
      return refuse(409, `${upstream?.label ?? params.provider} is not connected to the model proxy`)
    }
    const credentialRef = `DSH_MODEL_PROXY_${params.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_FIXTURE`
    const protectedProviders = control.providers.filter(item => item.id !== params.provider).map(item =>
      item.baseURL === server.modelProxy.baseURL ? item : { ...item, baseURL: server.modelProxy.baseURL, credentialRef })
    control.providers = [...protectedProviders, {
      id: params.provider, displayName: upstream.label, api: 'openai-completions', baseURL: server.modelProxy.baseURL,
      credentialRef,
      credential: { configured: true, source: 'user', writable: true },
      models: [{ id: `${params.provider}-model`, name: `${upstream.label} model`, reasoning: false, image: false }],
      active: true, configured: true, removable: true,
    }]
    control.revision++
    return providerControl(params.id)!
  } },
  'GET fleet/:id/providers': { answer: ({ params }) => providerControl(params.id)
    ?? refuse(404, `Deployment not found: ${params.id}`) },
  'PUT fleet/:id/providers/:provider': { body: true, answer: ({ params, body }) => {
    const control = controlOf(params.id)
    if (!control) return refuse(404, `Deployment not found: ${params.id}`)
    if (!/^[a-z][a-z0-9-]*$/.test(params.provider)) return refuse(400, 'Invalid provider id')
    if (body.revision !== control.revision) return refuse(409, 'Settings changed. Reload before saving.')
    const previous = control.providers.find(provider => provider.id === params.provider)
    const credential = body.apiKey !== undefined
      ? { configured: true, source: 'user', writable: true }
      : previous?.credentialRef === body.credentialRef ? previous.credential : { configured: false, writable: true }
    const providers = control.providers.filter(provider => provider.id !== params.provider)
    providers.push({
      id: params.provider, displayName: body.displayName, api: body.api, baseURL: body.baseURL,
      credentialRef: body.credentialRef, ...credential ? { credential } : {},
      models: body.models.map(model => ({ ...model })),
      active: true, configured: true, removable: true,
    })
    providers.sort((left, right) => left.displayName.localeCompare(right.displayName))
    const group = {
      id: params.provider,
      name: body.displayName,
      models: body.models.map(model => ({
        id: model.id,
        name: model.name,
        reasoning: model.reasoning ? { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] } : undefined,
      })),
    }
    server.providerControls[params.id] = {
      ...control,
      revision: control.revision + 1,
      providers,
      catalog: { ...control.catalog, groups: [...control.catalog.groups.filter(item => item.id !== params.provider), group] },
    }
    return providerControl(params.id)!
  } },
  'POST fleet/:id/providers/:provider/credential': { body: true, answer: ({ params, body }) => {
    const control = controlOf(params.id)
    if (!control) return refuse(404, `Deployment not found: ${params.id}`)
    const provider = control.providers.find(item => item.id === params.provider)
    if (!provider) return refuse(404, `Provider not found: ${params.provider}`)
    if (!provider.credentialRef) return refuse(400, `Provider ${params.provider} has no credential reference`)
    if (!body.value) return refuse(400, 'Credential value is required')
    provider.credential = { configured: true, source: 'user', writable: true }
    control.revision++
    return providerControl(params.id)!
  } },
  'DELETE fleet/:id/providers/:provider': { body: true, answer: ({ params, body }) => {
    const control = controlOf(params.id)
    if (!control) return refuse(404, `Deployment not found: ${params.id}`)
    const provider = control.providers.find(item => item.id === params.provider)
    if (!provider) return refuse(404, `Provider not found: ${params.provider}`)
    if (!provider.removable) return refuse(409, `Provider ${params.provider} has no user-layer override to reset`)
    if (body.revision !== control.revision) return refuse(409, 'Settings changed. Reload before saving.')
    server.providerControls[params.id] = {
      ...control,
      revision: control.revision + 1,
      providers: control.providers.filter(item => item.id !== params.provider),
      catalog: { ...control.catalog, groups: control.catalog.groups.filter(group => group.id !== params.provider) },
    }
    return providerControl(params.id)!
  } },
  'GET state': { answer: stateView },
  'GET overview': { answer: overviewView },
  'GET search': { query: ['q'], answer: async ({ query }) => {
    const q = query.q ?? ''
    await server.searching?.(q)
    return { tickets: [], threads: server.search.threads, items: server.search.items.filter(item => item.preview.includes(q)) }
  } },
  'GET sources': { answer: sourceStatuses },
  'GET settings': { answer: settingsView },
  'POST sources/:id/labels': { answer: () => {
    // Label refresh failures come from the bot CLI and are returned verbatim.
    if (server.joinError) return refuse(500, server.joinError)
    const added = Object.values(server.joining ?? {}); server.joined = { ...server.joined, ...server.joining }; server.joining = undefined
    return { added }
  } },
  'GET threads': { query: ['filter', 'offset', 'limit'], answer: () => page(server.threads) },
  'GET threads/:key': { query: ['limit', 'before', 'around'], answer: ({ params, query }) => {
    const found = server.threadPages(params.key, query)
    if (!found) return refuse(404, 'Thread not found')
    // A Trigger sent to Eval again is queued and cannot be requeued.
    const queued = (item: TriggerRow) => ({ ...item, disposition: { ...item.disposition, queued: true }, actions: { requeue: false } })
    return { ...found, timeline: found.timeline.map(item => server.queued.has(item.id) ? queued(item) : item) }
  } },
  'POST threads/:key/unsubscribe': { answer: ({ params }) => {
    const removed = server.threads.length > 0
    server.threads = []
    return { removed, thread: params.key, context_delivery: 'injected' }
  } },
  'POST triggers/:id/requeue': { answer: ({ params }) => { server.queued.add(params.id); return { queued: true } } },
  'GET decisions': { query: ['kind', 'window', 'offset', 'limit'], answer: ({ query }) =>
    ({ items: query.kind === 'ignore' ? [] : [acceptDecision()], next_offset: null }) },
  'POST decisions/:id/dismiss': { answer: ({ params }) => params.id === 'u1' ? { dismissed: true } : refuse(404,
    'Unavailable Eval not found') },
  'GET tickets': { query: ['state', 'offset', 'limit'], answer: ({ query }) => page(server.tickets[query.state === 'ended' ? 'ended'
    : 'open']) },
  'GET tickets/:id': { answer: ({ params }) => server.ticketDetails[params.id] ?? refuse(404, 'Ticket not found') },
  'GET tickets/:id/live-page': { query: ['at', 'drawing'], answer: ({ params, query }) => {
    const { page, ...view } = server.livePages[params.id] ?? { live: false }
    if (!page) return view
    const { html, data, ...rest } = page
    return { ...view, page: { ...rest, ...query.drawing === page.drawing ? {} : { html }, ...query.at === page.at ? {} : { data } } }
  } },
  'PUT tickets/:id/null-check-cadence': { body: true, answer: ({ body: { cluster, session, revision, fast, slow } }) =>
    ({ cluster, session, revision: revision + 1, fast, slow }) },
  'POST tickets/:id/retry': { answer: ({ params }) => {
    const ticket = ticketOf(params.id)
    if (!ticket) return refuse(404, 'Ticket not found')
    return ticket.actions.retry ? { retried: true } : refuse(400, 'Only an open ticket can be retried, and only when its worker last reported failed or blocked and no person has sent a message since, or when delivering an Input to its worker failed',
      { code: 'notRetryable', values: {} })
  } },
  'POST tickets/:id/stop': { answer: ({ params }) => {
    if (!ticketOf(params.id)) return refuse(404, 'Ticket not found')
    server.tickets.open = []; server.person = server.person.filter(ticket => ticket.id !== params.id)
    return { stopped: true }
  } },
  'POST tickets/:id/workspace': { answer: ({ params }) => {
    const detail = server.ticketDetails[params.id]
    if (!detail?.workspace) return refuse(404, 'Ticket not found')
    const prepared = detail.workspace.missing
    const directory = detail.workspace.outsideRoot ? `/w/${params.id}` : detail.workspace.directory
    server.ticketDetails[params.id] = { ...detail, workspace: { directory, missing: false, outsideRoot: false } }
    return { directory, prepared }
  } },
  'POST limits/resume': { answer: () => {
    const resumed = server.holds.length
    server.holds = []
    return { resumed, tickets: [] }
  } },
  'POST executor/pause': { body: true, answer: ({ body }) => {
    server.settings = { ...server.settings, paused: body.paused }
    server.revisions.pause = (server.revisions.pause ?? 0) + 1
    return { paused: body.paused }
  } },
  'PUT settings/:block': { body: true, answer: ({ params: { block }, body }) => {
    const source = block.startsWith('source:') ? KINDS.find(kind => `source:${kind.kind}` === block) : undefined
    if (!['policy', 'eval', 'executor'].includes(block) && !source) return block.startsWith('source:') ? refuse(404, 'Source not found')
      : refuse(400, 'Invalid settings: block')
    if (body.revision !== (server.revisions[block] ?? 0)) return refuse(409, 'Settings changed. Reload before saving.')
    let restarting = false
    if (block === 'policy') server.settings = { ...server.settings, policy: PolicyConfigSchema.parse(body.value) }
    else if (block === 'executor') server.settings = { ...server.settings, executor: ExecutorConfigSchema.parse(body.value) }
    else if (block === 'eval') server.settings = { ...server.settings, eval: EvalConfigSchema.parse(body.value) }
    else if (source) {
      const { enabled, config: value } = SourceSave.parse(body.value)
      const config = source.schema.parse(value)
      // As on the server, a changed CLI that fails its check refuses the save with the setup problem.
      if (config.cli === 'lark-broken') {
        const refused = new SetupError('feishuCliFailed', { output: 'lark-cli: app secret missing' })
        return refuse(400, refused.message, { setup: refused.problem })
      }
      restarting = (config.cli ?? '') !== (server.settings.sources[source.kind]?.config.cli ?? '')
      server.settings = { ...server.settings, sources: { ...server.settings.sources, [source.kind]: { enabled, config } } }
    }
    server.revisions[block] = (server.revisions[block] ?? 0) + 1
    return { restarting, revision: server.revisions[block] }
  } },
  'GET policy/history': { answer: () => server.history },
  'POST policy-sync/:id': { answer: ({ params }) => ({ policy: server.settings.policy.sources[params.id] }) },
  'POST setup/check': { answer: () => ({ restarting: true }) },
  'GET models': { answer: () => server.models ?? ({ default: { provider: 'host', model: 'default' }, routableProviders: [], failures: [],
    groups: [{
      id: 'worker-provider', name: 'Worker provider', models: [{ id: 'worker-model', name: 'Worker model',
        reasoning: { efforts: [{ id: 'high', name: 'High' }] } }],
    }, {
      id: 'claude', name: 'Claude', models: [{ id: 'claude-opus-5-5', name: 'Opus 5.5',
        reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'max' } }],
    }, {
      id: 'one-nexus', name: 'One Nexus', models: [{ id: 'glm-5.3', name: 'GLM 5.3',
        reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'max' } }],
    }] }) },
  'GET prompts': { query: ['revision', 'offset'], answer: () => server.prompts },
  'PUT prompts': { body: true, answer: ({ body }) => {
    const { revision } = server.prompts
    if (body.baseRevision !== revision) return refuse(409,
      `Prompt version changed to ${revision}; compare the latest version before saving`)
    // As the host does: a template keeps its placeholders, and no overrides are stored as none.
    const { overrides = {}, ...config } = body.config as PromptsView['current']['config']
    for (const [part, override] of Object.entries(overrides)) {
      if (!builtInPart(part)) return refuse(400, 'refused', { code: 'unknownPromptPart', values: { part } })
      const missing = (builtInPart(part)?.placeholders ?? []).filter(placeholder => !override.text.includes(placeholder))
      if (missing.length) return refuse(400, 'refused', { code: 'promptPlaceholders', values: { part, placeholders: missing.join(', ') } })
    }
    server.prompts.revision++
    server.prompts.current = promptVersion(server.prompts.revision, Object.keys(overrides).length ? { ...config, overrides } : config)
    return { revision: server.prompts.revision, context_delivery: 'injected' }
  } },
  'POST prompts/preview': { body: true, answer: ({ body }) => {
    const skills = [...server.setup.accounts?.feishu ? ['feishu'] : [], 'github', 'code-writing', ...Object.keys(body.skills)].map(name => [name,
      composeSkill(body, name)])
    // The generated parts from their templates, without variables or rules.
    const environment = environmentSection(body, []), policy = policySection(SettingsSchema.parse({ policy: { rules: [] } }), body)
    return { parts: { orchestrator: promptParts(body, 'orchestrator', environment, policy), worker: promptParts(body, 'worker', environment) },
      skills: Object.fromEntries(skills),
      orchestrator: composePrompt(body, 'orchestrator'), worker: composePrompt(body, 'worker'), scope: '' }
  } },
  // Only the gateway calls these, with the deployment's native capability; the panel never does.
  'GET meter': { answer: () => refuse(404, 'Unknown operation') },
  'PUT meter/:ticket': { body: true, answer: () => refuse(404, 'Unknown operation') },
}

function match(method: string, segments: string[]) {
  for (const key of Object.keys(ROUTES) as (keyof Api)[]) {
    const [verb, path] = key.split(' ') as [string, string]
    const pattern = path.split('/')
    if (verb !== method || pattern.length !== segments.length || !pattern.every((part, index) => part.startsWith(':')
      || part === segments[index])) continue
    return { key, params: Object.fromEntries(pattern.flatMap((part, index) => part.startsWith(':') ? [[part.slice(1),
      decodeURIComponent(segments[index]!)]] : [])) }
  }
  return undefined
}
async function run<K extends keyof Api>(key: K, params: Record<string, string>, query: URLSearchParams, body: unknown): Promise<Answer<K>> {
  const route: Route<K> = ROUTES[key]
  const read: readonly string[] = route.query ?? []
  for (const name of query.keys()) if (!read.includes(name)) server.misuse.push(`${key} with the query parameter ${name}`)
  if ((body !== undefined) !== !!route.body) server.misuse.push(`${key} ${body === undefined ? 'without' : 'with'} a body`)
  const values: Partial<Record<Query<K>, string>> = {}
  for (const name of route.query ?? []) { const value = query.get(name); if (value !== null) values[name] = value }
  return route.answer({ params: params as RouteParams<K>, query: values, body: body as Body<K> })
}
/**
 * Response wrapper that increments `server.pending` when constructed and decrements it when `.text()` is consumed.
 * Requests held back by `server.searching` are not constructed until `searching` resolves, so they do not count as pending early.
 */
class Reply extends Response {
  constructor(value: unknown, status: number) { super(JSON.stringify(value), { status,
    headers: { 'content-type': 'application/json' } }); server.pending++ }
  override async text() { server.pending--; return super.text() }
}

export function usePanelServer(cleanup: () => void) {
  beforeEach(() => {
    sessionStorage.clear()
    server = initial()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      const address = new URL(url, 'http://127.0.0.1:3082')
      const path = address.pathname.replace('/orchestrator/api/', '')
      const method = init?.method ?? 'GET'
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
      server.requests.push({ path: decodeURIComponent(`${path}${address.search}`), method, ...body === undefined ? {} : { body } })
      if (server.down) return new Response(null, { status: 404 })
      const deployment = /^deployment\/([^/]+)\//.exec(path)?.[1]
      if (deployment && server.downDeployment === decodeURIComponent(deployment)) return new Response(null, { status: 404 })
      const prefixed = /^deployment\/[a-z0-9][a-z0-9-]*\/(.+)$/.exec(path)?.[1]
      const local = method === 'GET' && (path === 'fleet' || path === 'fleet/deployments')
        || method !== 'GET' && (path.startsWith('fleet/') || path.startsWith('deployments/') || path.startsWith('gateway/'))
      if (server.requiresDeploymentPrefix && !local && prefixed === undefined) {
        return new Reply({ error: 'No operation' }, 404)
      }
      const routePath = prefixed ?? path
      const route = match(method, routePath.split('/'))
      if (!route) return new Reply({ error: 'Unknown operation' }, 404)
      const answer = await run(route.key, route.params, address.searchParams, body)
      return answer instanceof Refusal ? new Reply(answer.body, answer.status) : new Reply(answer, 200)
    }))
  })
  afterEach(() => {
    try { expect(server.misuse).toEqual([]) }
    finally { cleanup(); vi.unstubAllGlobals() }
  })
}

type Ops = Parameters<ConfigForm<Record<string, unknown>>['mutate']>[0]
/** Fake DSH host configuration form that records mutations and optionally applies them to its snapshot. */
export function fakeForm(writable = true, accept = true) {
  const listeners = new Set<() => void>()
  let snapshot: ConfigFormSnapshot<Record<string, unknown>> = { status: 'ready', value: { ...MACHINE }, base: undefined, user: undefined,
    revision: 1, writable,
    mode: 'host' }
  const notify = () => { for (const listener of listeners) listener() }
  const mutations: { ops: Ops; revision: number | undefined }[] = []
  const form: ConfigForm<Record<string, unknown>> = {
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    mutate: async (ops, revision) => {
      mutations.push({ ops, revision })
      if (!accept || revision !== snapshot.revision) return false
      const value = { ...snapshot.value }
      for (const op of ops) { if (op.op === 'set') value[op.path[0]!] = op.value; else delete value[op.path[0]!] }
      snapshot = { ...snapshot, value, revision: snapshot.revision! + 1 }
      notify()
      return true
    },
    set: async () => false, unset: async () => false,
  }
  const publish = (patch: Partial<ConfigFormSnapshot<Record<string, unknown>>>) => { snapshot = { ...snapshot, ...patch }; notify() }
  return { form, mutations, publish }
}
