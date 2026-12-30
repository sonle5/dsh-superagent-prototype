/**
 * A Ticket's live page: what the deployment's `executor.page` command prints for the people who look at the Ticket. It is a
 * title, the HTML file that draws the page, and its data. A signed cadence edit checks the policy of the named cluster.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import { runAsWorker } from '../infra/environment.ts'
import { KV } from '../kv.ts'
import { WorktreeNameSchema } from './assessment.ts'
import { executionRoot, type Variable } from './execution-environment.ts'
import type { Store } from './store.ts'

/** How long after a read ended the next one may start, and how long one may take. */
const PAGE_READ_MS = 60_000
const PAGE_TIMEOUT_MS = 2 * 60_000
/** What the page command prints. `data` is an object, as the page gets it in an MCP message's `structuredContent`. */
const PrintedPage = z.object({ title: z.string().trim().min(1).max(100), html: z.string().min(1), data: z.record(z.string(), z.unknown()) })
/** The last page a Ticket's command printed: when that read started, and a name for its HTML, which changes only with it. */
export type LivePage = z.infer<typeof PrintedPage> & { at: string; drawing: string }
/**
 * A Ticket's page as one viewer gets it. `live` says that more reads follow, and `error` why the latest one failed. The page is
 * the last one printed, without the HTML and the data that viewer has.
 */
export interface LivePageView {
  live: boolean
  canEditCadence?: boolean
  error?: string
  page?: Pick<LivePage, 'title' | 'at' | 'drawing'> & Partial<Pick<LivePage, 'html' | 'data'>>
}

const identity = z.string().regex(/^[a-f0-9]{32}$/)
const fast = z.number().refine(n => [1, 2, 4, 9].includes(n)), slow = z.number().refine(n => [1, 2, 4].includes(n))
const policy = z.object({ session: identity, revision: z.number().int().nonnegative(), fast, slow })
export const CadenceEdit = policy.extend({ cluster: z.string().regex(/^[a-z0-9-]{1,32}$/) }).strict()
export type CadenceEdit = z.infer<typeof CadenceEdit>
export const ConfirmedCadence = CadenceEdit.extend({ confirm: z.strictObject({ ticket: identity, fast, slow }) })
export type ConfirmedCadence = z.infer<typeof ConfirmedCadence>
export const SignedCadence = z.strictObject({ payload: z.base64().min(1).max(2048), signature: z.string().regex(/^[0-9a-f]{128}$/) })
const change = CadenceEdit.extend({ purpose: z.literal('null-check-cadence/v1'), actor: z.string().regex(/^[A-Za-z0-9-]+$/),
  ticket: identity, issued: z.number().int() })
const clusterPolicy = z.object({ state: z.literal('connected'), error: z.null(), facts: z.object({
  final: z.literal(false).nullish(), final_running: z.literal(false).nullish(),
  null_cadence: policy.extend({ editable: z.literal(true), choices: z.object({ fast: z.array(fast), slow: z.array(slow) }) }),
}) })
/** A stale reading or missing receipt requires a fresh read before retrying. */
export class CadenceConflict extends Error {}

export function freshPage(view: unknown): boolean {
  const read = z.object({ live: z.literal(true), error: z.undefined().optional(), canEditCadence: z.literal(true).optional(),
    page: z.object({ at: z.string() }) }).safeParse(view)
  if (!read.success) return false
  const age = Date.now() - Date.parse(read.data.page.at)
  return age >= -5000 && age <= PAGE_TIMEOUT_MS
}

/** The gateway before signing and the deployment before relaying both bind an edit to a fresh, unambiguous reading. */
export function currentCadence(view: unknown, edit: CadenceEdit, confirm?: ConfirmedCadence['confirm']): boolean {
  if (!freshPage(view)) return false
  const data = z.object({ page: z.object({ data: z.object({ clusters: z.array(z.looseObject({ name: z.string() })) }) }) }).safeParse(view)
  if (!data.success) return false
  const matches = data.data.page.data.clusters.filter(item => item.name === edit.cluster)
  const cluster = clusterPolicy.safeParse(matches[0])
  if (matches.length !== 1 || !cluster.success) return false
  const current = cluster.data.facts.null_cadence
  if (confirm && (confirm.fast !== current.fast || confirm.slow !== current.slow)) return false
  return current.session === edit.session && current.revision === edit.revision && (current.fast !== edit.fast || current.slow !== edit.slow)
    && current.choices.fast.includes(edit.fast) && current.choices.slow.includes(edit.slow)
}

/** Host dependencies used by `LivePages`. */
export interface LivePagesHost {
  readonly context: Pick<Context, 'subprocess'>
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set'>
  readonly machine: Pick<Machine, 'stateDir'>
  readonly lifetime: AbortSignal
  environment(ticket: Ticket): Variable[]
}

/**
 * Reads the live pages of this deployment's Tickets. Everybody who looks at a Ticket shares one read: a viewer gets the last
 * page at once, and asking for it starts the next read when one is due, so nothing is read while nobody looks. The store
 * keeps the last page, so that an ended Ticket shows its page as it was then.
 */
export class LivePages {
  /** Each Ticket's reads in this process: the one under way, when the latest one ended, and why it failed. */
  private readonly reads = new Map<string, { running?: Promise<void>; ended?: number; error?: string; command?: string }>()
  constructor(private readonly host: LivePagesHost) {}

  /**
   * What a viewer gets who has the read of `seen.at` and the HTML `seen.drawing` names: nothing without a page command. Starts a
   * read when the latest one ended `PAGE_READ_MS` ago, for an open Ticket whose worker started; the answer never waits for it.
   */
  view(ticketId: string, seen: { at?: string | undefined; drawing?: string | undefined }): LivePageView {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !this.command()) return { live: false }
    const live = liveTicket(ticket), read = this.reads.get(ticketId), page = this.host.store.get(KV.livePages.last(ticketId))
    if (live && launched(ticket) && !read?.running && Date.now() - (read?.ended ?? 0) >= PAGE_READ_MS) void this.read(ticket)
    const error = (live || page) && read?.error ? { error: read.error } : {}
    if (!page) return { live, ...error }
    const { html, data, ...rest } = page
    const inactive = data.clusters && (read?.command !== key(this.command()) || this.reads.get(ticketId)?.running)
    return { live, ...error, ...inactive ? { canEditCadence: false } : {},
      page: { ...rest, ...rest.drawing === seen.drawing ? {} : { html }, ...rest.at === seen.at ? {} : { data } } }
  }
  /** One more read for a Ticket that ended, whose page stays as this read finds it. It never fails: its error shows beside the page. */
  async last(ticketId: string): Promise<void> {
    await this.reads.get(ticketId)?.running
    const ticket = this.host.store.tickets.get(ticketId)
    if (ticket && !liveTicket(ticket) && launched(ticket) && this.command()) await this.read(ticket)
  }
  /** Only a completed, successful read of this command can authorize a relay. The compiler verifies its signature. */
  async changeCadence(ticketId: string, envelope: z.infer<typeof SignedCadence>): Promise<CadenceEdit> {
    const { store } = this.host
    const ticket = store.tickets.get(ticketId), read = this.reads.get(ticketId), page = store.get(KV.livePages.last(ticketId))
    const name = ticket?.execution?.name, suffix = `-${ticketId.slice(0, 12)}`
    let parsed: unknown
    try { parsed = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8')) } catch { parsed = null }
    const checked = change.safeParse(parsed)
    const age = checked.success ? Date.now() / 1000 - checked.data.issued : NaN
    if (!checked.success || checked.data.ticket !== ticketId || age < -5 || age > 60
        || !ticket || !launched(ticket) || !liveTicket(ticket) || !this.command() || !name?.endsWith(suffix)
        || !WorktreeNameSchema.safeParse(name.slice(0, -suffix.length)).success || !read || read.running || read.error
        || read.command !== key(this.command()) || !currentCadence({ live: true, page }, checked.data)) {
      throw new CadenceConflict('Refresh the live page before saving')
    }
    const { actor, issued, session, revision, fast, slow, cluster } = checked.data
    const request = this.run(ticket, { DSH_SUPERAGENT_CADENCE: cluster, CADENCE_PAYLOAD: envelope.payload,
      CADENCE_PROOF: envelope.signature }, 10_000)
    this.reads.set(ticketId, { running: request.then(() => {}, () => {}) })
    try {
      const saved = policy.extend({ actor: z.literal(actor), issued: z.literal(issued) }).parse(JSON.parse(await request))
      if (saved.session === session && saved.revision === revision + 1 && saved.fast === fast && saved.slow === slow) {
        return { cluster, session, revision: saved.revision, fast, slow }
      }
    } catch { /* Never forward profile stderr, even on a timeout after a write. */ }
    finally {
      const current = store.tickets.get(ticketId)
      if (current && liveTicket(current) && this.command()) void this.read(current)
      else this.reads.delete(ticketId)
    }
    throw new CadenceConflict('Change not confirmed. Refresh the live page to check the current settings.')
  }
  private command(): string { return this.host.store.settings().executor.page.trim() }
  /** Runs the page command and keeps the page it prints, or why it failed. The page before stays when it fails or prints nothing. */
  private read(ticket: Ticket): Promise<void> {
    const at = new Date().toISOString(), command = key(this.command())
    const running = this.print(ticket).then(page => {
      if (!page) return {}
      this.host.store.set(KV.livePages.last(ticket.id), { ...page, at, drawing: key(page.html) })
      return { command }
    }).catch((error: unknown) => ({ error: (error instanceof Error ? error.message : String(error)).trim().slice(0, 300) }))
      .then(result => { this.reads.set(ticket.id, { ended: Date.now(), ...result }) })
    this.reads.set(ticket.id, { ...this.reads.get(ticket.id), running })
    return running
  }
  private run(ticket: Ticket, extra: Record<string, string>, timeoutMs: number) {
    const { context, store, machine, lifetime } = this.host
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    return runAsWorker(context.subprocess, ['sh', '-c', this.command()], executionRoot(store.settings(), machine.stateDir),
      AbortSignal.any([lifetime, AbortSignal.timeout(timeoutMs)]), { env: { ...env, ...extra }, label: 'the page command', timeoutMs })
  }
  private async print(ticket: Ticket): Promise<z.infer<typeof PrintedPage> | undefined> {
    const output = await this.run(ticket, {}, PAGE_TIMEOUT_MS)
    if (!output.trim()) return undefined
    let value: unknown
    try { value = JSON.parse(output) } catch { throw new Error('The page command\'s output is not JSON') }
    const page = PrintedPage.safeParse(value)
    if (page.success) return page.data
    throw new Error(`The page command's output is no {title, html, data}: ${page.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
  }
}
/** Whether a worker of the Ticket ever started, so its directory was prepared. */
const launched = (ticket: Ticket): boolean => ticket.assignments.some(assignment => assignment.startedAt)
