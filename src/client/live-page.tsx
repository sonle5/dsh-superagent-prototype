/** A Ticket's live page in the browser: its reads, the two locked frames that draw it, and the places that show it. */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { LivePage, LivePageView } from '../app/live-page.ts'
import { caller, usePoll, type Call } from './api.ts'
import STYLES from './client.css?raw'
import { Button, Icon, Modal } from './controls.tsx'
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
function useLivePage(call: Call, ticket: string, { visible = true, once = false, deployment = '' } = {}): View {
  const scope = `${deployment}/${ticket}`
  const latest = useRef<View>({ live: true, page: shown.get(scope) })
  const previous = useRef(scope)
  if (previous.current !== scope) {
    previous.current = scope
    latest.current = { live: true, page: shown.get(scope) }
  }
  const { data, error } = usePoll(async () => {
    const { live, page } = latest.current
    if (document.hidden || !visible || (page ? once : !live)) return { scope, view: latest.current }
    const next = await call('GET tickets/:id/live-page', { id: ticket, query: { at: page?.at, drawing: page?.drawing } })
    if (next.page) shown.set(scope, { ...page, ...next.page } as LivePage)
    const view = { ...next, page: next.page && shown.get(scope) }
    if (scope === previous.current) latest.current = view
    return { scope, view }
  }, [scope, visible])
  return { ...data?.scope === scope ? data.view : latest.current, failure: error }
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
 * Only the host can open an editor. The frame can name a cluster, never a setting or a command.
 */
function PageFrame({ page, old, edit }: { page: LivePage; old: boolean; edit: ((cluster: string) => void) | undefined }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const ready = useRef(false)
  const [height, setHeight] = useState(START_HEIGHT)
  const source = useMemo(() => locked(page.html), [page.html])
  const send = (message: object) => frame.current?.contentWindow?.postMessage({ jsonrpc: '2.0', ...message }, '*')
  const sendData = () => send({ method: 'ui/notifications/tool-result', params: { content: [], structuredContent: page.data,
    canEditCadence: !!edit } })
  const receive = (event: MessageEvent) => {
    if (event.source !== frame.current?.contentWindow || typeof event.data !== 'object') return
    const { id, method, params } = (event.data ?? {}) as { id?: unknown; method?: unknown; params?: { protocolVersion?: unknown; height?: unknown; cluster?: unknown } }
    if (method === 'ui/initialize') send({ id, result: { protocolVersion: params?.protocolVersion,
      hostInfo: { name: 'dsh-superagent', version: '1' }, hostCapabilities: {}, hostContext: hostContext() } })
    else if (method === 'ui/notifications/initialized') { ready.current = true; sendData() }
    else if (ready.current && method === 'ui/notifications/open-null-check-cadence' && typeof params?.cluster === 'string') edit?.(params.cluster)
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
  useEffect(() => { if (ready.current) sendData() }, [page.at, page.data, !!edit])
  return <iframe ref={frame} className="dt-live-frame" data-old={old || undefined} title={page.title} sandbox="allow-scripts"
    srcDoc={source} style={{ height }} />
}

type Cadence = { cluster: string; session: string; revision: number; fast: number; slow: number }
const choices = { fast: [1, 2, 4, 9], slow: [1, 2, 4] }
function policies(page: LivePage, saved: Map<string, Cadence>) {
  const available = new Map<string, Cadence>()
  const clusters = page.data.clusters
  if (!Array.isArray(clusters)) return { page, available }
  const updated = clusters.map(entry => {
    const { name, facts, state, error } = entry ?? {}
    const rule = facts?.null_cadence
    if (typeof name !== 'string' || state !== 'connected' || error || facts?.final || facts?.final_running || rule?.editable !== true
        || !Number.isSafeInteger(rule.revision) || rule.revision < 0 || typeof rule.session !== 'string' || !/^[a-f0-9]{32}$/.test(rule.session)
        || !choices.fast.includes(rule.fast) || !choices.slow.includes(rule.slow)) return entry
    const receipt = saved.get(name)
    const newer = receipt?.session === rule.session && receipt && receipt.revision > rule.revision ? receipt : undefined
    available.set(name, newer ?? { cluster: name, session: rule.session, revision: rule.revision, fast: rule.fast, slow: rule.slow })
    return newer ? { ...entry, facts: { ...facts, null_cadence: { ...rule, ...newer } } } : entry
  })
  return { page: { ...page, data: { ...page.data, clusters: updated } }, available }
}

function CadenceEditor({ t, call, ticket, rule, stale, close, saved }: {
  t: T; call: Call; ticket: string; rule: Cadence; stale: boolean; close: () => void; saved: (next: Cadence) => void
}) {
  const [draft, setDraft] = useState(rule)
  const [review, setReview] = useState(false)
  const [saving, setSaving] = useState(false), [failed, setFailed] = useState(false)
  const unchanged = draft.fast === rule.fast && draft.slow === rule.slow
  const interval = (tier: 'fast' | 'slow', n: number) => n === 1 ? t('cadenceEvery')
    : t(tier === 'fast' ? 'cadencePeriod' : 'cadenceGroup', { n: String(n) })
  async function apply() {
    if (!review || saving || stale || failed || unchanged) return
    setSaving(true)
    try {
      const confirm = { ticket, fast: rule.fast, slow: rule.slow }
      const receipt = await call('PUT tickets/:id/null-check-cadence', { id: ticket, body: { ...draft, confirm } })
      if (receipt.session !== rule.session || receipt.cluster !== rule.cluster || receipt.revision !== rule.revision + 1
          || receipt.fast !== draft.fast || receipt.slow !== draft.slow) throw new Error(t('cadenceFailed'))
      saved({ ...draft, revision: receipt.revision })
    } catch { setFailed(true) } finally { setSaving(false) }
  }
  return <Modal open className="dt-cadence" title={t('cadenceChange')} closeLabel={t('close')} onClose={() => { if (!saving) close() }}
    description={t('cadenceScope', { cluster: rule.cluster })} footer={<>
      {review && <Button variant="primary" disabled={stale || saving || failed} onClick={() => void apply()}>
        {saving ? t('loading') : t('confirm')}
      </Button>}
      <Button disabled={saving} onClick={close}>{t('cancel')}</Button>
      {!review && <Button variant="primary" disabled={stale || unchanged} onClick={() => setReview(true)}>{t('cadenceApply')}</Button>}
    </>}>
    {(['fast', 'slow'] as const).map(tier => {
      const title = t(tier === 'fast' ? 'cadenceFast' : 'cadenceSlow')
      return <label key={tier}>{title}<select aria-label={title} className="dt-select" disabled={review || stale} value={draft[tier]}
        onChange={event => setDraft({ ...draft, [tier]: Number(event.target.value) })}>
        {choices[tier].map(n => <option value={n} key={n}>{interval(tier, n)}</option>)}
      </select>{review && rule[tier] !== draft[tier] && <span>{t('cadencePrevious', { value: interval(tier, rule[tier]) })}</span>}</label>
    })}
    <p>{t('cadenceExplain')}</p>
    {review && <p role="status">{t('cadenceSteering')}</p>}
    {(stale || failed) && <p role="alert">{t(stale ? 'cadenceStale' : 'cadenceFailed')}</p>}
  </Modal>
}

/** A page in its frames. Greyed, under a line that says why, while a read fails or the deployment can't be reached. */
function Page({ t, ticket, call, view }: { t: T; ticket: string; call: Call; view: View }) {
  const { live, page, error, failure, canEditCadence } = view
  const [editing, setEditing] = useState<Cadence>(), [saved, setSaved] = useState(new Map<string, Cadence>())
  const [notice, setNotice] = useState('')
  const current = useMemo(() => page && policies(page, saved), [page, saved])
  const reason = failure?.message ?? error
  const allowed = live && !reason && canEditCadence === true && !!current?.available.size
  const latest = editing && current?.available.get(editing.cluster)
  return <>
    {reason ? <p className="dt-banner">{t('livePageOld', { reason })}</p> : page && !live && <Hint>{t('livePageLast')}</Hint>}
    {notice && <p role="status">{notice}</p>}
    {current && <PageFrame key={current.page.drawing} page={current.page} old={!!reason}
      edit={allowed ? cluster => { if (!editing) setEditing(current.available.get(cluster)) } : undefined} />}
    {editing && <CadenceEditor t={t} ticket={ticket} call={call} rule={editing} close={() => setEditing(undefined)}
      stale={!allowed || latest?.session !== editing.session || latest.revision !== editing.revision}
      saved={next => {
        setSaved(new Map(saved).set(next.cluster, next))
        setNotice(t('cadenceSaved', { cluster: next.cluster, revision: String(next.revision) }))
        setEditing(undefined)
      }} />}
  </>
}

/** The live page on the Ticket page: nothing for a Ticket without one. */
export function LivePageSection({ ticket }: { ticket: string }) {
  const { t, call, deployment } = usePanel()
  const view = useLivePage(call, ticket, { deployment: deployment?.id ?? '' })
  if (!view.page && !view.error) return null
  return <Section title={view.page?.title ?? t('livePage')}>
    <Page key={`${deployment?.id}/${ticket}`} t={t} ticket={ticket} call={call} view={view} />
  </Section>
}

/** The live page beside its worker's conversation, in a tab of the right Sidebar. */
export function LivePageTab({ t, worker, visible }: { t: T; worker: WorkerTicket; visible: boolean }) {
  const call = caller(() => messages(t), worker.deployment)
  const view = useLivePage(call, worker.ticket, { visible, deployment: worker.deployment ?? '' })
  const empty = !view.page && !view.error && !view.failure
  return <div className="dt-live-tab">
    <style>{STYLES}</style>
    {empty && <Hint>{t(view.live ? 'loading' : 'livePageNone')}</Hint>}
    <Page key={`${worker.deployment}/${worker.ticket}`} t={t} call={call} ticket={worker.ticket} view={view} />
  </div>
}

/** The button in a worker's conversation that opens its tab, from the Ticket's first page on. */
export function LivePageButton({ t, worker, open }: { t: T; worker: WorkerTicket; open: (title: string) => void }) {
  const { page } = useLivePage(caller(() => messages(t), worker.deployment), worker.ticket, { once: true, deployment: worker.deployment ?? '' })
  if (!page) return null
  const label = t('openLivePage', { title: page.title })
  return <>
    <style>{STYLES}</style>
    <button type="button" className="dt-live-open" aria-label={label} title={label} onClick={() => open(page.title)}><Icon name="chart" /></button>
  </>
}
