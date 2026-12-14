/** Ticket meter keys: what a Ticket asks the gateway for, the route its worker takes once keyed, the end of its key, and its budget file. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { TicketMeters, readBudget, ticketProvider, ticketProviderId, type TicketUsage } from '../src/app/ticket-meter.ts'
import { meterTimeout, transient } from '../src/executor/dsh.ts'

const TICKET = 'a'.repeat(32), OTHER = 'b'.repeat(32)
const ROUTE = { provider: 'claude-proxy', model: 'claude-opus-5-5', reasoningEffort: 'high' }
const LIMIT = { inputTokens: 40_000_000, outputTokens: 2_000_000 }
const usage = (ticket: string, state: TicketUsage['state'] = 'revoked'): TicketUsage => ({ ticket, state, inputTokens: 1234, outputTokens: 56,
  requests: 3, limit: LIMIT, asOf: '2026-12-11T05:07:09Z' })
let directory: string
let store: Store
let meters: TicketMeters
const signal = () => AbortSignal.timeout(5000)
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ticket-meter-'))
  store = new Store(join(directory, 'db.sqlite'))
  meters = new TicketMeters(store)
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

it('asks the gateway for a key with the budget as limits and routes the Ticket through its own profile once keyed', async () => {
  expect(meters.wants()).toEqual([])
  const keyed = meters.key(TICKET, LIMIT, ROUTE, signal())
  expect(meters.wants()).toEqual([{ ticket: TICKET, want: 'key', limit: LIMIT, provider: 'claude-proxy' }])
  // Until the gateway set the Ticket's profile, the Ticket runs on no route of its own.
  expect(meters.route(TICKET, ROUTE)).toBe(ROUTE)
  // An answer naming another Ticket's profile is no answer for this one.
  expect(meters.answer(TICKET, { provider: ticketProviderId(OTHER) })).toBe(false)
  expect(meters.answer(TICKET, { provider: ticketProviderId(TICKET) })).toBe(true)
  await expect(keyed).resolves.toBe(true)
  expect(meters.wants()).toEqual([])
  expect(meters.route(TICKET, ROUTE)).toEqual({ ...ROUTE, provider: `dsh-ticket-${TICKET}` })
  // A model the settings name on the same provider, or one a subagent inherited from the Ticket's own profile, keeps its
  // model; any other provider takes the route the Ticket was keyed for.
  expect(meters.route(TICKET, { provider: 'claude-proxy', model: 'claude-sonnet-5-5' })).toEqual({ provider: `dsh-ticket-${TICKET}`,
    model: 'claude-sonnet-5-5' })
  expect(meters.route(TICKET, { provider: `dsh-ticket-${TICKET}`, model: 'claude-haiku-5-5' })).toEqual({
    provider: `dsh-ticket-${TICKET}`, model: 'claude-haiku-5-5' })
  expect(meters.route(TICKET, { provider: 'direct-upstream', model: 'other' })).toEqual({ ...ROUTE, provider: `dsh-ticket-${TICKET}` })
  expect(meters.route(TICKET, null)).toEqual({ ...ROUTE, provider: `dsh-ticket-${TICKET}` })
  // Another Ticket runs on the route it is given.
  expect(meters.route(OTHER, ROUTE)).toBe(ROUTE)
  // A launch with the same budget on the same provider keeps the key and asks for nothing.
  expect(await meters.key(TICKET, LIMIT, { provider: 'claude-proxy', model: 'claude-sonnet-5-5' }, signal())).toBe(false)
  expect(meters.wants()).toEqual([])
  // Another budget asks for a key again.
  const again = meters.key(TICKET, { ...LIMIT, outputTokens: 3_000_000 }, ROUTE, signal())
  expect(meters.wants()).toEqual([{ ticket: TICKET, want: 'key', limit: { ...LIMIT, outputTokens: 3_000_000 }, provider: 'claude-proxy' }])
  meters.answer(TICKET, { provider: ticketProviderId(TICKET) })
  await expect(again).resolves.toBe(true)
})

it('fails a key the gateway could not give with its reason and asks again only on the next launch', async () => {
  const keyed = meters.key(TICKET, LIMIT, ROUTE, signal())
  expect(meters.answer(TICKET, { error: 'The protected model proxy is stopped' })).toBe(true)
  await expect(keyed).rejects.toThrow('The gateway could not give the Ticket a meter key: The protected model proxy is stopped')
  expect(meters.wants()).toEqual([])
  expect(meters.route(TICKET, ROUTE)).toBe(ROUTE)
  const retried = meters.key(TICKET, LIMIT, ROUTE, signal())
  expect(meters.wants()).toEqual([{ ticket: TICKET, want: 'key', limit: LIMIT, provider: 'claude-proxy' }])
  meters.answer(TICKET, { provider: ticketProviderId(TICKET) })
  await retried
})

it('gives up waiting for a key when the launch is aborted', async () => {
  const controller = new AbortController()
  const keyed = meters.key(TICKET, LIMIT, ROUTE, controller.signal)
  controller.abort(new Error('dsh-superagent is stopping'))
  await expect(keyed).rejects.toThrow('dsh-superagent is stopping')
  // The ask stays, so a restart's launch finds the answer the gateway gives meanwhile.
  expect(meters.wants()).toEqual([{ ticket: TICKET, want: 'key', limit: LIMIT, provider: 'claude-proxy' }])
})

it('names a key the gateway did not give in time, which the launch tries again, and leaves its own stop as it is', async () => {
  const timedOut = await meters.key(TICKET, LIMIT, ROUTE, AbortSignal.timeout(10)).catch(meterTimeout('No gateway gave the ticket a meter key'))
    .then(() => undefined, (error: unknown) => error)
  expect(timedOut).toMatchObject({ message: 'No gateway gave the ticket a meter key before the 2-minute timeout' })
  expect(transient(timedOut)).toBe(true)
  const stopped = new AbortController()
  stopped.abort(new Error('dsh-superagent is stopping'))
  await expect(meters.key(OTHER, LIMIT, ROUTE, stopped.signal).catch(meterTimeout('No gateway gave the ticket a meter key')))
    .rejects.toThrow(/^dsh-superagent is stopping$/)
})

it('reads a keyed Ticket\'s spend so far without ending its key, and refuses a Ticket with no key', async () => {
  await expect(meters.read(TICKET, signal())).rejects.toThrow('This ticket has no meter key: only a ticket with a token budget has one')
  const keyed = meters.key(TICKET, LIMIT, ROUTE, signal())
  await expect(meters.read(TICKET, signal())).rejects.toThrow('This ticket has no meter key')
  meters.answer(TICKET, { provider: ticketProviderId(TICKET) })
  await keyed
  // The gateway reads the spend while the key stays: the Ticket keeps its route, and asks for nothing more once answered.
  const read = meters.read(TICKET, signal())
  expect(meters.wants()).toEqual([{ ticket: TICKET, want: 'usage' }])
  expect(meters.answer(TICKET, { usage: usage(OTHER, 'active') })).toBe(false)
  expect(meters.answer(TICKET, { usage: usage(TICKET, 'active') })).toBe(true)
  await expect(read).resolves.toEqual(usage(TICKET, 'active'))
  expect(meters.wants()).toEqual([])
  expect(meters.route(TICKET, ROUTE)).toEqual({ ...ROUTE, provider: ticketProviderId(TICKET) })
  // A read the gateway could not make fails with its reason and leaves the key as it was.
  const failed = meters.read(TICKET, signal())
  meters.answer(TICKET, { error: 'Self-service onboarding timed out' })
  await expect(failed).rejects.toThrow('The gateway could not read the ticket\'s spend: Self-service onboarding timed out')
  expect(meters.wants()).toEqual([])
  expect(meters.route(TICKET, ROUTE)).toEqual({ ...ROUTE, provider: ticketProviderId(TICKET) })
  // An end overtakes a read: both get the spend the gateway read after revoking the key.
  const overtaken = meters.read(TICKET, signal())
  const ended = meters.end(TICKET, signal())
  expect(meters.wants()).toEqual([{ ticket: TICKET, want: 'end' }])
  meters.answer(TICKET, { usage: usage(TICKET) })
  await expect(overtaken).resolves.toEqual(usage(TICKET))
  await expect(ended).resolves.toEqual(usage(TICKET))
  expect(meters.wants()).toEqual([])
})

it('ends a key with the spend the gateway read, keeps asking after a failure, and ends nothing for a Ticket with no key', async () => {
  await expect(meters.end(OTHER, signal())).resolves.toBeUndefined()
  const keyed = meters.key(TICKET, LIMIT, ROUTE, signal())
  meters.answer(TICKET, { provider: ticketProviderId(TICKET) })
  await keyed
  // A spend before the key is asked to end is no answer.
  expect(meters.answer(TICKET, { usage: usage(TICKET) })).toBe(false)
  const failed = meters.end(TICKET, signal())
  expect(meters.wants()).toEqual([{ ticket: TICKET, want: 'end' }])
  // An ending Ticket runs on no profile of its own any more.
  expect(meters.route(TICKET, ROUTE)).toBe(ROUTE)
  expect(meters.answer(TICKET, { provider: ticketProviderId(TICKET) })).toBe(false)
  meters.answer(TICKET, { error: 'Self-service onboarding timed out' })
  await expect(failed).rejects.toThrow('The gateway could not end the Ticket\'s meter key: Self-service onboarding timed out')
  // The key stays asked to end, so the gateway revokes it once it can.
  expect(meters.wants()).toEqual([{ ticket: TICKET, want: 'end' }])
  const ended = meters.end(TICKET, signal())
  expect(meters.answer(TICKET, { usage: usage(OTHER) })).toBe(false)
  expect(meters.answer(TICKET, { usage: usage(TICKET) })).toBe(true)
  await expect(ended).resolves.toEqual(usage(TICKET))
  expect(meters.wants()).toEqual([])
  expect(meters.answer(TICKET, { usage: usage(TICKET) })).toBe(false)
})

it('keeps what a Ticket is owed across a restart of the deployment', async () => {
  const keyed = meters.key(TICKET, LIMIT, ROUTE, signal())
  meters.answer(TICKET, { provider: ticketProviderId(TICKET) })
  await keyed
  void meters.end(TICKET, signal()).catch(() => {})
  const restarted = new TicketMeters(store)
  expect(restarted.wants()).toEqual([{ ticket: TICKET, want: 'end' }])
  expect(restarted.answer(TICKET, { usage: usage(TICKET) })).toBe(true)
  expect(restarted.wants()).toEqual([])
})

it('names Ticket profiles by the whole Ticket id only', () => {
  expect(ticketProviderId(TICKET)).toBe(`dsh-ticket-${TICKET}`)
  expect(ticketProvider(`dsh-ticket-${TICKET}`)).toBe(true)
  expect(ticketProvider(`dsh-ticket-${TICKET.slice(1)}`)).toBe(false)
  expect(ticketProvider(`dsh-ticket-${TICKET}x`)).toBe(false)
  expect(ticketProvider('claude-proxy')).toBe(false)
})

it('reads the budget a prepared directory states, or no limit, and refuses a missing file or pair', async () => {
  const file = join(directory, 'budget.json')
  writeFileSync(file, JSON.stringify({ root: '/data/sc-run/x', budget_tokens: { input: 40_000_000, output: 2_000_001 } }))
  await expect(readBudget(file)).resolves.toEqual({ inputTokens: 40_000_000, outputTokens: 2_000_001 })
  // A null budget is no limit on either side (sonle5/nexus-compiler#482, ruling 6).
  writeFileSync(file, JSON.stringify({ budget_tokens: null }))
  await expect(readBudget(file)).resolves.toEqual({ inputTokens: null, outputTokens: null })
  await expect(readBudget(join(directory, 'missing.json'))).rejects.toThrow(`The token budget file ${join(directory, 'missing.json')} cannot be read`)
  writeFileSync(file, '{')
  await expect(readBudget(file)).rejects.toThrow(`The token budget file ${file} is not JSON`)
  for (const budget of [undefined, { input: 1 }, { input: 0, output: 1 }, { input: 1.5, output: 1 }, { input: '1', output: 1 }, { input: 1, output: null }]) {
    writeFileSync(file, JSON.stringify({ budget_tokens: budget }))
    await expect(readBudget(file)).rejects.toThrow(`The token budget file ${file} has no budget_tokens: {input, output} of positive whole numbers, or null for no limit`)
  }
})
