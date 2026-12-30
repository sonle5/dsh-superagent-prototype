/** Public, session-authenticated gateway for a server-local Superagent fleet. */
import type { Context } from '@deepseek-ai/cordis'
import { spawn } from 'node:child_process'
import { createHmac, createPrivateKey, randomBytes, sign, timingSafeEqual, type KeyObject } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { z } from 'zod'
import { DEPLOYMENT_ROUTES, SUBSCRIPTION_PROVIDERS, matchesRoute, type SubscriptionProvider } from './api.ts'
import { nativeToken } from './native-auth.ts'
import { INTERNAL_HEADER, INTERNAL_REQUEST_HEADER } from './native-transport.ts'
import { LIMITS } from '../limits.ts'
import { SUBSCRIPTION_LOGINS, SubscriptionAccount, redactSensitive, type FleetNativeTarget } from './fleet.ts'
import { setTicketProvider, syncProxyProviders, unsetTicketProvider, type ProxyFleet } from './providers.ts'
import { MeterWant, TicketUsage, type MeterAnswer } from './ticket-meter.ts'
import { CadenceEdit, ConfirmedCadence, currentCadence, freshPage } from './live-page.ts'

const PREFIX = '/gateway/api'
const COOKIE = 'dsh-superagent-gateway'
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
const GITHUB_DEVICE_URL = 'https://github.com/login/device/code'
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const GITHUB_USER_URL = 'https://api.github.com/user'
const NATIVE_MAX_BODY_BYTES = 300 * 1024 * 1024
export const LIFECYCLE_HELPER_TIMEOUT_MS = 350_000
/** How often the gateway answers what metered Tickets need, such as the key a Ticket's launch waits for. */
export const TICKET_METER_SYNC_MS = 5_000

const organization = z.string().trim().regex(/^[A-Za-z0-9_.-]+$/, 'GitHub organization login')
const Deployment = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase deployment id'),
  profile: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/, 'DSH profile name'),
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/repository'),
  url: z.string().url().refine(value => {
    const target = new URL(value)
    return target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
      && target.pathname === '/' && !target.search && !target.hash
  }, 'Loopback HTTP URL'),
  stateDir: z.string().refine(isAbsolute, 'Absolute path'),
  workspace: z.string().refine(isAbsolute, 'Absolute path'),
  tokenDir: z.string().refine(isAbsolute, 'Absolute path').optional(),
  ownerLogin: organization.optional(),
  /** GitHub login of the agent account whose token was saved through the credentials operation. */
  agentLogin: z.string().regex(/^[A-Za-z0-9-]+$/, 'GitHub login').optional(),
})
const Person = z.object({
  login: z.string().regex(/^[A-Za-z0-9-]+$/, 'GitHub login'),
  deployments: z.array(Deployment),
})
const Onboarding = z.object({
  command: z.array(z.string().min(1)).min(1),
  gatewayUser: z.string().regex(/^[a-z_][a-z0-9-]*$/, 'Linux user name'),
  gatewayGroup: z.string().regex(/^[a-z_][a-z0-9-]*$/, 'Linux group name'),
  checkout: z.string().refine(isAbsolute, 'Absolute path'),
  baseDir: z.string().refine(isAbsolute, 'Absolute path'),
  modelProxy: z.object({
    binary: z.string().refine(isAbsolute, 'Absolute path'),
    portRange: z.object({
      start: z.number().int().min(1024).max(65_535),
      end: z.number().int().min(1024).max(65_535),
    }).refine(range => range.end >= range.start, 'Model proxy port range must be ascending')
      .refine(range => range.end - range.start < 1_000, 'Model proxy port range may contain at most 1000 ports'),
  }).optional(),
  /** Overrides the address each cluster's bastion key line admits with `from=` (a server behind NAT); by default the
   * helper uses this server's source address toward the bastion. */
  clusters: z.object({ publicAddress: z.union([z.ipv4(), z.ipv6()]) }).optional(),
})
const Registry = z.object({
  version: z.literal(1),
  organization,
  githubClientId: z.string().regex(/^[A-Za-z0-9]{20,}$/, 'GitHub OAuth client id'),
  deployments: z.array(Deployment).default([]),
  people: z.array(Person).default([]),
  onboarding: Onboarding.optional(),
}).superRefine((value, context) => {
  const all = [...value.deployments, ...value.people.flatMap(person => person.deployments)]
  for (const field of ['id', 'profile', 'url', 'stateDir'] as const) {
    const seen = new Set<string>()
    for (const deployment of all) {
      if (seen.has(deployment[field])) context.addIssue({ code: 'custom', path: ['deployments', field],
        message: `Duplicate deployment ${field}: ${deployment[field]}` })
      seen.add(deployment[field])
    }
  }
  const logins = new Set(value.people.map(person => person.login))
  if (logins.size !== value.people.length) {
    context.addIssue({ code: 'custom', path: ['people'], message: 'Duplicate person login' })
  }
})
type RegistryConfig = z.infer<typeof Registry>
type DeploymentConfig = z.infer<typeof Deployment>

const DeviceCode = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive().default(5),
})
// An OAuth app with expiring user tokens also returns a rotating refresh token and both lifetimes in seconds.
const DeviceTokenGrant = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
  refresh_token_expires_in: z.number().positive().optional(),
})
const DeviceToken = z.union([DeviceTokenGrant, z.object({ error: z.string() })])
const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/) })
const OnboardingDeployment = Deployment.extend({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase deployment id'),
  tokenDir: z.string().refine(isAbsolute, 'Absolute path'),
})
const RepositoryPermissions = z.object({ permissions: z.object({ push: z.boolean() }).optional() })
const RepositoryInvitations = z.array(z.object({ id: z.number().int(), repository: z.object({ full_name: z.string() }) }))
const AgentToken = z.string().regex(/^[A-Za-z0-9_-]{20,255}$/, 'GitHub token')
/** Refresh state of one person's agent account; `expiresAt` and `refreshExpiresAt` are epoch milliseconds. */
const AgentTokenEntry = z.object({
  login: z.string(),
  deploymentId: z.string(),
  agentLogin: z.string(),
  refreshToken: z.string().min(1),
  expiresAt: z.number(),
  refreshExpiresAt: z.number().optional(),
})
type AgentTokenEntry = z.infer<typeof AgentTokenEntry>
const OnboardingCredentials = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase deployment id'),
  cli: z.string().refine(isAbsolute, 'Absolute path'),
})
const ClusterName = z.string().regex(/^[a-z0-9-]{1,32}$/, 'cluster name')
/** One connected cluster as the helper's index records it: no token, key, or CA. */
const ClusterEntry = z.object({
  name: ClusterName,
  context: z.string(),
  namespace: z.string(),
  chips: z.array(z.string()),
  state: z.enum(['connected', 'tunnel-down', 'host-key-changed', 'auth-failed', 'minter-expired']),
  expiresAt: z.string().nullable(),
  /** The list's reading of the tunnel unit from systemd and its journal. */
  tunnel: z.object({ systemd: z.string(), restarts: z.number().int().nonnegative(), lastError: z.string().nullable() }).optional(),
  hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/).optional(),
})
/** The connect form. Only the helper validates it fully; the minter token goes on to the helper and nowhere else. */
const ClusterConnectRequest = z.object({
  name: ClusterName,
  namespace: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/).optional(),
  chips: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)).max(16).default([]),
  route: z.object({
    host: z.string().min(1).max(253),
    user: z.string().regex(/^[a-z_][a-z0-9-]*$/),
    apiHostPort: z.string().min(3).max(300),
  }).strict(),
  tlsServerName: z.string().max(253).optional(),
  caData: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).max(64 * 1024).optional(),
  minterToken: z.string().regex(/^[A-Za-z0-9._-]{20,8192}$/, 'minter token'),
  hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/).optional(),
}).strict()
const ClusterConnected = z.object({
  name: ClusterName,
  context: z.string(),
  state: z.enum(['host-key-pending', 'connected', 'tunnel-down', 'auth-failed', 'minter-expired']),
  authorizedKey: z.string(),
  hostKeyFingerprint: z.string().optional(),
  namespace: z.string().optional(),
  chips: z.array(z.string()).optional(),
  expiresAt: z.string().nullable().optional(),
})
const ClusterList = z.object({ clusters: z.array(ClusterEntry) })
const ClusterRenewed = z.object({ clusters: z.array(ClusterEntry), renewed: z.array(ClusterName) })
const ClusterRemoved = z.object({ name: ClusterName, removed: z.literal(true), authorizedKey: z.string().nullable() })
const SettingsSources = z.object({
  sources: z.array(z.object({
    id: z.string().min(1),
    revision: z.number().int().nonnegative(),
    value: z.object({
      enabled: z.boolean().default(true),
      config: z.record(z.string(), z.unknown()),
    }),
  })),
  blocks: z.object({ policy: z.object({
    revision: z.number().int().nonnegative(),
    value: z.object({ sources: z.record(z.string(), z.object({ allowed: z.array(z.unknown()) }).passthrough()).default({}) })
      .passthrough(),
  }) }).optional(),
})
const SettingsSave = z.object({
  saved: z.boolean(),
  revision: z.number().int().nonnegative(),
  restarting: z.boolean(),
})
const LifecycleAction = z.enum(['start', 'stop', 'restart'])
const LifecycleResult = z.object({
  id: z.string().min(1),
  action: LifecycleAction,
  state: z.string().min(1),
  output: z.string().default(''),
})
const DeploymentStatus = z.object({
  id: z.string().min(1),
  state: z.string().min(1),
})
const RemoveResult = z.object({
  id: z.string().min(1),
  removed: z.literal(true),
  archive: z.string().min(1),
})
const DeploymentLogs = z.object({
  id: z.string().min(1),
  state: z.string().min(1),
  tail: z.string(),
})
const ModelProxyProvider = z.object({
  id: z.enum(['claude', 'codex', 'one-nexus', 'openai']),
  label: z.string().min(1),
  state: z.enum(['connected', 'configured', 'sign-in-required', 'auth-expired', 'missing', 'error']),
  expiresAt: z.string().datetime().optional(),
  lastRefreshAt: z.string().datetime().optional(),
})
const ModelProxyStatus = z.object({
  status: z.string().min(1),
  baseURL: z.string().url(),
  providers: z.array(ModelProxyProvider).default([]),
  anthropicAccounts: z.array(SubscriptionAccount).default([]),
  openaiAccounts: z.array(SubscriptionAccount).default([]),
  deployments: z.array(z.object({
    id: z.string().min(1),
    keyConfigured: z.boolean(),
  })).default([]),
}).passthrough()
const LoginStart = z.object({
  url: z.string().url().refine(value => new URL(value).protocol === 'https:', 'HTTPS URL'),
  state: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/),
  expiresAt: z.string().datetime().optional(),
})
const LoginStatus = z.object({
  status: z.enum(['ok', 'wait', 'error']),
  error: z.string().optional(),
}).passthrough()
const ProxyKey = z.object({
  id: z.string().min(1),
  value: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/),
})
/** The key the root helper minted for one Ticket, and where the person's Ticket meter listens. */
const TicketKey = z.object({
  ticket: z.string().regex(/^[0-9a-f]{32}$/),
  value: z.string().regex(/^dsh-t-[0-9a-f]{32}-[A-Za-z0-9_-]{16,256}$/),
  ticketBaseURL: z.string().url(),
})
type LifecycleAction = z.infer<typeof LifecycleAction>

/** A client-facing refusal with the HTTP status the gateway should return. */
class GatewayError extends Error { constructor(readonly status: number, message: string) { super(message) } }

function json(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', ...headers })
  res.end(JSON.stringify(value))
}

async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > maxBytes) throw new GatewayError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}

async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  try { return JSON.parse((await readBody(req)).toString('utf8')) as Record<string, unknown> }
  catch (error) {
    if (error instanceof GatewayError) throw error
    throw new GatewayError(400, 'The request body is not JSON')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function loadRegistry(stateDir: string): RegistryConfig {
  const path = join(stateDir, 'gateway.json')
  if (!existsSync(path)) throw new GatewayError(503, 'The gateway is not configured')
  try { return Registry.parse(JSON.parse(readFileSync(path, 'utf8')) as unknown) }
  catch { throw new GatewayError(503, 'The gateway registry is invalid') }
}

function sessionSecret(stateDir: string): Buffer {
  const path = join(stateDir, 'gateway-session-secret')
  try { return Buffer.from(readFileSync(path, 'utf8').trim(), 'base64url') }
  catch {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const value = randomBytes(32)
    try {
      writeFileSync(path, `${value.toString('base64url')}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      return value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return Buffer.from(readFileSync(path, 'utf8').trim(), 'base64url')
    }
  }
}

function saveRegistry(stateDir: string, registry: RegistryConfig): void {
  const path = join(stateDir, 'gateway.json')
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(registry)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(temporary, path)
}

function loadAgentTokens(stateDir: string): AgentTokenEntry[] {
  const path = join(stateDir, 'agent-tokens.json')
  if (!existsSync(path)) return []
  try { return z.array(AgentTokenEntry).parse(JSON.parse(readFileSync(path, 'utf8')) as unknown) }
  catch { throw new GatewayError(503, 'The gateway agent token store is invalid') }
}

function saveAgentTokens(stateDir: string, entries: AgentTokenEntry[]): void {
  const path = join(stateDir, 'agent-tokens.json')
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(entries)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(temporary, path)
}

/**
 * Replace the refresh state of a person's agent account. A grant without a refresh token, such as a pasted PAT or a token of an
 * OAuth app that opted out of token expiration, only removes the old state.
 * @param stateDir Gateway state directory that holds `agent-tokens.json`.
 * @param login Person who owns the deployment.
 * @param deploymentId Deployment the grant was saved into.
 * @param agentLogin Agent account the grant signs in to.
 * @param grant Token response from GitHub, or `undefined` for a token without refresh state.
 * @param supersedes Refresh token the caller read before contacting GitHub. When given, the store changes only while the saved
 * entry still holds that refresh token, so a renewal that finishes after a reconnect leaves the reconnect's grant in place.
 * @returns `false` when `supersedes` no longer matches the saved entry and nothing was changed; otherwise `true`.
 */
function storeAgentToken(
  stateDir: string, login: string, deploymentId: string, agentLogin: string, grant: z.infer<typeof DeviceTokenGrant> | undefined,
  supersedes?: string,
): boolean {
  const entries = loadAgentTokens(stateDir)
  const owns = (entry: AgentTokenEntry): boolean =>
    entry.login === login && entry.agentLogin.toLowerCase() === agentLogin.toLowerCase()
  if (supersedes !== undefined && entries.find(owns)?.refreshToken !== supersedes) return false
  const kept = entries.filter(entry => !owns(entry))
  if (grant?.refresh_token === undefined || grant.expires_in === undefined) {
    if (kept.length !== entries.length) saveAgentTokens(stateDir, kept)
    return true
  }
  const now = Date.now()
  saveAgentTokens(stateDir, [...kept, {
    login, deploymentId, agentLogin, refreshToken: grant.refresh_token, expiresAt: now + grant.expires_in * 1000,
    ...grant.refresh_token_expires_in === undefined ? {} : { refreshExpiresAt: now + grant.refresh_token_expires_in * 1000 },
  }])
  return true
}

function personDeployments(registry: RegistryConfig, login: string): DeploymentConfig[] {
  const person = registry.people.find(item => item.login === login)
  const owned = registry.deployments.filter(deployment => deployment.ownerLogin === login)
  return person === undefined ? owned : [...person.deployments, ...owned]
}

function findDeployment(registry: RegistryConfig, login: string, id: string): DeploymentConfig | undefined {
  return personDeployments(registry, login).find(deployment => deployment.id === id)
}

function allDeployments(registry: RegistryConfig): DeploymentConfig[] {
  return [...registry.deployments, ...registry.people.flatMap(person => person.deployments)]
}

function generatedDeployment(registry: RegistryConfig, deployment: DeploymentConfig): boolean {
  return registry.onboarding !== undefined && deployment.tokenDir !== undefined
}

function deploymentCapabilities(registry: RegistryConfig, deployment: DeploymentConfig): ('lifecycle' | 'logs')[] {
  return generatedDeployment(registry, deployment) ? ['lifecycle', 'logs'] : []
}

function deploymentToken(deployment: DeploymentConfig): string | undefined {
  return nativeToken(deployment.tokenDir ?? deployment.stateDir, false)
}

function auditLifecycle(stateDir: string, record: Record<string, unknown>): void {
  const path = join(stateDir, 'audit.jsonl')
  try {
    appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, {
      encoding: 'utf8',
      flag: 'a',
      mode: 0o600,
    })
    chmodSync(path, 0o600)
  } catch {
    throw new GatewayError(503, 'The gateway lifecycle audit log is unavailable')
  }
}

function sessionValue(stateDir: string, login: string, expiresAt: number): string {
  const message = `${login}.${expiresAt}`
  return `${message}.${createHmac('sha256', sessionSecret(stateDir)).update(message).digest('base64url')}`
}

function sessionTokenLogin(stateDir: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const parts = value.split('.')
  if (parts.length !== 3) return undefined
  const [login, expires, signature] = parts as [string, string, string]
  if (!/^[A-Za-z0-9-]+$/.test(login) || !/^\d+$/.test(expires) || Number(expires) <= Date.now()) return undefined
  const expected = createHmac('sha256', sessionSecret(stateDir)).update(`${login}.${expires}`).digest()
  const actual = Buffer.from(signature, 'base64url')
  return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected) ? login : undefined
}

function nativeSessionLogin(stateDir: string, request: IncomingMessage): string | undefined {
  const header = request.headers[INTERNAL_HEADER]
  return sessionTokenLogin(stateDir, typeof header === 'string' ? header : undefined)
}

function sessionLogin(stateDir: string, request: IncomingMessage): string | undefined {
  const header = request.headers[INTERNAL_HEADER]
  const value = typeof header === 'string' ? header
    : new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(request.headers.cookie ?? '')?.[1]
  return sessionTokenLogin(stateDir, value)
}

function setSession(res: ServerResponse, stateDir: string, login: string, secure: boolean): { expiresAt: number; nativeToken: string } {
  const expiresAt = Date.now() + SESSION_TTL_MS
  const nativeToken = sessionValue(stateDir, login, expiresAt)
  res.setHeader('set-cookie', `${COOKIE}=${nativeToken}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`)
  return { expiresAt, nativeToken }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>
type GatewayRoute = {
  readonly kind: 'prefix'
  readonly path: string
  readonly auth: () => 'anonymous'
  readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}
const ONBOARDING_TIMEOUT_MS = 180_000

async function runOnboarding(
  config: RegistryConfig['onboarding'],
  request: unknown,
  timeoutMs = ONBOARDING_TIMEOUT_MS,
): Promise<unknown> {
  if (!config) throw new GatewayError(501, 'Self-service onboarding is not configured')
  const [command, ...args] = config.command
  return await new Promise((resolve, reject) => {
    const child = spawn(command!, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (error?: unknown, value?: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error !== undefined) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      finish(new GatewayError(504, 'Self-service onboarding timed out'))
    }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.once('error', error => finish(new GatewayError(502, `Self-service onboarding failed: ${error.message}`)))
    child.once('close', code => {
      if (code !== 0) {
        const output = [stdout, stderr].filter(Boolean).join('').trim()
        finish(new GatewayError(502, `Self-service onboarding failed: ${output || `exit ${code}`}`))
      }
      else {
        try { finish(undefined, JSON.parse(stdout)) }
        catch { finish(new GatewayError(502, 'Self-service onboarding returned invalid JSON')) }
      }
    })
    child.stdin.end(`${JSON.stringify(request)}\n`)
  })
}

async function githubJson<T extends z.ZodType>(fetcher: FetchLike, url: string, schema: T, init: RequestInit): Promise<z.infer<T>> {
  const response = await fetcher(url, init)
  const text = await response.text()
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new GatewayError(502, 'GitHub returned an invalid response') }
  if (!response.ok) throw new GatewayError(502, `GitHub request failed with ${response.status}`)
  try { return schema.parse(value) } catch { throw new GatewayError(502, 'GitHub returned an unexpected response') }
}

/**
 * Resolve the agent account a GitHub token signs in to and require that it can act for `deployment` on its own.
 * @param fetcher GitHub HTTP client.
 * @param registry Gateway registry that lists the other deployments on the repository.
 * @param login Person who owns `deployment`.
 * @param deployment Deployment that will use the token.
 * @param token Agent GitHub token; it is sent only to GitHub.
 * @param acceptInvitation Whether to accept the account's pending invitation to the repository before checking push access.
 * @returns The agent account login.
 * @throws GatewayError 400 when the token signs in to the owner on a repository that another deployment shares, to another
 *   deployment's agent on the same repository, or to an account without push access to the repository.
 */
async function verifyAgentAccount(
  fetcher: FetchLike, registry: RegistryConfig, login: string, deployment: DeploymentConfig, token: string,
  acceptInvitation: boolean,
): Promise<string> {
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` }
  const agent = (await githubJson(fetcher, GITHUB_USER_URL, GithubUser, { headers })).login
  const others = allDeployments(registry).filter(other => other.id !== deployment.id
    && other.repository.toLowerCase() === deployment.repository.toLowerCase())
  if (others.length > 0 && agent.toLowerCase() === login.toLowerCase()) {
    throw new GatewayError(400, `The token signs in to your own account ${agent}, and ${deployment.repository} is shared; use a separate agent GitHub account`)
  }
  const shared = others.find(other => other.agentLogin?.toLowerCase() === agent.toLowerCase())
  if (shared !== undefined) {
    throw new GatewayError(400, `${agent} is already the agent of deployment ${shared.id} on ${deployment.repository}; use a separate agent GitHub account`)
  }
  if (acceptInvitation) await acceptRepositoryInvitation(fetcher, deployment.repository, token)
  if (!await canPush(fetcher, deployment.repository, token)) {
    throw new GatewayError(400, `${agent} cannot push to ${deployment.repository}; invite ${agent} as a collaborator with write access and accept the invitation as ${agent}`)
  }
  return agent
}

/**
 * Report whether a GitHub token can push to a repository.
 * @param fetcher GitHub HTTP client.
 * @param repository `owner/name` of the repository.
 * @param token GitHub token; it is sent only to GitHub.
 * @returns Whether GitHub reports push permission for the token on `repository`.
 */
async function canPush(fetcher: FetchLike, repository: string, token: string): Promise<boolean> {
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` }
  const response = await fetcher(`https://api.github.com/repos/${repository}`, { headers })
  const access = response.ok ? RepositoryPermissions.safeParse(await response.json().catch(() => undefined)) : undefined
  if (!response.ok) await response.body?.cancel()
  return access?.success === true && access.data.permissions?.push === true
}

/**
 * Accept the agent account's pending collaborator invitation to `repository`, when it has one.
 * A failed acceptance leaves the push-access check to report the missing access.
 * @param fetcher GitHub HTTP client.
 * @param repository `owner/name` of the deployment's repository.
 * @param token Agent GitHub token with the `repo` scope; it is sent only to GitHub.
 */
async function acceptRepositoryInvitation(fetcher: FetchLike, repository: string, token: string): Promise<void> {
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` }
  const invitations = await githubJson(fetcher, 'https://api.github.com/user/repository_invitations', RepositoryInvitations, { headers })
  const invitation = invitations.find(item => item.repository.full_name.toLowerCase() === repository.toLowerCase())
  if (invitation === undefined) return
  const accepted = await fetcher(`https://api.github.com/user/repository_invitations/${invitation.id}`, { method: 'PATCH', headers })
  await accepted.body?.cancel()
}

/**
 * Verify an agent GitHub token, write it into the deployment's gh wrapper, and point the deployment's GitHub Source at it.
 * The token also replaces the wrapper token of the person's other deployments of the same agent account whose repository it
 * can push to, so each agent account keeps one token.
 * @param fetcher GitHub HTTP client.
 * @param registry Gateway registry; `deployment.agentLogin` is saved into it.
 * @param stateDir Gateway state directory that holds the registry.
 * @param login Person who owns `deployment`.
 * @param deployment Deployment that will use the token.
 * @param token Agent GitHub token; it is sent only to GitHub and the onboarding helper.
 * @param acceptInvitation Whether the token may accept the account's pending invitation to the repository.
 * @returns The GitHub Source save result and the connected agent account login.
 * @throws GatewayError when {@link verifyAgentAccount} refuses the account, or the helper or deployment fails.
 */
async function saveAgentCredentials(
  fetcher: FetchLike, registry: RegistryConfig, stateDir: string, login: string, deployment: DeploymentConfig, token: string,
  acceptInvitation: boolean,
): Promise<{ saved: boolean; revision: number; restarting: boolean; agentLogin: string }> {
  const agentLogin = await verifyAgentAccount(fetcher, registry, login, deployment, token, acceptInvitation)
  const created = OnboardingCredentials.parse(await runOnboarding(registry.onboarding, {
    operation: 'credentials', login, id: deployment.id, githubToken: token,
    ...registry.onboarding,
  }))
  if (created.id !== deployment.id) {
    throw new GatewayError(502, 'Self-service onboarding returned a different deployment')
  }
  // GitHub revokes the oldest OAuth tokens of an account past its per-app limit, so each agent account keeps one token.
  // The person's other deployments of this agent read the rewritten wrapper on their next gh call, and one waiting for setup
  // restarts through its setup check; a deployment whose repository the token cannot push to, such as one outside a
  // fine-grained PAT's repositories, keeps its own token.
  for (const sibling of personDeployments(registry, login)) {
    if (sibling.id === deployment.id || sibling.agentLogin?.toLowerCase() !== agentLogin.toLowerCase()) continue
    if (!await canPush(fetcher, sibling.repository, token)) continue
    const shared = OnboardingCredentials.parse(await runOnboarding(registry.onboarding, {
      operation: 'credentials', login, id: sibling.id, githubToken: token,
      ...registry.onboarding,
    }))
    if (shared.id !== sibling.id) throw new GatewayError(502, 'Self-service onboarding returned a different deployment')
    await checkSetup(sibling)
  }
  deployment.agentLogin = agentLogin
  saveRegistry(stateDir, registry)
  const settings = SettingsSources.parse(await deploymentJson(deployment, 'settings'))
  const github = settings.sources.find(source => source.id === 'github')
  if (github === undefined) throw new GatewayError(502, 'Deployment has no GitHub Source')
  // A deployment without allowed senders can never turn a request into a Ticket, so its owner may originate work first.
  const policy = settings.blocks?.policy
  if (policy !== undefined && !Object.values(policy.value.sources).some(part => part.allowed.length > 0)) {
    await deploymentJson(deployment, 'settings/policy', { method: 'PUT', body: JSON.stringify({
      revision: policy.revision,
      value: { ...policy.value, sources: { ...policy.value.sources,
        github: { ...policy.value.sources.github, allowed: [{ id: login }] } } },
    }) })
  }
  const saved = SettingsSave.parse(await deploymentJson(deployment, 'settings/source:github', {
    method: 'PUT',
    body: JSON.stringify({
      revision: github.revision,
      value: {
        ...github.value,
        enabled: true,
        config: {
          ...github.value.config,
          repository: deployment.repository,
          cli: created.cli,
        },
      },
    }),
  }))
  return { saved: saved.saved, revision: saved.revision, restarting: saved.restarting || await checkSetup(deployment), agentLogin }
}

/**
 * Exchange an agent account's refresh token for a new token and write it into every deployment of that account, as a reconnect
 * does. GitHub rotates the refresh token on each exchange, so the new refresh state is saved before the token is used.
 * @param fetcher GitHub HTTP client.
 * @param stateDir Gateway state directory that holds the registry and `agent-tokens.json`.
 * @param entry Refresh state to renew.
 * @throws GatewayError when GitHub refuses the refresh token, the deployment is gone, or saving the credentials fails. A refused
 * refresh token or a missing deployment also removes the refresh state, since only a reconnect can replace it. When a reconnect
 * replaced `entry` while GitHub was answering, the reconnect's refresh state and token stay and the renewal changes nothing.
 */
async function renewAgentToken(fetcher: FetchLike, stateDir: string, entry: AgentTokenEntry): Promise<void> {
  const registry = loadRegistry(stateDir)
  const token = await githubJson(fetcher, GITHUB_TOKEN_URL, DeviceToken, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: registry.githubClientId, grant_type: 'refresh_token', refresh_token: entry.refreshToken }),
  })
  if ('error' in token) {
    if (token.error === 'bad_refresh_token') {
      storeAgentToken(stateDir, entry.login, entry.deploymentId, entry.agentLogin, undefined, entry.refreshToken)
    }
    throw new GatewayError(502, `GitHub refused the refresh token of ${entry.agentLogin}: ${token.error}`)
  }
  const githubToken = AgentToken.parse(token.access_token)
  if (!storeAgentToken(stateDir, entry.login, entry.deploymentId, entry.agentLogin, token, entry.refreshToken)) return
  const deployment = findDeployment(registry, entry.login, entry.deploymentId)
  if (deployment === undefined) {
    storeAgentToken(stateDir, entry.login, entry.deploymentId, entry.agentLogin, undefined, token.refresh_token)
    throw new GatewayError(404, `Deployment not found: ${entry.deploymentId}`)
  }
  await saveAgentCredentials(fetcher, registry, stateDir, entry.login, deployment, githubToken, false)
}

/**
 * Ask a deployment to check its setup again; the deployment defers a restart unless its setup is complete. A reconnected token
 * changes only the wrapper file behind an unchanged `cli` path, so the Source save alone does not restart a deployment waiting
 * for setup. The credentials are already saved when this runs, so a failed check does not fail the save.
 * @param deployment Deployment to check.
 * @returns `false` when the deployment refuses because its setup is complete; otherwise `true`, including when the check
 * fails and the restart is requested but unconfirmed.
 */
async function checkSetup(deployment: DeploymentConfig): Promise<boolean> {
  try {
    await deploymentJson(deployment, 'setup/check', { method: 'POST' })
    return true
  } catch (error) {
    // `POST setup/check` refuses with 400 only when setup is complete; any other failure leaves the restart unconfirmed.
    return !(error instanceof GatewayError && error.status === 400)
  }
}

async function deploymentJson(
  deployment: DeploymentConfig,
  suffix: string,
  init: RequestInit = {},
): Promise<unknown> {
  const token = deploymentToken(deployment)
  if (token === undefined) throw new GatewayError(503, `Deployment native capability is missing for ${deployment.id}`)
  const response = await fetch(new URL(`/orchestrator/api/${suffix}`, deployment.url), {
    ...init,
    headers: {
      accept: 'application/json',
      'x-orchestrator-request': '1',
      [INTERNAL_HEADER]: token,
      ...typeof init.body === 'string' ? { 'content-type': 'application/json' } : {},
      ...init.headers,
    },
  })
  const value: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    const error = value as { error?: unknown } | undefined
    throw new GatewayError(response.status, typeof error?.error === 'string' ? error.error : `Deployment returned ${response.status}`)
  }
  return value
}

/**
 * Report whether the signed-in user can push to a repository that already has a deployment.
 * The sign-in token carries only `read:org`, so private repositories always report no access.
 * @param fetcher GitHub HTTP client.
 * @param registry Gateway registry that lists the deployed repositories.
 * @param authorization `Bearer` header for the signed-in user's token.
 * @returns Whether any deployed repository grants the user push access.
 */
async function canPushDeployedRepository(fetcher: FetchLike, registry: RegistryConfig, authorization: string): Promise<boolean> {
  const repositories = new Set(allDeployments(registry).map(deployment => deployment.repository.toLowerCase()))
  for (const repository of repositories) {
    const response = await fetcher(`https://api.github.com/repos/${repository}`,
      { headers: { accept: 'application/vnd.github+json', authorization } })
    const access = response.ok ? RepositoryPermissions.safeParse(await response.json().catch(() => undefined)) : undefined
    if (!response.ok) await response.body?.cancel()
    if (access?.success === true && access.data.permissions?.push === true) return true
  }
  return false
}

async function issueSession(
  fetcher: FetchLike,
  req: IncomingMessage,
  res: ServerResponse,
  registry: RegistryConfig,
  stateDir: string,
  secure: boolean,
): Promise<void> {
  const deviceCode = z.string().min(1).parse((await jsonBody(req)).device_code)
  const token = DeviceToken.parse(await githubJson(fetcher, GITHUB_TOKEN_URL, DeviceToken, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: registry.githubClientId, device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
  }))
  if ('error' in token) {
    json(res, token.error === 'slow_down' ? 429 : 202, { status: token.error })
    return
  }
  const authorization = `Bearer ${token.access_token}`
  const user = await githubJson(fetcher, GITHUB_USER_URL, GithubUser, { headers: { accept: 'application/vnd.github+json', authorization } })
  const member = await fetcher(`https://api.github.com/orgs/${encodeURIComponent(registry.organization)}/members/${encodeURIComponent(user.login)}`,
    { headers: { accept: 'application/vnd.github+json', authorization } })
  await member.body?.cancel()
  if (member.status !== 204 && !await canPushDeployedRepository(fetcher, registry, authorization)) {
    json(res, 403, { error: `GitHub account is not a member of ${registry.organization} or a collaborator with write access on a deployed repository` })
    return
  }
  const session = setSession(res, stateDir, user.login, secure)
  json(res, 200, { login: user.login, organization: registry.organization,
    expiresAt: String(session.expiresAt), nativeToken: session.nativeToken })
}

async function modelProxyOperation(
  registry: RegistryConfig,
  login: string,
  action: string,
  extra: Record<string, unknown> = {},
): Promise<unknown> {
  if (registry.onboarding?.modelProxy === undefined) {
    throw new GatewayError(501, 'The protected model proxy is not configured')
  }
  return runOnboarding(registry.onboarding, {
    operation: 'model-proxy',
    action,
    login,
    ...registry.onboarding,
    ...extra,
  })
}

/**
 * Proxy-provider sync operations for one person's deployments, run by the gateway itself so new proxy upstreams and
 * subscription accounts reach deployments without a signed-in Desktop client.
 */
function gatewayProxyFleet(registry: RegistryConfig, login: string): ProxyFleet {
  const deployment = (id: string): DeploymentConfig => {
    const found = findDeployment(registry, login, id)
    if (found === undefined) throw new GatewayError(404, `Deployment not found: ${id}`)
    return found
  }
  return {
    view: async () => ({ deployments: personDeployments(registry, login) }),
    managementTarget: async (id): Promise<FleetNativeTarget> => {
      const found = deployment(id)
      const token = deploymentToken(found)
      if (token === undefined) throw new GatewayError(503, `Deployment native capability is missing for ${id}`)
      return { id, remote: false, url: found.url, nativeUrl: found.url, repository: found.repository,
        profile: found.profile, stateDir: found.stateDir, workspace: found.workspace, token }
    },
    modelProxyStatus: async () => ModelProxyStatus.parse(await modelProxyOperation(registry, login, 'status', {
      deploymentIds: personDeployments(registry, login).map(item => item.id),
    })),
    createModelProxyKey: async id => {
      await modelProxyOperation(registry, login, 'ensure')
      const created = ProxyKey.parse(await modelProxyOperation(registry, login, 'deployment-key-create', { id: deployment(id).id }))
      if (created.id !== id) throw new GatewayError(502, 'Model proxy returned a different deployment key')
      return created
    },
    revokeModelProxyKey: async (id, value) => {
      await modelProxyOperation(registry, login, 'deployment-key-revoke', { id: deployment(id).id, value })
    },
    finalizeModelProxyKey: async (id, keep) => {
      await modelProxyOperation(registry, login, 'deployment-key-prune', { id: deployment(id).id, keep })
    },
  }
}

/**
 * Give one Ticket a meter key with its budget as limits, then route the Ticket's worker through the meter with it: a copy of
 * the Executor's provider profile that calls the meter. The person's meter is set up on first use, and a key left from an
 * earlier try is revoked first; a key no profile could use is revoked again.
 * @returns The Ticket's provider id.
 */
async function keyTicket(registry: RegistryConfig, login: string, deployment: string,
  want: Extract<MeterWant, { want: 'key' }>): Promise<string> {
  const fleet = gatewayProxyFleet(registry, login)
  const proxy = await fleet.modelProxyStatus()
  if (proxy.status !== 'ready') throw new GatewayError(409, `The protected model proxy is ${proxy.status}`)
  const create = () => modelProxyOperation(registry, login, 'ticket-key-create', { ticket: want.ticket, limit: want.limit })
  const created = await create().catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('run meter-ensure first')) await modelProxyOperation(registry, login, 'meter-ensure')
    else if (message.includes('Ticket already has a key')) {
      await modelProxyOperation(registry, login, 'ticket-key-revoke', { ticket: want.ticket })
    } else throw error
    return create()
  })
  const key = TicketKey.parse(created)
  if (key.ticket !== want.ticket) throw new GatewayError(502, 'The model proxy returned the key of another Ticket')
  return setTicketProvider(await fleet.managementTarget(deployment), proxy.baseURL, want.ticket, want.provider,
    { baseURL: key.ticketBaseURL, key: key.value }).catch(async (error: unknown) => {
    await modelProxyOperation(registry, login, 'ticket-key-revoke', { ticket: want.ticket }).catch(() => undefined)
    throw error
  })
}

/**
 * Revoke an ended Ticket's key, then read its spend, so the spend cannot grow after it is read; then remove the Ticket's
 * profile and key from the deployment. A person whose meter was never set up has no key to revoke.
 */
async function endTicket(registry: RegistryConfig, login: string, deployment: string, ticket: string): Promise<TicketUsage> {
  await modelProxyOperation(registry, login, 'ticket-key-revoke', { ticket }).catch((error: unknown) => {
    if (!(error instanceof Error && error.message.includes('run meter-ensure first'))) throw error
  })
  const usage = TicketUsage.parse(await modelProxyOperation(registry, login, 'ticket-usage', { ticket }))
  await unsetTicketProvider(await gatewayProxyFleet(registry, login).managementTarget(deployment), ticket)
  return usage
}

/**
 * Answer what one deployment's metered Tickets need (`TicketMeters`): a key, its spend so far, read while the key stays, or
 * the end of the key with its spend. Each Ticket gets its own answer, a failure's reason included, so the deployment's wait
 * for it ends either way.
 */
async function syncTicketMeters(registry: RegistryConfig, login: string, deployment: DeploymentConfig): Promise<void> {
  const signal = () => AbortSignal.timeout(15_000)
  const { tickets } = z.object({ tickets: z.array(MeterWant) }).parse(await deploymentJson(deployment, 'meter', { signal: signal() }))
  for (const want of tickets) {
    let answer: MeterAnswer
    try {
      answer = want.want === 'key' ? { provider: await keyTicket(registry, login, deployment.id, want) }
        : want.want === 'usage' ? { usage: TicketUsage.parse(await modelProxyOperation(registry, login, 'ticket-usage', { ticket: want.ticket })) }
        : { usage: await endTicket(registry, login, deployment.id, want.ticket) }
    } catch (error) {
      answer = { error: redactSensitive(error instanceof Error ? error.message : String(error)).slice(0, 2000) || 'failed' }
    }
    await deploymentJson(deployment, `meter/${want.ticket}`, { method: 'PUT', body: JSON.stringify(answer), signal: signal() })
  }
}

/** Only the management gateway can read an owner's key, provisioned separately for this deployment. */
function cadenceKey(stateDir: string, actor: string, deployment: DeploymentConfig): KeyObject | undefined {
  if (deployment.ownerLogin !== undefined && deployment.ownerLogin !== actor) return undefined
  const path = join(stateDir, 'null-cadence', actor, `${deployment.id}.pem`)
  try {
    const file = lstatSync(path)
    if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077)) return undefined
    const key = createPrivateKey(readFileSync(path))
    return key.asymmetricKeyType === 'ed25519' ? key : undefined
  } catch { return undefined }
}

async function saveCadence(req: IncomingMessage, deployment: DeploymentConfig, ticket: string, actor: string, key: KeyObject) {
  if (!/^[a-f0-9]{32}$/.test(ticket)) throw new GatewayError(400, 'Invalid Ticket')
  const { confirm, ...edit } = ConfirmedCadence.parse(await jsonBody(req))
  const init = { redirect: 'error', signal: AbortSignal.timeout(12_000) } as const
  try {
    const page = await deploymentJson(deployment, `tickets/${ticket}/live-page`, init)
    if (confirm.ticket !== ticket || !currentCadence(page, edit, confirm)) throw new GatewayError(409, 'Refresh the live page before saving')
    const { cluster, session, revision, fast, slow } = edit
    const raw = Buffer.from(JSON.stringify({ purpose: 'null-check-cadence/v1', actor, cluster, session, ticket,
      revision, fast, slow, issued: Math.floor(Date.now() / 1000) }))
    const envelope = { payload: raw.toString('base64'), signature: sign(null, raw, key).toString('hex') }
    const result = CadenceEdit.safeParse(await deploymentJson(deployment, `tickets/${ticket}/null-check-cadence`, {
      ...init, method: 'PUT', body: JSON.stringify(envelope),
    }))
    if (result.success && result.data.cluster === edit.cluster && result.data.session === edit.session
        && result.data.revision === edit.revision + 1 && result.data.fast === edit.fast && result.data.slow === edit.slow) return result.data
  } catch (error) {
    if (error instanceof GatewayError && error.status === 409) throw new GatewayError(409, 'Refresh the live page before saving')
  }
  throw new GatewayError(502, 'Change not confirmed. Refresh the live page to check the current settings.')
}

async function forward(
  req: IncomingMessage,
  res: ServerResponse,
  deployment: RegistryConfig['deployments'][number],
  suffix: string,
  stateDir: string,
  nativeLogin?: string,
): Promise<void> {
  const method = req.method ?? 'GET'
  if (!matchesRoute(DEPLOYMENT_ROUTES, method, suffix.split('/'))) {
    json(res, 404, { error: 'Unknown operation' })
    return
  }
  const [resource, ticket, operation] = suffix.split('/')
  if (method === 'PUT' && resource === 'tickets' && operation === 'null-check-cadence') {
    const key = nativeLogin && cadenceKey(stateDir, nativeLogin, deployment)
    if (!nativeLogin || !key) throw new GatewayError(403, 'Null check cadence requires a configured owner controller')
    json(res, 200, await saveCadence(req, deployment, ticket!, nativeLogin, key))
    return
  }
  const token = deploymentToken(deployment)
  if (token === undefined) {
    json(res, 503, { error: `Deployment native capability is missing for ${deployment.id}` })
    return
  }
  const source = new URL(req.url ?? '/', 'http://dsh.internal')
  const target = new URL(`/orchestrator/api/${suffix}`, deployment.url)
  target.search = source.search
  const bodyless = method === 'GET' || method === 'HEAD'
  const payload = bodyless ? undefined : await readBody(req, 4 * LIMITS.promptMaxChars.max + 4096)
  try {
    const response = await fetch(target, {
      method,
      headers: { accept: 'application/json', 'x-orchestrator-request': '1', [INTERNAL_HEADER]: token,
        ...payload?.length ? { 'content-type': req.headers['content-type'] ?? 'application/json' } : {} },
      ...payload ? { body: new Uint8Array(payload) } : {},
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (response.ok && method === 'GET' && resource === 'tickets' && operation === 'live-page') {
      const view: unknown = await response.json()
      if (!isRecord(view)) throw new Error('Malformed live page')
      if (nativeLogin && /^[a-f0-9]{32}$/.test(ticket!) && freshPage(view) && cadenceKey(stateDir, nativeLogin, deployment)) {
        view.canEditCadence = true
      } else delete view.canEditCadence
      json(res, response.status, view)
      return
    }
    res.writeHead(response.status, {
      'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(await response.text())
  } catch (error) {
    if (res.headersSent) {
      res.end()
      return
    }
    json(res, 502, { error: `Deployment unavailable: ${error instanceof Error ? error.message : String(error)}` })
  }
}

function nativeHeaders(deployment: RegistryConfig['deployments'][number]): Record<string, string> {
  const token = deploymentToken(deployment)
  if (token === undefined) throw new GatewayError(503, `Deployment native capability is missing for ${deployment.id}`)
  return {
    host: new URL(deployment.url).host,
    origin: deployment.url,
    [INTERNAL_REQUEST_HEADER]: '1',
    [INTERNAL_HEADER]: token,
  }
}

async function forwardNativeHttp(
  req: IncomingMessage,
  res: ServerResponse,
  deployment: RegistryConfig['deployments'][number],
): Promise<void> {
  const source = new URL(req.url ?? '/', 'http://dsh.internal')
  const suffix = /^\/gateway\/native\/[a-z0-9][a-z0-9-]*\/api(\/.*)?$/.exec(source.pathname)?.[1] ?? ''
  const target = new URL(`/orchestrator/native/api${suffix}`, deployment.url)
  target.search = source.search
  try {
    const body = req.method === undefined || req.method === 'GET' || req.method === 'HEAD' ? undefined
      : Readable.toWeb(req) as ReadableStream<Uint8Array>
    const response = await fetch(target, {
      method: req.method ?? 'GET',
      headers: { ...nativeHeaders(deployment), ...req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {} },
      ...body ? { body, duplex: 'half' } : {},
      redirect: 'error',
      signal: abortOnDisconnect(res).signal,
    } as RequestInit & { duplex: 'half' })
    res.writeHead(response.status, {
      'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(await response.text())
  } catch (error) {
    if (res.headersSent) {
      res.end()
      return
    }
    json(res, 502, { error: `Deployment native transport unavailable: ${error instanceof Error ? error.message : String(error)}` })
  }
}

function abortOnDisconnect(res: ServerResponse): AbortController {
  const abort = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) abort.abort()
  })
  return abort
}

function proxyNativeMux(
  ctx: Context,
  stateDir: string,
  deployment: DeploymentConfig,
): { handler: (request: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>; close: () => void } {
  const server = new WebSocketServer({ noServer: true, perMessageDeflate: false })
  const handler = async (request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const login = sessionLogin(stateDir, request)
    if (login === undefined) {
      socket.destroy()
      return
    }
    let registry: RegistryConfig
    try { registry = loadRegistry(stateDir) }
    catch {
      socket.destroy()
      return
    }
    const current = findDeployment(registry, login, deployment.id)
    if (current === undefined) {
      socket.destroy()
      return
    }
    const target = new URL('/orchestrator/native/remote.mux', current.url)
    server.handleUpgrade(request, socket, head, client => {
      let opened = false
      const early: { data: RawData; binary: boolean }[] = []
      const hold = (data: RawData, binary: boolean): void => { early.push({ data, binary }) }
      client.on('message', hold)
      let upstream: WebSocket
      try {
        upstream = new WebSocket(target.toString().replace(/^http:/, 'ws:'), { headers: nativeHeaders(current) })
      } catch (error) {
        client.close(1011, 'Deployment native transport unavailable')
        ctx.logger.warn('Gateway native websocket failed for %s: %s', current.id,
          error instanceof Error ? error.message : String(error))
        return
      }
      const closeBoth = (): void => {
        client.terminate()
        upstream.terminate()
      }
      upstream.on('open', () => {
        opened = true
        client.off('message', hold)
        client.on('message', (data, binary) => {
          if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary })
        })
        for (const item of early.splice(0)) upstream.send(item.data, { binary: item.binary })
      })
      upstream.on('message', (data, binary) => {
        if (client.readyState === WebSocket.OPEN) client.send(data, { binary })
      })
      upstream.on('close', () => client.close())
      upstream.on('error', () => {
        if (!opened) client.close(1011, 'Deployment native transport unavailable')
        else closeBoth()
      })
      client.on('close', () => upstream.close())
      client.on('error', closeBoth)
    })
  }
  return { handler, close: () => server.close() }
}

/**
 * Mount the gateway routes.
 *
 * @param ctx - Plugin context providing the web server and logger.
 * @param stateDir - Gateway state directory holding `gateway.json` and session secrets.
 * @param fetcher - GitHub HTTP client.
 * @param proxySyncMs - Interval of the gateway-side proxy-provider sync; 0 disables it.
 * @param tokenRefreshMs - Interval of the agent-token renewal check; a token is renewed once it expires within three intervals.
 * 0 disables renewal.
 * @param meterSyncMs - Interval at which the gateway answers what each deployment's metered Tickets need; 0 disables it.
 * @returns The disposer of every route and timer.
 */
export function registerGateway(
  ctx: Context, stateDir: string, fetcher: FetchLike = fetch, proxySyncMs = 0, tokenRefreshMs = 0, meterSyncMs = 0,
): () => void {
  const deploymentPath = /^\/gateway\/api\/deployment\/([a-z0-9][a-z0-9-]*)\/(.+)$/
  const proxyDeploymentPath = /^\/gateway\/api\/model-proxy\/deployment\/([a-z0-9][a-z0-9-]*)\/key$/
  const proxyDeploymentFinalizePath = /^\/gateway\/api\/model-proxy\/deployment\/([a-z0-9][a-z0-9-]*)\/key\/finalize$/
  const proxyProviderPath = /^\/gateway\/api\/model-proxy\/provider\/([a-z0-9-]+)$/
  const proxyAccountPath = /^\/gateway\/api\/model-proxy\/([a-z]+)\/accounts\/([^/]+)$/
  const subscriptionPath = /^\/gateway\/api\/model-proxy\/([a-z]+)\/(connect|callback|status|session)$/
  const lifecyclePath = /^\/gateway\/api\/deployment\/([a-z0-9][a-z0-9-]*)\/lifecycle$/
  const logsPath = /^\/gateway\/api\/deployment\/([a-z0-9][a-z0-9-]*)\/logs$/
  const statusPath = /^\/gateway\/api\/deployment\/([a-z0-9][a-z0-9-]*)\/status$/
  const credentialPath = /^\/gateway\/api\/deployment\/([a-z0-9][a-z0-9-]*)\/credentials$/
  const agentDevicePath = /^\/gateway\/api\/deployment\/([a-z0-9][a-z0-9-]*)\/agent-device$/
  const agentSessionPath = /^\/gateway\/api\/deployment\/([a-z0-9][a-z0-9-]*)\/agent-session$/
  const clustersPath = /^\/gateway\/api\/deployment\/([a-z0-9][a-z0-9-]*)\/clusters$/
  const clusterPath = /^\/gateway\/api\/deployment\/([a-z0-9][a-z0-9-]*)\/clusters\/([a-z0-9-]{1,32})(?:\/(status|renew))?$/
  const nativePath = /^\/gateway\/native\/([a-z0-9][a-z0-9-]*)\/api(?:\/.*)?$/
  const removePath = /^\/gateway\/api\/deployment\/([a-z0-9][a-z0-9-]*)$/
  type NativeRoute = { dispose: () => void; close: () => void }
  const nativeRoutes = new Map<string, NativeRoute>()
  const registerNativeRoute = (deployment: DeploymentConfig): void => {
    const route = proxyNativeMux(ctx, stateDir, deployment)
    // DSH upgrade routes require DSH authentication by default; the handler authenticates the gateway session itself.
    const upgrade: Omit<GatewayRoute, 'kind' | 'handler'> & { readonly handler: typeof route.handler } = {
      path: `/gateway/native/${deployment.id}/remote.mux`,
      auth: () => 'anonymous',
      handler: route.handler,
    }
    nativeRoutes.set(deployment.id, { dispose: ctx.webServer.registerUpgrade(upgrade), close: route.close })
  }
  const disposeNativeRoute = (id: string): void => {
    const route = nativeRoutes.get(id)
    nativeRoutes.delete(id)
    route?.dispose()
    route?.close()
  }
  let onboardingBusy = false
  const lifecycleBusy = new Set<string>()
  /** Each person's pending subscription sign-in per provider, keyed by `pendingKey`. */
  const pendingLogins = new Map<string, { state: string; url: string; expiresAt: number }>()
  const pendingKey = (provider: SubscriptionProvider, login: string) => `${provider}:${login}`
  // Sign-in and Fleet requests reach the gateway without a DSH session; the handler checks the origin and the registry itself.
  // DSH hosts that predate route `auth` ignore the field, so the route is typed here.
  const gatewayRoute: GatewayRoute = { kind: 'prefix', path: '/gateway', auth: () => 'anonymous', handler: async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    try {
      const registry = loadRegistry(stateDir)
      const origin = req.headers.origin
      if (origin !== undefined && origin !== `${ctx.webServer.protocol}//${req.headers.host}`) {
        throw new GatewayError(403, 'Same-origin gateway request required')
      }
      // Lets a Fleet controller confirm an entered address is a gateway before it starts sign-in there.
      if (url.pathname === `${PREFIX}/health` && req.method === 'GET') {
        json(res, 200, { gateway: true })
        return
      }
      if (url.pathname === `${PREFIX}/device` && req.method === 'POST') {
        const value = DeviceCode.parse(await githubJson(fetcher, GITHUB_DEVICE_URL, DeviceCode, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: registry.githubClientId, scope: 'read:org' }),
        }))
        json(res, 200, value)
        return
      }
      if (url.pathname === `${PREFIX}/session` && req.method === 'POST') {
        await issueSession(fetcher, req, res, registry, stateDir, ctx.webServer.protocol === 'https:')
        return
      }
      const login = sessionLogin(stateDir, req)
      if (login === undefined) throw new GatewayError(401, 'Gateway sign-in required')
      const nativeLogin = nativeSessionLogin(stateDir, req)
      const requireNativeLogin = (): string => {
        if (nativeLogin === undefined) throw new GatewayError(403, 'Trusted controller request required')
        return nativeLogin
      }
      if (url.pathname === `${PREFIX}/model-proxy` && req.method === 'GET') {
        const controllerLogin = requireNativeLogin()
        const status = ModelProxyStatus.parse(await modelProxyOperation(registry, controllerLogin, 'status', {
          deploymentIds: personDeployments(registry, controllerLogin).map(deployment => deployment.id),
        }))
        json(res, 200, {
          status: status.status,
          baseURL: status.baseURL,
          providers: status.providers,
          deployments: status.deployments,
          anthropicAccounts: status.anthropicAccounts,
          openaiAccounts: status.openaiAccounts,
        })
        return
      }
      const subscription = subscriptionPath.exec(url.pathname)
      const subscriptionProvider = SUBSCRIPTION_PROVIDERS.find(provider => provider === subscription?.[1])
      const subscriptionStep = subscriptionProvider === undefined ? undefined : `${subscription![2]} ${req.method ?? 'GET'}`
      if (subscriptionProvider !== undefined && subscriptionStep === 'connect POST') {
        const controllerLogin = requireNativeLogin()
        const key = pendingKey(subscriptionProvider, controllerLogin)
        const current = pendingLogins.get(key)
        if (current !== undefined && current.expiresAt > Date.now()) {
          json(res, 200, { url: current.url, expiresAt: new Date(current.expiresAt).toISOString() })
          return
        }
        await modelProxyOperation(registry, controllerLogin, 'ensure')
        const started = LoginStart.parse(await modelProxyOperation(registry, controllerLogin, `${subscriptionProvider}-start`))
        const expiresAt = started.expiresAt === undefined ? Date.now() + 5 * 60_000 : Date.parse(started.expiresAt)
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
          throw new GatewayError(502, `The model proxy returned an expired ${SUBSCRIPTION_LOGINS[subscriptionProvider].login} login`)
        }
        pendingLogins.set(key, { state: started.state, url: started.url, expiresAt })
        json(res, 200, { url: started.url, expiresAt: new Date(expiresAt).toISOString() })
        return
      }
      if (subscriptionProvider !== undefined && subscriptionStep === 'callback POST') {
        const controllerLogin = requireNativeLogin()
        const name = SUBSCRIPTION_LOGINS[subscriptionProvider].login
        const input = z.object({
          state: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/),
          code: z.string().min(1).max(16_384).optional(),
          error: z.string().min(1).max(1024).optional(),
        }).refine(value => value.code !== undefined || value.error !== undefined, 'OAuth code or error is required')
          .parse(await jsonBody(req))
        const key = pendingKey(subscriptionProvider, controllerLogin)
        const pending = pendingLogins.get(key)
        if (pending === undefined || pending.state !== input.state) {
          throw new GatewayError(409, `${name} login state is not pending for this person`)
        }
        if (pending.expiresAt <= Date.now()) {
          pendingLogins.delete(key)
          throw new GatewayError(410, `${name} login expired`)
        }
        await modelProxyOperation(registry, controllerLogin, `${subscriptionProvider}-callback`, {
          state: input.state,
          ...input.code === undefined ? {} : { code: input.code },
          ...input.error === undefined ? {} : { error: input.error },
        })
        json(res, 202, { accepted: true })
        return
      }
      if (subscriptionProvider !== undefined && subscriptionStep === 'status GET') {
        const controllerLogin = requireNativeLogin()
        const key = pendingKey(subscriptionProvider, controllerLogin)
        const pending = pendingLogins.get(key)
        if (pending === undefined) {
          json(res, 200, { state: 'idle' })
          return
        }
        if (pending.expiresAt <= Date.now()) {
          pendingLogins.delete(key)
          json(res, 200, { state: 'error', error: `${SUBSCRIPTION_LOGINS[subscriptionProvider].login} login expired` })
          return
        }
        const status = LoginStatus.parse(await modelProxyOperation(registry, controllerLogin, `${subscriptionProvider}-status`, {
          state: pending.state,
        }))
        if (status.status !== 'wait') pendingLogins.delete(key)
        json(res, 200, { state: status.status === 'ok' ? 'connected' : status.status === 'error' ? 'error' : 'waiting',
          ...status.error === undefined ? {} : { error: redactSensitive(status.error) } })
        return
      }
      if (subscriptionProvider !== undefined && subscriptionStep === 'session DELETE') {
        const controllerLogin = requireNativeLogin()
        const key = pendingKey(subscriptionProvider, controllerLogin)
        const pending = pendingLogins.get(key)
        if (pending === undefined) {
          json(res, 200, { cancelled: false })
          return
        }
        await modelProxyOperation(registry, controllerLogin, `${subscriptionProvider}-cancel`, { state: pending.state })
        pendingLogins.delete(key)
        json(res, 200, { cancelled: true })
        return
      }
      const proxyAccount = proxyAccountPath.exec(url.pathname)
      const accountProvider = SUBSCRIPTION_PROVIDERS.find(provider => provider === proxyAccount?.[1])
      if (accountProvider !== undefined && req.method === 'DELETE') {
        const controllerLogin = requireNativeLogin()
        let account: string
        try { account = decodeURIComponent(proxyAccount![2]!) }
        catch { throw new GatewayError(400, `The ${SUBSCRIPTION_LOGINS[accountProvider].account} account id has a malformed escape`) }
        const result = await modelProxyOperation(registry, controllerLogin, `${accountProvider}-remove`, { account })
        if (!isRecord(result) || result.removed !== true) {
          throw new GatewayError(502, 'Model proxy returned an invalid account removal result')
        }
        json(res, 200, { removed: true })
        return
      }
      const proxyProvider = proxyProviderPath.exec(url.pathname)
      if (proxyProvider && req.method === 'PUT') {
        const controllerLogin = requireNativeLogin()
        const provider = z.enum(['one-nexus', 'openai']).parse(proxyProvider[1])
        const input = z.object({ apiKey: z.string().min(1).max(16_384) }).parse(await jsonBody(req))
        await modelProxyOperation(registry, controllerLogin, 'ensure')
        const result = await modelProxyOperation(registry, controllerLogin, 'provider-key-set', {
          provider,
          apiKey: input.apiKey,
        })
        if (!isRecord(result) || result.provider !== provider || result.configured !== true) {
          throw new GatewayError(502, 'Model proxy returned an invalid provider result')
        }
        json(res, 200, { provider, configured: true })
        return
      }
      const proxyDeployment = proxyDeploymentPath.exec(url.pathname)
      if (proxyDeployment && req.method === 'POST') {
        const controllerLogin = requireNativeLogin()
        const deployment = findDeployment(registry, controllerLogin, proxyDeployment[1]!)
        if (deployment === undefined) throw new GatewayError(404, `Deployment not found: ${proxyDeployment[1]}`)
        await modelProxyOperation(registry, controllerLogin, 'ensure')
        const created = ProxyKey.parse(await modelProxyOperation(registry, controllerLogin, 'deployment-key-create', {
          id: deployment.id,
        }))
        if (created.id !== deployment.id) throw new GatewayError(502, 'Model proxy returned a different deployment key')
        json(res, 201, created)
        return
      }
      if (proxyDeployment && req.method === 'DELETE') {
        const controllerLogin = requireNativeLogin()
        const deployment = findDeployment(registry, controllerLogin, proxyDeployment[1]!)
        if (deployment === undefined) throw new GatewayError(404, `Deployment not found: ${proxyDeployment[1]}`)
        const input = z.object({ value: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/) }).parse(await jsonBody(req))
        await modelProxyOperation(registry, controllerLogin, 'deployment-key-revoke', {
          id: deployment.id,
          value: input.value,
        })
        json(res, 200, { id: deployment.id, revoked: true })
        return
      }
      const proxyFinalize = proxyDeploymentFinalizePath.exec(url.pathname)
      if (proxyFinalize && req.method === 'POST') {
        const controllerLogin = requireNativeLogin()
        const deployment = findDeployment(registry, controllerLogin, proxyFinalize[1]!)
        if (deployment === undefined) throw new GatewayError(404, `Deployment not found: ${proxyFinalize[1]}`)
        const input = z.object({ keep: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/) }).parse(await jsonBody(req))
        await modelProxyOperation(registry, controllerLogin, 'deployment-key-prune', {
          id: deployment.id,
          keep: input.keep,
        })
        json(res, 200, { id: deployment.id, pruned: true })
        return
      }
      if (url.pathname === `${PREFIX}/person` && req.method === 'POST') {
        if (onboardingBusy) throw new GatewayError(409, 'Another onboarding operation is already running')
        onboardingBusy = true
        try {
          if (registry.people.some(person => person.login === login)) {
            json(res, 200, { login, created: false })
            return
          }
          const created = z.object({ user: z.string().min(1), home: z.string().min(1) })
            .parse(await runOnboarding(registry.onboarding, {
              operation: 'person', login, ...registry.onboarding,
            }))
          registry.people.push({ login, deployments: [] })
          saveRegistry(stateDir, registry)
          json(res, 201, { login, user: created.user, created: true })
        } finally { onboardingBusy = false }
        return
      }
      if (url.pathname === `${PREFIX}/deployment` && req.method === 'POST') {
        if (onboardingBusy) throw new GatewayError(409, 'Another onboarding operation is already running')
        onboardingBusy = true
        try {
          const request = z.object({
            id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase deployment id'),
            repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/repository'),
          }).parse(await jsonBody(req))
          const known = allDeployments(registry)
          if (known.some(deployment => deployment.id === request.id)) {
            throw new GatewayError(409, `Deployment id already exists: ${request.id}`)
          }
          let person = registry.people.find(item => item.login === login)
          if (person === undefined) {
            await runOnboarding(registry.onboarding, {
              operation: 'person', login, ...registry.onboarding,
            })
            person = { login, deployments: [] }
            registry.people.push(person)
          }
          const deployment = OnboardingDeployment.parse(await runOnboarding(registry.onboarding, {
            operation: 'deployment', login, ...request, ...registry.onboarding,
            usedPorts: known.map(deployment => deployment.url),
          }))
          if (deployment.id !== request.id || deployment.repository !== request.repository) {
            throw new GatewayError(502, 'Self-service onboarding returned a different deployment')
          }
          person.deployments.push(deployment)
          saveRegistry(stateDir, registry)
          registerNativeRoute(deployment)
          json(res, 201, {
            login,
            deployment: {
              id: deployment.id, profile: deployment.profile, repository: deployment.repository,
              url: deployment.url, stateDir: deployment.stateDir, workspace: deployment.workspace,
            },
            created: true,
          })
        } finally { onboardingBusy = false }
        return
      }
      const remove = removePath.exec(url.pathname)
      if (remove && req.method === 'DELETE') {
        const target = findDeployment(registry, login, remove[1]!)
        if (!target) throw new GatewayError(404, `Deployment not found: ${remove[1]}`)
        const person = registry.people.find(item => item.login === login)
        if (!generatedDeployment(registry, target) || person === undefined || !person.deployments.includes(target)) {
          throw new GatewayError(501, `Removal is not configured for ${target.id}`)
        }
        if (onboardingBusy) throw new GatewayError(409, 'Another onboarding operation is already running')
        if (lifecycleBusy.has(target.id)) {
          throw new GatewayError(409, `Another lifecycle action is already running for ${target.id}`)
        }
        onboardingBusy = true
        lifecycleBusy.add(target.id)
        try {
          auditLifecycle(stateDir, { phase: 'attempt', login, deployment: target.id, action: 'remove' })
          let result: z.infer<typeof RemoveResult>
          try {
            result = RemoveResult.parse(await runOnboarding(registry.onboarding, {
              operation: 'deployment-remove', login, id: target.id, ...registry.onboarding,
            }, LIFECYCLE_HELPER_TIMEOUT_MS))
            if (result.id !== target.id) throw new GatewayError(502, 'Removal helper returned a different deployment')
          } catch (error) {
            auditLifecycle(stateDir, {
              phase: 'result', login, deployment: target.id, action: 'remove', outcome: 'failed',
              error: redactSensitive(error instanceof Error ? error.message : String(error)),
            })
            throw error
          }
          person.deployments = person.deployments.filter(deployment => deployment.id !== target.id)
          saveRegistry(stateDir, registry)
          disposeNativeRoute(target.id)
          auditLifecycle(stateDir, {
            phase: 'result', login, deployment: target.id, action: 'remove', outcome: 'succeeded', archive: result.archive,
          })
          json(res, 200, { id: target.id, removed: true, archive: result.archive })
        } finally {
          lifecycleBusy.delete(target.id)
          onboardingBusy = false
        }
        return
      }
      const lifecycle = lifecyclePath.exec(url.pathname)
      if (lifecycle && req.method === 'POST') {
        const target = findDeployment(registry, login, lifecycle[1]!)
        if (!target) throw new GatewayError(404, `Deployment not found: ${lifecycle[1]}`)
        if (!generatedDeployment(registry, target)) {
          throw new GatewayError(501, `Lifecycle control is not configured for ${target.id}`)
        }
        const action = LifecycleAction.parse((await jsonBody(req)).action)
        if (lifecycleBusy.has(target.id)) {
          throw new GatewayError(409, `Another lifecycle action is already running for ${target.id}`)
        }
        lifecycleBusy.add(target.id)
        try {
          auditLifecycle(stateDir, { phase: 'attempt', login, deployment: target.id, action })
          let result: z.infer<typeof LifecycleResult>
          try {
            result = LifecycleResult.parse(await runOnboarding(registry.onboarding, {
              operation: 'lifecycle', login, id: target.id, action, ...registry.onboarding,
            }, LIFECYCLE_HELPER_TIMEOUT_MS))
            if (result.id !== target.id || result.action !== action) {
              throw new GatewayError(502, 'Lifecycle helper returned a different deployment or action')
            }
          } catch (error) {
            auditLifecycle(stateDir, {
              phase: 'result', login, deployment: target.id, action, outcome: 'failed',
              error: redactSensitive(error instanceof Error ? error.message : String(error)),
            })
            throw error
          }
          auditLifecycle(stateDir, {
            phase: 'result', login, deployment: target.id, action, outcome: 'succeeded', state: result.state,
          })
          json(res, 200, {
            id: result.id,
            action: result.action,
            state: result.state,
            output: redactSensitive(result.output),
          })
        } finally {
          lifecycleBusy.delete(target.id)
        }
        return
      }
      const status = statusPath.exec(url.pathname)
      if (status && req.method === 'GET') {
        const target = findDeployment(registry, login, status[1]!)
        if (!target) throw new GatewayError(404, `Deployment not found: ${status[1]}`)
        if (!generatedDeployment(registry, target)) {
          throw new GatewayError(501, `Lifecycle status is not configured for ${target.id}`)
        }
        const result = DeploymentStatus.parse(await runOnboarding(registry.onboarding, {
          operation: 'status', login, id: target.id, ...registry.onboarding,
        }))
        if (result.id !== target.id) throw new GatewayError(502, 'Status helper returned a different deployment')
        json(res, 200, result)
        return
      }
      const logs = logsPath.exec(url.pathname)
      if (logs && req.method === 'GET') {
        const target = findDeployment(registry, login, logs[1]!)
        if (!target) throw new GatewayError(404, `Deployment not found: ${logs[1]}`)
        if (!generatedDeployment(registry, target)) {
          throw new GatewayError(501, `Logs are not configured for ${target.id}`)
        }
        const lines = z.coerce.number().int().min(1).max(80).parse(url.searchParams.get('lines') ?? 80)
        const result = DeploymentLogs.parse(await runOnboarding(registry.onboarding, {
          operation: 'logs', login, id: target.id, lines, ...registry.onboarding,
        }))
        if (result.id !== target.id) throw new GatewayError(502, 'Log helper returned a different deployment')
        json(res, 200, { id: result.id, state: result.state, tail: redactSensitive(result.tail.slice(-64 * 1024)) })
        return
      }
      const credentials = credentialPath.exec(url.pathname)
      if (credentials && req.method === 'POST') {
        const deployment = findDeployment(registry, login, credentials[1]!)
        if (!deployment) throw new GatewayError(404, `Deployment not found: ${credentials[1]}`)
        const request = z.object({ githubToken: AgentToken }).parse(await jsonBody(req))
        const saved = await saveAgentCredentials(fetcher, registry, stateDir, login, deployment, request.githubToken, false)
        storeAgentToken(stateDir, login, deployment.id, saved.agentLogin, undefined)
        json(res, 200, saved)
        return
      }
      // Clusters belong to the person; the deployment in the path scopes the route like the credentials route.
      const clusters = clustersPath.exec(url.pathname)
      if (clusters && (req.method === 'GET' || req.method === 'POST')) {
        if (!findDeployment(registry, login, clusters[1]!)) throw new GatewayError(404, `Deployment not found: ${clusters[1]}`)
        if (req.method === 'GET') {
          json(res, 200, ClusterList.parse(await runOnboarding(registry.onboarding, {
            operation: 'cluster', action: 'status', login, ...registry.onboarding,
          })))
          return
        }
        const form = ClusterConnectRequest.parse(await jsonBody(req))
        // The response is rebuilt from the helper's known fields, so no form secret can come back.
        json(res, 200, ClusterConnected.parse(await runOnboarding(registry.onboarding, {
          ...form, operation: 'cluster', action: 'connect', login, ...registry.onboarding,
        })))
        return
      }
      const cluster = clusterPath.exec(url.pathname)
      const clusterAction = cluster && (cluster[3] === undefined && req.method === 'DELETE' ? 'remove'
        : cluster[3] === 'status' && req.method === 'GET' ? 'status' : cluster[3] === 'renew' && req.method === 'POST' ? 'renew'
        : undefined)
      if (cluster && clusterAction) {
        if (!findDeployment(registry, login, cluster[1]!)) throw new GatewayError(404, `Deployment not found: ${cluster[1]}`)
        const result = await runOnboarding(registry.onboarding, {
          operation: 'cluster', action: clusterAction, login, name: cluster[2], ...registry.onboarding,
        })
        json(res, 200, clusterAction === 'remove' ? ClusterRemoved.parse(result)
          : clusterAction === 'renew' ? ClusterRenewed.parse(result) : ClusterEntry.parse(result))
        return
      }
      const agentDevice = agentDevicePath.exec(url.pathname)
      if (agentDevice && req.method === 'POST') {
        if (!findDeployment(registry, login, agentDevice[1]!)) throw new GatewayError(404, `Deployment not found: ${agentDevice[1]}`)
        // `repo` lets the agent account push, and accept its collaborator invitation, through the deployment's gh wrapper.
        json(res, 200, DeviceCode.parse(await githubJson(fetcher, GITHUB_DEVICE_URL, DeviceCode, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: registry.githubClientId, scope: 'repo' }),
        })))
        return
      }
      const agentSession = agentSessionPath.exec(url.pathname)
      if (agentSession && req.method === 'POST') {
        const deployment = findDeployment(registry, login, agentSession[1]!)
        if (!deployment) throw new GatewayError(404, `Deployment not found: ${agentSession[1]}`)
        const deviceCode = z.string().min(1).parse((await jsonBody(req)).device_code)
        const token = await githubJson(fetcher, GITHUB_TOKEN_URL, DeviceToken, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: registry.githubClientId, device_code: deviceCode,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
        })
        if ('error' in token) {
          json(res, token.error === 'slow_down' ? 429 : 202, { status: token.error })
          return
        }
        const githubToken = AgentToken.parse(token.access_token)
        const saved = await saveAgentCredentials(fetcher, registry, stateDir, login, deployment, githubToken, true)
        storeAgentToken(stateDir, login, deployment.id, saved.agentLogin, token)
        json(res, 200, saved)
        return
      }
      if (url.pathname === `${PREFIX}/fleet` && req.method === 'GET') {
        json(res, 200, { organization: registry.organization, login,
          person: registry.people.some(person => person.login === login),
          deployments: personDeployments(registry, login).map(deployment => ({
            id: deployment.id,
            profile: deployment.profile,
            repository: deployment.repository,
            ...deployment.agentLogin === undefined ? {} : { agentLogin: deployment.agentLogin },
            capabilities: deploymentCapabilities(registry, deployment),
          })) })
        return
      }
      const native = nativePath.exec(url.pathname)
      if (native) {
        const target = findDeployment(registry, login, native[1]!)
        if (!target) throw new GatewayError(404, `Deployment not found: ${native[1]}`)
        await forwardNativeHttp(req, res, target)
        return
      }
      const deployment = deploymentPath.exec(url.pathname)
      if (deployment) {
        const target = findDeployment(registry, login, deployment[1]!)
        if (!target) throw new GatewayError(404, `Deployment not found: ${deployment[1]}`)
        await forward(req, res, target, deployment[2]!, stateDir, nativeLogin)
        return
      }
      throw new GatewayError(404, 'Unknown operation')
    } catch (error) {
      if (res.headersSent) return
      const status = error instanceof z.ZodError ? 400 : error instanceof GatewayError ? error.status : 500
      json(res, status, { error: status === 500 ? 'Gateway request failed' : error instanceof Error ? error.message : String(error) })
    }
  } }
  const disposeHttp = ctx.webServer.register(gatewayRoute)
  let registry: RegistryConfig | undefined
  try { registry = loadRegistry(stateDir) } catch { /* The HTTP route reports the invalid registry. */ }
  for (const deployment of registry === undefined ? [] : allDeployments(registry)) registerNativeRoute(deployment)
  let syncing = false
  const syncProxies = async (): Promise<void> => {
    if (syncing) return
    syncing = true
    try {
      const current = loadRegistry(stateDir)
      if (current.onboarding?.modelProxy === undefined) return
      for (const person of current.people) {
        for (const result of await syncProxyProviders(gatewayProxyFleet(current, person.login))) {
          if (result.error !== undefined) ctx.logger.warn('model proxy sync failed for %s: %s', result.id, redactSensitive(result.error))
          else if (result.added.length > 0) ctx.logger.info('model proxy sync added %s to %s', result.added.join(', '), result.id)
        }
      }
    } catch (error) {
      ctx.logger.warn('model proxy sync failed: %s', redactSensitive(error instanceof Error ? error.message : String(error)))
    } finally {
      syncing = false
    }
  }
  const syncTimer = proxySyncMs > 0 ? setInterval(() => { void syncProxies() }, proxySyncMs) : undefined
  syncTimer?.unref()
  if (syncTimer !== undefined) void syncProxies()
  let refreshing = false
  const refreshAgentTokens = async (): Promise<void> => {
    if (refreshing) return
    refreshing = true
    try {
      for (const entry of loadAgentTokens(stateDir)) {
        if (entry.expiresAt - Date.now() > tokenRefreshMs * 3) continue
        try {
          await renewAgentToken(fetcher, stateDir, entry)
          ctx.logger.info('renewed the GitHub token of agent %s', entry.agentLogin)
        } catch (error) {
          ctx.logger.warn('agent token renewal failed for %s: %s', entry.agentLogin,
            redactSensitive(error instanceof Error ? error.message : String(error)))
        }
      }
    } catch (error) {
      ctx.logger.warn('agent token renewal failed: %s', redactSensitive(error instanceof Error ? error.message : String(error)))
    } finally {
      refreshing = false
    }
  }
  const refreshTimer = tokenRefreshMs > 0 ? setInterval(() => { void refreshAgentTokens() }, tokenRefreshMs) : undefined
  refreshTimer?.unref()
  if (refreshTimer !== undefined) void refreshAgentTokens()
  let metering = false
  // A deployment that is stopped fails every look: its failure is logged when it changes, not every few seconds.
  const meterFailures = new Map<string, string>()
  const syncMeters = async (): Promise<void> => {
    if (metering) return
    metering = true
    try {
      const current = loadRegistry(stateDir)
      if (current.onboarding?.modelProxy === undefined) return
      for (const person of current.people) {
        for (const deployment of personDeployments(current, person.login)) {
          try {
            await syncTicketMeters(current, person.login, deployment)
            meterFailures.delete(deployment.id)
          } catch (error) {
            const message = redactSensitive(error instanceof Error ? error.message : String(error))
            if (meterFailures.get(deployment.id) !== message) ctx.logger.warn('Ticket meter sync failed for %s: %s', deployment.id, message)
            meterFailures.set(deployment.id, message)
          }
        }
      }
    } catch (error) {
      ctx.logger.warn('Ticket meter sync failed: %s', redactSensitive(error instanceof Error ? error.message : String(error)))
    } finally {
      metering = false
    }
  }
  const meterTimer = meterSyncMs > 0 ? setInterval(() => { void syncMeters() }, meterSyncMs) : undefined
  meterTimer?.unref()
  return () => {
    clearInterval(syncTimer)
    clearInterval(refreshTimer)
    clearInterval(meterTimer)
    pendingLogins.clear()
    for (const id of [...nativeRoutes.keys()].reverse()) disposeNativeRoute(id)
    disposeHttp()
  }
}
