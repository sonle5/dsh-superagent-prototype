import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { promptFile } from '../src/app/skill-files.ts'

const exec = promisify(execFile)
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gh-permission-claim-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** The shell command the delivery requirements give in backticks, starting with `start`. */
const command = (start: string): string => {
  const found = promptFile('team/delivery').match(new RegExp(`\`(${start}[^\`]*)\``))
  if (!found) throw new Error(`The delivery requirements give no command starting with ${start}`)
  return found[1]!
}
const environment = () => ({ PATH: `${dir}:${process.env.PATH ?? ''}`, DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets' })

/** A `gh` that fails `pr create` as it did on deepseek-harness#223 while the account creates pull requests, and records its calls. */
function flakyGh() {
  const log = join(dir, 'calls')
  writeFileSync(log, '')
  const gh = join(dir, 'gh')
  // The stub prints the error gh printed on deepseek-harness#223, then answers the open and the permission read.
  writeFileSync(gh, [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${log}`,
    'case "$1 $2" in',
    "  'pr create') printf '%s\\n' 'pull request create failed: GraphQL: agent-bot does not have the correct permissions to execute CreatePullRequest' >&2; exit 1;;",
    "  'api ./pulls') printf '%s\\n' '{\"number\":7,\"html_url\":\"https://github.com/acme/widgets/pull/7\"}';;",
    "  'api ./collaborators/'*) printf '%s\\n' 'write';;",
    "  *) printf '%s\\n' '{}';;",
    'esac',
    '',
  ].join('\n'))
  chmodSync(gh, 0o755)
  return {
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    run: async (script: string) => (await exec('sh', ['-c', script], { cwd: dir, env: environment() })).stdout,
  }
}

it('replays sonle5/dsh-superagent-prototype#59 on deepseek-harness#223: a failed gh pr create is no permission block', async () => {
  const gh = flakyGh()
  // The call that produced the escalation comment fails, and says nothing about whether the account may open a pull request.
  await expect(gh.run('gh pr create --draft --base develop --head agent/fix'))
    .rejects.toThrow('does not have the correct permissions to execute CreatePullRequest')
  // The delivery requirements' second opinion opens the pull request, and their read confirms the permission the error named.
  const open = command('gh api ./pulls').replace('<branch>', 'agent/fix').replace('<base>', 'develop').replace('…', '"Fix"').replace('<file>', join(dir, 'body.md'))
  expect(JSON.parse(await gh.run(open))).toMatchObject({ number: 7 })
  expect((await gh.run(command('gh api ./collaborators').replace('<login>', 'agent-bot'))).trim()).toBe('write')
  expect(gh.calls()).toEqual([
    'pr create --draft --base develop --head agent/fix',
    'api ./pulls --method POST -f title=Fix -f head=agent/fix -f base=develop -f draft=true -F body=@' + join(dir, 'body.md'),
    'api ./collaborators/agent-bot/permission --jq .permission',
  ])
})
