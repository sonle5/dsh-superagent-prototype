/** Cloud identity, protected model gateway, deployment credentials, and effective role routes. */
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { SUBSCRIPTION_PROVIDERS, accountProviderId, type ApiResponse, type SubscriptionProvider } from '../app/api.ts'
import { usePoll, type SettingsView } from './api.ts'
import { UsabilityTag, heldBy, type Hold } from './limits.tsx'
import { Button, Icon, Input, Tag } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { AnthropicAccounts, OpenAIAccounts } from './providers.tsx'
import { AccessClusters } from './clusters.tsx'
import { Field, Fields } from './settings-kit.tsx'
import { errorText, when } from './text.ts'
import { Hint, LoadState, Section } from './widgets.tsx'

type ModelProxy = ApiResponse<'GET gateway/model-proxy'>
type AgentDevice = ApiResponse<'POST gateway/deployment/:id/agent-device'>
/** GitHub device-flow statuses that mean the agent account has not entered the code yet. */
const AGENT_PENDING = new Set(['authorization_pending', 'slow_down'])
/** GitHub raises the required device-flow polling interval by 5 s on every `slow_down`. */
const SLOW_DOWN_MS = 5_000
type ProxyProvider = ModelProxy['providers'][number]
type WritableProvider = Extract<ProxyProvider['id'], 'one-nexus' | 'openai'>

const tone = (state: ProxyProvider['state']) => state === 'connected' || state === 'configured' ? 'success'
  : state === 'auth-expired' || state === 'error' ? 'danger' : state === 'missing' ? 'warning' : 'quiet'

function route(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const item = value as Record<string, unknown>
  if (typeof item.provider !== 'string' || typeof item.model !== 'string') return route(item.model)
  return `${item.provider} / ${item.model}${typeof item.reasoningEffort === 'string' ? ` · ${item.reasoningEffort}` : ''}`
}

const authTime = (value: string | undefined, lang: string) => value ? when(value, lang) : undefined

/** The copy of each subscription card's sign-in controls. */
const LOGIN_TEXT = {
  claude: { connect: 'accessClaudeConnect', reconnect: 'accessClaudeReconnect', add: 'accessAnthropicAddAccount',
    waiting: 'accessClaudeWaiting', cancel: 'accessClaudeCancel', linked: 'accessClaudeLinked', link: 'accessClaudeLink',
    expired: 'accessAuthExpired' },
  codex: { connect: 'accessChatGPTConnect', reconnect: 'accessChatGPTReconnect', add: 'accessOpenAIAddAccount',
    waiting: 'accessChatGPTWaiting', cancel: 'accessChatGPTCancel', linked: 'accessChatGPTLinked', link: 'accessChatGPTLink',
    expired: 'accessChatGPTAuthExpired' },
} as const satisfies Record<SubscriptionProvider, Record<string, DshSuperagentKey>>

/** The Anthropic card's state: the shared pool's, or the best account's when every account has its own prefix. */
function cardState(item: ProxyProvider, accounts: ModelProxy['anthropicAccounts']): ProxyProvider['state'] {
  if (item.id !== 'claude' || accounts.length === 0 || accounts.some(account => account.sharedPool)) return item.state
  const rank = ['sign-in-required', 'auth-expired', 'connected'] as const
  return rank[Math.max(...accounts.map(account => rank.indexOf(account.state)))]!
}

export function AccessSettings() {
  const { t, call, deployment, notify } = usePanel()
  const access = usePoll(async () => {
    const gateway = await call('GET gateway/status')
    const proxy = gateway.login ? await call('GET gateway/model-proxy') : undefined
    return { gateway, proxy }
  }, [call], 15_000)
  const control = usePoll(
    () => deployment && access.data?.proxy ? call('GET fleet/:id/providers', { id: deployment.id }) : Promise.resolve(undefined),
    [call, deployment?.id, access.data?.proxy?.baseURL],
  )
  // How the model routes and the GitHub token can be used: the holds and budgets the deployment reports.
  const panel = usePanelData()
  const roles = usePoll(
    () => deployment ? call('GET settings') : Promise.resolve<SettingsView | undefined>(undefined),
    [call, deployment?.id],
  )
  const [agentToken, setAgentToken] = useState('')
  const [pasting, setPasting] = useState(false)
  const [agentDevice, setAgentDevice] = useState<AgentDevice>()
  const [agentLogin, setAgentLogin] = useState<string>()
  // Delay added to GitHub's interval for the current device code; changing usePoll's interval would poll at once.
  const agentSlowDown = useRef(0)
  const agentSession = usePoll(
    async () => {
      if (!deployment || !agentDevice) return undefined
      if (agentSlowDown.current) await new Promise(resolve => setTimeout(resolve, agentSlowDown.current))
      const result = await call('POST gateway/deployment/:id/agent-session',
        { id: deployment.id, body: { device_code: agentDevice.device_code } })
      if ('pending' in result && result.pending === 'slow_down') agentSlowDown.current += SLOW_DOWN_MS
      return result
    },
    [call, deployment?.id, agentDevice?.device_code],
    (agentDevice?.interval ?? 5) * 1000,
  )
  const [provider, setProvider] = useState<WritableProvider>('one-nexus')
  const [providerKey, setProviderKey] = useState('')
  // The one subscription sign-in this page waits for at a time, with its provider page once the gateway gave it.
  const [login, setLogin] = useState<{ provider: SubscriptionProvider; url: string }>()
  const loginStatus = usePoll(
    async () => login
      ? { provider: login.provider, ...await call('GET gateway/model-proxy/:provider/status', { provider: login.provider }) }
      : undefined,
    [login?.provider, call],
    2_000,
  )
  // The gateway adds ready proxy upstreams to every deployment; reloading shows the result here.
  const refreshModels = async () => { await control.reload(); await roles.reload() }
  useEffect(() => {
    if (loginStatus.data?.state === 'connected') {
      setLogin(undefined)
      notify(t(LOGIN_TEXT[loginStatus.data.provider].linked))
      void access.reload()
      void refreshModels()
    } else if (loginStatus.data?.state === 'error') {
      setLogin(undefined)
      if (loginStatus.data.error) notify(loginStatus.data.error)
    }
    // Only a status change refreshes; `refreshModels` is recreated on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [access, loginStatus.data, notify, t])
  useEffect(() => {
    const result = agentSession.data
    if (agentDevice === undefined) return
    if (agentSession.error) {
      setAgentDevice(undefined)
      notify(errorText(agentSession.error))
    } else if (result && 'agentLogin' in result) {
      setAgentDevice(undefined)
      setAgentLogin(result.agentLogin)
      notify(t('accessAgentLinked', { login: result.agentLogin }))
    } else if (result && !AGENT_PENDING.has(result.pending)) {
      setAgentDevice(undefined)
      notify(t('accessAgentDeviceEnded', { status: result.pending }))
    }
  }, [agentDevice, agentSession.data, agentSession.error, notify, t])
  // A different deployment has its own agent account.
  useEffect(() => { setAgentDevice(undefined); setAgentLogin(undefined) }, [deployment?.id])
  const connectAgent = useAction(async () => {
    if (!deployment) return
    const device = await call('POST gateway/deployment/:id/agent-device', { id: deployment.id })
    agentSlowDown.current = 0
    setAgentDevice(device)
  })
  const saveAgent = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!deployment || !agentToken) return
    const saved = await call('POST gateway/deployment/:id/credentials', { id: deployment.id, body: { githubToken: agentToken } })
    setAgentToken('')
    setPasting(false)
    setAgentLogin(saved.agentLogin)
    notify(t('accessAgentLinked', { login: saved.agentLogin }))
  })
  const saveProvider = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!providerKey) return
    await call('PUT gateway/model-proxy/provider/:provider', { provider, body: { apiKey: providerKey } })
    setProviderKey('')
    notify(t('accessProviderSaved'))
  }, { reload: async () => { await access.reload(); await refreshModels() } })
  const signOut = useAction(async () => {
    await call('DELETE gateway/session')
    notify(t('accessSignedOut'))
  }, { reload: access.reload })
  const connect = async (provider: SubscriptionProvider) => {
    const opened = window.open('about:blank', `dsh-${provider}-login`)
    if (opened) opened.opener = null
    try {
      const started = await call('POST gateway/model-proxy/:provider/connect', { provider })
      setLogin({ provider, url: started.url })
      if (opened) opened.location.replace(started.url)
    } catch (failure) {
      opened?.close()
      notify(errorText(failure))
    }
  }
  if (!access.data) return <LoadState error={access.error} loading />
  const gateway = access.data.gateway
  const proxy = access.data.proxy
  const connectedAgent = agentLogin ?? deployment?.agentLogin
  const holds: Hold[] = panel.state?.holds ?? []
  const github = panel.state?.github
  const githubHold = holds.find(hold => hold.kind === 'github')
  const unprotected = proxy ? control.data?.providers.filter(item => item.baseURL && item.baseURL !== proxy.baseURL) ?? [] : []
  return <div className="dt-form dt-access">
    {access.error && <p className="dt-error" role="status">{access.error.message}</p>}
    <p className="dt-hint">{t('accessIntro')}</p>
    <Section title={t('accessHumanTitle')}>
      <div className="dt-access-row">
        <div>
          <strong>{gateway.login ? `@${gateway.login}` : t('gatewaySignedOut')}</strong>
          <p className="dt-hint">{gateway.organization || t('accessHumanHint')}</p>
        </div>
        {gateway.login && <Button variant="outline" size="sm" disabled={signOut.busy}
          onClick={() => { void signOut.run() }}>{t('accessSignOut')}</Button>}
      </div>
    </Section>
    <Section title={t('accessAgentTitle')}>
      <Hint>{t('accessAgentHint')}</Hint>
      <div className="dt-access-row">
        <div>
          <strong>{connectedAgent ? t('accessAgentConnected', { login: connectedAgent }) : t('accessAgentNotConnected')}</strong>
          <UsabilityTag hold={githubHold} />
          {github?.budget && <p className="dt-hint">{t('limitsGithubBudget', { login: github.login,
            remaining: String(github.budget.remaining), limit: String(github.budget.limit || '?'),
            reset: github.budget.resetAt ? t('limitsGithubResets', { at: authTime(github.budget.resetAt, t('lang')) ?? '' }) : '' })}</p>}
          {deployment && <p className="dt-hint dt-mono">{deployment.repository}</p>}
        </div>
        {agentDevice ? <Button variant="ghost" size="sm" onClick={() => setAgentDevice(undefined)}>{t('accessAgentCancel')}</Button>
          : <Button variant={connectedAgent ? 'outline' : 'primary'} size="sm" icon={<Icon name="shield" size={14} />}
            disabled={connectAgent.busy || !deployment} onClick={() => { void connectAgent.run() }}>
            {connectedAgent ? t('accessAgentReconnect') : t('accessAgentConnect')}</Button>}
      </div>
      {agentDevice && <>
        <p className="dt-hint" role="status">{t('accessAgentDevice', { url: agentDevice.verification_uri, code: agentDevice.user_code })}</p>
        <a className="dt-inline-link" href={agentDevice.verification_uri} target="_blank" rel="noopener noreferrer">
          {agentDevice.verification_uri}</a>
        <Hint>{t('accessAgentWaiting')}</Hint>
      </>}
      {!pasting ? <Button variant="ghost" size="sm" disabled={!deployment} onClick={() => setPasting(true)}>
        {t('accessAgentPaste')}</Button>
        : <form className="dt-form" onSubmit={event => { void saveAgent.run(event) }}>
          <Fields disabled={saveAgent.busy || !deployment}>
            <Field label={t('gatewayAgentToken')} hint={deployment?.name}>
              <Input type="password" autoComplete="new-password" value={agentToken} onChange={event => setAgentToken(event.target.value)} />
            </Field>
          </Fields>
          <Button type="submit" variant="primary" disabled={saveAgent.busy || !agentToken || !deployment}>
            {t('accessAgentSave')}</Button>
        </form>}
    </Section>
    <Section title={t('accessModelsTitle')}>
      <Hint>{t('accessModelsHint')}</Hint>
      {!proxy ? <Hint>{t('gatewaySignIn')}</Hint> : <>
        <div className="dt-access-grid">
          {proxy.providers.map(item => {
            // The account hold shows what the credential state cannot: a cooldown, a quota or the last error behind it.
            const profile = control.data?.providers.find(provider => provider.id === item.id)
            const held = heldBy(holds, item.id === 'claude' ? [item.id, ...proxy.anthropicAccounts.map(account => account.id)]
              : item.id === 'codex' ? proxy.openaiAccounts.map(account => accountProviderId('codex', account.prefix)) : [item.id])
            const subscription = SUBSCRIPTION_PROVIDERS.find(provider => provider === item.id)
            const accounts = subscription === 'claude' ? proxy.anthropicAccounts : subscription === 'codex' ? proxy.openaiAccounts : []
            const text = subscription && LOGIN_TEXT[subscription]
            return <article className="dt-card dt-access-card" key={item.id}>
            <div className="dt-card-head"><span className="dt-card-title">{item.label}</span>
              <Tag tone={tone(cardState(item, proxy.anthropicAccounts))}>{cardState(item, proxy.anthropicAccounts)}</Tag>
              <UsabilityTag hold={held} /></div>
            <p className="dt-mono">{item.id}</p>
            {item.id === 'claude' && <AnthropicAccounts accounts={proxy.anthropicAccounts} onRemoved={access.reload} holds={holds}
              behind={profile?.baseURL === proxy.baseURL ? proxy.anthropicAccounts.map(account => account.id) : []} />}
            {item.id === 'codex' && <OpenAIAccounts accounts={proxy.openaiAccounts} onRemoved={access.reload} holds={holds} />}
            {subscription && text && <div className="dt-row-buttons">
              <Button variant={accounts.length ? 'outline' : 'primary'} size="sm" icon={<Icon name="shield" size={14} />}
                disabled={login !== undefined} onClick={() => { void connect(subscription) }}>
                {login?.provider === subscription ? t(text.waiting) : item.state === 'auth-expired' ? t(text.reconnect)
                  : accounts.length ? t(text.add) : t(text.connect)}</Button>
              {login?.provider === subscription && <Button variant="ghost" size="sm" onClick={() => {
                void call('DELETE gateway/model-proxy/:provider/session', { provider: subscription }).finally(() => {
                  setLogin(undefined); void access.reload()
                })
              }}>{t(text.cancel)}</Button>}
            </div>}
            {item.state === 'auth-expired' && <p className="dt-hint">
              {t(text?.expired ?? 'accessAuthExpired', { expiresAt: authTime(item.expiresAt, t('lang')) ?? t('unsetValue') })}
            </p>}
            {text && login?.provider === subscription && <a className="dt-inline-link" href={login.url} target="_blank"
              rel="noopener noreferrer">{t(text.link)}</a>}
          </article> }) }
        </div>
        <form className="dt-form dt-access-provider" onSubmit={event => { void saveProvider.run(event) }}>
          <strong>{t('accessProviderKeyTitle')}</strong>
          <Fields disabled={saveProvider.busy}>
            <Field label={t('accessProvider')}>
              <select className="dt-select" value={provider} onChange={event => setProvider(event.target.value as WritableProvider)}>
                <option value="one-nexus">OneNexus</option>
                <option value="openai">OpenAI</option>
              </select>
            </Field>
            <Field label={t('accessProviderKey')} hint={t('providerKeyHint')}>
              <Input type="password" autoComplete="new-password" value={providerKey}
                onChange={event => setProviderKey(event.target.value)} />
            </Field>
          </Fields>
          <Button type="submit" variant="primary" disabled={saveProvider.busy || !providerKey}>{t('accessProviderSave')}</Button>
        </form>
        {unprotected.length > 0 && <p className="dt-hint" role="status">
          {t('accessUnprotected', { providers: unprotected.map(item => item.id).join(t('listSeparator')) })}</p>}
      </>}
    </Section>
    <AccessClusters signedIn={Boolean(gateway.login)} />
    <Section title={t('accessRolesTitle')}>
      {roles.data ? <dl className="dt-kv dt-access-routes">
        <dt>{t('accessEvalRoute')}</dt><dd>{route(roles.data.blocks.eval.value) ?? t('accessRouteUnset')}</dd>
        <dt>{t('accessExecutorRoute')}</dt><dd>{route(roles.data.blocks.executor.value) ?? t('accessRouteUnset')}</dd>
      </dl> : <Hint>{roles.error?.message ?? t('loading')}</Hint>}
      <Hint>{t('accessRouteHint')}</Hint>
    </Section>
  </div>
}
