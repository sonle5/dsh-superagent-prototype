/** A Ticket's live page in the browser: its reads, the two locked frames that draw it, and the places that show it. */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { LivePage, LivePageView } from '../app/live-page.ts'
import { caller, usePoll, type Call } from './api.ts'
import STYLES from './client.css?raw'
import { Icon } from './controls.tsx'
import type { WorkerTicket } from './native-id.ts'
import { messages, usePanel } from './provider.tsx'
import type { T } from './text.ts'
import { Hint, Section } from './widgets.tsx'

/**
 * What the frames may load: script and style in the page itself, and fonts as `data:` addresses. Every request is refused. No rule a
 * page can carry stops a name look-up, a connection without content (`preconnect`) or WebRTC.
 */
const RULES = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; frame-src 'none'"
/** Heights in px: the frame's until its page says how high it is, and the most it may ask for. */
const START_HEIGHT = 480
const MAX_HEIGHT = 20_000
/** The app's colours and fonts, by the names MCP Apps give them. */
const VARIABLES = {
  '--color-background-primary': '--dsw-alias-bg-layer-1', '--color-background-secondary': '--dsw-alias-bg-module-platform',
  '--color-text-primary': '--dsw-alias-label-primary', '--color-text-secondary': '--dsw-alias-label-secondary',
  '--color-text-tertiary': '--dsw-alias-label-tertiary', '--color-text-info': '--dsw-alias-link',
  '--color-text-danger': '--dsw-alias-state-error-primary', '--color-text-success': '--dsw-alias-state-success-primary',
  '--color-text-warning': '--dsw-alias-state-warn-primary',
  '--color-border-primary': '--dsw-alias-border-l3', '--color-border-secondary': '--dsw-alias-border-l2',
  '--color-border-tertiary': '--dsw-alias-border-l1',
  '--font-sans': '--dsw-font-family', '--font-mono': '--ds-font-family-code',
}

/** A Ticket's page as this window has it, with why the latest request failed. */
type View = Omit<LivePageView, 'page'> & { page?: LivePage | undefined; failure?: Error | undefined }
/** The last page of each Ticket this window showed: a place that opens shows it at once, and asks only for what changed since. */
const shown = new Map<string, LivePage>()

/**
 * A Ticket's live page for a place that shows it. Every few seconds it asks the deployment, which answers at once and reads at
 * most once a minute; an answer is small while nothing changed. It asks for nothing while the window or the place is hidden,
 * for a Ticket that has no page, or, with `once`, after the first page.
 */
function useLivePage(call: Call, ticket: string, { visible = true, once = false } = {}): View {
  const latest = useRef<View>({ live: true, page: shown.get(ticket) })
  const { data, error } = usePoll(async () => {
    const { live, page } = latest.current
    if (document.hidden || !visible || (page ? once : !live)) return latest.current
    const next = await call('GET tickets/:id/live-page', { id: ticket, query: { at: page?.at, drawing: page?.drawing } })
    // An answer leaves out only the HTML and the data that the request named.
    if (next.page) shown.set(ticket, { ...page, ...next.page } as LivePage)
    latest.current = { ...next, page: next.page && shown.get(ticket) }
    return latest.current
  }, [ticket, visible])
  return { ...data ?? latest.current, failure: error }
}

/** The outer frame: its rules, which the inner frame inherits, and the inner frame, whose messages it passes on in both directions. */
const locked = (html: string): string => `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${RULES}">
<style>:root{color-scheme:light dark}html,body,iframe{display:block;width:100%;height:100%;margin:0;border:0}</style><body><script>
const page = document.createElement('iframe')
page.setAttribute('sandbox', 'allow-scripts')
addEventListener('message', ({ source, data }) => {
  if (source === parent) page.contentWindow.postMessage(data, '*')
  else if (source === page.contentWindow) parent.postMessage(data, '*')
})
page.srcdoc = ${JSON.stringify(html).replaceAll('<', '\\u003c')}
document.body.append(page)
</script>`

/** What a page learns of the app around it: light or dark, and its colours and fonts. */
function hostContext() {
  const style = getComputedStyle(document.body)
  return { theme: document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light', styles: {
    variables: Object.fromEntries(Object.entries(VARIABLES).map(([name, token]) => [name, style.getPropertyValue(token).trim()])) } }
}

/**
 * The page's HTML in two sandboxed frames without an origin: the inner one runs it, and the outer one lets no request of it
 * out. It speaks MCP Apps: the page says that it is ready and how high it is, and gets its data and the app's theme.
 * Every other request is refused, so nothing on the page can act.
 */
function PageFrame({ page, old }: { page: LivePage; old: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const ready = useRef(false)
  const [height, setHeight] = useState(START_HEIGHT)
  const source = useMemo(() => locked(page.html), [page.html])
  const send = (message: object) => frame.current?.contentWindow?.postMessage({ jsonrpc: '2.0', ...message }, '*')
  const sendData = () => send({ method: 'ui/notifications/tool-result', params: { content: [], structuredContent: page.data } })
  const receive = (event: MessageEvent) => {
    if (event.source !== frame.current?.contentWindow || typeof event.data !== 'object') return
    const { id, method, params } = (event.data ?? {}) as { id?: unknown; method?: unknown; params?: { protocolVersion?: unknown; height?: unknown } }
    if (method === 'ui/initialize') send({ id, result: { protocolVersion: params?.protocolVersion,
      hostInfo: { name: 'dsh-superagent', version: '1' }, hostCapabilities: {}, hostContext: hostContext() } })
    else if (method === 'ui/notifications/initialized') { ready.current = true; sendData() }
    else if (method === 'ui/notifications/size-changed') {
      if (Number.isFinite(params?.height)) setHeight(Math.min(params!.height as number, MAX_HEIGHT))
    } else if (method !== undefined && id !== undefined) send({ id, error: { code: -32601, message: 'This page only shows its data' } })
  }
  const listener = useRef(receive)
  listener.current = receive
  useEffect(() => {
    const listen = (event: MessageEvent) => listener.current(event)
    window.addEventListener('message', listen)
    const theme = new MutationObserver(() => { if (ready.current) send({ method: 'ui/notifications/host-context-changed', params: hostContext() }) })
    theme.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'style'] })
    return () => { window.removeEventListener('message', listen); theme.disconnect() }
  }, [])
  useEffect(() => { if (ready.current) sendData() }, [page.at])
  return <iframe ref={frame} className="dt-live-frame" data-old={old || undefined} title={page.title} sandbox="allow-scripts"
    srcDoc={source} style={{ height }} />
}

/** A page in its frames. Greyed, under a line that says why, while a read fails or the deployment can't be reached. */
function Page({ t, view: { live, page, error, failure } }: { t: T; view: View }) {
  const reason = failure?.message ?? error
  return <>
    {reason ? <p className="dt-banner">{t('livePageOld', { reason })}</p> : page && !live && <Hint>{t('livePageLast')}</Hint>}
    {page && <PageFrame key={page.drawing} page={page} old={!!reason} />}
  </>
}

/** The live page on the Ticket page: nothing for a Ticket without one. */
export function LivePageSection({ ticket }: { ticket: string }) {
  const { t, call } = usePanel()
  const view = useLivePage(call, ticket)
  if (!view.page && !view.error) return null
  return <Section title={view.page?.title ?? t('livePage')}><Page t={t} view={view} /></Section>
}

/** The live page beside its worker's conversation, in a tab of the right Sidebar. */
export function LivePageTab({ t, worker, visible }: { t: T; worker: WorkerTicket; visible: boolean }) {
  const view = useLivePage(caller(() => messages(t), worker.deployment), worker.ticket, { visible })
  const empty = !view.page && !view.error && !view.failure
  return <div className="dt-live-tab">
    <style>{STYLES}</style>
    {empty && <Hint>{t(view.live ? 'loading' : 'livePageNone')}</Hint>}
    <Page t={t} view={view} />
  </div>
}

/** The button in a worker's conversation that opens its tab, from the Ticket's first page on. */
export function LivePageButton({ t, worker, open }: { t: T; worker: WorkerTicket; open: (title: string) => void }) {
  const { page } = useLivePage(caller(() => messages(t), worker.deployment), worker.ticket, { once: true })
  if (!page) return null
  const label = t('openLivePage', { title: page.title })
  return <>
    <style>{STYLES}</style>
    <button type="button" className="dt-live-open" aria-label={label} title={label} onClick={() => open(page.title)}><Icon name="chart" /></button>
  </>
}
