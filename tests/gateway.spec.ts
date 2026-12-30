import { createServer, type Server } from 'node:http'
import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import WebSocket from 'ws'
import { WebSocketServer } from 'ws'
import { registerGateway } from '../src/app/gateway.ts'
import { nativeToken } from '../src/app/native-auth.ts'

const DEVICE_URL = 'https://github.com/login/device/code'
const TOKEN_URL = 'https://github.com/login/oauth/access_token'
const USER_URL = 'https://api.github.com/user'
const PRIVATE_CONTROL_VALUE = ['private', 'control', 'value'].join('-')
const PRIVATE_LOG_VALUE = ['private', 'log', 'value'].join('-')
const PRIVATE_QUERY_VALUE = ['private', 'query', 'value'].join('-')

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })
type UpgradeHandler = (request: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>

async function listen(handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void):
Promise<{ server: Server; url: string }> {
  const server = createServer(handler)
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

/** `repositories`, when set, limits push access to those `owner/name` repositories, as a fine-grained PAT does. */
type AgentAccount = { login: string; push: boolean; invitation?: string; repositories?: string[] }

/**
 * Fake GitHub; `deviceTokens` maps a device code to its token response, `refreshTokens` maps a refresh token to its token
 * response, and accepting an invitation grants push.
 */
function gatewayFetch(member = true, login = 'member', agents: Record<string, AgentAccount> = {},
  pushable: string[] = [], deviceTokens: Record<string, object> = {}, refreshTokens: Record<string, object> = {}) {
  const orgUrl = `https://api.github.com/orgs/example-org/members/${login}`
  return vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    const agent = agents[String((init?.headers as Record<string, string> | undefined)?.authorization).replace(/^Bearer /, '')]
    if (agent && url === USER_URL) return Response.json({ login: agent.login })
    if (agent && url === `${USER_URL}/repository_invitations`) {
      return Response.json(agent.invitation ? [{ id: 41, repository: { full_name: agent.invitation } }] : [])
    }
    if (agent && url === `${USER_URL}/repository_invitations/41` && init?.method === 'PATCH') {
      agent.invitation = undefined
      agent.push = true
      return new Response(null, { status: 204 })
    }
    if (agent && url.startsWith('https://api.github.com/repos/')) {
      const repository = url.slice('https://api.github.com/repos/'.length)
      return agent.push && (agent.repositories?.includes(repository) ?? true) ? Response.json({ permissions: { push: true } }) : Response.json({ message: 'Not Found' }, { status: 404 })
    }
    if (url.startsWith('https://api.github.com/repos/')) {
      return Response.json({ permissions: { push: pushable.includes(url.slice('https://api.github.com/repos/'.length)) } })
    }
    if (url === DEVICE_URL) return Response.json({ device_code: 'device-code', user_code: 'USER-1', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 })
    if (url === TOKEN_URL) {
      const body = JSON.parse(String(init?.body)) as { device_code?: string; grant_type: string; refresh_token?: string }
      if (body.grant_type === 'refresh_token') return Response.json(refreshTokens[body.refresh_token!] ?? { error: 'bad_refresh_token' })
      return Response.json(deviceTokens[body.device_code!] ?? { access_token: 'github-token' })
    }
    if (url === USER_URL) return Response.json({ login })
    if (url === orgUrl) return new Response(null, { status: member ? 204 : 404 })
    throw new Error(`Unexpected URL: ${url}`)
  })
}

async function serveGateway(stateDir: string, fetcher: ReturnType<typeof gatewayFetch>, proxySyncMs = 0, tokenRefreshMs = 0, meterSyncMs = 0) {
  let handler: ((request: IncomingMessage, response: ServerResponse) => Promise<void>) | undefined
  const upgrades = new Map<string, UpgradeHandler>()
  // Its timers, such as the meter sync's, stop with the test.
  cleanup.push(registerGateway({
    webServer: {
      protocol: 'http:' as const,
      register: (route: { handler: typeof handler }) => { handler = route.handler; return () => { handler = undefined } },
      registerUpgrade: (route: { path: string; auth?: () => string; handler: UpgradeHandler }) => {
        // DSH answers 401 before the handler unless the route declares anonymous access.
        const anonymous = route.auth?.() === 'anonymous'
        upgrades.set(route.path, anonymous ? route.handler : async (_request, socket) => {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        })
        return () => upgrades.delete(route.path)
      },
    },
    logger: { info: () => undefined, warn: () => undefined },
  } as never, stateDir, fetcher as never, proxySyncMs, tokenRefreshMs, meterSyncMs))
  const { server, url } = await listen((request, response) => {
    if (handler === undefined) throw new Error('Gateway route is not installed')
    void handler(request, response)
  })
  server.on('upgrade', (request, socket, head) => {
    const upgrade = upgrades.get(new URL(request.url ?? '/', url).pathname)
    if (upgrade === undefined) {
      socket.destroy()
      return
    }
    void upgrade(request, socket, head)
  })
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${url}${path}`, { method, headers, ...body === undefined ? {} : {
      body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers },
    } })
    return { status: response.status, setCookie: response.headers.get('set-cookie'), body: await response.json() }
  }
  return { server, url, call }
}

function registry(stateDir: string, deploymentUrl: string): void {
  writeFileSync(join(stateDir, 'gateway.json'), JSON.stringify({
    version: 1, organization: 'example-org', githubClientId: 'a'.repeat(20),
    deployments: [{ id: 'sglang', profile: 'superagent-sglang', repository: 'example-org/sglang', url: deploymentUrl,
      stateDir: join(stateDir, 'sglang-state'), workspace: '/srv/work/sglang', ownerLogin: 'member' }],
  }))
}

function onboardingRegistry(stateDir: string, helper: string, legacyUrl: string): void {
  writeFileSync(join(stateDir, 'gateway.json'), JSON.stringify({
    version: 1, organization: 'example-org', githubClientId: 'a'.repeat(20), people: [],
    onboarding: {
      command: [helper], gatewayUser: 'gateway-user', gatewayGroup: 'gateway-group',
      checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
      modelProxy: { binary: '/opt/cliproxyapi/cli-proxy-api', portRange: { start: 8317, end: 9316 } },
    },
    deployments: [{ id: 'legacy', profile: 'superagent-legacy', repository: 'example-org/legacy', url: legacyUrl,
      stateDir: join(stateDir, 'legacy-state'), workspace: '/srv/work/legacy', ownerLogin: 'other-owner' }],
  }))
}

/** `urls`, when set, gives the URL of a deployment id other than `widgets`. */
function onboardingHelper(state: string, deploymentUrl: string, urls: Record<string, string> = {}): string {
  const path = join(state, 'onboard')
  const requestsPath = join(state, 'onboard-requests')
  writeFileSync(path, `#!/usr/bin/env python3
import json
import sys
import time
request = json.load(__file__ and open(0))
print('pam warning', file=sys.stderr)
with open(${JSON.stringify(requestsPath)}, 'a') as record:
    record.write(json.dumps(request) + '\\n')
if request['operation'] == 'person':
    print(json.dumps({'user': 'dsh-member', 'home': '/var/lib/dsh-superagent/people/member'}))
elif request['operation'] == 'deployment':
    deployment_id = request['id'] if request['id'].startswith('widgets') else 'widgets'
    print(json.dumps({
        'id': deployment_id, 'profile': 'superagent-' + deployment_id, 'repository': request['repository'],
        'url': ${JSON.stringify(deploymentUrl)} if deployment_id == 'widgets' else ${JSON.stringify(urls)}.get(deployment_id, 'http://127.0.0.1:%d' % (20000 + len(request['usedPorts']))),
        'stateDir': '/var/lib/dsh-superagent/people/member/deployments/' + deployment_id,
        'workspace': '/var/lib/dsh-superagent/people/member/worktrees/' + deployment_id,
        'tokenDir': ${JSON.stringify(join(state, 'gateway-tokens'))},
    }))
elif request['operation'] == 'credentials':
    print(json.dumps({'id': request['id'], 'cli': ${JSON.stringify(join(state, 'agent-widgets'))}}))
elif request['operation'] == 'lifecycle':
    time.sleep(0.25)
    print(json.dumps({
        'id': request['id'], 'action': request['action'], 'state': 'active',
        'output': 'Authorization: ' + 'Bearer ' + ${JSON.stringify(PRIVATE_CONTROL_VALUE)},
    }))
elif request['operation'] == 'status':
    print(json.dumps({'id': request['id'], 'state': 'inactive'}))
elif request['operation'] == 'deployment-remove':
    print(json.dumps({'id': request['id'], 'removed': True,
                      'archive': '/var/lib/dsh-superagent/people/member/deployments/.removed/' + request['id']}))
elif request['operation'] == 'logs':
    print(json.dumps({
        'id': request['id'], 'state': 'inactive',
        'tail': 'last line\\nAuthorization: ' + 'Bearer ' + ${JSON.stringify(PRIVATE_LOG_VALUE)}
          + '\\nhttps://example.test/?token=' + ${JSON.stringify(PRIVATE_QUERY_VALUE)},
    }))
elif request['operation'] == 'model-proxy':
    action = request['action']
    if action == 'status':
        print(json.dumps({
            'status': 'ready', 'baseURL': 'http://127.0.0.1:8317/v1',
            'providers': [
                {'id': 'claude', 'label': 'Claude', 'state': 'connected'},
                {'id': 'one-nexus', 'label': 'OneNexus', 'state': 'configured'},
            ],
            'deployments': [{'id': item, 'keyConfigured': True} for item in request['deploymentIds']],
        }))
    elif action == 'claude-start':
        print(json.dumps({
            'url': 'https://claude.example/authorize', 'state': 'a' * 24,
            'expiresAt': '2099-01-01T00:05:00Z',
        }))
    elif action == 'codex-start':
        print(json.dumps({'url': 'https://codex.example/authorize', 'state': 'b' * 32}))
    elif action in ('claude-status', 'codex-status'):
        print(json.dumps({'status': 'ok'}))
    elif action in ('claude-callback', 'codex-callback'):
        print(json.dumps({'accepted': True}))
    elif action in ('claude-cancel', 'codex-cancel'):
        print(json.dumps({'cancelled': True}))
    elif action == 'claude-remove':
        print(json.dumps({'removed': request['account'] == 'bob@example.com.json'}))
    elif action == 'codex-remove':
        print(json.dumps({'removed': request['account'] == 'codex-carol@example.com-plus.json'}))
    elif action == 'provider-key-set':
        print(json.dumps({'provider': request['provider'], 'configured': True}))
    elif action == 'deployment-key-create':
        print(json.dumps({'id': request['id'], 'value': 'dsh-' + request['id'] + '-private-proxy-key'}))
    elif action == 'deployment-key-revoke':
        print(json.dumps({'id': request['id'], 'revoked': True}))
    elif action == 'deployment-key-prune':
        print(json.dumps({'id': request['id'], 'pruned': True}))
    elif action == 'meter-ensure':
        open(${JSON.stringify(join(state, 'meter-ready'))}, 'w').close()
        print(json.dumps({'unit': 'dsh-member-meter.service', 'state': 'active'}))
    elif action == 'ticket-key-create':
        import os
        if not os.path.exists(${JSON.stringify(join(state, 'meter-ready'))}):
            print('Ticket meter is not set up; run meter-ensure first', file=sys.stderr)
            sys.exit(1)
        print(json.dumps({'ticket': request['ticket'], 'value': 'dsh-t-' + request['ticket'] + '-private-meter-key-000000',
                          'limit': request['limit'], 'ticketBaseURL': 'http://127.0.0.1:8411/v1'}))
    elif action == 'ticket-key-revoke':
        open(${JSON.stringify(join(state, 'revoked-'))} + request['ticket'], 'w').close()
        print(json.dumps({'ticket': request['ticket'], 'revoked': True}))
    elif action == 'ticket-usage':
        import os
        revoked = os.path.exists(${JSON.stringify(join(state, 'revoked-'))} + request['ticket'])
        # The Ticket-end read gives the spend per model too (sonle5/nexus-compiler#774); the read so far, a meter's from before
        # it, gives none.
        models = {'models': [
            {'model': 'claude-opus-5-5', 'inputTokens': 1200, 'outputTokens': 50, 'requests': 2,
             'firstCallAt': '2026-12-11T04:01:02Z', 'lastCallAt': '2026-12-11T04:30:00Z'},
            {'model': 'dsv41f', 'inputTokens': 34, 'outputTokens': 6, 'requests': 1,
             'firstCallAt': '2026-12-11T05:00:00Z', 'lastCallAt': '2026-12-11T05:00:00Z'}]} if revoked else {}
        print(json.dumps({'ticket': request['ticket'], 'state': 'revoked' if revoked else 'active',
                          'inputTokens': 1234 if revoked else 1001, 'outputTokens': 56 if revoked else 44, 'requests': 3 if revoked else 2,
                          **models, 'limit': {'inputTokens': 40000000, 'outputTokens': 2000001}, 'asOf': '2026-12-11T05:07:09Z'}))
    else:
        print(json.dumps({'status': 'accepted'}))
elif request['operation'] == 'cluster':
    entry = {'name': request.get('name', 'a'), 'context': request.get('name', 'a'), 'namespace': 'supercompiler',
             'chips': ['mi355x'], 'state': 'connected', 'expiresAt': '2099-01-01T00:00:00Z'}
    action = request['action']
    if action == 'connect':
        # A careless helper echoing the secret: the gateway must still drop it.
        print(json.dumps({**entry, 'authorizedKey': 'restrict ssh-ed25519 AAAAfixture', 'minterToken': request['minterToken'],
                          'caData': request.get('caData')}))
    elif action == 'status' and 'name' not in request:
        refused = {**entry, 'name': 'b', 'context': 'b', 'state': 'host-key-changed',
                   'tunnel': {'systemd': 'activating (auto-restart)', 'restarts': 170, 'lastError': 'Host key verification failed.'},
                   'hostKeyFingerprint': 'SHA256:' + 'K' * 43}
        print(json.dumps({'clusters': [{**entry, 'minterToken': 'leaked-minter-token-000000'}, refused]}))
    elif action == 'status':
        print(json.dumps(entry))
    elif action == 'renew':
        print(json.dumps({'clusters': [entry], 'renewed': [request['name']]}))
    elif action == 'remove':
        print(json.dumps({'name': request['name'], 'removed': True, 'authorizedKey': 'restrict ssh-ed25519 AAAAfixture'}))
`, { mode: 0o755 })
  return path
}

it('signs in a GitHub organization member and forwards one deployment management route', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const deploymentState = join(state, 'sglang-state')
  const token = nativeToken(deploymentState)!
  const target = await listen((request, response) => {
    if (request.url !== '/orchestrator/api/state'
      || request.headers['x-orchestrator-request'] !== '1'
      || request.headers['x-dsh-superagent-native'] !== token) {
      response.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    response.writeHead(200).end(JSON.stringify({ setup: { problem: null }, health: { runtime: { state: 'ready', detail: '' } } }))
  })
  registry(state, target.url)
  const fetcher = gatewayFetch()
  const gateway = await serveGateway(state, fetcher)

  expect(await gateway.call('GET', '/gateway/api/health')).toMatchObject({ status: 200, body: { gateway: true } })
  const device = await gateway.call('POST', '/gateway/api/device')
  expect(device).toMatchObject({ status: 200, body: { device_code: 'device-code', user_code: 'USER-1' } })
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  expect(session.status).toBe(200)
  expect(session.body).toMatchObject({ login: 'member', organization: 'example-org' })
  const cookie = session.setCookie?.split(';', 1)[0]
  expect(cookie).toMatch(/^dsh-superagent-gateway=member\.\d+\./)

  expect(await gateway.call('GET', '/gateway/api/fleet')).toMatchObject({ status: 401, body: { error: 'Gateway sign-in required' } })
  expect(await gateway.call('GET', '/gateway/api/fleet', undefined, { cookie: cookie! })).toMatchObject({ status: 200, body: {
    login: 'member', organization: 'example-org', person: false,
    deployments: [{ id: 'sglang', profile: 'superagent-sglang', repository: 'example-org/sglang', capabilities: [] }],
  } })
  expect(await gateway.call('GET', '/gateway/api/deployment/sglang/state', undefined, { cookie: cookie! }))
    .toMatchObject({ status: 200, body: { health: { runtime: { state: 'ready' } } } })
  expect(await gateway.call('GET', '/gateway/api/deployment/missing/state', undefined, { cookie: cookie! }))
    .toMatchObject({ status: 404, body: { error: 'Deployment not found: missing' } })
  expect(await gateway.call('GET', '/gateway/api/fleet', undefined, { cookie: cookie!, origin: 'https://evil.example' }))
    .toMatchObject({ status: 403, body: { error: 'Same-origin gateway request required' } })
  expect(fetcher).toHaveBeenCalledTimes(4)
})

it('signs only an owner’s current, explicit cadence edit for the native controller', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-cadence-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const ticket = 'a'.repeat(32), path = `/gateway/api/deployment/sglang/tickets/${ticket}`
  const token = nativeToken(join(state, 'sglang-state'))!
  const policy = { session: 'b'.repeat(32), revision: 1, fast: 9, slow: 1, editable: true,
    choices: { fast: [1, 2, 4, 9], slow: [1, 2, 4] } }
  const edit = { cluster: 'west', session: policy.session, revision: 1, fast: 4, slow: 2 }
  const requests: { payload: string; signature: string }[] = []
  let live = true, wrong = false, finalRunning = false, age = 0
  const target = await listen(async (req, res) => {
    if (req.headers['x-dsh-superagent-native'] !== token) { res.writeHead(401).end(); return }
    if (req.url === `/orchestrator/api/tickets/${ticket}/live-page` && req.method === 'GET') {
      res.writeHead(200).end(JSON.stringify({ live, canEditCadence: true, page: { at: new Date(Date.now() - age).toISOString(), data: {
        clusters: [{ name: 'west', state: 'connected', error: null, facts: { null_cadence: policy, final_running: finalRunning } }] } } }))
      return
    }
    if (req.url === `/orchestrator/api/tickets/${ticket}/null-check-cadence` && req.method === 'PUT') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      requests.push(JSON.parse(Buffer.concat(chunks).toString()))
      res.writeHead(200).end(JSON.stringify({ ...edit, revision: wrong ? 3 : 2 }))
      return
    }
    res.writeHead(404).end('{}')
  })
  registry(state, target.url)
  const gateway = await serveGateway(state, gatewayFetch())
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const native = { 'x-dsh-superagent-native': session.body.nativeToken as string }
  const browser = { cookie: session.setCookie!.split(';')[0]! }
  const get = async (headers: Record<string, string>) => (await gateway.call('GET', `${path}/live-page`, undefined, headers)).body
  const confirm = { ticket, fast: policy.fast, slow: policy.slow }
  const save = (body: object) => gateway.call('PUT', `${path}/null-check-cadence`, { confirm, ...body }, native)
  expect((await get(native)).canEditCadence).not.toBe(true)
  expect((await save(edit)).status).toBe(403)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const keyDir = join(state, 'null-cadence', 'member')
  mkdirSync(keyDir, { recursive: true, mode: 0o700 })
  const keyFile = join(keyDir, 'sglang.pem')
  writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  const other = await serveGateway(state, gatewayFetch(true, 'someone-else'))
  const visitor = await other.call('POST', '/gateway/api/session', { device_code: 'other' })
  expect((await other.call('PUT', `${path}/null-check-cadence`, edit,
    { 'x-dsh-superagent-native': visitor.body.nativeToken as string })).status).toBe(404)
  expect((await get(browser)).canEditCadence).not.toBe(true)
  expect((await get(native)).canEditCadence).toBe(true)
  expect((await gateway.call('PUT', `${path}/null-check-cadence`, { ...edit, confirm }, browser)).status).toBe(403)
  expect((await gateway.call('PUT', `${path}/null-check-cadence`, edit, native)).status).toBe(400)
  for (const changed of [{ fast: 4 }, { slow: 2 }, { ticket: 'c'.repeat(32) }]) {
    expect((await save({ ...edit, confirm: { ...confirm, ...changed } })).status).toBe(409)
  }
  expect((await gateway.call('PUT', `${path.replace('sglang', 'missing')}/null-check-cadence`, edit, native)).status).toBe(404)
  for (const change of [{ actor: 'member' }, { fast: true }, { slow: 9 }, { revision: -1 }, { cluster: 'a;b' },
    { session: 'other' }, { root: 'another' }, { signature: 'mine' }]) expect((await save({ ...edit, ...change })).status).toBe(400)
  for (const change of [{ cluster: 'east' }, { revision: 0 }, { fast: 9, slow: 1 }, { session: 'd'.repeat(32) }]) {
    expect((await save({ ...edit, ...change })).status).toBe(409)
  }
  age = 121_000
  expect((await get(native)).canEditCadence).not.toBe(true)
  expect((await save(edit)).status).toBe(409)
  age = 0
  finalRunning = true
  expect((await save(edit)).status).toBe(409)
  finalRunning = false
  live = false
  expect((await get(native)).canEditCadence).not.toBe(true)
  expect((await save(edit)).status).toBe(409)
  expect(requests).toHaveLength(0)
  live = true
  const saved = await save(edit)
  expect(saved.body).toEqual({ ...edit, revision: 2 })
  expect(requests).toHaveLength(1)
  const { payload, signature } = requests[0]!
  const raw = Buffer.from(payload, 'base64')
  expect(verify(null, raw, publicKey, Buffer.from(signature, 'hex'))).toBe(true)
  expect(JSON.parse(raw.toString())).toEqual({ purpose: 'null-check-cadence/v1', actor: 'member', ticket, ...edit, issued: expect.any(Number) })
  wrong = true
  expect((await save(edit)).status).toBe(502)
})

it('forwards native API and WebSocket traffic through one deployment route', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-native-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const deploymentState = join(state, 'sglang-state')
  const deploymentToken = nativeToken(deploymentState)!
  const seen: { path?: string; host?: string; origin?: string; native?: string }[] = []
  const target = await listen((request, response) => {
    const native = request.headers['x-dsh-superagent-native']
    seen.push({ path: request.url, host: request.headers.host, origin: request.headers.origin,
      native: typeof native === 'string' ? native : native?.[0] })
    if (request.url !== '/orchestrator/native/api/session/list?limit=20' || request.headers['x-orchestrator-request'] !== '1'
      || request.headers['x-dsh-superagent-native'] !== deploymentToken) {
      response.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'native', ok: true }))
  })
  const targetWss = new WebSocketServer({ noServer: true, perMessageDeflate: false })
  cleanup.push(() => new Promise<void>(resolve => targetWss.close(() => resolve())))
  target.server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/orchestrator/native/remote.mux' || request.headers['x-orchestrator-request'] !== '1'
      || request.headers['x-dsh-superagent-native'] !== deploymentToken) {
      socket.destroy()
      return
    }
    targetWss.handleUpgrade(request, socket, head, client => {
      client.send('upstream-ready')
      client.on('message', data => client.send(`echo:${data.toString()}`))
    })
  })
  registry(state, target.url)
  const gateway = await serveGateway(state, gatewayFetch())

  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const gatewayToken = session.body.nativeToken as string
  expect(gatewayToken).toMatch(/^member\.\d+\./)
  expect(await gateway.call('POST', '/gateway/native/sglang/api/session/list?limit=20', { method: 'session/list' }))
    .toMatchObject({ status: 401 })
  const native = await gateway.call('POST', '/gateway/native/sglang/api/session/list?limit=20', { method: 'session/list' }, {
    'x-dsh-superagent-native': gatewayToken,
  })
  expect(native).toMatchObject({ status: 200, body: { type: 'native', ok: true } })
  expect(seen).toEqual([{ path: '/orchestrator/native/api/session/list?limit=20', host: new URL(target.url).host, origin: target.url,
    native: deploymentToken }])

  const socket = new WebSocket(`${gateway.url.replace('http:', 'ws:')}/gateway/native/sglang/remote.mux`, {
    headers: { 'x-dsh-superagent-native': gatewayToken },
  })
  cleanup.push(() => socket.terminate())
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  const firstFrame = (): Promise<{ data: string; binary: boolean }> => new Promise(resolve => socket.once('message', (data, binary) => {
    resolve({ data: data.toString(), binary })
  }))
  await expect(firstFrame()).resolves.toEqual({ data: 'upstream-ready', binary: false })
  socket.send('hello')
  await expect(firstFrame()).resolves.toEqual({ data: 'echo:hello', binary: false })

  const otherGateway = await serveGateway(state, gatewayFetch(true, 'other-member'))
  await otherGateway.call('POST', '/gateway/api/device')
  const otherSession = await otherGateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const otherToken = otherSession.body.nativeToken as string
  const otherSocket = new WebSocket(`${otherGateway.url.replace('http:', 'ws:')}/gateway/native/widgets/remote.mux`, {
    headers: { 'x-dsh-superagent-native': otherToken },
  })
  cleanup.push(() => otherSocket.terminate())
  const outcome = await new Promise<'open' | 'error'>(resolve => {
    otherSocket.once('open', () => resolve('open'))
    otherSocket.once('error', () => resolve('error'))
  })
  expect(outcome).toBe('error')
})

it('refuses a GitHub account outside the configured organization without a session', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-member-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  registry(state, 'http://127.0.0.1:9')
  const gateway = await serveGateway(state, gatewayFetch(false))
  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  expect(session).toMatchObject({ status: 403, setCookie: null, body: {
    error: 'GitHub account is not a member of example-org or a collaborator with write access on a deployed repository',
  } })
})

it('signs in a non-member who can push to a deployed repository', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-collaborator-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  registry(state, 'http://127.0.0.1:9')
  const gateway = await serveGateway(state, gatewayFetch(false, 'outside', {}, ['example-org/sglang']))
  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  expect(session).toMatchObject({ status: 200, body: { login: 'outside' } })
  expect(session.setCookie).not.toBeNull()
})

it('keeps model-provider operations behind the trusted controller and never returns write-only secrets', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-model-proxy-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const helper = onboardingHelper(state, 'http://127.0.0.1:10')
  onboardingRegistry(state, helper, 'http://127.0.0.1:9')
  const gateway = await serveGateway(state, gatewayFetch())
  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const cookie = session.setCookie!.split(';', 1)[0]!
  await gateway.call('POST', '/gateway/api/person', undefined, { cookie })
  const deployment = await gateway.call('POST', '/gateway/api/deployment', {
    id: 'widgets', repository: 'example-org/widgets',
  }, { cookie })
  expect(deployment.status).toBe(201)
  expect(await gateway.call('GET', '/gateway/api/model-proxy', undefined, { cookie })).toMatchObject({
    status: 403, body: { error: 'Trusted controller request required' },
  })
  const native = session.body.nativeToken as string
  const status = await gateway.call('GET', '/gateway/api/model-proxy', undefined, { cookie, 'x-dsh-superagent-native': native })
  expect(status).toMatchObject({ status: 200, body: { baseURL: 'http://127.0.0.1:8317/v1',
    deployments: [{ id: 'widgets', keyConfigured: true }] } })
  expect(JSON.stringify(status.body)).not.toContain('private-proxy-key')

  const key = await gateway.call('PUT', '/gateway/api/model-proxy/provider/one-nexus', {
    apiKey: 'sk-one-nexus-write-only',
  }, { cookie, 'x-dsh-superagent-native': native })
  expect(key).toMatchObject({ status: 200, body: { provider: 'one-nexus', configured: true } })
  expect(JSON.stringify(key.body)).not.toContain('sk-one-nexus-write-only')
  expect(JSON.stringify(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8')))).not.toContain('sk-one-nexus-write-only')

  expect(await gateway.call('DELETE', '/gateway/api/model-proxy/claude/accounts/bob%40example.com.json', undefined,
    { cookie })).toMatchObject({ status: 403 })
  expect(await gateway.call('DELETE', '/gateway/api/model-proxy/claude/accounts/bob%40example.com.json', undefined,
    { cookie, 'x-dsh-superagent-native': native })).toMatchObject({ status: 200, body: { removed: true } })
  expect(await gateway.call('DELETE', '/gateway/api/model-proxy/claude/accounts/%E0', undefined,
    { cookie, 'x-dsh-superagent-native': native })).toMatchObject({ status: 400 })

  const created = await gateway.call('POST', '/gateway/api/model-proxy/deployment/widgets/key', undefined,
    { cookie, 'x-dsh-superagent-native': native })
  expect(created).toMatchObject({ status: 201, body: { id: 'widgets', value: 'dsh-widgets-private-proxy-key' } })
  expect(await gateway.call('DELETE', '/gateway/api/model-proxy/deployment/widgets/key',
    { value: created.body.value }, { cookie, 'x-dsh-superagent-native': native }))
    .toMatchObject({ status: 200, body: { id: 'widgets', revoked: true } })
  expect(await gateway.call('POST', '/gateway/api/model-proxy/deployment/widgets/key/finalize',
    { keep: 'dsh-widgets-new-private-proxy-key' }, { cookie, 'x-dsh-superagent-native': native }))
    .toMatchObject({ status: 200, body: { id: 'widgets', pruned: true } })
  expect(JSON.stringify(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8')))).not.toContain('dsh-widgets-private-proxy-key')
})

it('runs a ChatGPT sign-in through the codex helper actions beside a pending Claude sign-in, each with its own state', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-subscriptions-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const helper = onboardingHelper(state, 'http://127.0.0.1:10')
  onboardingRegistry(state, helper, 'http://127.0.0.1:9')
  const gateway = await serveGateway(state, gatewayFetch())
  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const cookie = session.setCookie!.split(';', 1)[0]!
  await gateway.call('POST', '/gateway/api/person', undefined, { cookie })
  const native = { cookie, 'x-dsh-superagent-native': session.body.nativeToken as string }

  expect(await gateway.call('POST', '/gateway/api/model-proxy/codex/connect', undefined, { cookie })).toMatchObject({ status: 403 })
  // The proxy names no expiry for a ChatGPT sign-in; the gateway gives it the proxy's five-minute wait.
  const codex = await gateway.call('POST', '/gateway/api/model-proxy/codex/connect', undefined, native)
  expect(codex).toMatchObject({ status: 200, body: { url: 'https://codex.example/authorize' } })
  expect(Date.parse(codex.body.expiresAt as string) - Date.now()).toBeGreaterThan(4 * 60_000)
  expect(await gateway.call('POST', '/gateway/api/model-proxy/claude/connect', undefined, native))
    .toMatchObject({ status: 200, body: { url: 'https://claude.example/authorize', expiresAt: '2099-01-01T00:05:00.000Z' } })
  expect(await gateway.call('POST', '/gateway/api/model-proxy/codex/connect', undefined, native))
    .toMatchObject({ status: 200, body: { url: 'https://codex.example/authorize' } })

  expect(await gateway.call('POST', '/gateway/api/model-proxy/codex/callback', { state: 'a'.repeat(24), code: 'one-time-code' }, native))
    .toMatchObject({ status: 409, body: { error: 'ChatGPT login state is not pending for this person' } })
  expect(await gateway.call('POST', '/gateway/api/model-proxy/codex/callback', { state: 'b'.repeat(32), code: 'one-time-code' }, native))
    .toMatchObject({ status: 202, body: { accepted: true } })
  expect(await gateway.call('GET', '/gateway/api/model-proxy/codex/status', undefined, native))
    .toMatchObject({ status: 200, body: { state: 'connected' } })
  expect(await gateway.call('GET', '/gateway/api/model-proxy/codex/status', undefined, native))
    .toMatchObject({ status: 200, body: { state: 'idle' } })
  expect(await gateway.call('DELETE', '/gateway/api/model-proxy/claude/session', undefined, native))
    .toMatchObject({ status: 200, body: { cancelled: true } })
  expect(await gateway.call('DELETE', '/gateway/api/model-proxy/codex/accounts/codex-carol%40example.com-plus.json', undefined, native))
    .toMatchObject({ status: 200, body: { removed: true } })
  expect(await gateway.call('DELETE', '/gateway/api/model-proxy/codex/accounts/%E0', undefined, native))
    .toMatchObject({ status: 400, body: { error: 'The OpenAI account id has a malformed escape' } })
  expect(await gateway.call('POST', '/gateway/api/model-proxy/gemini/connect', undefined, native)).toMatchObject({ status: 404 })

  const actions = readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(request => request.operation === 'model-proxy')
    .map(({ action, state: oauthState, code, account }) => ({ action, ...oauthState === undefined ? {} : { state: oauthState },
      ...code === undefined ? {} : { code }, ...account === undefined ? {} : { account } }))
  // A pending sign-in is answered again without a new proxy session; the callback reaches the proxy only with its own state.
  expect(actions).toEqual([
    { action: 'ensure' }, { action: 'codex-start' },
    { action: 'ensure' }, { action: 'claude-start' },
    { action: 'codex-callback', state: 'b'.repeat(32), code: 'one-time-code' },
    { action: 'codex-status', state: 'b'.repeat(32) },
    { action: 'claude-cancel', state: 'a'.repeat(24) },
    { action: 'codex-remove', account: 'codex-carol@example.com-plus.json' },
  ])
})

it('expires a pending ChatGPT sign-in for its callback and its status alike', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers() })
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-subscription-expiry-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const helper = onboardingHelper(state, 'http://127.0.0.1:10')
  onboardingRegistry(state, helper, 'http://127.0.0.1:9')
  const gateway = await serveGateway(state, gatewayFetch())
  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const cookie = session.setCookie!.split(';', 1)[0]!
  await gateway.call('POST', '/gateway/api/person', undefined, { cookie })
  const native = { cookie, 'x-dsh-superagent-native': session.body.nativeToken as string }

  expect(await gateway.call('POST', '/gateway/api/model-proxy/codex/connect', undefined, native)).toMatchObject({ status: 200 })
  vi.setSystemTime(Date.now() + 6 * 60_000)
  expect(await gateway.call('POST', '/gateway/api/model-proxy/codex/callback', { state: 'b'.repeat(32), code: 'late-code' }, native))
    .toMatchObject({ status: 410, body: { error: 'ChatGPT login expired' } })
  expect(await gateway.call('GET', '/gateway/api/model-proxy/codex/status', undefined, native))
    .toMatchObject({ status: 200, body: { state: 'idle' } })
  expect(await gateway.call('POST', '/gateway/api/model-proxy/codex/connect', undefined, native)).toMatchObject({ status: 200 })
  vi.setSystemTime(Date.now() + 6 * 60_000)
  expect(await gateway.call('GET', '/gateway/api/model-proxy/codex/status', undefined, native))
    .toMatchObject({ status: 200, body: { state: 'error', error: 'ChatGPT login expired' } })
  const actions = readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n')
    .map(line => (JSON.parse(line) as { action?: string }).action)
  expect(actions).not.toContain('codex-callback')
  expect(actions).not.toContain('codex-status')
})

it('adds connected proxy upstreams to a person\'s deployments on its own timer without a Desktop client', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-proxy-sync-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const deploymentState = join(state, 'widgets-state')
  const token = nativeToken(deploymentState)!
  const providers: Record<string, unknown> = {}
  let revision = 1
  let added: () => void
  const mutated = new Promise<void>(resolve => { added = resolve })
  const target = await listen((request, response) => {
    let raw = ''
    request.on('data', chunk => { raw += String(chunk) })
    request.on('end', () => {
      if (request.headers['x-dsh-superagent-native'] !== token) {
        response.writeHead(401).end('{}')
        return
      }
      const envelope = JSON.parse(raw) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } }
      const args = envelope.payload.args
      const value = (() => {
        switch (envelope.method) {
          case 'settings/describe':
            return { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers }, user: { providers }, revision }] }
          case 'settings/mutate':
            for (const op of args.ops as { op: string; path: string[]; value?: unknown }[]) {
              if (op.op === 'set') providers[op.path[1]!] = op.value
            }
            revision++
            added()
            return { revision }
          case 'credentials/set':
          case 'credentials/unset':
            return {}
          default:
            throw new Error(`Unexpected RPC ${envelope.method}`)
        }
      })()
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value } }))
    })
  })
  const helper = onboardingHelper(state, target.url)
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, organization: 'example-org', githubClientId: 'a'.repeat(20),
    onboarding: {
      command: [helper], gatewayUser: 'gateway-user', gatewayGroup: 'gateway-group',
      checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
      modelProxy: { binary: '/opt/cliproxyapi/cli-proxy-api', portRange: { start: 8317, end: 9316 } },
    },
    people: [{ login: 'member', deployments: [{ id: 'widgets', profile: 'superagent-widgets', repository: 'example-org/widgets',
      url: `${target.url}/`, stateDir: deploymentState, workspace: '/srv/work/widgets' }] }],
  }))
  await serveGateway(state, gatewayFetch(), 60_000)
  await mutated
  expect(providers.claude).toMatchObject({ baseURL: 'http://127.0.0.1:8317/v1' })
  const requests = readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  expect(requests).toContainEqual(expect.objectContaining({ action: 'deployment-key-create', login: 'member', id: 'widgets' }))
})

it('keys a deployment\'s metered Ticket with its budget through the root helper and a meter profile, and ends it with its spend', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-meter-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const deploymentState = join(state, 'widgets-state')
  const token = nativeToken(deploymentState)!
  const metered = 'a1'.repeat(16), direct = 'b2'.repeat(16)
  const limit = { inputTokens: 40_000_000, outputTokens: 2_000_001 }
  const proxied = { displayName: 'Claude', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_KEY',
    models: [{ id: 'claude-opus-5-5' }] }
  const providers: Record<string, unknown> = { 'claude-proxy': structuredClone(proxied),
    'one-nexus': { displayName: 'One Nexus', baseURL: 'https://onenexus.example/v1', apiKeyEnv: 'ONENEXUS_API_KEY' } }
  const credentials: Record<string, string> = {}
  let revision = 1
  // What the deployment's Tickets want, and the gateway's answer for each, as `GET meter` and `PUT meter/:ticket` serve them.
  let wants: Record<string, unknown>[] = []
  const answers: { ticket: string; answer: Record<string, unknown> }[] = []
  const target = await listen((request, response) => {
    let raw = ''
    request.on('data', chunk => { raw += String(chunk) })
    request.on('end', () => {
      const reply = (status: number, body: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      if (request.headers['x-dsh-superagent-native'] !== token) { reply(401, {}); return }
      const meter = /^\/orchestrator\/api\/meter(?:\/([0-9a-f]{32}))?$/.exec(request.url ?? '')
      if (meter && request.method === 'GET' && !meter[1]) { reply(200, { tickets: wants }); return }
      if (meter && request.method === 'PUT' && meter[1]) {
        answers.push({ ticket: meter[1], answer: JSON.parse(raw) as Record<string, unknown> })
        wants = wants.filter(want => want.ticket !== meter[1])
        reply(200, { accepted: true })
        return
      }
      const envelope = JSON.parse(raw) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } }
      const args = envelope.payload.args
      const value = (() => {
        switch (envelope.method) {
          case 'settings/describe':
            return { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers }, user: { providers }, revision }] }
          case 'settings/mutate':
            expect(args.expectedRevision).toBe(revision)
            for (const op of args.ops as { op: string; path: string[]; value?: unknown }[]) {
              if (op.op === 'set') providers[op.path[1]!] = op.value
              else delete providers[op.path[1]!]
            }
            return { revision: ++revision }
          case 'credentials/set':
            credentials[args.ref as string] = args.value as string
            return {}
          case 'credentials/unset':
            delete credentials[args.ref as string]
            return {}
          default:
            throw new Error(`Unexpected RPC ${envelope.method}`)
        }
      })()
      reply(200, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value } })
    })
  })
  const helper = onboardingHelper(state, target.url)
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, organization: 'example-org', githubClientId: 'a'.repeat(20),
    onboarding: {
      command: [helper], gatewayUser: 'gateway-user', gatewayGroup: 'gateway-group',
      checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
      modelProxy: { binary: '/opt/cliproxyapi/cli-proxy-api', portRange: { start: 8317, end: 9316 } },
    },
    people: [{ login: 'member', deployments: [{ id: 'widgets', profile: 'superagent-widgets', repository: 'example-org/widgets',
      url: `${target.url}/`, stateDir: deploymentState, workspace: '/srv/work/widgets' }] }],
  }))
  const meterRequests = () => readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(request => request.operation === 'model-proxy' && request.action !== 'status')
  await serveGateway(state, gatewayFetch(), 0, 0, 20)
  // A Ticket with no token limit (sonle5/nexus-compiler#482, ruling 6) asks with null sides, which the gateway passes on as they are.
  const unlimited = { inputTokens: null, outputTokens: null }
  wants = [{ ticket: metered, want: 'key', limit, provider: 'claude-proxy' },
    { ticket: direct, want: 'key', limit: unlimited, provider: 'one-nexus' }]
  await vi.waitFor(() => { expect(answers).toHaveLength(2) }, { timeout: 10_000 })

  // The key has the budget as its limits; the person's meter is set up on the first key.
  expect(meterRequests().map(({ action, ticket, limit }) => ({ action, ticket, limit }))).toEqual([
    { action: 'ticket-key-create', ticket: metered, limit }, { action: 'meter-ensure' },
    { action: 'ticket-key-create', ticket: metered, limit },
    { action: 'ticket-key-create', ticket: direct, limit: unlimited }, { action: 'ticket-key-revoke', ticket: direct }])
  expect(meterRequests().every(request => request.login === 'member')).toBe(true)
  // The Ticket's profile copies the Executor's proxied one and calls the meter with the Ticket's key, which reaches the
  // deployment only as a credential.
  const ref = `DSH_TICKET_KEY_${metered.toUpperCase()}`
  expect(answers[0]).toEqual({ ticket: metered, answer: { provider: `dsh-ticket-${metered}` } })
  expect(providers[`dsh-ticket-${metered}`]).toEqual({ ...proxied, displayName: 'Claude · Ticket a1a1a1a1', baseURL: 'http://127.0.0.1:8411/v1',
    apiKeyEnv: ref })
  expect(credentials).toEqual({ [ref]: `dsh-t-${metered}-private-meter-key-000000` })
  // A provider that calls its upstream directly cannot be metered: its key is revoked again and the Ticket hears why.
  expect(answers[1]).toEqual({ ticket: direct, answer: { error: 'Provider one-nexus does not call the model proxy, the only upstream of the Ticket meter' } })
  expect(providers).not.toHaveProperty(`dsh-ticket-${direct}`)

  // The spend so far is read while the key stays: nothing is revoked, and the Ticket keeps its profile.
  wants = [{ ticket: metered, want: 'usage' }]
  await vi.waitFor(() => { expect(answers).toHaveLength(3) }, { timeout: 10_000 })
  expect(meterRequests().slice(5).map(({ action, ticket }) => ({ action, ticket }))).toEqual([{ action: 'ticket-usage', ticket: metered }])
  expect(answers[2]).toEqual({ ticket: metered, answer: { usage: { ticket: metered, state: 'active', inputTokens: 1001, outputTokens: 44,
    requests: 2, limit, asOf: '2026-12-11T05:07:09Z' } } })
  expect(providers).toHaveProperty(`dsh-ticket-${metered}`)

  wants = [{ ticket: metered, want: 'end' }]
  await vi.waitFor(() => { expect(answers).toHaveLength(4) }, { timeout: 10_000 })
  // The key is revoked before its spend is read, so the spend cannot grow after the read.
  expect(meterRequests().slice(6).map(({ action, ticket }) => ({ action, ticket }))).toEqual([
    { action: 'ticket-key-revoke', ticket: metered }, { action: 'ticket-usage', ticket: metered }])
  expect(answers[3]).toEqual({ ticket: metered, answer: { usage: { ticket: metered, state: 'revoked', inputTokens: 1234, outputTokens: 56,
    requests: 3, models: [
      { model: 'claude-opus-5-5', inputTokens: 1200, outputTokens: 50, requests: 2, firstCallAt: '2026-12-11T04:01:02Z',
        lastCallAt: '2026-12-11T04:30:00Z' },
      { model: 'dsv41f', inputTokens: 34, outputTokens: 6, requests: 1, firstCallAt: '2026-12-11T05:00:00Z',
        lastCallAt: '2026-12-11T05:00:00Z' },
    ], limit, asOf: '2026-12-11T05:07:09Z' } } })
  expect(providers).not.toHaveProperty(`dsh-ticket-${metered}`)
  expect(credentials).toEqual({})
  expect(JSON.stringify(answers)).not.toContain('private-meter-key')
  expect(readFileSync(join(state, 'gateway.json'), 'utf8')).not.toContain('private-meter-key')
})

it('onboards a person and deployment without exposing another person’s registry', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-onboard-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const tokenDir = join(state, 'gateway-tokens')
  const deploymentToken = nativeToken(tokenDir)!
  const seen: { path?: string; native?: string }[] = []
  const savedSettings: { revision: number; value: { enabled: boolean; config: Record<string, unknown> } }[] = []
  const savedPolicy: unknown[] = []
  const target = await listen((request, response) => {
    const native = request.headers['x-dsh-superagent-native']
    seen.push({ path: request.url, native: typeof native === 'string' ? native : native?.[0] })
    if (request.method === 'GET' && request.url === '/orchestrator/api/settings') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        sources: [{ id: 'github', revision: 7, value: { enabled: true, config: {
          repository: 'example-org/old', cli: '/old/gh-agent', observeIssues: true,
        } } }],
        blocks: { policy: { revision: 3, value: { rules: [], sources: {} } } },
      }))
      return
    }
    if (request.method === 'PUT' && request.url === '/orchestrator/api/settings/policy') {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        savedPolicy.push(JSON.parse(body))
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ revision: 4, restarting: false }))
      })
      return
    }
    if (request.method === 'PUT' && request.url === '/orchestrator/api/settings/source:github') {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        savedSettings.push(JSON.parse(body))
        response.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ saved: true, revision: 8, restarting: true }))
      })
      return
    }
    if (request.url !== '/orchestrator/api/state' || request.headers['x-dsh-superagent-native'] !== deploymentToken) {
      response.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    response.writeHead(200).end(JSON.stringify({ setup: { problem: null }, health: { runtime: { state: 'ready', detail: '' } } }))
  })
  const targetWss = new WebSocketServer({ noServer: true, perMessageDeflate: false })
  cleanup.push(() => new Promise<void>(resolve => targetWss.close(() => resolve())))
  target.server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/orchestrator/native/remote.mux' || request.headers['x-dsh-superagent-native'] !== deploymentToken) {
      socket.destroy()
      return
    }
    targetWss.handleUpgrade(request, socket, head, client => {
      client.on('message', data => client.send(`echo:${data.toString()}`))
    })
  })
  const helper = onboardingHelper(state, target.url)
  onboardingRegistry(state, helper, 'http://127.0.0.1:9')
  const gateway = await serveGateway(state, gatewayFetch(true, 'member', {
    'agent-github-token-1234': { login: 'widgets-agent', push: true },
  }))

  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const gatewayToken = session.body.nativeToken as string
  const cookie = session.setCookie?.split(';', 1)[0]

  expect(await gateway.call('GET', '/gateway/api/fleet', undefined, { cookie: cookie! })).toMatchObject({
    status: 200, body: { login: 'member', person: false, deployments: [] },
  })
  expect(await gateway.call('GET', '/gateway/api/deployment/legacy/state', undefined, { cookie: cookie! }))
    .toMatchObject({ status: 404, body: { error: 'Deployment not found: legacy' } })

  const person = await gateway.call('POST', '/gateway/api/person', undefined, { cookie: cookie! })
  expect(person).toMatchObject({ status: 201, body: { login: 'member', user: 'dsh-member', created: true } })
  expect(await gateway.call('POST', '/gateway/api/person', undefined, { cookie: cookie! }))
    .toMatchObject({ status: 200, body: { login: 'member', created: false } })
  const deployment = await gateway.call('POST', '/gateway/api/deployment', {
    id: 'widgets', repository: 'example-org/widgets',
  }, { cookie: cookie! })
  expect(deployment).toMatchObject({ status: 201, body: {
    login: 'member',
    deployment: { id: 'widgets', profile: 'superagent-widgets', repository: 'example-org/widgets' },
  } })
  expect(deployment.body).not.toHaveProperty('tokenDir')
  expect(JSON.stringify(deployment.body)).not.toContain('agent-github-token-1234')
  const saved = JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8')) as {
    people: { login: string; deployments: { id: string; tokenDir: string }[] }[]
  }
  expect(saved.people).toEqual([expect.objectContaining({ login: 'member' })])
  expect(saved.people[0]?.deployments[0]).toMatchObject({ id: 'widgets', tokenDir })

  expect(await gateway.call('POST', '/gateway/api/deployment/widgets/lifecycle', { action: 'stop' }))
    .toMatchObject({ status: 401, body: { error: 'Gateway sign-in required' } })
  expect(await gateway.call('POST', '/gateway/api/deployment/widgets/lifecycle', { action: 'explode' }, { cookie: cookie! }))
    .toMatchObject({ status: 400 })
  const lifecycle = await Promise.all([
    gateway.call('POST', '/gateway/api/deployment/widgets/lifecycle', { action: 'restart' }, { cookie: cookie! }),
    gateway.call('POST', '/gateway/api/deployment/widgets/lifecycle', { action: 'restart' }, { cookie: cookie! }),
  ])
  expect(lifecycle.map(result => result.status).sort()).toEqual([200, 409])
  const completed = lifecycle.find(result => result.status === 200)!
  expect(completed.body).toMatchObject({ id: 'widgets', action: 'restart', state: 'active' })
  expect(completed.body.output).toContain('Authorization: Bearer [redacted]')
  expect(JSON.stringify(completed.body)).not.toContain(PRIVATE_CONTROL_VALUE)
  expect(await gateway.call('GET', '/gateway/api/deployment/widgets/status', undefined, { cookie: cookie! }))
    .toMatchObject({ status: 200, body: { id: 'widgets', state: 'inactive' } })
  const logs = await gateway.call('GET', '/gateway/api/deployment/widgets/logs?lines=80', undefined, { cookie: cookie! })
  expect(logs).toMatchObject({ status: 200, body: { id: 'widgets', state: 'inactive' } })
  expect(logs.body.tail).toContain('last line')
  expect(logs.body.tail).toContain('Authorization: Bearer [redacted]')
  expect(logs.body.tail).toContain('token=[redacted]')
  expect(JSON.stringify(logs.body)).not.toContain(PRIVATE_LOG_VALUE)
  expect(JSON.stringify(logs.body)).not.toContain(PRIVATE_QUERY_VALUE)

  const auditPath = join(state, 'audit.jsonl')
  expect(statSync(auditPath).mode & 0o777).toBe(0o600)
  const audit = readFileSync(auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  expect(audit).toEqual([
    expect.objectContaining({ phase: 'attempt', login: 'member', deployment: 'widgets', action: 'restart' }),
    expect.objectContaining({ phase: 'result', login: 'member', deployment: 'widgets', action: 'restart', outcome: 'succeeded' }),
  ])
  expect(JSON.stringify(audit)).not.toContain(PRIVATE_CONTROL_VALUE)

  expect(await gateway.call('GET', '/gateway/api/fleet', undefined, { cookie: cookie! })).toMatchObject({
    status: 200, body: { login: 'member', person: true, deployments: [
      { id: 'widgets', profile: 'superagent-widgets', repository: 'example-org/widgets',
        capabilities: ['lifecycle', 'logs'] },
    ] },
  })
  expect(await gateway.call('GET', '/gateway/api/deployment/widgets/state', undefined, { cookie: cookie! }))
    .toMatchObject({ status: 200, body: { health: { runtime: { state: 'ready' } } } })
  expect(seen).toEqual([{ path: '/orchestrator/api/state', native: deploymentToken }])
  expect(await gateway.call('GET', '/gateway/api/deployment/legacy/state', undefined, { cookie: cookie! }))
    .toMatchObject({ status: 404, body: { error: 'Deployment not found: legacy' } })
  expect(await gateway.call('POST', '/gateway/api/deployment', {
    id: 'widgets', repository: 'example-org/widgets',
  }, { cookie: cookie! })).toMatchObject({ status: 409, body: { error: 'Deployment id already exists: widgets' } })
  expect(JSON.stringify(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8')))).not.toContain('agent-github-token')

  const credentials = await gateway.call('POST', '/gateway/api/deployment/widgets/credentials', {
    githubToken: 'agent-github-token-1234',
  }, { cookie: cookie! })
  expect(credentials).toMatchObject({ status: 200, body: { saved: true, revision: 8, restarting: true } })
  expect(credentials.body).not.toHaveProperty('githubToken')
  expect(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8')).people[0].deployments[0])
    .toMatchObject({ id: 'widgets', agentLogin: 'widgets-agent' })
  expect(savedSettings).toEqual([{ revision: 7, value: {
    enabled: true,
    config: {
      repository: 'example-org/widgets', cli: join(state, 'agent-widgets'), observeIssues: true,
    },
  } }])
  expect(savedPolicy).toEqual([{ revision: 3, value: { rules: [], sources: { github: { allowed: [{ id: 'member' }] } } } }])
  const helperRequests = readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as {
    operation: string; githubToken?: string
  })
  expect(helperRequests.at(-1)).toMatchObject({
    operation: 'credentials', login: 'member', id: 'widgets', githubToken: 'agent-github-token-1234',
  })
  expect(JSON.stringify(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8')))).not.toContain('agent-github-token')

  const socket = new WebSocket(`${gateway.url.replace('http:', 'ws:')}/gateway/native/widgets/remote.mux`, {
    headers: { 'x-dsh-superagent-native': gatewayToken },
  })
  cleanup.push(() => socket.terminate())
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  socket.send('hello')
  await expect(new Promise<string>(resolve => socket.once('message', data => resolve(data.toString()))))
    .resolves.toBe('echo:hello')

  const otherGateway = await serveGateway(state, gatewayFetch(true, 'other-member'))
  await otherGateway.call('POST', '/gateway/api/device')
  const otherSession = await otherGateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const otherCookie = otherSession.setCookie?.split(';', 1)[0]
  expect(await otherGateway.call('POST', '/gateway/api/deployment/widgets/lifecycle', { action: 'stop' },
    { cookie: otherCookie! })).toMatchObject({ status: 404, body: { error: 'Deployment not found: widgets' } })
  expect(await gateway.call('GET', '/gateway/api/deployment/widgets/logs?lines=81', undefined, { cookie: cookie! }))
    .toMatchObject({ status: 400 })

  expect(await otherGateway.call('DELETE', '/gateway/api/deployment/widgets', undefined, { cookie: otherCookie! }))
    .toMatchObject({ status: 404, body: { error: 'Deployment not found: widgets' } })
  expect(await gateway.call('DELETE', '/gateway/api/deployment/widgets', undefined, { cookie: cookie! })).toMatchObject({
    status: 200,
    body: { id: 'widgets', removed: true, archive: '/var/lib/dsh-superagent/people/member/deployments/.removed/widgets' },
  })
  expect(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8')).people).toEqual([{ login: 'member', deployments: [] }])
  expect(await gateway.call('GET', '/gateway/api/fleet', undefined, { cookie: cookie! }))
    .toMatchObject({ status: 200, body: { login: 'member', person: true, deployments: [] } })
  expect(await gateway.call('DELETE', '/gateway/api/deployment/widgets', undefined, { cookie: cookie! }))
    .toMatchObject({ status: 404 })
  expect(readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).at(-1))
    .toMatchObject({ operation: 'deployment-remove', login: 'member', id: 'widgets' })
  expect(readFileSync(auditPath, 'utf8').trim().split('\n').slice(-2).map(line => JSON.parse(line))).toEqual([
    expect.objectContaining({ phase: 'attempt', deployment: 'widgets', action: 'remove' }),
    expect.objectContaining({ phase: 'result', deployment: 'widgets', action: 'remove', outcome: 'succeeded' }),
  ])
  const removedSocket = new WebSocket(`${gateway.url.replace('http:', 'ws:')}/gateway/native/widgets/remote.mux`, {
    headers: { 'x-dsh-superagent-native': gatewayToken },
  })
  cleanup.push(() => removedSocket.terminate())
  await expect(new Promise<void>((resolve, reject) => {
    removedSocket.once('open', resolve)
    removedSocket.once('error', reject)
  })).rejects.toThrow()
})

it('lets each person deploy on a shared repository with a separate agent account that can push', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-shared-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const helper = onboardingHelper(state, 'http://127.0.0.1:10')
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, organization: 'example-org', githubClientId: 'a'.repeat(20),
    onboarding: { command: [helper], gatewayUser: 'gateway-user', gatewayGroup: 'gateway-group',
      checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent' },
    people: [{ login: 'other-owner', deployments: [{ id: 'other-widgets', profile: 'superagent-other-widgets',
      repository: 'example-org/widgets', url: 'http://127.0.0.1:9', stateDir: join(state, 'other-state'),
      workspace: '/srv/work/other', agentLogin: 'other-agent' }] }],
  }))
  const gateway = await serveGateway(state, gatewayFetch(true, 'member', {
    'own-account-token-0000000': { login: 'Member', push: true },
    'other-agent-token-00000000': { login: 'other-agent', push: true },
    'read-only-token-0000000000': { login: 'widgets-agent', push: false },
  }))
  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const cookie = session.setCookie!.split(';', 1)[0]!
  expect(await gateway.call('POST', '/gateway/api/deployment', { id: 'widgets', repository: 'example-org/widgets' }, { cookie }))
    .toMatchObject({ status: 201, body: { deployment: { id: 'widgets', repository: 'example-org/widgets' } } })

  const save = (githubToken: string) => gateway.call('POST', '/gateway/api/deployment/widgets/credentials', { githubToken }, { cookie })
  expect(await save('own-account-token-0000000')).toMatchObject({ status: 400,
    body: { error: 'The token signs in to your own account Member, and example-org/widgets is shared; use a separate agent GitHub account' } })
  expect(await save('other-agent-token-00000000')).toMatchObject({ status: 400,
    body: { error: 'other-agent is already the agent of deployment other-widgets on example-org/widgets; use a separate agent GitHub account' } })
  expect(await save('read-only-token-0000000000')).toMatchObject({ status: 400,
    body: { error: 'widgets-agent cannot push to example-org/widgets; invite widgets-agent as a collaborator with write access and accept the invitation as widgets-agent' } })
  const requests = readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { operation: string })
  expect(requests.map(request => request.operation)).not.toContain('credentials')
})

it('routes the person\'s clusters to the helper and never answers with the minter token', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-clusters-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const helper = onboardingHelper(state, 'http://127.0.0.1:10')
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, organization: 'example-org', githubClientId: 'a'.repeat(20), people: [],
    onboarding: { command: [helper], gatewayUser: 'gateway-user', gatewayGroup: 'gateway-group',
      checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent', clusters: { publicAddress: '203.0.113.7' } },
  }))
  const gateway = await serveGateway(state, gatewayFetch())
  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const cookie = session.setCookie!.split(';', 1)[0]!
  expect(await gateway.call('POST', '/gateway/api/deployment', { id: 'widgets', repository: 'example-org/widgets' }, { cookie }))
    .toMatchObject({ status: 201 })
  const minterToken = 'minter-token-fixture-0123456789'
  const form = { name: 'mi355x-a', chips: ['mi355x'], caData: 'Q0E=', minterToken,
    route: { host: 'bastion.example.com', user: 'ops', apiHostPort: '10.0.0.10:6443' } }
  const base = '/gateway/api/deployment/widgets/clusters'

  const connected = await gateway.call('POST', base, form, { cookie })
  expect(connected).toMatchObject({ status: 200, body: { name: 'mi355x-a', state: 'connected', authorizedKey: 'restrict ssh-ed25519 AAAAfixture' } })
  expect(await gateway.call('POST', base, { ...form, script: 'id' }, { cookie })).toMatchObject({ status: 400 })
  expect(await gateway.call('POST', base, { ...form, name: '../etc' }, { cookie })).toMatchObject({ status: 400 })
  const listed = await gateway.call('GET', base, undefined, { cookie })
  // The list carries each tunnel unit's reading and, for a changed host key, the fingerprint ssh was shown.
  expect(listed).toMatchObject({ status: 200, body: { clusters: [{ name: 'a', state: 'connected' }, { name: 'b',
    state: 'host-key-changed', tunnel: { systemd: 'activating (auto-restart)', restarts: 170, lastError: 'Host key verification failed.' },
    hostKeyFingerprint: `SHA256:${'K'.repeat(43)}` }] } })
  const status = await gateway.call('GET', `${base}/mi355x-a/status`, undefined, { cookie })
  const renewed = await gateway.call('POST', `${base}/mi355x-a/renew`, undefined, { cookie })
  const removed = await gateway.call('DELETE', `${base}/mi355x-a`, undefined, { cookie })
  expect(status).toMatchObject({ status: 200, body: { name: 'mi355x-a', expiresAt: '2099-01-01T00:00:00Z' } })
  expect(renewed).toMatchObject({ status: 200, body: { renewed: ['mi355x-a'] } })
  expect(removed).toMatchObject({ status: 200, body: { name: 'mi355x-a', removed: true } })
  expect(await gateway.call('GET', '/gateway/api/deployment/other/clusters', undefined, { cookie })).toMatchObject({ status: 404 })
  for (const response of [connected, listed, status, renewed, removed]) {
    expect(JSON.stringify(response.body)).not.toMatch(/minter|leaked|Q0E=/)
  }
  const requests = readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>).filter(request => request.operation === 'cluster')
  expect(requests.map(request => request.action)).toEqual(['connect', 'status', 'status', 'renew', 'remove'])
  expect(requests[0]).toMatchObject({ login: 'member', minterToken, clusters: { publicAddress: '203.0.113.7' } })
  expect(requests.slice(1).every(request => !('minterToken' in request))).toBe(true)
})

it('connects an agent account through a repo-scoped device flow, accepting its invitation after the identity refusals', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-agent-device-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  nativeToken(join(state, 'gateway-tokens'))
  const target = await listen((request, response) => {
    request.resume()
    request.on('end', () => {
      const body = request.method === 'GET' && request.url === '/orchestrator/api/settings'
        ? { sources: [{ id: 'github', revision: 1, value: { enabled: true, config: {} } }],
            blocks: { policy: { revision: 1, value: { rules: [], sources: {} } } } }
        : { saved: true, revision: 2, restarting: true }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    })
  })
  const helper = onboardingHelper(state, target.url)
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, organization: 'example-org', githubClientId: 'a'.repeat(20),
    onboarding: { command: [helper], gatewayUser: 'gateway-user', gatewayGroup: 'gateway-group',
      checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent' },
    people: [{ login: 'other-owner', deployments: [{ id: 'other-widgets', profile: 'superagent-other-widgets',
      repository: 'example-org/widgets', url: 'http://127.0.0.1:9', stateDir: join(state, 'other-state'),
      workspace: '/srv/work/other', agentLogin: 'other-agent' }] }],
  }))
  const agents: Record<string, AgentAccount> = {
    'own-account-token-0000000': { login: 'Member', push: true, invitation: 'example-org/widgets' },
    'other-agent-token-00000000': { login: 'other-agent', push: false, invitation: 'example-org/widgets' },
    'read-only-token-0000000000': { login: 'unrelated-agent', push: false },
    'invited-agent-token-000000': { login: 'widgets-agent', push: false, invitation: 'Example-Org/Widgets' },
  }
  const fetcher = gatewayFetch(true, 'member', agents, [], {
    pending: { error: 'authorization_pending' },
    slow: { error: 'slow_down' },
    own: { access_token: 'own-account-token-0000000' },
    other: { access_token: 'other-agent-token-00000000' },
    'read-only': { access_token: 'read-only-token-0000000000' },
    invited: { access_token: 'invited-agent-token-000000' },
  })
  const gateway = await serveGateway(state, fetcher)
  await gateway.call('POST', '/gateway/api/device')
  const cookie = (await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })).setCookie!.split(';', 1)[0]!
  await gateway.call('POST', '/gateway/api/deployment', { id: 'widgets', repository: 'example-org/widgets' }, { cookie })

  expect(await gateway.call('POST', '/gateway/api/deployment/missing/agent-device', undefined, { cookie }))
    .toMatchObject({ status: 404 })
  expect(await gateway.call('POST', '/gateway/api/deployment/widgets/agent-device', undefined, { cookie }))
    .toMatchObject({ status: 200, body: { device_code: 'device-code', user_code: 'USER-1' } })
  const deviceRequests = fetcher.mock.calls.filter(([url]) => url === DEVICE_URL).map(([, init]) => JSON.parse(String(init?.body)))
  expect(deviceRequests.at(-1)).toEqual({ client_id: 'a'.repeat(20), scope: 'repo' })

  const poll = (deviceCode: string) => gateway.call('POST', '/gateway/api/deployment/widgets/agent-session', { device_code: deviceCode }, { cookie })
  expect(await poll('pending')).toMatchObject({ status: 202, body: { status: 'authorization_pending' } })
  expect(await poll('slow')).toMatchObject({ status: 429, body: { status: 'slow_down' } })
  expect(await poll('own')).toMatchObject({ status: 400,
    body: { error: 'The token signs in to your own account Member, and example-org/widgets is shared; use a separate agent GitHub account' } })
  expect(await poll('other')).toMatchObject({ status: 400,
    body: { error: 'other-agent is already the agent of deployment other-widgets on example-org/widgets; use a separate agent GitHub account' } })
  expect(await poll('read-only')).toMatchObject({ status: 400,
    body: { error: 'unrelated-agent cannot push to example-org/widgets; invite unrelated-agent as a collaborator with write access and accept the invitation as unrelated-agent' } })
  // Refused accounts keep their invitations.
  expect(agents['own-account-token-0000000']!.invitation).toBe('example-org/widgets')
  expect(agents['other-agent-token-00000000']!.invitation).toBe('example-org/widgets')
  const before = readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { operation: string })
  expect(before.map(request => request.operation)).not.toContain('credentials')

  const linked = await poll('invited')
  expect(linked).toMatchObject({ status: 200, body: { saved: true, agentLogin: 'widgets-agent' } })
  expect(JSON.stringify(linked.body)).not.toContain('invited-agent-token')
  expect(agents['invited-agent-token-000000']).toMatchObject({ push: true, invitation: undefined })
  const helperRequests = readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as { operation: string; githubToken?: string })
  expect(helperRequests.at(-1)).toMatchObject({ operation: 'credentials', id: 'widgets', githubToken: 'invited-agent-token-000000' })
  expect(JSON.stringify(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8')))).not.toContain('invited-agent-token')
  expect(await gateway.call('GET', '/gateway/api/fleet', undefined, { cookie })).toMatchObject({
    status: 200, body: { deployments: [{ id: 'widgets', agentLogin: 'widgets-agent' }] },
  })
})

it('renews an expiring agent token with its stored refresh token and forgets refresh state a PAT or GitHub replaces', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  cleanup.push(() => { vi.useRealTimers() })
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-agent-refresh-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  nativeToken(join(state, 'gateway-tokens'))
  const target = await listen((request, response) => {
    request.resume()
    request.on('end', () => {
      const body = request.method === 'GET' && request.url === '/orchestrator/api/settings'
        ? { sources: [{ id: 'github', revision: 1, value: { enabled: true, config: {} } }] }
        : { saved: true, revision: 2, restarting: true }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    })
  })
  const helper = onboardingHelper(state, target.url)
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, organization: 'example-org', githubClientId: 'a'.repeat(20), people: [],
    onboarding: { command: [helper], gatewayUser: 'gateway-user', gatewayGroup: 'gateway-group',
      checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent' },
  }))
  const agents: Record<string, AgentAccount> = {
    'first-agent-token-00000000': { login: 'widgets-agent', push: true },
    'renewed-agent-token-000000': { login: 'widgets-agent', push: true },
    'pasted-agent-token-0000000': { login: 'widgets-agent', push: true },
  }
  const fetcher = gatewayFetch(true, 'member', agents, [], {
    first: { access_token: 'first-agent-token-00000000', expires_in: 28800, refresh_token: 'ghr_first-refresh', refresh_token_expires_in: 15811200 },
  }, {
    'ghr_first-refresh': { access_token: 'renewed-agent-token-000000', expires_in: 28800, refresh_token: 'ghr_second-refresh', refresh_token_expires_in: 15811200 },
  })
  const minute = 60_000
  const gateway = await serveGateway(state, fetcher, 0, 10 * minute)
  await gateway.call('POST', '/gateway/api/device')
  const cookie = (await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })).setCookie!.split(';', 1)[0]!
  await gateway.call('POST', '/gateway/api/deployment', { id: 'widgets', repository: 'example-org/widgets' }, { cookie })
  const poll = (deviceCode: string) => gateway.call('POST', '/gateway/api/deployment/widgets/agent-session', { device_code: deviceCode }, { cookie })
  const linked = await poll('first')
  expect(linked).toMatchObject({ status: 200, body: { agentLogin: 'widgets-agent' } })
  expect(JSON.stringify(linked.body)).not.toContain('ghr_first-refresh')
  expect(JSON.stringify(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8')))).not.toContain('ghr_first-refresh')
  const tokensPath = join(state, 'agent-tokens.json')
  expect(statSync(tokensPath).mode & 0o777).toBe(0o600)
  const stored = () => JSON.parse(readFileSync(tokensPath, 'utf8')) as { refreshToken: string; expiresAt: number }[]
  expect(stored()).toEqual([{ login: 'member', deploymentId: 'widgets', agentLogin: 'widgets-agent',
    refreshToken: 'ghr_first-refresh', expiresAt: Date.now() + 28800 * 1000, refreshExpiresAt: Date.now() + 15811200 * 1000 }])
  const credentialTokens = () => readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as { operation: string; githubToken?: string })
    .filter(request => request.operation === 'credentials').map(request => request.githubToken)
  const refreshRequests = () => fetcher.mock.calls.filter(([url, init]) => url === TOKEN_URL && String(init?.body).includes('refresh_token'))

  // A token that expires later than three check intervals from now stays.
  await vi.advanceTimersByTimeAsync(10 * minute)
  expect(refreshRequests()).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(28800 * 1000 - 40 * minute)
  await vi.waitFor(() => { expect(credentialTokens().at(-1)).toBe('renewed-agent-token-000000') })
  expect(JSON.parse(String(refreshRequests()[0]![1]?.body))).toEqual({
    client_id: 'a'.repeat(20), grant_type: 'refresh_token', refresh_token: 'ghr_first-refresh',
  })
  expect(stored()).toMatchObject([{ refreshToken: 'ghr_second-refresh' }])
  expect(stored()[0]!.expiresAt).toBeGreaterThan(Date.now() + 28000 * 1000)

  // GitHub refuses the rotated refresh token here, so only a reconnect can replace it.
  await vi.advanceTimersByTimeAsync(28800 * 1000)
  await vi.waitFor(() => { expect(stored()).toEqual([]) })
  expect(refreshRequests()).toHaveLength(2)

  expect(await poll('first')).toMatchObject({ status: 200 })
  expect(stored()).toHaveLength(1)
  expect(await gateway.call('POST', '/gateway/api/deployment/widgets/credentials', { githubToken: 'pasted-agent-token-0000000' }, { cookie }))
    .toMatchObject({ status: 200, body: { agentLogin: 'widgets-agent' } })
  expect(stored()).toEqual([])
})

it('keeps the grant of a reconnect that lands while a renewal is waiting for GitHub', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  cleanup.push(() => { vi.useRealTimers() })
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-agent-refresh-race-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  nativeToken(join(state, 'gateway-tokens'))
  const target = await listen((request, response) => {
    request.resume()
    request.on('end', () => {
      const body = request.method === 'GET' && request.url === '/orchestrator/api/settings'
        ? { sources: [{ id: 'github', revision: 1, value: { enabled: true, config: {} } }] }
        : { saved: true, revision: 2, restarting: true }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    })
  })
  const helper = onboardingHelper(state, target.url)
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, organization: 'example-org', githubClientId: 'a'.repeat(20), people: [],
    onboarding: { command: [helper], gatewayUser: 'gateway-user', gatewayGroup: 'gateway-group',
      checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent' },
  }))
  const agent = { login: 'widgets-agent', push: true }
  const grant = (name: string) => ({ access_token: `${name}-agent-token-000000000`, expires_in: 600, refresh_token: `ghr_${name}-refresh` })
  const github = gatewayFetch(true, 'member', {
    'first-agent-token-000000000': agent, 'second-agent-token-000000000': agent,
    'third-agent-token-000000000': agent, 'rotated-agent-token-000000000': agent,
  }, [], { first: grant('first'), second: grant('second'), third: grant('third') }, { 'ghr_second-refresh': grant('rotated') })
  // Each refresh exchange waits until the test releases it, as a slow GitHub answer would.
  const pending: (() => void)[] = []
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === TOKEN_URL && String(init?.body).includes('refresh_token')) await new Promise<void>(release => { pending.push(release) })
    return github(url, init)
  })
  const minute = 60_000
  const gateway = await serveGateway(state, fetcher, 0, 10 * minute)
  await gateway.call('POST', '/gateway/api/device')
  const cookie = (await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })).setCookie!.split(';', 1)[0]!
  await gateway.call('POST', '/gateway/api/deployment', { id: 'widgets', repository: 'example-org/widgets' }, { cookie })
  const poll = (deviceCode: string) => gateway.call('POST', '/gateway/api/deployment/widgets/agent-session', { device_code: deviceCode }, { cookie })
  const stored = () => JSON.parse(readFileSync(join(state, 'agent-tokens.json'), 'utf8')) as { refreshToken: string }[]
  const credentialTokens = () => readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as { operation: string; githubToken?: string })
    .filter(request => request.operation === 'credentials').map(request => request.githubToken)
  const race = async (reconnect: string) => {
    await vi.advanceTimersByTimeAsync(10 * minute)
    await vi.waitFor(() => { expect(pending).toHaveLength(1) })
    expect(await poll(reconnect)).toMatchObject({ status: 200 })
    pending.shift()!()
    await vi.waitFor(() => { expect(github.mock.calls.filter(([url]) => url === TOKEN_URL)).toHaveLength(reconnect === 'second' ? 3 : 5) })
    await vi.advanceTimersByTimeAsync(0)
  }

  expect(await poll('first')).toMatchObject({ status: 200 })
  // GitHub refuses the refresh token the renewal read, after a reconnect stored a new one.
  await race('second')
  expect(stored()).toMatchObject([{ refreshToken: 'ghr_second-refresh' }])
  expect(credentialTokens().at(-1)).toBe('second-agent-token-000000000')
  // GitHub renews the token the renewal read, after a reconnect stored a new one.
  await race('third')
  expect(stored()).toMatchObject([{ refreshToken: 'ghr_third-refresh' }])
  expect(credentialTokens().at(-1)).toBe('third-agent-token-000000000')
})

it('restarts a deployment that waits for setup when a reconnected agent token leaves its settings unchanged', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-reconnect-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  nativeToken(join(state, 'gateway-tokens'))
  let configured = false
  let failing = false
  const checks: string[] = []
  const target = await listen((request, response) => {
    request.resume()
    request.on('end', () => {
      const reply = (status: number, body: object) =>
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      if (request.method === 'GET' && request.url === '/orchestrator/api/settings') {
        reply(200, { sources: [{ id: 'github', revision: 1, value: { enabled: true, config: {} } }],
          blocks: { policy: { revision: 1, value: { rules: [], sources: { github: { allowed: [{ id: 'member' }] } } } } } })
      } else if (request.method === 'PUT' && request.url === '/orchestrator/api/settings/source:github') {
        reply(200, { saved: true, revision: 1, restarting: false })
      } else if (request.method === 'POST' && request.url === '/orchestrator/api/setup/check') {
        checks.push(failing ? 'failed' : configured ? 'complete' : 'restart')
        if (failing) reply(500, { error: 'Setup check failed' })
        else if (configured) reply(400, { error: 'Setup is complete', code: 'setupComplete' })
        else reply(200, { restarting: true })
      } else reply(404, { error: 'not found' })
    })
  })
  const helper = onboardingHelper(state, target.url)
  onboardingRegistry(state, helper, 'http://127.0.0.1:9')
  const gateway = await serveGateway(state, gatewayFetch(true, 'member', {
    'agent-github-token-1234': { login: 'widgets-agent', push: true },
  }))
  await gateway.call('POST', '/gateway/api/device')
  const cookie = (await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })).setCookie!.split(';', 1)[0]!
  await gateway.call('POST', '/gateway/api/deployment', { id: 'widgets', repository: 'example-org/widgets' }, { cookie })
  const save = () => gateway.call('POST', '/gateway/api/deployment/widgets/credentials', { githubToken: 'agent-github-token-1234' },
    { cookie })

  // The token file changed but the GitHub Source did not, so only a setup check restarts a deployment waiting for setup.
  expect(await save()).toMatchObject({ status: 200, body: { saved: true, restarting: true } })
  // A deployment whose setup is complete keeps running.
  configured = true
  expect(await save()).toMatchObject({ status: 200, body: { saved: true, restarting: false } })
  // A failed check does not fail a save that succeeded; the restart is requested but unconfirmed.
  failing = true
  expect(await save()).toMatchObject({ status: 200, body: { saved: true, restarting: true } })
  expect(checks).toEqual(['restart', 'complete', 'failed'])
})

it('lets one person run several deployments on a repository, each with its own agent account', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-several-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  const helper = onboardingHelper(state, 'http://127.0.0.1:10')
  onboardingRegistry(state, helper, 'http://127.0.0.1:9')
  const gateway = await serveGateway(state, gatewayFetch(true, 'member', {
    'own-account-token-0000000': { login: 'member', push: true },
    'reviewer-agent-token-0000': { login: 'reviewer-agent', push: true },
    'compiler-agent-token-0000': { login: 'compiler-agent', push: true },
  }))
  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const cookie = session.setCookie!.split(';', 1)[0]!
  await gateway.call('POST', '/gateway/api/person', undefined, { cookie })
  for (const id of ['widgets', 'widgets-compiler']) {
    expect(await gateway.call('POST', '/gateway/api/deployment', { id, repository: 'example-org/widgets' }, { cookie }))
      .toMatchObject({ status: 201, body: { deployment: { id, repository: 'example-org/widgets' } } })
  }
  const save = (id: string, githubToken: string) => gateway.call('POST', `/gateway/api/deployment/${id}/credentials`,
    { githubToken }, { cookie })
  // A verified account is recorded before the deployment's own settings are written; no deployment runs here.
  await save('widgets', 'reviewer-agent-token-0000')
  expect(await save('widgets-compiler', 'reviewer-agent-token-0000')).toMatchObject({ status: 400,
    body: { error: 'reviewer-agent is already the agent of deployment widgets on example-org/widgets; use a separate agent GitHub account' } })
  expect(await save('widgets-compiler', 'own-account-token-0000000')).toMatchObject({ status: 400,
    body: { error: 'The token signs in to your own account member, and example-org/widgets is shared; use a separate agent GitHub account' } })
  await save('widgets-compiler', 'compiler-agent-token-0000')
  expect(JSON.parse(readFileSync(join(state, 'gateway.json'), 'utf8')).people[0].deployments
    .map((deployment: { id: string; agentLogin?: string }) => [deployment.id, deployment.agentLogin]))
    .toEqual([['widgets', 'reviewer-agent'], ['widgets-compiler', 'compiler-agent']])
})

it('writes a reconnected agent token for every deployment of that agent the token can push to', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-gateway-shared-agent-'))
  cleanup.push(() => rmSync(state, { recursive: true, force: true }))
  nativeToken(join(state, 'gateway-tokens'))
  const ids = ['widgets', 'widgets-gears', 'widgets-compiler', 'widgets-unconnected']
  const checks: string[] = []
  const urls: Record<string, string> = {}
  for (const id of ids) {
    urls[id] = (await listen((request, response) => {
      request.resume()
      request.on('end', () => {
        const reply = (body: object) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
        if (request.method === 'GET' && request.url === '/orchestrator/api/settings') {
          reply({ sources: [{ id: 'github', revision: 1, value: { enabled: true, config: {} } }] })
        } else if (request.method === 'PUT' && request.url === '/orchestrator/api/settings/source:github') {
          reply({ saved: true, revision: 1, restarting: false })
        } else if (request.method === 'POST' && request.url === '/orchestrator/api/setup/check') {
          checks.push(id)
          reply({ restarting: true })
        } else response.writeHead(404).end()
      })
    })).url
  }
  const helper = onboardingHelper(state, urls.widgets!, urls)
  onboardingRegistry(state, helper, 'http://127.0.0.1:9')
  const gateway = await serveGateway(state, gatewayFetch(true, 'member', {
    'superagent-token-old-0000': { login: 'superagent', push: true },
    'superagent-token-new-0000': { login: 'superagent', push: true },
    'superagent-token-scoped-0': { login: 'superagent', push: true, repositories: ['example-org/widgets'] },
    'compiler-agent-token-0000': { login: 'compiler-agent', push: true },
  }))
  await gateway.call('POST', '/gateway/api/device')
  const session = await gateway.call('POST', '/gateway/api/session', { device_code: 'device-code' })
  const cookie = session.setCookie!.split(';', 1)[0]!
  await gateway.call('POST', '/gateway/api/person', undefined, { cookie })
  for (const [id, repository] of [['widgets', 'example-org/widgets'], ['widgets-gears', 'example-org/gears'],
    ['widgets-compiler', 'example-org/widgets'], ['widgets-unconnected', 'example-org/sprockets']]) {
    await gateway.call('POST', '/gateway/api/deployment', { id, repository }, { cookie })
  }
  const save = (id: string, githubToken: string) => gateway.call('POST', `/gateway/api/deployment/${id}/credentials`,
    { githubToken }, { cookie })
  await save('widgets', 'superagent-token-old-0000')
  await save('widgets-gears', 'superagent-token-old-0000')
  await save('widgets-compiler', 'compiler-agent-token-0000')
  const credentialWrites = () => readFileSync(join(state, 'onboard-requests'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as { operation: string; id?: string; githubToken?: string })
    .filter(request => request.operation === 'credentials')
    .map(request => [request.id, request.githubToken])
  const before = credentialWrites().length
  checks.length = 0

  await save('widgets', 'superagent-token-new-0000')
  expect(credentialWrites().slice(before)).toEqual([
    ['widgets', 'superagent-token-new-0000'], ['widgets-gears', 'superagent-token-new-0000']])
  // A sibling waiting for setup restarts too, since its GitHub Source did not change.
  expect(checks).toEqual(['widgets-gears', 'widgets'])

  const scoped = credentialWrites().length
  await save('widgets', 'superagent-token-scoped-0')
  expect(credentialWrites().slice(scoped)).toEqual([['widgets', 'superagent-token-scoped-0']])
})
