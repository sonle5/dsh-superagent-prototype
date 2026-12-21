/** Read-only aggregation and fixed-profile lifecycle control for independent Superagent deployments. */
import { spawn } from 'node:child_process'
import { createServer, type Server, type ServerResponse } from 'node:http'
import {
  accessSync, closeSync, constants, existsSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { nativeToken } from './native-auth.ts'
import type { ModelProxyView, SubscriptionProvider } from './api.ts'

const profile = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/, 'DSH profile name')
const absolute = z.string().refine(isAbsolute, 'Absolute path')
const loopback = z.string().refine(value => {
  let url: URL
  try { url = new URL(value) } catch { return false }
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && url.pathname === '/' && !url.search && !url.hash
}, 'Loopback HTTP URL')
const gatewayAddress = z.string().url().refine(value => {
  let url: URL
  try { url = new URL(value) } catch { return false }
  return (url.protocol === 'https:' || url.protocol === 'http:')
    && !url.search && !url.hash
}, 'HTTP(S) URL without a query or fragment')

const Managed = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase deployment id'),
  profile,
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/repository'),
  url: loopback,
  stateDir: absolute,
  workspace: absolute,
})
const Selection = z.object({
  version: z.literal(1),
  deployment: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase deployment id'),
})
const Registry = z.object({
  version: z.literal(1),
  controlScript: absolute.optional(),
  logDir: absolute.optional(),
  deployments: z.array(Managed).default([]),
}).superRefine((value, context) => {
  if (value.deployments.length && !value.controlScript) {
    context.addIssue({ code: 'custom', path: ['controlScript'], message: 'Required when deployments are registered' })
  }
  if (value.deployments.length && !value.logDir) {
    context.addIssue({ code: 'custom', path: ['logDir'], message: 'Required when deployments are registered' })
  }
  for (const field of ['id', 'profile', 'url'] as const) {
    const seen = new Set<string>()
    for (const deployment of value.deployments) {
      if (seen.has(deployment[field])) context.addIssue({ code: 'custom', path: ['deployments', field],
        message: `Duplicate deployment ${field}: ${deployment[field]}` })
      seen.add(deployment[field])
    }
  }
})
type ManagedConfig = z.infer<typeof Managed>
type RegistryConfig = z.infer<typeof Registry>
const GatewaySessionFile = z.object({
  version: z.literal(1),
  url: gatewayAddress,
  token: z.string().min(1).optional(),
})
type GatewaySessionFileConfig = z.infer<typeof GatewaySessionFile>
type AuthenticatedGatewaySession = { url: string; token: string }
const GatewayFleet = z.object({
  organization: z.string().min(1),
  login: z.string().min(1),
  // Older gateways predate the account-readiness flag. Treat an omitted flag as not-yet-created so
  // a Desktop upgrade can still read the fleet during a rolling gateway deployment.
  person: z.boolean().default(false),
  deployments: z.array(z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase deployment id'),
    profile,
    repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/repository'),
    agentLogin: z.string().min(1).optional(),
    capabilities: z.array(z.enum(['lifecycle', 'logs'])).default([]),
  })),
})
const GatewayDevice = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive().default(5),
})
const GatewayHealth = z.object({ gateway: z.literal(true) })
const GatewaySignInRequired = z.object({ error: z.literal('Gateway sign-in required') })
const GatewaySession = z.object({
  login: z.string().min(1),
  organization: z.string().min(1),
  expiresAt: z.string().min(1),
  nativeToken: z.string().min(1),
})
const GatewayPerson = z.object({
  login: z.string().min(1),
  user: z.string().min(1).optional(),
  created: z.boolean(),
})
const GatewayDeployment = z.object({
  login: z.string().min(1),
  created: z.boolean(),
  deployment: z.object({
    id: z.string().min(1),
    profile: z.string().min(1),
    repository: z.string().min(1),
    url: z.string().url(),
    stateDir: z.string().min(1),
    workspace: z.string().min(1),
  }),
})
const GatewayCredentials = z.object({
  saved: z.boolean(),
  revision: z.number().int().nonnegative(),
  restarting: z.boolean(),
  agentLogin: z.string().min(1),
})
const GatewayAgentPending = z.object({ status: z.string().min(1) })
const ClusterState = z.enum(['connected', 'tunnel-down', 'host-key-changed', 'auth-failed', 'minter-expired'])
const GatewayCluster = z.object({
  name: z.string().min(1),
  context: z.string(),
  namespace: z.string(),
  chips: z.array(z.string()),
  state: ClusterState,
  expiresAt: z.string().nullable(),
  tunnel: z.object({ systemd: z.string(), restarts: z.number().int().nonnegative(), lastError: z.string().nullable() }).optional(),
  hostKeyFingerprint: z.string().optional(),
})
const GatewayClusterList = z.object({ clusters: z.array(GatewayCluster) })
const GatewayClusterConnected = z.object({
  name: z.string().min(1),
  context: z.string(),
  state: z.union([z.literal('host-key-pending'), ClusterState]),
  authorizedKey: z.string(),
  hostKeyFingerprint: z.string().optional(),
  namespace: z.string().optional(),
  chips: z.array(z.string()).optional(),
  expiresAt: z.string().nullable().optional(),
})
const GatewayClusterRenewed = z.object({ clusters: z.array(GatewayCluster), renewed: z.array(z.string()) })
const GatewayClusterRemoved = z.object({ name: z.string().min(1), removed: z.literal(true), authorizedKey: z.string().nullable() })
const GatewayDeploymentRemoved = z.object({ id: z.string().min(1), removed: z.literal(true), archive: z.string().min(1) })
/** The Access → Clusters connect form; the minter token only passes through to the gateway. */
export interface ClusterConnectForm {
  name: string
  namespace?: string
  chips: string[]
  /** The bastion: ssh to host as user, forwarding only to the API address. */
  route: { host: string; user: string; apiHostPort: string }
  tlsServerName?: string
  /** Read from the cluster's kube-public cluster-info when left out. */
  caData?: string
  minterToken: string
  hostKeyFingerprint?: string
}
const RemoteLifecycle = z.object({
  id: z.string().min(1),
  action: z.enum(['start', 'stop', 'restart']),
  state: z.string().min(1),
  output: z.string().default(''),
})
const RemoteStatus = z.object({
  id: z.string().min(1),
  state: z.string().min(1),
})
const RemoteLogs = z.object({
  id: z.string().min(1),
  state: z.string().min(1),
  tail: z.string(),
})
/** One subscription account as the gateway reports it (`SubscriptionAccountView`). */
export const SubscriptionAccount = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  state: z.enum(['connected', 'sign-in-required', 'auth-expired']),
  sharedPool: z.boolean(),
  prefix: z.string().max(64).default(''),
  prefixError: z.string().max(256).optional(),
  plan: z.string().min(1).max(64).optional(),
  models: z.array(z.object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    contextWindow: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
    input: z.array(z.enum(['text', 'image'])).min(1),
    efforts: z.array(z.string().min(1).max(32)),
  })).optional(),
})
/**
 * Each subscription sign-in: the names its messages give the sign-in and its accounts, and the loopback callback the Mac
 * serves while it is pending, which is the redirect URI registered for the CLI client the model proxy signs in as.
 */
export const SUBSCRIPTION_LOGINS = {
  claude: { login: 'Claude', account: 'Anthropic', port: 54_545, path: '/callback',
    busy: 'Close the other Claude sign-in window and try again.' },
  codex: { login: 'ChatGPT', account: 'OpenAI', port: 1455, path: '/auth/callback',
    busy: 'Close the other ChatGPT sign-in window, or a running `codex login`, and try again.' },
} as const satisfies Record<SubscriptionProvider, { login: string; account: string; port: number; path: string; busy: string }>
const ModelProxy = z.object({
  status: z.string().min(1),
  baseURL: z.string().url().refine(value => {
    const url = new URL(value)
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      && url.pathname === '/v1' && !url.search && !url.hash
  }, 'Loopback model proxy URL'),
  providers: z.array(z.object({
    id: z.enum(['claude', 'codex', 'one-nexus', 'openai']),
    label: z.string().min(1),
    state: z.enum(['connected', 'configured', 'sign-in-required', 'auth-expired', 'missing', 'error']),
    expiresAt: z.string().datetime().optional(),
    lastRefreshAt: z.string().datetime().optional(),
  })),
  deployments: z.array(z.object({
    id: z.string().min(1),
    keyConfigured: z.boolean(),
  })),
  anthropicAccounts: z.array(SubscriptionAccount).default([]),
  openaiAccounts: z.array(SubscriptionAccount).default([]),
})
const LoginStart = z.object({
  url: z.string().url(),
  expiresAt: z.string().datetime(),
})
const LoginStatus = z.object({
  state: z.enum(['idle', 'waiting', 'connected', 'error']),
  error: z.string().optional(),
})
const ModelProxyKey = z.object({
  id: z.string().min(1),
  value: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/),
})

const Health = z.object({ state: z.string(), detail: z.string().default('') }).passthrough()
const Problem = z.object({ code: z.string().optional(), detail: z.string().optional() }).passthrough()
const State = z.object({
  setup: z.object({
    problem: Problem.nullable().optional(),
    feishuProblem: Problem.nullable().optional(),
    accounts: z.object({ repository: z.string(), agent: z.string() }).passthrough().nullable().optional(),
  }).passthrough(),
  load: z.object({
    running: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    maxWorkers: z.number().int().nonnegative(),
  }).passthrough(),
  paused: z.boolean(),
  health: z.record(z.string(), Health).default({}),
}).passthrough()
const Ticket = z.object({
  id: z.string(),
  title: z.string(),
  stage: z.string(),
  updatedAt: z.string(),
}).passthrough()
const Tickets = z.object({ items: z.array(Ticket) }).passthrough()
const Thread = z.object({
  key: z.string(),
  title: z.string(),
  source: z.string(),
  lastAt: z.string(),
  pending: z.number().int().nonnegative().default(0),
  evaluating: z.unknown().optional(),
})
const Threads = z.object({ items: z.array(Thread) }).passthrough()

export type FleetStatus = 'ready' | 'warning' | 'starting' | 'paused' | 'setup' | 'error' | 'stopped' | 'unreachable'
export interface FleetHealthView { name: string; state: string; detail: string }
export interface FleetTicketView { id: string; title: string; stage: string; updatedAt: string }
export interface FleetTriggerView { key: string; title: string; source: string; lastAt: string; pending: number; evaluating: boolean }
export interface FleetDeploymentView {
  id: string
  remote: boolean
  name: string
  repository: string
  profile: string
  url: string
  stateDir: string
  workspace: string
  status: FleetStatus
  detail: string
  health: FleetHealthView[]
  load: { running: number; queued: number; maxWorkers: number }
  tickets: { open: number; pending: number; working: number; idle: number; recent: FleetTicketView[] }
  triggers: { pending: number; evaluating: number; recent: FleetTriggerView[] }
  log?: { path: string; tail: string }
  canControl: boolean
  /** GitHub account the gateway connected as this deployment's agent; only gateway deployments report it. */
  agentLogin?: string
}
export interface FleetView {
  configured: boolean
  selected?: string
  registryPath: string
  gateway?: {
    url: string
    organization?: string
    login?: string
    person?: boolean
    error?: string
  }
  error?: string
  updatedAt: string
  deployments: FleetDeploymentView[]
}

/** One deployment selector entry, read from the registry and gateway fleet without contacting the deployment. */
export type FleetDeploymentChoice = Pick<FleetDeploymentView, 'id' | 'name' | 'repository' | 'agentLogin'>
export interface FleetDeploymentList {
  selected?: string
  deployments: FleetDeploymentChoice[]
}

/** One authenticated management and native peer available to the controller's native transport. */
export interface FleetNativeTarget {
  id: string
  /** Whether management routes append to a gateway path instead of the deployment's loopback origin. */
  remote: boolean
  /** Management API base. A gateway deployment includes its path prefix. */
  url: string
  /** Native transport base. A gateway deployment includes its path prefix. */
  nativeUrl: string
  repository: string
  profile: string
  stateDir: string
  workspace: string
  token: string
}

interface RemoteDeployment {
  id: string
  profile: string
  repository: string
  capabilities: ('lifecycle' | 'logs')[]
}

/** A lifecycle refusal with the HTTP status the management route should return. */
export class FleetControlError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 502, message: string) { super(message) }
}

/** A gateway HTTP refusal preserved while the controller translates it into a Fleet control error. */
class JsonRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

type DeploymentConfig = ManagedConfig

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const emptyTickets = z.object({ items: z.array(Ticket).default([]) })
const emptyThreads = z.object({ items: z.array(Thread).default([]) })
/** Remove credentials that a child deployment or log line may echo. */
export const redactSensitive = (text: string): string => text
  .replace(/([?&](?:token|access_token|api[_-]?key|key)=)[^&\s]+/gi, '$1[redacted]')
  .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|onenx_[A-Za-z0-9_-]{12,})\b/g, '[redacted]')
  .replace(/(Authorization:\s*Bearer\s+)\S+/gi, '$1[redacted]')
  .replace(/((?:api[_-]?key|token)\s*[:=]\s*)["']?[^"'\s]+/gi, '$1[redacted]')
const title = (deployment: Pick<DeploymentConfig, 'repository'>, repository = deployment.repository): string => repository || deployment.repository

/** Several deployments on one repository, such as a reviewer and a compiler agent, are told apart by id. */
function nameSharedRepositories(deployments: { id: string; name: string }[]): void {
  const shared = new Set(deployments.filter((deployment, index) => deployments
    .some((other, at) => at !== index && other.name === deployment.name)).map(deployment => deployment.name))
  for (const deployment of deployments) {
    if (shared.has(deployment.name)) deployment.name = `${deployment.name} · ${deployment.id}`
  }
}

function loadRegistry(path: string): { value?: RegistryConfig; configured: boolean; error?: string } {
  if (!existsSync(path)) return { configured: false }
  try {
    const parsed = Registry.safeParse(JSON.parse(readFileSync(path, 'utf8')) as unknown)
    return parsed.success ? { value: parsed.data, configured: true } : { configured: true, error: `Invalid fleet registry: ${reason(parsed.error)}` }
  } catch (error) {
    return { configured: true, error: `Could not read fleet registry: ${reason(error)}` }
  }
}

function loadGatewaySession(path: string): { value?: GatewaySessionFileConfig; configured: boolean; error?: string } {
  if (!existsSync(path)) return { configured: false }
  try {
    const parsed = GatewaySessionFile.safeParse(JSON.parse(readFileSync(path, 'utf8')) as unknown)
    return parsed.success ? { value: parsed.data, configured: true } : { configured: true, error: `Invalid gateway session: ${reason(parsed.error)}` }
  } catch (error) {
    return { configured: true, error: `Could not read gateway session: ${reason(error)}` }
  }
}

function executable(path: string | undefined): boolean {
  if (!path) return false
  try { accessSync(path, constants.X_OK); return true } catch { return false }
}

function api(base: string, path: string): string {
  return `${base.replace(/\/$/, '')}/orchestrator/api/${path}`
}

function gatewayApi(base: string, path: string): string {
  return `${base.replace(/\/$/, '')}/gateway/api/${path}`
}

/** Build a management route from a local loopback origin or a gateway deployment base. */
export function managementApi(target: FleetNativeTarget, path: string): string {
  return target.remote ? `${target.url.replace(/\/$/, '')}/${path}` : api(target.url, path)
}

async function json<T extends z.ZodType>(url: string, schema: T, token: string, timeoutMs = 2_500): Promise<z.infer<T>> {
  const response = await fetch(url, {
    headers: { 'x-orchestrator-request': '1', 'x-dsh-superagent-native': token, accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`${response.status} from ${new URL(url).pathname}`)
  return schema.parse(await response.json() as unknown)
}

async function requestJson<T extends z.ZodType>(url: string, schema: T, init: RequestInit,
  acceptedStatuses: readonly number[] = []): Promise<z.infer<T>> {
  const response = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(10_000) })
  const value = await response.json().catch(() => {
    throw new JsonRequestError(response.status, `${response.status} from ${new URL(url).pathname}`)
  })
  if (!response.ok || response.status === 202 && !acceptedStatuses.includes(202)) {
    const problem = z.object({ error: z.string().optional(), status: z.string().optional() }).safeParse(value)
    throw new JsonRequestError(response.status, problem.success && problem.data.error ? problem.data.error
      : problem.success && problem.data.status ? problem.data.status
      : `${response.status} from ${new URL(url).pathname}`)
  }
  return schema.parse(value)
}

function logTail(logDir: string | undefined, profile: string): { path: string; tail: string } | undefined {
  if (!logDir || !existsSync(logDir)) return undefined
  try {
    const prefix = `dsh-superagent-${profile}-`
    const files = readdirSync(logDir).filter(name => name.startsWith(prefix) && name.endsWith('.log'))
      .map(name => join(logDir, name)).sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)
    const path = files[0]
    if (!path) return undefined
    const size = statSync(path).size
    const length = Math.min(size, 64 * 1024)
    const buffer = Buffer.alloc(length)
    const descriptor = openSync(path, 'r')
    try { readSync(descriptor, buffer, 0, length, size - length) } finally { closeSync(descriptor) }
    const lines = buffer.toString('utf8').split('\n')
    if (size > length) lines.shift()
    return { path, tail: redactSensitive(lines.slice(-80).join('\n')) }
  } catch { return undefined }
}

function statusOf(state: z.infer<typeof State>): { status: FleetStatus; detail: string } {
  const problems = [
    state.setup.problem?.detail,
    state.setup.feishuProblem?.detail,
    ...Object.values(state.health).filter(item => item.state === 'error').map(item => item.detail),
  ].filter((value): value is string => !!value).map(redactSensitive)
  if (state.setup.problem) return { status: 'setup', detail: problems[0] ?? 'Waiting for setup' }
  const runtime = state.health.runtime?.state
  if (runtime === 'error') return { status: 'error', detail: problems[0] ?? 'Runtime is failing' }
  if (runtime === 'starting') return { status: 'starting', detail: '' }
  if (state.paused || runtime === 'paused') return { status: 'paused', detail: problems[0] ?? 'Processing is paused' }
  if (problems.length) return { status: 'warning', detail: problems[0]! }
  return { status: 'ready', detail: '' }
}

function stopped(logDir: string | undefined, profile: string): boolean {
  return !!logDir && existsSync(join(logDir, 'control', 'profiles', profile, 'manually-stopped'))
}

async function remoteLogTail(target: FleetNativeTarget): Promise<{ path: string; tail: string } | undefined> {
  const value = await json(managementApi(target, 'logs?lines=80'), RemoteLogs, target.token, 15_000)
  if (value.id !== target.id) throw new Error('Gateway returned logs for a different deployment')
  return { path: `journal:${target.id}`, tail: redactSensitive(value.tail) }
}

async function remoteStatus(target: FleetNativeTarget): Promise<{ status: FleetStatus; detail: string } | undefined> {
  const value = await json(managementApi(target, 'status'), RemoteStatus, target.token, 15_000)
  if (value.id !== target.id) throw new Error('Gateway returned status for a different deployment')
  if (value.state === 'activating' || value.state === 'deactivating') return { status: 'starting', detail: '' }
  if (value.state === 'inactive') return { status: 'stopped', detail: 'Stopped intentionally' }
  if (value.state === 'failed') return { status: 'error', detail: 'Deployment service failed' }
  if (value.state === 'active' || value.state === 'reloading') return undefined
  return { status: 'unreachable', detail: `Deployment service is ${redactSensitive(value.state)}` }
}

async function snapshot(
  target: FleetNativeTarget,
  logDir: string | undefined,
  canControl: boolean,
  remoteLogs = false,
): Promise<FleetDeploymentView> {
  try {
    const state = await json(managementApi(target, 'state'), State, target.token)
    const [tickets, threads] = await Promise.all([
      json(managementApi(target, 'tickets?state=open&limit=1000'), Tickets, target.token)
        .catch(() => emptyTickets.parse({})),
      json(managementApi(target, 'threads?filter=recent&limit=20'), Threads, target.token)
        .catch(() => emptyThreads.parse({})),
    ])
    const status = statusOf(state)
    const stage = (value: string) => tickets.items.filter(ticket => ticket.stage === value).length
    const repository = state.setup.accounts?.repository || target.repository
    return {
      id: target.id,
      remote: target.remote,
      name: title({ repository: target.repository }, repository),
      repository,
      profile: target.profile,
      url: target.url,
      stateDir: target.stateDir,
      workspace: target.workspace,
      ...status,
      health: Object.entries(state.health).map(([name, item]) => ({ name, state: item.state, detail: redactSensitive(item.detail) })),
      load: state.load,
      tickets: {
        open: tickets.items.length,
        pending: stage('person'),
        working: stage('working'),
        idle: stage('idle'),
        recent: tickets.items.slice(0, 8).map(ticket => ({ id: ticket.id, title: ticket.title, stage: ticket.stage,
          updatedAt: ticket.updatedAt })),
      },
      triggers: {
        pending: threads.items.reduce((sum, thread) => sum + thread.pending, 0),
        evaluating: threads.items.filter(thread => thread.evaluating !== undefined && thread.evaluating !== null).length,
        recent: threads.items.slice(0, 8).map(thread => ({ key: thread.key, title: thread.title, source: thread.source, lastAt: thread.lastAt,
          pending: thread.pending, evaluating: thread.evaluating !== undefined && thread.evaluating !== null })),
      },
      log: remoteLogs ? await remoteLogTail(target).catch(() => undefined) : logTail(logDir, target.profile),
      canControl,
    }
  } catch (error) {
    const remote = target.remote && canControl
      ? await remoteStatus(target).catch(() => undefined)
      : undefined
    const localStopped = stopped(logDir, target.profile)
    return {
      id: target.id,
      remote: target.remote,
      name: title({ repository: target.repository }),
      repository: target.repository,
      profile: target.profile,
      url: target.url,
      stateDir: target.stateDir,
      workspace: target.workspace,
      status: remote?.status ?? (localStopped ? 'stopped' : 'unreachable'),
      detail: remote?.detail ?? (localStopped ? 'Stopped intentionally' : redactSensitive(reason(error))),
      health: [],
      load: { running: 0, queued: 0, maxWorkers: 0 },
      tickets: { open: 0, pending: 0, working: 0, idle: 0, recent: [] },
      triggers: { pending: 0, evaluating: 0, recent: [] },
      log: remoteLogs ? await remoteLogTail(target).catch(() => undefined) : logTail(logDir, target.profile),
      canControl,
    }
  }
}

export type FleetAction = 'start' | 'stop' | 'restart'

/** Aggregate repository-bound deployments and control only profiles present in the local registry. */
export class Fleet {
  readonly registryPath: string
  readonly gatewaySessionPath: string
  private readonly selectionPath: string
  private readonly busy = new Set<string>()
  /** Gateway address of the device sign-in in progress, so its session goes to the gateway that issued the code. */
  private pendingSignIn?: { url: string; deviceCode: string }
  /** Each provider's pending subscription sign-in, with the loopback listener that waits for its callback. */
  private readonly logins = new Map<SubscriptionProvider, {
    server: Server
    expiresAt: number
    url: string
    timer: ReturnType<typeof setTimeout>
  }>()
  /** `callbackPorts` replaces a provider's registered callback port, for tests. */
  constructor(readonly stateDir: string, private readonly options: {
    callbackPorts?: Partial<Record<SubscriptionProvider, number>>; now?: () => number; gatewayUrl?: string } = {}) {
    this.registryPath = join(stateDir, 'fleet.json')
    this.gatewaySessionPath = join(stateDir, 'gateway.json')
    this.selectionPath = join(stateDir, 'native-deployment.json')
  }

  private localTarget(deployment: DeploymentConfig): FleetNativeTarget {
    return {
      id: deployment.id,
      remote: false,
      url: deployment.url,
      nativeUrl: deployment.url,
      repository: deployment.repository,
      profile: deployment.profile,
      stateDir: deployment.stateDir,
      workspace: deployment.workspace,
      token: nativeToken(deployment.stateDir, false) ?? '',
    }
  }

  private remoteTarget(session: AuthenticatedGatewaySession, deployment: RemoteDeployment): FleetNativeTarget {
    return {
      id: deployment.id,
      remote: true,
      url: `${session.url.replace(/\/$/, '')}/gateway/api/deployment/${deployment.id}`,
      nativeUrl: `${session.url.replace(/\/$/, '')}/gateway/native/${deployment.id}`,
      repository: deployment.repository,
      profile: deployment.profile,
      stateDir: '',
      workspace: '',
      token: session.token,
    }
  }

  private async remoteTargets(): Promise<{ value?: z.infer<typeof GatewayFleet>; error?: string; configured: boolean }> {
    const loaded = loadGatewaySession(this.gatewaySessionPath)
    if (loaded.error) return { configured: true, error: loaded.error }
    if (!loaded.value?.token) return { configured: true }
    const token = loaded.value.token
    try {
      const value = await requestJson(gatewayApi(loaded.value.url, 'fleet'), GatewayFleet, {
        headers: { accept: 'application/json', 'x-orchestrator-request': '1', 'x-dsh-superagent-native': token },
      })
      return { configured: true, value }
    } catch (error) {
      return { configured: true, error: `Gateway fleet is unavailable: ${reason(error)}` }
    }
  }

  private localTargets(loaded: ReturnType<typeof loadRegistry>): FleetNativeTarget[] {
    return (loaded.value?.deployments ?? []).map(deployment => this.localTarget(deployment))
  }

  async view(): Promise<FleetView> {
    const loaded = loadRegistry(this.registryPath)
    const [local, remote] = await Promise.all([Promise.resolve(loaded), this.remoteTargets()])
    const control = loaded.value?.controlScript
    const logDir = loaded.value?.logDir
    const localDeployments = this.localTargets(local)
    const localIds = new Set(localDeployments.map(target => target.id))
    const duplicates = (remote.value?.deployments ?? []).filter(deployment => localIds.has(deployment.id))
    const gatewaySession = loadGatewaySession(this.gatewaySessionPath)
    const session = gatewaySession.value
    const token = session?.token
    const remoteDeployments = session !== undefined && token !== undefined && remote.value
      ? remote.value.deployments
        .filter(deployment => !localIds.has(deployment.id))
        .map(deployment => ({
          target: this.remoteTarget({ url: session.url, token }, deployment),
          capabilities: new Set(deployment.capabilities),
          agentLogin: deployment.agentLogin,
        }))
      : []
    const deployments = await Promise.all([
      ...localDeployments.map(target => snapshot(target, logDir, executable(control))),
      ...remoteDeployments.map(item => snapshot(
        item.target,
        undefined,
        item.capabilities.has('lifecycle'),
        item.capabilities.has('logs'),
      ).then(view => item.agentLogin === undefined ? view : { ...view, agentLogin: item.agentLogin })),
    ])
    nameSharedRepositories(deployments)
    const selected = this.selectedId()
    const gatewayError = remote.error ?? gatewaySession.error ?? (duplicates.length ? `Remote deployment id already exists locally: ${duplicates.map(item => item.id).join(', ')}` : undefined)
    return {
      configured: loaded.configured,
      ...session ? { gateway: {
        url: session.url,
        ...remote.value ? { organization: remote.value.organization, login: remote.value.login, person: remote.value.person } : {},
        ...gatewayError ? { error: gatewayError } : {},
      } } : remote.configured && gatewayError ? { gateway: { url: '', error: gatewayError } } : {},
      ...selected !== undefined && deployments.some(deployment => deployment.id === selected)
        ? { selected }
        : {},
      registryPath: this.registryPath,
      ...loaded.error ? { error: loaded.error } : {},
      updatedAt: new Date().toISOString(),
      deployments,
    }
  }

  /**
   * List the deployment choices without requesting any deployment's state, so a selector can render before snapshots.
   * Names come from the registry and gateway fleet, so they can differ from `view()` when a deployment reports another
   * repository in its setup.
   * @returns Local then gateway deployments, and the selection when it names one of them.
   */
  async deployments(): Promise<FleetDeploymentList> {
    const loaded = loadRegistry(this.registryPath)
    const remote = await this.remoteTargets()
    const local = (loaded.value?.deployments ?? []).map(deployment => ({ id: deployment.id, name: title(deployment),
      repository: deployment.repository }))
    const localIds = new Set(local.map(deployment => deployment.id))
    const session = loadGatewaySession(this.gatewaySessionPath).value
    const deployments: FleetDeploymentChoice[] = [...local, ...session?.token !== undefined
      ? (remote.value?.deployments ?? []).filter(deployment => !localIds.has(deployment.id)).map(deployment => ({
        id: deployment.id, name: title(deployment), repository: deployment.repository,
        ...deployment.agentLogin === undefined ? {} : { agentLogin: deployment.agentLogin },
      }))
      : []]
    nameSharedRepositories(deployments)
    const selected = this.selectedId()
    return { ...selected !== undefined && deployments.some(deployment => deployment.id === selected) ? { selected } : {}, deployments }
  }

  async control(id: string, action: FleetAction): Promise<{ id: string; action: FleetAction; code: number; output: string }> {
    const loaded = loadRegistry(this.registryPath)
    if (loaded.error) throw new FleetControlError(400, loaded.error)
    const deployment = loaded.value?.deployments.find(item => item.id === id)
    if (!deployment) {
      const remote = await this.remoteTargets()
      const remoteDeployment = remote.value?.deployments.find(item => item.id === id)
      if (remoteDeployment) {
        if (!remoteDeployment.capabilities.includes('lifecycle')) {
          throw new FleetControlError(409, `Lifecycle control is unavailable for the remote deployment ${id}`)
        }
        if (this.busy.has(id)) throw new FleetControlError(409, `Another lifecycle action is already running for ${id}`)
        this.busy.add(id)
        try {
          const session = this.authenticatedGatewaySession()
          const target = this.remoteTarget(session, remoteDeployment)
          const result = await requestJson(managementApi(target, 'lifecycle'), RemoteLifecycle, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json',
              'x-orchestrator-request': '1', 'x-dsh-superagent-native': target.token },
            body: JSON.stringify({ action }),
            signal: AbortSignal.timeout(310_000),
          })
          if (result.id !== id || result.action !== action) {
            throw new FleetControlError(502, 'Gateway returned a different lifecycle result')
          }
          return { id, action, code: 0,
            output: redactSensitive(result.output || `${action} completed (${result.state})`) }
        } catch (error) {
          if (error instanceof FleetControlError) throw error
          if (error instanceof JsonRequestError) {
            const status = error.status === 400 || error.status === 404 || error.status === 409 || error.status === 502
              ? error.status : 502
            throw new FleetControlError(status, redactSensitive(error.message))
          }
          throw new FleetControlError(502, redactSensitive(reason(error)))
        } finally {
          this.busy.delete(id)
        }
      }
      if (remote.error) throw new FleetControlError(502, remote.error)
      throw new FleetControlError(404, `Deployment not found: ${id}`)
    }
    const script = loaded.value?.controlScript
    if (!executable(script) || !script) throw new FleetControlError(400, 'The configured fleet control script is not executable')
    if (this.busy.has(id)) throw new FleetControlError(409, `Another lifecycle action is already running for ${id}`)
    this.busy.add(id)
    try {
      const args = [action, '--profile', deployment.profile, '--url', deployment.url, '--state-dir', deployment.stateDir]
      if (action !== 'start') args.push('--stop-timeout', '60')
      const result = await run(script, args)
      if (![0, 2, 3].includes(result.code)) throw new FleetControlError(400, result.output || `${action} failed`)
      return { id, action, ...result, output: redactSensitive(result.output) }
    } finally { this.busy.delete(id) }
  }

  /** Resolve a local deployment only from the validated registry. */
  private localManagementTarget(deployment: DeploymentConfig): FleetNativeTarget {
    const target = this.localTarget(deployment)
    if (target.token === '') throw new FleetControlError(400, `Deployment native capability is missing for ${deployment.id}`)
    return target
  }

  /** Resolve a local or gateway deployment from validated controller state. */
  async managementTarget(id: string): Promise<FleetNativeTarget> {
    const loaded = loadRegistry(this.registryPath)
    if (loaded.error) throw new FleetControlError(400, loaded.error)
    const deployment = loaded.value?.deployments.find(item => item.id === id)
    if (deployment) return this.localManagementTarget(deployment)
    const remote = await this.remoteTargets()
    if (remote.value?.deployments.some(item => item.id === id)) {
      const loaded = loadGatewaySession(this.gatewaySessionPath)
      if (loaded.error) throw new FleetControlError(502, loaded.error)
      const session = loaded.value
      if (session?.token === undefined) throw new FleetControlError(502, 'Gateway sign-in required')
      return this.remoteTarget({ url: session.url, token: session.token }, remote.value.deployments.find(item => item.id === id)!)
    }
    if (remote.error) throw new FleetControlError(502, remote.error)
    throw new FleetControlError(404, `Deployment not found: ${id}`)
  }

  async gatewayStatus(): Promise<{ configured: boolean; url?: string; organization?: string; login?: string; person?: boolean; error?: string }> {
    const loaded = loadGatewaySession(this.gatewaySessionPath)
    // A packaged controller may name a default address; an address saved by sign-in takes precedence.
    const fallback = this.options.gatewayUrl ? { url: this.options.gatewayUrl } : {}
    if (!loaded.value) return { configured: loaded.configured, ...fallback, ...loaded.error ? { error: loaded.error } : {} }
    if (loaded.value.token === undefined) return { configured: true, url: loaded.value.url }
    const remote = await this.remoteTargets()
    return {
      configured: true,
      url: loaded.value.url,
      ...remote.value ? { organization: remote.value.organization, login: remote.value.login, person: remote.value.person } : {},
      ...remote.error ? { error: remote.error } : {},
    }
  }

  /**
   * Start the gateway's GitHub device sign-in.
   * @param url Gateway address the person entered.
   */
  async startGatewayDevice(url: string): Promise<z.infer<typeof GatewayDevice>> {
    const address = this.gatewayAddress(url)
    await this.probeGateway(address)
    let device: z.infer<typeof GatewayDevice>
    try {
      device = await requestJson(gatewayApi(address, 'device'), GatewayDevice, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: '{}',
      })
    } catch (error) {
      throw new FleetControlError(502, `Gateway sign-in is unavailable: ${reason(error)}`)
    }
    this.pendingSignIn = { url: address, deviceCode: device.device_code }
    return device
  }

  /** Refuse an address where no Superagent gateway answers, before a device code is requested from it. */
  private async probeGateway(address: string): Promise<void> {
    let response: Response
    try {
      response = await fetch(gatewayApi(address, 'health'), { headers: { accept: 'application/json' }, redirect: 'error',
        signal: AbortSignal.timeout(10_000) })
    } catch (error) {
      throw new FleetControlError(400, `No Superagent gateway answers at ${address}: ${reason(error)}`)
    }
    const body = await response.json().catch(() => undefined) as unknown
    if (response.ok && GatewayHealth.safeParse(body).success) return
    // Gateways that predate the health route refuse it as an unauthenticated API request.
    if (response.status === 401 && GatewaySignInRequired.safeParse(body).success) return
    throw new FleetControlError(400, `No Superagent gateway answers at ${address}: ${response.status} from /gateway/api/health`)
  }

  /**
   * Finish device sign-in at the gateway that issued the code, and write `gateway.json` with its address and session.
   * @param deviceCode Device code from `startGatewayDevice`.
   */
  async completeGatewaySession(deviceCode: string): Promise<{ login: string; organization: string; expiresAt: string }> {
    const pending = this.pendingSignIn
    if (pending?.deviceCode !== deviceCode) throw new FleetControlError(400, 'Start gateway sign-in again')
    const address = pending.url
    let session: z.infer<typeof GatewaySession>
    try {
      session = await requestJson(gatewayApi(address, 'session'), GatewaySession, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ device_code: deviceCode }),
      })
    } catch (error) {
      throw new FleetControlError(502, `Gateway sign-in failed: ${reason(error)}`)
    }
    const temporary = `${this.gatewaySessionPath}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ version: 1, url: address, token: session.nativeToken })}\n`, { mode: 0o600 })
    renameSync(temporary, this.gatewaySessionPath)
    this.pendingSignIn = undefined
    return { login: session.login, organization: session.organization, expiresAt: session.expiresAt }
  }

  private gatewayAddress(url: string): string {
    const address = gatewayAddress.safeParse(url.trim())
    if (!address.success) throw new FleetControlError(400, 'The gateway address must be an http(s) URL without a query or fragment')
    return address.data
  }

  private authenticatedGatewaySession(): { url: string; token: string } {
    const loaded = loadGatewaySession(this.gatewaySessionPath)
    if (loaded.error) throw new FleetControlError(400, loaded.error)
    if (!loaded.value) throw new FleetControlError(400, 'The gateway address is not configured')
    if (loaded.value.token === undefined) throw new FleetControlError(400, 'Gateway sign-in required')
    return { url: loaded.value.url, token: loaded.value.token }
  }

  async createGatewayPerson(): Promise<z.infer<typeof GatewayPerson>> {
    const session = this.authenticatedGatewaySession()
    try {
      return await requestJson(gatewayApi(session.url, 'person'), GatewayPerson, {
        method: 'POST',
        headers: { accept: 'application/json', 'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token },
      })
    } catch (error) {
      throw new FleetControlError(502, `Gateway onboarding failed: ${reason(error)}`)
    }
  }

  async createGatewayDeployment(id: string, repository: string): Promise<z.infer<typeof GatewayDeployment>> {
    const session = this.authenticatedGatewaySession()
    try {
      return await requestJson(gatewayApi(session.url, 'deployment'), GatewayDeployment, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json',
          'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token },
        body: JSON.stringify({ id, repository }),
      })
    } catch (error) {
      throw new FleetControlError(502, `Gateway onboarding failed: ${reason(error)}`)
    }
  }

  /**
   * Remove a gateway deployment: the gateway stops its units, revokes its model-proxy keys, and archives its state on the server.
   * @param id Gateway deployment id.
   * @returns The server path of the archive that holds the deployment's state.
   */
  async removeGatewayDeployment(id: string): Promise<z.infer<typeof GatewayDeploymentRemoved>> {
    const session = this.authenticatedGatewaySession()
    try {
      const result = await requestJson(gatewayApi(session.url, `deployment/${id}`), GatewayDeploymentRemoved, {
        method: 'DELETE',
        headers: { accept: 'application/json', 'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token },
        signal: AbortSignal.timeout(360_000),
      })
      if (result.id !== id) throw new FleetControlError(502, 'Gateway removed a different deployment')
      return result
    } catch (error) {
      if (error instanceof FleetControlError) throw error
      const status = error instanceof JsonRequestError && (error.status === 404 || error.status === 409) ? error.status : 502
      throw new FleetControlError(status, `Deployment removal failed: ${redactSensitive(reason(error))}`)
    }
  }

  async configureGatewayDeploymentCredentials(id: string, githubToken: string): Promise<z.infer<typeof GatewayCredentials>> {
    const session = this.authenticatedGatewaySession()
    try {
      return await requestJson(gatewayApi(session.url, `deployment/${id}/credentials`), GatewayCredentials, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json',
          'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token },
        body: JSON.stringify({ githubToken }),
      })
    } catch (error) {
      throw new FleetControlError(502, `Gateway credential setup failed: ${reason(error)}`)
    }
  }

  private async gatewayCluster<T>(path: string, schema: z.ZodType<T>, method: string, body?: unknown): Promise<T> {
    const session = this.authenticatedGatewaySession()
    try {
      return await requestJson(gatewayApi(session.url, path), schema, {
        method,
        headers: { accept: 'application/json', 'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token,
          ...body === undefined ? {} : { 'content-type': 'application/json' } },
        ...body === undefined ? {} : { body: JSON.stringify(body) },
      })
    } catch (error) {
      throw new FleetControlError(502, `Cluster request failed: ${reason(error)}`)
    }
  }

  /** The person's connected clusters as the gateway's index lists them; no cluster is contacted. */
  listGatewayClusters(id: string): Promise<z.infer<typeof GatewayClusterList>> {
    return this.gatewayCluster(`deployment/${id}/clusters`, GatewayClusterList, 'GET')
  }

  /**
   * Connect a cluster, or confirm its host key and finish connecting it.
   * @returns `host-key-pending` with the fingerprint to confirm until `form.hostKeyFingerprint` is sent.
   */
  connectGatewayCluster(id: string, form: ClusterConnectForm): Promise<z.infer<typeof GatewayClusterConnected>> {
    return this.gatewayCluster(`deployment/${id}/clusters`, GatewayClusterConnected, 'POST', form)
  }

  gatewayClusterStatus(id: string, name: string): Promise<z.infer<typeof GatewayCluster>> {
    return this.gatewayCluster(`deployment/${id}/clusters/${name}/status`, GatewayCluster, 'GET')
  }

  renewGatewayCluster(id: string, name: string): Promise<z.infer<typeof GatewayClusterRenewed>> {
    return this.gatewayCluster(`deployment/${id}/clusters/${name}/renew`, GatewayClusterRenewed, 'POST')
  }

  removeGatewayCluster(id: string, name: string): Promise<z.infer<typeof GatewayClusterRemoved>> {
    return this.gatewayCluster(`deployment/${id}/clusters/${name}`, GatewayClusterRemoved, 'DELETE')
  }

  /**
   * Start the GitHub device flow that connects an agent account to a gateway deployment.
   * @param id Gateway deployment id.
   * @returns The device code the agent account enters at the verification address.
   */
  async startAgentDevice(id: string): Promise<z.infer<typeof GatewayDevice>> {
    const session = this.authenticatedGatewaySession()
    try {
      return await requestJson(gatewayApi(session.url, `deployment/${id}/agent-device`), GatewayDevice, {
        method: 'POST',
        headers: { accept: 'application/json', 'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token },
      })
    } catch (error) {
      throw new FleetControlError(502, `Agent account connection is unavailable: ${reason(error)}`)
    }
  }

  /**
   * Finish the agent device flow once the agent account has entered the code.
   * @param id Gateway deployment id.
   * @param deviceCode Device code from {@link startAgentDevice}.
   * @returns The saved credentials, or the GitHub device-flow status while the code is not yet entered.
   */
  async completeAgentDevice(id: string, deviceCode: string): Promise<z.infer<typeof GatewayCredentials> | { pending: string }> {
    const session = this.authenticatedGatewaySession()
    try {
      const value = await requestJson(gatewayApi(session.url, `deployment/${id}/agent-session`),
        z.union([GatewayCredentials, GatewayAgentPending]), {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json',
            'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token },
          body: JSON.stringify({ device_code: deviceCode }),
        }, [202])
      return 'status' in value ? { pending: value.status } : value
    } catch (error) {
      if (error instanceof JsonRequestError && error.status === 429) return { pending: 'slow_down' }
      throw new FleetControlError(502, `Agent account connection failed: ${reason(error)}`)
    }
  }

  async signOutGateway(): Promise<{ signedOut: true }> {
    const loaded = loadGatewaySession(this.gatewaySessionPath)
    if (loaded.error) throw new FleetControlError(400, loaded.error)
    if (loaded.value !== undefined) {
      const temporary = `${this.gatewaySessionPath}.${process.pid}.tmp`
      writeFileSync(temporary, `${JSON.stringify({ version: 1, url: loaded.value.url })}\n`, { mode: 0o600 })
      renameSync(temporary, this.gatewaySessionPath)
    }
    return { signedOut: true }
  }

  async modelProxyStatus(): Promise<ModelProxyView> {
    const session = this.authenticatedGatewaySession()
    try {
      return await requestJson(gatewayApi(session.url, 'model-proxy'), ModelProxy, {
        headers: { accept: 'application/json', 'x-orchestrator-request': '1',
          'x-dsh-superagent-native': session.token },
      })
    } catch (error) {
      throw new FleetControlError(502, `Model proxy status is unavailable: ${reason(error)}`)
    }
  }

  async setModelProviderKey(provider: 'one-nexus' | 'openai', apiKey: string):
  Promise<{ provider: 'one-nexus' | 'openai'; configured: true }> {
    const session = this.authenticatedGatewaySession()
    try {
      return await requestJson(gatewayApi(session.url, `model-proxy/provider/${provider}`), z.object({
        provider: z.enum(['one-nexus', 'openai']), configured: z.literal(true),
      }), {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json',
          'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token },
        body: JSON.stringify({ apiKey }),
      })
    } catch (error) {
      throw new FleetControlError(502, `Model provider setup failed: ${reason(error)}`)
    }
  }

  async createModelProxyKey(id: string): Promise<z.infer<typeof ModelProxyKey>> {
    const session = this.authenticatedGatewaySession()
    try {
      const value = await requestJson(gatewayApi(session.url, `model-proxy/deployment/${id}/key`), ModelProxyKey, {
        method: 'POST',
        headers: { accept: 'application/json', 'x-orchestrator-request': '1',
          'x-dsh-superagent-native': session.token },
      })
      if (value.id !== id) throw new Error('Gateway returned a key for a different deployment')
      return value
    } catch (error) {
      if (error instanceof FleetControlError) throw error
      throw new FleetControlError(502, `Model proxy key creation failed: ${reason(error)}`)
    }
  }

  async revokeModelProxyKey(id: string, value: string): Promise<void> {
    const session = this.authenticatedGatewaySession()
    try {
      await requestJson(gatewayApi(session.url, `model-proxy/deployment/${id}/key`), z.object({
        id: z.string(), revoked: z.literal(true),
      }), {
        method: 'DELETE',
        headers: { accept: 'application/json', 'content-type': 'application/json',
          'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token },
        body: JSON.stringify({ value }),
      })
    } catch (error) {
      throw new FleetControlError(502, `Model proxy key rollback failed: ${reason(error)}`)
    }
  }

  async finalizeModelProxyKey(id: string, keep: string): Promise<void> {
    const session = this.authenticatedGatewaySession()
    try {
      await requestJson(gatewayApi(session.url, `model-proxy/deployment/${id}/key/finalize`), z.object({
        id: z.string(), pruned: z.literal(true),
      }), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json',
          'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token },
        body: JSON.stringify({ keep }),
      })
    } catch (error) {
      throw new FleetControlError(502, `Model proxy key finalization failed: ${reason(error)}`)
    }
  }

  /**
   * Start a subscription sign-in in the signed-in person's model proxy, or return the one still pending, and listen on
   * loopback for its callback until it expires.
   * @param provider The proxy's OAuth provider for the subscription.
   * @returns The provider's sign-in page and when the sign-in expires.
   */
  async startSubscriptionLogin(provider: SubscriptionProvider): Promise<{ url: string; expiresAt: string }> {
    const pending = this.logins.get(provider)
    if (pending !== undefined && pending.expiresAt > this.now()) {
      return { url: pending.url, expiresAt: new Date(pending.expiresAt).toISOString() }
    }
    this.closeLogin(provider)
    const server = await this.bindCallback(provider)
    const session = this.authenticatedGatewaySession()
    try {
      const value = await requestJson(gatewayApi(session.url, `model-proxy/${provider}/connect`), LoginStart, {
        method: 'POST',
        headers: { accept: 'application/json', 'x-orchestrator-request': '1',
          'x-dsh-superagent-native': session.token },
      })
      const expiresAt = Date.parse(value.expiresAt)
      const timer = setTimeout(() => this.closeLogin(provider), Math.min(2_147_483_647, Math.max(0, expiresAt - this.now())))
      this.logins.set(provider, { server, expiresAt, url: value.url, timer })
      return { url: value.url, expiresAt: value.expiresAt }
    } catch (error) {
      server.close()
      if (error instanceof FleetControlError) throw error
      throw new FleetControlError(502, `${SUBSCRIPTION_LOGINS[provider].login} login could not start: ${reason(error)}`)
    }
  }

  /**
   * Read the progress of a subscription sign-in; one that ended closes its callback listener.
   * @param provider The proxy's OAuth provider for the subscription.
   * @returns `idle` when no sign-in is pending here.
   */
  async subscriptionLoginStatus(provider: SubscriptionProvider): Promise<z.infer<typeof LoginStatus>> {
    if (!this.logins.has(provider)) return { state: 'idle' }
    const session = this.authenticatedGatewaySession()
    try {
      const value = await requestJson(gatewayApi(session.url, `model-proxy/${provider}/status`), LoginStatus, {
        headers: { accept: 'application/json', 'x-orchestrator-request': '1',
          'x-dsh-superagent-native': session.token },
      })
      if (value.state === 'connected' || value.state === 'error' || value.state === 'idle') this.closeLogin(provider)
      return value
    } catch (error) {
      throw new FleetControlError(502, `${SUBSCRIPTION_LOGINS[provider].login} login status is unavailable: ${reason(error)}`)
    }
  }

  /**
   * Cancel a pending subscription sign-in and close its callback listener.
   * @param provider The proxy's OAuth provider for the subscription.
   * @returns Whether a sign-in was pending.
   */
  async cancelSubscriptionLogin(provider: SubscriptionProvider): Promise<{ cancelled: boolean }> {
    if (!this.logins.has(provider)) return { cancelled: false }
    const session = this.authenticatedGatewaySession()
    try {
      const value = await requestJson(gatewayApi(session.url, `model-proxy/${provider}/session`), z.object({
        cancelled: z.boolean(),
      }), {
        method: 'DELETE',
        headers: { accept: 'application/json', 'x-orchestrator-request': '1',
          'x-dsh-superagent-native': session.token },
      })
      this.closeLogin(provider)
      return value
    } catch (error) {
      throw new FleetControlError(502, `${SUBSCRIPTION_LOGINS[provider].login} login cancellation failed: ${reason(error)}`)
    }
  }

  /**
   * Remove one subscription account from the signed-in user's model proxy.
   * @param provider The proxy's OAuth provider for the subscription.
   * @param id Credential file name reported in `anthropicAccounts[].id` or `openaiAccounts[].id`.
   * @returns Removal acknowledgement.
   */
  async removeSubscriptionAccount(provider: SubscriptionProvider, id: string): Promise<{ removed: true }> {
    const session = this.authenticatedGatewaySession()
    try {
      return await requestJson(gatewayApi(session.url, `model-proxy/${provider}/accounts/${encodeURIComponent(id)}`),
        z.object({ removed: z.literal(true) }), {
          method: 'DELETE',
          headers: { accept: 'application/json', 'x-orchestrator-request': '1',
            'x-dsh-superagent-native': session.token },
        })
    } catch (error) {
      throw new FleetControlError(502, `${SUBSCRIPTION_LOGINS[provider].account} account removal failed: ${reason(error)}`)
    }
  }

  dispose(): void {
    for (const provider of [...this.logins.keys()]) this.closeLogin(provider)
  }

  private async bindCallback(provider: SubscriptionProvider): Promise<Server> {
    const port = this.options.callbackPorts?.[provider] ?? SUBSCRIPTION_LOGINS[provider].port
    const server = createServer((request, response) => {
      void this.handleCallback(provider, request.url ?? '/', response)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const failure = (error: NodeJS.ErrnoException): void => reject(error)
        server.once('error', failure)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', failure)
          resolve()
        })
      })
      return server
    } catch (error) {
      server.close()
      const code = (error as NodeJS.ErrnoException).code
      throw new FleetControlError(409, code === 'EADDRINUSE'
        ? `Port ${port} is already in use. ${SUBSCRIPTION_LOGINS[provider].busy}`
        : `Could not open the ${SUBSCRIPTION_LOGINS[provider].login} callback listener: ${reason(error)}`)
    }
  }

  private async handleCallback(provider: SubscriptionProvider, raw: string, response: ServerResponse): Promise<void> {
    const url = new URL(raw, 'http://127.0.0.1')
    if (url.pathname !== SUBSCRIPTION_LOGINS[provider].path) {
      callbackPage(response, 404, 'Not found', `This is not a ${SUBSCRIPTION_LOGINS[provider].login} authorization callback.`)
      return
    }
    const pending = this.logins.get(provider)
    if (pending === undefined || pending.expiresAt <= this.now()) {
      callbackPage(response, 410, 'Sign-in expired', 'Return to DeepSeek Harness and start again.')
      this.closeLogin(provider)
      return
    }
    const code = url.searchParams.get('code') ?? undefined
    const error = url.searchParams.get('error') ?? undefined
    const state = url.searchParams.get('state') ?? undefined
    if (state === undefined || code === undefined && error === undefined) {
      callbackPage(response, 400, 'Incomplete authorization', 'Return to DeepSeek Harness and start again.')
      return
    }
    const session = this.authenticatedGatewaySession()
    try {
      await requestJson(gatewayApi(session.url, `model-proxy/${provider}/callback`), z.object({
        accepted: z.literal(true),
      }), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json',
          'x-orchestrator-request': '1', 'x-dsh-superagent-native': session.token },
        body: JSON.stringify({ state, ...code === undefined ? {} : { code }, ...error === undefined ? {} : { error } }),
      }, [202])
      callbackPage(response, 200, 'Authorization received',
        'Return to DeepSeek Harness. The connection will finish automatically; you can close this tab.')
    } catch {
      callbackPage(response, 400, 'Authorization could not be completed',
        'Return to DeepSeek Harness, check the connection state, and start again.')
    }
  }

  private closeLogin(provider: SubscriptionProvider): void {
    const pending = this.logins.get(provider)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    pending.server.close()
    this.logins.delete(provider)
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** Select the deployment whose native DSH state and streams the Desktop controller serves. */
  async select(id: string): Promise<{ selected: string }> {
    await this.managementTarget(id)
    const temporary = `${this.selectionPath}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ version: 1, deployment: id })}\n`, { mode: 0o600 })
    renameSync(temporary, this.selectionPath)
    return { selected: id }
  }

  /** Resolve the selected deployment, or undefined before the first selection. */
  async nativeTarget(): Promise<FleetNativeTarget | undefined> {
    const id = this.selectedId()
    if (id === undefined) return undefined
    return this.managementTarget(id)
  }

  /**
   * Resolve only the `fleet.json` deployments, without reading the gateway fleet.
   * @returns Local deployment peers.
   * @throws FleetControlError with status 400 when `fleet.json` is invalid.
   */
  localNativeTargets(): FleetNativeTarget[] {
    const loaded = loadRegistry(this.registryPath)
    if (loaded.error) throw new FleetControlError(400, loaded.error)
    return (loaded.value?.deployments ?? []).map(deployment => this.localManagementTarget(deployment))
  }

  /**
   * Resolve every validated deployment as an independently authenticated native peer.
   * Without a usable gateway sign-in only `fleet.json` deployments are returned.
   * @returns Local and gateway deployment peers.
   * @throws FleetControlError with status 502 when a signed-in gateway fleet cannot be read, instead of omitting its
   * deployments.
   */
  async nativeTargets(): Promise<FleetNativeTarget[]> {
    const local = this.localNativeTargets()
    const remote = await this.remoteTargets()
    const localIds = new Set(local.map(target => target.id))
    const session = loadGatewaySession(this.gatewaySessionPath)
    if (session.error || !session.value?.token) return local
    if (remote.error) throw new FleetControlError(502, remote.error)
    const gatewaySession = { url: session.value.url, token: session.value.token }
    return [...local, ...(remote.value?.deployments ?? [])
      .filter(deployment => !localIds.has(deployment.id))
      .map(deployment => this.remoteTarget(gatewaySession, deployment))]
  }

  /**
   * List the ids `nativeTargets()` would resolve, failing instead of omitting gateway deployments when the gateway fleet
   * cannot be read.
   * @returns Sorted local and gateway deployment ids.
   */
  async deploymentIds(): Promise<string[]> {
    const loaded = loadRegistry(this.registryPath)
    if (loaded.error) throw new FleetControlError(400, loaded.error)
    const remote = await this.remoteTargets()
    if (remote.error) throw new FleetControlError(502, remote.error)
    const ids = new Set((loaded.value?.deployments ?? []).map(deployment => deployment.id))
    for (const deployment of remote.value?.deployments ?? []) ids.add(deployment.id)
    return [...ids].sort()
  }

  private selectedId(): string | undefined {
    if (!existsSync(this.selectionPath)) return undefined
    try {
      return Selection.parse(JSON.parse(readFileSync(this.selectionPath, 'utf8')) as unknown).deployment
    } catch (error) {
      throw new FleetControlError(400, `Invalid native deployment selection: ${reason(error)}`)
    }
  }
}

function callbackPage(response: ServerResponse, status: number, heading: string, detail: string): void {
  const escape = (value: string): string => value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!)
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
  })
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escape(heading)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:38rem;margin:12vh auto;padding:2rem;color:#172019}
h1{font-size:1.6rem;margin:0 0 .75rem}p{color:#52605a}</style><h1>${escape(heading)}</h1><p>${escape(detail)}</p></html>`)
}

function run(script: string, args: string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(script, args, { env: process.env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let timedOut = false
    const collect = (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-64 * 1024) }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, 180_000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) reject(new FleetControlError(400, 'Lifecycle action timed out'))
      else resolve({ code: code ?? (signal ? 1 : 0), output: output.trim() })
    })
  })
}
