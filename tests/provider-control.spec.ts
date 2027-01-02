import { beforeEach, expect, it, vi } from 'vitest'
import type { Fleet } from '../src/app/fleet.ts'

const native = vi.hoisted(() => {
  class NativePeerRpcError extends Error {
    constructor(readonly code: string, message: string, readonly details: unknown = {}) {
      super(message)
    }
  }
  class NativePeerHttpError extends Error {
    constructor(readonly status: number, message: string) {
      super(message)
    }
  }
  return { NativePeerRpcError, NativePeerHttpError, nativePeerRpc: vi.fn() }
})
vi.mock('../src/app/native-transport.ts', () => native)

import {
  addProxyProvider, providerControl, resetProvider, saveProvider, setProviderCredential, setTicketProvider, syncProxyProviders,
  unsetTicketProvider,
} from '../src/app/providers.ts'

const target = {
  id: 'inference-support-loop',
  remote: true,
  url: 'https://superagent.example/deployments/inference-support-loop',
  nativeUrl: 'https://superagent.example/deployments/inference-support-loop',
  repository: 'onenexus-team/inference-support-loop',
  profile: 'superagent-inference-support-loop',
  stateDir: '/srv/deployments/inference-support-loop',
  workspace: '/srv/worktrees/inference-support-loop',
  token: 'native-test-token',
}
const managementTarget = vi.fn(async () => target)
const modelProxyStatus = vi.fn(async () => ({
  status: 'ready',
  baseURL: 'http://127.0.0.1:8317/v1',
  providers: [
    { id: 'claude', label: 'Claude', state: 'connected' },
    { id: 'one-nexus', label: 'OneNexus', state: 'missing' },
  ],
  deployments: [{ id: 'inference-support-loop', keyConfigured: true }],
  anthropicAccounts: [] as { id: string; name: string; state: string; sharedPool: boolean; prefix: string }[],
  openaiAccounts: [] as { id: string; name: string; state: string; sharedPool: boolean; prefix: string; plan?: string
    models?: ReturnType<typeof gpt>[] }[],
}))
const createModelProxyKey = vi.fn(async () => ({
  id: 'inference-support-loop',
  value: 'dsh-inference-support-loop-a-new-private-proxy-key',
}))
const revokeModelProxyKey = vi.fn(async () => undefined)
const finalizeModelProxyKey = vi.fn(async () => undefined)
const view = vi.fn(async () => ({ deployments: [{ id: 'inference-support-loop' }] }))
const fleet = {
  managementTarget, modelProxyStatus, createModelProxyKey, revokeModelProxyKey, finalizeModelProxyKey, view,
} as unknown as Fleet
const catalog = {
  default: { provider: 'one-nexus', model: 'glm-5.3', reasoningEffort: 'max' },
  routableProviders: ['one-nexus'],
  failures: [],
  groups: [{ id: 'one-nexus', name: 'One Nexus', models: [{ id: 'glm-5.3', name: 'GLM 5.3' }] }],
}
const profile = {
  displayName: 'One Nexus',
  api: 'openai-completions',
  baseURL: 'https://onenexus.example/v1',
  apiKeyEnv: 'ONENEXUS_API_KEY',
  models: [{ id: 'glm-5.3', name: 'GLM 5.3', contextWindow: 330000, maxTokens: 65000,
    input: ['text'], reasoningEfforts: { high: 'high', max: 'max' } }],
}
let described: Record<string, unknown>

beforeEach(() => {
  native.nativePeerRpc.mockReset()
  managementTarget.mockClear()
  modelProxyStatus.mockClear()
  createModelProxyKey.mockClear()
  revokeModelProxyKey.mockClear()
  finalizeModelProxyKey.mockClear()
  described = {
    writable: true,
    namespaces: [{ ns: 'llm-pi-ai', value: { providers: { 'one-nexus': structuredClone(profile) } },
      user: { providers: { 'one-nexus': structuredClone(profile) } }, revision: 4 }],
  }
  native.nativePeerRpc.mockImplementation(async (_target, method, args) => {
    if (method === 'settings/describe') return structuredClone(described)
    if (method === 'llm/listProviders') return [{ id: 'one-nexus', name: 'One Nexus' }]
    if (method === 'llm/listConfigurableProviders') return [{
      provider: 'one-nexus', displayName: 'One Nexus', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'one-nexus'],
    }]
    if (method === 'models/catalog') return structuredClone(catalog)
    if (method === 'credentials/describe') {
      return Object.fromEntries((args.refs as string[]).map(ref => [ref, { configured: true, source: 'user', writable: true }]))
    }
    if (method === 'settings/mutate') {
      const namespaces = described.namespaces as Array<{ revision: number; value: Record<string, unknown>; user: Record<string, unknown> }>
      const namespace = namespaces[0]!
      if (args.expectedRevision !== namespace.revision) {
        throw new native.NativePeerRpcError('settings/conflict', 'Settings changed. Reload before saving.')
      }
      const ops = args.ops as Array<{ op: 'set' | 'unset'; path: string[]; value?: unknown }>
      for (const op of ops) {
        if (op.op === 'set') {
          const providers = ((namespace.value.providers ??= {}) as Record<string, unknown>)
          providers[op.path[1]!] = op.value
        } else {
          const providers = namespace.value.providers as Record<string, unknown>
          delete providers[op.path[1]!]
        }
      }
      namespace.revision++
      return { revision: namespace.revision }
    }
    if (method === 'credentials/set') return {}
    throw new Error(`Unexpected RPC ${method}`)
  })
})

it('reads one deployment provider view with credential presence but no secret material', async () => {
  const view = await providerControl(fleet, 'inference-support-loop')
  expect(managementTarget).toHaveBeenCalledWith('inference-support-loop')
  expect(view).toMatchObject({
    writable: true,
    revision: 4,
    providers: [{
      id: 'one-nexus',
      displayName: 'One Nexus',
      credentialRef: 'ONENEXUS_API_KEY',
      credential: { configured: true, source: 'user', writable: true },
      models: [{ id: 'glm-5.3', contextWindow: 330000, maxTokens: 65000, reasoning: true, image: false }],
      active: true,
      configured: true,
      removable: true,
    }],
  })
  expect(JSON.stringify(view)).not.toMatch(/apiKey(?:[^E]|$)/)
  expect(view.catalog).toEqual(catalog)
  expect(native.nativePeerRpc.mock.calls.map(([, method]) => method)).not.toContain('session/modelCatalog')
})

it('falls back to session/modelCatalog only when a 0.2.x deployment answers 404 for models/catalog', async () => {
  const defaultImplementation = native.nativePeerRpc.getMockImplementation()!
  native.nativePeerRpc.mockImplementation(async (target, method, args) => {
    if (method === 'models/catalog') throw new native.NativePeerHttpError(404, '404 from inference-support-loop')
    if (method === 'session/modelCatalog') return structuredClone(catalog)
    return defaultImplementation(target, method, args)
  })
  const view = await providerControl(fleet, 'inference-support-loop')
  expect(view.catalog).toEqual(catalog)
  expect(native.nativePeerRpc.mock.calls.map(([, method]) => method)).toContain('session/modelCatalog')
})

it('surfaces a session/modelCatalog error instead of masking it with the 404 for models/catalog', async () => {
  const defaultImplementation = native.nativePeerRpc.getMockImplementation()!
  native.nativePeerRpc.mockImplementation(async (target, method, args) => {
    if (method === 'models/catalog') throw new native.NativePeerHttpError(404, '404 from inference-support-loop')
    if (method === 'session/modelCatalog') throw new native.NativePeerRpcError('session/agent-busy', 'session is owned by subagent routing')
    return defaultImplementation(target, method, args)
  })
  await expect(providerControl(fleet, 'inference-support-loop')).rejects.toThrow('session is owned by subagent routing')
})

it('reports a models/catalog failure without calling the removed session endpoint', async () => {
  const defaultImplementation = native.nativePeerRpc.getMockImplementation()!
  native.nativePeerRpc.mockImplementation(async (target, method, args) => {
    if (method === 'models/catalog') {
      throw new native.NativePeerRpcError('models/provider-credentials-unavailable', 'provider credentials are unavailable')
    }
    return defaultImplementation(target, method, args)
  })
  await expect(providerControl(fleet, 'inference-support-loop')).rejects.toThrow('provider credentials are unavailable')
  expect(native.nativePeerRpc.mock.calls.map(([, method]) => method)).not.toContain('session/modelCatalog')
})

it('creates or replaces a provider and stores its key only through the credential RPC', async () => {
  const view = await saveProvider(fleet, 'inference-support-loop', 'cpa', {
    displayName: 'Claude via CPA',
    api: 'openai-completions',
    baseURL: 'https://cpa.example/v1',
    credentialRef: 'CPA_API_KEY',
    apiKey: 'sk-private-provider-key',
    models: [{ id: 'claude-opus-5-5(auto)', name: 'Claude Opus 5.5', maxTokens: 65000, reasoning: true, image: true }],
    revision: 4,
  })
  const mutate = native.nativePeerRpc.mock.calls.find(([, method]) => method === 'settings/mutate')
  const set = native.nativePeerRpc.mock.calls.find(([, method]) => method === 'credentials/set')
  expect(mutate?.[2]).toMatchObject({
    ns: 'llm-pi-ai',
    expectedRevision: 4,
    ops: [{ op: 'set', path: ['providers', 'cpa'], value: {
      displayName: 'Claude via CPA',
      apiKeyEnv: 'CPA_API_KEY',
      compat: { maxTokensField: 'max_tokens', supportsReasoningEffort: true, thinkingFormat: 'openai' },
    } }],
  })
  expect(JSON.stringify(mutate?.[2])).not.toContain('sk-private-provider-key')
  expect(set?.[2]).toEqual({ ref: 'CPA_API_KEY', value: 'sk-private-provider-key' })
  expect(JSON.stringify(view)).not.toContain('sk-private-provider-key')
})

it('maps DSH revision conflicts to an HTTP conflict without mutating credentials', async () => {
  await expect(saveProvider(fleet, 'inference-support-loop', 'one-nexus', {
    displayName: 'Changed',
    api: 'openai-completions',
    baseURL: 'https://onenexus.example/v1',
    credentialRef: 'ONENEXUS_API_KEY',
    apiKey: 'sk-must-not-be-stored',
    models: [{ id: 'glm-5.3', name: 'GLM 5.3', reasoning: true, image: false }],
    revision: 3,
  })).rejects.toMatchObject({ status: 409 })
  expect(native.nativePeerRpc.mock.calls.some(([, method]) => method === 'credentials/set')).toBe(false)
})

it('rotates the existing credential reference and resets only a user-layer override', async () => {
  const rotated = await setProviderCredential(fleet, 'inference-support-loop', 'one-nexus', { value: 'sk-rotated-key' })
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'credentials/set',
    { ref: 'ONENEXUS_API_KEY', value: 'sk-rotated-key' })
  expect(JSON.stringify(rotated)).not.toContain('sk-rotated-key')

  await resetProvider(fleet, 'inference-support-loop', 'one-nexus', { revision: 4 })
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'settings/mutate', {
    ns: 'llm-pi-ai',
    ops: [{ op: 'unset', path: ['providers', 'one-nexus'] }],
    expectedRevision: 4,
  })
})

const emptyDeployment = () => {
  described = { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers: {} }, user: { providers: {} }, revision: 4 }] }
}

it('adds a connected proxy provider to an empty deployment with a new protected proxy key', async () => {
  emptyDeployment()
  const view = await addProxyProvider(fleet, 'inference-support-loop', 'claude')
  const set = native.nativePeerRpc.mock.calls.find(([, method]) => method === 'credentials/set')
  const ref = (set?.[2] as { ref: string }).ref
  expect(ref).toMatch(/^DSH_MODEL_PROXY_INFERENCE_SUPPORT_LOOP_[A-F0-9]{8}$/)
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'settings/mutate', {
    ns: 'llm-pi-ai', expectedRevision: 4,
    ops: [{ op: 'set', path: ['providers', 'claude'], value: expect.objectContaining({
      displayName: 'Claude', api: 'openai-completions', baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: ref,
    }) }],
  })
  expect(finalizeModelProxyKey).toHaveBeenCalledWith('inference-support-loop', 'dsh-inference-support-loop-a-new-private-proxy-key')
  expect(view.providers).toEqual([expect.objectContaining({ id: 'claude', credentialRef: ref })])
  expect(JSON.stringify(view)).not.toContain('dsh-inference-support-loop-a-new-private-proxy-key')
})

it('reuses the deployment\'s configured proxy credential instead of issuing another proxy key', async () => {
  const proxied = { ...structuredClone(profile), baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING' }
  described = { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers: { 'one-nexus': proxied } },
    user: { providers: { 'one-nexus': proxied } }, revision: 4 }] }
  await addProxyProvider(fleet, 'inference-support-loop', 'claude')
  expect(createModelProxyKey).not.toHaveBeenCalled()
  expect(native.nativePeerRpc).not.toHaveBeenCalledWith(target, 'credentials/set', expect.anything())
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'settings/mutate', expect.objectContaining({
    ops: [{ op: 'set', path: ['providers', 'claude'], value: expect.objectContaining({ apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING' }) }],
  }))
})

it('moves direct-key profiles behind the proxy with the added provider and retires their worker-readable key', async () => {
  const view = await addProxyProvider(fleet, 'inference-support-loop', 'claude')
  const ref = (native.nativePeerRpc.mock.calls.find(([, method]) => method === 'credentials/set')?.[2] as { ref: string }).ref
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'settings/mutate', {
    ns: 'llm-pi-ai', expectedRevision: 4,
    ops: [
      { op: 'set', path: ['providers', 'claude'], value: expect.objectContaining({ apiKeyEnv: ref }) },
      { op: 'set', path: ['providers', 'one-nexus'], value: expect.objectContaining({
        baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: ref, compat: expect.objectContaining({ thinkingFormat: 'openai' }) }) },
    ],
  })
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'credentials/unset', { ref: 'ONENEXUS_API_KEY' })
  expect(view.providers.map(item => item.baseURL)).toEqual(['http://127.0.0.1:8317/v1', 'http://127.0.0.1:8317/v1'])
})

it('sets up One Nexus in one step with OpenAI\'s reasoning effort and DeepSeek V4.1 Flash capped at 65,000 output tokens', async () => {
  emptyDeployment()
  const status = await modelProxyStatus()
  modelProxyStatus.mockResolvedValueOnce({ ...status,
    providers: [{ id: 'claude', label: 'Claude', state: 'missing' }, { id: 'one-nexus', label: 'OneNexus', state: 'connected' }] })
  await addProxyProvider(fleet, 'inference-support-loop', 'one-nexus')
  const providers = (described.namespaces as Array<{ value: { providers: Record<string, Record<string, unknown>> } }>)[0]!.value.providers
  expect(providers['one-nexus']).toMatchObject({ compat: { thinkingFormat: 'openai' },
    models: expect.arrayContaining([expect.objectContaining({ id: 'dsv41f', maxTokens: 65000 })]) })
})

it('saves a One Nexus provider from the form with OpenAI\'s reasoning effort', async () => {
  await saveProvider(fleet, 'inference-support-loop', 'one-nexus', {
    displayName: 'One Nexus', api: 'openai-completions', baseURL: 'https://catalog.onenexus.cloud/v1', credentialRef: 'ONENEXUS_API_KEY',
    models: [{ id: 'dsv41f', name: 'DeepSeek V4.1 Flash', maxTokens: 65000, reasoning: true, image: false }], revision: 4,
  })
  const mutate = native.nativePeerRpc.mock.calls.find(([, method]) => method === 'settings/mutate')
  expect(mutate?.[2]).toMatchObject({ ops: [{ op: 'set', path: ['providers', 'one-nexus'], value: { compat: { thinkingFormat: 'openai' } } }] })
})

it('refuses one-step setup until the provider is connected to the model proxy', async () => {
  emptyDeployment()
  await expect(addProxyProvider(fleet, 'inference-support-loop', 'one-nexus'))
    .rejects.toMatchObject({ status: 409, message: 'OneNexus is not connected to the model proxy' })
  await expect(addProxyProvider(fleet, 'inference-support-loop', 'openai')).rejects.toMatchObject({ status: 404 })
  expect(createModelProxyKey).not.toHaveBeenCalled()
  expect(native.nativePeerRpc).not.toHaveBeenCalledWith(target, 'settings/mutate', expect.anything())
})

it('removes the new provider, credential, and proxy key when one-step setup cannot be finalized', async () => {
  emptyDeployment()
  finalizeModelProxyKey.mockRejectedValueOnce(new Error('proxy key finalization failed'))
  await expect(addProxyProvider(fleet, 'inference-support-loop', 'claude')).rejects.toThrow('proxy key finalization failed')
  const ref = (native.nativePeerRpc.mock.calls.find(([, method]) => method === 'credentials/set')?.[2] as { ref: string }).ref
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'settings/mutate', {
    ns: 'llm-pi-ai', ops: [{ op: 'unset', path: ['providers', 'claude'] }], expectedRevision: 5,
  })
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'credentials/unset', { ref })
  expect(revokeModelProxyKey).toHaveBeenCalledWith('inference-support-loop', 'dsh-inference-support-loop-a-new-private-proxy-key')
})

it('adds each ready proxy upstream to every fleet deployment that lacks it and leaves proxied ones unchanged', async () => {
  emptyDeployment()
  expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: ['claude'] }])
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'settings/mutate', expect.objectContaining({
    ops: [expect.objectContaining({ path: ['providers', 'claude'] })],
  }))

  native.nativePeerRpc.mockClear()
  const proxied = { ...structuredClone(profile), baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING' }
  described = { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers: { claude: proxied } },
    user: { providers: { claude: proxied } }, revision: 4 }] }
  expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: [] }])
  expect(native.nativePeerRpc).not.toHaveBeenCalledWith(target, 'settings/mutate', expect.anything())
})

it('adds one provider per connected Anthropic account with the proxy credential and removes it once the account is gone', async () => {
  const proxied = { ...structuredClone(profile), baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING' }
  described = { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers: { claude: proxied } },
    user: { providers: { claude: proxied } }, revision: 4 }] }
  const status = await modelProxyStatus()
  const accounts = [
    { id: 'claude-bob@example.com.json', name: 'bob@example.com', state: 'connected', sharedPool: true, prefix: 'bob' },
    { id: 'claude-carol@example.com.json', name: 'carol@example.com', state: 'auth-expired', sharedPool: true, prefix: 'carol' },
    { id: 'claude-dave.json', name: 'dave', state: 'connected', sharedPool: true, prefix: '' },
  ]
  modelProxyStatus.mockResolvedValueOnce({ ...status, anthropicAccounts: accounts })
  expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: ['claude-bob'] }])
  const providers = (described.namespaces as Array<{ value: { providers: Record<string, Record<string, unknown>> } }>)[0]!.value.providers
  expect(providers['claude-bob']).toMatchObject({ displayName: 'Claude · bob@example.com', baseURL: 'http://127.0.0.1:8317/v1',
    apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING', compat: expect.objectContaining({ supportsReasoningEffort: true }) })
  const models = providers['claude-bob']!.models as Array<{ id: string; reasoningEfforts: Record<string, string> }>
  expect(models.map(model => model.id)).toEqual(['bob/claude-opus-5-5', 'bob/claude-sonnet-5-5', 'bob/claude-haiku-5-5',
    'bob/claude-fable-5-2'])
  expect(models[0]!.reasoningEfforts).toEqual({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
  expect(Object.keys(providers).sort()).toEqual(['claude', 'claude-bob'])

  native.nativePeerRpc.mockClear()
  modelProxyStatus.mockResolvedValueOnce({ ...status, anthropicAccounts: accounts })
  expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: [] }])
  expect(native.nativePeerRpc).not.toHaveBeenCalledWith(target, 'settings/mutate', expect.anything())

  modelProxyStatus.mockResolvedValueOnce({ ...status, anthropicAccounts: [] })
  expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: [] }])
  expect(Object.keys(providers)).toEqual(['claude'])
})

it('replaces the pooled Anthropic profile with account profiles once the shared pool has no account', async () => {
  const proxied = { ...structuredClone(profile), baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING' }
  described = { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers: { claude: proxied, 'one-nexus': proxied } },
    user: { providers: { claude: proxied, 'one-nexus': proxied } }, revision: 4 }] }
  const status = await modelProxyStatus()
  modelProxyStatus.mockResolvedValueOnce({ ...status,
    providers: [{ id: 'claude', label: 'Claude', state: 'missing' }, { id: 'one-nexus', label: 'OneNexus', state: 'configured' }],
    anthropicAccounts: [{ id: 'claude-bob.json', name: 'bob@example.com', state: 'connected', sharedPool: false, prefix: 'bob' }] })
  expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: ['claude-bob'] }])
  expect(createModelProxyKey).not.toHaveBeenCalled()
  const providers = (described.namespaces as Array<{ value: { providers: Record<string, Record<string, unknown>> } }>)[0]!.value.providers
  expect(Object.keys(providers).sort()).toEqual(['claude-bob', 'one-nexus'])
  expect(providers['claude-bob']).toMatchObject({ apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING',
    models: expect.arrayContaining([expect.objectContaining({ id: 'bob/claude-opus-5-5' })]) })
})

it('adds one provider per connected OpenAI account with the models the proxy serves it, beside the pooled Anthropic profile', async () => {
  const proxied = { ...structuredClone(profile), baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING' }
  described = { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers: { claude: proxied } },
    user: { providers: { claude: proxied } }, revision: 4 }] }
  const status = await modelProxyStatus()
  const providers = [{ id: 'claude', label: 'Anthropic', state: 'missing' }, { id: 'codex', label: 'ChatGPT', state: 'connected' }]
  const accounts = [
    { id: 'codex-1a2b3c4d-bob@example.com-plus.json', name: 'bob@example.com', state: 'connected', sharedPool: false, prefix: 'bob',
      plan: 'plus', models: [gpt('gpt-6.3-astra', 'GPT 6.3 Astra', 272000),
        gpt('gpt-5.6-sol', 'GPT 5.6 Sol', 921000, ['low', 'max', 'ultra'])] },
    { id: 'codex-5e6f7a8b-carol@example.com-free.json', name: 'carol@example.com', state: 'connected', sharedPool: false,
      prefix: 'carol', plan: 'free', models: [gpt('gpt-6.1-terra', 'GPT 6.1 Terra', 500000, [])] },
    { id: 'codex-9c0d1e2f-dave@example.com-pro.json', name: 'dave@example.com', state: 'auth-expired', sharedPool: false,
      prefix: 'dave', plan: 'pro', models: [gpt('gpt-6.1-sol', 'GPT 6.1 Sol', 272000)] },
    { id: 'codex-3a4b5c6d-erin@example.com-pro.json', name: 'erin@example.com', state: 'connected', sharedPool: true, prefix: '' },
  ]
  modelProxyStatus.mockResolvedValueOnce({ ...status, providers, openaiAccounts: accounts })
  expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: ['codex-bob', 'codex-carol'] }])
  expect(createModelProxyKey).not.toHaveBeenCalled()
  const profiles = providersOf()
  // No Anthropic account has a profile of its own, so the pooled one stays though its pool is empty.
  expect(Object.keys(profiles).sort()).toEqual(['claude', 'codex-bob', 'codex-carol'])
  expect(profiles['codex-bob']).toMatchObject({ displayName: 'ChatGPT · bob@example.com', api: 'openai-completions',
    baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING',
    compat: { maxTokensField: 'max_tokens', supportsReasoningEffort: true, thinkingFormat: 'openai' } })
  const models = profiles['codex-bob']!.models as Array<{ id: string; contextWindow: number; reasoningEfforts: unknown }>
  expect(models.map(model => [model.id, model.contextWindow])).toEqual([['bob/gpt-6.3-astra', 272000], ['bob/gpt-5.6-sol', 921000]])
  expect(models[0]).toEqual({ id: 'bob/gpt-6.3-astra', name: 'GPT 6.3 Astra', contextWindow: 272000, maxTokens: 128000,
    input: ['text', 'image'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } })
  // A level a DSH profile does not accept is left out.
  expect(models[1]!.reasoningEfforts).toEqual({ low: 'low', max: 'max' })
  // A model without reasoning efforts does not reason.
  expect(profiles['codex-carol']!.models).toEqual([{ id: 'carol/gpt-6.1-terra', name: 'GPT 6.1 Terra', contextWindow: 500000,
    maxTokens: 128000, input: ['text', 'image'], reasoningEfforts: false }])

  modelProxyStatus.mockResolvedValueOnce({ ...status, providers, openaiAccounts: [] })
  expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: [] }])
  expect(Object.keys(providersOf())).toEqual(['claude'])
})

it('keeps an OpenAI account\'s profile while its models are not reported', async () => {
  const proxied = { ...structuredClone(profile), baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING' }
  described = { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers: { claude: proxied } },
    user: { providers: { claude: proxied } }, revision: 4 }] }
  const status = await modelProxyStatus()
  const bob = { id: 'codex-1a2b3c4d-bob@example.com-plus.json', name: 'bob@example.com', state: 'connected', sharedPool: false,
    prefix: 'bob', plan: 'plus' }
  modelProxyStatus.mockResolvedValueOnce({ ...status, openaiAccounts: [{ ...bob, models: [gpt('gpt-6.1-sol', 'GPT 6.1 Sol', 272000)] }] })
  await syncProxyProviders(fleet)
  const kept = providersOf()['codex-bob']
  expect(kept).toBeDefined()
  // A gateway that predates account models reports none, and the proxy lists none until it has registered the account.
  for (const models of [undefined, []]) {
    modelProxyStatus.mockResolvedValueOnce({ ...status, openaiAccounts: [models === undefined ? bob : { ...bob, models }] })
    expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: [] }])
    expect(providersOf()['codex-bob']).toEqual(kept)
  }
})

it('keeps the entry, with the limits a person set, of each model an account still serves as its models change', async () => {
  const proxied = { ...structuredClone(profile), baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING' }
  described = { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers: { claude: proxied } },
    user: { providers: { claude: proxied } }, revision: 4 }] }
  const status = await modelProxyStatus()
  const bob = { id: 'codex-1a2b3c4d-bob@example.com-plus.json', name: 'bob@example.com', state: 'connected', sharedPool: false,
    prefix: 'bob', plan: 'plus' }
  modelProxyStatus.mockResolvedValueOnce({ ...status, openaiAccounts: [{ ...bob,
    models: [gpt('gpt-6.3-astra', 'GPT 6.3 Astra', 272000), gpt('gpt-5.6-sol', 'GPT 5.6 Sol', 921000)] }] })
  await syncProxyProviders(fleet)
  // The person lowers GPT 5.6 Sol to their plan's context window in the provider form.
  await saveProvider(fleet, 'inference-support-loop', 'codex-bob', {
    displayName: 'ChatGPT · bob@example.com', api: 'openai-completions', baseURL: 'http://127.0.0.1:8317/v1',
    credentialRef: 'DSH_MODEL_PROXY_EXISTING', revision: (described.namespaces as { revision: number }[])[0]!.revision,
    models: [{ id: 'bob/gpt-6.3-astra', name: 'GPT 6.3 Astra', contextWindow: 272000, maxTokens: 128000, reasoning: true, image: true },
      { id: 'bob/gpt-5.6-sol', name: 'GPT 5.6 Sol', contextWindow: 372000, maxTokens: 128000, reasoning: true, image: true }],
  })
  const edited = (providersOf()['codex-bob']!.models as Record<string, unknown>[])[1]
  expect(edited).toMatchObject({ id: 'bob/gpt-5.6-sol', contextWindow: 372000 })

  // The proxy stops serving GPT 6.3 Astra to the account and starts serving GPT 6.2 Sol.
  modelProxyStatus.mockResolvedValueOnce({ ...status, openaiAccounts: [{ ...bob,
    models: [gpt('gpt-5.6-sol', 'GPT 5.6 Sol', 921000), gpt('gpt-6.2-sol', 'GPT 6.2 Sol', 500000)] }] })
  expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: [] }])
  expect(providersOf()['codex-bob']!.models).toEqual([edited, { id: 'bob/gpt-6.2-sol', name: 'GPT 6.2 Sol', contextWindow: 500000,
    maxTokens: 128000, input: ['text', 'image'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } }])
})

it('routes a metered Ticket through an OpenAI account\'s profile, whose prefixed models the meter forwards to the proxy', async () => {
  const proxied = { ...structuredClone(profile), baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_EXISTING' }
  described = { writable: true, namespaces: [{ ns: 'llm-pi-ai', value: { providers: { claude: proxied } },
    user: { providers: { claude: proxied } }, revision: 4 }] }
  const status = await modelProxyStatus()
  modelProxyStatus.mockResolvedValueOnce({ ...status, openaiAccounts: [{ id: 'codex-1a2b3c4d-bob@example.com-plus.json',
    name: 'bob@example.com', state: 'connected', sharedPool: false, prefix: 'bob', plan: 'plus',
    models: [gpt('gpt-6.1-sol', 'GPT 6.1 Sol', 272000)] }] })
  await syncProxyProviders(fleet)
  await expect(setTicketProvider(target, 'http://127.0.0.1:8317/v1', TICKET, 'codex-bob',
    { baseURL: 'http://127.0.0.1:8411/v1', key: METER_KEY })).resolves.toBe(TICKET_PROFILE)
  expect(providersOf()[TICKET_PROFILE]).toEqual({ ...providersOf()['codex-bob'], displayName: 'ChatGPT · bob@example.com · Ticket 01234567',
    baseURL: 'http://127.0.0.1:8411/v1', apiKeyEnv: TICKET_REF })
  expect((providersOf()[TICKET_PROFILE]!.models as Array<{ id: string }>)[0]!.id).toBe('bob/gpt-6.1-sol')
})

it('gives account profiles a new protected proxy key on a deployment without a proxied profile', async () => {
  emptyDeployment()
  const status = await modelProxyStatus()
  modelProxyStatus.mockResolvedValueOnce({ ...status, providers: [{ id: 'claude', label: 'Claude', state: 'missing' }],
    anthropicAccounts: [{ id: 'claude-bob.json', name: 'bob@example.com', state: 'connected', sharedPool: false, prefix: 'bob' }] })
  expect(await syncProxyProviders(fleet)).toEqual([{ id: 'inference-support-loop', added: ['claude-bob'] }])
  const ref = (native.nativePeerRpc.mock.calls.find(([, method]) => method === 'credentials/set')?.[2] as { ref: string }).ref
  expect(finalizeModelProxyKey).toHaveBeenCalledWith('inference-support-loop', 'dsh-inference-support-loop-a-new-private-proxy-key')
  const providers = (described.namespaces as Array<{ value: { providers: Record<string, Record<string, unknown>> } }>)[0]!.value.providers
  expect(Object.keys(providers)).toEqual(['claude-bob'])
  expect(providers['claude-bob']).toMatchObject({ apiKeyEnv: ref })
})

it('reports one deployment\'s failure without stopping the others, and adds nothing without a ready proxy', async () => {
  emptyDeployment()
  managementTarget.mockRejectedValueOnce(new Error('Deployment not found: gone'))
  expect(await syncProxyProviders(fleet, ['gone', 'inference-support-loop'])).toEqual([
    { id: 'gone', added: [], error: 'Deployment not found: gone' },
    { id: 'inference-support-loop', added: ['claude'] },
  ])

  native.nativePeerRpc.mockClear()
  modelProxyStatus.mockRejectedValueOnce(new Error('Gateway sign-in required'))
  expect(await syncProxyProviders(fleet)).toEqual([])
  modelProxyStatus.mockResolvedValueOnce({ status: 'unavailable', baseURL: '', providers: [], deployments: [], anthropicAccounts: [],
    openaiAccounts: [] })
  expect(await syncProxyProviders(fleet)).toEqual([])
  expect(native.nativePeerRpc).not.toHaveBeenCalled()
})

const TICKET = '0123456789abcdef0123456789abcdef'
const TICKET_PROFILE = `dsh-ticket-${TICKET}`, TICKET_REF = 'DSH_TICKET_KEY_0123456789ABCDEF0123456789ABCDEF'
const METER_KEY = `dsh-t-${TICKET}-private-meter-key-000000`
/** A deployment whose Executor provider `claude-proxy` calls the model proxy, beside `one-nexus`, which calls its upstream directly. */
function proxiedDeployment(): void {
  const namespace = (described.namespaces as { value: { providers: Record<string, unknown> } }[])[0]!
  namespace.value.providers['claude-proxy'] = { ...structuredClone(profile), displayName: 'Claude', baseURL: 'http://127.0.0.1:8317/v1',
    apiKeyEnv: 'DSH_MODEL_PROXY_KEY' }
  const answer = native.nativePeerRpc.getMockImplementation()!
  native.nativePeerRpc.mockImplementation(async (rpcTarget, method, args) => method === 'credentials/unset' ? {} : answer(rpcTarget, method, args))
}
const providersOf = () => (described.namespaces as { value: { providers: Record<string, Record<string, unknown>> } }[])[0]!.value.providers
/** One chat model as the model proxy reports it for an OpenAI account. */
function gpt(id: string, name: string, contextWindow: number, efforts = ['low', 'medium', 'high', 'xhigh', 'max']) {
  return { id, name, contextWindow, maxTokens: 128000, input: ['text', 'image'], efforts }
}

it('routes one Ticket through the meter with a copy of the Executor\'s proxied profile and a key of its own, and removes both', async () => {
  proxiedDeployment()
  await expect(setTicketProvider(target, 'http://127.0.0.1:8317/v1', TICKET, 'claude-proxy',
    { baseURL: 'http://127.0.0.1:8411/v1', key: METER_KEY })).resolves.toBe(TICKET_PROFILE)
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'credentials/set', { ref: TICKET_REF, value: METER_KEY })
  expect(providersOf()[TICKET_PROFILE]).toEqual({ ...profile, displayName: 'Claude · Ticket 01234567', baseURL: 'http://127.0.0.1:8411/v1',
    apiKeyEnv: TICKET_REF })
  // The proxied profile stays as it was, and the key reaches the deployment only through its credential.
  expect(providersOf()['claude-proxy']).toMatchObject({ baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_KEY' })
  const mutations = native.nativePeerRpc.mock.calls.filter(([, method]) => method === 'settings/mutate')
  expect(mutations).toHaveLength(1)
  expect(mutations[0]![2]).toMatchObject({ expectedRevision: 4 })
  expect(JSON.stringify(mutations)).not.toContain(METER_KEY)

  await unsetTicketProvider(target, TICKET)
  expect(providersOf()).not.toHaveProperty(TICKET_PROFILE)
  expect(native.nativePeerRpc).toHaveBeenLastCalledWith(target, 'credentials/unset', { ref: TICKET_REF })
  // Removing it again, as a retried end does, only unsets its credential.
  native.nativePeerRpc.mockClear()
  await unsetTicketProvider(target, TICKET)
  expect(native.nativePeerRpc.mock.calls.map(([, method]) => method)).toEqual(['settings/describe', 'credentials/unset'])
})

it('keys no Ticket on a provider that does not call the model proxy, or on one the deployment lacks', async () => {
  proxiedDeployment()
  const meter = { baseURL: 'http://127.0.0.1:8411/v1', key: METER_KEY }
  await expect(setTicketProvider(target, 'http://127.0.0.1:8317/v1', TICKET, 'one-nexus', meter)).rejects.toMatchObject({ status: 409,
    message: 'Provider one-nexus does not call the model proxy, the only upstream of the Ticket meter' })
  await expect(setTicketProvider(target, 'http://127.0.0.1:8317/v1', TICKET, 'missing', meter)).rejects.toMatchObject({ status: 404,
    message: 'Provider not found: missing' })
  expect(native.nativePeerRpc.mock.calls.map(([, method]) => method)).toEqual(['settings/describe', 'settings/describe'])
})

it('leaves a Ticket\'s meter profile and its key in place when it moves direct profiles behind the proxy', async () => {
  proxiedDeployment()
  await setTicketProvider(target, 'http://127.0.0.1:8317/v1', TICKET, 'claude-proxy', { baseURL: 'http://127.0.0.1:8411/v1', key: METER_KEY })
  native.nativePeerRpc.mockClear()
  await addProxyProvider(fleet, 'inference-support-loop', 'claude')
  // The direct profile moved behind the proxy; the Ticket's stayed on the meter with its own key.
  expect(providersOf()['one-nexus']).toMatchObject({ baseURL: 'http://127.0.0.1:8317/v1', apiKeyEnv: 'DSH_MODEL_PROXY_KEY' })
  expect(providersOf()[TICKET_PROFILE]).toMatchObject({ baseURL: 'http://127.0.0.1:8411/v1', apiKeyEnv: TICKET_REF })
  expect(native.nativePeerRpc).toHaveBeenCalledWith(target, 'credentials/unset', { ref: 'ONENEXUS_API_KEY' })
  expect(native.nativePeerRpc).not.toHaveBeenCalledWith(target, 'credentials/unset', { ref: TICKET_REF })
})
