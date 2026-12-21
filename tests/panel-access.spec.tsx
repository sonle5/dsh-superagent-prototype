// @vitest-environment jsdom
import { act } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { all, click, field, find, mount, settle, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const accessPage = () => at({ page: 'settings', query: { group: 'access' } })
const at = (route: object) => sessionStorage.setItem('dsh-superagent/route', JSON.stringify({ route, stack: [] }))

it('shows cloud identity, protected providers, and the effective deployment routes', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  server.settings.eval = { ...server.settings.eval, model: { provider: 'one-nexus', model: 'glm-5.3' } }
  server.settings.executor = { ...server.settings.executor, model: { provider: 'claude', model: 'claude-opus-5-5(auto)' } }
  accessPage()
  await mount()
  expect(text()).toContain('@fixture-user')
  expect(text()).toContain('OneNexus')
  expect(text()).toContain('Anthropic')
  expect(text()).toContain('alice@example.com')
  expect(text()).toContain(zh.accessAnthropicNotShared)
  expect(text()).toContain(zh.accessAnthropicAddAccount)
  expect(text()).toContain('one-nexus / glm-5.3')
  expect(text()).toContain('claude / claude-opus-5-5(auto)')
})

it('shows the Anthropic card as connected and drops the pool tag once every account has its own prefix', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  server.modelProxy.providers = server.modelProxy.providers.map(item => item.id === 'claude' ? { ...item, state: 'missing' } : item)
  server.modelProxy.anthropicAccounts = server.modelProxy.anthropicAccounts.map(account => ({ ...account, sharedPool: false }))
  accessPage()
  await mount()
  const card = all('.dt-access-card').find(item => item.textContent?.includes('Anthropic'))!
  expect(card.querySelector('.dt-card-head')?.textContent).toContain('connected')
  expect(text()).not.toContain(zh.accessAnthropicNotShared)
})

it('shows each account as usable or not: the GitHub token with its budget, and a held model route as rate-limited', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  // The agent account the deployment was linked with, which its badge shows whatever the fleet registry recalls.
  const linked = { ...server.fleet, deployments: server.fleet.deployments.map(item => ({ ...item, agentLogin: 'agent-bot' })) }
  const fleet = server.fleet
  server.fleet = linked
  onTestFinished(() => { server.fleet = fleet })
  server.holds = [{ kind: 'github', key: 'github:agent-bot', label: 'github / @agent-bot', provider: 'github', model: 'agent-bot',
    error: '403 secondary rate limit', at: '2026-12-02T10:02:00.000Z', probes: 0 },
  { kind: 'model', key: 'model:claude:*', label: 'claude / all models', provider: 'claude', model: '',
    error: '429 model_cooldown: the Claude credential is cooling down', at: '2026-12-02T10:02:00.000Z', probes: 0 }]
  accessPage()
  await mount()
  // The credential state is what it was; beside it, whether the account can be used, and the token's budget.
  expect(text()).toContain(zh.accessAgentConnected.replace('{login}', 'agent-bot'))
  expect(text()).toContain('限流中，下次检查')
  expect(text()).toContain('4800/5000')
  // The GitHub hold is the token's, so an account that works again says so: Available.
  expect(all('.dt-access-accounts .dt-tag').map(tag => tag.textContent)).toContain(zh.limitsAvailable)
  server.holds = []
})

it('writes agent and model credentials without redisplaying them', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  accessPage()
  await mount()
  await click(zh.accessAgentPaste)
  await type(field<HTMLInputElement>(zh.gatewayAgentToken), 'agent-token-value')
  await click(zh.accessAgentSave)
  expect(server.requests.find(request => request.path === 'gateway/deployment/inference-support-loop/credentials'))
    .toMatchObject({ method: 'POST', body: { githubToken: 'agent-token-value' } })

  await type(field<HTMLInputElement>(zh.accessProviderKey), 'sk-one-nexus-private')
  await click(zh.accessProviderSave)
  expect(server.requests.find(request => request.path === 'gateway/model-proxy/provider/one-nexus'))
    .toMatchObject({ method: 'PUT', body: { apiKey: 'sk-one-nexus-private' } })
  expect(server.requests.some(request => request.path.includes('/model-proxy/providers/'))).toBe(false)
  expect(text()).not.toContain('agent-token-value')
  expect(text()).not.toContain('sk-one-nexus-private')
})

it('connects the agent account through the GitHub device flow and shows its login', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  accessPage()
  await mount()
  expect(text()).toContain(zh.accessAgentNotConnected)
  await click(zh.accessAgentConnect)
  await vi.waitFor(() => expect(text()).toContain('AGNT-CODE'))
  expect(text()).toContain(zh.accessAgentWaiting)
  await vi.waitFor(() => expect(server.requests.some(request =>
    request.path === 'gateway/deployment/inference-support-loop/agent-session')).toBe(true))
  expect(server.requests.find(request => request.path === 'gateway/deployment/inference-support-loop/agent-session'))
    .toMatchObject({ method: 'POST', body: { device_code: 'fixture-agent-device-code' } })
  server.agentSession = { saved: true, revision: 2, restarting: true, agentLogin: 'widgets-agent' }
  await vi.waitFor(() => expect(text()).toContain('@widgets-agent'), { timeout: 5_000 })
  expect(text()).toContain(zh.accessAgentReconnect)
  expect(text()).not.toContain('AGNT-CODE')
})

it('waits five more seconds between agent-session polls after each slow_down', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  server.agentSession = { pending: 'slow_down' }
  accessPage()
  await mount()
  const polls = () => server.requests.filter(request => request.path === 'gateway/deployment/inference-support-loop/agent-session').length
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }); await settle() }
  await click(zh.accessAgentConnect)
  await vi.waitFor(() => expect(polls()).toBe(1))
  // GitHub's interval is 1 s; after one slow_down the next poll comes 1 s + 5 s later.
  await advance(5_500)
  expect(polls()).toBe(1)
  await advance(1_000)
  expect(polls()).toBe(2)
  // A second slow_down adds another 5 s.
  await advance(10_000)
  expect(polls()).toBe(2)
  await advance(1_000)
  expect(polls()).toBe(3)
})

it('warns about direct-key providers without a manual protect step, and signs out only the local cloud session', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  accessPage()
  await mount()
  expect(text()).toContain(zh.accessUnprotected.replace('{providers}', 'one-nexus'))

  await click(zh.accessSignOut)
  expect(server.requests).toContainEqual({ path: 'gateway/session', method: 'DELETE' })
  expect(server.gatewayStatus.login).toBeUndefined()
})

it('opens one browser window for Claude and polls the existing callback listener flow', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  const opened = { opener: {}, location: { replace: vi.fn() }, close: vi.fn() }
  vi.stubGlobal('open', vi.fn(() => opened))
  onTestFinished(() => { vi.unstubAllGlobals() })
  server.modelProxy.providers = server.modelProxy.providers.map(item => item.id === 'claude' ? {
    ...item, state: 'auth-expired', expiresAt: '2026-01-01T00:00:00Z',
  } : item)
  accessPage()
  await mount()
  expect(text()).toContain(zh.accessClaudeReconnect)
  expect(text()).toContain(zh.accessAuthExpired.split('{expiresAt}')[0])
  await click(zh.accessClaudeReconnect)
  expect(opened.location.replace).toHaveBeenCalledWith('https://claude.example/authorize')
  expect(server.logins.claude.state).toBe('waiting')
  expect(text()).toContain(zh.accessClaudeWaiting)
  server.logins.claude = { state: 'connected' }
  server.modelProxy.providers = server.modelProxy.providers.map(item => item.id === 'claude' ? { ...item, state: 'connected' } : item)
  await vi.waitFor(() => expect(text()).toContain(zh.accessClaudeLinked), { timeout: 3_500 })
  expect(server.requests.some(request => request.path.includes('/model-proxy/providers/'))).toBe(false)
})

const chatgptCard = () => all('.dt-access-card').find(item => item.querySelector('.dt-card-title')?.textContent === 'ChatGPT')!

it('signs in with ChatGPT in one browser window, waits for it alone, and lists the account with its plan', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  const opened = { opener: {}, location: { replace: vi.fn() }, close: vi.fn() }
  vi.stubGlobal('open', vi.fn(() => opened))
  onTestFinished(() => { vi.unstubAllGlobals() })
  accessPage()
  await mount()
  await click(find(zh.accessChatGPTConnect, '.dt-access-card button'))
  expect(window.open).toHaveBeenCalledWith('about:blank', 'dsh-codex-login')
  expect(opened.location.replace).toHaveBeenCalledWith('https://codex.example/authorize')
  expect(server.logins).toEqual({ claude: { state: 'idle' }, codex: { state: 'waiting' } })
  expect(chatgptCard().textContent).toContain(zh.accessChatGPTWaiting)
  expect(chatgptCard().textContent).toContain(zh.accessChatGPTLink)
  // One sign-in at a time: the Anthropic card waits until this one ends.
  const anthropic = all('.dt-access-card').find(item => item.querySelector('.dt-card-title')?.textContent === 'Anthropic')!
  expect(anthropic.querySelector<HTMLButtonElement>('.dt-row-buttons button')!.disabled).toBe(true)

  server.logins.codex = { state: 'connected' }
  server.modelProxy.providers = server.modelProxy.providers.map(item => item.id === 'codex' ? { ...item, state: 'connected' } : item)
  server.modelProxy.openaiAccounts = [{ id: 'codex-1a2b3c4d-bob@example.com-plus.json', name: 'bob@example.com', state: 'connected',
    sharedPool: false, prefix: 'bob', plan: 'plus' }]
  await vi.waitFor(() => expect(text()).toContain(zh.accessChatGPTLinked), { timeout: 3_500 })
  await vi.waitFor(() => expect(chatgptCard().querySelector(`[aria-label="${zh.accessOpenAIAccounts}"]`)?.textContent)
    .toContain('bob@example.com'))
  expect(chatgptCard().textContent).toContain('plus')
  expect(chatgptCard().querySelector('.dt-row-buttons button')?.textContent).toBe(zh.accessOpenAIAddAccount)
  expect(server.requests.filter(request => request.path.startsWith('gateway/model-proxy/claude/'))).toEqual([])
})

it('cancels a pending ChatGPT sign-in through its own session route', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  vi.stubGlobal('open', vi.fn(() => null))
  onTestFinished(() => { vi.unstubAllGlobals() })
  accessPage()
  await mount()
  await click(find(zh.accessChatGPTConnect, '.dt-access-card button'))
  await click(find(zh.accessChatGPTCancel, '.dt-access-card button'))
  expect(server.requests).toContainEqual(expect.objectContaining({ method: 'DELETE', path: 'gateway/model-proxy/codex/session' }))
  expect(server.logins.codex.state).toBe('idle')
  await vi.waitFor(() => expect(chatgptCard().querySelector('.dt-row-buttons button')?.textContent).toBe(zh.accessChatGPTConnect))
})

it('asks to sign in to ChatGPT again once its accounts expired, marks an account unprefixed ids reach, and removes one after confirmation', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  server.modelProxy.providers = server.modelProxy.providers.map(item => item.id === 'codex'
    ? { ...item, state: 'auth-expired', expiresAt: '2026-01-01T00:00:00Z' } : item)
  server.modelProxy.openaiAccounts = [
    { id: 'codex-1a2b3c4d-bob@example.com-plus.json', name: 'bob@example.com', state: 'auth-expired', sharedPool: false,
      prefix: 'bob', plan: 'plus' },
    { id: 'codex-5e6f7a8b-carol@example.com-pro.json', name: 'carol@example.com', state: 'auth-expired', sharedPool: true,
      prefix: '', prefixError: 'Prefix assignment failed with HTTP 500', plan: 'pro' },
  ]
  accessPage()
  await mount()
  const card = chatgptCard()
  expect(card.querySelector('.dt-row-buttons button')?.textContent).toBe(zh.accessChatGPTReconnect)
  expect(card.textContent).toContain(zh.accessChatGPTAuthExpired.split('{expiresAt}')[0])
  const rows = [...card.querySelectorAll<HTMLElement>('.dt-access-accounts li')]
  expect(rows.map(row => row.textContent?.includes(zh.accessOpenAIUnprefixed))).toEqual([false, true])
  expect(rows[1]!.textContent).toContain(zh.accessOpenAINoPrefix)
  await click(rows[1]!.querySelector('button')!)
  expect(server.requests).not.toContainEqual(expect.objectContaining({ method: 'DELETE',
    path: 'gateway/model-proxy/codex/accounts/codex-5e6f7a8b-carol@example.com-pro.json' }))
  await click(find(zh.confirm))
  expect(server.requests).toContainEqual(expect.objectContaining({ method: 'DELETE',
    path: 'gateway/model-proxy/codex/accounts/codex-5e6f7a8b-carol@example.com-pro.json' }))
  expect([...chatgptCard().querySelectorAll('.dt-access-accounts li')].map(item => item.querySelector('span')?.textContent))
    .toEqual(['bob@example.com'])
})

it('removes one Anthropic account from the pool only after confirmation', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  accessPage()
  await mount()
  const row = all('.dt-access-accounts li').find(item => item.textContent?.includes('nexus13-legacy'))!
  await click(row.querySelector('button')!)
  expect(server.requests).not.toContainEqual(expect.objectContaining({ method: 'DELETE',
    path: 'gateway/model-proxy/claude/accounts/nexus13-legacy.json' }))
  await click(find(zh.confirm))
  expect(server.requests).toContainEqual(expect.objectContaining({ method: 'DELETE',
    path: 'gateway/model-proxy/claude/accounts/nexus13-legacy.json' }))
  expect(all('.dt-access-accounts li').map(item => item.querySelector('span')?.textContent)).toEqual(['alice@example.com'])
})

it('connects a cluster after the host key is confirmed and never redisplays the minter token', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  accessPage()
  await mount()
  expect(text()).toContain(zh.accessClustersNone)
  await type(field<HTMLInputElement>(zh.accessClustersName), 'mi355x-a')
  await type(field<HTMLInputElement>(zh.accessClustersHost), 'bastion.example.com')
  await type(field<HTMLInputElement>(zh.accessClustersUser), 'ops')
  await type(field<HTMLInputElement>(zh.accessClustersApi), '10.0.0.10:6443')
  await type(field<HTMLInputElement>(zh.accessClustersMinter), 'minter-token-fixture-0123456789')
  await click(zh.accessClustersConnect)
  // The first submit only scans the host key: the person adds the key line on the bastion and confirms the fingerprint.
  expect(server.clusterForms).toEqual([expect.not.objectContaining({ hostKeyFingerprint: expect.anything() })])
  // Cancelling drops the command with the pending state; a later submit scans the host key again.
  await click(zh.accessAgentCancel)
  expect(text()).not.toContain('authorized_keys')
  expect(text()).not.toContain('SHA256:fixture')
  await click(zh.accessClustersConnect)
  // The command adds the line with nexus-bastion add-key on the bastion and sits beside the fingerprint.
  const command = "printf '%s\\n' 'restrict,port-forwarding ssh-ed25519 AAAAfixture' | ssh root@bastion.example.com nexus-bastion add-key"
  expect(text()).toContain(command)
  expect(text()).toContain('SHA256:fixtureFixtureFixtureFixtureFixtureFixture0')
  expect(text()).toContain(zh.accessClustersAddKey.replace('{host}', 'bastion.example.com').replace('{user}', 'ops'))
  const clipboard = vi.fn(() => Promise.resolve())
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: clipboard }, configurable: true })
  await click(zh.accessClustersCopyCommand)
  expect(clipboard).toHaveBeenCalledWith(command)
  await click(zh.accessClustersConfirm)
  // Once connected, the command and fingerprint are gone.
  expect(text()).not.toContain('authorized_keys')
  expect(text()).not.toContain('SHA256:fixture')
  expect(server.clusterForms.at(-1)).toEqual({ name: 'mi355x-a', chips: [], minterToken: 'minter-token-fixture-0123456789',
    route: { host: 'bastion.example.com', user: 'ops', apiHostPort: '10.0.0.10:6443' },
    hostKeyFingerprint: 'SHA256:fixtureFixtureFixtureFixtureFixtureFixture0' })
  await settle()
  const card = all('.dt-access-card').find(item => item.textContent?.includes('mi355x-a'))!
  expect(card.textContent).toContain('connected')
  expect(text()).not.toContain('minter-token-fixture')

  await click([...card.querySelectorAll('button')].find(button => button.textContent === zh.accessClustersRemove)!)
  expect(server.requests.some(request => request.method === 'DELETE' && request.path === 'gateway/deployment/inference-support-loop/clusters/mi355x-a')).toBe(true)
  expect(text()).toContain(zh.accessClustersDeleteKey)
})

it('shows why a cluster\'s tunnel is down, with the host key the far end presented, and accepts no key on its own', async () => {
  server.gatewayStatus = {
    configured: true, url: 'https://superagent.example', organization: 'example-org', login: 'fixture-user', person: true,
  }
  const fingerprint = 'SHA256:KiERivyeMJOAseyE4ftNMlnzmcetU+mpZDrVGNDtVEA'
  server.clusters = [{ name: 'ric1-rd', context: 'ric1-rd', namespace: 'supercompiler', chips: ['mi350x'], state: 'host-key-changed',
    expiresAt: '2026-12-18T12:00:00Z', hostKeyFingerprint: fingerprint,
    tunnel: { systemd: 'activating (auto-restart)', restarts: 170, lastError: 'Host key verification failed.' } }]
  accessPage()
  await mount()
  const card = all('.dt-access-card').find(item => item.textContent?.includes('ric1-rd'))!
  expect(card.querySelector('.dt-card-head')?.textContent).toContain('host-key-changed')
  expect(card.textContent).toContain(zh.accessClustersTunnel.replace('{systemd}', 'activating (auto-restart)').replace('{restarts}', '170'))
  expect(card.textContent).toContain('Host key verification failed.')
  expect(card.textContent).toContain(zh.accessClustersHostKeyChanged)
  expect(card.querySelector('pre')?.textContent).toBe(fingerprint)
  // The card only reads: a new key is confirmed through the Connect form, as for a new cluster.
  expect(server.requests.filter(request => request.path.includes('/clusters') && request.method !== 'GET')).toEqual([])
})
