/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView, WorkspaceRecoveryView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { ClusterConnectForm, FleetDeploymentList, FleetView } from './fleet.ts'
import type { ProviderControlView } from './providers.ts'
import type { MeterAnswer, MeterWant } from './ticket-meter.ts'
import type { CadenceEdit, ConfirmedCadence, LivePageView } from './live-page.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'
/** One connected cluster as Access → Clusters shows it; it never carries a token, key, or CA. */
export interface ClusterView {
  name: string
  context: string
  namespace: string
  chips: string[]
  /** `host-key-changed`: the tunnel's ssh refuses the far end, whose host key is no longer the one confirmed. */
  state: 'connected' | 'tunnel-down' | 'host-key-changed' | 'auth-failed' | 'minter-expired'
  expiresAt: string | null
  /** Only in the list: the tunnel unit as systemd and its journal show it now, read without contacting the cluster. While
   * the tunnel is down, that is the state, and `lastError` is the last line its ssh wrote. */
  tunnel?: { systemd: string; restarts: number; lastError: string | null }
  /** With `host-key-changed`: the fingerprint of the key the far end presented. It is confirmed only through Connect. */
  hostKeyFingerprint?: string
}
/** The model proxy's subscription sign-ins, by its OAuth provider: `claude` for Anthropic, `codex` for OpenAI's ChatGPT. */
export const SUBSCRIPTION_PROVIDERS = ['claude', 'codex'] as const
export type SubscriptionProvider = typeof SUBSCRIPTION_PROVIDERS[number]
/** Provider id of the deployment profile that routes to one subscription account through its model-proxy prefix. */
export const accountProviderId = (provider: SubscriptionProvider, prefix: string): string => `${provider}-${prefix}`
/** `claude` is the Anthropic pool and `codex` the best of the OpenAI accounts; `one-nexus` and `openai` hold API keys. */
export type ModelProxyProviderId = SubscriptionProvider | 'one-nexus' | 'openai'
/** One subscription account signed in to the model proxy. */
export interface SubscriptionAccountView {
  /** Credential file name; pass it to `DELETE gateway/model-proxy/:provider/accounts/:id`. */
  id: string
  name: string
  state: 'connected' | 'sign-in-required' | 'auth-expired'
  /** True while unprefixed model ids reach the account: it has no prefix, or the proxy does not force prefixes. */
  sharedPool: boolean
  /** Model-name prefix that routes to this account alone; empty when the account has none. */
  prefix: string
  /** Why the proxy could not give this account a prefix; such an account is reachable only through the shared pool. */
  prefixError?: string
  /** The ChatGPT plan of an OpenAI account, such as `plus` or `free`, which decides the models it serves. */
  plan?: string
  /** The chat models the proxy serves a prefixed OpenAI account. */
  models?: SubscriptionModelView[]
}
/** One chat model the model proxy serves an OpenAI account, as its model definitions describe it. */
export interface SubscriptionModelView {
  /** Model id without the account prefix. */
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  input: ('text' | 'image')[]
  /** The model's reasoning efforts, such as `low` or `max`; empty for a model that does not reason. */
  efforts: string[]
}
export interface ModelProxyView {
  status: string
  baseURL: string
  providers: {
    id: ModelProxyProviderId
    label: string
    state: 'connected' | 'configured' | 'sign-in-required' | 'auth-expired' | 'missing' | 'error'
    expiresAt?: string
    lastRefreshAt?: string
  }[]
  deployments: {
    id: string
    keyConfigured: boolean
  }[]
  anthropicAccounts: SubscriptionAccountView[]
  /** OpenAI subscription accounts. They form no pool: their unprefixed model ids are also those of the OpenAI API key. */
  openaiAccounts: SubscriptionAccountView[]
}

export interface Api {
  'GET fleet': { response: FleetView }
  'GET fleet/deployments': { response: FleetDeploymentList }
  'GET gateway/status': { response: {
    configured: boolean
    url?: string
    organization?: string
    login?: string
    person?: boolean
    error?: string
  } }
  'POST gateway/device': { body: { url: string }; response: {
    device_code: string
    user_code: string
    verification_uri: string
    expires_in: number
    interval: number
  } }
  'POST gateway/session': { body: { device_code: string }; response: { login: string; organization: string; expiresAt: string } }
  'POST gateway/person': { response: {
    login: string
    user?: string
    created: boolean
  } }
  'POST gateway/deployment': { body: { id: string; repository: string }; response: {
    login: string
    created: boolean
    deployment: {
      id: string
      profile: string
      repository: string
      url: string
      stateDir: string
      workspace: string
    }
  } }
  /** `archive` is the server directory that keeps the removed deployment's state. */
  'DELETE gateway/deployment/:id': { response: { id: string; removed: true; archive: string } }
  'POST gateway/deployment/:id/credentials': { body: { githubToken: string }; response: {
    saved: boolean
    revision: number
    restarting: boolean
    agentLogin: string
  } }
  'POST gateway/deployment/:id/agent-device': { response: {
    device_code: string
    user_code: string
    verification_uri: string
    expires_in: number
    interval: number
  } }
  /** `pending` carries GitHub's device-flow status while the agent account has not entered the code yet. */
  'POST gateway/deployment/:id/agent-session': { body: { device_code: string }; response: {
    saved: boolean
    revision: number
    restarting: boolean
    agentLogin: string
  } | { pending: string } }
  'GET gateway/deployment/:id/clusters': { response: { clusters: ClusterView[] } }
  /** `host-key-pending` asks the person to confirm `hostKeyFingerprint` and resend the form with it. */
  'POST gateway/deployment/:id/clusters': { body: ClusterConnectForm; response: {
    name: string
    context: string
    state: 'host-key-pending' | ClusterView['state']
    authorizedKey: string
    hostKeyFingerprint?: string
    namespace?: string
    chips?: string[]
    expiresAt?: string | null
  } }
  'GET gateway/deployment/:id/clusters/:name/status': { response: ClusterView }
  'POST gateway/deployment/:id/clusters/:name/renew': { response: { clusters: ClusterView[]; renewed: string[] } }
  /** `authorizedKey` is the line to delete from the far end's authorized_keys. */
  'DELETE gateway/deployment/:id/clusters/:name': { response: { name: string; removed: true; authorizedKey: string | null } }
  'DELETE gateway/session': { response: { signedOut: true } }
  'GET gateway/model-proxy': { response: ModelProxyView }
  /** Each subscription route takes a {@link SubscriptionProvider} as `:provider`. */
  'POST gateway/model-proxy/:provider/connect': { response: { url: string; expiresAt: string } }
  'GET gateway/model-proxy/:provider/status': { response: {
    state: 'idle' | 'waiting' | 'connected' | 'error'
    error?: string
  } }
  'DELETE gateway/model-proxy/:provider/session': { response: { cancelled: boolean } }
  'DELETE gateway/model-proxy/:provider/accounts/:id': { response: { removed: true } }
  'PUT gateway/model-proxy/provider/:provider': { body: { apiKey: string }; response: {
    provider: 'one-nexus' | 'openai'
    configured: true
  } }
  'POST fleet/:id/model-proxy/providers/:provider': { response: ProviderControlView }
  'POST deployments/:id/select': { response: { selected: string } }
  'POST fleet/:id/start': { response: { id: string; action: 'start'; code: number; output: string } }
  'POST fleet/:id/stop': { response: { id: string; action: 'stop'; code: number; output: string } }
  'POST fleet/:id/restart': { response: { id: string; action: 'restart'; code: number; output: string } }
  'GET fleet/:id/providers': { response: ProviderControlView }
  'PUT fleet/:id/providers/:provider': { body: {
    displayName: string
    api: 'openai-completions' | 'anthropic-messages' | 'openai-responses'
    baseURL: string
    credentialRef: string
    apiKey?: string
    models: {
      id: string
      name: string
      contextWindow?: number
      maxTokens?: number
      reasoning: boolean
      image: boolean
    }[]
    revision: number
  }; response: ProviderControlView }
  'POST fleet/:id/providers/:provider/credential': { body: { value: string }; response: ProviderControlView }
  'DELETE fleet/:id/providers/:provider': { body: { revision: number }; response: ProviderControlView }
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  /** `at` and `drawing` name the read and the HTML the viewer has, which the answer leaves out. */
  'GET tickets/:id/live-page': { query?: { at?: string; drawing?: string }; response: LivePageView }
  'PUT tickets/:id/null-check-cadence': { body: ConfirmedCadence; response: CadenceEdit }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST tickets/:id/workspace': { response: WorkspaceRecoveryView }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'POST limits/resume': { response: { resumed: number; tickets: string[] } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
  /** What this deployment's metered Tickets need from the gateway (`TicketMeters`). */
  'GET meter': { response: { tickets: MeterWant[] } }
  /** The gateway's answer for one metered Ticket; `accepted` is false when the Ticket waits for no such answer. */
  'PUT meter/:ticket': { body: MeterAnswer; response: { accepted: boolean } }
}
export const FLEET_ROUTES = [
  'GET fleet',
  'GET fleet/deployments',
  'GET gateway/status',
  'POST gateway/device',
  'POST gateway/session',
  'POST gateway/person',
  'POST gateway/deployment',
  'DELETE gateway/deployment/:id',
  'POST gateway/deployment/:id/credentials',
  'POST gateway/deployment/:id/agent-device',
  'POST gateway/deployment/:id/agent-session',
  'GET gateway/deployment/:id/clusters',
  'POST gateway/deployment/:id/clusters',
  'GET gateway/deployment/:id/clusters/:name/status',
  'POST gateway/deployment/:id/clusters/:name/renew',
  'DELETE gateway/deployment/:id/clusters/:name',
  'DELETE gateway/session',
  'GET gateway/model-proxy',
  'POST gateway/model-proxy/:provider/connect',
  'GET gateway/model-proxy/:provider/status',
  'DELETE gateway/model-proxy/:provider/session',
  'DELETE gateway/model-proxy/:provider/accounts/:id',
  'PUT gateway/model-proxy/provider/:provider',
  'POST fleet/:id/model-proxy/providers/:provider',
  'POST deployments/:id/select',
  'POST fleet/:id/start',
  'POST fleet/:id/stop',
  'POST fleet/:id/restart',
  'GET fleet/:id/providers',
  'PUT fleet/:id/providers/:provider',
  'POST fleet/:id/providers/:provider/credential',
  'DELETE fleet/:id/providers/:provider',
] as const satisfies readonly (keyof Api)[]
export const DEPLOYMENT_ROUTES = [
  'GET state',
  'GET overview',
  'GET search',
  'GET sources',
  'GET settings',
  'POST sources/:id/labels',
  'GET threads',
  'GET threads/:key',
  'POST threads/:key/unsubscribe',
  'POST triggers/:id/requeue',
  'GET decisions',
  'POST decisions/:id/dismiss',
  'GET tickets',
  'GET tickets/:id',
  'GET tickets/:id/live-page',
  'PUT tickets/:id/null-check-cadence',
  'POST tickets/:id/retry',
  'POST tickets/:id/stop',
  'POST tickets/:id/workspace',
  'POST executor/pause',
  'POST limits/resume',
  'PUT settings/:block',
  'GET policy/history',
  'POST policy-sync/:id',
  'POST setup/check',
  'GET models',
  'GET prompts',
  'PUT prompts',
  'POST prompts/preview',
] as const satisfies readonly Exclude<keyof Api, typeof FLEET_ROUTES[number]>[]

/**
 * Routes only the gateway calls, with the deployment's native capability: neither the gateway nor Fleet forwards them for a
 * client, and the deployment refuses them without that capability.
 */
export const INTERNAL_ROUTES = ['GET meter', 'PUT meter/:ticket'] as const satisfies readonly Exclude<keyof Api,
  typeof FLEET_ROUTES[number] | typeof DEPLOYMENT_ROUTES[number]>[]

type Assert<T extends true> = T
type _AllApiRoutesAreClassified = Assert<Exclude<keyof Api, typeof FLEET_ROUTES[number] | typeof DEPLOYMENT_ROUTES[number]
  | typeof INTERNAL_ROUTES[number]> extends never ? true : false>

/** Match a method and already split path against one of the compiled route declarations. */
export function matchesRoute<T extends string>(routes: readonly T[], method: string, segments: readonly string[]): boolean {
  return routes.some(route => {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    return verb === method && pattern.length === segments.length
      && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
  })
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
