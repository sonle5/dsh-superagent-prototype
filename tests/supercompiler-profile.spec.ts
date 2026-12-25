import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { PromptConfigSchema, Prompts, defaultPrompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { ExecutorConfigSchema, PolicyConfigSchema } from '../src/policy.ts'
import { githubKind } from '../src/sources/github.ts'

const dir = join(import.meta.dirname, '../examples/supercompiler')
const json = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8'))
const prepare = readFileSync(join(dir, 'prepare.sh'), 'utf8')
const finish = readFileSync(join(dir, 'finish.sh'), 'utf8')
const bench = readFileSync(join(dir, 'compiler-bench.sh'), 'utf8')
const wake = readFileSync(join(dir, 'wake.sh'), 'utf8')
/** The script compiler-bench.sh runs in the pod for submit, as it assigns it. */
const SUBMIT_IN_POD = execFileSync('sh', ['-c', `${/^SUBMIT=.*$/m.exec(bench)?.[0] ?? 'SUBMIT='}\nprintf %s "$SUBMIT"`], { encoding: 'utf8' })

it('parses every supercompiler settings block and fits the prepare, finish and wake commands and the agents\' own in the executor', () => {
  const executor = ExecutorConfigSchema.parse({ ...json('executor.json') as object, prepare, finish, wake,
    commands: { 'compiler-bench': bench } })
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

it('keeps the default team sections, names no merge CLI and registers the compiler-bench skill from its source file', () => {
  const prompts = PromptConfigSchema.parse(json('prompts.json'))
  const defaults = defaultPrompts()
  for (const section of ['communication', 'scope', 'delivery'] as const) expect(prompts[section].startsWith(defaults[section])).toBe(true)
  expect(prompts.delivery).toContain('names no merge CLI')
  expect(prompts.delivery).not.toMatch(/pr merge \d|--auto --merge --match-head-commit \$/)
  expect(prompts.skills['compiler-bench']).toBe(readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8').trimEnd())
  expect(prompts.skills['compiler-bench']).toContain('kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- python3 -m nexus_compiler compiler-bench')
  expect(prompts.skills['compiler-bench']).toContain('CTX=$(jq -r .context "$CB") NS=$(jq -r .namespace "$CB")')
  for (const removed of ['nexus-compiler-agent', '-n supercompiler']) expect(prompts.skills['compiler-bench']).not.toContain(removed)
})

it('gates one fast-tier job and an optional repeat on the compiler features', () => {
  const skill = PromptConfigSchema.parse(json('prompts.json')).skills['compiler-bench']
  expect(skill).toContain('two fast-tier jobs on that engine')
  expect(skill).toContain('with feature `one_fast_job`, one job instead')
  expect(skill).toContain('about every fifth such turn, or every ninth with feature `one_fast_job`')
  expect(skill).toContain('With feature `one_fast_job`, a fast reading that separates in neither direction')
  expect(skill).toContain('there is no automatic repeat for an unclear result; without it, a submit runs two fast-tier jobs and pools them in its verdict')
  expect(skill).toContain('Sending the same file again on the same engine boot adds a reading')
  expect(skill).toContain('With feature `redo_turn` (when the compiler lists it), `submit --redo <turn>` replaces')
  expect(skill).not.toContain('one fast-tier job on that engine')
})

it('gives every agent of a Ticket the goal page from its source file, which names the accounts the policy lets steer', () => {
  const { goal } = PromptConfigSchema.parse(json('prompts.json'))
  expect(goal).toBe(readFileSync(join(dir, 'goal.md'), 'utf8').trimEnd())
  const allowed = PolicyConfigSchema.parse(json('policy.json')).sources.github!.allowed as { id: string }[]
  expect(goal).toContain(`${allowed.map(person => person.id).join(' and ')} steers this session`)
  expect(goal).toContain('a line wakes its agent if idle, so no agent need poll')
  expect(goal).toContain('A line naming its sender (`[sender=<id>]`) goes to that agent, resuming it with its history')
  expect(goal).toContain('a line without one, or whose sender cannot be reached, goes to the ticket\'s worker')
  expect(goal).toContain('Resuming a finished subagent takes one of the 8 active subagent slots; when all 8 are in use, DSH refuses it and the line goes to the ticket\'s worker')
})

it('fits prompts.json in the promptMaxChars the supercompiler deployment sets', () => {
  // The README has the deployment set promptMaxChars to this; above it, saving prompts.json fails with promptTooLong.
  const PROMPT_MAX_CHARS = 250_000
  const state = mkdtempSync(join(tmpdir(), 'supercompiler-prompts-')), store = new Store(join(state, 'db'))
  try {
    const saved = new Prompts(store, () => Number.MAX_SAFE_INTEGER, () => undefined, () => true).validate(json('prompts.json'))
    expect(JSON.stringify(saved).length).toBeLessThanOrEqual(PROMPT_MAX_CHARS)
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

it('the skill keeps every turn type with the agent and names compiler-bench build everywhere the profile lists its commands', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  expect(skill).toContain('cb build --root "$ROOT"')
  // A failed rerun can leave an earlier turn0.json behind, so failure is read from zero.log alone.
  expect(skill).toContain('zero.log ends in an `error:` message, whether or not turn0.json exists')
  // #497: the log tail follows the error: line; #536: a restated launch reruns turn 0 through --launch and --launch-source.
  expect(skill).toContain('the lines after `error:` are part of it')
  expect(skill).toContain('[--launch "$LAUNCH_JSON" --launch-source "$SOURCE"]')
  for (const removed of ['--ruling', 'wait for a person\'s ruling', 'The restated-launch proposal']) expect(skill).not.toContain(removed)
  expect(skill).toContain('cb resolve --root "$ROOT" --launch')
  // sonle5/nexus-compiler#729 (the user's ruling of 2026-12-16): a launch SGLang serves past the issue's N is the launch's to restate within N,
  // recorded as a parser refusal is; the image's missing launch layout is the engine fork's (its owner `engine`).
  for (const read of ["`error: SGLang serves the launch on N GPUs, past the issue's N = M GPUs (inputs gpus, #507)`", 'restate the launch to the closest one SGLang serves within the issue\'s GPUs and rerun with `--launch-source refusal`', "`error: image <image> has no launch layout (…): add or fix the engine file's launch_layout function …` (`engine`)"]) expect(skill).toContain(read)
  for (const removed of ['multi-node booking', '#507 hit', 'report blocked on #507', 'reports no resolved layout', '--hours is needed', '[--hours H]', 'rebuild it with no --lock (#525)', 'is not --lock <lock>']) expect(skill).not.toContain(removed)
  // #522, #607: --published prints the published launch in its own env and image beside the reproduced one; each layout's sources are quoted, and an image with no launch layout prints SGLang's own ServerArgs, nothing derived.
  for (const read of ['cb resolve --root "$ROOT" --published', '`published`, the published launch with its own environment in the published image', '`launch`, the launch turn 0 reproduced, in the image it reran in', 'Quote the `sources` of each layout as printed', 'then `published` holds `server_args`', 'never compute it from other fields']) expect(skill).toContain(read)
  for (const removed of ['`world_size_source`', 'compiler-bench derived it']) expect(skill).not.toContain(removed)
  for (const removed of ['--image <published image>', "resolves both argvs in the lock's launch environment"]) expect(skill).not.toContain(removed)
  // #525: turn 0 takes its own lock and reports a lock another commit measured; the agent decides whether to re-rank.
  for (const read of ['session/lock_source.json', '`found`, `reused` or `built`', 'note: the lock was measured by nexus-compiler', '`commit_differs: true`', 'cb cost-model --root "$ROOT"', 'phases.aggregated.chosen', "the lock's `start.layout`", 'A rerun never passes `--lock`']) expect(skill).toContain(read)
  // #607: turn 0 boots and scores only the baseline and names the cost model's pick beside it, a launch turn to try.
  for (const read of ['`replay` in turn0.json and `S6.replay` in final.json', 'recorded and never judged; neither is the baseline or a score']) expect(skill).toContain(read)
  for (const read of ['`start` in turn0.json', 'does not boot it (sonle5/nexus-compiler#607)', '`start.differs`', 'submit `start.launch.server_argv` as its `--launch`', '`start.phases.<phase>.scheme` in turn0.json']) expect(skill).toContain(read)
  for (const removed of ['--launch needs N GPUs', 'outside the scheme (#465)', 'fit one node', 'always yours to fix', 'H = 3 ×', 'was removed in SGLang 1.0']) expect(skill).not.toContain(removed)
  // PR A's lessons: SGLang's recorded and resolved values decide, never the flags or a hand formula.
  for (const read of ['never read from the flags', "Compare every field of the published layout and the restatement's", 'reproduction.published_launch.server_argv', 'never rebuilt from the recipe by hand', '--image "$DIGEST"']) expect(skill).toContain(read)
  // nexus-compiler#635: InferenceX's forced variables stay on top of a restated or launch-turn env; one set to another value is refused, and the agent leaves it out, never reruns it as it was.
  for (const read of ['recorded as `reproduction.overrides` in lock.json', 'need no carrying over', "InferenceX's scored protocol sets '<value>'", 'Leave that variable out and rerun with the same restated launch', 'a submit whose `env` sets one to another value is refused']) expect(skill).toContain(read)
  // nexus-compiler#635 (the user's ruling (a)): each launch scores at InferenceX's acceptance for its own draft size, a size it has no table for is refused as a gap in its tables, a launch without speculative decoding runs as it is, a draft on a row InferenceX scores without one runs at natural acceptance, and DSpark needs SGLang's verify-all schedule.
  for (const read of ['boots with the ones InferenceX forces for its own launch', 'so the draft size is a launch lever', "only the turn's slow-tier run sets its score", 'No golden acceptance for', "That is a gap in InferenceX's tables, not a limit on the lever", "A launch at any draft size with a table runs at that size's acceptance", 'A launch without speculative decoding runs its tiers as is', 'at natural acceptance on a row InferenceX scores without it', 'SGLANG_SIMULATE_ACC_LEN>1.0 with DSpark requires a verify-all schedule']) expect(skill).toContain(read)
  // sonle5/nexus-compiler#692: turn 0 measures, once, each listed size InferenceX's table lacks (a turn 0 whose launch SGLang refuses measures nothing, and the restated rerun does), its GPU time turn 0's outside the budget; a launch at a measured size runs at that acceptance; any other is refused naming why none was measured; a failed measurement never stops turn 0.
  for (const fact of ['gets one measured at turn 0 (sonle5/nexus-compiler#692)', 'before it takes its lock', "at each draft size InferenceX's acceptance-collection workflow lists that the table lacks", 'at the thinking mode InferenceX scores', "fresh boot of turn 0's image and launch at that size at natural acceptance", 'a size another session root beside `$ROOT` measured for the same checkpoint and procedure is reused instead', "Its GPU time is turn 0's, outside the budget (`zero_golden` in cost.json, `zero_failed` for a run that fails; on a turn 0 that is not the session\'s first, see Clusters)", 'Turn 0 measures once, on its first run whose launch SGLang accepts', 'where there are sizes to measure, a run whose launch SGLang refuses at startup (`error: SGLang refuses the argv in image …`, above) measures nothing and writes no record', 'so the rerun with the restated launch (`--launch`) measures them;', 'once a record is written, every rerun keeps it, `pod cat "$ROOT/golden.json"`', '(`cells`), the sizes the workflow lists (`lengths`), and why nothing was measured (`refused`)', 'A failed measurement never stops turn 0', 'one at a size turn 0 measured runs at that measured acceptance, as at a size with a table', 'followed by why none was measured: a size the workflow does not list, one the engine served none at or SGLang refused, or a measurement that failed or measured nothing', 'when its size has neither a table nor a measured acceptance']) expect(skill).toContain(fact)
  expect(skill).not.toContain('any DSpark block above 5')
  // #536's rules: the agent restates from the recorded refusal without asking; no engine change re-accepts a removed flag; a person's launch is the steered fallback, from an allow-listed person only.
  for (const rule of ['session/launch_refusal.json', 'do not ask first', '--launch-source refusal', 'Never change the engine so it accepts a removed or renamed flag again', 'An engine fix that makes the start commit boot at all is allowed', 'marks the run steered (R12)', 'A rejection with no launch is not a go: report blocked', 'do not rerun it or change it', 'Only an allow-listed person, sonle5', 'never propose a restated launch for it']) expect(skill).toContain(rule)
  // sonle5/sglang#25: an engine or adapter fault is the agent's to fix and rerun, never a blocker to wait on.
  for (const rule of ['A fault in the engine or the compiler adapter', 'is yours, as for a commit that does not build', 'Do not wait for a person, and never patch nexus-compiler']) expect(skill).toContain(rule)
  // sonle5/nexus-compiler#516: a pod that refused below its node's ephemeral port range is the platform's; the agent reports blocked and never reruns it.
  for (const rule of ["do not sit below node <node>'s ephemeral port range", "It is the platform's, not the commit's or the launch's, and a rerun fails the same way", 'so it is never a restatement', 'never the ephemeral port range line below', 'report blocked, without resubmitting']) expect(skill).toContain(rule)
  // sonle5/nexus-compiler#631, #632 option 2: no short-window baseline and no turn score; each phase in its unit, the slow tier
  // promotes and banks on the two-phase rule and a positive net, a prefill window on --prefill, and a regime refusal is not judged.
  for (const rule of ['Add `--prefill` to a forward\'s submit when the change touches code that runs in prefill', 'or when you are working on a prefill gain', 'A candidate is promoted when one phase is `separated` and neither is `slower`; there is no combined score', 'The slow tier promotes and banks', 'a launch-only turn has no phases to read there.', 'A turn with no forward pass to time on the fast tier (a launch-only change) is promoted without it: only its slow-tier run judges it (see "Order of turns")', 'has that run refused (`regime_refused`, below) and is not banked', 'those steps fill `per_second` times `steps_ms`, its median step on the slow engine\'s nulls, of each second', 'the fast engine stops for it, it stops after the promotion, and the pair\'s next forward boots the fast engine again', 'a pair\'s fast-tier engine holds one slice, and the slow tier runs on turn 0\'s GPUs, the slot, one engine at a time', '`promotion.slow.net` is set once a forward\'s run passes (null otherwise, as for a launch alone): it gives that net\'s `gain_pct`', 'If it separates in either phase, that engine has drifted', 'a banked turn with no forward on turn 0\'s image and launch has no gain to rank and is not picked', 'decode in ms per decode pass, prefill in sends per second', 'the slow tier\'s net as a weighted phase-time gain, never a score (never a bare "tok/s")', 'No turn predicts the score from the net', 'On a prefill+decode engine the time is a request\'s latency in turn 0\'s windows instead', '`shares_source` says which', 'Each phase\'s change saves `saved_ms`, its gain times its nulls\' mean as the client timed them', 'The net assumes the client\'s time outside a step is the same for a candidate and its nulls', 'The net is a weighted phase-time gain (`label`), never a score', '`regime_refused` (in `promotion.reason`, or a job\'s error)', 'it is neither faster nor slower', 'records no aligned steps to weigh the slow tier\'s net by (#631 answer 3, amended)', 'A prefill+decode launch (its `--launch` each server\'s `role`, `server_argv` and `env`, in order) is measured the same way, each phase on its own server', 'The prefill window sends its one-token requests to the prefill server alone, with no decode peer', 'its regime is read from the decode server\'s series, and its prefill shape and passes from the prefill server\'s']) expect(skill).toContain(rule)
  for (const removed of ['short-window', 'vs_baseline_in_noise', 'score_gpu_hours', '`zero_short`', 'with the scored client', 'end_to_end.predicted', 'labelled predicted', 'serves a layers delta', 'each phase\'s gain weighted by its `shares`']) expect(skill).not.toContain(removed)
  // The user, 2026-12-14 (#631's reporting rule): turn 0's comment gives each phase of the baseline apart, in its unit with its spread,
  // and the total only beside them as the reference.
  for (const fact of ["Your turn 0 comment gives the baseline the same way, each phase apart in its unit with its spread across turn 0's repeats, and `total_tok_s_per_gpu` only beside them as the reference", 'prefill as input tokens per second per GPU, cached ones counted in full, with TTFT at p50, p90 and p99', 'decode as output tokens per second per GPU with ITL at p50 and p90, and its ms per decode pass on the slow tier (`nulls.slow.period_ms`, its spread `relative_sd`)', 'is in `reproduction.repeats[].point` in `pod cat "$ROOT/lock.json"`, and turn0.json\'s `baseline.latency` holds the p50 and p90 latencies\' spreads']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#643 G33: the prefill window's per-pass figures are reports. #631 answer 3, amended: the net and the setup
  // save each phase's change in turn 0's aligned steps of it a second, of each second, never per DP rank's pass.
  for (const fact of ['as reports `sends_per_pass`, its sends per pure prefill pass, and `prefill_pass_ms`, ms per send times that', 'for prefill, ms per send times `sends_per_pass`, the slow engine\'s nulls\' median sends in one aligned prefill step', "in each of turn 0's aligned steps of that phase a second (`per_second`", 'one holding both phases is a prefill step', 'the rest of the second saves nothing', "the time the phases' changes save of each second of turn 0's windows' wall time", "on one server, turn 0's aligned steps a second times the band's median steps, of each second"]) expect(skill).toContain(fact)
  for (const removed of ['sends_per_rank_pass', "turn 0's passes times the band's median steps", 'over the engine time those windows spent']) expect(skill).not.toContain(removed)
  expect(skill).not.toContain('(ms per decode pass, ms per prefill send)')
  // sonle5/nexus-compiler#780: each tier's prefill view says where a send's time went, with the tier's depth; facts only.
  for (const fact of ['with feature `prefill_parts`, also its `step_ms`, `in_steps_ms`, `outside_steps_ms`, `fresh_tokens_per_step` and `layers`, read as in `phases` below', "Prefill's also gives `layers`, the depth that tier serves (the lock's tuned depth on the fast tier, the full depth on the slow tier)", 'each the mean over the jobs its verdict reads (sonle5/nexus-compiler#780; feature `prefill_parts`)', '`step_ms`, the median pure prefill step as the step records time it (the host\'s time around one scheduler step)', '`in_steps_ms` and `outside_steps_ms`, the share of each send\'s time its window spent inside pure prefill steps and the rest outside them, which sum to the time per send', '`fresh_tokens_per_step`, the fresh prefill tokens a pure prefill step held']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#780 item 3: a send's time outside the prefill steps is a depth effect, stated as a fact; the measurement is unchanged.
  expect(skill).toContain("A send's time outside the prefill steps at the fast tier's depth differs from its time at full depth, and a change in it there may not carry to full depth; the slow tier and the final judge at full depth (sonle5/nexus-compiler#780).")
  // sonle5/nexus-compiler#635 D: each candidate against its own engine's nulls, on both tiers.
  for (const rule of ['`promotion.fast.decode` gives `gain_pct`, how much shorter', '`noise_pct`, that gain', '(`promotion.slow.decode` and `promotion.slow.prefill`, read the same way)', '(`promotion.void` lists them)', '`promotion.awaiting` says it waits for the slow tier']) expect(skill).toContain(rule)
  expect(skill).not.toContain('contrast_ms')
  // sonle5/nexus-compiler#646's slot: no pair holds a slow-tier slice of its own.
  expect(skill).not.toContain('holds two slices of that size, one per tier')
  // sonle5/nexus-compiler#635 D's 2a: a launch on another number of GPUs is read on the GPUs it ran on.
  for (const rule of ["A launch on another number of GPUs than turn 0's is read on the GPUs it ran on", 'each place counts by its GPUs', "the chips' spread times their share of the larger side's GPUs", '**A launch on another number of GPUs**, at its first judgment', 'its repeats rounded up to whole rounds', 'a launch on more GPUs runs on the slot and GPUs beside it']) expect(skill).toContain(rule)
  expect(skill.toLowerCase()).not.toContain('a launch the slot cannot hold runs beside it')
  for (const rule of ['`promotion.slow.baseline` holds that comparison in GPU time per token', 'banks only when `net` is `separated`', "not separably faster per GPU than the baseline's band on the slot", 'the image and launch verdicts since the last clean check are void', 'with the highest `promotion.slow.baseline.net.gain_pct`, the earliest on a tie, so rank banked turns by it', 'charged to `slow_overhead` in cost.json', 'A full-depth job also waits for the slot']) expect(skill).toContain(rule)
  expect(skill).not.toContain('read it to rank banked turns')
  // sonle5/nexus-compiler#646 P1: a level per phase on the slot, prefill's at turn 0's prefill load; the setup weighs the phases by the baseline's time.
  for (const rule of ['each boot has a level per GPU in each phase from its nulls there', "prefill's the input tokens per second (cached and fresh) of a prefill window that holds turn 0's prefill load", "its full windows' mean number of requests prefilling at once, rounded", '`phases` gives this engine\'s boots against each phase\'s `band`', '`setup` weighs the two by the time the baseline spends in each phase (`shares`)', '`net` stacks the forward\'s `promotion.slow.net` on `setup`', 'One that separates in either phase means the GPUs drifted', 'Its first session null also runs a prefill window at turn 0\'s prefill load']) expect(skill).toContain(rule)
  expect(skill).not.toContain("its setup's part decode only")
  for (const rule of ['reads `sentinel unreadable` and the cause', "A re-book that moves the session off the slot's GPUs does the same", "stopping the turn's own warm engine there", 'at the first turn on that image or launch whatever its forward', 'When its forward did not separate, the row banked its setup on the stock forward', 'serves it with the stock forward', '`promotion.forward_not_banked` is the sha256 of the forward you submitted, which was not banked', 'submit it again on the same image and launch']) expect(skill).toContain(rule)
  expect(skill).not.toContain('there is no slot and it picks the highest')
  // sonle5/nexus-compiler#635 D, K: a promoted forward's slow-tier jobs one at a time, up to six (sonle5/nexus-compiler#89), until a look passes or one stops it.
  for (const rule of ['A promoted forward gets up to six slow-tier jobs, one at a time', '(`promotion.slow.looks`, one per job), and it banks at the first look that passes', 'at most 0, or a phase separably slower', 'a phase has no verdict, or the turn awaits the baseline', 'a forward runs that pair up to six times']) expect(skill).toContain(rule)
  expect(skill).not.toContain('and its phases pass that rule')
  for (const retry of ["the booking's other engines are mid-submit: submit again once they end", 'running submit(s) end: submit again then', '`error: the booking is booked again (R20) once block <id>, which runs inside it, ends: submit again then (#690)`']) expect(skill).toContain(retry)
  // sonle5/nexus-compiler#635 D's blocks: an awaiting row, its judged row in `judged`, the pick on the judged row.
  expect(skill).toContain("`promotion.awaiting` gives the `block`, when it `opens_at`, and the `ticket`")
  expect(skill).toContain("carries the rows judged since the last one in `judged`, each once")
  expect(skill).toContain("A turn banks on its judged row, and `final` first judges the turns still queued")
  expect(skill).toContain("A judged row can still await the baseline's comparison, as above, and then its `promotion.awaiting` and `not_banked` say so")
  // sonle5/nexus-compiler#690: while another workload claims one of turn 0's GPUs, a block moves to a free set of their shape, else the
  // session's own idle GPUs, a socket free of foreign load first; each set is judged on its own band and pays its own sentinels.
  for (const fact of ['at least 3 h after the last block opened unless you ask for it sooner (`cb sooner`, below), and once every block booked has ended', 'While another workload claims one of turn 0\'s GPUs, a block takes instead as many GPUs on another CPU socket where no workload claims one, the set free soonest, with the rest of that socket the session does not hold', 'it takes as many of the session\'s own booked GPUs on one socket while the booking holds it, a socket where no other workload\'s GPU reads busy first, and reserves nothing', 'while it runs, the session\'s own engines leave them alone and the session is not booked again', '`error: another workload claims …, and no other CPU socket holds … GPUs no workload claims (#690)`', 'The set a block measures on is its slot: each set keeps its own band of turn 0\'s launch and its own sentinels, so a verdict there compares only boots on those GPUs.', 'A block on other GPUs than turn 0\'s has its own band there, so these boots start again on each such set', 'One inside the session\'s booking reserves nothing: beyond its boots of turn 0\'s launch and its judgments, its GPUs are the booking\'s, charged as idle GPUs are (below).', 'inside each block, on that block\'s GPUs, and a turn waits for its block to open']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#696: a block's queue by the fast tier's net, setups in their places; it judges what it holds and rolls the rest;
  // the agent withdraws a queued ticket or submits without promotion; what a promotion's slow-tier time costs, in general terms.
  for (const fact of ['It takes them in one order (sonle5/nexus-compiler#696): the turns whose forward the fast tier promoted go highest first by the net of their fast tier\'s phases, computed as `promotion.slow.net` is (decode alone for a turn that timed no prefill window; each queued ticket\'s `gain` in the state\'s `blocks`), in the places such turns hold in the queue', 'a turn with no forward, or one queued to judge its setup with the stock forward, keeps its own place, and equal nets keep their arrival', 'A queued turn that two turns behind it in that order have gone ahead of goes next; otherwise the next turn on the image and launch whose slow engine is up on the block goes first', 'The block judges the next turn in that order whose planned time it still holds, extended ahead when the time after it is free; a turn it cannot hold waits, and once it holds none of those left, they roll together into the next block, and the block\'s `rolled` event names them', '`cb withdraw --root "$ROOT" TURN` takes turn TURN\'s queued ticket off its block\'s queue, unjudged, and prints the turn\'s row: `withdrawn: true`, `judged_in` the block, `banked: false` and `not_banked` `withdrawn from block …`', 'That row stands as the turn\'s, the next submit\'s `judged` carries it, and it counts no new turn. A reserved block it leaves with nothing queued and no verdict at stake is released. It costs no GPU time.', '`error: turn N has no ticket queued on a block: its block took it, or it awaits none`', '`--no-promote` on a forward\'s submit judges it on the fast tier alone (sonle5/nexus-compiler#696): it is never queued for the slow tier or run there, with blocks or without, so it never banks, and an image or launch the slot\'s band lacks is not judged at it either. Its turn holds the booking for its fast-tier job or jobs alone.', 'where the fast tier would have promoted it, `promotion.reason` and `not_banked` say `submitted without promotion (--no-promote)`', '`error: --no-promote needs --forward: a turn without one runs only the slow tier`', 'With blocks, slow-tier time is the session\'s narrowest resource: a block opens at least 3 h after the last one opened unless you ask for one sooner, and each block judges one turn at a time, so each promotion\'s ticket holds its block for its planned `seconds`', '**A forward submitted with `--no-promote`**: its fast tier alone, as above; nothing runs on the slow tier for it.', 'the warm engine\'s first job in the queue\'s order first (their arrival, or with blocks the order above), and none passed over more than twice']) expect(skill).toContain(fact)
  for (const gone of ['then judges each queued turn as above and appends its judged row', "the warm engine's oldest job first"]) expect(skill).not.toContain(gone)
  // sonle5/nexus-compiler#730 (the user's approval of 2026-12-16, audit flag 14): the 3 h stays the compiler's own default; the agent may move the
  // next block sooner, told its intent and cost as facts, with the facts to choose by in feedback and status, and no rule for when to ask.
  for (const fact of ['The compiler books the next block on its own at least 3 h after the last one opened; you may ask for it sooner (sonle5/nexus-compiler#730; feature `block_sooner`)', '`cb sooner --root "$ROOT"` moves the next reserved block that holds queued turns to its earliest window from now: once the block open now and the rest of turn 0\'s reproduction on its GPUs end, where no other workload claims or holds one of the GPUs it reserves over its window', 'It keeps its id, its GPUs, its length and its queue, so its turns\' `promotion.awaiting` still names it', 'Its intent: a queued turn\'s verdict sooner than the next block\'s time, on GPUs that `next_block` reads free of our own blocks and `cb status` reads free of other workloads', 'every block\'s opening, turn 0\'s launch booted with its nulls on every GPU the block reserves, is charged to `slow_overhead`, or to the turn\'s row when the first turn a block judges is a forward on turn 0\'s image and launch whose own boot opens it, and the 3 h before the compiler books another block start from a block\'s opening, so blocks opened sooner can mean more blocks a day, each with its own opening', 'Each block records its opening as measured, from its open to the end of those nulls, in seconds and in GPU-hours on the GPUs it reserves (`opening` in the state\'s `blocks`, and in its `outcome`)', 'A request past those checks releases the block\'s reservation and reserves it from the sooner start', 'or hold free from then only one that starts no sooner or ends later, the block is reserved again from its old start', 'Should that fail too, the block holds none (`unreserved` in the state\'s `blocks`, saying why), and its turns roll into the next block at once, or at the next call where that roll fails', '`cb sooner` moves the block no sooner than `busy_until`, not within 15 min of `opens_at` unless it is on the session\'s own booked GPUs, and not while `taken` lists anything', 'unless the block is on the session\'s own booked GPUs, where it reserves nothing', 'its reservation is made ahead as any block\'s, never later than it was', '`next_block`, in each turn\'s feedback (a block\'s judged row aside) and in `cb status` (feature `block_sooner`)', 'each with its `turn`, planned `seconds`, those seconds by part (`plan`, see "What a turn costs"), fast-tier `gain`', '(`busy_until`), or else since when the last block on them closed (`idle_since`)', 'its `seconds`, the `gpus` the block reserves and their `gpu_hours`, with the last one `measured`', '`cb status` adds `taken`', 'the next block\'s facts (`next_block`, above; feature `block_sooner`)', 'and it records that opening as measured (`opening`; feature `block_sooner`)']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/(ask for (it|one|a block) sooner|`cb sooner[^`]*`) (when|if|once|after|before|unless) /)
  // sonle5/nexus-compiler#730 (c) (the coordinator's approvals of 2026-12-17): a request gives the next block's turns to the block open on
  // the same GPUs, with no opening, while its booking holds them or the time after it is free for what they lack, which it books at once
  // once the next block is released, that block reserved again where it cannot; status lists each block's measured opening, never an
  // estimate.
  for (const fact of ['When a block is open now on the next block\'s GPUs, past its opening and with its runner up (`next_block.open`, below; feature `block_join`), `cb sooner --root "$ROOT"` gives it the next reserved block\'s queued turns, and it judges them after its own', 'It takes them only while its booking holds them, the turn it judges now included, or while the time after its end is free for what they lack (no other workload\'s claim or reservation there, nor one of ours, such as the final\'s) and no block of ours opens before they could end. Otherwise it is refused, changing nothing', 'the next block\'s reservation is released first, since the booking gateway books no window over one of ours, and the open block\'s booking then runs on at once for what they lack, before anything runs on; in the moments between the two, another workload may reserve that time', 'the next block is reserved again from its own start, its turns still on it', 'should that be refused too, its turns roll into the next block at once', '`released`, `extended` (its `seconds`, their `gpu_hours`, and the end it moved `from` and `to`), `joined`, or `not joined` (`why`, and `taken`, what held that time as read then)', 'While none is open there (`next_block.open` null), `cb sooner --root "$ROOT"` moves the next reserved block', 'Once joined, the next block is released, and its turns\' rows still name it in `promotion.awaiting`, while they wait in the open block', 'a turn given to the open block pays no opening, only that block\'s time, charged to `slow_overhead` beyond the turns it judges, and the time its booking runs on for them is booked ahead (`extended`), what it does not use released when it ends', '`open`, the block open now on those GPUs, past its opening and with its runner up, that a request\'s turns join (its `block`, when its booking ends, `until`, and its own queued `tickets`), null when none is', 'and each block\'s `opening` as measured once it opened (feature `block_join`)']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/opening[^.]*\d+(\.\d+)?\s*GPU-h/)  // no fixed figure for an opening, measured or estimated
  // sonle5/nexus-compiler#779 (the user's ruling of 2026-12-18, option A on turn 0's GPUs with the two boot fixes): a promoted forward
  // joins the block open now; the block keeps its slow engine up while promotions come, for one measured opening once its queue is done;
  // a forward on turn 0's launch first in line boots as its opening; plans by part from measured times; when a promotion now would be
  // judged, as facts, with no rule for when to promote.
  for (const fact of ['A forward the fast tier promotes while a block is open and still taking turns, on the GPUs the submit names if it names any, joins that block\'s queue; other turns queue on the next reserved block (sonle5/nexus-compiler#779; feature `warm_block`)', 'when the first turn it takes is a forward on turn 0\'s image and launch, that turn\'s own slow boot is the opening, and that engine judges it; otherwise turn 0\'s launch boots alone and stops', 'Before its first boot, a block books ahead to 3 h after it opened, the compiler\'s own cadence, or to our next reservation if that comes first (the next block\'s start, the final\'s), never past the session\'s booking end', 'where another workload\'s reservation refuses that, it books its opening, its whole queue and one wait (below), else its opening alone, judges the turns it holds and rolls the rest', '`warm`: the block a promoted forward joins now (its `block`), until when it is booked (`held_until`) and when it releases if no turn joins it (`releases_at`)', 'Once its queue is done with an engine up, the block waits for a promoted forward to join it for as long as the last opening measured took (`opening.seconds`), while its booking holds more than its tail, then closes and releases what it booked beyond; with no engine up, it closes at once (feature `warm_block`)', '`next_block` also gives `sooner_from`', '`judged_by`, when it would be judged after the work ahead of it where it would queue', 'A ticket\'s planned seconds are kept by part (`plan`, sonle5/nexus-compiler#779)', 'so a forward on turn 0\'s image and launch whose own boot opens the block is charged that boot']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/(promote|submit)[^.]*(when|if|once|before) [^.]*`judged_by`/)  // the facts inform, never a rule
  // sonle5/nexus-compiler#787's follow-up (the coordinator, 2026-12-18: expected durations, not worst case): a redo costs what the
  // final's own runs measured, and the booking holds the bound.
  for (const fact of ["a redo's expected seconds, the median of what the final's own runs measured from their boot to their window's end (`redo_expected_seconds`; feature `redo_expected`)", "as each redo's time does: about `redo_expected_seconds` on the final's GPUs", 'The booking holds the bound, `redo_seconds`, for each redo']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#779 option 2 (the user's ruling of 2026-12-18): a forward on turn 0's launch is judged in the slow place beside
  // the fast engine, its engine and lock its own, up until a boot takes its GPUs; its queue and where a promotion now goes, as facts.
  for (const fact of ['With feature `slow_beside` (sonle5/nexus-compiler#779), a forward the fast tier promotes on turn 0\'s image and launch, its submit naming no GPUs, goes first to the slow place', 'Its engine and lock are its own, not the pair\'s full-depth engine\'s, so turns on that launch\'s fast-tier engines run while it judges', 'Its engine stays up with nothing queued until a boot that needs its GPUs stops it, or until the session\'s booking all but ends', 'Launches and images, and forwards on them, go to the blocks', 'for the slow place, `promotion.awaiting.beside` is true (feature `slow_beside`)', '`next_block.route` gives where a forward promoted now on turn 0\'s image and launch would queue, `beside` (the slow place) or `block`', '`next_block.beside` gives the slow place active now, null with none', '`warm` never names the slow place', 'The slow place is one (feature `slow_beside`)', 'The slow place\'s engine holds its GPUs while it is up (feature `slow_beside`)', 'whether it is the slow place (`beside`; feature `slow_beside`)']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#749 (the user's rulings of 2026-12-17: context for the agent to decide, the final the deterministic check):
  // each window's GPU and host telemetry and decode stall share, beside its engine's own nulls'; the band's boots with both, beside the
  // bar it sets; the lever that replaces a boot, its cost, and the replaced boot kept, told as facts with no rule for when.
  for (const fact of ['`window.telemetry`, `window.stall` and `window.nulls_stall_pct` record what the window\'s GPUs and host read while it ran, beside its verdict; no verdict, void or gate reads them, and `promotion.slow.window` gives the same for the slow tier\'s job (sonle5/nexus-compiler#749; feature `window_telemetry`)', '`telemetry.decode` and `telemetry.prefill`: each holds `sample_seconds`, the sampling period, and `servers`, keyed `<port>/<host>`, each server with `gpus`, by PCI address, each GPU\'s socket power (`power_w`), its GFX clock over its XCDs (`gfx_mhz`) and its memory clock (`mem_mhz`), each its least, median and most over the window, and how much each throttle counter its GPU keeps grew over the window (`counters`, by the GPU tool\'s own names), `N/A` where the GPU reads none', '`host`, the host\'s CPU busy, iowait and steal shares, each resource\'s pressure stall share (`pressure_pct`)', 'A string in place of `gpus` or `host` says why that one read none, and a string in place of `telemetry.decode` or `telemetry.prefill` says why no server sampled in that window', '`stall`: how many of the window\'s decode periods ran over 1.5 times its median period (`long`), their share of its periods (`share_pct`) and the time they ran past the median, summed (`seconds`). `nulls_stall_pct` gives the same share for each of that engine\'s own null jobs, since a window\'s count of periods (`periods`) differs by tier', 'Turn 0\'s repeats keep their telemetry too (`baseline.telemetry` in turn0.json, beside `host_ms`), and `cb status` gives each ended block\'s last void window\'s (`outcome.voids.telemetry`)', '`cb band --root "$ROOT"` and `band` in `cb status` (one per GPU set the slot has boots on) give each baseline boot there since the band\'s last drift by its `index`', 'the bar the band sets in each phase (`bar_pct`, the gain a launch booted once on the slot\'s GPUs must pass to separate); and, while a boot awaits its replacement, when that replacement is due (`replacement`)', 'An image or launch turn\'s `promotion.slow.baseline.band_boots` gives one line per boot: its `index`, `at`, `levels`, `in_band`, its decode windows\' stall shares (`stall_pct`), `replaced`, and its windows\' telemetry together', '`cb band --replace <index> --root "$ROOT"` marks that boot replaced. It still counts in the band until the baseline\'s next boot on those GPUs takes its place: with blocks, the next block\'s opening there, which `cb sooner` can bring forward; without, an image or launch turn\'s sentinel 3 h after the last baseline boot there', 'That boot runs anyway, so a replacement adds no boot; its cost is the wait', 'The replaced boot then stays in the record, `replaced` naming when and the boot in its place', 'If a drift or a re-book restarts the band first, the boot leaves with it and none takes its place, `replaced` naming only when', 'No rule replaces a boot, and the final stays the session\'s deterministic check either way']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/(replace (it|a boot|one|that boot)|`cb band --replace[^`]*`) (when|if|once|after|before|unless) /)
  // sonle5/nexus-compiler#691 (the user's design of 2026-12-14): turns on every connected cluster with the issue's chip, each cluster with its own
  // session; `cb status` reads each; turn 0 elsewhere confirms a carried lock, else reproduces, and counts against the one budget pool.
  for (const fact of ['## Clusters', 'never touch another pod, namespace or context than a connected cluster\'s nexus-compiler pod (see Clusters)', 'stay on that cluster unless you start another (see Clusters)', 'A rerun never passes `--lock`, except one on another cluster (see Clusters)', 'whose chips list your inputs\' `hardware`', 'its verdict is judged there against that cluster\'s own baseline', 'raw scores never do', '`cb status --root "$ROOT"` on that cluster prints one JSON line and books nothing', '`held` by a reservation until `until`', 'the GPUs another workload keeps busy (`loaded`)', '(`blocks`, `queued_seconds`)', 'with the budget, commits and inputs of the rerun above and `--lock` naming the lock of a cluster where turn 0 ran', 'Before turn 0 has run on any cluster, the turn 0 you start there with `--first` and no carried lock is the session\'s first, started as above (Turn 0)', 'with the request set file the lock names (`request_set.path`) beside it in a folder of their own under the new root', 'Turn 0 refuses that lock copied as the root\'s own `lock.json`', 'without its request set beside it, `zero` refuses before building anything', 'within R23\'s two-sample band it reuses that lock\'s repeats', 'otherwise it reproduces the baseline in full there', '`lock_source.json` says which: `how` reads `reused`, or `reuse_dropped` or `reuse_refused` says why not', 'holds the carried lock\'s path and sha256 (`carried`)', 'counts against the budget, as the `zero_elsewhere` kind', 'each cluster\'s compiler sees only its own spend, refusing submits once that reaches the whole pool', 'with the work still queued in their blocks, reaches the pool', 'picks only among that cluster\'s banked turns (above); its record\'s `S2` holds that cluster\'s spend alone']) expect(skill).toContain(fact)
  expect(skill).not.toContain('never touch another pod, namespace or context;')
  // sonle5/nexus-compiler#716 (after #718, the user's direction): `cb status` reads every GPU the session holds now as `ours`, never
  // `loaded`, and gives each GPU another workload's claim and reservations; a submit names its block's GPUs with --on, refused as stated.
  for (const fact of ['or `ours`, held for the session until `until`: by its booking, a block, an away booking, or turn 0 while it runs (sonle5/nexus-compiler#716)', 'since when another workload claims it (`claimed_since`, null where its node does not say)', 'the other workloads\' reservations on it that have not ended, each from `start` until `until` (`reservations`: the session\'s own left out, no holder named)', 'the GPUs another workload keeps busy (`loaded`), never `ours`', 'A submit may name its block\'s GPUs instead, `--on SLOT,SLOT,…` as `cb status` names them, turn 0\'s shape: as many GPUs on each host as turn 0\'s, each named once (sonle5/nexus-compiler#716)', 'it joins the last reserved block when that one is on them, else a block is booked there', 'That block is never moved: a claim seen on its GPUs before it opens is waited out', 'A ticket whose block rolls books its next block on the GPUs it named', 'The submit is refused before anything boots, writing nothing, without blocks, with `--no-promote`, for another shape, and where another workload claims one of those GPUs or holds one at the next block\'s start', '`a block on … cannot run from … to …: another workload holds … from … until … (#716)`', 'Without `--on`, a block goes as above, and `final`\'s last block always does', 'Where a block runs is also yours to choose, and `cb status`\'s booking data (see Clusters) is there to choose by (sonle5/nexus-compiler#716)', 'a window that runs beside another workload\'s load on its CPU socket is void, so it waits for quiet, runs again, or fails `not_isolated` (below), and the time each void window and each wait took is GPU time the block spends', 'The claims and reservations show where other workloads are and when they are booked to be; a load shows only in the busy readings (`busy`, `loaded`)', 'A set that opens later can cost less than windows run beside a loaded socket mate, and the session\'s budget and booking bound both']) expect(skill).toContain(fact)
  // The deployment's finish command acts on the cluster .compiler-bench.json names, under the one root path, so the agent points it at
  // the cluster where it runs final: else finish would run a second final on the first cluster.
  for (const fact of ['keeps its own session at the same root path, `$ROOT`', 'or runs `final` when there is none, under `$ROOT` on the cluster `.compiler-bench.json` names', 'So before `final` on another cluster, set `.compiler-bench.json`\'s `cluster`, `context` and `namespace` to that cluster\'s index entry\'s `name`, `context` and `namespace`, keeping its other fields']) expect(skill).toContain(fact)
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('Before a `final` on another cluster, the agent sets those three fields to that cluster\'s, and `finish.sh` then acts there.')
  // What runs past the budget, on one cluster too: each submit's own turn, and the tickets queued in blocks.
  expect(skill).toContain('so submits made at the same moment can each run one turn past the budget, and the tickets queued in blocks are judged even once the budget is spent')
  // sonle5/nexus-compiler#635 D's (d): each phase's spread between boots at least its band's level-window noise.
  expect(skill).toContain("each phase's `spread_pct` one boot's noise, decode's floored at the band's level-window noise")
  // sonle5/nexus-compiler#635 D's margin and cuts (the user, 2026-12-13): a setup change banks at 2% or more over the band;
  // sentinels by time alone; one prefill level window a boot.
  for (const rule of ["a launch or image change banks only at 2% or more over turn 0's band (`net.gain_pct`) and neither phase separably slower", 'or not 2% faster per GPU than it, or names the phase separably slower than it', 'and again 3 h after its last one there']) expect(skill).toContain(rule)
  for (const gone of ['after 4 boots of other engines', "each counting by the share of the slot's GPUs it covers", 'Each of its session nulls also runs a prefill window']) expect(skill).not.toContain(gone)
  for (const field of ['not_produced', 'decode_pass_ms', 'compiler_adapter/rust_image/', 'Cargo.lock']) expect(skill).toContain(field)
  // sonle5/nexus-compiler#643 G26: a promoted turn on another image or launch serving a draft is checked at natural acceptance.
  for (const fact of ["`natural acceptance below the stock's at its draft size` (in `promotion.reason`)", '`promotion.natural_acceptance` gives it (`turn`)', 'A drop past the bar is not banked; a rise is recorded, not credited', '`natural acceptance unread` is not banked either', "The check's boots are the turn's own cost"]) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#643 G31: a forward's file may define kernels of its own, in no language the skill names,
  // and the verdict times whole steps, not a kernel's traced time (#635 (b)).
  for (const fact of ['as the stock forward does, and define kernels of its own.', 'is not its cost to the step: the verdict times whole steps']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#643 G35: what the adapter does with a forward's file, as facts, with each failure's reason in `error`,
  // and the kernel report's file holding each rank's top 20.
  for (const fact of ["It replaces the target model's whole `forward`, the one the model runner calls, not a layer's", '`self._compiler_baseline_forward`', 'speculative verify runs through yours', 'A candidate is one file.', 'Every TP, DP and EP rank runs it', "the control call ends at the adapter's 600 s bound, and the compiler stops the engine as untrusted", 'by calling your forward at each captured batch size, so its decode path must be capture-safe', "The file's module code runs at the swap, on every rank", "outside the timed window, in the turn's GPU time", 'is undone on every rank: `candidate_refused`, and the engine serves on, unless a parameter or torch flag the file changed is still changed after the undo', "The engine stops only when that rollback fails too, as it does after a capture that moved a parameter or left a KV pool that is not the same object, storage and size, which no rollback puts back", 'records what it kept; a torch flag or parameter still changed then fails the restore, and the engine is untrusted', '`engine_untrusted`: the compiler stops the engine', 'the same bytes are refused at submit (`CandidateBlocked`)', 'For these and `candidate_refused`, `error` gives the reason', 'refuses a boot whose capture never called it', "the file at its `path` holds each rank's top 20"]) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#643 G35 (the user, 2026-12-14): where a run-time compile lands (the batches the capture never runs, what a job runs
  // before its windows), what a restore leaves loaded, and the engine file's on-disk compile cache, naming no tool.
  for (const fact of ["`window` (the fast tier's `period_ms`, `decode_pass_ms`, `periods`, `ranks` and `dp_map`)", "`window.ranks` records, for each DP rank of the fast tier's window, how the engine served it on your launch and engine build, so you can read that rather than assume it", "`schedulers`: each of the rank's schedulers (its `tp_rank` and `pp_rank`), from the engine's own counters over the window; null when the engine exports none", "`passes`: its `decode` and `prefill` passes that replayed a captured graph (`graph`) and those that ran eagerly (`eager`)", "An eager pass runs your forward's Python and launches its kernels one at a time, host time a replay does not spend", "`gpu_wait_ms` and `host_ms`: per pass, the time the scheduler waited for the GPU's result, and its own time otherwise, idle time with no batch left out", 'Slower kernels raise the first; host work a forward adds (Python, launches, synchronizations) raises the second', "`idle_steps`: steps in which the rank ran nothing of its own while another rank ran, and `idle_while_extending`, those of them while another rank extended", 'An idle step advances nothing on that rank, and `decode_pass_ms` leaves out every step where a rank extends', "`mixed_steps`: the rank's decode steps that shared a step with an extend, its own or another rank's", "`decode_pass_ms` times pure decode steps only, so your forward's time in these is not in it"]) expect(skill).toContain(fact)
  for (const fact of ["`end_to_end.baseline` is turn 0's, measured, with its `noise_pct`, and with `host_ms`: each reproduction repeat's host time per forward pass, in repeat order, as turn0.json's `baseline.host_ms` holds it", 'A repeat whose host time stands apart from the others ran its host side slower, which can show in its throughput, and so in the baseline\'s mean and `noise_pct`']) expect(skill).toContain(fact)
  for (const removed of ['in a step where another DP rank extends', 'SGLANG_ENABLE_DP_SPEC_PREFILL_COORDINATION', 'runs an idle batch', 'an attention-DP rank with no requests, on an idle batch', 'extend batches run eagerly on ROCm by default', 'every extend batch on ROCm by default', 'a decode batch above the largest captured batch size']) expect(skill).not.toContain(removed)
  for (const fact of ['A batch that replays no captured graph calls your forward eagerly while serving.', "How many of a window's decode and prefill passes replayed a captured graph and how many ran eagerly, on your launch and engine build, is in the feedback's `window.ranks`, with each pass's GPU-wait and host time", "A kernel compiled at run time compiles in the step that first needs it, so a compile inside a timed window counts in that window's steps", 'a job runs a one-token health probe after the swap', 'then runs each of its requests once for one token on its rank, then holds them closed-loop until decode is steady', 'a prefill window first warms its prefix on each DP rank and sends for 2.5 s', "A job's restore unloads nothing: what it keeps, such as a module the file imported first, stays loaded with whatever it compiled until the engine next boots", "what only the file's namespace held is freed when Python garbage-collects it", "The engine file sets one run-time compiler's on-disk cache under the engine's `/evidence` mount, which no swap or restore clears", 'that compiler loads a kernel it already built there instead of compiling it again']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/triton/i)
  // sonle5/nexus-compiler#643 G35 (the user, 2026-12-14): how a candidate meets the engine beyond its forward: the image's and launch's parts,
  // a file-defined kernel's cost, the draft's graphs, parameters added or removed, scheduler code, memory and what the restore leaves; no price.
  for (const fact of ['for compiled kernels, engine or scheduler features, the model loader and dependency versions;', "and the server's other startup settings (captured batch sizes, chunked-prefill limits, memory fraction, backends, page size, environment).", 'A kernel the file defines compiles in the engine during the turn, so trying one costs a forward turn', 'a change to code compiled into the image, its prebuilt kernel libraries or extensions, needs a build, and its image a cold boot.', "Only the target's graphs are captured again: the draft's keep what its boot captured", "reaches the draft's captured passes only in the final, whose boot runs the file before capturing both", "The file's module code runs in each rank's scheduler process, so it can also change scheduler, batching, sampler or KV-allocation code there", 'Memory it allocates comes out of what the boot left free after sizing the KV pool, and a parameter it adds or removes is refused as one it moves is (below).', "That code's work between two decode passes is in the fast tier's decode period, which runs from one pass's start to the next's", 'The restore puts back a name the file rebinds in a module, but not what it changes inside a value a module holds', "such as an attribute of a class the model does not hold (the scheduler's, for one): that stays in every later job on the engine, the stock nulls' included, until it next boots, unless the file's `teardown()` undoes it."]) expect(skill).toContain(fact)
  for (const gone of ['minutes on a warm pair', 'cheap path']) expect(skill).not.toContain(gone)
  // sonle5/nexus-compiler#722 (the user, 2026-12-16): a failed decode or verify capture rolls back and refuses the candidate, the engine
  // warm; a failed rollback or a prefill capture still stops it. A file's module code is bounded at 60 s. Facts, their intent and cost.
  for (const fact of ['The module code itself must finish within 60 s on every rank (sonle5/nexus-compiler#722): past that, every rank refuses the candidate (`candidate_refused`, "loading the candidate took longer than 60 s") and the engine serves on.', 'A kernel built at its first call compiles during the capture, which that bound does not cover.', 'the file raises when it runs, runs past 60 s, or moves, reshapes, restrides or retypes a parameter', 'A capture of the decode or verify graphs that fails on any rank, such as one of a decode path that is not capture-safe, is rolled back on every rank (sonle5/nexus-compiler#722): the previous forward is put back, the file\'s `teardown()` runs, and the previous forward\'s graphs are captured again.', 'The turn reads `candidate_refused`, its `error` naming each rank whose capture failed and that capture\'s own error (`rank group failed: rank <r>: …`), and the engine stays warm, so such a candidate costs its turn about one more capture rather than the engine.', 'The bound interrupts the file\'s Python code. A native call in it, such as a compile inside a C extension, is interrupted only once it returns to Python, so one that runs on holds the swap until then, or to the control route\'s 600 s, after which the engine is untrusted.', 'or when the failed capture held prefill graphs, which have no safe retry yet.']) expect(skill).toContain(fact)
  for (const gone of ['after the capture, stops the engine']) expect(skill).not.toContain(gone)
  // sonle5/nexus-compiler#723 (the user, 2026-12-16): correctness reads the forward's decode path too, its own decoded continuation against
  // itself teacher-forced, at the regime's copies too and on the slow tier again; conformance's second sentinel is decode-only. Facts.
  for (const fact of ["the forward's own continuation of each reference prompt, decoded, against the same forward teacher-forced on it (`correctness.decode`", "`correctness.regime`, the prompts copied up to the top of the final's regime band and decoding at once", "each within stock's own spread, and `correct` only when every one is", "its `correctness` at full depth against its boot's stock rows", "an `incorrect` there keeps the turn from promotion and banking", "conformance's second sentinel changes only decode and verify steps, so an adapter whose swap leaves the boot's decode graphs serving fails it", 'a swap, the decode window (and a prefill window with `--prefill`), and a restore; its `correctness` is recorded as `not_checked`, never a pass, and it posts no reference requests', "reads stock's rows at full depth for its slow-tier jobs' `correctness`"]) expect(skill).toContain(fact)
  for (const gone of ['the slow tier, if it is promoted.\n']) expect(skill).not.toContain(gone)
  // sonle5/nexus-compiler#821: fast numerical correctness is not checked, never a pass; only a slow-tier full-depth correct read for the
  // actual file and setup can bank, so a fast-only read cannot bank and a slow-only correct read can.
  for (const fact of ['`correctness` (`not_checked` on a fast-tier job, full depth on a slow-tier one)', 'the fast tier records numerical correctness as `not_checked`, never a pass, and posts no reference requests', 'A forward is banked only after a slow-tier job reads it correct at full depth for that file and setup, and its pair\'s quality eval and conformance pass.', 'A fast-only read cannot bank; a slow-only correct read can.']) expect(skill).toContain(fact)
  for (const gone of ['its `correctness` again at full depth, which an `incorrect` there keeps from promotion', 'its `correctness` and a restore']) expect(skill).not.toContain(gone)
  // sonle5/nexus-compiler#722: a forward file may define teardown(), run on every rank before each restore and on a refused swap; one that
  // raises, or a restore that fails after it ran, leaves the engine untrusted. Its intent and its cost, no strategy.
  for (const fact of ['The file may also define `teardown()` (below); a `teardown` that is not callable is refused: "a forward file\'s teardown must be callable".', '`teardown()`, with no arguments, is the file\'s own undo for what the restore does not put back (sonle5/nexus-compiler#722).', 'It exists so that what the file changed stays out of later jobs on the engine: the stock nulls those jobs\' verdicts are read against, and the candidates after it.', 'The adapter calls it on every rank, in the file\'s own namespace, before each restore of the file puts anything back, and when a swap that ran the file is refused', 'A swap the file\'s own code refuses (it raises, leaves no `forward`, or runs past 60 s) counts once the file has defined `teardown()`, which then runs with the file\'s code after the line that failed not run.', 'Its cost is the engine: a `teardown()` that raises on any rank, or a restore that fails after a rank\'s `teardown()` ran, leaves the candidate unable to serve again, so the engine is untrusted (`engine_untrusted`)']) expect(skill).toContain(fact)
  // Subagents have no wait tool: they end their turn and a message wakes them.
  expect(skill).not.toContain('wait_agent')
  expect(skill).toMatch(/compiler-bench zero "\$@".*\n.*--commit "\$FIX" --start-commit "\$START_COMMIT" --inputs "\$ROOT\/inputs.json"/)
  for (const refusal of ['GPU-hour budget is recorded', 'past turn 0']) expect(skill).toContain(refusal)
  expect(skill).toContain('promotion')
  // #127 (sonle5/sglang#26), sonle5/nexus-compiler#643 G32: the facts the order rested on, and no order (l.746-760, l.2582-2587):
  // setup turns take the slot one at a time while forwards run beside them, forwards move to a better setup, and the stacked triple banks before final.
  for (const fact of ['## Order of turns', 'Nothing enforces an order.', 'while one setup turn is measured, a second waits for the slot', 'so builds run meanwhile', 'forwards can run from right after turn 0, beside setup turns', 'So once a better setup banks, forwards move to it', 'the stacked triple of the banked wins']) expect(skill).toContain(fact)
  for (const removed of ['Settle a setup', 'this one gets the most out of the budget', 'run the steps side by side', 'give it forwards on the best setup', 'before chasing throughput', 'before anything else', 'keep exploring launches']) expect(skill).not.toContain(removed)
  for (const gate of ['A turn that fails conformance, quality or a slow-tier correctness read is not banked, however fast it is; the fast tier records numerical correctness as `not_checked`, never a pass.', 'A forward that fails conformance, quality or slow-tier `correctness` is not banked, however fast it is.', 'One within them whose shape the session\'s split does not hold books the session\'s GPUs again where it fits (R20)']) expect(skill).toContain(gate)
  // sonle5/nexus-compiler#643 G32: identical subagents with the one goal and no strategy (l.754-757), enough that no measuring engine waits (l.358-359, l.2611-2614).
  for (const rule of ['enough of them that a measuring engine never waits for a candidate', 'with the session\'s one goal: make the served model as fast as possible on the issue\'s traffic and hardware', 'Give no subagent a strategy, a focus or a kind of turn of its own', '"What a turn costs", "Order of turns", the scope']) expect(skill).toContain(rule)
  // #138 (sonle5/sglang#36): each kind's price, the session's own; split the budget, write forwards, keep subagents for the whole session; recommended, never refused.
  // sonle5/nexus-compiler#643 G32: the prices stay as facts, with no procedure for choosing by them (App. C.2's Cost Model strategy, l.2573-2579).
  for (const removed of ['Price each idea', 'before you choose it', 'Price it after its first turn']) expect(skill).not.toContain(removed)
  for (const text of ['## What a turn costs', 'The kinds of turn differ in cost by as much as a cold boot and a quality eval', 'another session\'s figures don\'t carry over', 'A kind has no price until its first turn', 'spend at most a third of it on setup turns, and keep at least half for forwards', 'Nothing refuses a turn past these shares', '## Writing a forward', 'defines a function named `forward`', '--forward - < candidate.py', 'a subagent is a worker, not one idea']) expect(skill).toContain(text)
  // #127 L12, L13: final detached into final.log, never through cb; a watcher subagent, not a shell job, waits.
  // sonle5/nexus-compiler#731 (the coordinator's ruling of 2026-12-16): #127 L10's "a turn on every free slice" is a directive, so the
  // skill states the idle charge, the booking's growth toward its target and the agent's `cb booking` control as facts and costs.
  for (const rule of ['charged to the budget as idle (Revision 8 §2)', 'subagents queued on one pair leave the other slices idle', 'never in a pipe nobody reads', 'Wait for it with a watcher subagent', 'killed 60 minutes after your turn ends']) expect(skill).toContain(rule)
  for (const fact of ['Turn 0\'s last step books the GPUs for the session\'s turns', 'toward its target: the issue\'s N GPUs, turn 0\'s counted', 'A submit never waits for that', '`booking.waiting`', 'cb booking --root "$ROOT" --target K', 'cb booking --root "$ROOT" --release <GPU>', 'may be claimed by another workload before the target is raised again', '`kept_by_a_rerun`', '`turn0_steps`', 'on every CPU socket that could hold it now (#731)']) expect(skill).toContain(fact)
  for (const removed of ['Keep one turn in flight per free slice', 'give each free slice a turn on another pair']) expect(skill).not.toContain(removed)
  // sonle5/nexus-compiler#738 (the user's approval of 2026-12-16): "start the subagents once" was a directive, so the skill states that
  // subagents can be added or replaced at any time, that a finished one frees its slot and what an idle GPU costs; the paper's mechanism
  // and measured effects (§4.2, Fig. 5, Table 6); what re-running an unchanged candidate measures; and each engine's queue depth, running
  // job, job times and busy share.
  for (const removed of ['Start the subagents once', "Don't tell a subagent to stop"]) expect(skill).not.toContain(removed)
  for (const fact of ['You can start, add or replace subagents at any time', 'one that has finished no longer counts, so its slot takes the next `subagent` call', 'A booked GPU that no turn uses costs the budget 1 GPU-h per hour', 'a subagent knows only the names it was told', 'In the paper (§4.2), parallel agents keep the GPUs busy', "the agents see each tier's queue depth and job completion times and load-balance among themselves", '52.7–57.0% of their time waiting', 're-sending the same code to re-check a marginal result (Table 6)', 'improved optimization speed 2.3× (§4.2, Fig. 5)', '4.7× faster than low-frequency (Fig. 5c)', 'reached 6.2× over stock after 10 trials, against 4.9× for agents each given an expert strategy (Fig. 5b)', 'Submitting an unchanged candidate again measures it again at the same noise per job (`spread_pct`)', 'its earlier jobs join the new verdict (`candidate_jobs`)', 'once the engine boots again, they no longer count', "`engines`, in `cb status` and each turn's feedback (sonle5/nexus-compiler#738; feature `engine_load`)", 'whether a submit holds it now (`held`', '(`running`: its `requester`, its `candidate` sha256 and its `seconds` so far; null when it runs none)', "(`job_times`: each one's `finished_at`, `seconds`, `requester` and `cause`)", '(`busy`: the `pct` of the last hour', 'where the broker cannot be read, `engines` says why instead', '`engine serve` for a null']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#738's follow-up from sonle5/sglang#51: every turn's queue.depth read 0 while submits waited for their pair's
  // lock, and queue_depth left out the turn holding it; each pair's line of submits, served in the order they came, as facts.
  for (const removed of ["(`queue_depth`; a pair's engines share one line, as its submits take turns)", '`queue` (depth, tiers']) expect(skill).not.toContain(removed)
  for (const fact of ["`line`, in each turn's feedback, and `lines`, in `cb status` (sonle5/nexus-compiler#738; feature `pair_line`)", "at the median wall seconds of the pair's last 5 turns of that kind", 'in the order they came, which is the order they take its engines', '`wait_seconds`, how long a forward sent now would wait', "A turn's `line` gives its own locks as free, as it returns", 'so `queue` counts none of these waits', 'submits to the same pair take turns, in the order they came (feature `pair_line`)', "and each pair's line of submits (`lines`; feature `pair_line`)"]) expect(skill).toContain(fact)
  // sonle5/sglang#48 at 14:57Z ("All three workers have stopped with 10.05 of 160 GPU-h spent", image work "for a later session"): the
  // session ends only at its budget's end or final --ended, every subagent spends the one budget, and an image change is this
  // session's turn, with its costs; no rule to try one.
  for (const fact of ['Subagents stopping does not end the session (Budget and the end)', 'The session ends only so: when its budget is spent, or when you run `final --ended`', "Every subagent's turns spend that one budget, and so do the booked GPUs no turn uses", 'a subagent that stops, or every one of them, ends nothing', 'An image change is a turn of this session like a launch change or a forward (R17)', 'It costs the build, on the builder, while the booked GPUs no turn uses are charged as idle', "the slot's own baseline band: turn 0's launch booted with its nulls on the slot until the band holds 3 boots"]) expect(skill).toContain(fact)
  expect(skill).not.toContain('later session')
  // The user's ruling (c) of 2026-12-16 on #138's early-stop rule: replaced by facts. The paper's loop runs until its budget is
  // exhausted (§4.1), final --ended records why the session ended before then, and a resubmit pools on the same engine and boot. No
  // rule decides when to stop.
  for (const removed of ['Stop early only once one of these holds', 'forwards on the best setup have stopped gaining', '"No idea left" includes forwards', "doesn't end an idea", 'The reason says how much of the budget is left', 'the stopping rule from', 'until it has priced every idea it has']) expect(skill).not.toContain(removed)
  for (const fact of ['TKCC "perpetually loops until a given budget is exhausted" (§4.1), then runs its full verification suite', '`final --ended "<one-line reason>"` runs the final before the budget is spent, which ends the session then', 'its record keeps the reason (`S2.ended`) beside the budget (`S2.budget`) and the GPU-hours spent (`S2.gpu_hours`)', 'A turn that was disturbed or failed records it', 'on the same engine and boot, the earlier jobs that read a window join the new verdict (`candidate_jobs`)', 'It runs turns, setup or forward, on the session\'s one budget (Budget and the end)']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#738 C1 and D2 (the coordinator's approval of 2026-12-16): the agent may boot another fast-tier engine of a
  // pair on a free CPU socket, with its costs; a forward takes whichever engine of its pair is free; a forward's feedback names the
  // earlier turns of its setup that measured its bytes and whether their jobs pool. Facts and costs, no rule for when.
  for (const fact of ['A pair can run more than one fast-tier engine (sonle5/nexus-compiler#738; feature `new_engine`)', '`cb submit … --forward … --new-engine` boots another fast-tier engine', 'on GPUs of the booking that no engine of ours holds, on a CPU socket where none of ours runs first, else beside one (feature `measuring_lock`)', 'a forward takes whichever of its pair\'s fast-tier engines is free first', 'takes the pair\'s lock when it runs the pair\'s slow tier, a profile or a fence check, and waits while another turn holds it', '`error: --new-engine: the booking\'s free GPUs do not hold the launch\'s N GPUs; the booking\'s sockets: …`', '`error: --new-engine needs --forward: a turn without one runs only the slow tier`', 'no GPU-hours beyond the booking\'s, as its GPUs are booked and charged as idle while no turn uses them', 'about 15 minutes in sonle5/sglang#48', 'a pause in every window of ours on its node while it boots, since a boot holds its node until READY', 'on a CPU socket another engine of ours uses, the turns their windows take there (Waiting, above)', 'each earlier turn of its setup (digest and launch) that measured the same bytes on the fast tier', '(`repeats`: its `turn`, and `pooled`, true where it ran on the same engine and boot', '(sonle5/nexus-compiler#738; feature `candidate_repeats`)']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#635, and #773 (the user's ruling of 2026-12-18: one measuring window per socket at a time): a window holds its
  // GPUs' CPU socket, so windows on one socket take turns; a scored job's own work runs beside another engine's window; each job's wait
  // and what it costs are facts, with no rule for where to place an engine.
  for (const text of ['A window also holds its GPUs\' CPU socket until it drains', 'engines of ours on one socket take turns measuring', 'A scored job\'s own swap, probe, agreement check and restore run beside another engine\'s window and never void it (sonle5/nexus-compiler#635, #773; feature `measuring_lock`)', 'Each job\'s `gate_wait_seconds` in its engine\'s recent jobs (`engines[].job_times`, in each turn\'s feedback and in `cb status`)', 'A wait is wall time on its turn, its engine\'s GPUs charged to the turn meanwhile', 'pairs whose GPUs share a socket measure one at a time']) expect(skill).toContain(text)
  for (const removed of ['one measuring engine per socket', 'half of a 4-GPU socket', 'and they wait for it (sonle5/nexus-compiler#635)']) expect(skill).not.toContain(removed)
  // sonle5/nexus-compiler#635 C: a void window runs again, and not_isolated is the platform's, so the agent submits again or reruns turn 0.
  for (const text of ['`not_isolated` (in `not_banked`', 'waits until the socket\'s other GPUs read quiet for 30 s', 'as does a socket still busy when those 10 minutes run out', 'or a booking with too little time left for its next step (below)', 'It is the platform\'s, not your candidate\'s', 'is not banked, so submit it again', 'did not run isolated on their CPU socket …`, `error: its socket still read busy (…) when its 600 s of waiting ran out …` or `error: no busy reading for 60 s …` failed for the same reason: rerun it with the rerun command above, on this cluster or on another (Clusters, below)', '`isolation` says `isolation unverified: the runner reads no busy`: the window was judged only against our own engines\' work on its socket']) expect(skill).toContain(text)
  // sonle5/nexus-compiler#716: a window starts only on a socket where no other workload's GPU reads busy, waiting as a void window does; turn 0's reproduction and measure book off loaded sockets; a node's GPU layout that drifts from its record fails loud.
  for (const text of ['A window also starts only on a socket where no other workload\'s GPU reads busy', 'it first waits the same way, that wait counting in the job\'s 10 minutes', 'fails the job before the window runs, with no void window (sonle5/nexus-compiler#716)', 'Turn 0\'s reproduction and its measure book their GPUs\' whole CPU socket or sockets, those free soonest where no other workload claims a GPU', 'counts as one socket there (sonle5/nexus-compiler#716, #720)', 'the cluster\'s record of that node\'s GPU layout no longer matches the node (sonle5/nexus-compiler#716)']) expect(skill).toContain(text)
  // sonle5/nexus-compiler#720: turn 0's steps that time throughput hold their GPUs' whole CPU socket and wait for one free of claims; other workloads' claims and load are never a fault, so their not-isolated errors are the agent's to rerun, and the outside-the-commit stop names cluster and platform setup errors only.
  for (const text of ['Turn 0 may wait for GPUs, from minutes to hours, before a step that times throughput: its reproduction with InferenceX\'s replay after it, its measure, and a reused lock\'s confirmation (sonle5/nexus-compiler#720)', 'Each step holds its GPUs\' whole CPU socket or sockets, so no other workload\'s load lands beside the windows that time the baseline, its noise floor and the measure', '`[booking] waiting for GPUs another workload claims, each claimed so far: <node>/<GPU> <N> min, … (#635)`, with `at least` before the minutes where the node does not say when the claim began, and nothing is booked or spent', 'A turn 0 that waits for GPUs another workload claims (below) is not gone: its pid reads alive and zero.log gains its `[booking]` lines, and that wait is not a fault.', '`error: 3 windows in a row did not run isolated on their CPU socket, the last with …`, each ending `: the platform\'s, not the candidate\'s (#635)`', 'That wait is not a fault: turn 0 is neither done nor failed, so keep waiting.', '`cb status` reads them `ours` while turn 0 holds them', 'so a launch on half a socket\'s GPUs about doubles turn 0\'s GPU time: outside the budget on the session\'s first turn 0, against it on any other (Clusters, below). The wait costs time and no GPU time.', '`error: the booking needs N GPUs …; the nodes hold <node>: M GPUs (#720)`', 'Another workload\'s claims and load are the normal state of shared nodes, never a fault (sonle5/nexus-compiler#720)', '`error: its booking holds … s, short of the … s its next step needs …`', 'rerun turn 0 (the rerun, below), on this cluster or on another connected cluster (Clusters, below)', 'Never report blocked for them, and never wait for a person to free or reserve GPUs.', 'A fault outside the commit, a cluster or platform setup error (a node or its record, the builder, the pod)', 'Other workloads\' claims and load are not such faults.', 'They never stop you and never go to a person: rerun as above.', 'waiting while every socket that could hold them has one', 'It charges its whole held socket to the budget, the idle GPUs included, so a 2-GPU launch on a 4-GPU socket charges about twice its own GPUs\' time (sonle5/nexus-compiler#720).']) expect(skill).toContain(text)
  expect(skill).not.toContain('A fault outside the commit (the cluster, the builder, the pod)')
  // sonle5/nexus-compiler#717: a restatement from a refusal proves the published launch's refusal in its own image in the same run; a golden step that failed before any GPU was booked is measured again.
  for (const text of ['it checks the published launch in that image first, in the same run, as a run without `--launch` does (sonle5/nexus-compiler#717)', '`error: the published launch is not refused in image …: rerun zero without --launch`', 'is not kept: the next turn 0 run measures again (sonle5/nexus-compiler#717)']) expect(skill).toContain(text)
  for (const removed of ['`--launch-source refusal` needs the refusal file']) expect(skill).not.toContain(removed)
  // sonle5/nexus-compiler#695: a fast-tier engine beside another workload's load moves once a turn to a quiet slice of the booking, at the cost of a boot.
  for (const fact of ['A fast-tier job that fails `not_isolated` while another workload\'s GPU on that socket reads busy moves the pair\'s fast-tier engine, once a turn', 'when the booking holds that boot and the rest of the turn', 'from that boot\'s own nulls', 'the feedback\'s `moved` names the `job` that failed', '(`from`) and took (`to`)', 'the busy GPUs beside it (`loaded`)', 'The move costs the turn that boot, its nulls and its fast-tier job or jobs again']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#699: a stretch with no fresh busy reading voids a window only when it is not bridged.
  for (const text of ['or with a stretch of no fresh busy reading to judge it by (sonle5/nexus-compiler#635) that is not bridged', 'one is bridged on a socket whose every GPU the session books for the whole window', 'or when the fresh readings on its two sides are at most 15 s apart and read no other workload\'s GPU there busy (#699)']) expect(skill).toContain(text)
  // sonle5/nexus-compiler#664, #597: no step of ours runs past its booking; one the booking cannot hold for its planned time does not start, one that runs past its end is stopped there, and either is the platform's.
  for (const text of ['`not_isolated: engine \'…\' stops: its booking holds … s, short of the … s its next step needs` (in `not_banked`)', 'A step starts only while the booking holds its planned time, this session\'s expected time for it times a margin, then the engine\'s stop and 10 s more', 'A step that runs past the booking\'s end is stopped there: `not_isolated: engine \'…\' stops: its booking holds … s, its pod stopped at its deadline`, never `engine_crash`. Either is the platform\'s, not your candidate\'s', '`engine_crash`: the engine died, unless its booking\'s end stopped it (`not_isolated`, above), or the adapter stopped it', 'a job whose next step the booking cannot hold fails, and one it cannot claim stays queued; either way that engine stops', 'on the session\'s booking your next submit books again (R20) once no other submit runs', 'Turn 0 and the final stop instead: a step their booking cannot hold does not start, everything they started stops and their booking is released', 'A final that stopped so names the shortfall in `S6.failed`']) expect(skill).toContain(text)
  // sonle5/nexus-compiler#635, #690: while another workload claims a GPU on turn 0's socket, the final books a free set of their shape on another socket, and waits, naming the claims each minute, only while there is none.
  for (const text of ['While another workload claims one of them, it books instead as many GPUs on another CPU socket where no workload claims one, the set free soonest, with the rest of that socket, in place of turn 0\'s below', 'it waits only while there is none, or while turn 0\'s GPUs span sockets', 'final.log says each minute which GPUs are claimed and for how long', 'That wait is not a fault: keep waiting.']) expect(skill).toContain(text)
  expect(skill).not.toContain('the rest of their CPU socket, and while another workload claims one of them it waits')
  // sonle5/nexus-compiler#874: nothing is held for the final before it runs; `final_plan` says what one takes.
  expect(skill).toContain('With blocks, no GPU is held for it before it runs.')
  expect(skill).not.toMatch(/reserved for the final|final's reservation|final_from|final_reservation/)
  // sonle5/nexus-compiler#690 ("Confirm, else re-measure"): on another set the final confirms turn 0's launch there against the lock's slow nulls, else scores the baseline there, and S6 judges against it.
  for (const text of ['On another set (`S6.placement.set`), the final first boots turn 0\'s image and launch there with their slow-tier nulls, on each place of turn 0\'s shape that the triple\'s GPUs cover', 'reads those nulls against the lock\'s, which ran on turn 0\'s GPUs, in R23\'s two-sample band: within it on every place, `S6.score` is judged against turn 0\'s baseline; otherwise turn 0\'s launch is also scored there, R23\'s repeats, and `S6.score` is judged against those', '`S6.baseline` gives the set, the path (`confirmed` or `re-measured`), each confirmation and those runs, and is null on turn 0\'s GPUs', 'Those boots are in the final\'s own GPU time (`S2.per_kind.final`)']) expect(skill).toContain(text)
  // The whole final block runs as copied: its flags go after --root "$ROOT", never as bracketed placeholders on the command line.
  expect(skill).toMatch(/compiler-bench final "\$@" >final\.log 2>&1 <\/dev\/null & echo \$! >pid; }' sh "\$ROOT" \\\n  --root "\$ROOT"\n```/)
  // #127 L21: turn 0 and final, each detached, record their pid in one file, and the watcher reports either one that died writing neither line (no pgrep in the pod).
  // Turn 0 runs so from the agent's start and from its rerun (sonle5/nexus-compiler#757).
  expect(skill.match(/compiler-bench zero "\$@" >zero\.log 2>&1 <\/dev\/null & echo \$! >pid; }'/g)).toHaveLength(2)
  for (const rule of [`pod sh -c 'grep -qs compiler-bench "/proc/$(cat "$1")/cmdline" || echo gone' sh "$ROOT/pid"`, 'If turn 0 itself is killed (out of memory, a pod restart), it writes neither', 'before each read', 'while turn 0 is neither done nor failed', 'That is a fault outside the commit (below)', 'The block below records its pid in the same `$ROOT/pid`, so the watcher runs the same check', 'a `gone` while final is neither done nor failed is a fault outside the commit, as in turn 0']) expect(skill).toContain(rule)
  expect(skill).not.toContain('cb final')
  // The spend final records is the proxy's, which the wake check writes while the Ticket runs, so the agent does nothing for it (sonle5/nexus-compiler#869).
  expect(skill).not.toContain('token_spend')
  expect(skill).toContain('the tokens used (its `S2.tokens`, as of `S2.tokens_as_of`)')
  // #127 L11 (sonle5/nexus-compiler#595, R17): engines are per (setup image, launch command) pair; a forward hot-reloads its pair's
  // fast engine or restarts to boot it; a setup turn boots one engine; a new launch boots beside its digest's engines.
  for (const rule of ['Each (setup image, launch command) pair has its own engines', 'a hot reload into the warm fast-tier engine of its pair', 'When the pair has none, the forward is a restart that boots it first', 'boots one engine, the launch at full depth', 'submits to the same pair take turns', 'how many pairs run at once', 'rather than restarting them (sonle5/nexus-compiler#595)']) expect(skill).toContain(rule)
  for (const removed of ['Keep one launch per digest', 'how many digests run at once', 'pays a cold boot and is scored only by the slow tier', 'a turn on another digest']) expect(skill).not.toContain(removed)
  // #127 L22: a turn's cost is its own; the session's spend, idle included, is read from cost.json, and the final comment's from S2.
  for (const read of ["`cost` is this turn's own GPU time, not the session's", '`idle_gpu_hours` plus every kind\'s `gpu_hours` but the session\'s first turn 0\'s (`zero_failed`, `zero_golden`; see Clusters)', 'pod cat "$ROOT/session/cost.json"', '(its `S2.gpu_hours`)']) expect(skill).toContain(read)
  expect(skill).not.toContain('`cost` is what the session has spent')
  // #127 L17 (sonle5/nexus-compiler#603, #599 C): the change's own tests run through cb test, on CPU and with no --root; test/ is
  // the commit's only when its Containerfile copies it (#605); a test that cannot run there is reported as not run.
  for (const rule of ['`cb test --digest "$DIGEST" <path>...`, pytest\'s own options after `--`', 'every compiler-bench command but `test`, which takes none', '`test/` is too when its `compiler_adapter/Containerfile` copies it (`COPY test test`), else the base image\'s', 'Tests that need a GPU can\'t run there', 'name each one that did not run as not run', 'never say a test passed that you did not run']) expect(skill).toContain(rule)
  expect(skill).not.toContain('can\'t run yet')
  const outside = skill.replace('Keep no task board, shared notes file or other shared record; the messages are the whole coordination.', '')
  expect(outside).not.toMatch(/ask a person|notes\.md|task board/i)
  expect(JSON.stringify(json('policy.json'))).toContain('compiler-bench zero, build, submit and final')
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('compiler-bench zero|build|submit|final')
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('nexus_compiler compiler-bench test --help')
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('How many subagents run at once is set by DSH\'s `maxActiveSubagents` (default 8), per subagent tree; the lead consumes no slot.')
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('a line ending with ` [sender=<id>]` goes instead to that subagent, resuming it with its history')
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('Resuming a finished subagent takes one of the 8 active subagent slots; when all 8 are in use, DSH refuses the resume and the line goes to the lead')
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('At handoff it does not look: the cursor stays, and the first look once the person\'s message arrives sends everything since, writers\' lines included')
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('The check looks also while an Input waits for the lead, or while the lead\'s turn waits for its model provider')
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

/** The Ticket's marker as prepare.sh writes it (sonle5/dsh-superagent-prototype#276) and, with `recorded`, the agent adds the cluster it started turn 0 on. */
let prepared: string | undefined
const ticketMarker = (recorded: boolean): string => JSON.stringify({ ...JSON.parse(prepared ??= runPrepare(issue('2.5')).marker) as object,
  ...recorded ? { cluster: 'ric1-rd', context: 'ric1-rd/sc', namespace: 'sc' } : {} })

/**
 * Runs finish.sh once a Ticket ended, with stub `gh`, `kubectl`, `setsid` and `sleep` and the real `perl`, against a local pod
 * session root: `final` is a record final already wrote, `busy` how many looks see the agent's final still running before it
 * writes AGENT_RECORD, or with `agentFails` ends with an `error:` message in final.log and no record, `down` how many kubectl
 * calls fail first, `fails` makes the final finish.sh starts end with an `error:` message and no record, and `comments` the
 * bodies of the issue's comments so far, `spend` the Ticket meter's spend the deployment passes, and `snapshot` a spend file
 * the wake check wrote before. The waiter outlives the command, so `log`, `comment`, `waiter` and `spendAtFinal`, the spend file
 * the final finish.sh started found, read what it did so far, unless `wait` makes the command wait for it. Without `recorded`, the
 * marker is prepare's alone: the agent recorded no cluster, since it started no turn 0 (sonle5/nexus-compiler#757).
 */
const RECORD = '{"rule": "RULES.md R19 S1-S6, written by compiler-bench final", "S6": {"passed": true}}'
const AGENT_RECORD = '{"rule": "RULES.md R19 S1-S6, written by compiler-bench final", "S6": {"passed": false}}'
function runFinish({ final = undefined as string | undefined, busy = 0, agentFails = false, down = 0, fails = false, marker = true, recorded = true, comments = '',
  wait = false, spend = undefined as string | undefined, snapshot = undefined as string | undefined } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'supercompiler-finish-'))
  const bin = join(root, 'bin'), ticket = join(root, 'work', 'tune-1'), log = join(root, 'log'), pod = join(root, 'pod')
  mkdirSync(bin); mkdirSync(ticket, { recursive: true }); mkdirSync(join(pod, 'session'), { recursive: true })
  if (marker) writeFileSync(join(ticket, '.compiler-bench.json'), ticketMarker(recorded))
  if (final !== undefined) writeFileSync(join(pod, 'session', 'final.json'), final)
  if (snapshot !== undefined) writeFileSync(join(pod, 'session', 'token_spend.json'), snapshot)
  writeFileSync(join(root, 'busy'), String(busy)); writeFileSync(join(root, 'down'), String(down))
  if (busy && !agentFails) writeFileSync(join(root, 'agent'), '')
  if (agentFails) writeFileSync(join(pod, 'final.log'), 'error: the agent\'s final failed\n')
  writeFileSync(join(root, 'comments'), comments)
  const stub = (name: string, script: string) => { writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${script}\n`); chmodSync(join(bin, name), 0o755) }
  // A comment appears whole, as on GitHub, so a test that waits for it reads all of it.
  stub('gh', `if [ "$1" = api ]; then cat "${join(root, 'comments')}"; else cat > "${root}/part" && mv "${root}/part" "${join(root, 'comment')}"; fi`)
  stub('sleep', '')
  // The pod runs each script on the local session root and waits for what it started, which a real pod runs on. While `busy`
  // looks remain, a look sees the agent's final running; the look after them finds the agent's record, if it wrote one.
  stub('kubectl', `d=$(cat "${join(root, 'down')}"); if [ "$d" -gt 0 ]; then echo $((d - 1)) >"${join(root, 'down')}"; echo "Unable to connect to the server" >&2; exit 1; fi
shift 8; script=$3; shift 5
case $script in *"echo running"*)
  n=$(cat "${join(root, 'busy')}"); if [ "$n" -gt 0 ]; then echo $((n - 1)) >"${join(root, 'busy')}"; echo running; exit 0; fi
  if [ -e "${join(root, 'agent')}" ]; then rm "${join(root, 'agent')}"; printf %s '${AGENT_RECORD}' >"${pod}/session/final.json"; fi;;
esac
sh -c "$script; wait" sh "${pod}" "$@"`)
  // The final finish.sh starts, in the pod's session root: its record, or an error: line in final.log and no record. It keeps
  // the spend file it found at its start, which final reads once.
  stub('setsid', `[ ! -e session/token_spend.json ] || cp session/token_spend.json "${join(root, 'spend-at-final')}"
${fails ? 'echo "error: the final suite failed"' : `printf %s '${RECORD}' >session/final.json`}`)
  const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : ''
  const env = { PATH: `${bin}:/usr/bin:/bin:/sbin`, HOME: root, DSH_SUPERAGENT_DIR: ticket, DSH_SUPERAGENT_NAME: 'tune-1', DSH_SUPERAGENT_TICKET: 't1',
    DSH_SUPERAGENT_GITHUB_NUMBER: '7', DSH_SUPERAGENT_GITHUB_REPOSITORY: 'sonle5/sglang', ...spend === undefined ? {} : { DSH_SUPERAGENT_TOKEN_SPEND: spend } }
  let ran: { status: number; output: string }
  try {
    ran = { status: 0, output: execFileSync('sh', ['-c', wait ? `${finish}\nwait` : finish], { cwd: join(root, 'work'), encoding: 'utf8', stdio: 'pipe', env }) }
  } catch (error) {
    const failed = error as { status: number; stderr: string }
    ran = { status: failed.status, output: failed.stderr }
  }
  return { ...ran, pod, log: () => read(log), comment: () => read(join(root, 'comment')),
    waiter: () => read(join(root, '.local', 'state', 'supercompiler', 'tune-1.finish.log')), spendAtFinal: () => read(join(root, 'spend-at-final')) }
}

/** The Ticket meter's spend as the deployment reads it: so far, while the key stays, and in all, once the Ticket ended. */
const SO_FAR = '{"ticket":"0123456789abcdef0123456789abcdef","state":"active","inputTokens":1001,"outputTokens":44,"requests":2,'
  + '"limit":{"inputTokens":40000000,"outputTokens":2000001},"asOf":"2026-12-11T04:58:31Z"}'
const TICKET_END = '{"ticket":"0123456789abcdef0123456789abcdef","state":"revoked","inputTokens":1234,"outputTokens":56,"requests":3,'
  + '"limit":{"inputTokens":40000000,"outputTokens":2000001},"asOf":"2026-12-11T05:07:09Z"}'

it('finish writes the Ticket meter\'s spend where final reads it before the final it runs starts, over the agent\'s, and none without one', { timeout: 30_000 }, async () => {
  const run = runFinish({ spend: TICKET_END, snapshot: SO_FAR })
  await vi.waitFor(() => expect(run.comment()).not.toBe(''), { timeout: 20_000 })
  // final found the Ticket's whole spend in place at its start, as the deployment read it, not the agent's earlier one.
  expect(run.spendAtFinal()).toBe(TICKET_END)
  expect(readFileSync(join(run.pod, 'session', 'token_spend.json'), 'utf8')).toBe(TICKET_END)
  const none = runFinish()
  await vi.waitFor(() => expect(none.comment()).not.toBe(''), { timeout: 20_000 })
  expect(none.spendAtFinal()).toBe('')
  expect(existsSync(join(none.pod, 'session', 'token_spend.json'))).toBe(false)
  // With no spend from the deployment, final reads the agent's earlier one, whose asOf the record keeps.
  const earlier = runFinish({ snapshot: SO_FAR })
  await vi.waitFor(() => expect(earlier.comment()).not.toBe(''), { timeout: 20_000 })
  expect(earlier.spendAtFinal()).toBe(SO_FAR)
})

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
  since = undefined as string | undefined, spend = undefined as string | undefined, marker = true, sessionId = 'session-1' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'supercompiler-bench-'))
  const directory = join(root, 'work', 'tune-1'), temp = join(root, 'tmp'), log = join(root, 'log'), index = join(root, 'clusters.json')
  mkdirSync(directory, { recursive: true }); mkdirSync(temp)
  if (marker) writeFileSync(join(directory, '.compiler-bench.json'), JSON.stringify({ root: '/data/sc-run/supercompiler/tune-1', issue: 7,
    ...recorded ? { cluster: recorded.name, context: recorded.context, namespace: recorded.namespace } : {} }))
  writeFileSync(index, JSON.stringify(clusters))
  writeFileSync(join(root, 'pods'), `case "$*" in\n${clusters.map(({ name, context }) =>
    `*"--context ${context} "*)\n${pods[name] ?? 'echo "unexpected call" >&2; exit 9'}\n;;`).join('\n')}\nesac\n`)
  for (const script of [bench, wake]) expect(script.split('"$LIMIT" 60 ')).toHaveLength(2)
  const run = spawnSync('sh', ['-c', (since === undefined ? bench : wake).replace('"$LIMIT" 60 ', `"$LIMIT" ${limit} `), 'compiler-bench', ...args], { cwd: root, encoding: 'utf8', input,
    env: { PATH: `${POD_BIN}:/usr/bin:/bin:/sbin`, HOME: root, TMPDIR: temp, LOG: log, PODS: join(root, 'pods'), DSH_SUPERAGENT_KUBECONFIG: '/kube/clusters',
      DSH_SUPERAGENT_CLUSTERS: index, ...ticket ? { DSH_SUPERAGENT_DIR: directory } : {}, ...since === undefined ? {} : { DSH_SUPERAGENT_WAKE_SINCE: since },
      ...spend === undefined ? {} : { DSH_SUPERAGENT_TOKEN_SPEND: spend }, DSH_SESSION_ID: sessionId } })
  expect(readdirSync(temp)).toEqual([])
  return { status: run.status, output: run.stdout, error: run.stderr, calls: existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n').sort() : [] }
}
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
  // Before turn 0 no cluster is recorded and no budget is; an overspent pool has less than nothing left.
  const before = runBench(['view'], { clusters: RIC, recorded: null, pods: { 'ric2-rd': prints(NO_SESSION), 'ric1-rd': prints(page(0.4, null)), 'ric3-rd': prints(NO_SESSION) } })
  expect(before.calls).toEqual(RIC.map(viewed).sort())
  expect(before.output.split('\n').slice(0, 2)).toEqual([
    'Budget pool: 0.4 GPU-hours spent, the budget not recorded; by cluster: ric2-rd no session, ric1-rd 0.4, ric3-rd no session. A page\'s own budget line counts its cluster alone.',
    'No turn 0 was started: a command runs on the cluster that `compiler-bench --cluster NAME COMMAND` names.'])
  const over = runBench(['view'], { clusters: RIC.slice(0, 2), recorded: RIC[0]!, pods: { 'ric2-rd': prints(page(100)), 'ric1-rd': prints(page(61.5)) } })
  expect(over.output).toMatch(/^Budget pool: 161\.5 of 160 GPU-hours spent, -1\.5 left; by cluster: ric2-rd 100\.0, ric1-rd 61\.5\. /)
  // Each cluster's turn 0 records the budget it was started with, so one started with another is told, not added up.
  const two = runBench(['view'], { clusters: RIC.slice(0, 2), recorded: RIC[0]!, pods: { 'ric2-rd': prints(page(48.1)), 'ric1-rd': prints(page(11.2, 120)) } })
  expect(two.output).toMatch(/^Budget pool: 59\.3 GPU-hours spent, the pages name budgets of 160 and 120; by cluster: /)
  // One cluster by name: its page alone, as the compiler prints it.
  const one = runBench(['--cluster', 'ric1-rd', 'view'], { clusters: RIC, pods: { 'ric1-rd': prints(page(11.2)) } })
  expect([one.output, one.calls.length]).toEqual([page(11.2), 1])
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

it('compiler-bench submit gives the pod the calling agent id and returns when its run starts (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'supercompiler-submit-')), bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'python3'), `#!/bin/sh\nprintf '%s|%s|%s\\n' "\${NEXUS_COMPILER_SENDER-<unset>}" "\${NEXUS_COMPILER_NO_FOLLOW-}" "$*" >> "${root}/asked"\ncat\n`, { mode: 0o755 })
  const pod = `while [ "$1" != -- ]; do shift; done; shift; PATH="${bin}:$PATH" exec "$@"`
  const run = runBench(['submit', '--on', 'node-a/0', '--forward', '-', '--description', 'two words'], { clusters: RIC, recorded: RIC[0]!, pods: { 'ric2-rd': pod }, input: 'def forward', sessionId: 'session-7f' })
  expect(run).toMatchObject({ status: 0, error: '', output: 'def forward' })
  const anonymous = runBench(['submit'], { clusters: RIC, recorded: RIC[0]!, pods: { 'ric2-rd': pod }, sessionId: '' })
  expect(anonymous).toMatchObject({ status: 0, error: '', output: '' })
  expect(readFileSync(join(root, 'asked'), 'utf8')).toBe('session-7f|1|-m nexus_compiler compiler-bench submit --root /data/sc-run/supercompiler/tune-1 --on node-a/0 --forward - --description two words\n'
    + '<unset>|1|-m nexus_compiler compiler-bench submit --root /data/sc-run/supercompiler/tune-1\n')
})

it('the skill\'s cb passes the calling agent id and no-follow on submit, and leaves other commands as they were (sonle5/nexus-compiler#874)', { timeout: 30_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'supercompiler-cb-')), bin = join(root, 'bin'), ticket = join(root, 'ticket')
  const asked = join(root, 'asked'), calls = join(root, 'calls')
  mkdirSync(bin); mkdirSync(ticket)
  writeFileSync(join(ticket, '.compiler-bench.json'), JSON.stringify({ root: '/data/sc-run/supercompiler/tune-1', context: 'ric1-rd', namespace: 'sc' }))
  writeFileSync(join(bin, 'kubectl'), `#!/bin/sh\necho "kubectl $*" >> "${calls}"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'python3'), `#!/bin/sh\nprintf '%s|%s|%s\\n' "\${NEXUS_COMPILER_SENDER-<unset>}" "\${NEXUS_COMPILER_NO_FOLLOW-<unset>}" "$*" >> "${asked}"\n`, { mode: 0o755 })
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8'), at = skill.indexOf('```sh\n') + 6
  const run = (script: string, env: Record<string, string> = {}) => spawnSync('sh', ['-c', `${skill.slice(at, skill.indexOf('```', at))}\n${script}`], { encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin:/sbin`, HOME: root, DSH_SUPERAGENT_DIR: ticket, ...env } })
  expect(run('cb submit --root "$ROOT" --on node-a/0 --forward -', { DSH_SESSION_ID: 'session-7f' })).toMatchObject({ status: 0, stderr: '' })
  expect(run('cb submit --root "$ROOT"')).toMatchObject({ status: 0, stderr: '' })
  expect(run('cb status --root "$ROOT"')).toMatchObject({ status: 0, stderr: '' })
  expect(readFileSync(asked, 'utf8')).toBe('session-7f|1|-m nexus_compiler compiler-bench submit --root /data/sc-run/supercompiler/tune-1 --on node-a/0 --forward -\n'
    + '<unset>|1|-m nexus_compiler compiler-bench submit --root /data/sc-run/supercompiler/tune-1\n'
    + '<unset>|<unset>|-m nexus_compiler compiler-bench status --root /data/sc-run/supercompiler/tune-1\n')
  expect(readFileSync(calls, 'utf8')).toContain('--context ric1-rd -n sc nexus-compiler -- sh -c ')
})

it('compiler-bench says what it needs, and calls no pod, when no cluster is recorded, the name is unknown or the shell is no Ticket\'s (sonle5/nexus-compiler#869)', { timeout: 30_000 }, () => {
  const refused = (args: string[], options: Parameters<typeof runBench>[1] = {}) => { const { status, output, error, calls } = runBench(args, { clusters: RIC, ...options }); return [status, output, error, calls] }
  expect(refused(['status'], { recorded: null })).toEqual([2, '', 'compiler-bench: no turn 0 was started, so name a cluster: compiler-bench --cluster NAME status, NAME one of ric2-rd, ric1-rd, ric3-rd\n', []])
  expect(refused(['--cluster', 'ric9-rd', 'status'])).toEqual([2, '', 'compiler-bench: no cluster is named ric9-rd; there are ric2-rd, ric1-rd, ric3-rd\n', []])
  const usage = 'compiler-bench: usage: compiler-bench [--cluster NAME] COMMAND [ARGUMENT...]\n'
  for (const args of [[], ['--cluster'], ['--cluster', 'ric1-rd']]) expect(refused(args)).toEqual([2, '', usage, []])
  expect(refused(['view'], { ticket: false })).toEqual([2, '', 'compiler-bench: no .compiler-bench.json: this shell is of no Ticket with a session\n', []])
})

/** How the wake check asks a cluster: with the script it runs in the pod (`IN_POD`), the session root, the Ticket's spend, none here, and what `changes` takes. */
const IN_POD = execFileSync('sh', ['-c', `${/^POD=[^]*?[^\\]$/m.exec(wake)?.[0] ?? 'POD='}\nprintf %s "$POD"`], { encoding: 'utf8' })
const asked = ({ context, namespace }: Cluster, since?: string) => `/kube/clusters: kubectl exec --context ${context} -n ${namespace} nexus-compiler -- sh -c ${IN_POD} sh `
  + `/data/sc-run/supercompiler/tune-1  --root /data/sc-run/supercompiler/tune-1${since === undefined ? '' : ` --since ${since}`}`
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
  expect(readFileSync(join(pods, 'asked'), 'utf8')).toBe('low -m nexus_compiler compiler-bench changes --root /data/sc-run/supercompiler/tune-1\n'.repeat(3))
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

/**
 * The skill's turn 0 start (sonle5/nexus-compiler#757, #758), run exactly as the skill writes it, on cluster `name` of the index, with
 * its inputs in the marker (`inputs`) and `FIRST` and `LOCK` set or left unset, as the skill says.
 */
function startTurn0(name: string, { first = false, lock = undefined as string | undefined } = {}): string {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8'), at = skill.indexOf('eval "$(jq -r --arg name "$NAME"')
  expect(at).toBeGreaterThan(0)
  return `NAME=${name}\n${first ? 'FIRST=1\n' : ''}${lock ? `LOCK=${lock}\n` : ''}${skill.slice(at, skill.indexOf('```', at))}`
}

/** The agent's inputs, distilled from the issue, written as `inputs` beside what prepare recorded in the Ticket's marker. */
function distilled(ticket: string, inputs: object): void {
  const marker = join(ticket, '.compiler-bench.json')
  writeFileSync(marker, JSON.stringify({ ...JSON.parse(readFileSync(marker, 'utf8')), inputs }))
}

/**
 * Runs `script` after the skill's preamble in a prepared Ticket directory, as the agent does, with stub `kubectl` and `setsid` that
 * log their arguments; the pod runs its script, with its input, on a local session root, `pod`.
 */
function runAgent(ticket: string, pod: string, script: string) {
  const root = mkdtempSync(join(tmpdir(), 'supercompiler-agent-'))
  const bin = join(root, 'bin'), log = join(root, 'log')
  mkdirSync(bin)
  // The pod waits for what its script started, which a real pod runs on.
  writeFileSync(join(bin, 'kubectl'), `#!/bin/sh\necho "kubectl $*" >> "${log}"\nshift 8; script=$3; shift 5\nsh -c "$script; wait" sh "${pod}" "$@"\n`)
  writeFileSync(join(bin, 'setsid'), `#!/bin/sh\necho "setsid $*" >> "${log}"\n`)
  for (const name of ['kubectl', 'setsid']) chmodSync(join(bin, name), 0o755)
  // The cluster index the agent reads, at its default path under HOME.
  mkdirSync(join(root, '.kube'))
  writeFileSync(join(root, '.kube', 'clusters.json'), JSON.stringify([cluster('ric1-rd', ['mi350x', 'mi355x']), cluster('ric2-rd', ['mi350x'])]))
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8'), at = skill.indexOf('```sh\n') + 6
  const read = () => existsSync(log) ? readFileSync(log, 'utf8') : ''
  try {
    return { status: 0, output: execFileSync('sh', ['-c', `${skill.slice(at, skill.indexOf('```', at))}\n${script}`], { encoding: 'utf8', stdio: 'pipe',
      env: { PATH: `${bin}:/usr/bin:/bin:/sbin`, HOME: root, DSH_SUPERAGENT_DIR: ticket } }), log: read() }
  } catch (error) {
    const failed = error as { status: number; stderr: string }
    return { status: failed.status, output: failed.stderr, log: read() }
  }
}

it('the skill\'s turn 0 start writes the agent\'s inputs, starts zero detached once with its flags, and records the cluster', { timeout: 30_000 }, () => {
  // sonle5/nexus-compiler#758: what prepare's pod script did, run by the agent with the inputs it distilled, on the cluster it starts.
  const run = runPrepare(issue('2.5'))
  const inputs = { schema: 'nexus-compiler/session-inputs/v2', issue: JSON.parse(run.marker).issue, launch: LAUNCH, traffic: { url: TRACES, sha256: TRACES_SHA },
    hardware: 'mi355x', gpus: 4, budget_gpu_hours: 2.5, budget_tokens: { input: 40_000_000, output: 2_000_000 }, engine_commit: START_COMMIT,
    points: [{ concurrency: 32, main: true }] }
  distilled(run.ticket, inputs)
  const marker = JSON.parse(readFileSync(join(run.ticket, '.compiler-bench.json'), 'utf8'))
  const lock = '/data/sc-run/locks/dsv41flash/lock.json', pod = mkdtempSync(join(tmpdir(), 'supercompiler-pod-'))
  const started = runAgent(run.ticket, pod, startTurn0('ric1-rd', { first: true, lock }))
  expect(started.status).toBe(0)
  expect(started.log).toMatch(/^kubectl exec -i --context ric1-rd -n supercompiler nexus-compiler -- sh -c /m)
  expect(started.log).toContain('setsid nohup python3 -m nexus_compiler compiler-bench zero --root /data/sc-run/supercompiler/tune-1 --inputs '
    + `/data/sc-run/supercompiler/tune-1/inputs.json --budget-gpu-hours 2.5 --commit ${START_COMMIT} --first --lock ${lock}\n`)
  // The inputs as the agent wrote them, the bytes `jq -c` gives, as prepare's pod script wrote its own before #758.
  expect(readFileSync(join(pod, 'inputs.json'), 'utf8')).toBe(`${JSON.stringify(inputs)}\n`)
  // #127 L21: turn 0's pid, for the watcher's check that it still runs.
  expect(readFileSync(join(pod, 'pid'), 'utf8')).toMatch(/^\d+\n$/)
  expect(JSON.parse(readFileSync(join(run.ticket, '.compiler-bench.json'), 'utf8'))).toEqual({ ...marker, cluster: 'ric1-rd', context: 'ric1-rd', namespace: 'supercompiler' })
  // A root where turn 0 started is left as it is: no second turn 0 there, and the cluster is recorded once.
  const again = runAgent(run.ticket, pod, startTurn0('ric1-rd'))
  expect(again.status).toBe(1)
  expect(again.output).toContain(`${pod}: turn 0 started`)
  expect(again.log).not.toMatch(/^setsid /m)
  // Without --first, zero counts this turn 0 against the budget (sonle5/nexus-compiler#758). As written, the block runs with FIRST
  // and LOCK unset, under `set -u` too, and passes neither flag.
  const other = mkdtempSync(join(tmpdir(), 'supercompiler-pod-'))
  const counted = runAgent(run.ticket, other, `set -u\n${startTurn0('ric2-rd')}`)
  expect(counted.status).toBe(0)
  expect(counted.log).toMatch(/^kubectl exec -i --context ric2-rd -n supercompiler nexus-compiler -- sh -c /m)
  expect(counted.log).toContain('setsid nohup python3 -m nexus_compiler compiler-bench zero --root /data/sc-run/supercompiler/tune-1 --inputs '
    + `/data/sc-run/supercompiler/tune-1/inputs.json --budget-gpu-hours 2.5 --commit ${START_COMMIT}\n`)
})

// sonle5/nexus-compiler#757's replay: sonle5/sglang#51's body as posted at 2026-12-17T06:18:52Z (`gh issue view 51 -R sonle5/sglang
// --json body`), its Cluster ric2-rd, and the same body with the Cluster empty. develop's prepare started #51's turn 0 itself, on
// ric2-rd, and with the field empty it would have taken the first connected index entry with mi350x; here prepare picks neither.
const S51 = readFileSync(join(import.meta.dirname, 'fixtures/supercompiler/sglang-51-issue.md'), 'utf8')
// The same content restated as free text under the same headings (sonle5/nexus-compiler#758).
const S51_FREE = readFileSync(join(import.meta.dirname, 'fixtures/supercompiler/sglang-51-free-text.md'), 'utf8')
it('replays sonle5/sglang#51 as posted, as free text and with its Cluster empty: prepare records the issue alone, and zero gets the agent\'s inputs where it starts', { timeout: 90_000 }, () => {
  expect(sha256(S51)).toBe('4482b42fc0e7509164a170e42393ddcaabe858b078a6b96c426a6fe98875997a')
  const empty = S51.replace('### Cluster\n\nric2-rd\n', '### Cluster\n\n_No response_\n')
  expect(empty).not.toBe(S51)
  const root = '/data/sc-run/supercompiler/compiler-run-after-48-1bbdf0cfa1f3', engine = '099e58b9447744779be7f786ee052654c3259399'
  // The inputs the agent distills from each text: #51's values, with v2's points in place of v1's concurrency (sonle5/nexus-compiler#751).
  const inputs = (body: string) => ({ schema: 'nexus-compiler/session-inputs/v2', issue: { repository: 'sonle5/sglang', number: 51, body_sha256: sha256(body) },
    launch: /### Launch command\n\n(.*)\n/.exec(S51)![1], traffic: { url: /url: (\S+)/.exec(S51)![1], sha256: /sha256: ([0-9a-f]{64})/.exec(S51)![1] },
    hardware: 'mi350x', gpus: 8, budget_gpu_hours: 160, budget_tokens: null, engine_commit: engine, points: [{ concurrency: 64, main: true }] })
  // As posted and as free text, #51 names ric2-rd; with the field empty the agent chose, here ric1-rd.
  for (const [body, chosen] of [[S51, 'ric2-rd'], [S51_FREE, 'ric2-rd'], [empty, 'ric1-rd']] as const) {
    const run = runPrepare(body, { env: { DSH_SUPERAGENT_GITHUB_NUMBER: '51', DSH_SUPERAGENT_NAME: 'compiler-run-after-48-1bbdf0cfa1f3' } })
    expect(run.status).toBe(0)
    expect(run.log).not.toMatch(/^(kubectl|setsid) /m)
    expect(JSON.parse(run.marker)).toEqual({ root, issue: { repository: 'sonle5/sglang', number: 51, body_sha256: sha256(body) }, budget_tokens: null })
    distilled(run.ticket, inputs(body))
    const pod = mkdtempSync(join(tmpdir(), 'supercompiler-pod-'))
    const started = runAgent(run.ticket, pod, startTurn0(chosen, { first: true }))
    expect(started.status).toBe(0)
    expect(started.log).toMatch(new RegExp(`^kubectl exec -i --context ${chosen} -n supercompiler nexus-compiler -- sh -c `, 'm'))
    expect(started.log).toContain(`setsid nohup python3 -m nexus_compiler compiler-bench zero --root ${root} --inputs ${root}/inputs.json --budget-gpu-hours 160 --commit ${engine} --first\n`)
    expect(readFileSync(join(pod, 'inputs.json'), 'utf8')).toBe(`${JSON.stringify(inputs(body))}\n`)
    expect(JSON.parse(readFileSync(join(run.ticket, '.compiler-bench.json'), 'utf8'))).toMatchObject({ cluster: chosen, context: chosen, namespace: 'supercompiler' })
  }
})

it('the skill states the issue as the agent\'s context, the inputs it passes and where they are recorded, and turn 0\'s start and cost, as facts', () => {
  // sonle5/nexus-compiler#758: the fixed parts derive no value from the issue; the agent distills the inputs and starts turn 0.
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  for (const fact of ['the prepare command read nothing else from the issue, picked no cluster and started no turn 0',
    'The issue is the session\'s initial context: free text under headings, and the comments people add are more context',
    '## The inputs', 'schema `nexus-compiler/session-inputs/v2`, and records it as passed in `$ROOT/session/inputs.json` (feature `concurrency_points`)',
    'You pass each field; the fixed parts derive none of them from the issue',
    '`budget_tokens`: `.compiler-bench.json`\'s. It is the limit of the Ticket\'s meter key, which the deployment read from the issue\'s Token budget part before your first model call',
    '`engine_commit`: the fork commit turn 0 builds, 40 hex, which `--commit` repeats',
    '`points`: the concurrencies the session measures at', 'the first is the primary and is main (sonle5/nexus-compiler#751)',
    'A field that is missing, or not of its kind, is refused, naming it',
    'named as the compiler and the cluster index\'s `chips` name it, such as `mi350x`; a name the compiler does not know is refused, listing the names it knows',
    'cb published --root "$ROOT" --launch \'<argv>\' --hardware <chip>` reads on CPU, booking nothing',
    'Turn 0 is yours to start: on the cluster the issue names, or, when it names none, on the connected cluster you choose (Clusters, below)',
    'It starts nothing where `zero.log` exists: turn 0 started there, and the rerun below recovers it',
    '`--first` marks the session\'s first turn 0, which is outside the budget; without it, the turn 0 counts against the budget (Clusters, below)',
    'The root records which at its first run, and a rerun keeps that record, whatever it passes; turn 0\'s record repeats it in `budget.json` and `turn0.json` (`first`, beside `counted`)',
    'The Token budget is the one part of the issue the fixed parts read, since the meter needs it before your first model call',
    'It is required: the fixed parts take no default, so a branch the issue names, such as the fork\'s main, stands for the commit at its head when you read it',
    'the deployment\'s finish command acts on the cluster it names, and on none while it names none',
    'a cluster the issue names is where it starts the session; with none, the cluster turn 0 runs on, and each later turn\'s, is yours, from each cluster\'s state below, which can change while the session runs',
    'a cluster is reachable only while its `state` is `connected`, and serves the session only when its `chips` list the inputs\' `hardware`',
    'unless its root records it as the session\'s first (`--first`, Turn 0 above; feature `first_turn0`); one with a lock carried from another cluster counts either way']) expect(skill).toContain(fact)
  for (const removed of ['the cluster prepare picked', 'the prepare command wrote it and started turn 0', 'first connected', 'issue_cluster',
    'as the prepare command checked them', 'start_commit` of `.compiler-bench.json`', 'is a first cluster\'s turn 0']) expect(skill).not.toContain(removed)
})

it('finish runs final and posts its record when the Ticket ended with none, from a waiter that outlives the command', { timeout: 30_000 }, async () => {
  const run = runFinish()
  expect(run.status).toBe(0)
  expect(run.output).toContain('finish: #7 has no final record posted (idle); a detached waiter posts it, logging to ')
  await vi.waitFor(() => expect(run.comment()).not.toBe(''), { timeout: 20_000 })
  const log = run.log()
  expect(log).toMatch(/^kubectl exec -i --context ric1-rd\/sc -n sc nexus-compiler -- sh -c /m)
  // Final runs detached in the pod as the agent runs it, with its pid where a watcher looks.
  // No agent can answer a pause once the Ticket ended, so the final finish.sh runs takes --no-pause (sonle5/nexus-compiler#787).
  expect(log).toContain(`setsid nohup python3 -m nexus_compiler compiler-bench final --root ${run.pod} --no-pause --ended the Ticket ended with no final record; the deployment's finish command ran final (sonle5/nexus-compiler#482)`)
  expect(readFileSync(join(run.pod, 'pid'), 'utf8')).toMatch(/^\d+\n$/)
  expect(log).toContain('gh issue comment 7 -R sonle5/sglang --body-file -')
  expect(run.comment()).toContain('`/data/sc-run/supercompiler/tune-1/session/final.json`, posted by the deployment\'s finish command')
  expect(run.comment()).toContain(`\`\`\`json\n${RECORD}\n\`\`\``)
})

it('finish waits for the agent\'s running final and posts its record, starting no final of its own', { timeout: 30_000 }, async () => {
  const run = runFinish({ busy: 3 })
  expect(run.output).toContain('finish: #7 has no final record posted (running)')
  await vi.waitFor(() => expect(run.comment()).not.toBe(''), { timeout: 20_000 })
  expect(run.comment()).toContain(`\`\`\`json\n${AGENT_RECORD}\n\`\`\``)
  expect(run.log()).not.toMatch(/^setsid /m)
  // The first look is the command's own; the waiter waits a minute after each of the two more that see final running.
  expect(run.log().match(/^sleep 60$/gm)).toHaveLength(2)
  // A look that sees it running first ends its pause, if one is open, with the verdict as it stands (sonle5/nexus-compiler#787).
  expect(run.log()).toContain('/cmdline"; then\npython3 -m nexus_compiler compiler-bench final-answer --root . --end >/dev/null 2>&1; echo running; else')
})

it('finish runs final once the agent\'s running final ended with no record, and posts that record', { timeout: 30_000 }, async () => {
  const run = runFinish({ busy: 2, agentFails: true })
  expect(run.output).toContain('finish: #7 has no final record posted (running)')
  await vi.waitFor(() => expect(run.comment()).not.toBe(''), { timeout: 20_000 })
  expect(run.comment()).toContain(`\`\`\`json\n${RECORD}\n\`\`\``)
  expect(run.log().match(/^setsid /gm)).toHaveLength(1)
})

it('finish posts the end of final.log when the final it ran wrote no record, and runs final once', { timeout: 30_000 }, async () => {
  const run = runFinish({ fails: true })
  await vi.waitFor(() => expect(run.comment()).not.toBe(''), { timeout: 20_000 })
  expect(run.comment()).toContain('wrote no record. The end of `/data/sc-run/supercompiler/tune-1/final.log`:')
  expect(run.comment()).toContain('```\nerror: the final suite failed\n')
  expect(run.log().match(/^setsid /gm)).toHaveLength(1)
})

it('finish leaves a pod that does not answer to the waiter, which looks again', { timeout: 30_000 }, async () => {
  const run = runFinish({ down: 2 })
  expect(run.status).toBe(0)
  expect(run.output).toContain('finish: #7 has no final record posted (no answer)')
  await vi.waitFor(() => expect(run.comment()).toContain(RECORD), { timeout: 20_000 })
})

it('finish posts a record final wrote when no comment on the issue names it, without running final again', { timeout: 30_000 }, async () => {
  // The agent ran final, and was cut off before it posted the record; an earlier comment names only final.log.
  const run = runFinish({ final: RECORD, comments: 'final is running, see `/data/sc-run/supercompiler/tune-1/final.log`\n' })
  expect(run.output).toContain('finish: #7 has no final record posted (done)')
  await vi.waitFor(() => expect(run.comment()).not.toBe(''), { timeout: 20_000 })
  expect(run.comment()).toContain(`\`\`\`json\n${RECORD}\n\`\`\``)
  expect(run.log()).toContain('gh api --paginate repos/sonle5/sglang/issues/7/comments --jq .[].body')
  expect(run.log()).not.toMatch(/^setsid /m)
})

it('finish\'s waiter posts nothing when a comment names the record it finds, after the pod did not answer the first look', { timeout: 30_000 }, () => {
  const run = runFinish({ final: RECORD, down: 1, comments: 'The final record, `/data/sc-run/supercompiler/tune-1/session/final.json`\n', wait: true })
  expect(run.output).toContain('finish: #7 has no final record posted (no answer)')
  expect(run.log()).toContain('gh api --paginate repos/sonle5/sglang/issues/7/comments --jq .[].body')
  expect(run.log()).not.toMatch(/^(gh issue|setsid) /m)
  expect(run.comment()).toBe('')
})

it('finish posts the Ticket-end total, and nothing else, when a comment names the record final wrote', { timeout: 30_000 }, () => {
  const done = runFinish({ final: RECORD, comments: 'The final record, `/data/sc-run/supercompiler/tune-1/session/final.json`: S6 passed\n',
    spend: TICKET_END, snapshot: SO_FAR })
  expect(done.status).toBe(0)
  expect(done.output).toContain('finish: #7 names /data/sc-run/supercompiler/tune-1/session/final.json')
  expect(done.comment()).toBe('The Ticket ended. The model proxy metered 1234 input and 56 output tokens for it in all, as of 2026-12-11T05:07:09Z; '
    + 'the final record holds the spend as of its start (sonle5/nexus-compiler#482). Posted by the deployment\'s finish command.\n')
  expect(done.log()).toContain('gh issue comment 7 -R sonle5/sglang --body-file -')
  expect(done.log()).not.toMatch(/^(setsid|sleep) /m)
  expect(done.waiter()).toBe('')
})

it('finish does nothing when a comment names the record final wrote, or when prepare started no session', { timeout: 30_000 }, () => {
  const done = runFinish({ final: RECORD, comments: 'The final record, `/data/sc-run/supercompiler/tune-1/session/final.json`: S6 passed\n' })
  expect(done.status).toBe(0)
  expect(done.output).toContain('finish: #7 names /data/sc-run/supercompiler/tune-1/session/final.json')
  expect(done.log()).toContain('gh api --paginate repos/sonle5/sglang/issues/7/comments --jq .[].body')
  expect(done.log()).not.toMatch(/^(setsid|gh issue|sleep) /m)
  expect(done.waiter()).toBe('')
  const none = runFinish({ marker: false })
  expect(none.status).toBe(0)
  expect(none.output).toContain('finish: no .compiler-bench.json: prepare started no session')
  expect(none.log()).toBe('')
  // sonle5/nexus-compiler#757: no cluster recorded, no turn 0 was started, so there is no pod to look in.
  const unstarted = runFinish({ recorded: false })
  expect(unstarted.status).toBe(0)
  expect(unstarted.output).toBe('finish: .compiler-bench.json names no cluster: no turn 0 was started\n')
  expect(unstarted.log()).toBe('')
  expect(unstarted.waiter()).toBe('')
})

it('the skill states --profile as facts: no verdict touched, no candidate blamed, every sampling field and why one reads null, and names no kernel language', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  const start = skill.indexOf('Add `--profile` to a forward\'s submit')
  const end = skill.indexOf('- `unavailable`: each field that reads null')
  expect(start).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(start)
  const profile = skill.slice(start, skill.indexOf('\n', end))
  expect(profile).toContain('never on an engine that times anything')
  expect(profile).toContain('Nothing a profile does changes the turn\'s timings, verdicts, promotion or banking.')
  expect(profile).toContain('the candidate is not blamed (no `engine_crash`, nothing blocked)')
  // the profiling engine's GPUs, bound and cost (the coordinator, 2026-12-14)
  expect(profile).toContain('on GPUs of the session\'s booking that no other engine holds')
  expect(profile).toContain('A turn whose engines need its GPUs stops it')
  expect(profile).toContain('the turn waits for its profile at most 180 s')
  expect(profile).toContain('A profile\'s GPU time, the profiling engine\'s boot included, is the profiling turn\'s, in that turn\'s `cost`')
  expect(profile).not.toMatch(/attach/)
  // sampling, not counting (nexus-compiler#643 G36 trial v12 and probes 3-5): its cost and what a share is
  expect(profile).toContain('Sampling holds no kernel back.')
  expect(profile).toContain('runs until that engine stops, which slows that engine alone')
  expect(profile).toContain('Per-kernel hardware counters (busy shares, bytes per second, cache hits) are not collected')
  expect(profile).toContain('These are totals for the whole GPU, never per kernel.')
  // every decode window asks to count; a later profile of the same engine is refused, not skipped (#197 review)
  expect(profile).toContain('A later profile of the same engine is refused, and its `rates` read unavailable with that reason.')
  expect(profile).not.toContain('carry no rates')
  expect(profile).toContain('this is a share of sampled compute-unit time, not of device time')
  expect(profile).toContain('(`the profiler\'s records state none`)')
  // the compiler's neutral sampling schema (nexus_compiler/kernel_counters.py sampled() and RESOURCES), one line per field
  for (const field of ['available', 'reason', 'sets', 'missing_ranks', 'device', 'top', 'path', 'samples', 'unattributed', 'invalid',
    'kernels', 'dispatches', 'interval', 'window', 'share_pct', 'issue_pct', 'instruction_pct', 'not_issued_pct', 'vector_registers',
    'accumulation_registers', 'scalar_registers', 'shared_memory_bytes', 'scratch_bytes', 'unavailable'])
    expect(profile).toMatch(new RegExp(`^- \`${field}\`: `, 'm'))
  for (const field of ['without_symbol', 'over_cap', 'sampling_from_window'])
    expect(profile).toContain(`\`${field}\`: `)
  // the window's fields are the tool's summary counts, never lists (#183 review at 34f702e)
  expect(profile).toContain('`without_symbol`: how many of those the tool never saw load (a count;')
  expect(profile).toContain('`over_cap`: how many came past the tool\'s cap (a count)')
  expect(profile).not.toMatch(/named by their id|`over_cap`: those past/)
  // no counter field the sampling profile does not produce
  expect(profile).not.toMatch(/occupancy|_busy_pct|read_bytes_per_s|write_bytes_per_s|_peak_pct|l2_hit_pct|bank_conflict|_insts_per_subgroup|device_time_ms|counted_dispatches/)
  // any kernel, whatever wrote it: the profile's text names no kernel language or library
  expect(profile).not.toMatch(/\b(Triton|triton|HIP|CUDA|Composable Kernel|CK|hipBLASLt|rocBLAS|aiter|assembly|asm)\b/)
})

it('the skill states the decode window\'s counted rates as facts: whole-GPU totals, per window and per busy second, and why each reads null (nexus-compiler#643 G36)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  const start = skill.indexOf('`kernel_report.counters.rates` gives:')
  const end = skill.indexOf('`prefill_kernel_report.counters.rates` reads')
  expect(start).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(start)
  const rates = skill.slice(start, skill.indexOf('\n', end))
  // the compiler's neutral fields (kernel_counters RATE_FIELDS and rates_record), one line each
  for (const field of ['available', 'reason', 'passes', 'missing_ranks', 'ranks'])
    expect(rates).toMatch(new RegExp(`^- \`${field}\`: `, 'm'))
  for (const field of ['total', 'seconds', 'busy_pct', 'per_s', 'per_busy_s', 'peak_pct', 'busy_reason'])
    expect(rates).toMatch(new RegExp(`^  - \`${field}\`: `, 'm'))
  for (const field of ['read_bytes', 'write_bytes', 'matrix_flops', 'vector_flops'])
    expect(rates).toContain(`\`${field}\``)
  // its reasons, as the compiler words them
  expect(rates).toContain('sampling has run on this engine since its first window')
  expect(rates).toContain('`the device states no peak for it`')
  expect(rates).toContain('`counted under the decode load only`')
  expect(rates).toContain('`the decode window counted none:`')
  // what the busy rate tells apart, as a fact; no counter or tool named
  expect(rates).toContain('the GPU sat idle between kernels for part of the count, rather than running slowly')
  expect(rates).not.toMatch(/GRBM|FETCH_SIZE|WRITE_SIZE|MFMA|MOPS|kc_count|amd-smi|rocprof/i)
})

// sonle5/nexus-compiler#751, #758 (the user's rulings of 2026-12-17): turn 0 and the final measure the session's launch at the points
// the agent passes, the main ones the final's verdict reads, InferenceX's published points facts that add none; the per-batch-size
// breakdown and the --batch-sizes lever are context no verdict reads.
it('the skill states the session\'s points, the verdict over them, the breakdown and the batch-size lever as facts (nexus-compiler#751)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  for (const fact of ["Turn 0 measures the session's launch at each point the inputs' `points` name", 'the first is the primary',
    "not InferenceX's published configuration at that point", '`baseline.points.published`', 'They add no point to what turn 0 measures',
    "A reproduction reused from another session's lock still measures the other points in this session",
    '`S6.score.curve` is `gain` only when every main point\'s verdict is `gain`', 'unless `final --main N[,M]` names others',
    '`--batch-sizes N[,M…]` on a forward\'s submit', "the stock's job over every size right before yours",
    'No verdict, promotion or banking reads them', 'its `batch_sizes` gives `skipped` and why', '`window.by_rows`', '`window.nulls_by_rows`',
    'No verdict reads them']) expect(skill).toContain(fact)
})

it('the skill states the cost model\'s estimate of each new image or launch as facts, beside the slow tier\'s verdict (nexus-compiler#421)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#421 (R17, R18; gate #816 item 5): each build, restart or queued launch turn returns the cost model's
  // estimate of its launch, its rank and what it rests on, what it does not price, and once judged the verdict and the top-k
  // regret beside it; facts and costs, never a gate, and no rule for the agent.
  for (const fact of ['`not_produced` (each field the turn did not produce, and why), `cost_model_estimate` (below)',
    '`cost_model_estimate` is the cost model\'s estimate of the launch, on a build or restart turn and on an image or launch queued for its block (sonle5/nexus-compiler#421; feature `cost_model_estimate`)',
    'with the lock\'s recorded inputs, as `cb cost-model` ranks them, beside turn 0\'s launch\'s',
    'Its row holds none on a hot reload, which brings no new image or launch, nor on a row no engine measured (a withdrawn or refused ticket)',
    'the checkpoint\'s headers are read and every scheme App. D admits is ranked, seconds to tens of seconds',
    'the estimate never refuses, orders or stops a turn',
    '`rank`: by role, the launch\'s place (`rank`) among the `of` schemes App. D admits and prunes in no phase, fewest chip-seconds per request first in the role\'s own form (both phases summed for one server, its own phase for a prefill or decode server)',
    'For a layout App. D has no scheme for, `rank` and `levels` are empty and `point` null, and `outside` says why',
    '`pruned`, each phase App. D prunes the launch\'s scheme in (`launch`) or turn 0\'s (`baseline`) at that level, and why',
    'Each scheme is priced at the concurrency the SLA and HBM allow it (App. D\'s Eq. 3), not at the session\'s windows',
    '`point`: at the lock\'s measured decode point (`distributions.level3` in lock.json',
    '`outside`: what SGLang resolves or the turn brings that the estimate does not price',
    '`changed`: each option set unlike turn 0\'s launch, and each env variable a prefill+decode role restates unlike turn 0\'s, as given. An option reaches the estimate only as SGLang resolves it',
    '`source`: the checkpoint the lock was ranked on, and the model file, deployment.json and chip files, each by its sha256',
    '`predicted_gain_pct`, the estimate\'s phase gains at each level weighed by the same shares',
    '`regret` orders the measured alternatives on turn 0\'s image, turn 0\'s launch at no gain and each judged launch there',
    'It is null with fewer than two alternatives']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/cost_model_estimate[^\n]*\b(try|prefer|pick|should|must)\b/)  // facts, never a rule
})

it('the skill names no vendor profiling tool, env, counter or register, as the compiler core names none (nexus-compiler#643 G36)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // tools of either vendor's profiling stack, their envs, AMD's counters and register names: the vendor file's, never the agent's
  expect(skill).not.toMatch(/rocprof|rocattach|amd-smi|nvidia-smi|\bnsys\b|\bncu\b|CUPTI|\bROCP_|\bROCPROF|\bGRBM_|\bSQ_[A-Z]|\bTCC_|MfmaUtil|VALUBusy|LdsUtil|FETCH_SIZE|WRITE_SIZE|MeanOccupancyPerCU|\b[vsa]gpr\b|s_waitcnt/i)
})

it('the skill states what reaches the lead by itself, the spend left, the idle charge an hour and what a final takes, as facts (nexus-compiler#772, #869, #874)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  for (const fact of ['What changes on a connected cluster reaches you by itself, also while you, your subagents or your shell jobs work (sonle5/nexus-compiler#869)',
  '`idle_gpu_hours_per_hour`, the GPU-hours that charge takes an hour as of the read', '(sonle5/nexus-compiler#772; feature `idle_rate`)',
  'Each submit\'s feedback gives `spend`, as `cb status` does: the GPU-hours spent (`gpu_hours`), the `budget`, and the GPU-hours `left` of it',
  '(sonle5/nexus-compiler#772; feature `spend_left`)', '`cb status` gives what a final of the best banked turn takes, or of turn 0\'s launch while none is banked (`final_plan`; sonle5/nexus-compiler#874; feature `final_plan`)',
  'for how long they must be free together before it books them (`books_seconds`)',
  // No rule decides when to stop (the user's ruling (c)): the session ends with its budget or `final --ended`, as the paper's loop does.
  'The session ends only so: when its budget is spent, or when you run `final --ended`', 'TKCC "perpetually loops until a given budget is exhausted" (§4.1)'])
    expect(skill).toContain(fact)
})
it('the skill states the booking\'s window as facts: its end, and the GPU-hours its GPUs can be charged before it (nexus-compiler#781)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // The user's ruling (c), 2026-12-18: the window stays as turn 0 books it, the budget at the issue's N GPUs, and is given as facts, no rule.
  for (const fact of ['Turn 0 books the session\'s GPUs for the budget at the issue\'s N GPUs, whatever it holds: B ÷ N hours for a budget of B GPU-hours (R20)',
    'Each submit\'s feedback and `cb status` give the booking\'s `end` (epoch seconds) and `gpu_hours_to_end`: the GPUs the booking holds now times the hours left '
    + 'to its end, the most those GPUs can be charged before it, busy or idle, to set against `spend.left`',
    '(sonle5/nexus-compiler#781; feature `booking_end`)', 'On fewer GPUs than N, the booking can be charged only part of the budget before its end, as `gpu_hours_to_end` reads.',
    'the blocks\' turns and the slot\'s boots, on turn 0\'s GPUs, are charged beside it', 'a submit that runs it on with budget left (Parallel agents) gives its '
    + 'new `end`.', 'with blocks, no GPU is held for the final (`final_plan`, below)', '`start` to `end`, and `gpu_hours_to_end` (Budget and the end; feature `booking_end`)',
    'The session ends only so: when its budget is spent, or when you run `final --ended`']) expect(skill).toContain(fact)
})
it('the skill states the tiers\' one DP-rank map as facts: its split, its intent, what reads zero there and what shows it (nexus-compiler#89)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#89 (the user's ruling of 2026-12-20, the coordinator's calls on PD and the prefill level): every decode
  // window holds each request on the rank one load-balanced map names, the same on every boot; a prefill+decode launch is pinned
  // nowhere; what reads zero there and what shows a change to the spread, as facts, with no rule.
  for (const fact of ['`window.dp_map` records the split of requests over DP ranks that the window ran (sonle5/nexus-compiler#89; feature `rank_map`)', 'Each decode window holds each request of its set on one DP rank, from one balanced map, the same in every job and on every boot with the same DP ranks: the tiers\' jobs, nulls and hidden nulls, a boot\'s decode level, and turn 0\'s own measuring windows', 'It reads the engine\'s DP ranks from its decode server\'s step records, after one short request of its own (up to 2 s more a window)', 'It takes the set\'s requests in order of their output budget, one to each rank in turn, the longer prompt of each turn to the rank holding fewer prompt tokens so far, so each rank holds as many requests as any other, give or take one, and about as many output and prompt tokens', '`dp_map` gives whether the map was sent (`pinned`), its `sha256`, its `ranks` and its `requests_per_rank`. On one DP rank nothing is pinned.', 'On a prefill+decode launch the tiers can\'t pin requests to DP ranks, so its windows keep SGLang\'s own placement and read noisier: `dp_map` gives `pinned` false and `why`', 'The map exists so that every job and boot runs the same split', 'The map is set before any of a window\'s requests runs and is the same whatever forward is swapped in', 'A tier\'s prefill window sends on each DP rank, pinned there. A boot\'s prefill level, turn 0\'s repeats and the final\'s runs route requests as the final does.', 'So a launch or image change that alters how requests spread across DP ranks reads zero in the decode windows and the tiers\' prefill windows, and shows in those three', 'On a window that holds the map, a reply from another DP rank than its pin fails the window, its error naming each such request: a warm reply\'s before any request is measured, a measured reply\'s while the window runs', 'A prefill+decode launch\'s windows hold no map, so none fails for its rank', 'a decode window first sends one short request to read the engine\'s DP ranks (`window.dp_map`, above; none on a prefill+decode launch), then runs each of its requests once for one token on its rank']) expect(skill).toContain(fact)
  expect(skill).not.toContain('SGLang places the requests')  // review round 1: no engine behaviour as fact
  expect(skill).not.toMatch(/spread across DP ranks[^.]*\b(do not|don't|never|avoid|should|must)\b/)  // a fact, never a rule
})

it('the skill states a prefill window\'s first sends, its stall share and its re-measure as facts (nexus-compiler#800)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#800 (the user's yes of 2026-12-20): a prefill window opens once each DP rank has finished two of its
  // sends by its own step records; it records its steps' stall share as decode's; one whose longest step held a stall is
  // measured again once, then void (`prefill_stalled`); facts, intent and costs, with no rule for the agent.
  for (const fact of ['A prefill window opens 2.5 s after its senders start, and no sooner than each DP rank it sends to has finished two of its sends by that rank\'s own step records, so no rank\'s first sends at the window\'s shape are timed (sonle5/nexus-compiler#800, #821; feature `prefill_stall`)', 'It reads those records every quarter second, as the step plugin writes them each second: while every rank has its two within the 2.5 s, the wait costs nothing', 'A slow boot\'s prefill level window, whose sends the engine routes as the final\'s, waits on each rank it ran them on', 'A rank short of two by the senders\' own timeout fails the window, its error naming each such rank and how many it finished', '`prefill_stall` and `nulls_prefill_stall_pct`: the same for the job\'s prefill window, over its pure prefill steps as the step records time them, and null without one (sonle5/nexus-compiler#800; feature `prefill_stall`)', '`prefill_remeasured` gives the attempt that a re-measure replaced (`prefill_stalled` and `prefill_gapped`, below): why it held a stall (`stalled`) or a gap (`gapped`), its `stall`, its longest time with no DP rank in a step (`gap_seconds`; sonle5/nexus-compiler#815, feature `prefill_gap`) and its `realtime_ns`; null when there was none', '`prefill_stalled` (in `promotion.reason` or `not_banked`, as `fast tier: prefill_stalled` or `slow tier: prefill_stalled`; sonle5/nexus-compiler#800; feature `prefill_stall`): a prefill window held a stall, was measured again and held one again', 'A prefill window\'s time per send is its sends\' first-to-last span over their count, so a single long step counts at full weight', 'A window whose longest pure prefill step ran over 5 times its median step holds a stall: it is measured again at once, under the same swap, and the job keeps the second window, recording the first in `prefill_remeasured`', 'A second that holds a stall too is void and the job fails, after its restore; its error names both windows\' longest steps and medians', 'A slow boot\'s level window is measured again the same way', 'Each re-measure costs one more prefill window: its 2.5 s and more, the window itself and, on the fast tier, its kernel trace', 'A failed job\'s candidate has no verdict from it, neither faster nor slower', 'Each line also gives its prefill level windows\' stall shares (`prefill_stall_pct`), and `evidence` gives them with the attempt a re-measure replaced for each (`prefill_remeasured`, `prefill_stalled` below), null where none was (sonle5/nexus-compiler#800; feature `prefill_stall`)']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/prefill_stalled[^\n]*\b(submit it again|resubmit)\b/)  // a fact, never a rule
})

it('the skill states the facts sonle5/sglang#56\'s lead lacked: gains on the final\'s scale, the unbilled spend, rates and a job alone (nexus-compiler#822)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#822 (sonle5/sglang#56): the lead compared forward-only fast nets with a banked turn's stacked net, read
  // 55.16 GPU-h spent while the record bills 70.2, saw no job's time beside the slow tier against alone, and started no worker
  // until turn 0 ended; facts only. The 2026-12-14 ruling keeps battle tests' numbers out of skill lines.
  for (const fact of ['A forward\'s feedback, once its fast-tier job or jobs read a verdict in each phase they timed, also gives `baseline_scale` (sonle5/nexus-compiler#822; feature `baseline_scale`)',
    'the net a promoted forward\'s ticket queues with as its `gain`', 'on the setup over the baseline that the latest judged row of its image and launch read (`setup`, that row\'s turn `setup_turn`)',
    'alone on turn 0\'s image and launch, which has none', 'null on another image or launch until a row of it has read its setup, and `why` says so',
    '`best_banked` gives the best banked turn\'s `turn` and `gain_pct`, the turn `final` would run now', 'the slow tier\'s verdict on its own jobs is what banks',
    'fast-tier `gain` and that gain on `promotion.slow.baseline.net`\'s scale (`baseline_gain`', '`next_block.best_banked` gives the best banked turn\'s `turn` and `gain_pct`',
    'with feature `baseline_scale`, also `baseline_scale`: its ticket\'s fast `gain`, that gain on `promotion.slow.baseline.net`\'s scale (`baseline_gain`) and the best banked turn\'s (`best_banked`), as they read then',
    'while one is open, `gpu_hours` also counts that time so far, and `unbilled` gives it apart', '(sonle5/nexus-compiler#822; feature `spend_unbilled`)',
    'They also give those hours left (`hours_to_end`; sonle5/nexus-compiler#822; feature `session_rates`)', '- `rates`, in `cb status` (sonle5/nexus-compiler#822; feature `session_rates`)',
    'their median own seconds (`median_seconds`: from taking its pair\'s line to its end, its gates\' waits included)', 'the turns an hour one engine runs at that median (`per_hour`)',
    'the hours its blocks have been open (`open_hours`)', '(`job_seconds`, sonle5/nexus-compiler#822; feature `job_alone`', '`alone`, under 1 s, and `waited`, the rest',
    'so a job\'s time beside other windows on its socket reads against one alone', 'They may start while turn 0 runs, on work that needs no GPUs',
    '`cb build` and `cb submit` read turn 0\'s record (`$ROOT/session/allocation.json`), which turn 0 writes as it ends']) expect(skill).toContain(fact)
  for (const removed of ['sonle5/sglang#51\'s held 4 of its 8 GPUs', 'Once turn 0 is done, run the session']) expect(skill).not.toContain(removed)
  expect(skill).not.toMatch(/(baseline_scale|baseline_gain|unbilled|hours_to_end|job_seconds)[^\n]*\b(withdraw it|keep it|should|must|stop when)\b/)  // facts, never a rule
})

it('the skill states that a submit runs detached, survives its client and is read back (dsh-superagent-prototype#249, nexus-compiler#836)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/sglang#56: a host restart and a killed shell job cut three `cb submit` clients, whose submits ran on to their rows because
  // their output fit the pipe; #597 L110's orphan blocked on one that did not. nexus-compiler#836 runs each submit detached: facts only,
  // what runs on, where its line and log are, how one is read back, and what a cluster without the feature does.
  for (const fact of ['With feature `detached_submit` (sonle5/nexus-compiler#836), a submit runs detached in the compiler\'s pod',
    '`cb submit` starts it under its own attempt, prints `[compiler-bench] submit <attempt> runs detached: …` first, and then follows it: its log as it grows, then its JSON line, and it exits with the submit\'s status',
    'When the client ends first (its shell job killed, or a host restart), the submit runs on to its row and writes only to its own files, so nothing it holds waits on a client; once it reaches its pair\'s line, `cb status`\'s `lines` shows it holding or waiting there',
    '`cb status`\'s `submits` gives the session\'s last 20 submits, newest first, each with its `attempt`, its forward\'s sha256 (`candidate`), whether it is `running` and its `exit` once it ended',
    '`cb follow <attempt> --root "$ROOT"` reads one back: its log from the start, then its JSON line, and it exits with the submit\'s status',
    'A TERM sent in the pod to a submit\'s process group, `pod sh -c \'kill -TERM -- -<pid>\'` with the pid in `$ROOT/session/submits/<attempt>/run.pid` (its wrapper\'s, the group\'s leader), ends its turn, which releases what it holds, and its status is recorded',
    'On a cluster without that feature, a submit runs attached to its client and runs on past it only while its output fits the pipe',
    'its JSON line is its row in `$ROOT/session/turns.jsonl` (`pod cat`) but for `judged` and `flips`',
    'every judged row is in `turns.jsonl` with its `judged_in`, and `cb status`\'s `flips` lists every flip',
    'Its row is the last with no `judged_in` whose `candidate` is the sha256 of the forward it sent (null with none), on its `digest` and `launch`']) expect(skill).toContain(fact)
  // #260's sentence held only while a submit's output fit the pipe (#836).
  expect(skill).not.toContain('A submit runs in the compiler\'s pod and does not end with its client')
  expect(skill).not.toMatch(/runs detached in the compiler's pod[^\n]*\b(resubmit|submit it again|should|must)\b/)  // facts, never a rule
})

it('the skill states a submit names its sender and wakes it, gated on the compiler\'s feature (sonle5/nexus-compiler#874)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  for (const fact of [
    'With feature `submit_sender` (sonle5/nexus-compiler#874), `cb submit` returns once its detached run starts, so a subagent can write the next file or end its turn while its candidate is measured; the result wakes that subagent (below)',
    'With feature `submit_sender` (sonle5/nexus-compiler#874), `cb submit` passes the compiler the calling agent\'s DSH session id and returns as soon as its detached run starts, printing the attempt; the agent can write the next file or end its turn while it runs, and the wake line names `[sender=<id>]` at its end so the deployment sends the result to that agent (below)',
    'With feature `submit_sender` (sonle5/nexus-compiler#874), a line from a submit ends with `[sender=<id>]`, and the deployment sends that line to the agent it names instead of you, resuming it with its history if its turn ended; a line without a sender, or whose sender cannot be reached, goes to you',
    'Resuming a finished subagent takes one of the 8 active subagent slots; when all 8 are in use, DSH refuses the resume and the line goes to you',
  ]) expect(skill).toContain(fact)
  expect(skill).toContain('NEXUS_COMPILER_SENDER=$S')
  expect(skill).toContain('"${DSH_SESSION_ID:-}"')
  expect(skill).toContain('NEXUS_COMPILER_NO_FOLLOW=1')
})

it('the skill states that a block inside the session\'s booking runs beside one on other GPUs, each block under its own key, as facts (nexus-compiler#805, #819)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#805 (the user's ruling of 2026-12-21): a block inside the session's own booking keeps judging past the start
  // of a block booked on none of its GPUs, splitting the queue; its horizon, a roll's next_opens, a join and a request read the same;
  // sonle5/nexus-compiler#819: every block judges under its own slow engine and lock, never the fast tier's pair lock, and cb status
  // gives the turn each block judges. Facts and costs, with no rule for the agent.
  for (const fact of ['With feature `inside_beside` (sonle5/nexus-compiler#805), a block inside the session\'s own booking keeps judging past the start of a block booked on none of its GPUs: each judges the turns it holds, the inside one on GPUs the booking already holds', 'A block on one of its GPUs still stops it at its start', 'While both are open and taking turns, such a forward joins the one booked first, the one `next_block.warm` names', 'With feature `block_key` (sonle5/nexus-compiler#819), every block judges under a slow engine and lock of its own, never the lock of the pair\'s fast-tier engines, as the slow place does', 'a block\'s judge neither waits in a pair\'s line nor shows there; and two blocks open at once each keep their own engine of a pair', 'With feature `inside_beside`, a block inside the session\'s own booking keeps judging beside one booked on other GPUs (above)', 'the turn it judges now, since when and until when as planned (`judging`; feature `block_key`)', 'never past the session\'s booking end (with feature `inside_beside`, a block inside the session\'s own booking counts only a next block on one of its GPUs)', 'past which it could not extend (`next_opens`), for a block inside the session\'s own booking only one on one of its GPUs (feature `inside_beside`)', 'With feature `inside_beside`, into a block inside the session\'s own booking, a block of ours on none of its GPUs refuses no join', 'With feature `inside_beside`, it does not wait for a block open inside the session\'s own booking on none of its GPUs, which runs on beside it', 'once our own blocks before it (with feature `inside_beside`, not one inside the session\'s own booking on none of its GPUs)']) expect(skill).toContain(fact)
})

it('the skill states the tiers\' own CPU sockets as facts: the slow socket\'s join, its places and blocks, the second fast engine and what waits (nexus-compiler#820)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#820 (the user's ruling of 2026-12-21): turn 0's socket joins the session's booking once turn 0's rest and
  // points leave it; fast engines never boot there; slow places and blocks inside the booking run there; a busy pair boots a second
  // fast engine on the fast socket's free place; blocks on other GPUs run at the same time. Facts and costs, with no rule for the agent.
  for (const fact of ['With feature `tier_sockets` (sonle5/nexus-compiler#820), once turn 0\'s rest and points hold turn 0\'s GPUs no more, their CPU socket joins the booking before any other', 'until then the booking grows toward its target less the GPUs they reserve there', '`booking.sockets` gives the slow socket\'s GPUs', 'or the booking holds no socket of turn 0\'s GPUs beside another, when the tiers share its sockets as before', 'slow places open there, on turn 0\'s GPUs first', 'a forward joins the open place with the least work ahead of it', 'With feature `tier_sockets`, a fast-tier engine left there from before the socket joined stops for a place\'s boot while it is idle.', 'on a slow place\'s GPUs opens once that place\'s queued work is done, the place taking no new turn (`closing`)', 'With it, a forward whose launch the booking\'s GPUs off the slow socket never hold is refused before anything boots', 'With it, blocks for launches and images, and forwards on them, run inside the booking on a place of the slow socket, never booked ahead and with no 3 h cadence', 'is parked (`promotion.awaiting.block` null) while turn 0\'s rest or points hold the socket, `promotion.awaiting.waits` saying until when they reserve it, and queues as they end', 'one the booking cannot hold a block for now is parked too, `waits` saying why, and the next submit queues it again', 'With it, a block waits only for blocks on its own GPUs, and what feature `inside_beside` says of a block inside the session\'s own booking holds for every block.', '`promotion.awaiting.fast_beside` names the fast-tier engines whose windows then take turns with the block\'s', 'no fast-tier engine boots on the slow socket, and a pair\'s engine left there boots again off it at its next turn', 'boots another of its pair as `--new-engine` does where the fast socket\'s free GPUs hold one; where another submit takes them first, before anything boots, it waits in the line', 'on a place of the slow socket or the block that no engine holds, when there is one, so the turn\'s slow engine stays up', '`next_block.places` lists every slow place active now', 'With feature `tier_sockets`, those 3 h count from the last block on its GPUs, and a block on the slow socket opens at once.']) expect(skill).toContain(fact)
})

it('the skill states that a profile takes an idle engine and pays its restart, as facts (nexus-compiler#844)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#844 (the user's ruling of 2026-12-21: "take an idle engine"): a --profile turn places its profiling engine
  // as any engine is placed, stopping the longest-idle engine of another key where no GPUs are free; that engine's restart is
  // charged to the profiling turn. Facts and costs, with no rule for the agent.
  for (const fact of ['Without feature `profile_takes_idle`, when no such GPUs are free, the counters read unavailable', 'With it (sonle5/nexus-compiler#844), the profiling engine boots on free GPUs off the slow socket first', 'the profile stops the longest-idle fast-tier engine of another key there, the pair\'s other fast-tier engines included, never one a submit holds, a slow engine, the turn\'s own or a block\'s GPUs', 'never on the slow socket', '(`profile.evicted`: its `engine`, `gpus`, `restart_seconds` and `restart_gpu_hours`', 'that boot\'s GPU time, to the end of its nulls, is the profiling turn\'s charge, not the later turn\'s', '(`cost.profile_restart`: the profiling turn\'s `attempt`, its `turn` once that turn\'s row is written, and the `gpu_hours`)', 'Where all it could take runs a submit, or is the turn\'s own or a block\'s, the counters read unavailable', 'the restart of an engine it stopped is the profiling turn\'s too, given in the later turn\'s row as above, never the later turn\'s', 'S2 counts it as `profile_restart`', '`profile_charges` (`charged`, by profiling turn, and `pending`', 'Within its turn, the profiling engine is stopped before the turn\'s fast-tier engine when its later boots need room', 'An idle profiling engine, one no profile runs on, is stopped by any boot that needs its GPUs, `--new-engine`\'s included, whatever else its pair runs', 'while a profile runs on it, no boot stops it, and a promotion that needs the slot it holds fails fast and can be submitted again', 'another pair\'s `--profile` or `--fence` check still replaces it, as the session keeps one such engine at a time', 'Each profile run waits for, and holds off, the timed windows on its socket, wherever it lands']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/profile_takes_idle[^\n]*\b(should|prefer|worth it when|always profile)\b/)  // facts, never a strategy
  expect(skill).not.toContain('. When no such GPUs are free, the counters read unavailable')  // scoped to clusters without the feature (#267 review)
  expect(skill).not.toContain('its engine\'s boot included, is the turn\'s, in its `cost`')  // one price per boot (#267 review)
})

it('the skill states a profile\'s wait as its job\'s expected duration, and its errors as its own, as facts (nexus-compiler#854)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#854 (#816 16(c)'s T4; the coordinator's rulings of 2026-12-22): a turn waits for its profile for that job's
  // expected duration times the planning margin, from the session's measured profiles or what the job runs, never a fixed 180 s or a sum
  // of timeouts, and an error anywhere in the profile is the profile's alone. Facts, with no rule for the agent.
  for (const fact of ['without feature `profile_wait` the turn waits for its profile at most 180 s', 'With it (sonle5/nexus-compiler#854), the turn waits instead for that job\'s expected duration times the planning margin, as the compiler plans its other steps', 'each step at the median of the session\'s measured profiles on a profiling engine that, as this one, booted for its profile or did not', 'a booted engine\'s first candidate swap, at the longest candidate swap the turn\'s fast-tier engine measured', 'the request set\'s warm pass, at the warm passes the turn\'s fast-tier engine measured after a candidate\'s swap, their longest on a profiling engine that booted for its profile and their median on one that did not, the wait for steady decode and the counting windows', 'With feature `profile_pinned` (sonle5/nexus-compiler#854), the profiling engine\'s warm passes keep each request on the DP rank one balanced map names, the same at its boot and in each of its profiles, and its counting starts once every DP rank of that map reads steady', 'With feature `profile_span` (sonle5/nexus-compiler#864), each request of the decode pass asks for at least the tokens it decodes until its window closes, as the turn plans that time, at the fastest decode rate per request the turn\'s fast-tier windows measured, times the planning margin, if its prompt names its tokens; if a DP rank\'s requests would then ask for more tokens than that rank\'s KV pool, as the engine\'s server info names it, the decode pass does not run and reads not measured, with why. A counting pass or the window in which a process completed no decode step, that ran fewer decode rows a pass than the turn\'s timed windows, or that a prefill step overlaps, as the step rows record them (the profile\'s closed loop sends a request that ends early again), reads not measured, with why', 'With feature `profile_stacks` (sonle5/nexus-compiler#865), when a rank misses a call\'s answer, or the turn\'s wait ends with its profile not done, each process the tool named under the profiled server\'s `procs/` has its native and Python stacks saved under the profile\'s request dir (`stacks/<capture>/`), its engine kept up for them, 30 s at the most, and the counters\' record names where (`stacks`), and each process not saved and why', 'Past it the profiling engine is stopped, once, and the counters are those the job collected by then, else unavailable (`reason` ends `profile not done in <seconds> s`)', 'An error anywhere in the profile, the profiling engine\'s stop included, is the profile\'s alone: the turn\'s verdict, its own engines and the rest of its feedback, `profile.evicted` included, stand, and counters it never collected read unavailable with why']) expect(skill).toContain(fact)
  expect(skill).not.toContain('Once the profiling engine is up, the turn waits for its profile at most 180 s')  // scoped to compilers without the feature
  expect(skill).not.toContain('profile_job_bound')  // the feature's name before the coordinator's ruling
  expect(skill).not.toContain('captures its graphs from cold')  // the measured swap, not the engine's mechanism (#856 review)
  expect(skill).not.toContain('reads the cache its boot warmed')  // the map it sends, not the engine's cache (#860 review)
  expect(skill).not.toMatch(/profile_wait[^\n]*\b(should|prefer|worth it when|always profile)\b/)  // facts, never a strategy
  // the coordinator (2026-12-22): --fence had #854's two shapes, so its check's wait and errors read the same way
  for (const fact of ['without feature `fence_wait` the turn waits for its check at most 1800 s', 'With it (sonle5/nexus-compiler#854), the turn waits instead for the check\'s expected duration times the planning margin, as for a profile', 'the request set\'s cold warm pass and the wait for steady decode, the prefill window when asked, and the tool\'s settle', 'Past it the engine is stopped, once, and the record reads what the job or the tool wrote (`ended`)', 'An error anywhere in the check, the fence engine\'s stop included, is the check\'s alone: the turn\'s verdict, its own engines and the rest of its feedback stand']) expect(skill).toContain(fact)
  expect(skill).not.toContain('Once it is up, the turn waits for its check at most 1800 s')  // scoped to compilers without the feature
})

it('the skill states free sockets beyond N, an away fast-tier engine, its booking and its charge as facts (nexus-compiler#820)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#820 (the user's ruling of 2026-12-21 on free sockets beyond the session's N): either tier may run on a
  // free socket, the agent's pick; `--new-engine --away GPUS --hours H` books one for a fast-tier engine with its own 8 nulls, its
  // booking charged whole, idle included, extended or released by `cb booking`. Facts and costs, with no rule for the agent.
  for (const fact of ['With feature `away_engines` (sonle5/nexus-compiler#820), `--new-engine --away <GPU>,… --hours H` boots that engine on GPUs outside the booking instead', 'they are booked from now for H hours with the rest of their CPU socket, and the engine runs under that booking, its pods ending at its end', 'Its nulls pool with no other engine\'s, so it measures its warmup and 8 nulls before its first verdict', 'Without `--hours`, `--away` on the GPUs of the pair\'s own open away booking boots its engine there again and books nothing; with `--hours` it runs that booking on to at least H hours from now; another pair\'s booking there is not reused', 'on GPUs that are not exactly the launch\'s world size on its shape', 'where the GPU-hours of all it books, the rest of the socket included, pass the budget left once every open away booking runs to its end', 'The pair\'s line takes that engine as it takes the pair\'s others while its booking still holds a turn there', 'A turn there that its booking cannot hold runs the booking on by what the turn lacks, or is refused before it starts where another workload holds that time or the budget left does not cover it (sonle5/nexus-compiler#781; feature `extend_in_place`)', '(`engine_until`)', 'a release is refused while a submit holds that booking\'s engine', 'an extension needs the budget left, once every open away booking runs to its end, for its GPU-hours', 'An idle engine there stops shortly before the booking\'s end, at `engine_until`', 'The booking stays open, charged, whatever its turns do, until you release it or it ends', 'one booking is never extended and released in one call', 'its whole socket\'s GPU-hours from its opening until it is released or ends, idle included', '`cb booking --root "$ROOT" --extend <GPU> --hours H` runs the away booking holding that GPU H hours past its end where that time is free', 'gives that away booking back now, stopping its idle engine', 'An extension keeps the engine there warm, also while a submit runs on it (feature `extend_in_place`)', 'runs the rest of its work on the booking as another engine\'s turn of the pair does: without blocks its slow tier, and with `--profile` its profile', '`error: the booking\'s GPUs for its slow tier are mid-submit, and its fast engine\'s are its away booking\'s: submit it again once they end`', 'the final step releases every one first', 'The booking\'s target stays at most N: away bookings are beside it', 'its turns as turns, and the rest of its GPU-hours in `spend.unbilled` while it is open and in `idle_gpu_hours` once it closes', '`booking.away`, in each turn\'s feedback and `cb status`, gives each open one', '(`free_sockets`; feature `away_engines`)', '(`free_until`, null for no other workload\'s reservation there)', '(`gpu_hours_per_hour`, one a GPU, idle included)', '(`fast_start_seconds`: its boot, stock check, warmup and its own 8 nulls, at this session\'s measured times)', '(`slow_opening_seconds`)', '(`band_boots`)', 'Either tier may run there, a block through `--on` and a fast-tier engine through `--away`; the compiler picks neither']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/away_engines[^\n]*\b(should|prefer|always book|book one when)\b/)  // facts, never a strategy
})

it('the skill states a prefill window\'s gap and its re-measure, and an ended boot\'s nulls out of the spread, as facts (nexus-compiler#815)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#815 (the user's ruling of 2026-12-21): a prefill or level window in which no DP rank ran a step for over
  // 0.5 s is measured again once, then void (`prefill_gapped`); a crashed or untrusted boot's nulls leave the pooled spread; facts,
  // the evidence and costs, with no rule for the agent.
  for (const fact of ['`prefill_gapped` (in `promotion.reason` or `not_banked`, as `fast tier: prefill_gapped` or `slow tier: prefill_gapped`; sonle5/nexus-compiler#815; feature `prefill_gap`): a prefill window held a gap, was measured again and held one again', 'A window in which no DP rank ran a step for over 0.5 s in a row holds a gap, and its time per send counts that time at full weight', 'It is measured again at once, as a stall\'s window is, and the job keeps the second window, recording the first in `prefill_remeasured`; a window that holds a stall and a gap is measured again once', 'A second that holds a gap is void and the job fails, after its restore; its error names the stall or gap each attempt held', 'In sonle5/sglang#56\'s and #51\'s 229 clean prefill and level windows the longest such time was 0.29 s, and in #56\'s other 5 it was 0.84 to 14.8 s: 5 of #56\'s 149 windows', 'Each re-measure costs one more prefill window, as a stall\'s does', 'That boot\'s nulls stay in its record, marked `ended` with why, and no longer join the nulls a verdict\'s `spread_pct` is pooled from; an engine stopped at its booking\'s end keeps its nulls there (sonle5/nexus-compiler#815; feature `prefill_gap`)']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/prefill_gapped[^\n]*\b(submit it again|resubmit)\b/)  // a fact, never a rule
})

it('the skill states the fast tier\'s 15 s windows, one length a session and decode\'s level shift as facts (nexus-compiler#821)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#821 (the user's ruling of 2026-12-21): the fast tier's decode and prefill windows run 15 s; a session runs
  // the length its turn 0 recorded; a rerun of turn 0 keeps a measure only at the compiler's fast window and is refused after its
  // record at another. Facts, with no rule for the agent.
  for (const fact of ['The fast tier\'s decode and prefill windows each run 15 s, and the slow tier\'s 150 s.', 'A session\'s fast windows all run the length its turn 0 recorded, `engine.window.window_seconds.fast` in `pod cat "$ROOT/session/allocation.json"`, so a root whose turn 0 ran 30 s windows keeps them (sonle5/nexus-compiler#821; feature `fast_window_15`).', 'A 15 s decode window reads about 0.3% faster than a 30 s one, as the decode period rises through a window, so fast-tier readings compare only within one length; prefill reads no such shift.', '`measure` once it finished, if its depth ran the fast window the compiler runs now (a measure from before sonle5/nexus-compiler#821 records none, so it runs again; feature `fast_window_15`)', 'this session\'s turn 0 recorded another fast window than the compiler now runs, and a session runs one length (sonle5/nexus-compiler#821; feature `fast_window_15`). A turn 0 that has not recorded itself yet runs the compiler\'s length, and its rerun is not refused for it.']) expect(skill).toContain(fact)
})

it('the skill states the buffer-fence check as facts: what it fences, what it cannot see, its record and its cost (nexus-compiler#837)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // sonle5/nexus-compiler#837 (the user's "ok let's do this" of 2026-12-21): `--fence` runs the candidate on the session's fence engine
  // before its fast-tier job or jobs and records each write outside a buffer its file's launches were given; evidence, never a verdict; its
  // limits and its GPU time are facts, with no rule for when to ask for it and no figure from a check.
  for (const fact of ['Add `--fence` to a forward\'s submit to have the launches your file makes checked for writes outside the buffers they were given (sonle5/nexus-compiler#837; feature `buffer_fence`)', 'A write past a buffer can land in memory that is mapped and not read again: it then neither stops the engine nor moves the outputs, so it passes both tiers and banks', 'Before the candidate\'s fast-tier job or jobs, so that a candidate that ends the fast engine is checked too, the candidate is swapped into the session\'s fence engine, which serves your image and launch at the tuned depth, times nothing', 'each storage its tensors view is copied, as the bytes they span (none for a tensor with no elements, whose address a launch can still write at), into a buffer with 64 KiB of fence bytes before it and its own size plus 64 KiB after it', 'the launch runs once, on the copies; the bytes go back; and every fence byte it changed is counted', 'The first launch of each signature', 'A launch inside a graph\'s capture runs as it is and is counted, so a captured shape is fenced only where it also runs outside a capture', 'It cannot see a read outside a buffer, a launch your file does not make itself', 'Nothing the check records changes the turn\'s timings, verdicts, promotion or banking, and it refuses and blocks nothing', 'The fence engine takes the profiling engine\'s place, one per session: a fence check stops a profiling engine, and a profile stops a fence engine', 'the turn waits for its check at most 1800 s', 'A check that leaves the fence engine dead or unhealthy is not the candidate\'s fault (no `engine_crash`, nothing blocked)', 'A check\'s GPU time, its engine\'s boot included, is the turn\'s (`fence.gpu_seconds`, in `cost`)', 'With `--fence`, `fence` gives (sonle5/nexus-compiler#837):', '`never_returned`: launches whose process ended before they returned', '`evidence`: true: the record is evidence; no verdict, promotion, bank or refusal reads it', 'a turn that ends before its check runs (its conformance failed, for one) reads unavailable', '`saturated` when a changed byte reached a fence\'s far end, so the write may run past what was counted', '- **A forward submitted with `--fence`**: before its fast-tier job or jobs, the fence engine\'s GPUs while it checks']) expect(skill).toContain(fact)
  expect(skill).not.toMatch(/--fence[^\n]*\b(should|always|before (you|it) banks?)\b/)  // facts, never a rule
  expect(skill).not.toMatch(/fence[^\n]*(163,840|0\.5 GPU-h|79ad7957)/)  // no figure from a check
  // The reviewer's 12:31Z points: `checks` is one fixed text, a check's own reasons are elsewhere; `gpu_seconds` is GPUs × wall seconds.
  for (const fact of ['the same text in every record. What this check let pass, and why, is in `passed`, `not_fenced` and `unchecked`', 'and the check\'s GPU time: its GPUs times its wall seconds.']) expect(skill).toContain(fact)
  // #823 met (sonle5/nexus-compiler#840 at 905e2568): a device fault the fence check's swap or restore meets ends the check and
  // blocks nothing, and the general bullet says so where it states the block.
  for (const fact of ['ends the check at once in the same way: no `engine_crash`, nothing blocked, and the record\'s `fault` quotes the log\'s fault lines', 'On the fence engine (`--fence`) it ends the check instead, and blocks nothing.']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#843 (merged 2e444f1b): a turn on an away engine (#820) runs its fence check on the booking, under the
  // pair's lock, as it runs its profile.
  expect(skill).toContain('without blocks its slow tier, and with `--profile` its profile (with `--fence`, its fence check too). Those GPUs are the booking\'s')
})

it('names whose each error is, restates a launch past N, reports a block\'s outcome and reads each cluster\'s compiler (nexus-compiler#729)', () => {
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8')
  // Item 2: the compiler names each error's owner; only a platform setup error stops the agent (#720), every other is its to recover.
  for (const fact of ['Its last line names whose it is, `owner: <owner> (<what that owner is>)`', 'Only a `platform_setup` error stops you (sonle5/nexus-compiler#720); every other owner is yours to recover, never a person\'s', '- `own_command`: ', '- `launch`: ', '- `engine`: ', '- `other_workloads`: ', '- `fixed_parts`: ', '- `platform_setup`: ', "compiler-bench cannot tell a commit that does not compile from a builder that failed, so the log tail tells", 'names no owner: read its log tail']) expect(skill).toContain(fact)
  // ⚑1 (the user, 2026-12-16): a launch past the issue's N is restated within N, from the refusal turn 0 records, never a person's.
  for (const fact of ['Turn 0 recorded it in `$ROOT/session/launch_refusal.json`, as it records a parser refusal', 'take the closest one the parser accepts and SGLang serves within the issue\'s GPUs', 'ask on the issue only when you cannot reach a launch the start image parses and SGLang serves within the issue\'s GPUs', 'and SGLang serves it on at most the issue\'s GPUs, prefill+decode servers summed']) expect(skill).toContain(fact)
  // Item 3: a block says why and where it rolled, and how it ended.
  for (const fact of ['the ticket in line (`in_line`', '(`needs`) against the seconds the block held then (`holds`)', '(`next_opens`)', "each ticket's next block and when it opens (`to`)", 'A block that opened records its `outcome` when it ends, and so does one that rolled because its runner was gone; a block revoked before it opened records none', '`foreign` another workload\'s load on the socket, `phases` our own engines there, `gaps` a stretch with no fresh busy reading', 'and each block that recorded an `outcome`, with it']) expect(skill).toContain(fact)
  // Item 4: each cluster's compiler and the features this skill marks.
  for (const fact of ["that cluster's compiler (`compiler`: its `commit`, `image` and `features`)", 'A passage marked with a feature (`feature x`) holds only on a cluster whose `cb status` lists `x` in `compiler.features`']) expect(skill).toContain(fact)
  for (const feature of ['decode_rows', 'window_ranks', 'repeat_host_ms', 'error_owner', 'past_n_restated', 'block_outcome', 'gateway_faults', 'null_reruns', 'void_sources', 'turn_errors', 'lock_steps', 'boot_logs']) expect(skill).toContain(`feature \`${feature}\``)
  // sonle5/nexus-compiler#728's follow-up: a submit's other steps under the lock wait on none; a fault defers the step, counted.
  expect(skill).toContain('the boot before\'s logs (`server_final.log`, `engine_serve.log`) and its nulls move to `engines/<id>/boots/<that boot\'s id>/`')
  expect(skill).toContain('its row\'s `judged_in` is `parked` and its `not_banked` `withdrawn while parked, no block booked for it`')
  for (const fact of ['A submit\'s other steps there wait on none either (sonle5/nexus-compiler#728; feature `lock_steps`)', 'has `promotion.awaiting.block` null, its ticket queued again at the next submit', '`deferred`, the steps a fault deferred']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#728's scope add: a crashed engine's row names its log's last exception, every turn row its error's owner; and
  // #589's reuse by content key, --lock among the recorded reproductions.
  for (const fact of ['`Its engine\'s last exception, in engines/<id>/server_final.log: <class>: <message>`', 'A turn\'s row names whose its `error` is in `owner`', 'Its reproduction reuses a recorded one by content key (sonle5/nexus-compiler#589): a sibling session root\'s lock, or the lock `--lock` names']) expect(skill).toContain(fact)
  expect(skill).not.toContain('else the issue\'s lock (`--lock`) once every input it records is this session\'s')
  // sonle5/nexus-compiler#728 with #731: a re-book and a booking change, which hold the session's lock, wait on none; one that meets a fault fails at
  // once with a retry-later error saying since when and how often, as `cb status` does.
  for (const fact of ['a booking or release call of turn 0, the final, a block or an engine\'s stop', 'A submit\'s growth and re-book of the booking and `cb booking`, which hold the session\'s lock, wait on none', '`error: the booking is booked again (R20) once the booking gateway answers: submit again then (…)`', '`failing since <time>, <n> failed attempts: <the gateway\'s answer>`', '`error: the booking changes once the booking gateway answers: run compiler-bench booking again then (…)`', '(`gateway_faults`, above, or null; feature `gateway_faults`)']) expect(skill).toContain(fact)
  // sonle5/nexus-compiler#728: a GPUardian fault waited out, a lasting one's error, a step's own error with its release's note, a booking
  // left unreleased for zero's rerun, and what a rerun keeps (#619).
  for (const fact of ['waits it out for up to 600 s from its first failure', '`[gateway] answered again N s after its first failure: a transient GPUardian fault (#728)`', '`It went on for N s from <time>: a lasting GPUardian fault, not a transient one (#728)`', '`Its booking\'s release failed too: …`', 'ending `session namespace <namespace> deleted. a rerun of zero releases it first`', 'The next turn 0 run releases it before it books anything', '`lock_source.json`\'s `kept` names what it kept', '`[measure] null job <job> on <engine> was void for isolation: queued again as <job> (#728)`', 'An engine ended at its booking\'s end ends turn 0 instead, `other_workloads`', '`foreign_gpus`', '(a GPU the session books)']) expect(skill).toContain(fact)
  // ⚑13 (the user, 2026-12-16): the server's running-request limit is no lever, as InferenceX fixes the client side; the tiers keep
  // judging every candidate at turn 0's regime (#632), so the regime text stays.
  expect(skill).not.toContain('running-request')
  for (const fact of ['for example a launch that caps running requests or batch sizes', '`regime_refused` (in `promotion.reason`, or a job\'s error)']) expect(skill).toContain(fact)
  // ⚑12 (the user, 2026-12-16): the budget split stays, the paper's mechanism told to the agent.
  expect(skill).toContain('Split the budget: spend at most a third of it on setup turns, and keep at least half for forwards.')
})

/** sonle5/nexus-compiler#729: every string nexus-compiler's Python holds, at a commit of a checkout: each string, f-string (a field as \0)
 * and `+` of them, either branch of a conditional, its spaces collapsed. */
const LITERALS = `
import ast, json, subprocess, sys
root, ref = sys.argv[1], sys.argv[2]
def texts(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, ast.JoinedStr):
        return ["".join(p.value if isinstance(p, ast.Constant) else "\\0" for p in node.values)]
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return [a + b for a in texts(node.left) for b in texts(node.right)][:64]
    if isinstance(node, ast.IfExp):
        return texts(node.body) + texts(node.orelse)
    return ["\\0"]
git = lambda *args: subprocess.run(["git", "-C", root, *args], capture_output=True, text=True, check=True).stdout
found = set()
for name in git("ls-tree", "-r", "--name-only", ref, "nexus_compiler").split():
    if name.endswith(".py"):
        for node in ast.walk(ast.parse(git("show", ref + ":" + name))):
            if isinstance(node, (ast.Constant, ast.JoinedStr, ast.BinOp, ast.IfExp)):
                found |= {" ".join(text.split()) for text in texts(node) if text != "\\0"}
print(json.dumps(sorted(found)))
`
/** The nexus-compiler checkout: NEXUS_COMPILER_DIR, else the one beside this repository's main worktree; none: undefined. */
function compilerCheckout(): string | undefined {
  if (process.env.NEXUS_COMPILER_DIR) return process.env.NEXUS_COMPILER_DIR
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' }).trim()
  const beside = join(common, '..', '..', 'nexus-compiler')
  if (existsSync(join(beside, '.git'))) return beside
  console.warn(`no nexus-compiler checkout at ${beside} and no NEXUS_COMPILER_DIR: the skill's quoted errors go unchecked (nexus-compiler#729)`)
  return undefined
}
const COMPILER = compilerCheckout()

/** The last nexus-compiler main this skill describes: none after it is deployed before sonle5/nexus-compiler#874's part 9, which takes the
 * skill out and the test below with it. */
const DESCRIBED = '17245b785057b7e9d21395c0e8b70d5a812cbba8'

it.skipIf(COMPILER === undefined)('quotes only errors nexus-compiler prints, at the commit the skill describes (nexus-compiler#729)', () => {
  // Each `error: …` the skill quotes, past what it leaves to the compiler's values (an ellipsis, a <name>, a capital standing alone, a
  // number), is in one of nexus-compiler's strings at NEXUS_COMPILER_REF (default DESCRIBED; fetch it first). An error the compiler does
  // not print sends the agent on a route nothing takes (sonle5/sglang#48's stall, the principle audit's items 1 and 2).
  const skill = readFileSync(join(dir, 'skill-compiler-bench.md'), 'utf8').replace(/```[\s\S]*?```/g, '')
  const literals: string[] = JSON.parse(execFileSync('python3', ['-c', LITERALS, COMPILER!, process.env.NEXUS_COMPILER_REF ?? DESCRIBED], { encoding: 'utf8', maxBuffer: 1 << 28 }))
  const quoted = [...skill.matchAll(/`(error: [^`\n]+)`/g)].map(match => match[1]!)
  expect(quoted.length).toBeGreaterThan(30)
  const placeholder = /…|'?<[^<>]*>'?|\b[A-Z]\b|(?<![#\w.])\d+(?:\.\d+)?(?!\w)/
  const missing = quoted.flatMap(quote => quote.slice('error: '.length).split(placeholder)
    .map(part => part.replace(/^[ ,.:;()]+|[ ,.:;()]+$/g, ''))
    .filter(part => part.length >= 12 && !literals.some(text => text.includes(part)))
    .map(part => `${quote} lacks ${part}`))
  expect(missing).toEqual([])
})
