import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PromptConfigSchema, defaultPrompts } from '../src/app/prompts.ts'
import { ExecutorConfigSchema, PolicyConfigSchema } from '../src/policy.ts'
import { githubKind } from '../src/sources/github.ts'

const dir = join(import.meta.dirname, '../examples/supercompiler')
const json = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8'))
const prepare = readFileSync(join(dir, 'prepare.sh'), 'utf8')

it('parses every supercompiler settings block and fits the prepare command in the executor', () => {
  const executor = ExecutorConfigSchema.parse({ ...json('executor.json') as object, prepare })
  expect(executor.blockedCommands).not.toContain('kubectl')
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
  expect(prompts.skills['compiler-bench']).toContain('kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench')
})

/** Runs prepare.sh with stub `gh`, `git` and `kubectl` that log their arguments, on an issue body. */
const START_COMMIT = '64beae2f9f'.padEnd(40, '0')
function runPrepare(body: string, { pushed = true, fetchError = undefined as string | undefined } = {}): { status: number; output: string; log: string; marker: string } {
  const root = mkdtempSync(join(tmpdir(), 'supercompiler-'))
  const bin = join(root, 'bin'), ticket = join(root, 'work', 'tune-1'), log = join(root, 'log')
  mkdirSync(bin); mkdirSync(join(root, 'work'))
  writeFileSync(join(root, 'body'), body)
  const stub = (name: string, script: string) => { writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${script}\n`); chmodSync(join(bin, name), 0o755) }
  stub('gh', `cat "${join(root, 'body')}"`)
  // Without `pushed`, the fork has no Ticket branch yet, so fetching it fails as git does for a missing ref; `fetchError`
  // fails it for another reason. `rev-parse --verify` resolves the fetched default branch to START_COMMIT.
  const agentFetch = pushed ? 'true' : `echo "fatal: ${fetchError ?? "couldn't find remote ref refs/heads/agent/tune-1"}" >&2; exit 128`
  stub('git', `case "$*" in *"refs/heads/agent/"*) ${agentFetch};; *"worktree add"*) mkdir -p "${ticket}";; *"rev-parse --verify"*) echo ${START_COMMIT};; *rev-parse*) echo "${join(root, 'exclude')}";; esac`)
  stub('kubectl', '')
  try {
    const output = execFileSync('sh', ['-c', prepare], { cwd: join(root, 'work'), encoding: 'utf8', stdio: 'pipe', env: { PATH: `${bin}:/usr/bin:/bin`,
      HOME: root, DSH_SUPERAGENT_DIR: ticket, DSH_SUPERAGENT_NAME: 'tune-1', DSH_SUPERAGENT_TICKET: 't1', DSH_SUPERAGENT_GITHUB_NUMBER: '7',
      DSH_SUPERAGENT_GITHUB_REPOSITORY: 'sonle5/sglang' } })
    return { status: 0, output, log: readFileSync(log, 'utf8'), marker: readFileSync(join(ticket, '.compiler-bench.json'), 'utf8') }
  } catch (error) {
    const failed = error as { status: number; stderr: string }
    return { status: failed.status, output: failed.stderr, log: readFileSync(log, 'utf8'), marker: '' }
  }
}
const issue = (budget: string) => `### Launch command or task row\n\ndsv41flash-mi355x\n\n### GPU-hour budget\n\n${budget}\n\n### Start root\n\n`
  + '/data/sc-run/start/dsv41flash-mi355x-vs-b300\n'

// Each run starts a shell and its stubs, which a loaded test machine can take seconds for.
it('prepare reads the budget from the issue, creates the Ticket worktree and starts turn 0 with it', { timeout: 30_000 }, () => {
  const run = runPrepare(issue('2.5'))
  expect(run.status).toBe(0)
  expect(run.log).toContain('gh issue view 7 -R sonle5/sglang --json body --jq .body')
  expect(run.log).toMatch(/git -C \S+sglang-fork worktree add -B agent\/tune-1 \S+tune-1 refs\/dsh-superagent\/t1/)
  expect(run.log).toMatch(new RegExp(String.raw`kubectl exec -i -n supercompiler nexus-compiler -- sh -c .* sh \/data\/sc-run\/supercompiler\/tune-1 \/data\/sc-run\/start\/dsv41flash-mi355x-vs-b300 2.5 ${START_COMMIT}$`, 'ms'))
  expect(run.log).toContain('--commit "$4" --task "$2/task.json"')
  // The platform books the GPUs in turn 0 itself; the issue names no allocation.
  expect(run.log).not.toContain('--allocation')
  expect(JSON.parse(run.marker)).toEqual({ root: '/data/sc-run/supercompiler/tune-1', issue: 7, budget_gpu_hours: 2.5, start_commit: START_COMMIT })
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
  expect(broken.output).toContain('fetching the Ticket branch')
  expect(broken.log).not.toMatch(/worktree add|^kubectl /m)
})

it('prepare fails clearly, before any worktree or pod command, when the budget is missing or not a positive number', { timeout: 30_000 }, () => {
  for (const [budget, message] of [['_No response_', 'has no GPU-hour budget'], ['two', 'is not a number'], ['02.5', 'is not a number'], ['0', 'must be above 0']]) {
    const run = runPrepare(issue(budget!))
    expect(run.status).toBe(1)
    expect(run.output).toContain(message)
    expect(run.log).not.toMatch(/^(git|kubectl) /m)
  }
})
