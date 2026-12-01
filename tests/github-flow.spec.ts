import { describe, expect, it, vi } from 'vitest'
import { Commands, commandError } from '../src/infra/commands.ts'
import type { OutboundMessage } from '../src/core/index.ts'
import { closingIssues, FlowSchema, gateOf, mergeDecision, missingEvidence, needsReview, readFlow, reviewerFor, runFlow, type Flow }
  from '../src/sources/github-flow.ts'
import type { SourceContext } from '../src/sources/host.ts'
import type { GithubComment } from '../src/sources/github-trigger.ts'
import { testDeployment } from './fixtures/deployment.ts'

const PEERS = ['onenexus-superagent', 'onenexus-superagent-hdt98']
const GATE = ['all checks passed', 'windows checks passed', 'python checks passed', 'cloudflare pages preview']
const DECLARED = `review:
  reviewers: [onenexus-superagent, onenexus-superagent-hdt98]   # peer-routed, never the author
merge:
  base: develop
  require_checks: [all checks passed, windows checks passed, python checks passed, cloudflare pages preview]
  close_linked_issues: true
evidence:
  areas: [area/desktop, area/client]   # needs packaged-build screenshots
`
const review = (login: string, state: string, commit: string, association = 'COLLABORATOR'): GithubComment =>
  ({ id: Math.floor(Math.random() * 1e6), user: { login, type: 'User' }, state, commit_id: commit, author_association: association, submitted_at: '2026-11-01T00:00:00Z' })
const run = (name: string, conclusion: string | null, status = 'completed') => ({ name, status, conclusion })

describe('the declared review and merge workflow', () => {
  it('reads the declaration of issue #17 as written, and rejects an unknown field', async () => {
    const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
    vi.spyOn(commands, 'run').mockResolvedValueOnce(DECLARED)
    expect(await readFlow(commands)).toEqual({ review: { reviewers: PEERS },
      merge: { base: 'develop', require_checks: GATE, close_linked_issues: true, method: 'merge' }, evidence: { areas: ['area/desktop', 'area/client'] } })
    vi.spyOn(commands, 'run').mockRejectedValueOnce(commandError({ stderr: 'gh: Not Found (HTTP 404)', code: 1 }))
    expect(await readFlow(commands)).toBeUndefined()
    expect(FlowSchema.safeParse({ merge: { base: 'develop', automerge: true } }).success).toBe(false)
  })
  it('routes review to a peer, never the author', () => {
    expect(reviewerFor('carol', PEERS)).toBe('onenexus-superagent')
    expect(reviewerFor('onenexus-superagent', PEERS)).toBe('onenexus-superagent-hdt98')
    expect(reviewerFor('onenexus-superagent-hdt98', PEERS)).toBe('onenexus-superagent')
    expect(reviewerFor('solo', ['solo'])).toBeUndefined()
  })
  it('asks again after a dismissal or changes requested on an older head (deepseek-harness#145), but not after an approval', () => {
    const peer = 'onenexus-superagent-hdt98'
    expect(needsReview(peer, [], [], 'new')).toBe(true)
    expect(needsReview(peer, [peer], [], 'new')).toBe(false)
    expect(needsReview(peer, [], [review(peer, 'CHANGES_REQUESTED', 'old')], 'new')).toBe(true)
    // Nothing was pushed since the review, or the reviewer already spoke on the head (the redundant request on #144).
    expect(needsReview(peer, [], [review(peer, 'CHANGES_REQUESTED', 'new')], 'new')).toBe(false)
    expect(needsReview(peer, [], [review(peer, 'CHANGES_REQUESTED', 'old'), review(peer, 'COMMENTED', 'new')], 'new')).toBe(false)
    expect(needsReview(peer, [], [review(peer, 'APPROVED', 'old'), review(peer, 'DISMISSED', 'old')], 'new')).toBe(true)
    expect(needsReview(peer, [], [review(peer, 'APPROVED', 'old')], 'new')).toBe(false)
  })
  it('counts only the required checks, by their latest run, and a skipped or missing one as pending (#57, draft #52)', () => {
    const head = { head: 'x', statuses: [] }
    // The four gating runs on draft #52's head 7570d5c all concluded `skipped`.
    expect(gateOf({ ...head, checks: GATE.map(name => run(name, 'skipped')) }, GATE)).toEqual({ failing: [], pending: GATE })
    // A cancelled or failed check outside the declaration (`Issue policy`, `Route review and enable auto-merge`) does not count.
    const green = [...GATE.map(name => run(name, 'success')), run('Issue policy', 'cancelled'), run('Route review and enable auto-merge', 'failure')]
    expect(gateOf({ ...head, checks: green }, GATE)).toEqual({ failing: [], pending: [] })
    expect(gateOf({ ...head, checks: green.slice(1) }, GATE)).toEqual({ failing: [], pending: ['all checks passed'] })
    expect(gateOf({ ...head, checks: [], statuses: [{ context: 'ci/legacy', state: 'failure' }] }, ['ci/legacy'])).toEqual({ failing: ['ci/legacy'], pending: [] })
  })
  it('does not merge an approval while required checks fail, as on deepseek-harness#26', () => {
    // #26's head d03ab33 was approved by onenexus-superagent-hdt98 while three of its four gating checks had failed.
    const sha = 'd03ab334cf2f6ad11b5274547ab2cf886ba2997f'
    const pr = { user: { login: 'onenexus-superagent' }, head: { sha }, draft: false, mergeable: true, mergeable_state: 'clean' }
    const approved = [review('onenexus-superagent-hdt98', 'COMMENTED', 'c758965'), review('onenexus-superagent-hdt98', 'APPROVED', sha)]
    const checks = [run('all checks passed', 'failure'), run('python checks passed', 'success'), run('windows checks passed', 'failure'),
      run('cloudflare pages preview', 'failure')]
    const decision = mergeDecision(pr, approved, gateOf({ head: sha, checks, statuses: [] }, GATE))
    expect(decision.refuse).toEqual(['required checks failed: all checks passed, windows checks passed, cloudflare pages preview'])
    // Green checks merge; an approval of an older head, the author's own approval, or one without write access does not.
    const passed = gateOf({ head: sha, checks: GATE.map(name => run(name, 'success')), statuses: [] }, GATE)
    expect(mergeDecision(pr, approved, passed)).toEqual({ refuse: [], wait: [] })
    expect(mergeDecision(pr, [review('onenexus-superagent-hdt98', 'APPROVED', 'c758965')], passed).wait).toEqual(['no approval covers d03ab33'])
    expect(mergeDecision(pr, [review('onenexus-superagent', 'APPROVED', sha)], passed).wait).toEqual(['no approval covers d03ab33'])
    expect(mergeDecision(pr, [review('dave', 'APPROVED', sha, 'NONE')], passed).wait).toEqual(['no approval covers d03ab33'])
    expect(mergeDecision(pr, [...approved, review('erin', 'CHANGES_REQUESTED', sha)], passed).refuse).toEqual(['@erin requests changes'])
    expect(mergeDecision({ ...pr, mergeable_state: 'blocked' }, approved, passed).wait).toEqual(['GitHub does not report it as mergeable'])
  })
  it('names the Issues a body closes in this repository only', () => {
    expect(closingIssues('Fixes #12, closes acme/widgets#13 and resolves https://github.com/acme/widgets/issues/14.\nRefs #15; fixes other/repo#16',
      'acme/widgets')).toEqual([12, 13, 14])
  })
  it('flags an evidence area without a screenshot or an N/A statement', () => {
    const labels = [{ name: 'area/desktop' }]
    expect(missingEvidence({ labels, body: 'No pictures' }, ['area/desktop', 'area/client'])).toEqual(['area/desktop'])
    expect(missingEvidence({ labels, body: '![after](https://x/y.png)' }, ['area/desktop'])).toEqual([])
    expect(missingEvidence({ labels, body: 'N/A — no user-visible change: CI only' }, ['area/desktop'])).toEqual([])
    expect(missingEvidence({ labels: [{ name: 'area/ci' }], body: '' }, ['area/desktop'])).toEqual([])
  })

  /** A context whose GitHub API answers from `routes` (a function receives the call's flags) and records writes and notices. */
  function repository(routes: Record<string, unknown>, login = 'onenexus-superagent') {
    const deployment = testDeployment({ repository: 'acme/widgets', github: { cli: '/bin/false', login, noreply: '' } })
    const commands = new Commands(() => deployment, {}, new AbortController().signal)
    const writes: string[] = []
    const reads: string[] = []
    vi.spyOn(commands, 'run').mockImplementation(async (_program, args) => {
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      const method = args[args.indexOf('--method') + 1]
      if (args.includes('--method')) writes.push(`${method} ${path} ${args.filter(arg => arg.includes('=')).join(' ')}`.trim())
      else reads.push(path)
      const route = routes[`${args.includes('--method') ? `${method} ` : ''}${path}`]
      const value = typeof route === 'function' ? (route as () => unknown)() : route ?? (path.endsWith('/check-runs') ? { check_runs: [] } : [])
      if (value instanceof Error) throw value
      return JSON.stringify(args.includes('--slurp') ? [value] : value)
    })
    const state = new Map<string, unknown>()
    const notices: OutboundMessage[] = []
    const received: unknown[] = []
    const ctx = { deployment, commands, receive: (trigger: unknown) => { received.push(trigger) }, state: { get: (name: string) => state.get(name), set: (name: string, value: unknown) => {
      if (value === undefined) state.delete(name); else state.set(name, value) } },
    notify: (message: OutboundMessage) => { if (!notices.some(item => item.id === message.id)) notices.push(message) } } as unknown as SourceContext
    return { ctx, commands, writes, reads, notices, received }
  }
  const flow: Flow = FlowSchema.parse({ review: { reviewers: PEERS }, merge: { base: 'develop', require_checks: GATE, close_linked_issues: true },
    evidence: { areas: ['area/desktop'] } })
  const listed = (sha: string, fields: Record<string, unknown> = {}) => ({ number: 26, state: 'open', html_url: 'https://github.com/acme/widgets/pull/26',
    user: { login: 'onenexus-superagent' }, body: 'Fixes #20', draft: false, base: { ref: 'develop' }, head: { sha }, labels: [],
    requested_reviewers: [], ...fields })

  it('replays deepseek-harness#26 end to end: routes the peer, refuses the red head once, then merges the green one and closes #20', async () => {
    const routes: Record<string, unknown> = { 'pulls': [listed('d03ab33')], 'pulls/26/reviews': [],
      'commits/d03ab33/check-runs': { check_runs: [run('all checks passed', 'failure'), ...GATE.slice(1).map(name => run(name, 'success'))] },
      'pulls/26': { ...listed('d03ab33'), mergeable: true, mergeable_state: 'clean' }, 'PUT pulls/26/merge': { sha: 'm1' },
      'issues/20': { state: 'open' } }
    const { ctx, commands, writes, notices } = repository(routes)
    await runFlow(ctx, commands, flow)
    expect(writes).toEqual(['POST pulls/26/requested_reviewers reviewers[]=onenexus-superagent-hdt98'])
    routes['pulls'] = [listed('d03ab33', { requested_reviewers: [{ login: 'onenexus-superagent-hdt98' }] })]
    routes['pulls/26/reviews'] = [review('onenexus-superagent-hdt98', 'APPROVED', 'd03ab33')]
    await runFlow(ctx, commands, flow)
    await runFlow(ctx, commands, flow)
    expect(writes).toHaveLength(1)
    expect(notices.map(notice => notice.text)).toEqual([expect.stringMatching(/^Approved, but not merging d03ab33 while these required checks fail on it: all checks passed\./)])
    // A fix is pushed and approved again; its checks are green, so it merges pinned to that head, and its Issue closes.
    routes['pulls'] = [listed('e04', { requested_reviewers: [] })]
    routes['pulls/26'] = { ...listed('e04'), mergeable: true, mergeable_state: 'clean' }
    routes['pulls/26/reviews'] = [review('onenexus-superagent-hdt98', 'APPROVED', 'd03ab33'), review('onenexus-superagent-hdt98', 'APPROVED', 'e04')]
    routes['commits/e04/check-runs'] = { check_runs: GATE.map(name => run(name, 'success')) }
    await runFlow(ctx, commands, flow)
    expect(writes.slice(1)).toEqual(['PUT pulls/26/merge sha=e04 merge_method=merge', 'PATCH issues/20 state=closed state_reason=completed'])
    expect(notices.at(-1)).toMatchObject({ channel: { thread: 'github:20' }, text: 'Closed by [#26](https://github.com/acme/widgets/pull/26), merged as m1.' })
  })
  it('hands a review it routes to its own account to itself as a request from the author', async () => {
    const pr = listed('f05', { user: { login: 'onenexus-superagent-hdt98', type: 'User' }, title: 'Fix login' })
    const { ctx, commands, writes, received } = repository({ 'pulls': [pr] })
    await runFlow(ctx, commands, flow)
    await runFlow(ctx, commands, flow)
    expect(writes).toEqual(['POST pulls/26/requested_reviewers reviewers[]=onenexus-superagent'])
    expect(received).toEqual([expect.objectContaining({ actor: { source: 'github', id: 'onenexus-superagent-hdt98' }, addressed: 'mention',
      threads: [{ source: 'github', id: '26' }], meta: expect.objectContaining({ kind: 'review_request', isPr: true }) })])
  })
  it('leaves a draft alone: no review request, no failing-checks notice, no merge (#57)', async () => {
    const { ctx, commands, writes, notices, reads } = repository({ 'pulls': [listed('7570d5c', { draft: true })] })
    await runFlow(ctx, commands, flow)
    expect({ writes, notices, reads }).toEqual({ writes: [], notices: [], reads: ['pulls'] })
  })
  it('keeps the Issues of a direct merge to close after a failed close, and closes them next round (#57)', async () => {
    let fail = true
    const routes: Record<string, unknown> = { 'pulls': [listed('e04')], 'pulls/26': { ...listed('e04'), mergeable: true, mergeable_state: 'unstable' },
      'pulls/26/reviews': [review('onenexus-superagent-hdt98', 'APPROVED', 'e04')], 'commits/e04/check-runs': { check_runs: GATE.map(name => run(name, 'success')) },
      'PUT pulls/26/merge': { sha: 'm1' }, 'issues/20': { state: 'open' },
      'PATCH issues/20': () => fail ? commandError({ stderr: 'gh: Server Error (HTTP 502)', code: 1 }) : {} }
    const { ctx, commands, writes } = repository(routes)
    await expect(runFlow(ctx, commands, flow)).rejects.toThrow('502')
    routes['pulls'] = []
    fail = false
    await runFlow(ctx, commands, flow)
    expect(writes.filter(write => write.startsWith('PATCH'))).toHaveLength(2)
    expect(writes.filter(write => write.startsWith('PUT'))).toHaveLength(1)
    await runFlow(ctx, commands, flow)
    expect(writes.filter(write => write.startsWith('PATCH'))).toHaveLength(2)
  })
  it('acts only in the first reviewer\'s deployment, and reports a merge GitHub refuses once', async () => {
    const routes: Record<string, unknown> = { 'pulls': [listed('e04', { labels: [{ name: 'area/desktop' }] })],
      'pulls/26': { ...listed('e04'), mergeable: true, mergeable_state: 'clean' },
      'pulls/26/reviews': [review('onenexus-superagent-hdt98', 'APPROVED', 'e04')], 'commits/e04/check-runs': { check_runs: GATE.map(name => run(name, 'success')) },
      'PUT pulls/26/merge': () => commandError({ stderr: 'gh: Head branch was modified (HTTP 409)', code: 1 }) }
    const peer = repository(routes, 'onenexus-superagent-hdt98')
    await runFlow(peer.ctx, peer.commands, flow)
    expect(peer.reads).toEqual([])
    const { ctx, commands, writes, notices } = repository(routes)
    await runFlow(ctx, commands, flow)
    await runFlow(ctx, commands, flow)
    expect(writes.filter(write => write.startsWith('PUT'))).toHaveLength(1)
    expect(notices.map(notice => notice.text)).toEqual([expect.stringContaining('carries `area/desktop` but its description shows no screenshot'),
      expect.stringMatching(/^Merging e04 failed: .*HTTP 409.*A person with merge rights can merge it\.$/)])
  })
})
