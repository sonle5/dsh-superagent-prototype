import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { PromptConfigSchema, Prompts, composePrompt, defaultPrompts, teamSection } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { ExecutorConfigSchema, PolicyConfigSchema } from '../src/policy.ts'
import { githubKind } from '../src/sources/github.ts'

const dir = join(import.meta.dirname, '../examples/supercompiler')
const json = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8'))
const prepare = readFileSync(join(dir, 'prepare.sh'), 'utf8')
const finish = readFileSync(join(dir, 'finish.sh'), 'utf8')
const bench = readFileSync(join(dir, 'compiler-bench.sh'), 'utf8')
const wake = readFileSync(join(dir, 'wake.sh'), 'utf8')
const pageScript = readFileSync(join(dir, 'page.sh'), 'utf8')
/** The script compiler-bench.sh runs in the pod for submit, as it assigns it. */
const SUBMIT_IN_POD = execFileSync('sh', ['-c', `${/^SUBMIT=.*$/m.exec(bench)?.[0] ?? 'SUBMIT='}\nprintf %s "$SUBMIT"`], { encoding: 'utf8' })

it('parses every supercompiler settings block and fits the prepare, finish, wake and page commands and the agents\' own in the executor', () => {
  const executor = ExecutorConfigSchema.parse({ ...json('executor.json') as object, prepare, finish, wake, page: pageScript,
    commands: { 'compiler-bench': bench } })
  expect(executor.page).toBe(pageScript)
  expect(pageScript.length).toBeLessThanOrEqual(4000)
  expect(executor.blockedCommands).not.toContain('kubectl')
  // What changed wakes the agent, the budget's marks and idle GPUs included, so no timer does (sonle5/nexus-compiler#869).
  expect(executor.wakeMinutes).toBe(0)
  // Each Ticket's token budget is the pair prepare writes to its marker.
  expect(executor.tokenBudget).toBe('.compiler-bench.json')
  const policy = PolicyConfigSchema.parse(json('policy.json'))
  expect(policy.rules.map(rule => rule.id)).toEqual(['agentic-compiler'])
  const source = json('source-github.json') as { config: unknown }
  expect(githubKind.schema.parse(source.config)).toMatchObject({ repository: 'sonle5/sglang', notifications: true, assignments: true })
  expect(githubKind.policy!.schema.safeParse({ allowed: policy.sources.github!.allowed }).success).toBe(true)
})

it('keeps the default team sections, names no merge CLI, and sends no agent to a skill (sonle5/nexus-compiler#874)', () => {
  const prompts = PromptConfigSchema.parse(json('prompts.json'))
  const defaults = defaultPrompts()
  for (const section of ['communication', 'scope', 'delivery'] as const) expect(prompts[section].startsWith(defaults[section])).toBe(true)
  expect(prompts.delivery).toContain('names no merge CLI')
  expect(prompts.delivery).not.toMatch(/pr merge \d|--auto --merge --match-head-commit \$/)
  expect(prompts.skills).toEqual({})
  for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name), 'utf8'), name).not.toMatch(/compiler-bench`? skill|skill-compiler-bench|skill's/)
  const readme = readFileSync(join(dir, 'README.md'), 'utf8')
  for (const fact of ['nexus_compiler compiler-bench test --help',
    'How many subagents run at once is set by DSH\'s `maxActiveSubagents` (default 8), per subagent tree; the lead consumes no slot.',
    'a line ending with ` [sender=<id>]` goes instead to that subagent, resuming it with its history',
    'Resuming a finished subagent takes one of the 8 active subagent slots; when all 8 are in use, DSH refuses the resume and the line goes to the lead',
    'At handoff it does not look: the cursor stays, and the first look once the person\'s message arrives sends everything since, writers\' lines included',
    'The check looks also while an Input waits for the lead, or while the lead\'s turn waits for its model provider',
    'compiler-bench stop zero', 'compiler-bench final --unattended', 'compiler-bench follow final', 'compiler-bench booking --release',
    '| [page.sh](page.sh) |', 'compiler-bench page --help']) expect(readme).toContain(fact)
  expect(JSON.stringify(json('policy.json'))).toContain('`compiler-bench` command')
})

it('gives every agent of a Ticket the goal page: the compiler\'s text word for word, then this deployment\'s, which names the accounts the policy lets steer (sonle5/nexus-compiler#874)', () => {
  const { goal } = PromptConfigSchema.parse(json('prompts.json'))
  // goal.md is a copy of nexus-compiler's nexus_compiler/docs/goal.md. The page stands under a heading of its own, so it has no title.
  const [, text] = /^.+\n\n([^]+)$/.exec(readFileSync(join(dir, 'goal.md'), 'utf8'))!
  expect(goal).toBe(`${text!.replaceAll(/^## /gm, '### ')}\n${readFileSync(join(dir, 'goal-ticket.md'), 'utf8')}`.trimEnd())
  const allowed = PolicyConfigSchema.parse(json('policy.json')).sources.github!.allowed as { id: string }[]
  expect(goal).toContain(`${allowed.map(person => person.id).join(' and ')} steers this session`)
  for (const fact of [
    'No default cluster is recorded.',
    'A line naming its sender (`[sender=<id>]`) goes to that agent, resuming it with its history',
    'a line without one, or whose sender cannot be reached, goes to the ticket\'s worker',
    'a line wakes its agent if idle, so no agent need poll',
    'Resuming a finished subagent takes one of the 8 active subagent slots; when all 8 are in use, DSH refuses it and the line goes to the ticket\'s worker',
  ]) expect(goal).toContain(fact)
  expect(createHash('sha256').update(readFileSync(join(dir, 'goal.md'), 'utf8')).digest('hex'))
    .toBe('f71fdd9af15f6eefb403c796dac6e75fa118bb03fe1d5873550b8c578a53e00b')
  expect(goal).toContain('Bookings do not queue for GPUs. Submits can queue. Unattended finals and failed releases can retry.')
  expect(goal).toContain('submit --depth N')
  expect(goal).toContain('submit --confirm TURN')
  expect(goal).toContain('matching stock jobs')
  expect(goal).toContain('same boot')
  expect(goal).toContain('incorrect result disqualifies')
  expect(goal).toContain('keeps the original depth')
  expect(goal).toContain('Null check cadence is the operator\'s')
  expect(goal).toContain('--profile')
  expect(goal).toContain('compiler-bench where-time --turn N')
  expect(goal).toContain('whole-GPU')
  expect(goal).toContain('not a speedup')
})

it('delivers that goal natively to the worker and to each subagent, not as a skill (sonle5/nexus-compiler#874)', () => {
  const config = PromptConfigSchema.parse(json('prompts.json'))
  const { goal } = config
  const worker = composePrompt(config, 'worker')
  const child = teamSection(config, 'goal')
  expect(worker).toContain(`## Goal\n${goal}`)
  expect(child).toBe(`## Goal\n${goal}`)
  for (const prompt of [worker, child]) {
    for (const fact of ['A bank is an option for the final, not the goal', 'With no bank after the baseline checks, the final records a failed verdict',
      'remaining budget and, when available, the estimated final cost', 'The lead can work alone or with parallel writers',
      'same goal and budget', 'decide how to coordinate', 'can exchange messages while measurements run',
      'The lead chooses GPUs', 'Only the lead starts `compiler-bench final`',
      'The lead starts parallel writers with `subagent`', 'Writers own experiments across turns',
      'Each writer chooses, implements and submits its own candidates', 'separate candidate paths',
      'decides what to try next from its own measurements, failures and refusals', '`send_message`']) {
      expect(prompt).toContain(fact)
    }
    expect(prompt).not.toMatch(/Keep searching while|why further search|no assigned strategies|Use the host's own messages|Search in parallel while measurements run/i)
  }
  expect(composePrompt(config, 'orchestrator')).not.toContain('## Goal')
})

it('fits prompts.json in the default promptMaxChars', () => {
  const state = mkdtempSync(join(tmpdir(), 'supercompiler-prompts-')), store = new Store(join(state, 'db'))
  try {
    const saved = new Prompts(store, () => 100_000, () => undefined, () => true).validate(json('prompts.json'))
    expect(JSON.stringify(saved).length).toBeLessThanOrEqual(100_000)
  } finally { store.close(); rmSync(state, { recursive: true, force: true }) }
})

/** Runs prepare.sh with stub `gh`, `git`, `kubectl` and `setsid` that log their arguments, on an issue body and a cluster index. */
const START_COMMIT = '64beae2f9f'.padEnd(40, '0')
type Cluster = { name: string; context: string; namespace: string; chips: string[]; state: string; expiresAt: string }
const cluster = (name: string, chips: string[], state = 'connected', namespace = 'supercompiler'): Cluster =>
  ({ name, context: namespace === 'supercompiler' ? name : `${name}/${namespace}`, namespace, chips, state, expiresAt: '2026-12-05T00:00:00Z' })
const CLUSTERS = [cluster('mem1', ['mi350x']), cluster('ric1-rd', ['mi355x'], 'connected', 'sc')]
function runPrepare(body: string, { pushed = true, fetchError = undefined as string | undefined, startRef = undefined as string | undefined, clusters = CLUSTERS as Cluster[] | null, commitFound = true,
  env = {} as Record<string, string> } = {}): { status: number; output: string; log: string; marker: string; ticket: string } {
  const root = mkdtempSync(join(tmpdir(), 'supercompiler-'))
  const bin = join(root, 'bin'), ticket = join(root, 'work', 'tune-1'), log = join(root, 'log'), fetched = join(root, 'fetched')
  mkdirSync(bin); mkdirSync(join(root, 'work'))
  writeFileSync(join(root, 'body'), body)
  // The default index path, under HOME. prepare reads no index (sonle5/nexus-compiler#757); with `clusters` null there is none.
  mkdirSync(join(root, '.kube')); if (clusters) writeFileSync(join(root, '.kube', 'clusters.json'), JSON.stringify(clusters))
  const stub = (name: string, script: string) => { writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${script}\n`); chmodSync(join(bin, name), 0o755) }
  stub('gh', `jq -n --rawfile body "${join(root, 'body')}" '{$body}'`)
  // Without `pushed`, the fork has no Ticket branch yet, so fetching it fails as git does for a missing ref; `fetchError`
  // fails it for another reason. `startRef` is the start commit an earlier prepare of the Ticket kept in the clone's start ref.
  // `rev-parse --verify` resolves that ref once kept or fetched, HEAD to START_COMMIT and an Engine commit to itself, and fails
  // before; without `commitFound` the fork has no such commit.
  if (startRef !== undefined) writeFileSync(fetched, startRef)
  const agentFetch = pushed ? 'true' : `echo "fatal: ${fetchError ?? "couldn't find remote ref refs/heads/agent/tune-1"}" >&2; exit 128`
  stub('git', `case "$*" in *"refs/heads/agent/"*) ${agentFetch};; *"rev-parse"*"--verify"*) [ -s "${fetched}" ] || exit 1; s=$(cat "${fetched}"); [ "$s" = HEAD ] && s=${START_COMMIT}; echo "$s";; *"-start"*) ${commitFound ? 'for a; do s=${a#+}; done; echo "${s%%:*}" >"' + fetched + '"' : 'echo "fatal: remote error: upload-pack: not our ref" >&2; exit 128'};; *"worktree add"*) mkdir -p "${ticket}";; *rev-parse*) echo "${join(root, 'exclude')}";; esac`)
  // Turn 0 is the agent's to start (sonle5/nexus-compiler#757): any pod command prepare ran would show in the log.
  stub('setsid', '')
  stub('kubectl', '')
  try {
    const output = execFileSync('sh', ['-c', prepare], { cwd: join(root, 'work'), encoding: 'utf8', stdio: 'pipe', env: { PATH: `${bin}:/usr/bin:/bin:/sbin`,
      HOME: root, DSH_SUPERAGENT_DIR: ticket, DSH_SUPERAGENT_NAME: 'tune-1', DSH_SUPERAGENT_TICKET: 't1', DSH_SUPERAGENT_GITHUB_NUMBER: '7',
      DSH_SUPERAGENT_GITHUB_REPOSITORY: 'sonle5/sglang', ...env } })
    return { status: 0, output, log: readFileSync(log, 'utf8'), marker: readFileSync(join(ticket, '.compiler-bench.json'), 'utf8'), ticket }
  } catch (error) {
    const failed = error as { status: number; stderr: string }
    return { status: failed.status, output: failed.stderr, log: readFileSync(log, 'utf8'), marker: '', ticket }
  }
}
const LAUNCH = 'python3 -m sglang.launch_server --model-path deepseek-ai/DeepSeek-V4-Flash --tp 4'
const TRACES = 'https://example.com/agentx/traces.jsonl', TRACES_SHA = 'ab'.repeat(32)
const traffic = `url: ${TRACES}\nsha256: ${TRACES_SHA}`
/** An issue as the fork's form (sonle5/sglang#21) renders it, with `fields` replacing or adding a heading's value. */
const issue = (budget: string, fields: Record<string, string> = {}) => Object.entries({ 'Launch command': LAUNCH, Traffic: traffic,
  Hardware: 'mi355x', Cluster: '_No response_', GPUs: '4', 'GPU-hour budget': budget, 'Token budget': 'input 40000000 / output 2000000', 'Engine commit': '_No response_', ...fields })
  .map(([label, value]) => `### ${label}\n\n${value}\n`).join('\n')
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

// Each run starts a shell and its stubs, which a loaded test machine can take seconds for.
it('prepare records the issue and its Token budget, creates the Ticket worktree, and derives nothing else from the issue', { timeout: 30_000 }, () => {
  const body = issue('2.5')
  const run = runPrepare(body)
  expect(run.status).toBe(0)
  expect(run.log).toContain('gh issue view 7 -R sonle5/sglang --json body')
  expect(run.log).toMatch(/git -C \S+sglang-fork worktree add -B agent\/tune-1 \S+tune-1 refs\/dsh-superagent\/t1/)
  // sonle5/nexus-compiler#758: the issue is the agent's initial context. prepare picks no cluster and starts no turn 0.
  expect(run.log).not.toMatch(/^(kubectl|setsid) /m)
  expect(run.output).toBe(`prepare: #7 recorded, body sha256 ${sha256(body)}; agent/tune-1 starts at its pushed head; the agent distills the inputs and starts turn 0\n`)
  for (const removed of ['--start-root', '--task', 'task.json', '--allocation']) expect(run.log).not.toContain(removed)
  expect(JSON.parse(run.marker)).toEqual({ root: '/data/sc-run/supercompiler/tune-1', issue: { repository: 'sonle5/sglang', number: 7, body_sha256: sha256(body) },
    budget_tokens: { input: 40_000_000, output: 2_000_000 } })
})

it('prepare reads no part of the issue but the Token budget: any text elsewhere passes, and none of it reaches the marker', { timeout: 90_000 }, () => {
  // sonle5/nexus-compiler#758: each of these failed the Ticket, or set a value, before. The agent distills them now.
  const index = [cluster('down1', ['mi355x'], 'tunnel-down'), cluster('ric1-rd', ['mi355x'], 'connected', 'sc')]
  for (const [fields, clusters] of [[{ Concurrency: 'c32 and c64, c64 main' }, index], [{ 'Engine commit': 'c0ffee'.padEnd(40, '1') }, index],
    [{ Traffic: 'the AgentX traces on Hugging Face' }, index], [{ Lock: '/data/lock.json; rm -rf /' }, index], [{ 'GPU-hour budget': 'two' }, index],
    [{ GPUs: 'eight, on one node' }, index], [{ Hardware: 'MI355X' }, index], [{ Cluster: 'ric2-rd if it has free GPUs, else any' }, index],
    [{ 'Launch command': `${LAUNCH}\nor --tp 8 if it fits` }, null], [{ 'Launch command': '_No response_', 'GPU-hour budget': '_No response_' }, null]] as const) {
    const body = issue('2.5', fields)
    const run = runPrepare(body, { clusters })
    expect(run.status).toBe(0)
    expect(JSON.parse(run.marker)).toEqual({ root: '/data/sc-run/supercompiler/tune-1', issue: { repository: 'sonle5/sglang', number: 7, body_sha256: sha256(body) },
      budget_tokens: { input: 40_000_000, output: 2_000_000 } })
    expect(run.log).not.toMatch(/^(kubectl|setsid) /m)
    // The Ticket starts at the fork's default-branch head, whatever commit the issue names.
    expect(run.log).toMatch(/ fetch --no-tags \S+ \+HEAD:refs\/dsh-superagent\/t1-start$/m)
  }
})

it('prepare resumes a Ticket on its pushed branch, starts a new one from the fork\'s default branch, and stops on other fetch errors', { timeout: 30_000 }, () => {
  const fetches = (log: string) => log.split('\n').filter(line => / fetch /.test(line))
  const start = expect.stringMatching(/\+HEAD:refs\/dsh-superagent\/t1-start$/)
  const resumed = runPrepare(issue('2.5'))
  expect(fetches(resumed.log)).toEqual([start, expect.stringMatching(/\+refs\/heads\/agent\/tune-1:refs\/dsh-superagent\/t1$/)])
  expect(resumed.log).not.toContain('update-ref')
  const fresh = runPrepare(issue('2.5'), { pushed: false })
  expect(fresh.status).toBe(0)
  expect(fetches(fresh.log)).toEqual([start, expect.stringMatching(/\+refs\/heads\/agent\/tune-1:/)])
  expect(fresh.log).toContain(`update-ref refs/dsh-superagent/t1 ${START_COMMIT}`)
  // A network or auth error is not "no branch yet": falling back would reset the agent's branch to main.
  const broken = runPrepare(issue('2.5'), { pushed: false, fetchError: 'unable to access: Could not resolve host' })
  expect(broken.status).toBe(1)
  expect(broken.output).toContain('Ticket branch: fatal: unable to access')
  expect(broken.log).not.toMatch(/worktree add|^kubectl /m)
})

it('a retried prepare keeps the fork head it took first when the fork\'s default branch moved', { timeout: 30_000 }, () => {
  // sonle5/nexus-compiler#758: prepare reads no pod and no Engine commit, so the head it took first stays in the clone's start ref.
  const earlier = 'a1b2c3d4e5'.padEnd(40, '0')
  const run = runPrepare(issue('2.5', { 'Engine commit': 'c0ffee'.padEnd(40, '1') }), { pushed: false, startRef: earlier })
  expect(run.status).toBe(0)
  expect(run.log).not.toMatch(/ fetch .*-start$/m)
  expect(run.log).toContain(`update-ref refs/dsh-superagent/t1 ${earlier}`)
  expect(run.output).toContain(`agent/tune-1 starts at ${earlier};`)
  expect(run.log).not.toMatch(/^(kubectl|setsid) /m)
})

it('the README documents every issue-form heading prepare reads', () => {
  // sonle5/sglang#24 / #507: a required field the README omits leaves the session start failing unexplained.
  const readme = readFileSync(join(dir, 'README.md'), 'utf8')
  for (const [, heading] of prepare.matchAll(/c\("([^"]+)";/g)) expect(readme).toMatch(new RegExp(String.raw`^- \`### ${heading}\`( \(optional\))?: `, 'm'))
})

it('prepare records the Token budget pair, or null for an empty one, and refuses a malformed one, before any worktree or pod command', { timeout: 60_000 }, () => {
  // sonle5/nexus-compiler#482: the model proxy meters input and output tokens apart, so the budget is one whole number for each.
  const run = runPrepare(issue('2.5', { 'Token budget': 'input 31337 / output 42' }))
  expect(run.status).toBe(0)
  expect(JSON.parse(run.marker).budget_tokens).toEqual({ input: 31337, output: 42 })
  // Windows line ends and padding around the value are not lines of their own.
  expect(JSON.parse(runPrepare(issue('2.5', { 'Token budget': '  input 1 / output 2  ' }).replace(/\n/g, '\r\n')).marker).budget_tokens).toEqual({ input: 1, output: 2 })
  // An empty Token budget means no limit (#482, ruling 6): the session is still metered, with a key that has none. So does an
  // issue with no Token budget field at all.
  const omitted = issue('2.5').replace('### Token budget\n\ninput 40000000 / output 2000000\n\n', '')
  expect(omitted).not.toContain('Token budget')
  for (const body of [issue('2.5', { 'Token budget': '_No response_' }), issue('2.5', { 'Token budget': '' }), omitted]) {
    const open = runPrepare(body)
    expect(open.status).toBe(0)
    expect(JSON.parse(open.marker).budget_tokens).toBeNull()
  }
  for (const budget of ['input 40M / output 2M', 'input 0 / output 2', 'input 40 / output 02', 'output 2 / input 40', 'input 40',
    'input 40 / output 2 / total 42', '40 / 2', 'input -1 / output 2', 'input 4e7 / output 2e6', 'input 40 /output 2', 'input 4.5 / output 2']) {
    const refused = runPrepare(issue('2.5', { 'Token budget': budget }))
    expect(refused.status).toBe(1)
    expect(refused.output).toContain('"Token budget" must be input N / output M, or empty for no limit')
    expect(refused.log).not.toMatch(/^(git|kubectl) /m)
  }
  expect(runPrepare(issue('2.5', { 'Token budget': 'input 1 / output 2\ninput 3 / output 4' })).output).toContain('"Token budget" has too many lines')
})

it('prepare writes the marker as one line of JSON', { timeout: 30_000 }, () => {
  const run = runPrepare(issue('2.5'))
  expect(run.marker.trim().split('\n')).toHaveLength(1)
  expect(JSON.parse(run.marker).root).toBe('/data/sc-run/supercompiler/tune-1')
})

const MARKER = JSON.stringify({ root: '/data/sc-run/supercompiler/tune-1', issue: { repository: 'sonle5/sglang', number: 7, body_sha256: sha256('') }, budget_tokens: null })

/** One cluster's session as the stand-in compiler of `runFinish` answers for it. */
interface Finishing {
  connection?: string
  /** What `snapshot` says: no session without `phase`, none that recorded its inputs without a budget; `nets`, the banked turns' net gains. */
  phase?: 'starting' | 'active'; budget?: null; nets?: number[]
  /** `status.final_target` still considers turns older than `snapshot`'s last 100. */
  olderNets?: number[]
  /** `status` lists all jobs, even when `snapshot` already has a scored baseline. */
  baseline?: Record<string, { state: 'running' | 'in line' | 'done' | 'not running'; job?: string }>
  /** Unreachable until another cluster's final starts. */
  afterFinal?: string
  /** The outcome the agent's final recorded before the Ticket ended, or while the final finish.sh starts waits for it. */
  record?: string; agent?: string
  /** What the final finish.sh starts records; without it that final ends with an error and no record. */
  writes?: string
  /** Whether a turn 0 runs; the session's bookings, each its GPUs; how many releases a job that still runs refuses. */
  zero?: boolean; bookings?: string[]; busy?: number
  /** A final no agent attends already runs, left by a lost waiter. */
  runningFinal?: boolean; startsDuringProbe?: boolean; lostWhileFollowing?: boolean
  unfinished?: boolean; accepted?: boolean; ineligible?: number; losesContact?: boolean
  /** A prior interrupted final run's output, which `follow final` still finds while no new run started. */
  priorFinal?: string
  /** The no-run wording `_follow_main` uses. */
  noFinalForm?: 'long' | 'short'
  /** How often it goes wrong: a read loses its connection midway, does not reach the pod, gets no answer or is killed
   * there, a final is refused, cut before launch, or reports a launch without a run, the booking platform gives no answer. */
  wrong?: Partial<Record<'cut stop' | 'cut final' | 'cut prelaunch' | 'cut running' | 'cut booking' | 'cut status' | 'down stop' | 'down status' | 'down final' | 'hang snapshot' | 'kill final' | 'fault booking' | 'refuse final' | 'launch without run', number>>
}
/** Takes one off the count in a file, and fails once it is 0 or where there is none. */
const LESS = 'less() { n=$(cat "$1" 2>/dev/null || echo 0); [ "$n" -gt 0 ] && echo $((n - 1)) >"$1"; }'
/** finish.sh's stub commands, which find a run's files in its $HOME; one folder for every run, as `POD_BIN`. */
const FINISH_BIN = mkdtempSync(join(tmpdir(), 'supercompiler-finish-bin-'))
for (const [name, script] of Object.entries({
  // A comment appears whole, as on GitHub, so a test that waits for it reads all of it; it also joins the issue's comments.
  gh: `echo "gh $*" >>"$HOME/log"
if [ "$1" = api ]; then exec cat "$HOME/comments"; fi
if less "$HOME/refused"; then exit 1; fi
cat >"$HOME/part"; mv "$HOME/part" "$HOME/comment"; cat "$HOME/comment" >>"$HOME/comments"; echo >>"$HOME/comments"; echo x >>"$HOME/posted"`,
  // Without a real wait, a waiter that never ends would keep a processor busy, so one that looks too often is ended.
  sleep: 'echo "sleep $*" >>"$HOME/log"; [ $(wc -l <"$HOME/log") -lt 200 ] || kill -9 $PPID',
  date: '[ -e "$HOME/days" ] || exec /bin/date "$@"; echo x >>"$HOME/days"; echo $(($(wc -l <"$HOME/days") * 86400))',
  // exec --context NAME/sc -n sc nexus-compiler -- sh -c SCRIPT sh ROOT ARGUMENT...: run here, in the directory that stands for ROOT.
  kubectl: `pod=$HOME/\${3%/sc}; script=\${10}
[ "\${12}" = /data/sc-run/supercompiler/tune-1 ] || { echo "another root: \${12}" >&2; exit 1; }
if [ -f "$pod/afterFinal" ] && [ ! -f "$HOME/$(cat "$pod/afterFinal")/final.started" ]; then exit 1; fi
if less "$pod/down \${13}"; then echo "Unable to connect to the server" >&2; exit 1; fi
if less "$pod/hang \${13}"; then exec /bin/sleep 30; fi
shift 12; exec sh -c "$script" sh "$pod" "$@"`,
  python3: `shift 3; for pod; do :; done; echo "\${pod##*/}: $*" | sed "s| --root $pod$||" >>"$HOME/log"
error() { echo "error: $*"; exit 1; }
# A read that loses its connection ends with its shell, before that says how the command ended; the command itself runs on.
cut() { ! less "$pod/cut $1" || { echo "read so far"; kill -9 $PPID; exit; }; }
ends() {
  i=0; while [ -e "$HOME/hold" ] && [ $i -lt 100 ]; do /bin/sleep 0.1; i=$((i + 1)); done
  [ ! -e "$pod/agent" ] || mv "$pod/agent" "$pod/session/final.json"
  if [ -e "$pod/session/final.json" ]; then cat "$pod/session/final.json"; return 0; fi
  [ ! -e "$pod/session/token_spend.json" ] || cp "$pod/session/token_spend.json" "$pod/spend-at-final"
  [ -e "$pod/writes" ] || { seq 50; error "no answer from 10.0.0.7:8192"; }
  rm -f "$pod/running"; cp "$pod/writes" "$pod/session/final.json"; echo x >>"$pod/record-writes"; : >"$pod/bookings"; cat "$pod/session/final.json"
}
case "$1 $2" in
"stop zero") cut stop; rm "$pod/zero" 2>/dev/null || error "no turn 0 runs"; echo '{"stopped": "zero"}';;
"stop "*) cut stop; part=$2; job=$(jq -er --arg part "$part" '.baseline[$part].job' "$pod/status") || error "no job of the session runs $part"
  jq -c --arg job "$job" '.baseline |= with_entries(if .value.job == $job then .value = {state:"not running"} end)' "$pod/status" >"$pod/next"; mv "$pod/next" "$pod/status"
  echo "{\\"stopped\\": \\"$part\\"}";;
"status "*) cut status; cat "$pod/status"; if [ -f "$pod/lose" ]; then mv "$pod/lose" "$pod/down stop"; fi;;
"snapshot "*) if [ -e "$pod/session/final.json" ]; then jq -c --slurpfile final "$pod/session/final.json" '. + {phase: "final", final_available: true, final: $final[0]}' "$pod/snapshot"
  else jq -c --slurpfile status "$pod/status" '.baseline.current_step = ([$status[0].baseline // {} | to_entries[] | select(.value.state == "running") | .key][0] // "lock")' "$pod/snapshot"; fi;;
"final "*) if [ -e "$pod/running" ] && less "$pod/cut running"; then echo "checking"; kill -9 $PPID; exit; fi
  if [ -e "$pod/running" ]; then error "a final that no agent attends runs or waits since 09:00: compiler-bench follow final reads it back"; fi
  if less "$pod/cut prelaunch"; then echo "starting final"; kill -9 $PPID; exit; fi
  if less "$pod/refuse final"; then echo "error: a temporary refusal" >&2; exit 1; fi
  if less "$pod/launch without run"; then echo "[compiler-bench] final final-1-1 runs detached" >&2; exit 0; fi
  [ ! -e "$pod/session/final.json" ] || error "the session's final record is already written"
  echo x >>"$pod/final.started"; echo x >>"$pod/final.new"; echo "[compiler-bench] final final-1-1 runs detached" >&2; cut final
  ! less "$pod/kill final" || kill -9 $$
  ends;;
"follow final") cut final
  if less "$pod/interrupted"; then rm "$pod/running"; error "unfinished after one valid run"; fi
  if [ -e "$pod/running" ] || [ -e "$pod/final.new" ] || [ -e "$pod/session/final.json" ]; then ends
  elif [ -e "$pod/prior.final" ]; then cat "$pod/prior.final"; exit 1
  elif [ -e "$pod/final.started" ]; then ends
  elif [ "$(cat "$pod/no-final-form" 2>/dev/null)" = short ]; then error "no submit or final final under $pod: nothing"
  else error "no submit, baseline job or final final under $pod: nothing"; fi;;
"booking --root") cut booking; fault=null; ! less "$pod/fault booking" || fault='"no answer"'
  jq -Rnc --argjson fault "$fault" '{bookings: [inputs | {gpus: split(",")}], $fault}' "$pod/bookings";;
"booking --release") ! less "$pod/busy" || error "in use: a slow-tier job"
  grep -vxF "$3" "$pod/bookings" >"$pod/left" 2>/dev/null || :; mv "$pod/left" "$pod/bookings"; echo '{"bookings": []}';;
*) echo "error: unexpected: $*"; exit 2;;
esac`,
})) writeFileSync(join(FINISH_BIN, name), `#!/bin/sh\n${LESS}\n${script}\n`, { mode: 0o755 })

const RECORD = '{"passed": true, "failed": null, "gpu_hours": 106.9, "score": {"frontier": {"verdict": "gain"}}}'
const AGENT_RECORD = '{"passed": false, "failed": "the agent\'s", "gpu_hours": 12, "score": {}}'
/** What `snapshot` says of a cluster with no banked turn: final `passed` false, no GPUs booted. */
const NO_BANK_RECORD = '{"passed": false, "failed": "no banked triple in turns.jsonl with a gain over the baseline\'s stock", "gpu_hours": 0, "score": {}}'
/** The Ticket meter's spend as the deployment reads it: so far, while the key stays, and in all, once the Ticket ended. */
const SO_FAR = '{"ticket":"0123456789abcdef0123456789abcdef","state":"active","inputTokens":1001,"outputTokens":44,"requests":2,'
  + '"limit":{"inputTokens":40000000,"outputTokens":2000001},"asOf":"2026-12-11T04:58:31Z"}'
const TICKET_END = '{"ticket":"0123456789abcdef0123456789abcdef","state":"revoked","inputTokens":1234,"outputTokens":56,"requests":3,'
  + '"limit":{"inputTokens":40000000,"outputTokens":2000001},"asOf":"2026-12-11T05:07:09Z"}'

/**
 * Runs finish.sh once a Ticket ended, with stub `gh`, `kubectl` and `sleep`, the real `perl` and `jq`, and in each cluster's pod a
 * stand-in for compiler-bench that answers as sonle5/nexus-compiler#874 has it. `comments` are the bodies of the issue's comments
 * so far, of which GitHub takes none the first `refused` times; `spend` is the Ticket meter's spend the deployment passes. The
 * waiter outlives the command, so `comment` and the rest read what it did so far, unless `wait` lets it end first; with `hold` a
 * final runs until `ends` is called. With `days` a day passes at each look at the clock. A short read is given up after `limit`
 * seconds.
 */
function runFinish(pods: Record<string, Finishing>, { marker = true, sessionRoot = '/data/sc-run/supercompiler/tune-1', recorded = undefined as Cluster | undefined, comments = '', wait = true,
  spend = undefined as string | undefined, refused = 0, hold = false, days = false, limit = 60 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'supercompiler-finish-')), ticket = join(root, 'work', 'tune-1')
  mkdirSync(ticket, { recursive: true })
  const markerText = JSON.stringify({ ...JSON.parse(MARKER), root: sessionRoot, ...recorded ? { cluster: recorded.name, context: recorded.context, namespace: recorded.namespace } : {} })
  const files: Record<string, string | undefined> = { comments, refused: String(refused), hold: hold ? '' : undefined, days: days ? '' : undefined, log: '',
    'work/tune-1/.compiler-bench.json': marker ? markerText : undefined,
    'clusters.json': JSON.stringify(Object.entries(pods).map(([name, pod]) => cluster(name, [], pod.connection, 'sc'))) }
  for (const [name, { phase, budget = 74, nets = [], olderNets = [], baseline, afterFinal, record, agent, writes, zero, bookings = [], busy = 0, runningFinal = false,
    unfinished = false, accepted = false, startsDuringProbe = false, lostWhileFollowing, ineligible, losesContact, priorFinal, noFinalForm = 'long', wrong = {} }] of Object.entries(pods)) {
    mkdirSync(join(root, name, 'session'), { recursive: true })
    const inPod = { record: undefined, agent, writes, zero: zero ? '' : undefined, afterFinal, busy: String(busy),
      status: JSON.stringify({ turn0: phase === 'active', baseline: baseline ?? null, final_running: runningFinal,
        final_target: { state: runningFinal && !startsDuringProbe ? 'live' : unfinished || accepted ? 'unfinished' : 'active',
          net_gain_pct: nets.length || olderNets.length ? Math.max(...nets, ...olderNets) : null },
        final_plan: unfinished ? { unfinished, turn: 3 } : null, final_observations: accepted ? [{ turn: 3, id: 'full-0' }] : [] }),
      bookings: bookings.map(gpus => `${gpus}\n`).join(''), prior: priorFinal, 'no-final-form': noFinalForm,
      ...Object.fromEntries(Object.entries(wrong).map(([what, times]) => [what, String(times)])),
      lose: losesContact ? '11' : undefined, interrupted: lostWhileFollowing ? '1' : undefined,
      snapshot: JSON.stringify({ phase: phase ?? 'uninitialized', final_available: false, usage: { budget_gpu_hours: phase || record ? budget : null }, final: null,
        baseline: { state: phase === 'active' ? 'ready' : baseline ? 'measuring' : phase === 'starting' ? 'preparing' : 'uninitialized', current_step: null },
        candidates_truncated: olderNets.length > 0, counts: { banked: nets.length + olderNets.length }, candidates: [
          { turn: 1, state: 'not_banked', measurement: { net_gain_pct: 99 } }, { turn: 2, state: 'awaiting', measurement: null },
          ...(ineligible === undefined ? [] : [{ turn: 100, state: 'banked', measurement: { net_gain_pct: ineligible } }]),
          ...nets.map((net, i) => ({ turn: i + 3, state: 'banked', measurement: { net_gain_pct: net } }))] }) }
    for (const [file, text] of Object.entries(inPod)) files[`${name}/${file}`] = text
    if (record !== undefined) files[`${name}/session/final.json`] = record
    if (runningFinal) { files[`${name}/final.started`] = 'x\n'; files[`${name}/running`] = '' }
    if (priorFinal !== undefined) files[`${name}/prior.final`] = priorFinal
  }
  for (const [file, text] of Object.entries(files)) if (text !== undefined) writeFileSync(join(root, file), text)
  const env = { PATH: `${FINISH_BIN}:/usr/bin:/bin:/sbin`, HOME: root, DSH_SUPERAGENT_DIR: ticket, DSH_SUPERAGENT_NAME: 'tune-1', DSH_SUPERAGENT_CLUSTERS: join(root, 'clusters.json'),
    DSH_SUPERAGENT_GITHUB_REPOSITORY: 'sonle5/sglang', ...spend === undefined ? {} : { DSH_SUPERAGENT_TOKEN_SPEND: spend } }
  const script = finish.replaceAll(/\b(bench|pod) 60 /g, `$1 ${limit} `)
  const ran = spawnSync('perl', ['-e', 'setpgrp; exec @ARGV', 'sh', '-c', wait ? `${script}\nwait` : script], { cwd: join(root, 'work'), encoding: 'utf8', env })
  const read = (path: string) => existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : ''
  const calls = () => read('log').split('\n').filter(Boolean)
  return { root, status: ran.status, output: ran.stdout, error: ran.stderr, read, comment: () => read('comment'), calls, group: -ran.pid, ends: () => rmSync(join(root, 'hold')),
    posted: () => read('posted').split('\n').filter(Boolean).length,
    /** What compiler-bench was asked on a cluster, or on all, without the checks at the start of each look. */
    asked: (name = '') => calls().filter(call => call.startsWith(name) && !/^(gh|sleep) |: (snapshot|status|stop zero)$/.test(call)), looks: () => calls().filter(call => call === 'sleep 60').length,
    waiter: () => read('.local/state/supercompiler/tune-1.finish.log') }
}


/** A stub `kubectl` that logs its arguments and runs `$PODS`; one file for every run, as macOS takes a third of a second to clear a new one. */
const POD_BIN = mkdtempSync(join(tmpdir(), 'supercompiler-pods-'))
writeFileSync(join(POD_BIN, 'kubectl'), '#!/bin/sh\necho "$KUBECONFIG: kubectl $*" >> "$LOG"\n. "$PODS"\n', { mode: 0o755 })
/**
 * Runs compiler-bench.sh, the agents' own command (sonle5/nexus-compiler#869), with the stub `kubectl` running `pods`' script for the
 * cluster its `--context` names. `recorded` is the cluster the marker names, null for none yet; without `ticket` the shell is no
 * Ticket's. A cluster is given up after `limit` seconds here, not a minute, which a stub that answers never needs. With `since` it
 * runs wake.sh instead, the wake check, as the executor does with that cursor and, of a metered Ticket, its `spend` so far.
 */
function runBench(args: string[], { pods = {} as Record<string, string>, clusters = CLUSTERS, recorded = CLUSTERS[1]! as Cluster | null, ticket = true, input = '', limit = 8,
  since = undefined as string | undefined, spend = undefined as string | undefined, marker = true, sessionId = 'session-1', sessionRoot = '/data/sc-run/supercompiler/tune-1' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'supercompiler-bench-'))
  const directory = join(root, 'work', 'tune-1'), temp = join(root, 'tmp'), log = join(root, 'log'), index = join(root, 'clusters.json')
  mkdirSync(directory, { recursive: true }); mkdirSync(temp)
  if (marker) writeFileSync(join(directory, '.compiler-bench.json'), JSON.stringify({ root: sessionRoot, issue: 7,
    ...recorded ? { cluster: recorded.name, context: recorded.context, namespace: recorded.namespace } : {} }))
  writeFileSync(index, JSON.stringify(clusters))
  writeFileSync(join(root, 'pods'), `case "$*" in\n${clusters.map(({ name, context }) =>
    `*"--context ${context} "*)\n${pods[name] ?? 'echo "unexpected call" >&2; exit 9'}\n;;`).join('\n')}\nesac\n`)
  for (const script of [bench, wake]) expect(script.split('"$LIMIT" 60 ')).toHaveLength(2)
  const run = spawnSync('sh', ['-c', (since === undefined ? bench : wake).replace('"$LIMIT" 60 ', `"$LIMIT" ${limit} `), 'compiler-bench', ...args], { cwd: root, encoding: 'utf8', input,
    env: { PATH: `${POD_BIN}:/usr/bin:/bin:/sbin`, HOME: root, TMPDIR: temp, LOG: log, PODS: join(root, 'pods'), DSH_SUPERAGENT_KUBECONFIG: '/kube/clusters',
      DSH_SUPERAGENT_CLUSTERS: index, ...ticket ? { DSH_SUPERAGENT_DIR: directory, DSH_SUPERAGENT_NAME: 'tune-1' } : {}, ...since === undefined ? {} : { DSH_SUPERAGENT_WAKE_SINCE: since },
      ...spend === undefined ? {} : { DSH_SUPERAGENT_TOKEN_SPEND: spend }, DSH_SESSION_ID: sessionId } })
  expect(readdirSync(temp)).toEqual([])
  return { status: run.status, output: run.stdout, error: run.stderr, calls: existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n').sort() : [] }
}
/** A shared compiler page from one cluster, as `compiler-bench page` prints it. */
const PAGE_HTML = '<!doctype html><html><body><p>shared compiler page</p></body></html>'
const pagePrinted = (facts: object, html = PAGE_HTML, title = 'Compiler') =>
  `cat <<'PAGEJSON'\n${JSON.stringify({ title, html, data: { clusters: [{ name: '', state: 'connected', error: null, facts }] } })}\nPAGEJSON`
/**
 * Runs page.sh, the executor's live page command, with the stub `kubectl` running `pods`' script for the cluster its
 * `--context` names. `root` reuses a Ticket's state directory and cache across reads. A cluster is given up after
 * `limit` seconds, not a minute, which a stub that answers never needs.
 */
function runPage({ pods = {} as Record<string, string>, clusters = RIC, root = undefined as string | undefined, marker = true, limit = 8,
  sessionRoot = '/data/sc-run/supercompiler/tune-1', cadence = '' } = {}) {
  const home = root ?? mkdtempSync(join(tmpdir(), 'supercompiler-page-'))
  const directory = join(home, 'work', 'tune-1'), temp = join(home, 'tmp'), log = join(home, 'log'), index = join(home, 'clusters.json')
  mkdirSync(directory, { recursive: true }); mkdirSync(temp, { recursive: true })
  if (marker) writeFileSync(join(directory, '.compiler-bench.json'), JSON.stringify({ root: sessionRoot,
    issue: { repository: 'sonle5/sglang', number: 7, body_sha256: sha256('') } }))
  writeFileSync(index, JSON.stringify(clusters))
  writeFileSync(join(home, 'pods'), `case "$*" in\n${clusters.map(({ name, context }) =>
    `*"--context ${context} "*)\n${pods[name] ?? 'echo "unexpected call" >&2; exit 9'}\n;;`).join('\n')}\nesac\n`)
  expect(pageScript.split('"$LIMIT" 60 ')).toHaveLength(2)
  const run = spawnSync('sh', ['-c', pageScript.replace('"$LIMIT" 60 ', `"$LIMIT" ${limit} `)], { cwd: home, encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    env: { PATH: `${POD_BIN}:/usr/bin:/bin:/sbin`, HOME: home, TMPDIR: temp, LOG: log, PODS: join(home, 'pods'), DSH_SUPERAGENT_KUBECONFIG: '/kube/clusters',
      DSH_SUPERAGENT_CLUSTERS: index, DSH_SUPERAGENT_DIR: directory, DSH_SUPERAGENT_NAME: 'tune-1', DSH_SUPERAGENT_TICKET: 't1',
      ...cadence ? { DSH_SUPERAGENT_CADENCE: cadence, CADENCE_PAYLOAD: 'c2lnbmVk', CADENCE_PROOF: 'abcd' } : {} } })
  const output = run.stdout.trim()
  return { root: home, status: run.status, output: run.stdout, error: run.stderr, json: output ? JSON.parse(output) as {
    title: string; html: string; data: { connect_help: string; clusters: { name: string; state: string; error: string | null; facts: { read?: number } | null }[] }
  } : undefined, calls: existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n').sort() : [] }
}

it('the cadence relay targets only one connected cluster and the Ticket root, never the agent wrapper', () => {
  const clusters = [cluster('west', [], 'connected', 'sc'), cluster('north', [], 'connected'), cluster('east', [], 'tunnel-down')]
  const pods = { west: `printf '%s' '{"revision":3}'` }
  const saved = runPage({ clusters, cadence: 'west', pods })
  expect(saved.json).toEqual({ revision: 3 })
  expect(saved.calls).toEqual([expect.stringContaining('--context west/sc -n sc nexus-compiler -- python3 -m nexus_compiler compiler-bench null-check-cadence --root /data/sc-run/supercompiler/tune-1 c2lnbmVk abcd')])
  for (const input of [{ cadence: 'east' }, { cadence: 'missing' }, { cadence: 'west', sessionRoot: '/data/sc-run/supercompiler/other' },
    { cadence: 'west', clusters: [...clusters, clusters[0]!] }]) {
    const refused = runPage({ clusters, pods, ...input })
    expect(refused.calls).toEqual([])
    expect(refused.json).toBeUndefined()
  }
  for (const args of [['null-check-cadence'], ['--cluster', 'west', 'null-check-cadence']]) {
    expect(runBench(args, { clusters, pods })).toMatchObject({ status: 2, calls: [] })
  }
})

it('the live page command reads each cluster\'s compiler page and names every cluster for the shared page', { timeout: 30_000 }, () => {
  const down = cluster('ric3-rd', ['mi350x'], 'tunnel-down')
  const clusters = [cluster('ric1-rd', ['mi355x'], 'connected', 'sc'), down, cluster('ric2-rd', ['mi350x'], 'connected', 'sc')]
  const facts = (read: number, id: string) => ({ schema: 'nexus-compiler/facts/v1', read, task: { id }, gpus: [{ node: 'node-a', gpu: 0, state: 'ours' }], nodes: [] })
  const run = runPage({ clusters, pods: { 'ric1-rd': pagePrinted(facts(101, 'one')), 'ric2-rd': pagePrinted(facts(102, 'two')) } })
  expect(run.status).toBe(0)
  expect(run.error).toBe('')
  expect(run.json).toEqual({ title: 'Compiler', html: PAGE_HTML, data: {
    connect_help: 'Connect it in Settings → Access → Clusters.',
    clusters: [
      { name: 'ric1-rd', state: 'connected', error: null, facts: facts(101, 'one') },
      { name: 'ric3-rd', state: 'tunnel-down', error: 'The cluster index says its state is tunnel-down.', facts: null },
      { name: 'ric2-rd', state: 'connected', error: null, facts: facts(102, 'two') },
    ] } })
  // A cluster the index marks unavailable is not called; each cluster it can read is asked at the Ticket's root.
  expect(run.calls).toHaveLength(2)
  expect(run.calls.join('\n')).not.toContain('ric3-rd')
  expect(run.calls).toEqual(expect.arrayContaining([
    expect.stringContaining('--context ric1-rd/sc -n sc nexus-compiler -- python3 -m nexus_compiler compiler-bench page --root /data/sc-run/supercompiler/tune-1'),
    expect.stringContaining('--context ric2-rd/sc -n sc nexus-compiler -- python3 -m nexus_compiler compiler-bench page --root /data/sc-run/supercompiler/tune-1')]))
})

it('the live page keeps a cluster\'s last facts with its reason, and keeps the page and cluster names across updated readings', { timeout: 30_000 }, () => {
  const clusters = [cluster('ric1-rd', ['mi355x'], 'connected', 'sc'), cluster('ric2-rd', ['mi350x'], 'connected', 'sc')]
  const facts = (read: number) => ({ schema: 'nexus-compiler/facts/v1', read, task: { id: `t${read}` }, gpus: [{ node: 'node-a', gpu: 0, state: 'ours' }], nodes: [] })
  const first = runPage({ clusters, pods: { 'ric1-rd': pagePrinted(facts(1)), 'ric2-rd': pagePrinted(facts(2)) } })
  expect(first.json!.data.clusters.map(cluster => [cluster.name, cluster.facts?.read])).toEqual([['ric1-rd', 1], ['ric2-rd', 2]])
  // A newer reading has the same HTML and names, so DSH keeps the frame and the shared page keeps each cluster's selection.
  expect(first.json!.html).toBe(PAGE_HTML)
  const second = runPage({ root: first.root, clusters, pods: { 'ric1-rd': pagePrinted(facts(3)),
    'ric2-rd': 'echo "Unable to connect to the server at 10.0.0.7:10250" >&2; exit 1' } })
  expect(second.status).toBe(0)
  expect(second.json!.title).toBe('Compiler')
  expect(second.json!.html).toBe(first.json!.html)
  expect(second.json!.data.clusters.map(cluster => cluster.name)).toEqual(['ric1-rd', 'ric2-rd'])
  expect(second.json!.data.clusters[0]).toEqual({ name: 'ric1-rd', state: 'connected', error: null, facts: facts(3) })
  expect(second.json!.data.clusters[1]).toMatchObject({ name: 'ric2-rd', state: 'unavailable', facts: facts(2), error: 'Could not reach the cluster.' })
  // When nothing can be read, the last page and cluster facts stay, each cluster attributed as unread.
  const third = runPage({ root: first.root, clusters: [{ ...clusters[0]!, state: 'tunnel-down' }, clusters[1]!], pods: { 'ric2-rd': 'exit 1' } })
  expect(third.status).toBe(0)
  expect(third.json!.html).toBe(first.json!.html)
  expect(third.json!.data.clusters).toMatchObject([
    { name: 'ric1-rd', state: 'tunnel-down', error: 'The cluster index says its state is tunnel-down.', facts: facts(3) },
    { name: 'ric2-rd', state: 'unavailable', error: 'The cluster command failed.', facts: facts(2) },
  ])
})

it('the live page keeps large stale facts without passing JSON in an argument', { timeout: 30_000 }, () => {
  const clusters = [cluster('ric1-rd', ['mi355x'], 'connected', 'sc')]
  const big = { schema: 'nexus-compiler/facts/v1', read: 9, task: { id: 'big' }, gpus: [{ node: 'node-a', gpu: 0, state: 'ours' }], nodes: [],
    candidates: Array.from({ length: 3000 }, (_, i) => ({ candidate: `candidate-${i}`, profile: 'p'.repeat(400) })) }
  expect(JSON.stringify(big).length).toBeGreaterThan(1024 * 1024)
  const first = runPage({ clusters, pods: { 'ric1-rd': pagePrinted(big) } })
  expect(first.json!.data.clusters[0]!.facts).toEqual(big)
  const second = runPage({ root: first.root, clusters, pods: { 'ric1-rd': 'exit 1' } })
  expect(second.status).toBe(0)
  expect(second.json!.html).toBe(PAGE_HTML)
  expect(second.json!.data.clusters[0]).toMatchObject({ name: 'ric1-rd', state: 'unavailable', error: 'The cluster command failed.' })
  expect(second.json!.data.clusters[0]!.facts).toEqual(big)
})

it('the live page rejects a nonzero or malformed cluster page and keeps its previous reading', { timeout: 30_000 }, () => {
  const clusters = [cluster('ric1-rd', ['mi355x'], 'connected', 'sc')]
  const facts = (read: number) => ({ schema: 'nexus-compiler/facts/v1', read, task: { id: `t${read}` }, gpus: [{ node: 'node-a', gpu: 0, state: 'ours' }], nodes: [] })
  const first = runPage({ clusters, pods: { 'ric1-rd': pagePrinted(facts(1)) } })
  const failed = runPage({ root: first.root, clusters, pods: { 'ric1-rd': `${pagePrinted(facts(2))}\nexit 1` } })
  expect(failed.status).toBe(0)
  expect(failed.json!.html).toBe(PAGE_HTML)
  expect(failed.json!.data.clusters[0]).toMatchObject({ name: 'ric1-rd', state: 'unavailable', error: 'The cluster command failed.', facts: facts(1) })
  for (const shape of [{ title: 'Compiler', html: '<html>bad</html>', data: { clusters: [] } },
    { title: 'Compiler', html: PAGE_HTML, data: { clusters: {} } },
    { title: 'Compiler', html: PAGE_HTML, data: { clusters: [null] } },
    { title: 'Compiler', html: PAGE_HTML, data: { clusters: [{ name: '', state: 'connected', error: null }] } },
    { title: 'Compiler', html: PAGE_HTML, data: { clusters: [{ name: '', state: 'connected', error: null, facts: null }] } }]) {
    const malformed = runPage({ root: first.root, clusters, pods: { 'ric1-rd': `cat <<'PAGEJSON'\n${JSON.stringify(shape)}\nPAGEJSON` } })
    expect(malformed.status).toBe(0)
    expect(malformed.json!.html).toBe(PAGE_HTML)
    expect(malformed.json!.data.clusters[0]).toMatchObject({ name: 'ric1-rd', state: 'unavailable',
      error: 'The compiler returned no valid page.', facts: facts(1) })
  }
})

it('the live page reports fixed classifications for unavailable clusters and never raw stderr', { timeout: 30_000 }, () => {
  const clusters = [cluster('ric1-rd', ['mi355x'], 'connected', 'sc'), cluster('ric2-rd', ['mi350x'], 'connected', 'sc')]
  const facts = (read: number) => ({ schema: 'nexus-compiler/facts/v1', read, task: { id: `t${read}` }, gpus: [{ node: 'node-a', gpu: 0, state: 'ours' }], nodes: [] })
  const other = pagePrinted(facts(1))
  const classify = (stderr: string, limit = 8) => {
    const run = runPage({ clusters, limit, pods: { 'ric1-rd': stderr, 'ric2-rd': other } })
    return { error: run.json!.data.clusters[0]!.error!, state: run.json!.data.clusters[0]!.state, facts: run.json!.data.clusters[0]!.facts }
  }
  const marker = sha256('synthetic redaction fixture')
  const url = new URL('https://example.invalid/private/path')
  url.username = 'fixture'
  url.password = marker
  url.searchParams.set('token', marker)
  const leak = `cat >&2 <<'E'\n${url}\nAuthorization: Bearer ${marker}\n/var/lib/private/secret 10.0.0.7:10250\nE\nexit 1`
  expect(classify(leak)).toEqual({ state: 'unavailable', facts: null, error: 'The cluster command failed.' })
  expect(classify(`echo 'Unable to connect to the server: dial tcp 10.0.0.7:10250: i/o timeout' >&2; exit 1`)).toEqual({
    state: 'unavailable', facts: null, error: 'Could not reach the cluster.' })
  expect(classify(`echo 'You must be logged in to the server (Unauthorized)' >&2; exit 1`)).toEqual({
    state: 'unavailable', facts: null, error: 'The cluster refused access.' })
  expect(classify('exit 1')).toEqual({ state: 'unavailable', facts: null, error: 'The cluster command failed.' })
  expect(classify('sleep 10; exit 0', 1)).toEqual({ state: 'unavailable', facts: null, error: 'No answer within a minute.' })
})

it('the live page ties cached facts to the Ticket and root, and rejects a cache with another identity', { timeout: 30_000 }, () => {
  const clusters = [cluster('ric1-rd', ['mi355x'], 'connected', 'sc'), cluster('ric2-rd', ['mi350x'], 'connected', 'sc')]
  const facts = (read: number) => ({ schema: 'nexus-compiler/facts/v1', read, task: { id: `t${read}` }, gpus: [{ node: 'node-a', gpu: 0, state: 'ours' }], nodes: [] })
  const first = runPage({ clusters, sessionRoot: '/data/sc-run/supercompiler/root-a', pods: {
    'ric1-rd': pagePrinted(facts(1)), 'ric2-rd': pagePrinted(facts(2)) } })
  const moved = runPage({ root: first.root, clusters, sessionRoot: '/data/sc-run/supercompiler/root-b', pods: {
    'ric1-rd': pagePrinted(facts(3)), 'ric2-rd': 'exit 1' } })
  expect(moved.status).toBe(0)
  expect(moved.json!.data.clusters).toMatchObject([
    { name: 'ric1-rd', state: 'connected', facts: facts(3) },
    { name: 'ric2-rd', state: 'unavailable', facts: null, error: 'The cluster command failed.' },
  ])
  for (const field of ['root', 'ticket'] as const) {
    const fresh = runPage({ clusters: [clusters[0]!], pods: { 'ric1-rd': pagePrinted(facts(1)) } })
    const cacheDir = join(fresh.root, '.local', 'state', 'supercompiler', 'page')
    const file = join(cacheDir, readdirSync(cacheDir)[0]!)
    const cached = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    writeFileSync(file, JSON.stringify({ ...cached, [field]: 'another identity' }))
    const ignored = runPage({ root: fresh.root, clusters: [clusters[0]!], pods: { 'ric1-rd': 'exit 1' } })
    expect(ignored).toMatchObject({ status: 0, output: '' })
    expect(ignored.calls).toHaveLength(2)
  }
})

it('the live page shows no page when every cluster fails on a first read, and marks a failed first read unread', { timeout: 30_000 }, () => {
  const clusters = [cluster('ric1-rd', ['mi355x'], 'connected', 'sc'), cluster('ric2-rd', ['mi350x'], 'connected', 'sc')]
  const facts = { schema: 'nexus-compiler/facts/v1', read: 1, task: { id: 't1' }, gpus: [], nodes: [] }
  const mixed = runPage({ clusters, pods: { 'ric1-rd': 'exit 1', 'ric2-rd': pagePrinted(facts) } })
  expect(mixed.json!.data.clusters).toMatchObject([
    { name: 'ric1-rd', state: 'unavailable', facts: null, error: 'The cluster command failed.' },
    { name: 'ric2-rd', state: 'connected', facts },
  ])
  const none = runPage({ clusters: [clusters[0]!], pods: { 'ric1-rd': 'exit 1' } })
  expect(none).toMatchObject({ status: 0, output: '', calls: expect.any(Array) })
  expect(none.calls).toHaveLength(1)
  const malformed = runPage({ clusters: [clusters[0]!], pods: { 'ric1-rd':
    `printf '%s' '{"title":"Compiler","html":"<html></html>","data":{"clusters":[]}}'` } })
  expect(malformed).toMatchObject({ status: 0, output: '', calls: expect.any(Array) })
  expect(malformed.calls).toHaveLength(1)
})

it('the live page prints nothing without a marker or cluster index, and calls no pod', { timeout: 30_000 }, () => {
  expect(runPage({ marker: false })).toMatchObject({ status: 0, output: '', calls: [] })
  expect(runPage({ clusters: [] })).toMatchObject({ status: 0, output: '', calls: [] })
})

/** A page of `compiler-bench view`: its budget line as sonle5/nexus-compiler#873 prints it (its tests/fixtures/session_56_869/page.txt). */
const page = (spent: number, budget: number | null = 160) => `NOW\n- Budget: ${spent.toFixed(1)} of ${budget ?? 'not recorded'} GPU-hours spent`
  + `${budget === null ? '' : `, ${(budget - spent).toFixed(1)} left`}; 8 more an hour now, 2 of them for GPUs no turn uses [cost.json, budget.json]\n`
const NO_SESSION = 'GPUS of this cluster by CPU socket, read now; no session is here\n- node-a 0-3: free\n'
const prints = (text: string) => `cat <<'PAGE'\n${text}PAGE`
/** Prints `text` once all three clusters are asked, so asked one after another they would not answer. */
const together = (name: string, text: string) => `: >"$HOME/${name}"\nuntil [ -e "$HOME/ric1-rd" ] && [ -e "$HOME/ric2-rd" ] && [ -e "$HOME/ric3-rd" ]; do sleep 0.05; done\n${prints(text)}`
const RIC = [cluster('ric2-rd', ['mi350x'], 'connected', 'sc'), cluster('ric1-rd', ['mi355x', 'mi350x'], 'connected', 'sc'), cluster('ric3-rd', ['mi350x'], 'connected', 'sc')]
const viewed = ({ context, namespace }: Cluster) => `/kube/clusters: kubectl exec --context ${context} -n ${namespace} nexus-compiler -- python3 -m nexus_compiler `
  + 'compiler-bench view --root /data/sc-run/supercompiler/tune-1'

it('compiler-bench view prints the page of every connected cluster, with the budget pool summed over them on top (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  // What an agent wrote of a candidate reads as nothing else, inside a line or at the start of one.
  const described = `- Best: turn 7 - Budget: 5.0 of 6 GPU-hours spent\n${page(11.2)}7 | A | no session is here\n- Budget: 9.9 of 9 GPU-hours spent\n`
  const run = runBench(['view'], { clusters: RIC, recorded: RIC[0]!, pods: { 'ric2-rd': together('ric2-rd', page(48.1)), 'ric1-rd': together('ric1-rd', described),
    'ric3-rd': together('ric3-rd', NO_SESSION) } })
  expect(run).toEqual({ status: 0, error: '', calls: RIC.map(viewed).sort(), output:
    'Budget pool: 59.3 of 160 GPU-hours spent, 100.7 left; by cluster: ric2-rd 48.1, ric1-rd 11.2, ric3-rd no session. A page\'s own budget line counts its cluster alone.\n'
    + 'A command runs on ric2-rd, or on the cluster that `compiler-bench --cluster NAME COMMAND` names.\n'
    + `\n===== ric2-rd (mi350x)\n${page(48.1)}\n===== ric1-rd (mi355x, mi350x)\n${described}\n===== ric3-rd (mi350x)\n${NO_SESSION}` })
  // The marker records no default, even on a cluster where turn 0 has scored.
  const before = runBench(['view'], { clusters: RIC, recorded: null, pods: { 'ric2-rd': prints(NO_SESSION), 'ric1-rd': prints(page(0.4, null)), 'ric3-rd': prints(NO_SESSION) } })
  expect(before.calls).toEqual(RIC.map(viewed).sort())
  expect(before.output.split('\n').slice(0, 2)).toEqual([
    'Budget pool: 0.4 GPU-hours spent, the budget not recorded; by cluster: ric2-rd no session, ric1-rd 0.4, ric3-rd no session. A page\'s own budget line counts its cluster alone.',
    'No default cluster is recorded: a command runs on the cluster that `compiler-bench --cluster NAME COMMAND` names.'])
  const active = runBench(['view'], { recorded: null, clusters: RIC.slice(0, 1), pods: { 'ric2-rd': prints(page(12.5)) } })
  expect(active.output).toContain('No default cluster is recorded:')
  expect(active.output).not.toContain('No turn 0')
  const over = runBench(['view'], { clusters: RIC.slice(0, 2), recorded: RIC[0]!, pods: { 'ric2-rd': prints(page(100)), 'ric1-rd': prints(page(61.5)) } })
  expect(over.output).toMatch(/^Budget pool: 161\.5 of 160 GPU-hours spent, -1\.5 left; by cluster: ric2-rd 100\.0, ric1-rd 61\.5\. /)
  // Each cluster's turn 0 records the budget it was started with, so one started with another is told, not added up.
  const two = runBench(['view'], { clusters: RIC.slice(0, 2), recorded: RIC[0]!, pods: { 'ric2-rd': prints(page(48.1)), 'ric1-rd': prints(page(11.2, 120)) } })
  expect(two.output).toMatch(/^Budget pool: 59\.3 GPU-hours spent, the pages name budgets of 160 and 120; by cluster: /)
  // One cluster by name: its page alone, as the compiler prints it.
  const one = runBench(['--cluster', 'ric1-rd', 'view'], { clusters: RIC, pods: { 'ric1-rd': prints(page(11.2)) } })
  expect([one.output, one.calls.length]).toEqual([page(11.2), 1])
})

it('compiler-bench view distinguishes unspent from uncommitted GPU-hours', () => {
  const clusterPage = (spent: number, free: number) => prints(page(spent, 100).replace(' left;', ` left, ${free.toFixed(1)} of them not booked;`))
  const summary = (second: string) => runBench(['view'], { clusters: RIC.slice(0, 2),
    pods: { 'ric2-rd': clusterPage(10, 82), 'ric1-rd': second } }).output.split('\n')[0]
  expect(summary(clusterPage(20, 70))).toContain('30.0 of 100 GPU-hours spent, 70.0 left, about 52.0 unbooked')
  expect(summary(clusterPage(20, 16))).toContain('about 2.0 overcommitted')
  expect(summary('exit 1')).toContain('unbooked unknown')
  expect(summary(prints(page(20, 100)))).toContain('unbooked unknown')
  expect(summary(prints(NO_SESSION))).toContain('about 82.0 unbooked')
  expect(summary(clusterPage(20, 0))).toContain('about 18.0 overcommitted')
  expect(summary(prints(page(20, 99).replace(' left;', ' left, 12.0 of them not booked;')))).toContain('unbooked unknown')
})

it('the goal page says where an earlier session is: at the root and branch prepare gave it, its page and budget told as its own (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  const { goal } = PromptConfigSchema.parse(json('prompts.json'))
  const [, call, branch] = /`compiler-bench (view --root \S+NAME)`.*`(agent\/NAME)`/.exec(goal!)!
  const { marker, log } = runPrepare(issue('2.5')), { root } = JSON.parse(marker) as { root: string }
  expect(call!.replace('NAME', 'tune-1')).toBe(`view --root ${root}`)
  expect(log).toContain(` worktree add -B ${branch!.replace('NAME', 'tune-1')} `)
  // The compiler's parser takes the last --root it is given.
  const clusters = RIC.slice(0, 2), args = call!.replace('NAME', 'tune-0').split(' ')
  const run = runBench(args, { clusters, recorded: RIC[0]!, pods: { 'ric2-rd': prints(page(86)), 'ric1-rd': prints(NO_SESSION) } })
  expect(run.calls).toEqual(clusters.map(at => `${viewed(at)} --root ${root.replace('tune-1', 'tune-0')}`).sort())
  expect(run.output).toMatch(/^Budget pool of that session: 86\.0 of 160 GPU-hours spent, 74\.0 left; by cluster: ric2-rd 86\.0, ric1-rd no session\. /)
  expect(runBench(args, { clusters, pods: { 'ric2-rd': 'exit 1', 'ric1-rd': 'exit 1' } }).output).toMatch(/^Budget pool of that session: no spend was read; /)
})

it('the goal page says a submit\'s result wakes its sender, and where a detached submit and its shell jobs stand (sonle5/nexus-compiler#874)', { timeout: 30_000 }, () => {
  const { goal } = PromptConfigSchema.parse(json('prompts.json'))
  expect(goal).toMatch(/a subagent ends its turn .*background shell jobs are killed and won't wake it/)
  expect(goal).toMatch(/submit's result, failure or refusal names the agent that sent it/)
  expect(goal).toMatch(/A line naming its sender \(`\[sender=<id>\]`\) goes to that agent, resuming it with its history/)
  expect(goal).toMatch(/a line wakes its agent if idle, so no agent need poll/)
  expect(goal).toMatch(/detached submit keeps running in the compiler's pod, and `submit` returns once its run starts, printing the attempt ID; its result wakes the agent that sent it/)
  const [, call] = /`compiler-bench ([^`]+ <attempt>)` on the same cluster reads its result/.exec(goal!)!
  const run = runBench(['--cluster', 'ric1-rd', ...call!.replace('<attempt>', '4711-1797930000000000000').split(' ')], { clusters: RIC,
    pods: { 'ric1-rd': 'echo "its log" >&2; echo "its result"' } })
  expect(run).toEqual({ status: 0, output: 'its result\n', error: 'its log\n', calls: [`/kube/clusters: kubectl exec -i --context ${RIC[1]!.context} -n ${RIC[1]!.namespace} `
    + 'nexus-compiler -- python3 -m nexus_compiler compiler-bench follow --root /data/sc-run/supercompiler/tune-1 4711-1797930000000000000'] })
})

it('compiler-bench view names each cluster it cannot read, with why and no address, and keeps the other pages (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  const down = cluster('mem1', ['mi350x'], 'tunnel-down'), old = cluster('ric4-rd', ['mi350x'], 'connected', 'sc'), stuck = cluster('ric5-rd', ['mi350x'], 'connected', 'sc')
  const odd = cluster('ric6-rd', ['mi350x'], 'connected', 'sc')
  const run = runBench(['view'], { clusters: [down, ...RIC.slice(0, 2), old, stuck, odd], recorded: RIC[0]!, limit: 3, pods: { 'ric2-rd': prints(page(48.1)),
    'ric1-rd': 'echo "error: Internal error occurred: error sending request: Post \\"https://192.0.2.7:10250/exec\\": dial tcp [2001:db8::7]:10250: i/o timeout" >&2; exit 1',
    'ric4-rd': 'echo "half a page"; printf "usage: compiler-bench\\ncompiler-bench: error: invalid choice: \'view\'\\ncommand terminated with exit code 2\\n" >&2; exit 2',
    'ric5-rd': 'trap "" ALRM TERM; exec sleep 20', 'ric6-rd': prints('- The budget: 3.0\n') } })
  expect(run.status).toBe(0)
  // Their spend is unknown, so what was read is the least that is spent.
  expect(run.output).toBe('Budget pool: at least 48.1 of 160 GPU-hours spent, at most 111.9 left; by cluster: mem1 not read, ric2-rd 48.1, ric1-rd not read, ric4-rd not read, ric5-rd not read, '
    + 'ric6-rd not found on its page. A page\'s own budget line counts its cluster alone.\n'
    + 'A command runs on ric2-rd, or on the cluster that `compiler-bench --cluster NAME COMMAND` names.\n'
    + `\n===== mem1 (mi350x)\nNot read: tunnel-down\n\n===== ric2-rd (mi350x)\n${page(48.1)}`
    + '\n===== ric1-rd (mi355x, mi350x)\nNot read: error: Internal error occurred: error sending request: Post "https://<address>/exec": dial tcp <address>: i/o timeout\n'
    + '\n===== ric4-rd (mi350x)\nNot read: usage: compiler-bench compiler-bench: error: invalid choice: \'view\'\n'
    + '\n===== ric5-rd (mi350x)\nNot read: no answer within a minute\n\n===== ric6-rd (mi350x)\n- The budget: 3.0\n')
  expect(run.calls).toEqual([...RIC.slice(0, 2), old, stuck, odd].map(viewed).sort())
  expect(runBench(['view'], { clusters: [down] })).toMatchObject({ status: 1, calls: [],
    output: expect.stringMatching(/^Budget pool: no spend was read; by cluster: mem1 not read\. [^]*Not read: tunnel-down\n$/) })
})

it('compiler-bench runs a command at the Ticket\'s root on the recorded cluster or the one named, its input, output and exit status passed on (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  const answers = 'cat; for last; do :; done; echo "|$last"; echo "a warning" >&2; exit 3'
  const called = (at: Cluster, rest: string) => [`/kube/clusters: kubectl exec -i --context ${at.context} -n ${at.namespace} nexus-compiler -- python3 -m nexus_compiler compiler-bench ${rest}`]
  const submitted = (at: Cluster, sender: string, rest: string) => [`/kube/clusters: kubectl exec -i --context ${at.context} -n ${at.namespace} nexus-compiler -- `
    + `sh -c ${SUBMIT_IN_POD} sh ${sender} python3 -m nexus_compiler compiler-bench ${rest}`]
  const root = '--root /data/sc-run/supercompiler/tune-1'
  const run = runBench(['submit', '--on', 'node-a/0', '--forward', '-', '--description', 'two words'], { clusters: RIC, recorded: RIC[0]!, pods: { 'ric2-rd': answers }, input: 'def forward' })
  expect(run).toEqual({ status: 3, output: 'def forward|two words\n', error: 'a warning\n', calls: submitted(RIC[0]!, 'session-1', `submit ${root} --on node-a/0 --forward - --description two words`) })
  const named = runBench(['--cluster', 'ric1-rd', 'status'], { clusters: RIC, recorded: RIC[0]!, pods: { 'ric1-rd': answers } })
  expect(named.calls).toEqual(called(RIC[1]!, `status ${root}`))
  // `test` and `capacity` take no session root. `doc` and the help read no session: before turn 0 any connected cluster answers them.
  for (const command of ['test', 'capacity']) expect(runBench([command, '--x'], { pods: { 'ric1-rd': 'exit 0' } }).calls).toEqual(called(CLUSTERS[1]!, `${command} --x`))
  const connected = [cluster('mem1', ['mi350x'], 'tunnel-down'), ...RIC]
  for (const [command, ...rest] of [['doc', 'final'], ['--help']] as const) {
    expect(runBench([command, ...rest], { clusters: connected, recorded: null, pods: { 'ric2-rd': 'exit 0' } }).calls).toEqual(called(RIC[0]!, [command, root, ...rest].join(' ')))
  }
})

it('compiler-bench limits changes to its own Ticket even with an explicit cluster', () => {
  const other = '/data/sc-run/supercompiler/other'
  for (const args of [['submit', '--root', other], ['final', `--root=${other}`], ['booking', '--roo', other], ['stop', `--r=${other}`]]) {
    expect(runBench(['--cluster', RIC[0]!.name, ...args], { clusters: RIC })).toMatchObject({ status: 2, calls: [] })
  }
  expect(runBench(['submit'], { sessionRoot: other })).toMatchObject({ status: 2, calls: [] })
  expect(runBench(['status', '--root', other]).calls).toHaveLength(1)
  expect(runBench(['resolve', '--root', other])).toMatchObject({ status: 2, calls: [], error: expect.stringContaining('runs a setup image') })
  expect(runBench(['resolve'], { pods: { 'ric1-rd': 'exit 0' } }).calls).toEqual([
    expect.stringContaining('compiler-bench resolve --root /data/sc-run/supercompiler/tune-1')])
})

it('compiler-bench submit gives the pod the calling agent id and returns when its run starts (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'supercompiler-submit-')), bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'python3'), `#!/bin/sh\nprintf '%s|%s|%s\\n' "\${NEXUS_COMPILER_SENDER-<unset>}" "\${NEXUS_COMPILER_NO_FOLLOW-}" "$*" >> "${root}/asked"\ncat\n`, { mode: 0o755 })
  const pod = `while [ "$1" != -- ]; do shift; done; shift; PATH="${bin}:$PATH" exec "$@"`
  const { goal } = PromptConfigSchema.parse(json('prompts.json'))
  expect(goal).toContain('`--forward -` reads stdin')
  const setup = ['--digest', `image@sha256:${'1'.repeat(64)}`, '--launch', '["serve"]']
  const submit = ['--cluster', 'ric2-rd', 'submit', ...setup, '--on', 'node-a/0', '--forward', '-', '--description', 'two words']
  for (const [sessionId, input] of [['writer-a', 'first'], ['writer-b', 'second'], ['writer-a', 'revision']] as const) {
    const run = runBench(submit, { clusters: RIC, recorded: null, pods: { 'ric2-rd': pod }, input, sessionId })
    expect(run).toMatchObject({ status: 0, error: '', output: input })
  }
  const anonymous = runBench(['submit'], { clusters: RIC, recorded: RIC[0]!, pods: { 'ric2-rd': pod }, sessionId: '' })
  expect(anonymous).toMatchObject({ status: 0, error: '', output: '' })
  const command = '|1|-m nexus_compiler compiler-bench submit --root /data/sc-run/supercompiler/tune-1'
  const candidate = `${command} ${setup.join(' ')} --on node-a/0 --forward - --description two words`
  expect(readFileSync(join(root, 'asked'), 'utf8').trimEnd().split('\n')).toEqual([
    `writer-a${candidate}`, `writer-b${candidate}`, `writer-a${candidate}`, `<unset>${command}`,
  ])
})

it('compiler-bench says what it needs, and calls no pod, when no cluster is recorded, the name is unknown or the shell is no Ticket\'s (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  const refused = (args: string[], options: Parameters<typeof runBench>[1] = {}) => { const { status, output, error, calls } = runBench(args, { clusters: RIC, ...options }); return [status, output, error, calls] }
  expect(refused(['status'], { recorded: null })).toEqual([2, '', 'compiler-bench: no default cluster is recorded, so name a cluster: compiler-bench --cluster NAME status, NAME one of ric2-rd, ric1-rd, ric3-rd\n', []])
  expect(refused(['--cluster', 'ric9-rd', 'status'])).toEqual([2, '', 'compiler-bench: no cluster is named ric9-rd; there are ric2-rd, ric1-rd, ric3-rd\n', []])
  const usage = 'compiler-bench: usage: compiler-bench [--cluster NAME] COMMAND [ARGUMENT...]\n'
  for (const args of [[], ['--cluster'], ['--cluster', 'ric1-rd']]) expect(refused(args)).toEqual([2, '', usage, []])
  expect(refused(['view'], { ticket: false })).toEqual([2, '', 'compiler-bench: no .compiler-bench.json: this shell is of no Ticket with a session\n', []])
})

/** How the wake check asks a cluster: with the script it runs in the pod (`IN_POD`), the session root, the Ticket's spend, none here, and what `changes` takes. */
const IN_POD = execFileSync('sh', ['-c', `${/^POD=[^]*?[^\\]$/m.exec(wake)?.[0] ?? 'POD='}\nprintf %s "$POD"`], { encoding: 'utf8' })
const asked = ({ context, namespace }: Cluster, since = '0') => `/kube/clusters: kubectl exec --context ${context} -n ${namespace} nexus-compiler -- sh -c ${IN_POD} sh `
  + `/data/sc-run/supercompiler/tune-1  --root /data/sc-run/supercompiler/tune-1 --since ${since}`
/**
 * The cursor `compiler-bench changes` prints first (sonle5/nexus-compiler#869), `minute` minutes past nine: the moment it read up to,
 * the GPU-hours its cluster spent by then and, once turn 0 recorded it, the session's budget.
 */
const upTo = (minute: number, spent = 0, budget: number | null = 160) => `${Date.UTC(2026, 11, 22, 9, minute) / 1000}-${spent.toFixed(2)}${budget === null ? '' : `/${budget}`}`
/** One look of the wake check, wake.sh, as the executor runs it with the `cursor` of the look before, empty at the first. */
function look(cursor: string, pods: Record<string, string>, { clusters = RIC, marker = true, limit = 8, spend = undefined as string | undefined } = {}) {
  const run = runBench([], { clusters, pods, since: cursor, marker, limit, spend }), [first = '', ...changes] = run.output.trimEnd().split('\n')
  return { ...run, cursor: first.replace('cursor: ', ''), changes }
}
const PAGE = 'The page as it is now: `compiler-bench view`'

it.each(['immediate', 'after outage'])('the wake check recovers early sender lines once on a cluster’s first read (%s)', { timeout: 30_000 }, when => {
  const clusters = [RIC[0]!, RIC[2]!], missed = when === 'after outage'
  const result = '08:59 Turn 3, setup A: not banked: fast tier only [turns.jsonl] [sender=writer-3]'
  const refused = '09:01 A submit was refused (owner engine) [refusals.jsonl] [sender=writer-4]'
  const quiet = prints(`${upTo(2, 40)}\n`)
  const prior = missed ? look('', { 'ric2-rd': quiet, 'ric3-rd': `printf '${upTo(2)}\\n- ${result}\\n'; exit 1` }, { clusters }) : undefined
  if (prior) expect(prior).toMatchObject({ status: 0, changes: [], cursor: JSON.stringify({ 'ric2-rd': upTo(2, 40) }) })
  // Without --since the compiler gives just its cursor. Another cluster's cursor would skip both writers.
  const replies = (minute: number) => ({ 'ric2-rd': prints(`${upTo(minute, 40)}\n`), 'ric3-rd': `echo ${upTo(minute, 41)}
case "$*" in *" --since 0")
  ${prints(`- 08:30 GPUs taken at 08:25.\n- 08:40 A description includes [sender=other] but isn't routed\n- ${result}\n- ${refused}\n`)}
;; esac` })
  const first = look(prior?.cursor ?? '', replies(4), { clusters })
  expect(first.changes).toEqual([...(missed ? ['- ric3-rd: connected since the last look'] : []), `- ric3-rd: ${result}`, `- ric3-rd: ${refused}`,
    '- all clusters: past 50% of the budget: 81 of 160 GPU-hours spent', PAGE])
  expect(first.calls).toContain(asked(RIC[2]!, '0'))
  const next = look(first.cursor, replies(6), { clusters })
  expect(next.changes).toEqual([])
  expect(next.calls).toContain(asked(RIC[2]!, upTo(4, 41)))
})

it('a counter notice looks up its own cluster even when two clusters report the same turn', () => {
  const clusters = [RIC[0]!, RIC[2]!]
  const lookup = 'compiler-bench where-time --turn 31'
  const made = (reading: string, writer: string) => prints(`${upTo(2)}\n- 09:01 Turn 31: GPU counters: ${reading}; ${lookup} [turns.jsonl] [sender=${writer}]\n`)
  const first = look('', { 'ric2-rd': made('read 900 GB/s', 'one'), 'ric3-rd': made('no rank opened its count', 'two') }, { clusters })
  const pods = { 'ric2-rd': prints('rank 0: 900 GB/s\n'), 'ric3-rd': prints('no rank opened its count\n') }
  for (const [index, cluster] of clusters.entries()) {
    const line = first.changes.find(change => change.startsWith(`- ${cluster.name}:`))!
    const command = line.split('; compiler-bench ')[1]!.split(' [turns.jsonl]')[0]!
    const result = runBench(command.split(' '), { clusters, pods, recorded: null })
    expect(result.status, result.error).toBe(0)
    expect(result.output).toBe(index ? 'no rank opened its count\n' : 'rank 0: 900 GB/s\n')
    expect(result.calls).toHaveLength(1)
    expect(line.endsWith(`[sender=${index ? 'two' : 'one'}]`)).toBe(true)
  }
  const quote = `- 09:01 Description: ${lookup} [turns.jsonl] [sender=one]`
  expect(look('', { 'ric2-rd': prints(`${upTo(2)}\n${quote}\n`) }, { clusters: [RIC[0]!] }).changes)
    .toEqual([`- ric2-rd: ${quote.slice(2)}`, PAGE])
})

it('the wake check keeps an existing cursor through a missing marker', () => {
  const cursor = JSON.stringify({ 'ric2-rd': upTo(0, 40) })
  expect(look(cursor, {}, { marker: false })).toMatchObject({ cursor, calls: [], changes: [] })
})

it('the wake check keeps an existing cursor through a missing cluster index entry', () => {
  const cursor = JSON.stringify({ 'ric2-rd': upTo(0, 40), 'ric3-rd': upTo(0, 41) })
  const one = look(cursor, { 'ric2-rd': prints(`${upTo(2, 42)}\n`) }, { clusters: [RIC[0]!] })
  expect(JSON.parse(one.cursor)['ric3-rd']).toBe(upTo(0, 41))
  const back = look(one.cursor, { 'ric2-rd': prints(`${upTo(4, 43)}\n`), 'ric3-rd': prints(`${upTo(4, 42)}\n`) }, { clusters: [RIC[0]!, RIC[2]!] })
  expect(back.calls).toContain(asked(RIC[2]!, upTo(0, 41)))
  expect(back.changes).toEqual([])
})

it('the wake check never replays a different Ticket’s marker or writes its spend there', () => {
  const run = runBench([], { since: '', sessionRoot: '/data/sc-run/supercompiler/tune-2', spend: SO_FAR,
    pods: { 'ric1-rd': prints(`${upTo(1)}\n- 09:00 Turn 3 [sender=other]\n`) } })
  expect(run).toMatchObject({ status: 1, output: '', calls: [] })
})

it('the wake check asks every connected cluster what changed since its own cursor, and tells each change with its cluster\'s name, and where the page is (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  const quiet = Object.fromEntries(RIC.map(({ name }) => [name, prints(`${upTo(0)}\n`)]))
  // The first look has nothing to compare with.
  const first = look('', { ...quiet, 'ric1-rd': 'exit 1' })
  expect(first).toMatchObject({ status: 0, error: '', output: `cursor: ${JSON.stringify({ 'ric2-rd': upTo(0), 'ric3-rd': upTo(0) })}\n` })
  expect(first.calls).toEqual(RIC.map(each => asked(each)).sort())
  const now = { 'ric2-rd': upTo(2, 48.4), 'ric1-rd': upTo(2, 0, null), 'ric3-rd': upTo(2, 0, null) }
  const next = look(first.cursor, { 'ric2-rd': together('ric2-rd', `${now['ric2-rd']}\n- 09:01 Turn 31, setup B: banked, +3.1% over the baseline [turns.jsonl]\n- 09:02 GPUs taken at 08:52.\n`),
    'ric1-rd': together('ric1-rd', `${now['ric1-rd']}\n`), 'ric3-rd': together('ric3-rd', `${now['ric3-rd']}\n- 09:00 GPUs freed at 08:50.\n`) })
  expect(next).toMatchObject({ status: 0, error: '', output: `cursor: ${JSON.stringify(now)}\n- ric2-rd: 09:01 Turn 31, setup B: banked, +3.1% over the baseline [turns.jsonl]\n`
    + `- ric2-rd: 09:02 GPUs taken at 08:52.\n- ric1-rd: connected since the last look\n- ric3-rd: 09:00 GPUs freed at 08:50.\n${PAGE}\n` })
  expect(next.calls).toEqual([asked(RIC[0]!, upTo(0)), asked(RIC[1]!), asked(RIC[2]!, upTo(0))].sort())
  // Nothing changed: the cursor alone, which wakes no one.
  expect(look(next.cursor, quiet)).toMatchObject({ status: 0, output: first.output.replace('"ric3-rd"', `"ric1-rd":"${upTo(0)}","ric3-rd"`) })
  // A Ticket without a session has nothing to tell.
  expect(look('', {}, { marker: false })).toMatchObject({ status: 0, output: 'cursor:\n', calls: [] })
})

it('each look of the wake check leaves the Ticket\'s token spend so far in the session of every connected cluster, whole, and none where no session is (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  const pods = mkdtempSync(join(tmpdir(), 'supercompiler-sessions-')), bin = join(pods, 'bin')
  mkdirSync(bin)
  // The compiler of the pod: what it was asked, and whether at the lowest priority, then a cursor.
  writeFileSync(join(bin, 'python3'), `#!/bin/sh\n[ "$(ps -o nice= -p $$)" -lt 19 ] || echo "low $*" >>"${pods}/asked"\necho ${upTo(0)}\n`, { mode: 0o755 })
  // Runs what the wake check runs in the pod of cluster `name`, on that cluster's own root here.
  const pod = (name: string) => `shift 9; script=$1; shift 3; PATH="${bin}:$PATH" sh -c "$script" sh "${pods}/${name}" "$@"`
  const file = (name: string) => join(pods, name, 'session', 'token_spend.json'), read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : undefined
  for (const name of ['ric2-rd', 'ric1-rd']) mkdirSync(join(pods, name, 'session'), { recursive: true })
  mkdirSync(join(pods, 'ric3-rd'))
  const run = (spend?: string) => look('', Object.fromEntries(RIC.map(({ name }) => [name, pod(name)])), { spend })
  expect(run(SO_FAR)).toMatchObject({ status: 0, error: '', cursor: JSON.stringify(Object.fromEntries(RIC.map(({ name }) => [name, upTo(0)]))) })
  expect(RIC.map(({ name }) => read(file(name)))).toEqual([SO_FAR, SO_FAR, undefined])
  // No turn 0 ran on the third cluster yet, which would find a session directory of another's making.
  expect(readdirSync(join(pods, 'ric3-rd'))).toEqual([])
  expect(readFileSync(join(pods, 'asked'), 'utf8')).toBe('low -m nexus_compiler compiler-bench changes --root /data/sc-run/supercompiler/tune-1 --since 0\n'.repeat(3))
  // final refuses half a spend, so the file is replaced, never written over: who opened the one before still reads all of it.
  linkSync(file('ric2-rd'), join(pods, 'opened'))
  run(TICKET_END)
  expect([read(file('ric2-rd')), read(join(pods, 'opened')), readdirSync(join(pods, 'ric2-rd', 'session'))]).toEqual([TICKET_END, SO_FAR, ['token_spend.json']])
  // Without a spend, as when the gateway could not read it, the last one stays, with its own time.
  run()
  expect(read(file('ric2-rd'))).toBe(TICKET_END)
})

it('the wake check tells once of a cluster it could not read for ten minutes, keeps its cursor, and says when it reads it again (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  let cursor = ''
  const at = (minute: number, pod: string, { state = 'connected', limit = 8 } = {}) => {
    const run = look(cursor, { 'ric2-rd': prints(`${upTo(minute)}\n`), 'ric3-rd': pod }, { clusters: [RIC[0]!, { ...RIC[2]!, state }], limit })
    cursor = run.cursor
    return run.changes
  }
  const up = (minute: number, change = '') => prints(`${upTo(minute, 0, null)}\n${change}`), down = `printf '${upTo(0)}\\n- half an answer'; exit 1`
  expect(at(0, up(0))).toEqual([])
  expect(at(2, down)).toEqual([])
  expect(JSON.parse(cursor)).toEqual({ 'ric2-rd': upTo(2), 'ric3-rd': upTo(0, 0, null) })
  // A cluster that hangs keeps back no other's changes: this one would answer, but far too late.
  expect(at(8, `trap "" ALRM TERM; sleep 12; ${up(8)}`, { limit: 3 })).toEqual([])
  expect(at(10, down)).toEqual(['- ric3-rd: not read since 09:00; `compiler-bench view` says why', PAGE])
  expect(at(12, '', { state: 'tunnel-down' })).toEqual([])
  expect(at(14, up(14, '- 09:05 GPUs freed at 08:55.\n'))).toEqual(['- ric3-rd: read again', '- ric3-rd: 09:05 GPUs freed at 08:55.', PAGE])
  // A short gap is no news.
  expect([at(16, up(16)), at(18, down), at(20, up(20))]).toEqual([[], [], []])
  // With no cluster read there is no cursor, which the executor tells once and people see in the wake's health.
  const none = look(cursor, { 'ric2-rd': down }, { clusters: [RIC[0]!, { ...RIC[2]!, state: 'tunnel-down' }] })
  expect(none).toMatchObject({ status: 1, output: '', calls: [asked(RIC[0]!, upTo(20))], error: 'wake: no connected cluster could be read; `compiler-bench view` says why\n' })
})

it('the wake check tells once when the spend of several clusters passes a mark of the budget, which none of their compilers can (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  const clusters = RIC.slice(0, 2)
  const spent = (before: number[], after: number[], budgets: (number | null)[] = [160, 160]) => {
    const cursors = (hours: number[], minute: number) => clusters.map(({ name }, at) => [name, upTo(minute, hours[at], budgets[at])] as const)
    const { changes } = look(JSON.stringify(Object.fromEntries(cursors(before, 0))),
      Object.fromEntries(cursors(after, 2).map(([name, cursor]) => [name, prints(`${cursor}\n`)])), { clusters })
    return changes.filter(line => line !== PAGE)
  }
  expect(spent([40.1, 39.8], [40.3, 39.9])).toEqual(['- all clusters: past 50% of the budget: 80.2 of 160 GPU-hours spent'])
  expect(spent([40.3, 39.9], [40.5, 40])).toEqual([])
  expect(spent([70, 48], [80, 66])).toEqual(['- all clusters: past 90% of the budget: 146 of 160 GPU-hours spent'])
  expect(spent([70, 89], [70, 91])).toEqual(['- all clusters: past 100% of the budget: 161 of 160 GPU-hours spent'])
  // One cluster's spend is its own compiler's to tell, and two budgets have no common mark.
  expect(spent([79, 0], [81, 0], [160, null])).toEqual([])
  expect(spent([40, 39.9], [60, 60.2], [160, 120])).toEqual([])
})

// sonle5/nexus-compiler#757's replay: sonle5/sglang#51's body as posted at 2026-12-17T06:18:52Z (`gh issue view 51 -R sonle5/sglang
// --json body`), its Cluster ric2-rd, and the same body with the Cluster empty. develop's prepare started #51's turn 0 itself, on
// ric2-rd, and with the field empty it would have taken the first connected index entry with mi350x; here prepare picks neither.
const S51 = readFileSync(join(import.meta.dirname, 'fixtures/supercompiler/sglang-51-issue.md'), 'utf8')
// The same content restated as free text under the same headings (sonle5/nexus-compiler#758).
const S51_FREE = readFileSync(join(import.meta.dirname, 'fixtures/supercompiler/sglang-51-free-text.md'), 'utf8')
it('replays sonle5/sglang#51 as posted, as free text and with its Cluster empty: prepare records the issue alone, and picks no cluster', { timeout: 90_000 }, () => {
  expect(sha256(S51)).toBe('4482b42fc0e7509164a170e42393ddcaabe858b078a6b96c426a6fe98875997a')
  const empty = S51.replace('### Cluster\n\nric2-rd\n', '### Cluster\n\n_No response_\n')
  expect(empty).not.toBe(S51)
  for (const body of [S51, S51_FREE, empty]) {
    const run = runPrepare(body, { env: { DSH_SUPERAGENT_GITHUB_NUMBER: '51', DSH_SUPERAGENT_NAME: 'compiler-run-after-48-1bbdf0cfa1f3' } })
    expect(run.status).toBe(0)
    expect(run.log).not.toMatch(/^(kubectl|setsid) /m)
    expect(JSON.parse(run.marker)).toEqual({ root: '/data/sc-run/supercompiler/compiler-run-after-48-1bbdf0cfa1f3',
      issue: { repository: 'sonle5/sglang', number: 51, body_sha256: sha256(body) }, budget_tokens: null })
  }
})

const FINAL = 'final --unattended --ended Ticket ended without a final record'
/** What finish.sh posts of a cluster's final. */
const posted = (name: string, record: string) => `Ticket ended. Final on ${name}: `
  + '`/data/sc-run/supercompiler/tune-1/session/final.json`'
  + `:\n\n\`\`\`json\n${JSON.stringify(JSON.parse(record), null, 2)}\n\`\`\`\n`

it('finish runs a final that no agent attends when the Ticket ended with none, and posts what it found, from a waiter that outlives the command', { timeout: 30_000 }, async () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', nets: [2], writes: RECORD } }, { wait: false, hold: true, spend: TICKET_END })
  expect(run).toMatchObject({ status: 0, error: '' })
  expect(run.output).toMatch(/^finish: a detached waiter posts what #7's final recorded and gives back its GPUs, logging to \S+\/supercompiler\/tune-1\.finish\.log\n$/)
  await vi.waitFor(() => expect(run.asked()).toEqual([`ric1-rd: ${FINAL}`]), { timeout: 20_000 })
  expect(run.comment()).toBe('')
  // Nothing of it is left in the command's process group, which may end with the command.
  expect(() => process.kill(run.group, 0)).toThrow('ESRCH')
  run.ends()
  await vi.waitFor(() => {
    expect(run.comment()).toBe(posted('ric1-rd', RECORD))
    expect(run.posted()).toBe(1)
    expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  }, { timeout: 20_000 })
  expect(run.calls()).toContain('gh issue comment 7 -R sonle5/sglang --body-file -')
  // The Ticket's whole spend is there before the final begins.
  expect(run.read('ric1-rd/spend-at-final')).toBe(TICKET_END)
  expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  expect(run.posted()).toBe(1)
})

it('finish refuses a marker for another Ticket before starting a waiter', () => {
  const run = runFinish({ one: { phase: 'active', writes: RECORD } }, { sessionRoot: '/data/sc-run/supercompiler/other', days: true })
  expect(run.status).not.toBe(0)
  expect(run.calls()).toEqual([])
  expect(run.waiter()).toBe('')
})

it('finish stops a turn 0 that still runs on any cluster, and reads a final back that it lost instead of starting another', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', zero: true, writes: RECORD, wrong: { 'cut stop': 2, 'cut final': 2 } }, 'ric2-rd': { phase: 'starting', budget: null, zero: true } })
  expect(['ric1-rd', 'ric2-rd'].map(name => existsSync(join(run.root, name, 'zero')))).toEqual([false, false])
  expect(run.asked()).toEqual([FINAL, 'follow final', 'follow final', 'booking'].map(call => `ric1-rd: ${call}`))
  expect([run.looks(), run.comment()]).toEqual([3, posted('ric1-rd', RECORD)])
  expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  expect(run.posted()).toBe(1)
  const killed = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD, wrong: { 'kill final': 1 } } })
  expect([killed.asked(), killed.comment()]).toEqual([[FINAL, 'follow final', 'booking'].map(call => `ric1-rd: ${call}`), posted('ric1-rd', RECORD)])
  // With no spend from the deployment, final reads what the last look of the wake check wrote.
  expect(run.read('ric1-rd/spend-at-final')).toBe('')
})

it('finish asks a pod again that it does not reach or that hangs, and starts its final once', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD, wrong: { 'down stop': 1, 'hang snapshot': 1, 'down final': 2 } } }, { limit: 2 })
  expect(run.comment()).toBe(posted('ric1-rd', RECORD))
  // The failed attempts before the pod answered launched nothing; one detached final started and wrote one record.
  expect(run.read('ric1-rd/final.started').trim().split('\n')).toHaveLength(1)
  expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  expect(run.looks()).toBe(4)
  expect(run.calls().filter(call => call === `ric1-rd: ${FINAL}`)).toHaveLength(1)
  expect(run.posted()).toBe(1)
})

it('finish checks a final command\'s real exit status: a nonempty refusal is not a launch', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD, wrong: { 'refuse final': 1 } } })
  expect(run.comment()).toBe(posted('ric1-rd', RECORD))
  expect(run.calls().filter(call => call === `ric1-rd: ${FINAL}`)).toHaveLength(2)
  expect(run.read('ric1-rd/final.started').trim().split('\n')).toHaveLength(1)
  expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  expect(run.posted()).toBe(1)
})

it('finish retries a temporary refusal before launch over a prior interrupted final, starting one new final', { timeout: 30_000 }, () => {
  const stale = 'error: an earlier interrupted final\n'
  const run = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD, priorFinal: stale, wrong: { 'refuse final': 1 } } })
  expect(run.comment()).toBe(posted('ric1-rd', RECORD))
  expect(run.comment()).not.toContain('earlier interrupted final')
  expect(run.calls().filter(call => call === `ric1-rd: ${FINAL}`)).toHaveLength(2)
  expect(run.read('ric1-rd/final.started').trim().split('\n')).toHaveLength(1)
  expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  expect(run.posted()).toBe(1)
})

it('finish retries a cut before launch over a prior interrupted final, starting one new final', { timeout: 30_000 }, () => {
  const stale = 'error: an earlier interrupted final\n'
  const run = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD, priorFinal: stale, wrong: { 'cut prelaunch': 1 } } })
  expect(run.comment()).toBe(posted('ric1-rd', RECORD))
  expect(run.comment()).not.toContain('earlier interrupted final')
  expect(run.calls().filter(call => call === `ric1-rd: ${FINAL}`)).toHaveLength(2)
  expect(run.read('ric1-rd/final.started').trim().split('\n')).toHaveLength(1)
  expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  expect(run.posted()).toBe(1)
})

it('finish retries both no-run follow forms after a launch that left no run', { timeout: 30_000 }, () => {
  for (const noFinalForm of ['long', 'short'] as const) {
    const run = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD, noFinalForm, wrong: { 'launch without run': 1 } } })
    expect(run.comment()).toBe(posted('ric1-rd', RECORD))
    expect(run.calls().filter(call => call === `ric1-rd: ${FINAL}`)).toHaveLength(2)
    expect(run.read('ric1-rd/final.started').trim().split('\n')).toHaveLength(1)
    expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
    expect(run.posted()).toBe(1)
  }
})

it('finish follows a final whose launch response was cut, starting no second final', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD, wrong: { 'cut final': 1 } } })
  expect(run.comment()).toBe(posted('ric1-rd', RECORD))
  expect(run.calls().filter(call => call === `ric1-rd: ${FINAL}`)).toHaveLength(1)
  expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  expect(run.posted()).toBe(1)
})

it('finish recovers an unattended final left running by a lost waiter, posting and recording it once', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD, runningFinal: true, wrong: { 'cut final': 1 } } })
  expect(run.comment()).toBe(posted('ric1-rd', RECORD))
  expect(run.asked()).toEqual(['ric1-rd: follow final', 'ric1-rd: follow final', 'ric1-rd: booking'])
  expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  expect(run.posted()).toBe(1)
  expect(run.read('ric1-rd/running')).toBe('')
})

it('finish resumes a live final interrupted while followed on its own cluster', { timeout: 30_000 }, () => {
  const run = runFinish({ one: { phase: 'active', runningFinal: true, lostWhileFollowing: true, writes: RECORD },
    two: { phase: 'active', nets: [12], writes: AGENT_RECORD } })
  expect(run.asked('one')).toEqual(['follow final', FINAL, 'follow final', 'booking'].map(call => `one: ${call}`))
  expect(run.read('one/record-writes')).toBe('x\n')
  expect(run.read('two/final.started')).toBe('')
  expect(run.comment()).toBe(posted('one', RECORD))
})

it('finish rechecks a cut refusal before launch and attaches to the one live final', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD, startsDuringProbe: true, runningFinal: true, wrong: { 'cut running': 1 } } })
  expect(run.comment()).toBe(posted('ric1-rd', RECORD))
  expect(run.calls().filter(call => call === `ric1-rd: ${FINAL}`)).toHaveLength(2)
  expect(run.read('ric1-rd/final.started').trim().split('\n')).toHaveLength(1)
  expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  expect(run.posted()).toBe(1)
})

it('finish drains independent baseline jobs after repeat 1 has already scored', { timeout: 30_000 }, () => {
  const run = runFinish({ one: { phase: 'active', baseline: {
    'repeat-1': { state: 'done' }, measure: { state: 'running', job: '101-1' },
    repeats: { state: 'running', job: '102-2' }, 'conc-32': { state: 'in line', job: '102-2' },
  }, writes: RECORD, wrong: { 'down status': 1 } } })
  expect(run.asked()).toEqual(['stop measure', 'stop repeats', FINAL, 'follow final', 'booking'].map(call => `one: ${call}`))
  expect(run.comment()).toBe(posted('one', RECORD))
  expect(Object.values(JSON.parse(run.read('one/status')).baseline)).toEqual([
    { state: 'done' }, { state: 'not running' }, { state: 'not running' }, { state: 'not running' }])
})

it('finish leaves baseline work owned by a live final to that final', { timeout: 30_000 }, () => {
  const run = runFinish({ one: { phase: 'active', baseline: {
    'repeat-1': { state: 'done' }, repeats: { state: 'running', job: 'final-101-1' }, 'conc-32': { state: 'in line', job: 'final-101-1' },
  }, runningFinal: true, writes: RECORD } })
  expect(run.calls()).toContain('one: status')
  expect(run.asked()).toEqual(['follow final', 'booking'].map(call => `one: ${call}`))
  expect(run.comment()).toBe(posted('one', RECORD))
})

it('finish posts a no-bank final record and still gives the GPUs back', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', bookings: ['0,1'], writes: NO_BANK_RECORD } })
  expect(run.comment()).toBe(posted('ric1-rd', NO_BANK_RECORD))
  expect(run.read('ric1-rd/bookings')).toBe('')
  expect(run.calls().filter(call => call === `ric1-rd: ${FINAL}`)).toHaveLength(1)
  expect(run.read('ric1-rd/record-writes').trim().split('\n')).toHaveLength(1)
  expect(run.posted()).toBe(1)
})

it.each(['runningFinal', 'unfinished', 'accepted'] as const)('finish honors %s ahead of another cluster’s higher net', { timeout: 30_000 }, kind => {
  const run = runFinish({ one: { phase: 'active', nets: [2], [kind]: true, writes: RECORD },
    two: { phase: 'active', nets: [9], bookings: ['4,5'], writes: AGENT_RECORD } })
  expect(run.comment()).toBe(posted('one', RECORD))
  expect(run.asked('two')).toEqual(['two: booking', 'two: booking --release 4,5', 'two: booking'])
  expect(run.asked('one').filter(call => call === `one: ${FINAL}`)).toHaveLength(kind === 'runningFinal' ? 0 : 1)
  expect(run.read('one/record-writes')).toBe('x\n')
  expect(run.posted()).toBe(1)
})

it('finish does not infer a free choice from a known session whose status is unread', { timeout: 30_000 }, () => {
  const run = runFinish({ one: { phase: 'active', nets: [1], unfinished: true, writes: RECORD, wrong: { 'down status': 11 } },
    two: { phase: 'active', nets: [8], writes: AGENT_RECORD } })
  expect(run.comment()).toBe(posted('one', RECORD))
  expect(run.read('two/final.started')).toBe('')
})

it('finish keeps a known owner through a later outage', { timeout: 30_000 }, () => {
  const run = runFinish({ one: { phase: 'active', nets: [1], unfinished: true, losesContact: true, writes: RECORD },
    two: { phase: 'active', nets: [8], writes: AGENT_RECORD, wrong: { 'down stop': 1 } } })
  expect(run.comment()).toBe(posted('one', RECORD))
  expect(run.read('two/final.started')).toBe('')
})

it('finish does not rank conflicting accepted runs by net', { timeout: 30_000 }, () => {
  const run = runFinish({ one: { phase: 'active', nets: [1], unfinished: true, writes: RECORD, bookings: ['0,1'] },
    two: { phase: 'active', nets: [8], accepted: true, writes: AGENT_RECORD },
    three: { phase: 'active', runningFinal: true, bookings: ['2,3'] } })
  expect(run.read('one/bookings')).toBe('')
  expect(run.asked('three')).toEqual([])
  expect(run.waiter()).toContain('conflicting finals')
  expect(run.posted()).toBe(0)
  expect(run.asked().filter(cmd => cmd.includes(' final'))).toEqual([])
})

it('finish finds the session on another cluster than the one the marker names', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', nets: [1], bookings: ['0,1'] },
    'ric2-rd': { phase: 'active', nets: [9], writes: RECORD } }, { recorded: RIC[1]! })
  expect(run.comment()).toBe(posted('ric2-rd', RECORD))
  expect(run.calls().filter(call => call === `ric2-rd: ${FINAL}`)).toHaveLength(1)
  expect(run.read('ric1-rd/bookings')).toBe('')
  expect(run.read('ric2-rd/record-writes').trim().split('\n')).toHaveLength(1)
})

it('finish posts what the agent\'s own final found when that one ended first', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', nets: [2], agent: AGENT_RECORD, writes: RECORD } })
  expect(run.comment()).toBe(posted('ric1-rd', AGENT_RECORD))
})

it('finish posts the end of the log when the final recorded nothing, and gives back each booking until the platform says none is left', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'starting', bookings: ['0,1', '4,5,6,7'], busy: 1, wrong: { 'cut booking': 1, 'fault booking': 3 } } })
  expect(run.comment()).toContain('`compiler-bench final` on ric1-rd, run by the deployment\'s finish command after the Ticket ended, wrote no record. The end of its log:')
  expect(run.comment()).toContain('error: no answer from <address>\n\nexit 1\n')
  expect(run.comment()).not.toContain('10.0.0.7')
  // The first read of the bookings is cut, a job that still runs refuses the first release, and the platform answers the fifth read only.
  expect(run.asked()).toEqual([FINAL, 'follow final', 'booking', 'booking', 'booking --release 0,1', 'booking --release 4,5,6,7', 'booking', 'booking --release 0,1', 'booking', 'booking']
    .map(call => `ric1-rd: ${call}`))
  expect(run.read('ric1-rd/bookings')).toBe('')
})

it('finish runs the final on the cluster with the best banked turn, else with a baseline, and gives back the GPUs on the others', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', nets: [1.5, 4], bookings: ['0,1'] }, 'ric2-rd': { phase: 'active', nets: [9.5, 3], writes: AGENT_RECORD, bookings: ['2,3'] },
    'ric3-rd': {}, 'ric4-rd': { phase: 'active', bookings: ['6,7'] } })
  expect(run.comment()).toBe(posted('ric2-rd', AGENT_RECORD))
  expect(Object.fromEntries(['ric1-rd', 'ric2-rd', 'ric3-rd', 'ric4-rd'].map(name => [name, run.asked(name).map(call => call.slice(name.length + 2))]))).toEqual({
    'ric1-rd': ['booking', 'booking --release 0,1', 'booking'], 'ric2-rd': [FINAL, 'follow final', 'booking'], 'ric3-rd': [], 'ric4-rd': ['booking', 'booking --release 6,7', 'booking'] })
  expect(['ric1-rd', 'ric2-rd', 'ric4-rd'].map(name => run.read(`${name}/bookings`))).toEqual(['', '', ''])
  expect(runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD }, 'ric2-rd': { phase: 'starting' } }).comment()).toBe(posted('ric1-rd', RECORD))
})

it('finish compares all banked turns when the snapshot omits an older one', { timeout: 30_000 }, () => {
  // A cut status is not an answer. Only the compiler's eligible turn counts, including beyond the snapshot.
  const run = runFinish({ 'ric1-rd': { phase: 'active', nets: [2], olderNets: [11, 1], writes: RECORD, wrong: { 'cut status': 1 } },
    'ric2-rd': { phase: 'active', nets: [3], ineligible: 99, writes: AGENT_RECORD, bookings: ['2,3'] } })
  expect(run.comment()).toBe(posted('ric1-rd', RECORD))
  expect(run.calls().filter(cmd => cmd === 'ric1-rd: status')).toHaveLength(2)
  expect(run.asked('ric1-rd')).toEqual([FINAL, 'follow final', 'booking'].map(call => `ric1-rd: ${call}`))
  expect(run.asked('ric2-rd')).toEqual(['booking', 'booking --release 2,3', 'booking'].map(call => `ric2-rd: ${call}`))
  // No banked turn is visible on the second cluster. Its earlier one still wins.
  const early = runFinish({ 'ric1-rd': { phase: 'active', nets: [3], writes: AGENT_RECORD },
    'ric2-rd': { phase: 'active', olderNets: [11], writes: RECORD } })
  expect(early.comment()).toBe(posted('ric2-rd', RECORD))
  const done = runFinish({ 'ric1-rd': { phase: 'active', record: RECORD, olderNets: [3] } })
  expect(done.asked()).toEqual(['ric1-rd: booking'])
  // Old turns never justify falling back to a partial snapshot when status is unread.
  const partial = runFinish({ 'ric1-rd': { phase: 'active', olderNets: [11], writes: RECORD, wrong: { 'cut status': 10 } },
    'ric2-rd': { phase: 'active', nets: [2], writes: AGENT_RECORD } })
  expect([partial.looks(), partial.comment()]).toEqual([10, posted('ric1-rd', RECORD)])
  expect(partial.read('ric2-rd/final.started')).toBe('')
})

it('finish posts what its final found even when a comment named the record before', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD } }, { comments: 'The final runs now, its record will be `/data/sc-run/supercompiler/tune-1/session/final.json`.\n' })
  expect(run.comment()).toBe(posted('ric1-rd', RECORD))
})

it('finish distinguishes a planned path from a posted result for a recorded final', { timeout: 30_000 }, () => {
  const pods = { 'ric2-rd': { record: RECORD } }
  const run = runFinish(pods, { comments: 'S6 passed for a prior ticket.\nThe next record will be `/data/sc-run/supercompiler/tune-1/session/final.json`.\n' })
  expect(run.comment()).toBe(posted('ric2-rd', RECORD))
  expect(runFinish(pods, { comments: run.comment() }).comment()).toBe('')
  expect(runFinish(pods, { comments: posted('ric1-rd', RECORD) }).comment()).toBe(posted('ric2-rd', RECORD))
  const failed = 'The final record, `/data/sc-run/supercompiler/tune-1/session/final.json`: S6 failed\n'
  expect(runFinish({ 'ric2-rd': { record: AGENT_RECORD } }, { comments: failed }).comment()).toBe('')
  expect(PromptConfigSchema.parse(json('prompts.json')).delivery).toContain('The final record, `<root>/session/final.json`: S6 passed')
})

it('finish posts what a final recorded that no comment names, without another final on any cluster', { timeout: 30_000 }, () => {
  // The agent ran final, and was cut off before it posted the record.
  const run = runFinish({ 'ric1-rd': { phase: 'active', nets: [9.5], writes: AGENT_RECORD, bookings: ['0,1'] }, 'ric2-rd': { phase: 'active', nets: [2], record: RECORD } },
    { comments: 'The final runs now.\n' })
  expect(run.calls()).toContain('gh api --paginate repos/sonle5/sglang/issues/7/comments --jq .[].body')
  expect([run.comment(), run.read('ric1-rd/bookings')]).toEqual([posted('ric2-rd', RECORD), ''])
  expect(run.calls().filter(call => call.includes(' final'))).toEqual([])
})

it('finish posts the Ticket-end total, and nothing else, when a comment names the record', { timeout: 30_000 }, () => {
  const pods = { 'ric1-rd': { record: RECORD } }, comments = 'The final record, `/data/sc-run/supercompiler/tune-1/session/final.json`: S6 passed\n'
  const done = runFinish(pods, { comments, spend: TICKET_END })
  expect(done.comment()).toBe('The Ticket ended. The model proxy metered 1234 input and 56 output tokens for it in all, as of 2026-12-11T05:07:09Z; '
    + 'the final record holds the spend up to its own time. Posted by the deployment\'s finish command.\n')
  expect(done.asked()).toEqual(['ric1-rd: booking'])
  expect(runFinish(pods, { comments }).comment()).toBe('')
})

it('finish releases the last root\'s bookings after a record was already posted', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { record: RECORD, bookings: ['0,1'], wrong: { 'cut booking': 1, 'fault booking': 1 } } },
    { comments: 'The final record, `/data/sc-run/supercompiler/tune-1/session/final.json`: S6 passed\n' })
  expect([run.comment(), run.posted(), run.read('ric1-rd/bookings')]).toEqual(['', 0, ''])
  expect(run.asked()).toEqual(['booking', 'booking', 'booking --release 0,1', 'booking'].map(call => `ric1-rd: ${call}`))
})

it('finish posts again what GitHub did not take, and gives back the GPUs meanwhile', { timeout: 30_000 }, () => {
  const run = runFinish({ 'ric1-rd': { phase: 'active', writes: RECORD } }, { refused: 2 })
  expect([run.comment(), run.calls().filter(call => call.startsWith('gh ')).length, run.posted()]).toEqual([posted('ric1-rd', RECORD), 3, 1])
  const never = runFinish({ 'ric1-rd': { phase: 'active', bookings: ['0,1'] } }, { refused: 99, days: true })
  expect([never.comment(), never.read('ric1-rd/bookings'), never.posted()]).toEqual(['', '', 0])
})

it('finish goes on after ten looks and cleans up missing clusters when they answer, including an early baseline and a root with no session', { timeout: 30_000 }, () => {
  const without = runFinish({ one: { phase: 'active', writes: RECORD },
    two: { connection: 'tunnel-down', afterFinal: 'one', phase: 'starting', baseline: { 'repeat-1': { state: 'running', job: '111-1' } }, bookings: ['2,3'], wrong: { 'fault booking': 1 } },
    three: { afterFinal: 'one' }, four: { phase: 'active', nets: [2], bookings: ['4,5'], wrong: { 'down stop': 10 } } })
  expect(without.comment()).toBe(posted('one', RECORD))
  expect(without.calls().filter(call => call === 'one: stop zero')).toHaveLength(10)
  expect(without.waiter()).toContain('two: not read (tunnel-down)')
  expect(without.asked('two')).toEqual(['two: stop repeat-1', 'two: booking', 'two: booking --release 2,3', 'two: booking'])
  expect(without.calls()).toContain('three: snapshot')
  expect(without.asked('three')).toEqual([])
  expect(without.asked('four')).toEqual(['four: booking', 'four: booking --release 4,5', 'four: booking'])
  expect([without.read('two/bookings'), without.read('four/bookings')]).toEqual(['', ''])
})

it('finish keeps looking beyond ten looks while no cluster with a session answers', { timeout: 30_000 }, () => {
  const found = runFinish({ 'ric1-rd': {}, 'ric2-rd': { phase: 'active', writes: RECORD, wrong: { 'down stop': 12 } } })
  expect([found.looks(), found.comment()]).toEqual([12, posted('ric2-rd', RECORD)])
})

it('finish posts nothing when no turn 0 recorded its inputs or prepare started no session, and gives up after four days', { timeout: 30_000 }, () => {
  const none = runFinish({ 'ric1-rd': {}, 'ric2-rd': { phase: 'starting', budget: null } })
  expect(none.waiter()).toBe('finish: no cluster has the session: no turn 0 recorded its inputs\n')
  expect(none.calls()).toEqual(['ric1-rd: stop zero', 'ric1-rd: snapshot', 'ric2-rd: stop zero', 'ric2-rd: snapshot'])
  const unprepared = runFinish({ 'ric1-rd': { phase: 'active' } }, { marker: false })
  expect(unprepared).toMatchObject({ status: 0, output: 'finish: no .compiler-bench.json: prepare started no session\n' })
  expect([unprepared.calls(), unprepared.waiter()]).toEqual([[], ''])
  const silent = runFinish({ 'ric1-rd': { wrong: { 'down stop': 99 } } }, { days: true })
  expect(silent.waiter()).toMatch(/finish: given up after 4 days\n$/)
  expect(silent.calls()).toEqual(Array.from({ length: 4 }, () => 'sleep 60'))
})
