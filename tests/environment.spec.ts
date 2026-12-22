import { execFile, spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SENSITIVE_ENV_PATTERN, type SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { GIT_LOCATION, NO_PUSH, TICKET_TMPDIR, WORKER_MARKER, agentIdentity, agentVariables, credentialHelper, markReview, reviewTickets, runAsWorker, ticketTemp,
  unmarkReview, verifyDirectory, withoutDirectory, workerBin, workerGitConfig, writeEnvironment }
  from '../src/infra/environment.ts'
import { CliError } from '../src/infra/commands.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'

// Git and shell subprocesses can exceed the 5s default timeout when the test suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let dir: string
const program = (path: string, body: string): string => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path }
type CheckRun = { name: string; status: string; conclusion: string | null }
type CommitStatus = { context: string; state: string }
type Review = { id: number; user: { login: string }; commit_id: string; state: string }
/**
 * Fake agent CLI body: answers the head-commit and review lookups of pull request 7 with these logins, check runs, commit
 * statuses and reviews, applying the shim's own `--jq` filter to them, and echoes every other call.
 */
const headOf = (author: string, committer: string, runs: CheckRun[] = [], statuses: CommitStatus[] = [], reviews: Review[] = []): string => `case "$*" in
  "pr view "*"--json url,headRefOid"*) echo "https://github.com/o/r/pull/7 abc123";;
  "api repos/o/r/pulls/7 --jq .head.sha") echo abc123;;
  "api repos/o/r/commits/abc123 "*) printf '%s\\n%s\\n' ${author} ${committer};;
  "api repos/o/r/commits/abc123/check-runs --paginate --jq "*) shift 4; echo '${JSON.stringify({ check_runs: runs })}' | jq -r "$1";;
  "api repos/o/r/commits/abc123/status --paginate --jq "*) shift 4; echo '${JSON.stringify({ statuses })}' | jq -r "$1";;
  "api repos/o/r/pulls/7/reviews --paginate --jq "*) shift 4; echo '${JSON.stringify(reviews)}' | jq -r "$1";;
  *) for arg; do printf "%s|" "$arg"; done;;
esac`
/** Worker shell environment after DSH strips credential-shaped variables. */
const workerEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !SENSITIVE_ENV_PATTERN.test(entry[0])))
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'environment-')); mkdirSync(join(dir, 'real')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('worker shims', () => {
  it('run a wrapper that calls `gh` by name without reaching the shim again, and keep the caller\'s other PATH entries', async () => {
    program(join(dir, 'real', 'gh'), 'echo "{\\"login\\":\\"agent-bot\\",\\"config\\":\\"$GH_CONFIG_DIR\\",\\"path\\":\\"$PATH\\"}"')
    const wrapper = program(join(dir, 'gh-agent'), `GH_CONFIG_DIR=${dir}/agent-config exec gh "$@"`)
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: wrapper }, feishu: undefined }), [], [])
    const bin = workerBin(dir)
    const path = [bin, join(dir, 'venv'), join(dir, 'real'), '/usr/bin', '/bin'].join(':')
    const { stdout } = await exec('gh', ['api', 'user'], { env: { PATH: path }, timeout: 10_000 })
    expect(JSON.parse(stdout)).toEqual({ login: 'agent-bot', config: `${dir}/agent-config`, path: [join(dir, 'venv'), join(dir, 'real'), '/usr/bin', '/bin'].join(':') })
  })
  it('strip the shim directory from PATH under another spelling, and fail instead of running again when PATH still reaches it', async () => {
    program(join(dir, 'real', 'gh'), 'echo real')
    const wrapper = program(join(dir, 'gh-agent'), 'exec gh "$@"')
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: wrapper }, feishu: undefined }), [], [])
    const bin = workerBin(dir)
    symlinkSync(bin, join(dir, 'bin-link'))
    for (const spelling of [`${bin}/`, join(dir, 'bin-link')]) {
      const { stdout } = await exec('gh', ['api', 'user'], { env: { PATH: [spelling, join(dir, 'real'), '/usr/bin', '/bin'].join(':') }, timeout: 20_000 })
      expect(stdout).toBe('real\n')
    }
    // A wrapper that puts the shim directory back on PATH would otherwise exec the shim and itself without end.
    program(wrapper, `PATH=${bin}:$PATH exec gh "$@"`)
    await expect(exec(join(bin, 'gh'), ['api', 'user'], { env: { PATH: [bin, join(dir, 'real'), '/usr/bin', '/bin'].join(':') }, timeout: 20_000 }))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('reached itself again') })
  })
  it('make `lark-cli` fail without a Feishu bot and each blocked command fail with the agent\'s login', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), ['personal-gh'], [])
    const bin = workerBin(dir)
    await expect(exec(join(bin, 'lark-cli'), ['im', '+chat-list'])).rejects.toMatchObject({ code: 1, stderr: 'lark-cli is unavailable: this installation has no Feishu bot.\n' })
    await expect(exec(join(bin, 'personal-gh'), [])).rejects.toMatchObject({ code: 1, stderr: 'personal-gh is blocked in this installation; use gh, which acts as agent-bot.\n' })
  })
  it('keep `gh`, `git` and `lark-cli` working when the blocked commands name the commands workers need', async () => {
    const gh = program(join(dir, 'gh-agent'), 'echo gh "$@"'), lark = program(join(dir, 'lark-bot'), 'echo lark "$@"')
    const base = testDeployment()
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...base.github, cli: gh }, feishu: { ...base.feishu!, cli: lark } }), ['gh', 'git', 'lark-cli'], [])
    const bin = workerBin(dir)
    expect([(await exec(join(bin, 'gh'), ['api', 'user'])).stdout, (await exec(join(bin, 'lark-cli'), ['im'])).stdout]).toEqual(['gh api user\n', 'lark im\n'])
    program(join(dir, 'real', 'git'), 'echo git "$@"')
    expect((await exec(join(bin, 'git'), ['status'], { env: { PATH: [bin, join(dir, 'real'), '/usr/bin', '/bin'].join(':') } })).stdout).toBe('git status\n')
  })
  it('refuse `git push` in a review ticket\'s directory and below it, and run every other git command', async () => {
    program(join(dir, 'real', 'git'), 'echo "git $* in $(pwd -P)"')
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), [], [])
    const bin = workerBin(dir)
    const review = join(realpathSync(dir), 'tickets', 'review'), other = join(realpathSync(dir), 'tickets', 'other')
    mkdirSync(join(review, 'sub'), { recursive: true }); mkdirSync(other)
    symlinkSync(review, join(dir, 'review-link'))
    await markReview(dir, 'review', join(dir, 'review-link'))
    const env = { PATH: [bin, join(dir, 'real'), '/usr/bin', '/bin'].join(':') }
    const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env, timeout: 10_000 })
    for (const [cwd, args] of [[review, ['push']], [join(review, 'sub'), ['push', 'origin', 'HEAD']], [join(dir, 'review-link'), ['-c', 'a=b', 'push']],
      [other, ['-C', review, 'push']], [other, ['-C', '..', '-C', 'review/sub', 'push']], [other, ['--git-dir', join(review, '.git'), 'push']],
      [other, [`--work-tree=${review}`, 'push']]] as const) {
      await expect(git(cwd, ...args)).rejects.toMatchObject({ code: 1, stderr: `${NO_PUSH}\n` })
    }
    expect((await git(review, 'status')).stdout).toBe(`git status in ${review}\n`)
    expect((await git(review, '-c', 'push.default=current', 'log')).stdout).toBe(`git -c push.default=current log in ${review}\n`)
    expect((await git(other, 'push')).stdout).toBe(`git push in ${other}\n`)
    // A sibling whose name starts with the review directory's name is not below it.
    mkdirSync(`${review}-2`)
    expect((await git(`${review}-2`, 'push')).stdout).toBe(`git push in ${review}-2\n`)
    await unmarkReview(dir, 'review')
    await unmarkReview(dir, 'review')
    expect(readdirSync(reviewTickets(dir))).toEqual([])
    expect((await git(review, 'push')).stdout).toBe(`git push in ${review}\n`)
  })
  it('mark the bodies of comments and reviews the worker posts, so the Source does not read them as a person\'s', async () => {
    const gh = program(join(dir, 'gh-agent'), headOf('alice', 'web-flow'))
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: gh }, feishu: undefined }), [], [])
    const run = async (...args: string[]) => (await exec(join(workerBin(dir), 'gh'), args)).stdout.split('|').slice(0, -1)
    const marked = (body: string) => body ? `${body}\n\n${WORKER_MARKER}` : WORKER_MARKER
    writeFileSync(join(dir, 'body.md'), 'From a file\n')
    expect(await run('pr', 'review', '7', '--approve')).toEqual(['pr', 'review', '7', '--approve', '--body', marked('')])
    expect(await run('pr', 'review', '7', '--request-changes', '-b', 'Fix it')).toEqual(['pr', 'review', '7', '--request-changes', '-b', marked('Fix it')])
    expect(await run('pr', 'comment', '7', '--body=Done here')).toEqual(['pr', 'comment', '7', `--body=${marked('Done here')}`])
    expect(await run('issue', 'comment', '7', '--body-file', join(dir, 'body.md'))).toEqual(['issue', 'comment', '7', '--body', marked('From a file')])
    expect(await run('api', 'repos/o/r/pulls/7/comments/1/replies', '--method', 'POST', '-f', 'body=Declined: no')).toEqual(
      ['api', 'repos/o/r/pulls/7/comments/1/replies', '--method', 'POST', '-f', `body=${marked('Declined: no')}`])
    expect(await run('api', 'repos/o/r/issues/7/comments', '-F', `body=@${join(dir, 'body.md')}`)).toEqual(['api', 'repos/o/r/issues/7/comments', '-F', `body=${marked('From a file')}`])
    expect(await run('pr', 'comment', '7', '-bShort')).toEqual(['pr', 'comment', '7', `-b${marked('Short')}`])
    expect(await run('pr', 'review', '7', '--approve', `-F${join(dir, 'body.md')}`)).toEqual(['pr', 'review', '7', '--approve', '--body', marked('From a file')])
    expect(await run('issue', 'close', '5', '-r', 'completed', '-c', 'Closed: verified')).toEqual(['issue', 'close', '5', '-r', 'completed', '-c', marked('Closed: verified')])
    expect(await run('pr', 'close', '5', '--comment=Superseded by #9')).toEqual(['pr', 'close', '5', `--comment=${marked('Superseded by #9')}`])
    expect(await run('issue', 'reopen', '5', '--comment', 'Back')).toEqual(['issue', 'reopen', '5', '--comment', marked('Back')])
    expect(await run('pr', 'reopen', '5', '-cBack')).toEqual(['pr', 'reopen', '5', `-c${marked('Back')}`])
    expect(await run('pr', 'close', '5')).toEqual(['pr', 'close', '5'])
    expect(await run('api', 'repos/o/r/pulls/7/reviews', '--field=body=Summary', '-f', 'comments[][path]=a.ts', '--raw-field=comments[][body]=Inline', '-fbody=x')).toEqual(
      ['api', 'repos/o/r/pulls/7/reviews', `--field=body=${marked('Summary')}`, '-f', 'comments[][path]=a.ts', `--raw-field=comments[][body]=${marked('Inline')}`, `-fbody=${marked('x')}`])
    await expect(exec(join(workerBin(dir), 'gh'), ['issue', 'comment', '7', '--body-file', join(dir, 'missing.md')])).rejects.toMatchObject({ code: 1 })
    await expect(exec(join(workerBin(dir), 'gh'), ['api', 'x', `--field=body=@${join(dir, 'missing.md')}`])).rejects.toMatchObject({ code: 1 })
    // `gh api --input` sends a JSON file as is; the shim passes a copy with its bodies marked.
    const input = program(join(dir, 'gh-input'), 'for a; do case $a in --input=*) f=${a#--input=};; esac; [ "$p" = 1 ] && f=$a; p=; [ "$a" = --input ] && p=1; done; cat "$f"')
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: input }, feishu: undefined }), [], [])
    const sent = async (...args: string[]) => JSON.parse((await exec(join(workerBin(dir), 'gh'), args)).stdout) as object
    writeFileSync(join(dir, 'review.json'), JSON.stringify({ body: 'All six items fixed', comments: [{ path: 'a.ts', body: 'Inline' }] }))
    expect(await sent('api', 'repos/o/r/pulls/7/reviews', '--method', 'POST', '--input', join(dir, 'review.json'))).toEqual(
      { body: marked('All six items fixed'), comments: [{ path: 'a.ts', body: marked('Inline') }] })
    writeFileSync(join(dir, 'comment.json'), JSON.stringify({ body: 'Done' }))
    expect(await sent('api', 'repos/o/r/issues/7/comments', `--input=${join(dir, 'comment.json')}`)).toEqual({ body: marked('Done') })
    writeFileSync(join(dir, 'label.json'), JSON.stringify({ labels: ['bug'] }))
    expect(await sent('api', 'repos/o/r/issues/7/labels', '--input', join(dir, 'label.json'))).toEqual({ labels: ['bug'] })
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: gh }, feishu: undefined }), [], [])
    expect(await run('pr', 'view', '7', '--body', 'x')).toEqual(['pr', 'view', '7', '--body', 'x'])
    expect(await run('api', 'graphql', '-f', 'query=x', '-f', 'title=body=y')).toEqual(['api', 'graphql', '-f', 'query=x', '-f', 'title=body=y'])
    // `gh` accepts `-R`/`--repo` before and between the subcommand words; a repo that reads like a subcommand is skipped as a value.
    expect(await run('-R', 'o/r', 'pr', 'comment', '7', '--body', 'x')).toEqual(['-R', 'o/r', 'pr', 'comment', '7', '--body', marked('x')])
    expect(await run('--repo', 'o/r', 'issue', 'comment', '7', '-b', 'x')).toEqual(['--repo', 'o/r', 'issue', 'comment', '7', '-b', marked('x')])
    expect(await run('--repo=o/r', 'pr', 'review', '7', '--approve')).toEqual(['--repo=o/r', 'pr', 'review', '7', '--approve', '--body', marked('')])
    expect(await run('-Ro/r', 'issue', 'close', '5', '-c', 'x')).toEqual(['-Ro/r', 'issue', 'close', '5', '-c', marked('x')])
    expect(await run('pr', '-R', 'o/r', 'comment', '7', '--body', 'x')).toEqual(['pr', '-R', 'o/r', 'comment', '7', '--body', marked('x')])
    expect(await run('-R', 'pr', 'pr', 'view', '7', '--body', 'x')).toEqual(['-R', 'pr', 'pr', 'view', '7', '--body', 'x'])
    expect(await run('-R', 'o/r', 'api', 'repos/o/r/issues/7/comments', '-f', 'body=text')).toEqual(
      ['-R', 'o/r', 'api', 'repos/o/r/issues/7/comments', '-f', `body=${marked('text')}`])
  })
  it('refuse an approval of a pull request whose head commit the agent account authored or committed', async () => {
    const log = join(dir, 'gh.log')
    const shim = join(workerBin(dir), 'gh')
    const setup = async (author: string, committer: string) => {
      const gh = program(join(dir, 'gh-agent'), `echo "$*" >> ${log}\n${headOf(author, committer)}`)
      await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: gh }, feishu: undefined }), [], [])
    }
    for (const [author, committer] of [['agent-bot', 'web-flow'], ['alice', 'Agent-Bot']] as const) {
      await setup(author, committer)
      // `gh` accepts its global flags before the subcommand, so each of these reaches the same review; a guard that read
      // only the first two arguments would let the `-R`/`--repo` forms through.
      for (const args of [
        ['pr', 'review', '7', '--approve'],
        ['pr', 'review', '-a', '-b', 'Looks good', '7', '--repo', 'o/r'],
        ['pr', 'review', '--repo=o/r', '7', '-a'],
        ['-R', 'o/r', 'pr', 'review', '7', '--approve'],
        ['--repo', 'o/r', 'pr', 'review', '7', '--approve'],
        ['--repo=o/r', 'pr', 'review', '7', '-a'],
        ['pr', 'review', '7', '--approve=true'],
        // `gh` reads bundled short flags one letter at a time, with a value-taking letter consuming the rest or the next word.
        ['pr', 'review', '7', '-ab', 'LGTM'],
        ['pr', 'review', '7', '-ra', 'LGTM'],
        ['pr', 'review', '7', '-bLGTM', '-a'],
        ['-Ro/r', 'pr', 'review', '7', '-ab', 'LGTM'],
      ]) {
        await expect(exec(shim, args)).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('agent-bot authored or committed the head commit') })
      }
    }
    expect(readFileSync(log, 'utf8')).toContain('pr view 7 --repo o/r --json url,headRefOid')
    expect(readFileSync(log, 'utf8')).toContain('api repos/o/r/commits/abc123')
    expect(readFileSync(log, 'utf8')).not.toContain('pr review')
    // A flag value that reads like the subcommand must not move where the subcommand is found.
    await expect(exec(shim, ['pr', 'review', '7', '--approve', '-b', 'pr review'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('agent-bot authored or committed the head commit') })
    await setup('alice', 'web-flow')
    expect((await exec(shim, ['pr', 'review', '7', '--request-changes', '-b', 'Fix it'])).stdout).toContain('pr|review|7|--request-changes|')
    expect((await exec(shim, ['pr', 'review', '7', '--approve'])).stdout).toContain('pr|review|7|--approve|')
    const broken = program(join(dir, 'gh-agent'), 'case "$1 $2" in "pr view") exit 1;; esac\nfor arg; do printf "%s|" "$arg"; done')
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: broken }, feishu: undefined }), [], [])
    await expect(exec(shim, ['pr', 'review', '7', '--approve'])).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('could not read') })
  })
  it('refuse an approval while a pull request named in a body that says another merges first has not merged, and send it once each has', async () => {
    const log = join(dir, 'gh.log')
    const shim = join(workerBin(dir), 'gh')
    const issue = (path: string, value: object | 'unreadable') => value === 'unreadable' ? `  "api repos/${path} --jq "*) exit 1;;`
      : `  "api repos/${path} --jq "*) shift 3; echo '${JSON.stringify(value)}' | jq -r "$1";;`
    const setup = async (body: readonly string[], six: object | 'unreadable') => {
      writeFileSync(log, '')
      const cases = [`  "api repos/o/r/pulls/7 --jq .body") printf '%s\\n' ${body.map(line => `'${line}'`).join(' ')};;`,
        issue('x/y/issues/5', {}), issue('x/y/issues/6', six)]
      const gh = program(join(dir, 'gh-agent'), `echo "$*" >> ${log}\n${headOf('alice', 'web-flow').replace('  *) for arg;', `${cases.join('\n')}\n  *) for arg;`)}`)
      await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: gh }, feishu: undefined }), [], [])
    }
    const merged = { pull_request: { merged_at: '2026-12-20T13:47:38Z' } }, open = { pull_request: { merged_at: null } }
    // As in sonle5/dsh-superagent-prototype#248, the sentence saying merges first refers to x/y#6, named in the sentence
    // before it. The body also names issue x/y#5, this pull request as o/r#7, and #9, a number in another repository.
    const dependent = ['Refs x/y#5 and its compiler PR, x/y#6 (head `c78064fb`).', 'That PR merges first, and this one', 'right after it. See #9 and o/r#7.']
    await setup(dependent, open)
    await expect(exec(shim, ['pr', 'review', '7', '--approve'])).rejects.toMatchObject({ code: 1, stdout: '',
      stderr: expect.stringContaining('x/y#6 has not merged, and the body says another pull request merges first') })
    expect((await exec(shim, ['pr', 'review', '7', '--request-changes', '-b', 'Waits for x/y#6'])).stdout).toContain('pr|review|7|--request-changes|')
    await setup(['x/y#6 must merge first.'], open)
    await expect(exec(shim, ['pr', 'review', '7', '--approve'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('x/y#6 has not merged') })
    await setup(dependent, 'unreadable')
    await expect(exec(shim, ['pr', 'review', '7', '--approve'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('could not read x/y#6') })
    await setup(dependent, merged)
    expect((await exec(shim, ['pr', 'review', '7', '--approve'])).stdout).toContain('pr|review|7|--approve|')
    expect(readFileSync(log, 'utf8')).toContain('api repos/x/y/issues/5 --jq')
    expect(readFileSync(log, 'utf8')).not.toMatch(/repos\/o\/r\/issues\/[79] /)
    // The body of the pull request that merges first, as in sonle5/nexus-compiler#790, names the one that merges after it,
    // and so can a body that says nothing merges first; neither waits for that pull request.
    for (const body of [['The skill PR is x/y#6; this one merges first, then it.'], ['This PR must merge', 'first; x/y#6 follows.'], ['Refs x/y#6.']]) {
      await setup(body, open)
      expect((await exec(shim, ['pr', 'review', '7', '--approve'])).stdout).toContain('pr|review|7|--approve|')
      expect(readFileSync(log, 'utf8')).not.toContain('issues/6')
    }
  })
  it('refuse an approval while a head-commit check that is no review gate fails or still runs', async () => {
    const shim = join(workerBin(dir), 'gh')
    const gates = ['weighted approval decision', 'weighted approval']
    const setup = async (runs: CheckRun[], statuses: CommitStatus[], body?: string) => {
      const gh = program(join(dir, 'gh-agent'), body ?? headOf('alice', 'web-flow', runs, statuses))
      await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: gh }, feishu: undefined }), [], gates)
    }
    const green: CheckRun = { name: 'test', status: 'completed', conclusion: 'success' }
    const refusals: [CheckRun[], CommitStatus[], string][] = [
      [[green, { name: 'build', status: 'completed', conclusion: 'failure' }], [], 'build'],
      [[green, { name: 'e2e', status: 'in_progress', conclusion: null }], [], 'e2e'],
      [[green], [{ context: 'ci/lint', state: 'pending' }], 'ci/lint'],
      [[green, { name: 'lint', status: 'completed', conclusion: 'cancelled' }], [], 'lint'],
    ]
    for (const [runs, statuses, name] of refusals) {
      await setup(runs, statuses)
      await expect(exec(shim, ['pr', 'review', '7', '--approve'])).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining(name) })
      // Requesting changes stays possible while checks are red, since that is how the reviewer reports them.
      expect((await exec(shim, ['pr', 'review', '7', '--request-changes', '-b', 'Fix it'])).stdout).toContain('pr|review|7|--request-changes|')
    }
    // `action_required` is GitHub's conclusion for a run waiting on a person, not a failure, so it never blocks a review even
    // under a name no gate lists: the reviewer's approval is the person it waits for. A failed run under the same name does.
    await setup([green, { name: 'approve me', status: 'completed', conclusion: 'action_required' }], [])
    expect((await exec(shim, ['pr', 'review', '7', '--approve'])).stdout).toContain('pr|review|7|--approve|')
    await setup([green, { name: 'approve me', status: 'completed', conclusion: 'failure' }], [])
    await expect(exec(shim, ['pr', 'review', '7', '--approve'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('approve me') })
    // The review gates wait for this approval, so their own pending state must not block it.
    await setup([green, { name: 'skip', status: 'completed', conclusion: 'skipped' }, { name: 'weighted approval decision', status: 'in_progress', conclusion: null }],
      [{ context: 'weighted approval', state: 'pending' }, { context: 'ci/lint', state: 'success' }])
    expect((await exec(shim, ['pr', 'review', '7', '--approve'])).stdout).toContain('pr|review|7|--approve|')
    // A gate that publishes both a status and a check run: the status is pending and the run concluded `action_required`,
    // GitHub's word for waiting on a person. Naming only the status in the gates must not refuse the approval on the run,
    // which is the deadlock a reviewer hits after requesting changes on its own pull request (#256).
    await setup([green, { name: 'weighted approval decision', status: 'completed', conclusion: 'action_required' }],
      [{ context: 'weighted approval', state: 'pending' }])
    expect((await exec(shim, ['pr', 'review', '7', '--approve'])).stdout).toContain('pr|review|7|--approve|')
    await setup([], [], `case "$*" in *check-runs*) exit 1;; esac\n${headOf('alice', 'web-flow')}`)
    await expect(exec(shim, ['pr', 'review', '7', '--approve'])).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('could not read') })
  })
  it('guard an approval posted through `gh api` to the reviews of a pull request as it guards `gh pr review --approve`', async () => {
    const log = join(dir, 'gh.log')
    const shim = join(workerBin(dir), 'gh')
    const setup = async (author: string, runs: CheckRun[] = []) => {
      const gh = program(join(dir, 'gh-agent'), `echo "$*" >> ${log}\n${headOf(author, 'web-flow', runs)}`)
      await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: gh }, feishu: undefined }), [], [])
    }
    const payload = (body: object) => { const file = join(dir, `payload-${Math.random()}.json`); writeFileSync(file, JSON.stringify(body)); return file }
    const approvals = () => [
      ['api', 'repos/o/r/pulls/7/reviews', '--method', 'POST', '--input', payload({ commit_id: 'abc123', event: 'APPROVE', body: 'ok' })],
      ['api', '/repos/o/r/pulls/7/reviews', '--input', payload({ event: 'approve' })],
      ['api', 'repos/o/r/pulls/7/reviews', '-X', 'POST', '-f', 'event=APPROVE', '-f', 'body=ok'],
      ['api', '-R', 'o/r', 'repos/o/r/pulls/7/reviews', '--raw-field=event=APPROVE', '-fcommit_id=abc123'],
      ['api', 'repos/o/r/pulls/7/reviews', '-Fevent=APPROVE'],
      // After `--` every word is positional, a trailing value flag hides nothing, and bundled short flags are read one by one.
      ['api', '-f', 'event=APPROVE', '--', 'repos/o/r/pulls/7/reviews'],
      ['api', 'repos/o/r/pulls/7/reviews', '-fevent=APPROVE', '-f'],
      ['api', 'repos/o/r/pulls/7/reviews', '-if', 'event=APPROVE'],
      ['api', '-iXPOST', 'repos/o/r/pulls/7/reviews', '-ifevent=APPROVE'],
    ]
    await setup('agent-bot')
    for (const args of approvals()) {
      await expect(exec(shim, args)).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('agent-bot authored or committed the head commit') })
    }
    await setup('alice', [{ name: 'build', status: 'completed', conclusion: 'failure' }])
    for (const args of approvals()) {
      await expect(exec(shim, args)).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('(build)') })
    }
    expect(readFileSync(log, 'utf8')).not.toMatch(/reviews (--method|-X|--input|-f|-F|--raw)/)
    // Requesting changes stays possible while checks are red, and a pending draft without an event is not a review.
    expect((await exec(shim, ['api', 'repos/o/r/pulls/7/reviews', '-f', 'event=REQUEST_CHANGES', '-f', 'body=Fix'])).stdout).toContain('event=REQUEST_CHANGES')
    expect((await exec(shim, ['api', 'repos/o/r/pulls/7/reviews', '-f', 'body=Draft'])).stdout).toContain('body=Draft')
    await setup('alice')
    expect((await exec(shim, approvals()[0]!)).stdout).toContain('repos/o/r/pulls/7/reviews|--method|POST|--input|')
    expect((await exec(shim, approvals()[2]!)).stdout).toContain('event=APPROVE')
    // A commit_id that is not a SHA, standard input and an input that is not JSON are not checked, so they are refused.
    await expect(exec(shim, ['api', 'repos/o/r/pulls/7/reviews', '-f', 'event=APPROVE', '-f', 'commit_id=$(id)'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('not a commit SHA') })
    // An empty commit_id names no commit, so it does not fall back to the head.
    await expect(exec(shim, ['api', 'repos/o/r/pulls/7/reviews', '-f', 'event=APPROVE', '-fcommit_id='])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('not a commit SHA') })
    await expect(exec(shim, ['api', 'repos/o/r/pulls/7/reviews', '--input', payload({ event: 'APPROVE', commit_id: '' })])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('not a commit SHA') })
    await expect(exec(shim, ['api', 'repos/o/r/pulls/7/reviews', '--input', '-'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('standard input') })
    writeFileSync(join(dir, 'broken.json'), '{')
    await expect(exec(shim, ['api', 'repos/o/r/pulls/7/reviews', '--input', join(dir, 'broken.json')])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--input file') })
  })
  it('refuse a second review of a commit that keeps the state of the agent\'s review there, and point to editing that review', async () => {
    const shim = join(workerBin(dir), 'gh')
    const setup = async (reviews: Review[]) => {
      const gh = program(join(dir, 'gh-agent'), headOf('alice', 'web-flow', [], [], reviews))
      await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: gh }, feishu: undefined }), [], [])
    }
    const review = (id: number, state: string, login = 'Agent-Bot', commit = 'abc123'): Review => ({ id, user: { login }, commit_id: commit, state })
    await setup([review(41, 'CHANGES_REQUESTED'), review(42, 'Approved')])
    for (const args of [['pr', 'review', '7', '--approve'], ['pr', 'review', '7', '-c', '-b', 'Note'],
      ['api', 'repos/o/r/pulls/7/reviews', '-f', 'event=APPROVE'], ['api', 'repos/o/r/pulls/7/reviews', '-f', 'event=COMMENT', '-f', 'body=x']]) {
      await expect(exec(shim, args)).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('already reviewed commit abc123 of this pull request (review 42, APPROVED)') })
    }
    await expect(exec(shim, ['pr', 'review', '7', '--approve'])).rejects.toMatchObject({ stderr: expect.stringContaining('gh api -X PUT repos/o/r/pulls/7/reviews/42 -f body=<text>') })
    // GitHub cannot change a submitted review's state, so a check that fails after the approval is reported in a new review.
    expect((await exec(shim, ['pr', 'review', '7', '--request-changes', '-b', 'build failed'])).stdout).toContain('pr|review|7|--request-changes|')
    // Editing the body of the review is not a new review.
    expect((await exec(shim, ['api', '-X', 'PUT', 'repos/o/r/pulls/7/reviews/42', '-f', 'body=build failed'])).stdout).toContain('reviews/42|-f|body=build failed')
    // A review left COMMENTED at the head is approved with another review of that same commit (#119); a comment still is not.
    await setup([review(43, 'COMMENTED')])
    expect((await exec(shim, ['pr', 'review', '7', '--approve'])).stdout).toContain('pr|review|7|--approve|')
    expect((await exec(shim, ['api', 'repos/o/r/pulls/7/reviews', '-f', 'event=APPROVE'])).stdout).toContain('event=APPROVE')
    await expect(exec(shim, ['pr', 'review', '7', '--comment', '-b', 'Note'])).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('already reviewed commit abc123 of this pull request (review 43, COMMENTED)') })
    // Reviews of another commit or by another account, and dismissed reviews, do not count.
    await setup([review(40, 'APPROVED', 'agent-bot', 'old999'), review(41, 'APPROVED', 'alice'), review(42, 'dismissed')])
    expect((await exec(shim, ['pr', 'review', '7', '--approve'])).stdout).toContain('pr|review|7|--approve|')
    expect((await exec(shim, ['pr', 'review', '7', '--comment', '-b', 'Note'])).stdout).toContain('pr|review|7|--comment|')
    const broken = program(join(dir, 'gh-agent'), `case "$*" in *pulls/7/reviews*) exit 1;; esac\n${headOf('alice', 'web-flow')}`)
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: broken }, feishu: undefined }), [], [])
    await expect(exec(shim, ['pr', 'review', '7', '--request-changes', '-b', 'x'])).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('could not read the reviews') })
  })
  it('read the head commit of an approval through a wrapper that calls `gh` by name once, and refuse the approval when the wrapper reaches the shim again', async () => {
    const log = join(dir, 'gh.log')
    program(join(dir, 'real', 'gh'), `echo "$*" >> ${log}\n${headOf('alice', 'web-flow')}`)
    const wrapper = program(join(dir, 'gh-agent'), `echo wrapper >> ${log}\nexec gh "$@"`)
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: wrapper }, feishu: undefined }), [], [])
    const bin = workerBin(dir)
    const env = { PATH: [bin, join(dir, 'real'), '/usr/bin', '/bin'].join(':') }
    expect((await exec(join(bin, 'gh'), ['pr', 'review', '7', '--approve'], { env, timeout: 20_000 })).stdout).toContain('pr|review|7|--approve|')
    // Each of the six lookups and the review runs the wrapper once; none passes through the shim again.
    expect(readFileSync(log, 'utf8').split('\n').filter(line => line === 'wrapper')).toHaveLength(7)
    program(wrapper, `PATH=${bin}:$PATH exec gh "$@"`)
    await expect(exec(join(bin, 'gh'), ['pr', 'review', '7', '--approve'], { env, timeout: 20_000 }))
      .rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('could not read') })
  })
  it('refuse a body that is only `@` and a file name, which gh would post as that text, and keep bodies that only start with `@`', async () => {
    const gh = program(join(dir, 'gh-agent'), headOf('alice', 'web-flow'))
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: gh }, feishu: undefined }), [], [])
    const shim = join(workerBin(dir), 'gh')
    // `--body-file` and `-F body=@file` read the file, and a file that holds only the path is refused as well.
    writeFileSync(join(dir, 'path.md'), '@/tmp/reply.md\n')
    for (const args of [['pr', 'comment', '7', '--body', '@/tmp/reply.md'], ['issue', 'comment', '7', '-b@/tmp/reply.md'], ['pr', 'review', '7', '--body=@reply.md'],
      ['issue', 'close', '5', '-c', '@./reply.txt'], ['pr', 'comment', '7', '--body-file', join(dir, 'path.md')], ['pr', 'review', '7', '--approve', `-F${join(dir, 'path.md')}`],
      ['api', 'repos/o/r/issues/comments/1', '-X', 'PATCH', '-f', 'body=@/tmp/reply.md'], ['api', 'repos/o/r/issues/comments/1', '-X', 'PATCH', '-F', `body=@${join(dir, 'path.md')}`]]) {
      await expect(exec(shim, args)).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('only the file name') })
    }
    const run = async (...args: string[]) => (await exec(shim, args)).stdout.split('|').slice(0, -1)
    writeFileSync(join(dir, 'reply.md'), 'From a file\n')
    expect(await run('pr', 'comment', '7', '--body-file', join(dir, 'reply.md'))).toEqual(['pr', 'comment', '7', '--body', `From a file\n\n${WORKER_MARKER}`])
    expect(await run('api', 'repos/o/r/issues/comments/1', '-X', 'PATCH', '-F', `body=@${join(dir, 'reply.md')}`)).toEqual(
      ['api', 'repos/o/r/issues/comments/1', '-X', 'PATCH', '-F', `body=From a file\n\n${WORKER_MARKER}`])
    expect(await run('pr', 'comment', '7', '--body', '@sonle5')).toEqual(['pr', 'comment', '7', '--body', `@sonle5\n\n${WORKER_MARKER}`])
    expect(await run('pr', 'comment', '7', '--body', '@sonle5 see /tmp/reply.md')).toEqual(['pr', 'comment', '7', '--body', `@sonle5 see /tmp/reply.md\n\n${WORKER_MARKER}`])
  })
  it('refuse a body that starts with a JSON object with a `body` field, which gh would post as JSON text, and keep other bodies', async () => {
    const gh = program(join(dir, 'gh-agent'), headOf('alice', 'web-flow'))
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: gh }, feishu: undefined }), [], [])
    const shim = join(workerBin(dir), 'gh')
    // As on sonle5/dsh-superagent-prototype#252: a review payload written for `gh api --input`, passed as a body file. White
    // space before the object and text after it, such as a signature line, do not let it through.
    const payload = JSON.stringify({ body: 'No findings.', event: 'COMMENT' })
    writeFileSync(join(dir, 'review.json'), `${payload}\n`)
    writeFileSync(join(dir, 'signed.md'), `\n${payload}\n\nGenerated with a tool\n`)
    for (const args of [['pr', 'review', '7', '--comment', '--body-file', join(dir, 'review.json')], ['pr', 'comment', '7', '-b', '{"body": "Done"}'],
      ['issue', 'comment', '7', `--body-file=${join(dir, 'review.json')}`], ['api', 'repos/o/r/issues/7/comments', '-F', `body=@${join(dir, 'review.json')}`],
      ['pr', 'comment', '7', '-b', ' {"body": "Done"}'], ['pr', 'review', '7', '--comment', '--body-file', join(dir, 'signed.md')]]) {
      await expect(exec(shim, args)).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('a JSON object with a body field') })
    }
    const run = async (...args: string[]) => (await exec(shim, args)).stdout.split('|').slice(0, -1)
    for (const body of ['{"count": 2}', '{"count": 2} See above', '{body} names the field', 'Payload: {"body": "x"}']) {
      expect(await run('pr', 'comment', '7', '--body', body)).toEqual(['pr', 'comment', '7', '--body', `${body}\n\n${WORKER_MARKER}`])
    }
  })
  it('refuse a body that links a raw.githubusercontent.com file missing at its ref, and post one whose linked files exist', async () => {
    // The fake CLI has `shots/after.png` on the ref `feature/ui` and `after.png` at the root of `main`, and nothing else.
    const gh = program(join(dir, 'gh-agent'), `case "$*" in
  "api repos/o/r/contents/ui/shots/after.png?ref=feature --silent") exit 1;;
  "api repos/o/r/contents/shots/after.png?ref=feature/ui --silent") ;;
  "api repos/o/r/contents/after.png?ref=main --silent") ;;
  "api repos/o/r/contents/"*) echo 'Not Found' >&2; exit 1;;
  *) for arg; do printf "%s|" "$arg"; done;;
esac`)
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: gh }, feishu: undefined }), [], [])
    const shim = join(workerBin(dir), 'gh')
    const dead = '![Before](https://raw.githubusercontent.com/o/r/review-evidence/pr-112/base.png)'
    writeFileSync(join(dir, 'review.md'), `Findings\n\n${dead}\n`)
    for (const args of [['pr', 'review', '7', '--request-changes', '--body-file', join(dir, 'review.md')], ['pr', 'comment', '7', '--body', `See ${dead}.`],
      ['api', 'repos/o/r/issues/comments/1', '-X', 'PATCH', '-f', `body=${dead}`]]) {
      await expect(exec(shim, args)).rejects.toMatchObject({ code: 1, stdout: '',
        stderr: expect.stringContaining('links https://raw.githubusercontent.com/o/r/review-evidence/pr-112/base.png, which does not exist') })
    }
    const run = async (...args: string[]) => (await exec(shim, args)).stdout.split('|').slice(0, -1)
    const live = 'After: ![After](https://raw.githubusercontent.com/o/r/feature/ui/shots/after.png).'
    expect(await run('pr', 'comment', '7', '--body', live)).toEqual(['pr', 'comment', '7', '--body', `${live}\n\n${WORKER_MARKER}`])
    const root = 'After: ![After](https://raw.githubusercontent.com/o/r/main/after.png).'
    expect(await run('pr', 'comment', '7', '--body', root)).toEqual(['pr', 'comment', '7', '--body', `${root}\n\n${WORKER_MARKER}`])
    expect(await run('pr', 'comment', '7', '--body', 'No visual evidence could be attached.')).toEqual(
      ['pr', 'comment', '7', '--body', `No visual evidence could be attached.\n\n${WORKER_MARKER}`])
    // Uploaded captures replace the dead links; a comment of only attachments is marked like one with a body.
    expect(await run('pr', 'comment', '7', '--attach', '/tmp/before.png#Before', '--attach=/tmp/after.png')).toEqual(
      ['pr', 'comment', '7', '--attach', '/tmp/before.png#Before', '--attach=/tmp/after.png', '--body', WORKER_MARKER])
    expect(await run('pr', 'comment', '7', '--attach', '/tmp/after.png', '-b', 'Captures')).toEqual(
      ['pr', 'comment', '7', '--attach', '/tmp/after.png', '-b', `Captures\n\n${WORKER_MARKER}`])
  })
  it('replace only what dsh-superagent wrote and refuse anything else in its places', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli'], [])
    await writeEnvironment(testDeployment({ stateDir: dir }), [], [])
    // `github-linked-at` records when the agent's token was saved, which starts its rate-limit budget.
    expect(readdirSync(workerBin(dir)).sort()).toEqual(['gh', 'git', 'github-linked-at', 'lark-cli'])
    // A file that merely contains the marker on a later line, a symlink to a shim, and a foreign gitconfig are all rejected.
    writeFileSync(join(workerBin(dir), 'notes'), `notes\nmore\n${readFileSync(join(workerBin(dir), 'gh'), 'utf8').split('\n')[1]}\n`)
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [], [])).rejects.toThrow(`${join(workerBin(dir), 'notes')} was not written by dsh-superagent`)
    rmSync(join(workerBin(dir), 'notes'))
    symlinkSync(join(workerBin(dir), 'gh'), join(workerBin(dir), 'link'))
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [], [])).rejects.toThrow('link was not written by dsh-superagent')
    rmSync(join(workerBin(dir), 'link'))
    writeFileSync(workerGitConfig(dir), '[user]\n\tname = someone\n')
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [], [])).rejects.toThrow(`${workerGitConfig(dir)} was not written by dsh-superagent`)
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toBe('[user]\n\tname = someone\n')
  })
  it('write each command the deployment gives its agents, which runs its script with the arguments and variables of the shell that names it', async () => {
    const commands = (scripts: Record<string, string>) => writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli'], [], scripts)
    // The way DSH runs a shell command of an agent, from any directory, with the shims first on PATH.
    const run = async (command: string) => (await exec('bash', ['-c', command], { cwd: tmpdir(),
      env: { PATH: `${workerBin(dir)}:${process.env.PATH}`, DSH_SUPERAGENT_NAME: 'tune-1' } })).stdout
    await commands({ page: 'printf "%s|" "$DSH_SUPERAGENT_NAME" "$@"; cat' })
    expect(await run('echo in | page view "a b"')).toBe('tune-1|view|a b|in\n')
    // A script saved again is the one the next call runs, and a command no longer given is gone.
    await commands({ page: 'exit 3', other: 'echo other' })
    await expect(run('page')).rejects.toMatchObject({ code: 3 })
    expect(await run('other')).toBe('other\n')
    await commands({ other: 'echo other' })
    expect(readdirSync(workerBin(dir)).sort()).toEqual(['gh', 'git', 'github-linked-at', 'lark-cli', 'old-cli', 'other'])
  })
  it('replaces the files it wrote under the project\'s earlier names', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli', 'older-cli'], [])
    const legacy = (file: string, name: string) => writeFileSync(file, readFileSync(file, 'utf8').replace('Written by dsh-superagent', `Written by ${name}`))
    legacy(join(workerBin(dir), 'old-cli'), 'dsh-tag'); legacy(join(workerBin(dir), 'older-cli'), 'dsh-freelancer'); legacy(workerGitConfig(dir), 'dsh-go')
    await writeEnvironment(testDeployment({ stateDir: dir }), [], [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual(['gh', 'git', 'github-linked-at', 'lark-cli'])
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain('Written by dsh-superagent')
  })
})

describe('worker bash startup', () => {
  it('points TMPDIR of a command that carries its ticket\'s temporary directory at it, creating it, and leaves any other command\'s TMPDIR alone', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), [], [])
    const temp = ticketTemp(dir, 'fix-title-1a2b3c4d5e6f'), host = join(dir, 'host-tmp')
    writeFileSync(join(dir, 'file'), '')
    // DSH runs a shell tool command as `bash -c` with stdin on /dev/null, in the process environment plus that command's DSH_*
    // variables. A top-level `bash -c` whose stdin is a socket, as `execFile` makes it, reads ~/.bashrc instead of BASH_ENV.
    const run = (variables: Record<string, string>, command = 'sh -c \'printf %s "$TMPDIR"\''): Promise<string> => new Promise((resolve, reject) => {
      const child = spawn('bash', ['-c', command],
        { env: workerEnv({ PATH: process.env.PATH, TMPDIR: host, ...agentVariables(dir), ...variables }), stdio: ['ignore', 'pipe', 'inherit'] })
      let stdout = ''
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.on('error', reject).on('close', () => resolve(stdout))
    })
    expect(await run({ [TICKET_TMPDIR]: temp })).toBe(temp)
    expect(statSync(temp).isDirectory()).toBe(true)
    expect(await run({})).toBe(host)
    expect(await run({ [TICKET_TMPDIR]: join(dir, 'file', 'temp') })).toBe(host)
    // A bash that the command starts reads the file too, and keeps the ticket's TMPDIR or the one the command gives it.
    expect(await run({ [TICKET_TMPDIR]: temp }, 'bash -c \'printf %s "$TMPDIR"\'')).toBe(temp)
    expect(await run({ [TICKET_TMPDIR]: temp }, 'TMPDIR=/given bash -c \'printf %s "$TMPDIR"\'')).toBe('/given')
  })
})

/** python3 has pytest 7.3 or later, the first with `tmp_path_retention_policy`. */
const pytest = spawnSync('python3', ['-c', 'import pytest, sys; sys.exit(tuple(map(int, pytest.__version__.split(".")[:2])) < (7, 3))']).status === 0
describe.skipIf(!pytest)('worker pytest', () => {
  it('removes a passing test\'s tmp_path directory when the test ends and keeps a failing test\'s', async () => {
    writeFileSync(join(dir, 'test_retention.py'), ['def test_passes(tmp_path):', '    (tmp_path / "out").write_text("")', '',
      'def test_fails(tmp_path):', '    (tmp_path / "out").write_text("")', '    assert False', ''].join('\n'))
    const basetemp = join(dir, 'basetemp')
    const status = await exec('python3', ['-m', 'pytest', '-q', `--basetemp=${basetemp}`, 'test_retention.py'],
      { cwd: dir, env: workerEnv({ PATH: process.env.PATH, ...agentVariables(dir) }) }).then(() => 0, (error: { code?: number }) => error.code)
    expect(status).toBe(1)
    expect(readdirSync(basetemp)).toContain('test_fails0')
    expect(readdirSync(basetemp)).not.toContain('test_passes0')
  })
})

describe('agent git configuration', () => {
  it('commits as the agent account and ignores the operator\'s global and system git configuration, also after DSH drops credential-shaped variables', async () => {
    const home = join(dir, 'home'); mkdirSync(home)
    // Operator configuration that rewrites HTTPS to SSH, enables commit signing, and sets a credential helper.
    writeFileSync(join(home, '.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n[commit]\n\tgpgsign = true\n[credential]\n\thelper = osxkeychain\n')
    const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: '/opt/agent tools/gh' } })
    await writeEnvironment(deployment, [], [])
    // Operator identity variables and git's fallback from the OS username must not apply to worker commits.
    const operator = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.abbrev', GIT_CONFIG_VALUE_0: '12', GIT_AUTHOR_NAME: 'Operator', GIT_COMMITTER_EMAIL: 'operator@example.com' }
    const env = workerEnv({ ...operator, ...agentVariables(dir), ...agentIdentity(deployment.github) })
    const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir, env })).stdout.trim()
    await git('init', '-q', 'repo')
    await exec('git', ['-C', 'repo', 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: dir, env })
    expect(await git('-C', 'repo', 'remote', 'get-url', '--push', 'origin')).toBe('https://github.com/acme/widgets.git')
    expect(await git('config', '--show-origin', '--get-all', 'credential.https://github.com.helper')).toBe(`file:${workerGitConfig(dir)}\t${credentialHelper('/opt/agent tools/gh')}`)
    expect(await git('config', '--get-all', 'credential.helper')).toBe('')
    // A stalled transfer ends on its own: one remote cannot use up the whole deadline of a check over every remote.
    expect(await git('config', 'http.https://github.com/.lowSpeedLimit')).toBe('1')
    expect(await git('config', 'http.https://github.com/.lowSpeedTime')).toBe('60')
    // A repository's own plain `[http]` section does not replace the bound for GitHub remotes.
    writeFileSync(join(dir, 'repo', '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n[http]\n\tlowSpeedLimit = 0\n\tlowSpeedTime = 5\n')
    expect(await git('-C', 'repo', 'config', '--get-urlmatch', 'http.lowSpeedLimit', 'https://github.com/acme/widgets.git')).toBe('1')
    expect(await git('-C', 'repo', 'config', '--get-urlmatch', 'http.lowSpeedTime', 'https://github.com/acme/widgets.git')).toBe('60')
    await expect(git('config', 'commit.gpgsign')).rejects.toThrow()
    await expect(git('config', 'core.abbrev')).rejects.toThrow()
    await git('-C', 'repo', 'commit', '--allow-empty', '-q', '-m', 'as the agent')
    expect(await git('-C', 'repo', 'log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('agent-bot <7+agent-bot@users.noreply.github.com> / agent-bot <7+agent-bot@users.noreply.github.com>')
    await git('-C', 'repo', 'commit', '--allow-empty', '-q', '--author', 'Alice <1+alice@users.noreply.github.com>', '-m', 'for a person')
    expect(await git('-C', 'repo', 'log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('Alice <1+alice@users.noreply.github.com> / agent-bot <7+agent-bot@users.noreply.github.com>')
    // An amend keeps the commit's author and takes the committer from the agent identity.
    await git('-C', 'repo', 'commit', '--amend', '--allow-empty', '--no-edit', '-q')
    expect(await git('-C', 'repo', 'log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('Alice <1+alice@users.noreply.github.com> / agent-bot <7+agent-bot@users.noreply.github.com>')
    // Without the agent identity, git refuses to commit rather than guess one.
    const anonymous = workerEnv({ ...operator, ...agentVariables(dir) })
    await expect(exec('git', ['-C', 'repo', 'commit', '--allow-empty', '-q', '-m', 'without identity'], { cwd: dir, env: anonymous })).rejects.toMatchObject({ stderr: expect.stringContaining('no email was given') })
  })
})

it('fails instead of asking the operator\'s askpass helpers when the agent\'s credential helper has no answer', async () => {
  const log = join(dir, 'asked')
  const askpass = program(join(dir, 'askpass'), `echo asked >> ${log}; echo operator-secret`)
  const agent = program(join(dir, 'real', 'gh'), 'exit 0')
  const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: agent } })
  await writeEnvironment(deployment, [], [])
  const env = workerEnv({ PATH: process.env.PATH, HOME: dir, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, ...agentVariables(dir) })
  await exec('git', ['init', '-q', 'repo'], { cwd: dir, env })
  await exec('git', ['-C', 'repo', 'config', 'core.askPass', askpass], { cwd: dir, env })
  const fill = exec('git', ['-C', 'repo', 'credential', 'fill'], { cwd: dir, env, timeout: 10_000 })
  fill.child.stdin?.end('protocol=https\nhost=github.com\n\n')
  await expect(fill).rejects.toMatchObject({ stderr: expect.stringContaining('terminal prompts disabled') })
  expect(() => readFileSync(log, 'utf8')).toThrow()
})

it('removes every spelling of a directory from PATH and keeps the other entries', () => {
  mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true })
  symlinkSync(join(dir, 'state'), join(dir, 'link'))
  const bin = join(dir, 'state', 'worker-bin')
  expect(withoutDirectory([`${bin}/`, join(dir, 'link', 'worker-bin'), '/usr/bin', 'node_modules/.bin'].join(':'), bin)).toBe('/usr/bin:node_modules/.bin')
})

/** Minimal SubprocessRuntime backed by child_process.spawn with an isolated global git config. */
const subprocess = (config: string): SubprocessRuntime => ({
  spawn: ({ argv, cwd }: { argv: readonly string[]; cwd: string }) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: gitEnv({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }) })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', code => resolve({ exitCode: code, signal: null })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
describe('a worker command that was killed', () => {
  /** A SubprocessRuntime that ends its child with SIGTERM when the caller's signal aborts, as DSH's escalation does. */
  const killing = (): SubprocessRuntime => ({
    spawn: ({ argv, cwd, signal }: { argv: readonly string[]; cwd: string; signal?: AbortSignal }) => {
      const child = spawn(argv[0]!, argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      signal?.addEventListener('abort', () => { child.kill('SIGTERM') }, { once: true })
      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(resolve => { child.on('close', (code, ended) => resolve({ exitCode: code, signal: ended })) })
      return { done, collected: { stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }, stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } } }
    },
  }) as unknown as SubprocessRuntime
  const killed = (signal: AbortSignal, command?: { label?: string; timeoutMs?: number }): Promise<unknown> =>
    runAsWorker(killing(), ['sh', '-c', 'exec sleep 30'], dir, signal, command).catch((error: unknown) => error)
  it('names the deadline it hit rather than printing the script it ran', async () => {
    const error = await killed(AbortSignal.timeout(50), { label: 'the check of /srv/work/t1 for work no remote has', timeoutMs: 120_000 })
    expect(error).toBeInstanceOf(CliError)
    expect(error).toMatchObject({ message: 'the check of /srv/work/t1 for work no remote has hit its time limit of 120 s', signal: 'SIGTERM' })
    expect((error as Error).message).not.toContain('sleep 30')
  })
  it('names the signal that stopped it when the host went down, which carries no reason of its own', async () => {
    const controller = new AbortController()
    const run = killed(controller.signal)
    setTimeout(() => controller.abort(), 50)
    expect(await run).toMatchObject({ message: 'sh was stopped by SIGTERM' })
  })
})

describe('ticket directory check', () => {
  const signal = new AbortController().signal
  const env = () => gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => exec('git', args, { cwd: dir, env: env() })
  const check = (directory: string) => verifyDirectory(join(dir, directory), subprocess(join(dir, 'global')), signal)
  beforeEach(() => { writeFileSync(join(dir, 'global'), '[credential]\n\thelper = global-helper\n') })
  it('passes a directory whose repository adds no credentials, and one outside any repository', async () => {
    await git('init', '-q', 'repo')
    await expect(check('repo')).resolves.toBeUndefined()
    // When no config key matches at all, git config --get-regexp exits with status 1.
    writeFileSync(join(dir, 'global'), '')
    await expect(check('real')).resolves.toBeUndefined()
  })
  it('names the credential settings of the repository\'s own configuration', async () => {
    await git('init', '-q', 'repo')
    await git('-C', 'repo', 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x')
    await expect(check('repo')).rejects.toThrow('sets http.https://github.com/.extraheader')
  })
  it('fails when git cannot read the repository\'s configuration, instead of passing it', async () => {
    await git('init', '-q', 'repo')
    writeFileSync(join(dir, 'repo', '.git', 'config'), '[core\n')
    await expect(check('repo')).rejects.toThrow(/bad config/)
  })
  it('reports a failed command\'s exit status', async () => {
    const failing = ['sh', '-c', 'echo nope >&2; exit 3']
    const error = await runAsWorker(subprocess(join(dir, 'global')), failing, dir, signal).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect(error).toMatchObject({ message: 'nope', exitCode: 3 })
  })
})

describe('the repository the host\'s environment names', () => {
  it('is left alone by the tests\' git and named in no worker\'s environment, as when they run inside `git rebase --exec`', async () => {
    // A scratch repository stands for the one under test, which `git rebase --exec` names in GIT_DIR and GIT_WORK_TREE.
    await exec('git', ['init', '-q', 'scratch'], { cwd: dir, env: gitEnv() })
    const config = () => readFileSync(join(dir, 'scratch', '.git', 'config'), 'utf8')
    const before = config()
    vi.stubEnv('GIT_DIR', join(dir, 'scratch', '.git')); vi.stubEnv('GIT_WORK_TREE', join(dir, 'scratch'))
    // The operator's limit on git's search for a repository names none, and stays.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dir)
    try {
      // What the tests do: a repository of their own, checked as a ticket directory.
      await exec('git', ['init', '-q', 'repo'], { cwd: dir, env: gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' }) })
      writeFileSync(join(dir, 'global'), '')
      await expect(verifyDirectory(join(dir, 'repo'), subprocess(join(dir, 'global')), new AbortController().signal)).resolves.toBeUndefined()
      expect(readdirSync(join(dir, 'repo'))).toContain('.git')
      expect(config()).toBe(before)
      // The worker environment, which workers' shells and the host's own commands get, names no repository.
      const env = workerEnv({ ...process.env, ...agentVariables(dir) })
      for (const name of GIT_LOCATION) expect(env, name).not.toHaveProperty(name)
      expect(env.GIT_CEILING_DIRECTORIES).toBe(dir)
    } finally { vi.unstubAllEnvs() }
  })
})
