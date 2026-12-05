import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { UNPUSHED_WORK } from '../src/executor/dsh.ts'
import { gitEnv } from './fixtures/git.ts'

vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let dir: string
let env: NodeJS.ProcessEnv
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'unpushed-work-'))
  writeFileSync(join(dir, 'global'), '[user]\n\tname = Agent\n\temail = agent@example.com\n[init]\n\tdefaultBranch = develop\n')
  env = gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const sh = async (script: string, cwd = join(dir, 'work')) => (await exec('sh', ['-c', script], { cwd, env })).stdout.trim()
/** Runs the check on `work`, as removing a workspace does. */
const check = async () => (await exec('sh', ['-c', UNPUSHED_WORK, 'sh', join(dir, 'work')], { cwd: dir, env })).stdout.trim()
const cloned = async () => {
  await sh('git init -q --bare remote.git && git clone -q remote.git work', dir)
  await sh('echo base > a && git add a && git commit -qm base && git push -q origin develop')
}

it('reports nothing for a clean tree whose commits a remote has', async () => {
  await cloned()
  expect(await check()).toBe('')
})

it('reports nothing for a directory that holds no git repository', async () => {
  mkdirSync(join(dir, 'work')); writeFileSync(join(dir, 'work', 'a'), 'a')
  expect(await check()).toBe('')
})

it('reports uncommitted changes', async () => {
  await cloned(); await sh('echo changed > a')
  expect(await check()).toContain(' M a')
})

it('reports a commit no remote ref holds', async () => {
  await cloned(); await sh('echo fix > a && git commit -qam "fix the title"')
  expect(await check()).toMatch(/work on develop at \w+:\n\w+ fix the title/)
})

it('reports a pushed commit after the remote branch moves away from it', async () => {
  await cloned()
  await sh('git switch -qc topic && echo fix > a && git commit -qam "fix the title" && git push -q origin topic')
  expect(await check()).toBe('')
  await sh('git push -q --force origin develop:topic')
  expect(await check()).toContain('fix the title')
})

it('reports the work of a nested repository', async () => {
  await cloned(); await sh('git init -q sub && cd sub && echo s > s && git add s && git commit -qm "nested work"')
  const out = await check()
  expect(out).toContain('?? sub/')
  expect(out).toMatch(/work\/sub on develop at \w+:\n\w+ nested work/)
})

it('fails when a remote cannot be reached', async () => {
  await cloned(); await sh(`git remote set-url origin ${join(dir, 'missing.git')}`)
  await expect(check()).rejects.toThrow()
})
