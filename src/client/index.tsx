/** Browser plugin entry point registering the sidebar icon, main management panel, Plugin Manager config view, and live page tab. */
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { App } from './app.tsx'
import { PluginConfig } from './deployment.tsx'
import { LivePageButton, LivePageTab } from './live-page.tsx'
import { en, zh } from './locales.ts'
import { workerTicket } from './native-id.ts'
import { installDesktopNativeTransport, isDesktopShell, reconnectDesktopConnection } from './native-transport.ts'
import type { T } from './text.ts'

type ClientContext = Context
const NS = 'dshSuperagent'
const PANEL_ID = 'dsh-superagent' as MainPanelId
const ENTRY = 'dsh-superagent'
const LIVE_PAGE = 'dsh-superagent/live-page'

function HammerIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M6 3.5h9l3.5 1.75v2.5L15 9.5H6a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1z" /><path d="M10 9.5v10.25a1.75 1.75 0 0 0 3.5 0V9.5" /><path d="M10 15.5h3.5" />
  </svg>
}

function Mounted({ ctx, t }: { ctx: ClientContext; t: T }) {
  return <App t={t} openSession={id => ctx.uiWorkspace.openSession(id as never)} />
}

/** A Ticket's live page beside its worker's conversation: a tab of the right Sidebar, and the button in the header that opens it. */
function registerLivePage(ctx: ClientContext, t: T): void {
  // DSH asks for the title while the tab opens, and keeps it with the tab.
  let title: string | undefined
  ctx.effect(() => ctx.sidebarRightTabs.register({ id: LIVE_PAGE, kind: LIVE_PAGE, title: () => title ?? t('livePage') }), 'dsh-superagent: live page tab')
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: LIVE_PAGE, locale: NS },
    (props: { t: T; sessionId: string; useTabInfo: UseSidebarRightTabInfo }) => {
      const { visible } = props.useTabInfo().tab, worker = workerTicket(props.sessionId)
      return worker ? <LivePageTab key={props.sessionId} t={props.t} worker={worker} visible={visible} /> : null
    }))
  // Left of the buttons DSH itself has there, which start at -10.
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({ name: 'conversation.session.header.utilities', id: LIVE_PAGE, order: -20, locale: NS },
    (props: { t: T; sessionId: string }) => {
      const worker = workerTicket(props.sessionId)
      const open = (pageTitle: string) => { title = pageTitle; ctx.sidebarRight.openTab(LIVE_PAGE) }
      return worker ? <LivePageButton key={props.sessionId} t={props.t} worker={worker} open={open} /> : null
    }))
}

export const inject = ['slots', 'locale', 'connection', 'uiWorkspace']
/**
 * Registers the panel, sidebar icon, Plugin Manager config view, and live page tab. `configForms` is optional (without it, machine
 * settings are read-only), and so is the right Sidebar (without it, only the Ticket page shows a live page).
 */
export function apply(ctx: ClientContext): void {
  if (isDesktopShell()) {
    ctx.effect(() => {
      const restore = installDesktopNativeTransport()
      const connection = ctx.get('connection') as unknown as ConnectionHandle
      const reconnect = reconnectDesktopConnection(connection)
      return () => {
        reconnect()
        restore()
      }
    }, 'dsh-superagent: native deployment transport')
  }
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <Mounted ctx={ctx} t={props.t} />))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 10, label: () => t('panel'), locale: NS }, HammerIcon))
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: `${ENTRY}#${ENTRY}`, locale: NS },
    (props: PluginConfigViewProps & { t: T }) => <PluginConfig t={props.t} view={props.view} form={props.form} />))
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], scope => { registerLivePage(scope, t) })
}
