/**
 * Ticket meter keys. A Ticket whose prepared directory states a token budget (`executor.tokenBudget`) reaches the model only
 * through the person's Ticket meter (`scripts/dsh-superagent-model-meter`), with a key whose limits are that budget, or with
 * no limit when it states none (sonle5/nexus-compiler#482, ruling 6). Only the
 * gateway may run the root helper that mints and revokes keys and reads their spend, and a deployment never calls the
 * gateway, so the gateway asks each deployment what its Tickets need (`GET meter`) and answers each Ticket
 * (`PUT meter/:ticket`).
 */
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { KV } from '../kv.ts'
import type { RoleModel } from '../policy.ts'
import type { Store } from './store.ts'

const TicketId = z.string().regex(/^[0-9a-f]{32}$/)
/** A Ticket key's limits, as the root helper's `ticket-key-create` takes them: null on a side for no limit on it. */
export const TicketLimit = z.object({ inputTokens: z.number().int().positive().nullable(), outputTokens: z.number().int().positive().nullable() })
  .strict()
export type TicketLimit = z.infer<typeof TicketLimit>
const UtcSecond = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
/**
 * One model's part of a Ticket's spend: the calls that asked for that model (null when a call named none), with the UTC
 * seconds at which the meter recorded the first and last of them (sonle5/nexus-compiler#774).
 */
const TicketModelUsage = z.object({
  model: z.string().nullable(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  requests: z.number().int().nonnegative(),
  firstCallAt: UtcSecond.nullable(),
  lastCallAt: UtcSecond.nullable(),
}).strict()
/**
 * A Ticket's spend, as the root helper's `ticket-usage` reads it from the meter's ledger, with the UTC time of that read,
 * and the same spend per model in the order of each model's first call (none from a meter before it).
 */
export const TicketUsage = z.object({
  ticket: TicketId,
  state: z.enum(['unknown', 'active', 'revoked']),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  requests: z.number().int().nonnegative(),
  models: z.array(TicketModelUsage).optional(),
  limit: TicketLimit.nullable(),
  asOf: UtcSecond,
}).strict()
export type TicketUsage = z.infer<typeof TicketUsage>
/**
 * What one Ticket needs from the gateway: a key, with the Executor's provider whose profile the Ticket's profile copies, its
 * spend so far, or the end of its key with its spend.
 */
export const MeterWant = z.discriminatedUnion('want', [
  z.object({ ticket: TicketId, want: z.literal('key'), limit: TicketLimit, provider: z.string().min(1) }).strict(),
  z.object({ ticket: TicketId, want: z.literal('usage') }).strict(),
  z.object({ ticket: TicketId, want: z.literal('end') }).strict(),
])
export type MeterWant = z.infer<typeof MeterWant>
/** The gateway's answer for one Ticket: the provider its key routes through, its spend, or why it could not give either. */
export const MeterAnswer = z.union([
  z.object({ provider: z.string().min(1) }).strict(),
  z.object({ usage: TicketUsage }).strict(),
  z.object({ error: z.string().min(1).max(2000) }).strict(),
])
export type MeterAnswer = z.infer<typeof MeterAnswer>

/** Provider id of the profile through which a metered Ticket's worker reaches the model: the meter, with the Ticket's key. */
export const ticketProviderId = (ticket: string): string => `dsh-ticket-${ticket}`
/** Whether a provider id names a Ticket's meter profile. */
export const ticketProvider = (id: string): boolean => /^dsh-ticket-[0-9a-f]{32}$/.test(id)

/** What the deployment keeps of one metered Ticket until its key ended. */
export interface MeterEntry {
  limit: TicketLimit
  /** The Executor route the Ticket was keyed for; its provider's profile is the one the Ticket's profile copies. */
  route: RoleModel
  /** The gateway set the Ticket's profile. */
  keyed?: true
  /** Why the gateway could not key the Ticket; the next key request asks again. */
  error?: string
  /** The Ticket's worker asked for its spend so far, which the gateway reads without ending its key. */
  read?: true
  /** The Ticket ended: the gateway revokes its key and answers with its spend. */
  end?: true
}

const withoutRead = ({ read: _read, ...entry }: MeterEntry): MeterEntry => entry

/**
 * The token budget a Ticket's prepared directory states: `budget_tokens` of the JSON file `file`, as `{input, output}`, or
 * null for no limit on either side.
 * @throws Error when the file is missing or unreadable, or states neither.
 */
export async function readBudget(file: string): Promise<TicketLimit> {
  const text = await readFile(file, 'utf8').catch((error: unknown) => {
    throw new Error(`The token budget file ${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`)
  })
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new Error(`The token budget file ${file} is not JSON`) }
  const pair = z.object({ budget_tokens: z.object({ input: z.number().int().positive(), output: z.number().int().positive() }).nullable() })
    .safeParse(value)
  if (!pair.success) {
    throw new Error(`The token budget file ${file} has no budget_tokens: {input, output} of positive whole numbers, or null for no limit`)
  }
  const budget = pair.data.budget_tokens
  return { inputTokens: budget?.input ?? null, outputTokens: budget?.output ?? null }
}

/**
 * The Ticket keys this deployment asked the gateway for. Entries live in the store, so a restart keeps what a Ticket is
 * owed, such as the end of a key the gateway did not revoke yet; the waits for an answer are this process's.
 */
export class TicketMeters {
  /** Who waits for the next answer for each Ticket. */
  private readonly listeners = new Map<string, Set<(answer: MeterAnswer) => void>>()
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'keys'>) {}

  /**
   * The route a Ticket's worker and its subagents run on. A keyed Ticket runs on its own profile: with `model` when that is
   * on the provider the Ticket was keyed for or on the Ticket's own, else with the route it was keyed for, until a launch
   * keys it again. Any other Ticket runs on `model`.
   */
  route(ticket: string, model: RoleModel | null): RoleModel | null {
    const entry = this.store.get(KV.meters.ticket(ticket))
    if (!entry?.keyed || entry.end) return model
    const provider = ticketProviderId(ticket)
    const own = model && (model.provider === entry.route.provider || model.provider === provider) ? model : entry.route
    return { ...own, provider }
  }

  /** What the Tickets need from the gateway now. */
  wants(): MeterWant[] {
    return this.store.keys(KV.meters.ticket).flatMap((name): MeterWant[] => {
      const ticket = name.slice(KV.meters.ticket.prefix.length), entry = this.store.get(KV.meters.ticket(ticket))
      if (!entry) return []
      if (entry.end) return [{ ticket, want: 'end' }]
      if (entry.read) return [{ ticket, want: 'usage' }]
      return entry.keyed || entry.error ? [] : [{ ticket, want: 'key', limit: entry.limit, provider: entry.route.provider }]
    })
  }

  /**
   * Give `ticket` a key with limits `limit` for `route`, and wait until the gateway set the Ticket's profile. A Ticket keyed
   * with the same limits on the same provider keeps its key and takes `route`'s model.
   * @returns true when the gateway gave the Ticket a new key, false when it kept the key it had.
   * @throws Error with the gateway's reason when it could not key the Ticket, or the abort reason of `signal`.
   */
  async key(ticket: string, limit: TicketLimit, route: RoleModel, signal: AbortSignal): Promise<boolean> {
    const current = this.store.get(KV.meters.ticket(ticket))
    if (current?.keyed && !current.end && current.route.provider === route.provider
      && current.limit.inputTokens === limit.inputTokens && current.limit.outputTokens === limit.outputTokens) {
      this.store.set(KV.meters.ticket(ticket), { ...current, route })
      return false
    }
    const answer = this.next(ticket, signal, answer => !('usage' in answer))
    this.store.set(KV.meters.ticket(ticket), { limit, route })
    const result = await answer
    if ('error' in result) throw new Error(`The gateway could not give the Ticket a meter key: ${result.error}`)
    return true
  }

  /**
   * Read a keyed `ticket`'s spend so far: the gateway reads its ledger without ending its key. A read the Ticket's end
   * overtakes returns the end's spend.
   * @throws Error when the Ticket has no key, with the gateway's reason when it could not read the spend, or the abort
   * reason of `signal`.
   */
  async read(ticket: string, signal: AbortSignal): Promise<TicketUsage> {
    const entry = this.store.get(KV.meters.ticket(ticket))
    if (!entry?.keyed || entry.end) throw new Error('This ticket has no meter key: only a ticket with a token budget has one')
    const answer = this.next(ticket, signal, answer => !('provider' in answer))
    this.store.set(KV.meters.ticket(ticket), { ...entry, read: true })
    const result = await answer
    if ('error' in result) throw new Error(`The gateway could not read the ticket's spend: ${result.error}`)
    return (result as { usage: TicketUsage }).usage
  }

  /**
   * End `ticket`'s key: the gateway revokes it, then reads its spend, which this returns. A Ticket that asked for no key
   * returns undefined at once.
   * @throws Error with the gateway's reason when it could not, or the abort reason of `signal`; the gateway tries again later.
   */
  async end(ticket: string, signal: AbortSignal): Promise<TicketUsage | undefined> {
    const entry = this.store.get(KV.meters.ticket(ticket))
    if (!entry) return undefined
    const answer = this.next(ticket, signal, answer => !('provider' in answer))
    const { error: _error, ...rest } = entry
    this.store.set(KV.meters.ticket(ticket), { ...rest, end: true })
    const result = await answer
    if ('error' in result) throw new Error(`The gateway could not end the Ticket's meter key: ${result.error}`)
    return (result as { usage: TicketUsage }).usage
  }

  /**
   * Record the gateway's answer for `ticket`.
   * @returns false when the Ticket asked for nothing, or the answer is not one it waits for.
   */
  answer(ticket: string, answer: MeterAnswer): boolean {
    const entry = this.store.get(KV.meters.ticket(ticket))
    if (!entry) return false
    if ('provider' in answer) {
      if (entry.end || answer.provider !== ticketProviderId(ticket)) return false
      const { error: _error, ...rest } = entry
      this.store.set(KV.meters.ticket(ticket), { ...rest, keyed: true })
    } else if ('usage' in answer) {
      if (!(entry.end || entry.read) || answer.usage.ticket !== ticket) return false
      if (entry.end) this.store.delete(KV.meters.ticket(ticket))
      else this.store.set(KV.meters.ticket(ticket), withoutRead(entry))
    } else if (entry.read && !entry.end) {
      this.store.set(KV.meters.ticket(ticket), withoutRead(entry))
    } else if (!entry.end) {
      // An ending key stays asked for, so the gateway revokes it once it can.
      this.store.set(KV.meters.ticket(ticket), { ...entry, error: answer.error })
    }
    for (const listener of [...this.listeners.get(ticket) ?? []]) listener(answer)
    return true
  }

  /** The next answer for `ticket` that `wanted` accepts, or the abort reason of `signal`. */
  private next(ticket: string, signal: AbortSignal, wanted: (answer: MeterAnswer) => boolean): Promise<MeterAnswer> {
    return new Promise((resolve, reject) => {
      const listeners = this.listeners.get(ticket) ?? new Set()
      this.listeners.set(ticket, listeners)
      const stop = () => {
        listeners.delete(listener)
        if (!listeners.size) this.listeners.delete(ticket)
        signal.removeEventListener('abort', abort)
      }
      const listener = (answer: MeterAnswer) => { if (wanted(answer)) { stop(); resolve(answer) } }
      const abort = () => { stop(); reject(signal.reason) }
      if (signal.aborted) { reject(signal.reason); return }
      listeners.add(listener)
      signal.addEventListener('abort', abort, { once: true })
    })
  }
}
