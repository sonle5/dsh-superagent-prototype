// @vitest-environment jsdom
import { expect, it, onTestFinished, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { all, click, field, find, mount, remount, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

it('shows every peer deployment with equal lifecycle and management controls', async () => {
  await mount()
  await click(tab(zh['tab.fleet']))
  expect(tab(zh['tab.fleet']).getAttribute('aria-selected')).toBe('true')
  expect(all('.dt-fleet-grid .dt-fleet-card').map(card => card.getAttribute('data-status'))).toEqual(['ready', 'stopped'])
  expect(text()).toContain('onenexus-team/inference-support-loop')
  expect(text()).toContain('onenexus-team/sglang')
  expect(text()).toContain('/Users/alice/src/sglang-superagent')
  expect([...all('.dt-fleet-grid .dt-fleet-card')[0]!.querySelectorAll('button')].map(button => button.textContent)).toEqual([zh.fleetStop,
    zh.fleetRestart, zh.fleetManage])
  expect([...all('.dt-fleet-grid .dt-fleet-card')[1]!.querySelectorAll('button')].map(button => button.textContent)).toEqual([zh.fleetStart,
    zh.fleetManage, zh.fleetRemove])
})

it('removes a gateway deployment only after confirmation and drops its card', async () => {
  await mount()
  await click(tab(zh['tab.fleet']))
  await click(zh.fleetRemove)
  expect(text()).toContain(zh.fleetRemoveMessage.replace('{name}', 'onenexus-team/sglang'))
  expect(server.requests).not.toContainEqual(expect.objectContaining({ method: 'DELETE', path: 'gateway/deployment/sglang' }))
  await click(find(zh.confirm))
  expect(server.requests).toContainEqual(expect.objectContaining({ method: 'DELETE', path: 'gateway/deployment/sglang' }))
  expect(all('.dt-fleet-grid .dt-card-title').map(title => title.textContent)).toEqual(['onenexus-team/inference-support-loop'])
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh.fleetRemoved.replace('{name}', 'onenexus-team/sglang')
    .replace('{archive}', '/srv/dsh-superagent/archive/sglang'))
})

it('does not report the selected deployment poll as a global error on the Fleet control page', async () => {
  server.downDeployment = 'inference-support-loop'
  await mount()
  await click(tab(zh['tab.fleet']))
  expect(document.querySelector('.dt-column > .dt-error')).toBeNull()
  expect(text()).toContain('onenexus-team/inference-support-loop')
})

it('starts a stopped deployment and refreshes its aggregate state', async () => {
  await mount()
  await click(tab(zh['tab.fleet']))
  await click(zh.fleetStart)
  expect(server.requests).toContainEqual({ path: 'fleet/sglang/start', method: 'POST' })
  expect(document.querySelectorAll('.dt-fleet-grid .dt-fleet-card')[1]?.getAttribute('data-status')).toBe('starting')
  expect(document.querySelector('.dt-toast')?.textContent).toBe('Started')
})

it('expands repository health, work, workspace and log details in place', async () => {
  server.fleet.deployments[1]!.health = [{ name: 'github', state: 'error', detail: 'bad token' }]
  server.fleet.deployments[1]!.log = { path: '/srv/logs/sglang.log', tail: 'last useful line' }
  await mount()
  await click(tab(zh['tab.fleet']))
  await click(all('.dt-fleet-details summary')[1]!)
  expect(document.querySelector('.dt-fleet-workspace')).not.toBeNull()
  expect(text()).toContain('bad token')
  expect(text()).toContain('last useful line')
  expect(text()).toContain('http://127.0.0.1:3083')
})

it('renders the fleet in English', async () => {
  await mount(en)
  await click(tab(en['tab.fleet']))
  expect(all('.dt-fleet-grid .dt-card-title').map(title => title.textContent)).toEqual(['onenexus-team/inference-support-loop',
    'onenexus-team/sglang'])
  expect(all('.dt-fleet-grid .dt-tag').map(tag => tag.textContent)).toEqual(['Ready', 'Stopped'])
  expect(all('.dt-fleet-grid .dt-fleet-detail').map(detail => detail.textContent)).toEqual(['Stopped intentionally'])
})

it('names the repository under a card title only when the title does not already show it', async () => {
  server.fleet.deployments[1]!.name = 'onenexus-team/sglang · sglang'
  await mount(en)
  await click(tab(en['tab.fleet']))
  expect(all('.dt-fleet-grid .dt-card-head .dt-row-meta').map(meta => meta.textContent)).toEqual([
    'Profile superagent-inference-support-loop',
    'onenexus-team/sglangProfile superagent-sglang',
  ])
})

it('signs in to a gateway address typed into Fleet when none is configured', async () => {
  await mount(en)
  await click(tab(en['tab.fleet']))
  const address = field<HTMLInputElement>(en.gatewayAddress)
  expect(address.value).toBe('')
  expect((find(en.gatewaySignIn) as HTMLButtonElement).disabled).toBe(true)

  await type(address, ' https://gateway.example ')
  await click(en.gatewaySignIn)
  expect(server.requests).toContainEqual({ path: 'gateway/device', method: 'POST', body: { url: 'https://gateway.example' } })
  expect(text()).toContain('FIX-CODE')

  await click(en.gatewayCompleteSignIn)
  expect(server.requests).toContainEqual({ path: 'gateway/session', method: 'POST', body: { device_code: 'fixture-device-code' } })
  expect(text()).toContain('fixture-user · fixture-org')
  expect(text()).toContain('https://gateway.example')
  expect(all('input').some(input => input.getAttribute('aria-label') === en.gatewayAddress)).toBe(false)
})

it('fills the deployment selector from the deployment list without requesting deployment snapshots', async () => {
  await mount()
  expect([...field<HTMLSelectElement>(zh.deploymentContext).options].map(option => option.value))
    .toEqual(['inference-support-loop', 'sglang'])
  expect(server.requests.some(request => request.path === 'fleet' && request.method === 'GET')).toBe(false)
})

it('adds deployments to the selector as soon as gateway sign-in completes', async () => {
  const signedIn = server.fleet.deployments
  server.fleet.deployments = []
  await mount(en)
  await click(tab(en['tab.fleet']))
  expect([...field<HTMLSelectElement>(en.deploymentContext).options].map(option => option.value)).toEqual([''])
  await type(field<HTMLInputElement>(en.gatewayAddress), 'https://gateway.example')
  await click(en.gatewaySignIn)
  server.fleet.deployments = signedIn
  await click(en.gatewayCompleteSignIn)
  expect([...field<HTMLSelectElement>(en.deploymentContext).options].map(option => option.value))
    .toEqual(['inference-support-loop', 'sglang'])
})

it.each([
  ['saved after a sign-out', true],
  ['configured as the default', false],
])('offers the gateway address %s for sign-in', async (_, configured) => {
  server.gatewayStatus = { configured, url: 'https://superagent.example' }
  await mount(en)
  await click(tab(en['tab.fleet']))
  expect(field<HTMLInputElement>(en.gatewayAddress).value).toBe('https://superagent.example')
  await click(en.gatewaySignIn)
  expect(server.requests).toContainEqual({ path: 'gateway/device', method: 'POST', body: { url: 'https://superagent.example' } })
})

it('removes account creation after the signed-in person account exists', async () => {
  server.gatewayStatus = {
    configured: true,
    url: 'https://superagent.example',
    organization: 'example-org',
    login: 'fixture-user',
    person: false,
  }
  await mount()
  await click(tab(zh['tab.fleet']))
  expect(text()).toContain(zh.gatewayCreatePerson)
  await click(zh.gatewayCreatePerson)
  expect(server.gatewayStatus.person).toBe(true)
  expect(text()).not.toContain(zh.gatewayCreatePerson)
  expect(text()).toContain(zh.gatewayPersonReady)
  expect(server.requests).toContainEqual({ path: 'gateway/person', method: 'POST' })
})

it('tells deployments on one repository apart in the deployment selector', async () => {
  server.fleet.deployments[1]!.name = 'onenexus-team/sglang · sglang'
  await mount()
  expect([...field<HTMLSelectElement>(zh.deploymentContext).options].map(option => option.textContent))
    .toContain('onenexus-team/sglang · sglang')
})

it('switches every management view to the selected deployment and remembers the selection', async () => {
  await mount()
  const selector = field<HTMLSelectElement>(zh.deploymentContext)
  expect([...selector.options].map(option => [option.value, option.textContent])).toEqual([
    ['inference-support-loop', 'onenexus-team/inference-support-loop'],
    ['sglang', 'onenexus-team/sglang'],
  ])

  await type(selector, 'sglang')
  expect(sessionStorage.getItem('dsh-superagent/deployment')).toBe('sglang')
  expect(server.requests.some(request => request.path === 'deployment/sglang/state')).toBe(true)

  await click(tab(zh['tab.settings']))
  expect(server.requests.some(request => request.path === 'deployment/sglang/settings')).toBe(true)

  await remount()
  expect(field<HTMLSelectElement>(zh.deploymentContext).value).toBe('sglang')
})

it('changes only management context without reloading Desktop or rebinding native Sessions', async () => {
  const reload = vi.fn()
  vi.stubGlobal('location', { protocol: 'dsh-app:', reload })
  server.fleet.selected = 'inference-support-loop'
  localStorage.setItem('dsh.sessions.current', '{"sessionId":"inference-session"}')
  onTestFinished(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  await mount()
  await type(field<HTMLSelectElement>(zh.deploymentContext), 'sglang')

  expect(reload).not.toHaveBeenCalled()
  expect(sessionStorage.getItem('dsh-superagent/deployment')).toBe('sglang')
  expect(localStorage.getItem('dsh.sessions.current')).toBe('{"sessionId":"inference-session"}')
  expect(server.requests).toContainEqual({ path: 'deployments/sglang/select', method: 'POST' })
})

it('migrates a stale desktop selection to the first registered deployment without privileging a repository', async () => {
  server.fleet.deployments.reverse()
  sessionStorage.setItem('dsh-superagent/deployment', 'desktop')
  await mount()
  expect(field<HTMLSelectElement>(zh.deploymentContext).value).toBe('sglang')
  expect(sessionStorage.getItem('dsh-superagent/deployment')).toBe('sglang')
  expect(server.requests.some(request => request.path === 'deployment/sglang/state')).toBe(true)
})

it('opens the selected deployment from its Fleet card', async () => {
  await mount()
  await click(tab(zh['tab.fleet']))
  const card = all('.dt-fleet-grid .dt-fleet-card')[1]!
  await click([...card.querySelectorAll('button')].find(button => button.textContent === zh.fleetManage)!)
  expect(tab(zh['tab.overview']).getAttribute('aria-selected')).toBe('true')
  expect(field<HTMLSelectElement>(zh.deploymentContext).value).toBe('sglang')
  expect(server.requests.some(request => request.path === 'deployment/sglang/state')).toBe(true)
})

it('keeps host-level machine limits read-only when a peer deployment is selected', async () => {
  await mount()
  await type(field<HTMLSelectElement>(zh.deploymentContext), 'sglang')
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.deployment'], '.dt-settings-link'))
  expect(text()).toContain(zh.deploymentManagedProfile)
  expect(field<HTMLInputElement>(zh.deploymentPromptMaxChars).disabled).toBe(true)
})
