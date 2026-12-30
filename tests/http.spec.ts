import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { registerControlHttp, registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'
import { tmpdir } from 'node:os'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { nativeToken } from '../src/app/native-auth.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose() })
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(
  runtime: Partial<Record<keyof HttpHost, unknown>>,
  host = '127.0.0.1',
  requestRejection: () => number | undefined = () => undefined,
) {
  let handler: Handler = async () => {}
  const ctx = {
    webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    connection: { requestRejection },
  }
  const machine = runtime.machine as Partial<HttpHost['machine']> | undefined
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime, machine: { stateDir: tmpdir(), ...machine } } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}
function serveControl(stateDir: string, host = '127.0.0.1',
  requestRejection: (() => number | undefined) | null = () => undefined, gatewayUrl?: string) {
  let handler: Handler = async () => {}
  const ctx = {
    webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    connection: requestRejection === null ? {} : { requestRejection },
  }
  registerControlHttp(ctx as never, stateDir, gatewayUrl)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    // The route resolves the Ticket before it reaches the Executor, so a missing one is a 404 here, not a recovery.
    executor: { recoverWorkspace: () => { throw new Error('The route must resolve its Ticket first') } },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('POST', 'tickets/t9/workspace')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('registers authenticated panel and native management policies', () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-management-policy-'))
  cleanup.push(() => { rmSync(state, { recursive: true, force: true }) })
  let route: {
    auth?: (request: {
      headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>
      method?: string
      url: URL
      transport: 'http' | 'upgrade'
    }) => 'anonymous' | 'required' | 'deny'
  } = {}
  const ctx = {
    webServer: {
      host: '127.0.0.1',
      port: 3082,
      register: (registered: typeof route) => {
        route = registered
        return () => {}
      },
    },
  }
  registerControlHttp(ctx as never, state)
  const request = (headers: Record<string, string | undefined>) => ({
    headers,
    method: 'GET',
    url: new URL('http://127.0.0.1:3082/orchestrator/api/fleet'),
    transport: 'http' as const,
  })

  expect(route.auth).toBeTypeOf('function')
  expect(route.auth!(request({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }))).toBe('required')
  expect(route.auth!(request({
    host: '127.0.0.1:3082',
    'x-orchestrator-request': '1',
    'x-dsh-superagent-native': nativeToken(state),
  }))).toBe('anonymous')
})

it('admits the panel session or the deployment native capability', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-management-auth-'))
  cleanup.push(() => { rmSync(state, { recursive: true, force: true }) })
  const token = nativeToken(state)!
  const call = serve({
    machine: { stateDir: state },
    sessions: { delivery: async () => 'injected' },
    engine: { unsubscribe: () => true },
  }, '127.0.0.1', () => 401)
  expect(await call('POST', 'threads/github%3A1/unsubscribe')).toEqual({ status: 401,
    body: { error: 'Signed-in management request required' } })
  expect(await call('POST', 'threads/github%3A1/unsubscribe', undefined, { 'x-dsh-superagent-native': token }))
    .toMatchObject({ status: 200 })
})

it('accepts a cadence relay only via the deployment native capability and never as an unsigned panel edit', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-cadence-'))
  cleanup.push(() => { rmSync(state, { recursive: true, force: true }) })
  const id = 'a'.repeat(32), path = `tickets/${id}/null-check-cadence`
  const edit = { cluster: 'west', session: 'c'.repeat(32), revision: 2, fast: 2, slow: 1 }
  const envelope = { payload: Buffer.from('{}').toString('base64'), signature: '0'.repeat(128) }
  const seen: unknown[] = []
  const call = serve({ machine: { stateDir: state }, store: { tickets: { get: () => ({ id }) } },
    livePages: { changeCadence: (ticket: string, body: unknown) => { seen.push([ticket, body]); return edit } } })
  const headers = { 'x-dsh-superagent-native': nativeToken(state)! }
  expect(await call('PUT', path, envelope)).toMatchObject({ status: 404 })
  for (const invalid of [edit, { ...envelope, root: 'other' }, { ...envelope, signature: 'bad' }]) {
    expect(await call('PUT', path, invalid, headers)).toMatchObject({ status: 400 })
  }
  expect(await call('PUT', path, envelope, headers)).toEqual({ status: 200, body: edit })
  expect(seen).toEqual([[id, envelope]])
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('forwards management routes only to deployments registered in the local fleet', async () => {
  const seen: { method?: string; path?: string; orchestrator?: string; native?: string; body: string }[] = []
  const apiKeyField = ['api', 'key'].join('_')
  const target: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const path = request.url?.split('?')[0]
    seen.push({ method: request.method, path, orchestrator: request.headers['x-orchestrator-request'] as string | undefined,
      native: request.headers['x-dsh-superagent-native'] as string | undefined,
      body: Buffer.concat(chunks).toString('utf8') })
    if (path?.endsWith('/live-page')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ live: true, canEditCadence: true }))
      return
    }
    if (path === '/orchestrator/api/settings/executor' && request.method === 'PUT') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ revision: 2, restarting: false }))
      return
    }
    response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
      error: `Request failed with Authorization: Bearer fixture-value and ${apiKeyField}=fixture-value`,
    }))
  })
  await new Promise<void>((resolve, reject) => {
    target.once('error', reject)
    target.listen(0, '127.0.0.1', resolve)
  })
  cleanup.push(() => { target.close() })
  const state = mkdtempSync(join(tmpdir(), 'dsh-fleet-proxy-'))
  cleanup.push(() => { rmSync(state, { recursive: true, force: true }) })
  const targetState = mkdtempSync(join(tmpdir(), 'dsh-fleet-proxy-target-'))
  cleanup.push(() => { rmSync(targetState, { recursive: true, force: true }) })
  const targetToken = nativeToken(targetState)!
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1,
    controlScript: '/usr/bin/true',
    logDir: state,
    deployments: [{
      id: 'sglang',
      profile: 'superagent-sglang',
      repository: 'onenexus-team/sglang',
      url: `http://127.0.0.1:${(target.address() as AddressInfo).port}`,
      stateDir: targetState,
      workspace: join(state, 'workspace'),
    }],
  }))
  const call = serveControl(state)

  expect(await call('GET', 'deployment/sglang/state')).toEqual({ status: 400, body: {
    error: 'Request failed with Authorization: Bearer [redacted] and api_key=[redacted]',
  } })
  expect(await call('PUT', 'deployment/sglang/settings/executor', { value: {}, revision: 1 })).toEqual({ status: 200,
    body: { revision: 2, restarting: false } })
  expect(seen).toEqual([
    { method: 'GET', path: '/orchestrator/api/state', orchestrator: '1', native: targetToken, body: '' },
    { method: 'PUT', path: '/orchestrator/api/settings/executor', orchestrator: '1', native: targetToken,
      body: '{"value":{},"revision":1}' },
  ])

  expect(await call('GET', 'deployment/missing/state')).toEqual({ status: 404,
    body: { error: 'Deployment not found: missing' } })
  expect(await call('GET', 'deployment/desktop/state')).toEqual({ status: 404,
    body: { error: 'Deployment not found: desktop' } })
  expect(await call('GET', 'deployment/sglang/fleet')).toEqual({ status: 404,
    body: { error: 'Unknown operation' } })
  expect(await call('GET', 'deployment/sglang/nothing/here')).toEqual({ status: 404,
    body: { error: 'Unknown operation' } })
  const ticket = 'a'.repeat(32)
  expect(await call('PUT', `deployment/sglang/tickets/${ticket}/null-check-cadence`, {
    session: 'b'.repeat(32), cluster: 'west', revision: 0, fast: 4, slow: 2, confirm: { ticket, fast: 9, slow: 1 },
  })).toMatchObject({ status: 404 })
  expect(seen).toHaveLength(2)
  const page = await call('GET', `deployment/sglang/tickets/${'a'.repeat(32)}/live-page`)
  expect(page.body.canEditCadence).not.toBe(true)
  expect(await call('POST', 'deployments/sglang/select')).toEqual({ status: 200, body: { selected: 'sglang' } })
  expect(await call('POST', 'deployments/missing/select')).toEqual({ status: 404,
    body: { error: 'Deployment not found: missing' } })
})

it('relays only a confirmed edit from the signed-in controller panel to the remote gateway', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-panel-cadence-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const ticket = 'a'.repeat(32), path = `deployment/demo/tickets/${ticket}/null-check-cadence`
  const edit = { session: 'b'.repeat(32), cluster: 'west', revision: 0, fast: 4, slow: 2 }
  const confirmed = { ...edit, confirm: { ticket, fast: 9, slow: 1 } }
  const writes: unknown[] = []
  const gateway = createServer(async (req, res) => {
    if (req.headers['x-dsh-superagent-native'] !== 'gateway-session' || req.headers.cookie) {
      res.writeHead(401).end('{}'); return
    }
    if (req.url === '/gateway/api/fleet') {
      res.writeHead(200).end(JSON.stringify({ organization: 'example', login: 'member', deployments: [
        { id: 'demo', profile: 'demo', repository: 'example/demo' }] })); return
    }
    if (req.method !== 'PUT' || req.url !== `/gateway/api/${path}`) { res.writeHead(404).end('{}'); return }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    writes.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.writeHead(200).end(JSON.stringify({ ...edit, revision: 1 }))
  })
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => { gateway.close() })
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({ version: 1,
    url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session' }), { mode: 0o600 })
  const panel = serveControl(state)
  expect((await serveControl(state, '127.0.0.1', () => 401)('PUT', path, confirmed)).status).toBe(401)
  expect((await panel('PUT', path, confirmed, { origin: 'https://example.invalid' })).status).toBe(403)
  expect((await panel('PUT', path, confirmed, { 'x-dsh-superagent-native': nativeToken(state)! })).status).toBe(404)
  expect((await panel('PUT', path, edit)).status).toBe(400)
  expect((await panel('PUT', path, { ...confirmed, confirm: { ...confirmed.confirm, ticket: 'c'.repeat(32) } })).status).toBe(409)
  expect(writes).toHaveLength(0)
  expect(await panel('PUT', path, confirmed, { origin: 'http://127.0.0.1:3082' })).toEqual({ status: 200, body: { ...edit, revision: 1 } })
  expect(writes).toEqual([confirmed])
})

it('keeps the controller loopback-only and serves its registry without a local runtime', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-fleet-control-'))
  cleanup.push(() => { rmSync(state, { recursive: true, force: true }) })
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({ version: 1, deployments: [] }))
  const call = serveControl(state)
  expect(await call('GET', 'fleet')).toMatchObject({ status: 200, body: { deployments: [] } })
  expect(await call('GET', 'state')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(() => serveControl(state, '0.0.0.0')).toThrow('Fleet control requires a loopback Web server')
})

it('lets the signed-in controller call protected model-proxy routes and forwards the gateway capability', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-model-proxy-controller-'))
  cleanup.push(() => { rmSync(state, { recursive: true, force: true }) })
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({ version: 1, deployments: [] }))
  const gateway = createServer((request, response) => {
    if (request.url !== '/gateway/api/model-proxy' || request.method !== 'GET'
      || request.headers['x-dsh-superagent-native'] !== 'gateway-session') {
      response.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      status: 'ready',
      baseURL: 'http://127.0.0.1:8317/v1',
      providers: [{ id: 'one-nexus', label: 'OneNexus', state: 'configured' }],
      deployments: [],
    }))
  })
  await new Promise<void>((resolve, reject) => {
    gateway.once('error', reject)
    gateway.listen(0, '127.0.0.1', resolve)
  })
  cleanup.push(() => { gateway.close() })
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session',
  }))
  const call = serveControl(state)
  expect(await call('GET', 'gateway/model-proxy')).toEqual({
    status: 200,
    body: {
      status: 'ready',
      baseURL: 'http://127.0.0.1:8317/v1',
      providers: [{ id: 'one-nexus', label: 'OneNexus', state: 'configured' }],
      deployments: [],
      anthropicAccounts: [],
      openaiAccounts: [],
    },
  })
  // A subscription route answers for the providers the proxy signs in to; no ChatGPT sign-in is pending here.
  expect(await call('GET', 'gateway/model-proxy/codex/status')).toEqual({ status: 200, body: { state: 'idle' } })
  expect(await call('POST', 'gateway/model-proxy/gemini/connect')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  const signedOut = serveControl(state, '127.0.0.1', () => 401)
  expect(await signedOut('GET', 'gateway/model-proxy')).toEqual({
    status: 401,
    body: { error: 'Signed-in management request required' },
  })
  // DSH hosts with route `auth` admit the request before the handler and no longer offer requestRejection.
  const routeAuthHost = serveControl(state, '127.0.0.1', null)
  expect(await routeAuthHost('GET', 'gateway/model-proxy')).toMatchObject({ status: 200, body: { status: 'ready' } })
})

it('signs the Fleet controller in to a gateway and stores only the gateway session', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-controller-'))
  cleanup.push(() => { rmSync(state, { recursive: true, force: true }) })
  let personCreated = false, authorized = false
  const gateway: Server = createServer(async (request, response) => {
    const body = await new Promise<string>(resolve => {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(Buffer.from(chunk)))
      request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })
    if (request.url === '/gateway/api/device' && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        device_code: 'device-code', user_code: 'USER-CODE', verification_uri: 'https://github.com/login/device',
        expires_in: 900, interval: 5,
      }))
      return
    }
    if (request.url === '/gateway/api/health' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ gateway: true }))
      return
    }
    if (request.url === '/gateway/api/session' && request.method === 'POST') {
      if (!authorized || JSON.parse(body).device_code !== 'device-code') {
        response.writeHead(202).end(JSON.stringify({ status: 'authorization_pending' }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        login: 'example-user', organization: 'example-org', expiresAt: '2099-01-01T00:00:00Z', nativeToken: 'gateway-session',
      }))
      return
    }
    if (request.url === '/gateway/api/fleet' && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        organization: 'example-org', login: 'example-user', person: personCreated, deployments: [],
      }))
      return
    }
    if (request.url === '/gateway/api/person' && request.method === 'POST'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
        login: 'example-user', user: 'dsh-example-user', created: true,
      }))
      personCreated = true
      return
    }
    if (request.url === '/gateway/api/deployment' && request.method === 'POST'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session' && JSON.parse(body).id === 'widgets') {
      response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
        login: 'example-user', created: true,
        deployment: {
          id: 'widgets', profile: 'superagent-widgets', repository: 'example-org/widgets',
          url: 'http://127.0.0.1:3083', stateDir: '/var/lib/dsh-superagent/widgets',
          workspace: '/var/lib/dsh-superagent/worktrees/widgets',
        },
      }))
      return
    }
    if (request.url === '/gateway/api/deployment/widgets/credentials' && request.method === 'POST'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session'
      && JSON.parse(body).githubToken === 'agent-github-token-1234') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ saved: true, revision: 8, restarting: true, agentLogin: 'widgets-agent' }))
      return
    }
    if (request.url === '/gateway/api/deployment/widgets' && request.method === 'DELETE'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: 'widgets', removed: true, archive: '/var/lib/dsh-superagent/archive/widgets-1' }))
      return
    }
    if (request.url === '/gateway/api/deployment/missing' && request.method === 'DELETE') {
      response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Deployment not found: missing' }))
      return
    }
    response.writeHead(500).end(JSON.stringify({ error: `Unexpected gateway path: ${request.url}` }))
  })
  await new Promise<void>((resolve, reject) => {
    gateway.once('error', reject)
    gateway.listen(0, '127.0.0.1', resolve)
  })
  cleanup.push(() => { gateway.close() })
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'stale-session',
  }), { mode: 0o600 })
  const call = serveControl(state)
  const url = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`

  expect(await call('GET', 'gateway/status')).toMatchObject({ status: 200, body: {
    configured: true, error: 'Gateway fleet is unavailable: Unexpected gateway path: /gateway/api/fleet',
  } })
  expect(await call('POST', 'gateway/device', { url })).toEqual({ status: 200, body: {
    device_code: 'device-code', user_code: 'USER-CODE', verification_uri: 'https://github.com/login/device',
    expires_in: 900, interval: 5,
  } })
  expect(await call('POST', 'gateway/session', { device_code: 'wrong' })).toEqual({ status: 400, body: {
    error: 'Start gateway sign-in again',
  } })
  expect(await call('POST', 'gateway/session', { device_code: 'device-code' })).toEqual({ status: 502, body: {
    error: 'Gateway sign-in failed: authorization_pending',
  } })
  authorized = true
  expect(await call('POST', 'gateway/session', { device_code: 'device-code' })).toEqual({ status: 200, body: {
    login: 'example-user', organization: 'example-org', expiresAt: '2099-01-01T00:00:00Z',
  } })
  expect(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8'))).toEqual({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session',
  })
  expect(await call('GET', 'gateway/status')).toEqual({ status: 200, body: {
    configured: true, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
    organization: 'example-org', login: 'example-user', person: false,
  } })
  expect(await call('POST', 'gateway/person')).toEqual({ status: 200, body: {
    login: 'example-user', user: 'dsh-example-user', created: true,
  } })
  expect(await call('GET', 'gateway/status')).toEqual({ status: 200, body: {
    configured: true, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
    organization: 'example-org', login: 'example-user', person: true,
  } })
  expect(await call('POST', 'gateway/deployment', { id: 'widgets', repository: 'example-org/widgets' }))
    .toEqual({ status: 200, body: {
      login: 'example-user', created: true,
      deployment: {
        id: 'widgets', profile: 'superagent-widgets', repository: 'example-org/widgets',
        url: 'http://127.0.0.1:3083', stateDir: '/var/lib/dsh-superagent/widgets',
        workspace: '/var/lib/dsh-superagent/worktrees/widgets',
      },
    } })
  expect(await call('POST', 'gateway/deployment/widgets/credentials', { githubToken: 'agent-github-token-1234' },
    { 'x-dsh-superagent-native': nativeToken(state)! }))
    .toEqual({ status: 200, body: { saved: true, revision: 8, restarting: true, agentLogin: 'widgets-agent' } })
  expect(readFileSync(join(state, 'gateway.json'), 'utf8')).not.toContain('agent-github-token-1234')
  expect(await call('DELETE', 'gateway/deployment/widgets'))
    .toEqual({ status: 200, body: { id: 'widgets', removed: true, archive: '/var/lib/dsh-superagent/archive/widgets-1' } })
  expect(await call('DELETE', 'gateway/deployment/missing'))
    .toEqual({ status: 404, body: { error: 'Deployment removal failed: Deployment not found: missing' } })
})

it('signs a fresh controller in to the gateway address it is given and writes gateway.json itself', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-fresh-'))
  cleanup.push(() => { rmSync(state, { recursive: true, force: true }) })
  const gateway: Server = createServer((request, response) => {
    request.resume()
    if (request.url === '/gateway/api/health' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ gateway: true }))
      return
    }
    if (request.url === '/gateway/api/device' && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        device_code: 'device-code', user_code: 'USER-CODE', verification_uri: 'https://github.com/login/device', expires_in: 900,
      }))
      return
    }
    if (request.url === '/gateway/api/session' && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        login: 'example-user', organization: 'example-org', expiresAt: '2099-01-01T00:00:00Z', nativeToken: 'gateway-session',
      }))
      return
    }
    if (request.url === '/gateway/api/fleet' && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        organization: 'example-org', login: 'example-user', person: true, deployments: [],
      }))
      return
    }
    response.writeHead(500).end(JSON.stringify({ error: `Unexpected gateway path: ${request.url}` }))
  })
  // Some other web server, and a gateway that predates the health route.
  const other: Server = createServer((request, response) => {
    request.resume()
    response.writeHead(404, { 'content-type': 'text/html' }).end('<h1>Not Found</h1>')
  })
  const older: Server = createServer((request, response) => {
    request.resume()
    if (request.url === '/gateway/api/device' && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        device_code: 'older-code', user_code: 'OLDER', verification_uri: 'https://github.com/login/device', expires_in: 900,
      }))
      return
    }
    response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Gateway sign-in required' }))
  })
  for (const server of [gateway, other, older]) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    cleanup.push(() => { server.close() })
  }
  const address = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const url = address(gateway)
  const call = serveControl(state)

  expect(await call('GET', 'gateway/status')).toEqual({ status: 200, body: { configured: false } })
  expect(await call('POST', 'gateway/device', { url: address(other) })).toEqual({ status: 400, body: {
    error: `No Superagent gateway answers at ${address(other)}: 404 from /gateway/api/health`,
  } })
  expect(await call('POST', 'gateway/device', { url: address(older) })).toMatchObject({ status: 200, body: { user_code: 'OLDER' } })
  expect(await call('POST', 'gateway/device', { url: 'ftp://gateway.example' })).toEqual({ status: 400, body: {
    error: 'The gateway address must be an http(s) URL without a query or fragment',
  } })
  expect(await call('POST', 'gateway/device', { url })).toMatchObject({ status: 200, body: { user_code: 'USER-CODE' } })
  expect(existsSync(join(state, 'gateway.json'))).toBe(false)
  // The session goes to the gateway of the latest device code, whatever address the panel shows.
  expect(await call('POST', 'gateway/session', { device_code: 'older-code' })).toEqual({ status: 400, body: {
    error: 'Start gateway sign-in again',
  } })
  expect(await call('POST', 'gateway/session', { device_code: 'device-code' })).toMatchObject({ status: 200,
    body: { login: 'example-user' } })
  expect(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8'))).toEqual({ version: 1, url, token: 'gateway-session' })
  expect(statSync(join(state, 'gateway.json')).mode & 0o777).toBe(0o600)
  expect(await call('GET', 'gateway/status')).toEqual({ status: 200, body: {
    configured: true, url, organization: 'example-org', login: 'example-user', person: true,
  } })
})

it('offers the configured gateway address until a sign-in saves one', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-default-'))
  cleanup.push(() => { rmSync(state, { recursive: true, force: true }) })
  const call = serveControl(state, undefined, undefined, 'https://gateway.example')

  expect(await call('GET', 'gateway/status')).toEqual({ status: 200, body: { configured: false, url: 'https://gateway.example' } })
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({ version: 1, url: 'https://saved.example' }), { mode: 0o600 })
  expect(await call('GET', 'gateway/status')).toEqual({ status: 200, body: { configured: true, url: 'https://saved.example' } })
})
