// @vitest-environment jsdom
// A Ticket's live page: in its frames, on the Ticket page, and beside its worker's conversation.
import { act, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { LivePage } from '../src/app/live-page.ts'
import { apply } from '../src/client/index.tsx'
import { zh } from '../src/client/locales.ts'
import { nativeSessionId, workerTicket } from '../src/client/native-id.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { all, at, click, field, find, mount, settle, text, translator, type as enter, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const PAGE: LivePage = { title: 'Machines', html: '<!doctype html><p>8 of 8</p><script>draw()</script>', data: { free: 8 }, at: '2026-12-22T10:00:00Z', drawing: 'first' }
/** Opens the page of a Ticket of its own, as this window remembers the last live page of each Ticket. */
async function open(id: string, view: typeof server.livePages[string]) {
  server.ticketDetails[id] = { ...server.ticketDetails.t1!, id }
  server.livePages[id] = view
  at({ page: 'execution', id })
  await mount()
}
/** The next poll, now: a window that comes back on screen asks at once. */
async function poll() {
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
}
const frame = () => document.querySelector<HTMLIFrameElement>('.dt-live-frame')
const say = (data: object, source: Window | null = frame()!.contentWindow) =>
  act(async () => { window.dispatchEvent(new MessageEvent('message', { source, data: { jsonrpc: '2.0', ...data } })) })
const asked = (id: string) => server.requests.filter(request => request.path.includes(`tickets/${id}/live-page`)).map(request => request.path)

it('draws a page in frames without an origin or an address, tells it its data and the app\'s theme, and refuses everything else', async () => {
  document.body.style.setProperty('--dsw-alias-label-primary', '#15171c')
  await open('frames', { live: true, page: PAGE })
  expect(find('Machines', '.dt-section-name')).toBeDefined()
  expect(frame()!.getAttribute('sandbox')).toBe('allow-scripts')
  // The outer frame's rules hold for the inner one too, which gets the HTML as it was printed.
  const outer = new DOMParser().parseFromString(frame()!.srcdoc, 'text/html')
  expect(outer.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toBe(
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; frame-src 'none'")
  expect(outer.querySelectorAll('script')).toHaveLength(1)
  const script = outer.querySelector('script')!.textContent!
  expect(script).toContain("page.setAttribute('sandbox', 'allow-scripts')")
  expect(JSON.parse(/page\.srcdoc = (.*)/.exec(script)![1]!)).toBe(PAGE.html)
  const sent = vi.spyOn(frame()!.contentWindow!, 'postMessage')
  await say({ id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26' } })
  expect(sent.mock.lastCall![0]).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2026-01-26', hostCapabilities: {},
    hostContext: { theme: 'light', styles: { variables: { '--color-text-primary': '#15171c' } } } } })
  await say({ method: 'ui/notifications/initialized' })
  expect(sent.mock.lastCall![0]).toMatchObject({ method: 'ui/notifications/tool-result', params: { structuredContent: { free: 8 } } })
  for (const [height, shown] of [[912, '912px'], [Infinity, '912px'], ['all', '912px'], [1e9, '20000px']] as const) {
    await say({ method: 'ui/notifications/size-changed', params: { height } })
    expect(frame()!.style.height).toBe(shown)
  }
  await act(async () => { document.body.toggleAttribute('data-ds-dark-theme', true) })
  expect(sent.mock.lastCall![0]).toMatchObject({ method: 'ui/notifications/host-context-changed', params: { theme: 'dark' } })
  document.body.removeAttribute('data-ds-dark-theme'); document.body.removeAttribute('style')
  await act(async () => {})
  sent.mockClear()
  await say({ id: 2, method: 'tools/call', params: { name: 'stop' } })
  await say({ id: 3, method: 'ui/open-link', params: { url: 'https://example.com' } })
  expect(sent.mock.calls.map(([message]) => message)).toMatchObject([{ id: 2, error: { code: -32601 } }, { id: 3, error: { code: -32601 } }])
  // Another window's message is no message of the page.
  await say({ id: 4, method: 'ui/initialize' }, window)
  expect(sent).toHaveBeenCalledTimes(2)
})

const session = 'a'.repeat(32)
const edit = { method: 'ui/notifications/open-null-check-cadence', params: { cluster: 'west' } }
const changes = () => server.requests.filter(r => r.method === 'PUT' && r.path.endsWith('/null-check-cadence'))
const compiler = (revision = 0, state = 'connected'): LivePage => ({ ...PAGE, at: String(revision), data: { clusters: [
  { name: 'west', state, error: null, facts: { null_cadence: { editable: true, revision, session, fast: 9, slow: 1,
    choices: { fast: [1, 2, 4, 9], slow: [1, 2, 4] } } } },
] } })

it('lets the frame ask for the editor, never choose values or apply them', async () => {
  await open('edit', { live: true, page: compiler(), canEditCadence: true })
  const sent = vi.spyOn(frame()!.contentWindow!, 'postMessage')
  await say({ method: 'ui/notifications/initialized' })
  await say(edit, window)
  await say({ ...edit, params: { cluster: 'east' } })
  expect(all('[role=dialog]')).toHaveLength(0)
  await say({ ...edit, params: { cluster: 'west', fast: 1, slow: 4, revision: 3, apply: true } })
  expect(changes()).toHaveLength(0)
  expect(field<HTMLSelectElement>(zh.cadenceFast).value).toBe('9')
  expect(field<HTMLSelectElement>(zh.cadenceSlow).value).toBe('1')
  expect(find(zh.cadenceApply).hasAttribute('disabled')).toBe(true)
  await enter(field(zh.cadenceFast), '2')
  await click(zh.cadenceApply)
  expect(changes()).toHaveLength(0)
  await click(zh.cancel)
  expect(changes()).toHaveLength(0)
  await say(edit)
  await enter(field(zh.cadenceSlow), '4')
  await click(zh.cadenceApply)
  expect(changes()).toHaveLength(0)
  expect(text()).toContain('west')
  expect(text()).toContain(zh.cadenceSteering)
  expect(text()).toContain(zh.cadencePrevious.replace('{value}', zh.cadenceEvery))
  expect(field<HTMLSelectElement>(zh.cadenceSlow).disabled).toBe(true)
  await click(zh.confirm)
  expect(changes()).toMatchObject([{ body: { cluster: 'west', session, revision: 0, fast: 9, slow: 4,
    confirm: { ticket: 'edit', fast: 9, slow: 1 } } }])
  expect(sent.mock.lastCall![0]).toMatchObject({ params: { structuredContent: { clusters: [{ facts: {
    null_cadence: { fast: 9, slow: 4, revision: 1 } } }] } } })
  expect(all('[role=dialog]')).toHaveLength(0)
  await poll()
  await say(edit)
  expect(field<HTMLSelectElement>(zh.cadenceSlow).value).toBe('4')
  await enter(field(zh.cadenceSlow), '2')
  await click(zh.cadenceApply)
  server.livePages.edit!.page = compiler(2)
  await poll()
  expect(find(zh.confirm).hasAttribute('disabled')).toBe(true)
  expect(changes()).toHaveLength(1)
  expect(text()).toContain(zh.cadenceStale)
})

it('refuses to open on a stale, finished, or read-only page and keeps failed edits out of the reading', async () => {
  await open('locked', { live: true, page: compiler() })
  await say({ method: 'ui/notifications/initialized' })
  for (const state of [{}, { canEditCadence: true, error: 'offline' }, { canEditCadence: true, live: false },
    { canEditCadence: true, page: compiler(2, 'unavailable') }]) {
    server.livePages.locked = { live: true, page: compiler(), ...state }
    await poll()
    await say(edit)
    expect(all('[role=dialog]')).toHaveLength(0)
  }
  server.livePages.locked = { live: true, page: compiler(3), canEditCadence: true }
  await poll()
  await say(edit)
  await enter(field(zh.cadenceSlow), '2')
  await click(zh.cadenceApply)
  expect(changes()).toHaveLength(0)
  server.down = true
  await click(zh.confirm)
  server.down = false
  expect(all('[role=dialog] [role=alert]')).toHaveLength(1)
  await click(zh.cancel)
  await say(edit)
  expect(field<HTMLSelectElement>(zh.cadenceSlow).value).toBe('1')
})

it('gives new data to the page on screen, draws a new page in a new frame, and asks only for what it lacks', async () => {
  await open('changes', { live: true, page: PAGE })
  const first = frame()!, sent = vi.spyOn(first.contentWindow!, 'postMessage')
  await say({ method: 'ui/notifications/initialized' })
  await poll()
  expect(sent).toHaveBeenCalledTimes(1)
  server.livePages.changes!.page = { ...PAGE, data: { free: 3 }, at: '2026-12-22T10:01:00Z' }
  await poll()
  expect(sent.mock.lastCall![0]).toMatchObject({ method: 'ui/notifications/tool-result', params: { structuredContent: { free: 3 } } })
  expect(frame()).toBe(first)
  server.livePages.changes!.page = { ...PAGE, html: '<!doctype html><p>new</p>', drawing: 'second', at: '2026-12-22T10:02:00Z' }
  await poll()
  expect(frame()).not.toBe(first)
  expect(frame()!.srcdoc).toContain('new')
  expect(asked('changes').map(path => path.split('live-page')[1])).toEqual(['', '?at=2026-12-22T10:00:00Z&drawing=first',
    '?at=2026-12-22T10:00:00Z&drawing=first', '?at=2026-12-22T10:01:00Z&drawing=first'])
})

it('greys a page that is not up to date under a line that says why, and says when no more reads follow', async () => {
  await open('trouble', { live: true, page: PAGE })
  expect(frame()!.dataset.old).toBeUndefined()
  expect(text()).not.toContain('未更新')
  server.livePages.trouble!.error = 'the cluster did not answer'
  await poll()
  expect(frame()!.dataset.old).toBe('true')
  expect(text()).toContain('未更新：the cluster did not answer')
  delete server.livePages.trouble!.error
  server.down = true
  await poll()
  expect(frame()!.dataset.old).toBe('true')
  expect(text()).toContain(`未更新：${zh.hostNotRunning}`)
  server.down = false
  server.livePages.trouble!.live = false
  await poll()
  expect(frame()!.dataset.old).toBeUndefined()
  expect(text()).toContain(zh.livePageLast)
})

it('shows nothing on the page of a Ticket without a live page, and asks once', async () => {
  await open('none', { live: false })
  await poll()
  expect(document.querySelector('.dt-page')).not.toBeNull()
  expect(all('.dt-section-name').map(name => name.textContent)).not.toContain(zh.livePage)
  expect(asked('none')).toHaveLength(1)
})

it('says why there is no page yet when the first read failed', async () => {
  await open('first', { live: true })
  expect(all('.dt-section-name').map(name => name.textContent)).not.toContain(zh.livePage)
  server.livePages.first!.error = 'no such command'
  await poll()
  expect(all('.dt-section-name').map(name => name.textContent)).toContain(zh.livePage)
  expect(text()).toContain('未更新：no such command')
  expect(frame()).toBeNull()
})

it('asks for nothing while the window is hidden, and at once when it is back', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  await open('hidden', { live: true, page: PAGE })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
  expect(asked('hidden')).toHaveLength(1)
  hidden.mockRestore()
  await poll()
  expect(asked('hidden')).toHaveLength(2)
})

/** The client in a DSH with a right Sidebar: what it registered there, by slot, and the titles of the tabs it opened. */
function beside() {
  const slots: Record<string, ComponentType<Record<string, unknown>>> = {}, opened: string[] = [], t = translator(zh)
  let tab: { id: string; kind: string; title: () => string } | undefined
  const ctx = { effect: (run: () => unknown) => { run() }, locale: { register: () => {}, bind: () => t }, inject: (_names: string[], run: (scope: unknown) => void) => { run(ctx) },
    slots: { inject: (_name: string, run: () => void) => { run() }, register: ({ name }: { name: string }, slot: typeof slots[string]) => { slots[name] = slot } },
    sidebarRightTabs: { register: (definition: typeof tab) => { tab = definition } },
    sidebarRight: { openTab: (kind: string) => { if (kind === tab?.kind) opened.push(tab.title()) } } }
  apply(ctx as never)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const show = async (name: string, sessionId: string, visible = true) => {
    const Slot = slots[name]!
    await act(async () => { root.render(<Slot t={t} sessionId={sessionId} useTabInfo={() => ({ tab: { visible } })} />) })
    await settle()
  }
  return { opened, show, close: () => act(async () => { root.unmount() }) }
}
const HEADER = 'conversation.session.header.utilities', TAB = 'sidebar.right.pane.tab'

it('opens the page beside its worker\'s conversation, from a button that is there once the Ticket has a page', async () => {
  const { opened, show, close } = beside(), worker = nativeSessionId('widgets', workerSessionId('beside'))
  await show(HEADER, nativeSessionId('widgets', 'master'))
  expect(server.requests).toEqual([])
  server.livePages.beside = { live: true }
  await show(HEADER, worker)
  expect(document.querySelector('.dt-live-open')).toBeNull()
  server.livePages.beside.page = PAGE
  await poll()
  await click('打开Machines')
  expect(opened).toEqual(['Machines'])
  // The button asks its own deployment until there is a page, and then no more.
  await poll()
  expect(asked('beside')).toEqual(Array(2).fill('deployment/widgets/tickets/beside/live-page'))

  // The tab has the page the button found, and asks while it is on screen.
  await show(TAB, worker, false)
  expect(frame()!.srcdoc).toContain('8 of 8')
  await poll()
  expect(asked('beside')).toHaveLength(2)
  await show(TAB, worker)
  expect(asked('beside')).toHaveLength(3)
  await show(TAB, workerSessionId('gone'))
  expect(text()).toContain(zh.livePageNone)
  expect(asked('gone')).toEqual(['tickets/gone/live-page'])
  await close()
})

it('finds the Ticket of a worker Session, as the sidebar or its own host names it, and no other\'s', () => {
  expect(workerTicket(workerSessionId('t1'))).toEqual({ ticket: 't1' })
  expect(workerTicket(nativeSessionId('inference-support-loop', workerSessionId('t1')))).toEqual({ ticket: 't1', deployment: 'inference-support-loop' })
  for (const other of ['', 'worker-', 'master', nativeSessionId('widgets', 'master'), 'dsh-superagent.session.d2lkZ2V0cw.!', 'dsh-superagent.session.d2lkZ2V0cw.a']) {
    expect(workerTicket(other)).toBeUndefined()
  }
})
