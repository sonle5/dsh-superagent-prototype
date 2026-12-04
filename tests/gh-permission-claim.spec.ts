import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promptFile } from '../src/app/skill-files.ts'

/**
 * Replays sonle5/dsh-superagent-prototype#59 on sonle5/deepseek-harness#223: `gh pr create` failed with a permission error
 * while the account could open pull requests. The commands the Delivery requirements give are run by the real gh, with its
 * API stub reaching the network only and answering every call, so nothing is created; they need gh signed in with read access.
 */
const REPO = 'sonle5/dsh-superagent-prototype'
const LOGIN = 'onenexus-superagent'
const REAL_GH = execFileSync('sh', ['-c', 'command -v gh'], { encoding: 'utf8' }).trim()
let dir: string, gitEnv: Record<string, string>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gh-guidance-'))
  // An empty checkout whose origin is the repository, as a worker's checkout is, so gh resolves its repository.
  gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
  execFileSync('git', ['init', '-q'], { cwd: dir, env: gitEnv })
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${REPO}.git`], { cwd: dir, env: gitEnv })
  // A gh that records each command it was given and then runs the real one.
  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'bin', 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(dir, 'calls')}"\nexec "${REAL_GH}" "$@"\n`, { mode: 0o755 })
  writeFileSync(join(dir, 'calls'), '')
  writeFileSync(join(dir, 'body.md'), 'Probe body.')
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** The command the delivery requirements give in backticks, starting with `start`, with its placeholders filled in. */
function command(start: string, values: Record<string, string> = {}): string {
  const found = promptFile('team/delivery').match(new RegExp('`(' + start.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^`]*)`'))
  if (!found) throw new Error(`The delivery requirements give no command starting with ${start}`)
  return Object.entries(values).reduce((text, [placeholder, value]) => text.replaceAll(placeholder, value), found[1]!)
}

/** Runs `script` as a worker shell does, without a repository override, so only the checkout names the repository. */
const run = (script: string): string => execFileSync('sh', ['-c', script], { cwd: dir, encoding: 'utf8', stdio: 'pipe',
  env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, GH_REPO: undefined, DSH_SUPERAGENT_GITHUB_REPOSITORY: REPO } })

/** Runs a documented command and returns its failure output, since gh exits non-zero on an API error. */
function failure(script: string): string {
  try { run(script); return '' } catch (error) {
    const failed = error as { stdout?: string; stderr?: string }
    return `${failed.stdout ?? ''}${failed.stderr ?? ''}`
  }
}

describe.skipIf(!execFileSync('sh', ['-c', `"${REAL_GH}" auth status >/dev/null 2>&1 && echo ok || echo no`], { encoding: 'utf8' }).includes('ok'))(
  'gh guidance of the delivery requirements', () => {
    it('opens the pull request with the real gh, on the path it resolves even without a repository override', () => {
      // The API refuses a branch that does not exist with 422, which is gh reaching the create endpoint rather than a 404.
      const create = command('gh api repos/$DSH_SUPERAGENT_GITHUB_REPOSITORY/pulls', { '<branch>': 'agent/guidance-probe',
        '<base>': 'develop', '…': 'probe', '<file>': join(dir, 'body.md') })
      expect(failure(create)).toMatch(/Validation Failed|HTTP 422/)
      expect(readFileSync(join(dir, 'calls'), 'utf8').split('\n')[0]).toMatch(/^api repos\/sonle5\/dsh-superagent-prototype\/pulls --method POST -f title=probe /)
    })
    it('reads the permission it names with the real gh', () => {
      const read = command('gh api repos/$DSH_SUPERAGENT_GITHUB_REPOSITORY/collaborators/', { '<login>': LOGIN })
      expect(run(read).trim()).toBe('write')
      expect(readFileSync(join(dir, 'calls'), 'utf8').trim()).toBe(`api repos/${REPO}/collaborators/${LOGIN}/permission --jq .permission`)
    })
  })

it('documents no gh api path that gh cannot resolve', () => {
  expect(promptFile('team/delivery')).not.toMatch(/`gh api \.\//)
})
