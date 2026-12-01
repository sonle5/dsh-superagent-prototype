import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { promptFile } from '../src/app/skill-files.ts'
import { gitEnv } from './fixtures/git.ts'

vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'push-discipline-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** The shell command the delivery requirements give in backticks, starting with `start`. */
const command = (start: string): string => {
  const found = promptFile('team/delivery').match(new RegExp(`\`(${start}[^\`]*)\``))
  if (!found) throw new Error(`The delivery requirements give no command starting with ${start}`)
  return found[1]!
}

it('replays sonle5/deepseek-harness#26: a fix commit and the reviewer-credit rewrite reach the PR branch in one push', async () => {
  const branch = 'agent/fix-macos-queue-verdict', trailer = 'Co-authored-by: Reviewer <1+reviewer@users.noreply.github.com>'
  writeFileSync(join(dir, 'global'), '[user]\n\tname = Agent\n\temail = agent@example.com\n[init]\n\tdefaultBranch = develop\n')
  const env = gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' })
  const sh = async (script: string, cwd = join(dir, 'work')) => (await exec('sh', ['-c', script], { cwd, env })).stdout.trim()
  await sh('git init -q --bare remote.git && git clone -q remote.git work', dir)
  // The remote logs one line per push it receives, whatever the number of refs or commits in it.
  const hook = join(dir, 'remote.git', 'hooks', 'post-receive')
  writeFileSync(hook, `#!/bin/sh\necho push >> "${join(dir, 'pushes')}"\n`); chmodSync(hook, 0o755)
  const pushes = () => readFileSync(join(dir, 'pushes'), 'utf8').split('\n').filter(Boolean).length
  await sh(`echo base > a && git add a && git commit -qm base && git push -q origin develop && git switch -qc ${branch}`)
  await sh(`echo fix > a && git commit -qam 'ci: stop abandoned publisher legs from failing the CI verdict' && git push -q origin ${branch}`)
  expect(pushes()).toBe(2)

  // The human review arrives: the agent commits its answer, credits the reviewer as the delivery requirements say, then pushes.
  await sh(`echo narrower > a && git commit -qam 'ci: tolerate only an unacquired macOS publisher leg in the verdict'`)
  await sh(`git fetch -q origin && base=$(git merge-base HEAD origin/develop) && old=$(git rev-parse origin/${branch}) && `
    + command('FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch').replace('"<trailer>"', `"${trailer}"`) + ' >/dev/null 2>&1 && '
    + command('git push --force-with-lease=').replaceAll('<head branch>', branch) + ` -q origin HEAD:${branch}`)

  expect(pushes()).toBe(3)
  const pushed = await sh(`git log --format=%s%n%b origin/develop..origin/${branch}`)
  expect(pushed).toContain('ci: tolerate only an unacquired macOS publisher leg in the verdict')
  expect(pushed.split('\n').filter(line => line === trailer)).toHaveLength(2)
})
