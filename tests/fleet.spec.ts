import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Fleet, FleetControlError } from '../src/app/fleet.ts'
import { nativeToken } from '../src/app/native-auth.ts'

const servers: Server[] = []
const directories: string[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function listen(repository: string): Promise<string> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    const body = path.endsWith('/state') ? {
      setup: { problem: null, feishuProblem: null, accounts: { repository, agent: 'agent-bot' } },
      load: { running: 1, queued: 2, maxWorkers: 3 }, paused: false,
      health: { runtime: { state: 'ready', detail: 'Orchestrator is ready' } },
    } : path.endsWith('/tickets') ? { items: [
      // The wire shape of `ticketSummary`: the Ticket's stage is spread flat into the row.
      { id: 't1', title: 'Fix replay', stage: 'working', updatedAt: '2026-11-02T00:00:00Z' },
      { id: 't2', title: 'Answer review', stage: 'person', action: 'answer', updatedAt: '2026-11-02T00:01:00Z' },
    ] } : { items: [
      { key: 'github:32', title: 'PR 32', source: 'github', lastAt: '2026-11-02T00:02:00Z', pending: 4,
        evaluating: { id: 'e1' } },
    ] }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function workspace(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-fleet-'))
  directories.push(directory)
  return directory
}

it('aggregates independent deployments and their Tickets, Triggers, health, workspace and log tail', async () => {
  const state = workspace()
  const inference = await listen('onenexus-team/inference-support-loop')
  const sglang = await listen('onenexus-team/sglang')
  nativeToken(join(state, 'superagent'))
  nativeToken(join(state, 'superagent-sglang'))
  const logDir = join(state, '.artifacts')
  mkdirSync(logDir)
  writeFileSync(join(logDir, 'dsh-superagent-superagent-sglang-20261102-000000-1.log'),
    'first\nhttp://127.0.0.1:3083/?token=private-token\nAuthorization: Bearer private-bearer\n')
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1, controlScript: '/usr/bin/true', logDir,
    deployments: [{
      id: 'inference-support-loop', profile: 'superagent-inference-support-loop', repository: 'onenexus-team/inference-support-loop',
      url: inference, stateDir: join(state, 'superagent'), workspace: '/Users/alice/src/inference-support-loop',
    }, {
      id: 'sglang', profile: 'superagent-sglang', repository: 'onenexus-team/sglang', url: sglang,
      stateDir: join(state, 'superagent-sglang'), workspace: '/Users/alice/src/sglang-superagent',
    }],
  }))

  const view = await new Fleet(state).view()
  expect(view).toMatchObject({ configured: true, deployments: [
    { id: 'inference-support-loop', name: 'onenexus-team/inference-support-loop',
      repository: 'onenexus-team/inference-support-loop', status: 'ready', canControl: true,
      load: { running: 1, queued: 2, maxWorkers: 3 } },
    { id: 'sglang', name: 'onenexus-team/sglang', repository: 'onenexus-team/sglang', status: 'ready', canControl: true,
      tickets: { open: 2, pending: 1, working: 1, idle: 0,
        recent: [{ id: 't1', stage: 'working' }, { id: 't2', stage: 'person' }] },
      triggers: { pending: 4, evaluating: 1 } },
  ] })
  expect(view.deployments[1]?.log?.tail).toContain('http://127.0.0.1:3083/?token=[redacted]')
  expect(view.deployments[1]?.log?.tail).toContain('Authorization: Bearer [redacted]')
  expect(view.deployments[1]?.log?.tail).not.toContain('private-token')
  expect(view.deployments[1]?.log?.tail).not.toContain('private-bearer')
})

it('authenticates every deployment request with its native capability', async () => {
  const state = workspace()
  const stateDir = join(state, 'superagent-sglang')
  const token = nativeToken(stateDir)!
  const requests: string[] = []
  const server = createServer((request, response) => {
    requests.push(String(request.headers['x-dsh-superagent-native']))
    if (request.headers['x-dsh-superagent-native'] !== token) {
      response.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      setup: { problem: null, feishuProblem: null, accounts: { repository: 'onenexus-team/sglang', agent: 'agent-bot' } },
      load: { running: 0, queued: 0, maxWorkers: 1 }, paused: false,
      health: { runtime: { state: 'ready', detail: '' } },
    }))
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1, controlScript: '/usr/bin/true', logDir: join(state, '.artifacts'),
    deployments: [{ id: 'sglang', profile: 'superagent-sglang', repository: 'onenexus-team/sglang',
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stateDir, workspace: '/Users/alice/src/sglang-superagent' }],
  }))

  expect(await new Fleet(state).view()).toMatchObject({ deployments: [{ id: 'sglang', status: 'ready', detail: '' }] })
  expect(requests).toEqual([token, token, token])
})

it('distinguishes an intentionally stopped deployment from an unreachable one', async () => {
  const state = workspace()
  const logDir = join(state, '.artifacts')
  mkdirSync(join(logDir, 'control', 'profiles', 'superagent-sglang'), { recursive: true })
  writeFileSync(join(logDir, 'control', 'profiles', 'superagent-sglang', 'manually-stopped'), '2026-11-02T00:00:00Z\n')
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1, controlScript: '/usr/bin/true', logDir,
    deployments: [{ id: 'sglang', name: 'SGLang', profile: 'superagent-sglang', repository: 'onenexus-team/sglang',
      url: 'http://127.0.0.1:9', stateDir: join(state, 'superagent-sglang'), workspace: '/Users/alice/src/sglang-superagent' }],
  }))
  expect((await new Fleet(state).view()).deployments[0]).toMatchObject({ status: 'stopped', detail: 'Stopped intentionally' })
})

it('names deployments that share a repository by their ids', async () => {
  const state = workspace()
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1, controlScript: '/usr/bin/true', logDir: join(state, '.artifacts'),
    deployments: [['sglang', 'onenexus-team/sglang'], ['sglang-compiler', 'onenexus-team/sglang'], ['widgets', 'acme/widgets']]
      .map(([id, repository], index) => ({ id, profile: `superagent-${id}`, repository, url: `http://127.0.0.1:${9 + index}`,
        stateDir: join(state, id!), workspace: `/srv/${id}` })),
  }))
  expect((await new Fleet(state).view()).deployments.map(deployment => deployment.name)).toEqual([
    'onenexus-team/sglang · sglang', 'onenexus-team/sglang · sglang-compiler', 'acme/widgets'])
})

it('lists deployment choices from the registry without requesting each deployment state', async () => {
  const state = workspace()
  const requests: string[] = []
  const listenRecording = async () => {
    const server = createServer((request, response) => { requests.push(request.url ?? ''); response.writeHead(500).end() })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const choices = [['sglang', 'onenexus-team/sglang'], ['sglang-compiler', 'onenexus-team/sglang'], ['widgets', 'acme/widgets']]
  const deployments = await Promise.all(choices.map(async ([id, repository]) => ({ id, profile: `superagent-${id}`, repository,
    url: await listenRecording(), stateDir: join(state, id!), workspace: `/srv/${id}` })))
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1, controlScript: '/usr/bin/true', logDir: join(state, '.artifacts'), deployments,
  }))
  nativeToken(join(state, 'widgets'))
  const fleet = new Fleet(state)
  await fleet.select('widgets')
  expect(await fleet.deployments()).toEqual({ selected: 'widgets', deployments: [
    { id: 'sglang', name: 'onenexus-team/sglang · sglang', repository: 'onenexus-team/sglang' },
    { id: 'sglang-compiler', name: 'onenexus-team/sglang · sglang-compiler', repository: 'onenexus-team/sglang' },
    { id: 'widgets', name: 'acme/widgets', repository: 'acme/widgets' },
  ] })
  expect(requests).toEqual([])
})

it('reports an invalid registry without inventing a deployment', async () => {
  const state = workspace()
  writeFileSync(join(state, 'fleet.json'), '{"version":1,"deployments":[{"id":"../escape"}]}')
  const view = await new Fleet(state).view()
  expect(view).toMatchObject({ configured: true, error: expect.stringContaining('Invalid fleet registry') })
  expect(view.deployments).toEqual([])
})

it('invokes only the configured fixed script for a registered profile', async () => {
  const state = workspace()
  const argumentsFile = join(state, 'args')
  const script = join(state, 'control')
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argumentsFile)}\n`)
  chmodSync(script, 0o755)
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1, controlScript: script, logDir: join(state, '.artifacts'),
    deployments: [{ id: 'sglang', name: 'SGLang', profile: 'superagent-sglang', repository: 'onenexus-team/sglang',
      url: 'http://127.0.0.1:3083', stateDir: join(state, 'superagent-sglang'), workspace: '/Users/alice/src/sglang-superagent' }],
  }))
  const fleet = new Fleet(state)
  expect(await fleet.control('sglang', 'restart')).toMatchObject({ id: 'sglang', action: 'restart', code: 0 })
  expect(readFileSync(argumentsFile, 'utf8'))
    .toBe(`restart\n--profile\nsuperagent-sglang\n--url\nhttp://127.0.0.1:3083\n--state-dir\n${join(state, 'superagent-sglang')}\n--stop-timeout\n60\n`)
  await expect(fleet.control('missing', 'start')).rejects.toEqual(expect.objectContaining<Partial<FleetControlError>>({
    status: 404, message: 'Deployment not found: missing',
  }))
})

it('persists one validated deployment for native Session routing', async () => {
  const state = workspace()
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1, controlScript: '/usr/bin/true', logDir: join(state, '.artifacts'),
    deployments: [{ id: 'inference-support-loop', profile: 'superagent-inference-support-loop',
      repository: 'onenexus-team/inference-support-loop', url: 'http://127.0.0.1:3082',
      stateDir: join(state, 'superagent'), workspace: '/Users/alice/src/inference-support-loop' },
    { id: 'sglang', profile: 'superagent-sglang', repository: 'onenexus-team/sglang', url: 'http://127.0.0.1:3083',
      stateDir: join(state, 'superagent-sglang'), workspace: '/Users/alice/src/sglang-superagent' }],
  }))
  const inferenceToken = nativeToken(join(state, 'superagent'))!
  const sglangToken = nativeToken(join(state, 'superagent-sglang'))!

  const fleet = new Fleet(state)
  expect(await fleet.nativeTarget()).toBeUndefined()
  await expect(fleet.select('sglang')).resolves.toEqual({ selected: 'sglang' })
  expect(await fleet.nativeTarget()).toMatchObject({ repository: 'onenexus-team/sglang', profile: 'superagent-sglang', token: sglangToken })
  await expect(fleet.nativeTargets()).resolves.toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'inference-support-loop', token: inferenceToken }),
    expect.objectContaining({ id: 'sglang', token: sglangToken }),
  ]))
  rmSync(join(state, 'superagent-sglang', 'native-proxy-token'))
  await expect(fleet.nativeTargets()).rejects.toThrow(/native capability/)
  expect((await fleet.view()).selected).toBe('sglang')
  await expect(new Fleet(state).select('missing')).rejects.toThrow('Deployment not found: missing')
})

it('merges gateway deployments with the local fleet and routes native traffic through their gateway prefix', async () => {
  const state = workspace()
  const localState = join(state, 'superagent')
  const localUrl = await listen('onenexus-team/inference-support-loop')
  nativeToken(localState)
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1, controlScript: '/usr/bin/true', logDir: join(state, '.artifacts'),
    deployments: [{ id: 'inference-support-loop', profile: 'superagent-inference-support-loop',
      repository: 'onenexus-team/inference-support-loop', url: localUrl, stateDir: localState,
      workspace: '/Users/alice/src/inference-support-loop' }],
  }))
  const gatewayUrl = await listen('onenexus-team/sglang')
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: gatewayUrl, token: 'gateway-session',
  }), { mode: 0o600 })
  // A cluster whose tunnel unit refuses a changed host key, as the gateway's list gives it.
  const refusedCluster = { name: 'ric1-rd', context: 'ric1-rd', namespace: 'supercompiler', chips: ['mi350x'],
    state: 'host-key-changed', expiresAt: '2026-12-18T12:00:00Z', hostKeyFingerprint: `SHA256:${'K'.repeat(43)}`,
    tunnel: { systemd: 'activating (auto-restart)', restarts: 170, lastError: 'Host key verification failed.' } }
  const gateway = createServer((request, response) => {
    if (request.url === '/gateway/api/deployment/sglang/lifecycle'
      && request.method === 'POST'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: 'sglang', action: 'restart', state: 'active', output: 'Remote restarted' }))
      return
    }
    if (request.url === '/gateway/api/deployment/sglang/logs?lines=80'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: 'sglang', state: 'active',
          tail: `gateway log\nAuthorization: ${'Bearer'} ${['remote', 'value'].join('-')}` }))
      return
    }
    if (request.url === '/gateway/api/deployment/sglang/status'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: 'sglang', state: 'active' }))
      return
    }
    if (request.url === '/gateway/api/deployment/sglang/credentials'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ saved: true, revision: 8, restarting: true, agentLogin: 'widgets-agent' }))
      return
    }
    if (request.url === '/gateway/api/deployment/sglang/clusters'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ clusters: [refusedCluster] }))
      return
    }
    if (request.url === '/gateway/api/deployment/sglang/state'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        setup: { problem: null, feishuProblem: null, accounts: { repository: 'onenexus-team/sglang', agent: 'agent-bot' } },
        load: { running: 1, queued: 2, maxWorkers: 3 }, paused: false,
        health: { runtime: { state: 'ready', detail: '' } },
      }))
      return
    }
    if (request.url === '/gateway/api/fleet' && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        organization: 'example-org', login: 'example-user', person: true,
        deployments: [{ id: 'sglang', profile: 'superagent-sglang', repository: 'onenexus-team/sglang',
          capabilities: ['lifecycle', 'logs'] }],
      }))
      return
    }
    response.writeHead(500).end(JSON.stringify({ error: `Unexpected gateway path: ${request.url}` }))
  })
  servers.push(gateway)
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  // The gateway fleet address uses this server's port, so point the session at it only after it listens.
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session',
  }), { mode: 0o600 })

  const fleet = new Fleet(state)
  const view = await fleet.view()
  const gatewayAddress = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`
  expect(view.gateway).toMatchObject({ organization: 'example-org', login: 'example-user', person: true })
  expect(view.deployments).toEqual([
    expect.objectContaining({ id: 'inference-support-loop', status: 'ready', remote: false, canControl: true }),
    expect.objectContaining({ id: 'sglang', status: 'ready', remote: true, canControl: true,
      log: { path: 'journal:sglang', tail: 'gateway log\nAuthorization: Bearer [redacted]' } }),
  ])
  await expect(fleet.deployments()).resolves.toEqual({ deployments: [
    { id: 'inference-support-loop', name: 'onenexus-team/inference-support-loop', repository: 'onenexus-team/inference-support-loop' },
    { id: 'sglang', name: 'onenexus-team/sglang', repository: 'onenexus-team/sglang' },
  ] })
  await expect(fleet.control('sglang', 'restart')).resolves.toMatchObject({
    id: 'sglang', action: 'restart', code: 0, output: 'Remote restarted',
  })
  await expect(fleet.configureGatewayDeploymentCredentials('sglang', 'agent-github-token-1234'))
    .resolves.toEqual({ saved: true, revision: 8, restarting: true, agentLogin: 'widgets-agent' })
  expect(readFileSync(join(state, 'gateway.json'), 'utf8')).not.toContain('agent-github-token')
  await expect(fleet.listGatewayClusters('sglang')).resolves.toEqual({ clusters: [refusedCluster] })
  await expect(fleet.select('sglang')).resolves.toEqual({ selected: 'sglang' })
  expect(await fleet.nativeTarget()).toMatchObject({
    id: 'sglang',
    url: `${gatewayAddress}/gateway/api/deployment/sglang`,
    nativeUrl: `${gatewayAddress}/gateway/native/sglang`,
    token: 'gateway-session',
  })
  await expect(fleet.nativeTargets()).resolves.toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'inference-support-loop', nativeUrl: localUrl, token: nativeToken(localState) }),
    expect.objectContaining({ id: 'sglang', token: 'gateway-session' }),
  ]))
})

it('keeps the local fleet available when the controller gateway session is absent or invalid', async () => {
  const state = workspace()
  const localState = join(state, 'superagent')
  const localUrl = await listen('onenexus-team/inference-support-loop')
  nativeToken(localState)
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1, controlScript: '/usr/bin/true', logDir: join(state, '.artifacts'),
    deployments: [{ id: 'inference-support-loop', profile: 'superagent-inference-support-loop',
      repository: 'onenexus-team/inference-support-loop', url: localUrl, stateDir: localState,
      workspace: '/Users/alice/src/inference-support-loop' }],
  }))
  const fleet = new Fleet(state)
  expect((await fleet.view()).deployments).toEqual([expect.objectContaining({ id: 'inference-support-loop', status: 'ready' })])
  await expect(fleet.nativeTargets()).resolves.toEqual([expect.objectContaining({ id: 'inference-support-loop' })])

  writeFileSync(join(state, 'gateway.json'), JSON.stringify({ version: 1, url: 'https://gateway.example.invalid' }), { mode: 0o600 })
  expect((await fleet.view()).deployments).toEqual([expect.objectContaining({ id: 'inference-support-loop', status: 'ready' })])
  await expect(fleet.nativeTargets()).resolves.toEqual([expect.objectContaining({ id: 'inference-support-loop' })])

  writeFileSync(join(state, 'gateway.json'), '{', { mode: 0o600 })
  expect((await fleet.view()).deployments).toEqual([expect.objectContaining({ id: 'inference-support-loop', status: 'ready' })])
  await expect(fleet.nativeTargets()).resolves.toEqual([expect.objectContaining({ id: 'inference-support-loop' })])
})

it('fails instead of omitting gateway deployments when a signed-in gateway fleet cannot be read', async () => {
  const state = workspace()
  const localState = join(state, 'superagent')
  const localUrl = await listen('onenexus-team/inference-support-loop')
  nativeToken(localState)
  writeFileSync(join(state, 'fleet.json'), JSON.stringify({
    version: 1, controlScript: '/usr/bin/true', logDir: join(state, '.artifacts'),
    deployments: [{ id: 'inference-support-loop', profile: 'superagent-inference-support-loop',
      repository: 'onenexus-team/inference-support-loop', url: localUrl, stateDir: localState,
      workspace: '/Users/alice/src/inference-support-loop' }],
  }))
  const gateway = createServer((_request, response) => {
    response.writeHead(503).end(JSON.stringify({ error: 'Gateway is restarting' }))
  })
  servers.push(gateway)
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session',
  }), { mode: 0o600 })

  await expect(new Fleet(state).nativeTargets()).rejects.toMatchObject({
    status: 502, message: expect.stringMatching(/Gateway fleet is unavailable/),
  })
})

it('reads a fleet from a gateway that predates the person readiness flag', async () => {
  const state = workspace()
  const gatewayUrl = await listen('onenexus-team/sglang')
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: gatewayUrl, token: 'gateway-session',
  }), { mode: 0o600 })
  const gateway = createServer((request, response) => {
    if (request.url === '/gateway/api/fleet' && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        organization: 'example-org', login: 'example-user',
        deployments: [{ id: 'sglang', profile: 'superagent-sglang', repository: 'onenexus-team/sglang' }],
      }))
      return
    }
    response.writeHead(500).end(JSON.stringify({ error: `Unexpected gateway path: ${request.url}` }))
  })
  servers.push(gateway)
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session',
  }), { mode: 0o600 })

  const view = await new Fleet(state).view()
  expect(view.gateway).toMatchObject({ login: 'example-user', person: false })
  expect(view.deployments).toEqual([expect.objectContaining({ id: 'sglang', remote: true, canControl: false })])
})

it('uses gateway service state when a stopped remote deployment has no management API', async () => {
  const state = workspace()
  const gateway = createServer((request, response) => {
    if (request.url === '/gateway/api/fleet' && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        organization: 'example-org', login: 'example-user', person: true,
        deployments: [{ id: 'sglang', profile: 'superagent-sglang', repository: 'onenexus-team/sglang',
          capabilities: ['lifecycle', 'logs'] }],
      }))
      return
    }
    if (request.url === '/gateway/api/deployment/sglang/state') {
      response.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Deployment unavailable' }))
      return
    }
    if (request.url === '/gateway/api/deployment/sglang/status'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: 'sglang', state: 'inactive' }))
      return
    }
    if (request.url === '/gateway/api/deployment/sglang/logs?lines=80'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id: 'sglang', state: 'inactive', tail: 'stopped cleanly' }))
      return
    }
    response.writeHead(500).end(JSON.stringify({ error: `Unexpected gateway path: ${request.url}` }))
  })
  servers.push(gateway)
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session',
  }), { mode: 0o600 })

  expect((await new Fleet(state).view()).deployments[0]).toMatchObject({
    id: 'sglang',
    remote: true,
    canControl: true,
    status: 'stopped',
    detail: 'Stopped intentionally',
    log: { path: 'journal:sglang', tail: 'stopped cleanly' },
  })
})

it('preserves a gateway lifecycle conflict for the operator', async () => {
  const state = workspace()
  const gateway = createServer((request, response) => {
    if (request.url === '/gateway/api/fleet') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        organization: 'example-org', login: 'example-user', person: true,
        deployments: [{ id: 'sglang', profile: 'superagent-sglang', repository: 'onenexus-team/sglang',
          capabilities: ['lifecycle', 'logs'] }],
      }))
      return
    }
    if (request.url === '/gateway/api/deployment/sglang/lifecycle') {
      response.writeHead(409, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: 'Another lifecycle action is already running for sglang' }))
      return
    }
    response.writeHead(500).end(JSON.stringify({ error: `Unexpected gateway path: ${request.url}` }))
  })
  servers.push(gateway)
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session',
  }), { mode: 0o600 })

  await expect(new Fleet(state).control('sglang', 'restart')).rejects.toMatchObject({
    status: 409,
    message: 'Another lifecycle action is already running for sglang',
  })
})

it('receives a Claude callback on the local listener and forwards only the one-time state and code', async () => {
  const state = workspace()
  const seen: unknown[] = []
  const gateway = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    if (request.url === '/gateway/api/model-proxy/claude/connect' && request.method === 'POST'
      && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        url: 'https://claude.example/authorize', expiresAt: '2099-01-01T00:05:00Z',
      }))
      return
    }
    if (request.url === '/gateway/api/model-proxy/claude/callback' && request.method === 'POST') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
      seen.push(body)
      const item = body as { state?: string }
      response.writeHead(item.state === 'oauth-state-value' ? 202 : 409, { 'content-type': 'application/json' })
        .end(JSON.stringify(item.state === 'oauth-state-value' ? { accepted: true } : { error: 'state mismatch' }))
      return
    }
    response.writeHead(500).end(JSON.stringify({ error: `Unexpected gateway path: ${request.url}` }))
  })
  servers.push(gateway)
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session',
  }), { mode: 0o600 })
  const callbackProbe = createServer()
  await new Promise<void>(resolve => callbackProbe.listen(0, '127.0.0.1', resolve))
  const callbackPort = (callbackProbe.address() as AddressInfo).port
  await new Promise<void>(resolve => callbackProbe.close(() => resolve()))
  const fleet = new Fleet(state, { callbackPorts: { claude: callbackPort } })
  try {
    await fleet.startSubscriptionLogin('claude')
    const success = await fetch(`http://127.0.0.1:${callbackPort}/callback?state=oauth-state-value&code=one-time-code`)
    expect(success.status).toBe(200)
    expect(await success.text()).toContain('Authorization received')
    expect(seen).toEqual([{ state: 'oauth-state-value', code: 'one-time-code' }])
    const mismatch = await fetch(`http://127.0.0.1:${callbackPort}/callback?state=wrong-state&code=one-time-code`)
    expect(mismatch.status).toBe(400)
  } finally {
    fleet.dispose()
  }
})

it('reports an occupied Claude callback port before starting a provider login', async () => {
  const state = workspace()
  const occupied = createServer()
  servers.push(occupied)
  await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve))
  const fleet = new Fleet(state, { callbackPorts: { claude: (occupied.address() as AddressInfo).port } })
  await expect(fleet.startSubscriptionLogin('claude')).rejects.toMatchObject({
    status: 409,
    message: `Port ${(occupied.address() as AddressInfo).port} is already in use. Close the other Claude sign-in window and try again.`,
  })
})

it('refuses a Claude callback after its pending login expires', async () => {
  const state = workspace()
  let now = 1_000_000
  const gateway = createServer((request, response) => {
    if (request.url === '/gateway/api/model-proxy/claude/connect' && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        url: 'https://claude.example/authorize', expiresAt: new Date(now + 1_000).toISOString(),
      }))
      return
    }
    response.writeHead(500).end(JSON.stringify({ error: `Unexpected gateway path: ${request.url}` }))
  })
  servers.push(gateway)
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session',
  }), { mode: 0o600 })
  const callbackProbe = createServer()
  await new Promise<void>(resolve => callbackProbe.listen(0, '127.0.0.1', resolve))
  const callbackPort = (callbackProbe.address() as AddressInfo).port
  await new Promise<void>(resolve => callbackProbe.close(() => resolve()))
  const fleet = new Fleet(state, { callbackPorts: { claude: callbackPort }, now: () => now })
  try {
    await fleet.startSubscriptionLogin('claude')
    now += 2_000
    const expired = await fetch(`http://127.0.0.1:${callbackPort}/callback?state=oauth-state-value&code=one-time-code`)
    expect(expired.status).toBe(410)
    expect(await expired.text()).toContain('Sign-in expired')
  } finally {
    fleet.dispose()
  }
})

it('receives a ChatGPT callback on its own listener path beside a pending Claude sign-in, and forwards it to the codex route', async () => {
  const state = workspace()
  const seen: { url: string | undefined; body: unknown }[] = []
  const gateway = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const connect = /^\/gateway\/api\/model-proxy\/(claude|codex)\/connect$/.exec(request.url ?? '')
    if (connect && request.method === 'POST' && request.headers['x-dsh-superagent-native'] === 'gateway-session') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        url: `https://${connect[1]}.example/authorize`, expiresAt: '2099-01-01T00:05:00Z',
      }))
      return
    }
    if (request.url?.endsWith('/callback') && request.method === 'POST') {
      seen.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown })
      response.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: true }))
      return
    }
    if (request.url === '/gateway/api/model-proxy/codex/session' && request.method === 'DELETE') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ cancelled: true }))
      return
    }
    response.writeHead(500).end(JSON.stringify({ error: `Unexpected gateway path: ${request.url}` }))
  })
  servers.push(gateway)
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  writeFileSync(join(state, 'gateway.json'), JSON.stringify({
    version: 1, url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'gateway-session',
  }), { mode: 0o600 })
  const ports = await Promise.all([0, 1].map(async () => {
    const probe = createServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>(resolve => probe.close(() => resolve()))
    return port
  }))
  const [claudePort, codexPort] = ports as [number, number]
  const fleet = new Fleet(state, { callbackPorts: { claude: claudePort, codex: codexPort } })
  try {
    expect(await fleet.startSubscriptionLogin('claude')).toMatchObject({ url: 'https://claude.example/authorize' })
    expect(await fleet.startSubscriptionLogin('codex')).toMatchObject({ url: 'https://codex.example/authorize' })
    // The Codex CLI client's registered redirect is /auth/callback; Claude's /callback is not an OpenAI callback.
    expect((await fetch(`http://127.0.0.1:${codexPort}/callback?state=s&code=c`)).status).toBe(404)
    const success = await fetch(`http://127.0.0.1:${codexPort}/auth/callback?state=openai-state-value&code=openai-code`)
    expect(success.status).toBe(200)
    expect(await success.text()).toContain('Authorization received')
    expect(seen).toEqual([{ url: '/gateway/api/model-proxy/codex/callback', body: { state: 'openai-state-value', code: 'openai-code' } }])
    expect(await fleet.cancelSubscriptionLogin('codex')).toEqual({ cancelled: true })
    expect(await fleet.subscriptionLoginStatus('codex')).toEqual({ state: 'idle' })
    // The Claude sign-in is still pending and receives its own callback.
    expect((await fetch(`http://127.0.0.1:${claudePort}/callback?state=claude-state&code=claude-code`)).status).toBe(200)
    expect(seen.map(item => item.url)).toEqual(['/gateway/api/model-proxy/codex/callback', '/gateway/api/model-proxy/claude/callback'])
  } finally {
    fleet.dispose()
  }
})

it('names a running codex login as a likely holder of the ChatGPT callback port', async () => {
  const state = workspace()
  const occupied = createServer()
  servers.push(occupied)
  await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve))
  const port = (occupied.address() as AddressInfo).port
  const fleet = new Fleet(state, { callbackPorts: { codex: port } })
  await expect(fleet.startSubscriptionLogin('codex')).rejects.toMatchObject({
    status: 409,
    message: `Port ${port} is already in use. Close the other ChatGPT sign-in window, or a running \`codex login\`, and try again.`,
  })
})
